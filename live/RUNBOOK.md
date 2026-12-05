# Atlas live run: runbook

**Not deployed. Needs Anya approval.**

Nothing in this file has been run. Every command below creates a new paid resource or
changes an existing project, so each section waits for that approval (new service and spend).

What it does, once an hour at minute 17 UTC:

1. Reads the Atlas USDT/USD feed on BNB Smart Chain mainnet (chain 56, read without a key or
   account) and reads CoinMarketCap.
2. Decides pay or hold. Any read error is a hold.
3. On a hold: asks Seal to sign one record (tool `bnb.vault.atlas_live_run.hold`) with the
   reading. No payment.
4. On a pay decision: asks Seal before the payment (tool `bnb.vault.atlas_live_run.authorize`;
   args carry the run, the invoice reference, the approval digest, payee, amount, token, vault
   and both readings). The agent submits to the Paybound vault on BSC testnet (chain 97, test
   token) when Seal returns a record whose outcome is `ALLOWED` and whose `args_hash` matches.
   A Seal refusal, error or timeout means nothing is sent (`not_sent`, "Seal refused" or
   "Seal unavailable").
5. After the vault outcome: asks Seal to sign a second record (tool
   `bnb.vault.atlas_live_run.outcome`) that references the earlier record's `action_id` and
   carries the vault status, reason, transaction and block.

Price data from Atlas.

Who approves: this live run uses a scripted testnet approver key that signs one approval per
run. No person approves these runs. In a real deployment a person would sign the approval. The page says
this in its introduction.

Market data can hold a payment; it never approves one. The vault never reads prices: it
checks the signed approval. Seal records what was read and what the vault did; it does not
check that the Atlas price is correct.

Testnet keys exclusively. Never put a mainnet key or a funded personal key in any secret
below. The run enforces this at startup: it exits with a configuration error when the
approver and agent addresses are equal, or when either address has a non-zero transaction
count or balance on BNB Smart Chain mainnet (a read, nothing is signed).

## Names used throughout

The real project, bucket, service account and secret names are kept in the private deploy
note, not in this repository. Fill them in for the shell session:

```sh
export PROJECT=REPLACE_PROJECT_ID
export REGION=REPLACE_REGION
export JOB=REPLACE_JOB_NAME
export JOB_SA_NAME=REPLACE_JOB_SERVICE_ACCOUNT        # the short name, without the domain
export SCHED_SA_NAME=REPLACE_SCHEDULER_SERVICE_ACCOUNT
export JOB_SA=${JOB_SA_NAME}@${PROJECT}.iam.gserviceaccount.com
export SCHED_SA=${SCHED_SA_NAME}@${PROJECT}.iam.gserviceaccount.com
export BUCKET=REPLACE_BUCKET                    # bucket names are global
export PREFIX=runs
export REPO=REPLACE_ARTIFACT_REPO               # Artifact Registry repo, separate from any other service's repo
export IMAGE_BASE=${REGION}-docker.pkg.dev/${PROJECT}/${REPO}/atlas-live
export SP=REPLACE_SECRET_PREFIX                 # secret IDs are ${SP}-approver-private-key and so on
export SCHEDULER_JOB=${JOB}-hourly
export BILLING_ACCOUNT=REPLACE_BILLING_ACCOUNT_ID
export ALERT_CHANNEL=REPLACE_NOTIFICATION_CHANNEL   # projects/PROJECT/notificationChannels/ID
```

Secret IDs (prefixed so they never collide with another service's secrets in the same project):

| Env var in the job | Secret ID |
|---|---|
| `APPROVER_PRIVATE_KEY` | `${SP}-approver-private-key` |
| `AGENT_PRIVATE_KEY` | `${SP}-agent-private-key` |
| `SEAL_API_KEY` | `${SP}-seal-api-key` |
| `CMC_API_KEY` | `${SP}-cmc-api-key` |

## Pre-flight checklist

Tick every line before running the create commands.

- [ ] Anya has approved the new Cloud Run job, scheduler, bucket and the spend estimate below.
- [ ] `gcloud config get-value project` equals `$PROJECT` and the active account is the
      one recorded for this project (see the private deploy note, not this file).
- [ ] The commit to ship is on `origin/main` (step 4 checks this and stops if it is not).
- [ ] `npx tsc -p live/tsconfig.json` is clean and `npx tsx --test test/live/*.test.ts` passes.
- [ ] `npx tsx live/run-once.ts --dry-run` passes locally. A dry run always writes to a local
      file store and never to the bucket.
- [ ] The approver and agent keys are fresh testnet keys made for this job (step 3 generates
      them inside Secret Manager), two different keys. The approver address is enabled on
      the vault (`isApprover`) and the agent address is enabled (`setAgent`). Neither address
      has ever been used on mainnet; the run checks this itself at every start.
- [ ] The agent address holds enough test BNB for a week of payments (see "Top up").
- [ ] The vault holds enough test token for a week of payments (see "Top up").
- [ ] `PAYMENT_AMOUNT` is below the vault's timelock and multi-approval threshold (10000) and
      24 times it is below the daily limit (200000), so every paid run executes at once.
- [ ] The Seal API key belongs to the org meant to own these records, and Anya has chosen
      that org. Each hold adds one permanent leaf to Seal's public transparency log and each
      pay decision adds two: between about 720 and 1,440 a month. Never quote the log size
      as a measure of usage.
- [ ] That org has no policy blocking the three tools, unless a refusal is wanted: a
      `BLOCKED` authorize record means the run sends nothing.
- [ ] The public page reads `latest.json` from the bucket URL below, says in its introduction
      that a scripted testnet approver key signs one approval per run, labels the payment
      "BSC testnet" and "test token", and credits "Price data from Atlas".
- [ ] Org policy allows a public object in this project (public access prevention and
      domain-restricted sharing). If it does not, stop and decide another publishing route.
- [ ] The alert policies in step 6 exist and their notification channel reaches a person.
- [ ] Kill switch command (below) is copied somewhere you can reach from a phone. The
      on-chain step comes before the gcloud ones: it does not depend on a gcloud login.

## 0. APIs

Probably enabled already; this is a no-op if so.

```sh
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com \
  secretmanager.googleapis.com artifactregistry.googleapis.com \
  cloudbuild.googleapis.com storage.googleapis.com monitoring.googleapis.com \
  logging.googleapis.com billingbudgets.googleapis.com --project "$PROJECT"
```

## 1. Bucket

### Why not uniform bucket-level access

With uniform bucket-level access, permissions are IAM bindings on the whole bucket. Granting
`allUsers` the Storage Object Viewer role would make every object public, including the run
history and anything written later. The brief is public read on `latest.json` alone, so this
bucket uses fine-grained access (object ACLs) instead:

- the bucket stays private by default (default object ACL is private);
- the job writes `latest.json` with the `publicRead` predefined ACL on each upload, so that
  one object is readable by anyone and every other object stays private;
- because the job sets an object ACL and deletes its own pending markers, its role on this
  bucket is Storage Object Admin. It is bound on this one bucket, not the project.

Caveats: Google recommends uniform access for new buckets; fine-grained access can be
switched to uniform later, but not back after 90 days. If public access prevention is
enforced by org policy, the `publicRead` upload fails, the run exits 1 after printing the
run to the job log, and the "failed execution" alert fires. If you prefer uniform access,
use a second bucket that holds `latest.json` alone and grant `allUsers` viewer on it; that
is a change to this plan, not a variant of it.

The job can overwrite and delete objects in this bucket, so the bucket is a convenience
copy and not tamper evidence. The Seal records are the evidence.

```sh
# --no-public-access-prevention is an on/off flag and takes no value.
gcloud storage buckets create "gs://${BUCKET}" --project "$PROJECT" \
  --location "$REGION" --no-uniform-bucket-level-access \
  --no-public-access-prevention --default-storage-class=STANDARD
gcloud storage buckets update "gs://${BUCKET}" --update-labels=app=atlas-live

# Keep run history for a year, then delete it (cost control; latest.json is rewritten hourly).
# Run history lives under ${PREFIX}/runs/ (one private object per run, live/store.ts).
# latest.json and ${PREFIX}/pending/ are outside it: a pending marker is never auto-deleted.
cat > /tmp/atlas-live-lifecycle.json <<JSON
{"rule":[{"action":{"type":"Delete"},"condition":{"age":365,"matchesPrefix":["${PREFIX}/runs/"]}}]}
JSON
gcloud storage buckets update "gs://${BUCKET}" --lifecycle-file=/tmp/atlas-live-lifecycle.json
```

Public URL the page reads: `https://storage.googleapis.com/${BUCKET}/${PREFIX}/latest.json`

The job uploads it with `Cache-Control: public, max-age=60` so the page sees a new run within
a minute. To check after a run:

```sh
gcloud storage objects describe "gs://${BUCKET}/${PREFIX}/latest.json" --format='yaml(acl,cacheControl)'
curl -sS -o /dev/null -w '%{http_code}\n' "https://storage.googleapis.com/${BUCKET}/${PREFIX}/latest.json"   # 200
curl -sS -o /dev/null -w '%{http_code}\n' "https://storage.googleapis.com/${BUCKET}/"                         # 403: no public listing
curl -sS -o /dev/null -w '%{http_code}\n' "https://storage.googleapis.com/${BUCKET}/${PREFIX}/runs/"          # 403 or 404: run objects are private
```

## 2. Service accounts

```sh
gcloud iam service-accounts create "$JOB_SA_NAME" --project "$PROJECT" \
  --display-name "Atlas live run (testnet)"
gcloud iam service-accounts create "$SCHED_SA_NAME" --project "$PROJECT" \
  --display-name "Atlas live run trigger"

# Job identity: write to this one bucket, nothing else in the project.
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" \
  --member "serviceAccount:${JOB_SA}" --role roles/storage.objectAdmin
```

No project-level roles are granted to either account. Secret access is granted per secret in
step 3; the scheduler account can run this job alone (step 5).

## 3. Secrets

Each secret gets exactly one version, and the job pins the version number that the add
command printed. Create the four empty secrets and grant access:

```sh
for S in approver-private-key agent-private-key seal-api-key cmc-api-key; do
  gcloud secrets create "${SP}-${S}" --project "$PROJECT" \
    --replication-policy=user-managed --locations="$REGION"
  gcloud secrets add-iam-policy-binding "${SP}-${S}" --project "$PROJECT" \
    --member "serviceAccount:${JOB_SA}" --role roles/secretmanager.secretAccessor
done
```

The two testnet keys are generated inside the pipe, so they are never displayed, typed or
written to a file. The address goes to the terminal; the version number is captured. Run
from the repository, which has viem:

```sh
newkey() {  # $1 = secret suffix; prints the new version number
  node --input-type=module -e '
    import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
    const k = generatePrivateKey();
    process.stderr.write("address " + privateKeyToAccount(k).address + "\n");
    process.stdout.write(k);' \
  | gcloud secrets versions add "${SP}-$1" --project "$PROJECT" --data-file=- --format='value(name)' \
  | awk -F/ '{print $NF}'
}
export V_APPROVER=$(newkey approver-private-key)   # note the address printed above this line
export V_AGENT=$(newkey agent-private-key)         # note this address too
```

The Seal and CoinMarketCap keys are read without echo and piped straight to Secret Manager,
so they never land in a file or in shell history:

```sh
typed() {  # $1 = secret suffix; prints the new version number
  printf 'Value for %s (input hidden): ' "$1" >&2; read -rs V; echo >&2
  printf '%s' "$V" | gcloud secrets versions add "${SP}-$1" --project "$PROJECT" --data-file=- --format='value(name)' \
  | awk -F/ '{print $NF}'
  unset V
}
export V_SEAL=$(typed seal-api-key)
export V_CMC=$(typed cmc-api-key)
echo "pins: approver=$V_APPROVER agent=$V_AGENT seal=$V_SEAL cmc=$V_CMC"   # four numbers, each 1 on a fresh setup
```

Check that each secret has one enabled version and that it is the pinned one:

```sh
for S in approver-private-key agent-private-key seal-api-key cmc-api-key; do
  gcloud secrets versions list "${SP}-${S}" --project "$PROJECT" --filter='state=ENABLED' --format='value(name)'
done
```

Then, from the machine holding the vault owner key, enable the two new addresses on the vault
(`npm run add-approver -- 0xAPPROVER`, and `setAgent(0xAGENT, true)`) and fund the agent
address with test BNB (see "Top up").

## 4. Image and job

Build from a staged directory holding tracked source from a commit that is on `origin/main`.
Nothing outside git enters the image: the vault and token addresses are job env vars, and
the staged `deployments/` directory is always empty.

```sh
git fetch origin
export SHA=$(git rev-parse --short=12 HEAD)
git merge-base --is-ancestor "$SHA" origin/main \
  || { echo "commit $SHA is not on origin/main: push and merge it before building"; exit 1; }
test -z "$(git status --porcelain -- live agent sdk package.json package-lock.json tsconfig.json)" \
  || { echo "uncommitted run source, stop"; exit 1; }
export CTX=$(mktemp -d)
git archive "$SHA" live agent sdk package.json package-lock.json tsconfig.json | tar -x -C "$CTX"
mkdir -p "$CTX/deployments"
cp "$CTX/live/Dockerfile" "$CTX/Dockerfile"
cp "$CTX/live/.dockerignore" "$CTX/.dockerignore"
ls -A "$CTX"     # expect: .dockerignore Dockerfile agent deployments live package-lock.json package.json sdk tsconfig.json

gcloud artifacts repositories create "$REPO" --project "$PROJECT" --location "$REGION" \
  --repository-format=docker --description "Live reference images"
gcloud builds submit "$CTX" --project "$PROJECT" --tag "${IMAGE_BASE}:${SHA}"

# Deploy by digest, not by the tag: a tag can be moved, a digest cannot.
export DIGEST=$(gcloud artifacts docker images describe "${IMAGE_BASE}:${SHA}" \
  --project "$PROJECT" --format='value(image_summary.digest)')
case "$DIGEST" in sha256:*) echo "image ${IMAGE_BASE}@${DIGEST}";; *) echo "no digest, stop"; exit 1;; esac
```

Record `SHA` and `DIGEST` in the private deploy note.

Create the job. Cloud Run jobs need at least 1 CPU; 512 MiB is enough (tsx compiles the
TypeScript at start). The task timeout is 600 s: the run signs no transaction later than
120 s after it starts, waits at most 90 s for the receipt, and the testnet RPC calls use one
retry and a 15 s timeout, so a slow run still finishes with minutes to spare.

```sh
gcloud run jobs create "$JOB" --project "$PROJECT" --region "$REGION" \
  --image "${IMAGE_BASE}@${DIGEST}" \
  --service-account "$JOB_SA" \
  --labels app=atlas-live \
  --tasks 1 --parallelism 1 --max-retries 0 --task-timeout 600s \
  --cpu 1 --memory 512Mi \
  --set-env-vars "ATLAS_BSC_RPC_URL=https://bsc-rpc.publicnode.com,BSC_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com,SEAL_API_URL=https://api.aqta.ai,ATLAS_RUNS_STORE=gcs:${BUCKET}/${PREFIX},PEG_TOLERANCE=0.01,MAX_SOURCE_GAP=0.005,ATLAS_MAX_AGE_MS=86700000,AGENT_GAS_MIN_BNB=0.02,VAULT_ADDRESS=0x190d9e1a4d9193371aa7b884db61bd93e71ae146,TOKEN_ADDRESS=0x3b6875dac9c9a42958f63cd541f8f410fb777595,SUPPLIER_ADDRESS=0xREPLACE,PAYMENT_AMOUNT=100" \
  --set-secrets "APPROVER_PRIVATE_KEY=${SP}-approver-private-key:${V_APPROVER},AGENT_PRIVATE_KEY=${SP}-agent-private-key:${V_AGENT},SEAL_API_KEY=${SP}-seal-api-key:${V_SEAL},CMC_API_KEY=${SP}-cmc-api-key:${V_CMC}" \
  --args=--dry-run
```

The job is created in dry-run mode (`--args=--dry-run`): it reads both prices and decides,
but connects to no payment chain, makes no Seal call, and writes the run to a file inside
the container, never to the bucket. A dry run cannot reach the public page: the run forces a
`file:` store whatever `ATLAS_RUNS_STORE` says, and the page API drops any run labelled
"dry run". Execute it by hand and read the result from the job log:

```sh
gcloud run jobs execute "$JOB" --project "$PROJECT" --region "$REGION" --wait
gcloud logging read "resource.type=cloud_run_job AND resource.labels.job_name=${JOB}" \
  --project "$PROJECT" --limit 50 --freshness 15m --format 'value(textPayload,jsonPayload)'
gcloud storage ls "gs://${BUCKET}/${PREFIX}/" 2>&1 | head    # expect nothing: the dry run wrote no object
```

Confirm in the logs that no key, token or API key appears. When the dry run is right, switch
to live runs and execute one by hand before scheduling:

```sh
gcloud run jobs update "$JOB" --project "$PROJECT" --region "$REGION" --args=""
gcloud run jobs describe "$JOB" --project "$PROJECT" --region "$REGION" --format 'value(spec.template.spec.template.spec.containers[0].args)'   # expect empty
gcloud run jobs execute "$JOB" --project "$PROJECT" --region "$REGION" --wait
```

A live run that exits 2 is a configuration error and has sent nothing: read the
`atlas_live_config_error` line. Check the result on BscScan (testnet), confirm the authorize
record's timestamp is before the transaction's block time, and verify both Seal records
offline before going on.

## 5. Scheduler (hourly, minute 17 UTC)

```sh
gcloud run jobs add-iam-policy-binding "$JOB" --project "$PROJECT" --region "$REGION" \
  --member "serviceAccount:${SCHED_SA}" --role roles/run.invoker

gcloud scheduler jobs create http "$SCHEDULER_JOB" --project "$PROJECT" \
  --location "$REGION" \
  --schedule "17 * * * *" --time-zone "Etc/UTC" \
  --http-method POST \
  --uri "https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run" \
  --oauth-service-account-email "$SCHED_SA" \
  --oauth-token-scope "https://www.googleapis.com/auth/cloud-platform" \
  --max-retry-attempts 0 --attempt-deadline 60s
```

With `--max-retries 0` on the job and `--max-retry-attempts 0` on the scheduler, a failed
run is not repeated on purpose. Duplicate executions can still happen: Cloud Scheduler can
deliver a trigger twice, and a manual `jobs execute` can land in the same hour. The run is
built for that. The invoice reference, the approval salt and the approval expiry are derived
from the UTC hour (`atlas-live-2026-12-06T17Z`), so two executions in one hour produce the
same approval digest and the vault's one-use rule refuses the second on chain
(`UsesExhausted`). The page shows it as a refusal. A manual live execution therefore uses up
that hour's payment.

## 6. Monitoring and alerts

Every run prints one JSON line to stdout (`jsonPayload` in Cloud Logging):

```json
{"severity":"INFO","event":"atlas_live_run","run_id":"...","dry_run":false,"decision":"pay","hold_reason":"none","vault_status":"paid","vault_reason":"","vault_tx":"0x...","seal_authorize_ok":true,"seal_authorize_outcome":"ALLOWED","seal_outcome_ok":true,"seal_hold_ok":null,"seal_ok":true,"agent_gas_bnb":0.48,"agent_gas_low":false,"pending_orphans":0,"duration_ms":21000}
```

Other events: `atlas_live_tx` (printed the moment a transaction hash exists, before the
broadcast), `atlas_live_store_failed` (carries the whole run, so a store failure loses
nothing), `atlas_live_pending_not_cleared`, `atlas_live_config_error`, `atlas_live_error`.

Create the log-based metrics:

```sh
BASE="resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${JOB}\""
metric() {  # $1 name, $2 description, $3 extra filter
  gcloud logging metrics create "$1" --project "$PROJECT" --description "$2" --log-filter "${BASE} AND $3"
}
metric atlas_live_paid        "Atlas live run: paid runs" \
  'jsonPayload.event="atlas_live_run" AND jsonPayload.vault_status="paid"'
metric atlas_live_seal_failed "Atlas live run: a Seal record was expected and not written" \
  'jsonPayload.event="atlas_live_run" AND jsonPayload.seal_ok=false'
metric atlas_live_gas_low     "Atlas live run: agent test BNB below AGENT_GAS_MIN_BNB" \
  'jsonPayload.event="atlas_live_run" AND jsonPayload.agent_gas_low=true'
metric atlas_live_needs_review "Atlas live run: unconfirmed or reverted transaction, orphaned pending marker, or store failure" \
  '((jsonPayload.event="atlas_live_run" AND (jsonPayload.vault_status="unconfirmed" OR jsonPayload.vault_status="reverted" OR jsonPayload.pending_orphans>0)) OR jsonPayload.event="atlas_live_store_failed" OR jsonPayload.event="atlas_live_pending_not_cleared")'
metric atlas_live_held        "Atlas live run: holds (for the dashboard, no alert)" \
  'jsonPayload.event="atlas_live_run" AND jsonPayload.decision="hold"'
```

Create a notification channel in the console (Monitoring, Alerting, Edit notification
channels), copy its full name into `ALERT_CHANNEL`, then create the alert policies. A
log-based metric appears in Monitoring after its first matching log line, so run the job once
before creating the policies that use one.

```sh
POL=$(mktemp -d)
# RES and the metric filters are written already escaped for JSON (\" stays \" inside the heredocs).
RES='resource.type = \"cloud_run_job\" AND resource.labels.job_name = \"'"${JOB}"'\"' 
threshold() {  # $1 file, $2 display name, $3 metric filter, $4 what to do
cat > "$POL/$1.json" <<JSON
{"displayName":"$2","combiner":"OR","notificationChannels":["${ALERT_CHANNEL}"],
 "documentation":{"content":"$4","mimeType":"text/markdown"},
 "conditions":[{"displayName":"$2","conditionThreshold":{
   "filter":"${RES} AND $3","comparison":"COMPARISON_GT","thresholdValue":0,"duration":"0s",
   "aggregations":[{"alignmentPeriod":"300s","perSeriesAligner":"ALIGN_SUM"}],
   "trigger":{"count":1}}}]}
JSON
}
absent() {  # $1 file, $2 display name, $3 metric filter, $4 seconds, $5 what to do
cat > "$POL/$1.json" <<JSON
{"displayName":"$2","combiner":"OR","notificationChannels":["${ALERT_CHANNEL}"],
 "documentation":{"content":"$5","mimeType":"text/markdown"},
 "conditions":[{"displayName":"$2","conditionAbsent":{
   "filter":"${RES} AND $3","duration":"$4s",
   "aggregations":[{"alignmentPeriod":"3600s","perSeriesAligner":"ALIGN_SUM"}],
   "trigger":{"count":1}}}]}
JSON
}
threshold failed "Atlas live: failed execution" \
  'metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"failed\"' \
  "A run exited non-zero. Read the job log for atlas_live_config_error, atlas_live_error or atlas_live_store_failed. If an atlas_live_tx line exists for that run, a transaction was signed: check it on the testnet explorer."
absent norun "Atlas live: no completed execution in 2 hours" \
  'metric.type = \"run.googleapis.com/job/completed_execution_count\" AND metric.labels.result = \"succeeded\"' 7200 \
  "The scheduler or the job has stopped. Check the scheduler job state and the last execution."
absent nopaid "Atlas live: no paid run in 6 hours" \
  'metric.type = \"logging.googleapis.com/user/atlas_live_paid\"' 21600 \
  "Runs are holding or not sending. Read hold_reason and vault_reason on the atlas_live_run lines: an expired CoinMarketCap key, Seal unavailable, no gas and an exhausted vault all look like this."
threshold seal "Atlas live: Seal record missing" \
  'metric.type = \"logging.googleapis.com/user/atlas_live_seal_failed\"' \
  "A run expected a Seal record and did not get one. No payment is sent without the authorize record. Check the Seal API key and the gateway."
threshold gas "Atlas live: agent gas low" \
  'metric.type = \"logging.googleapis.com/user/atlas_live_gas_low\"' \
  "The agent address is below AGENT_GAS_MIN_BNB test BNB. Top it up from the testnet faucet."
threshold review "Atlas live: a run needs review" \
  'metric.type = \"logging.googleapis.com/user/atlas_live_needs_review\"' \
  "An unconfirmed or reverted transaction, a pending marker that was never cleared, or a store failure. See Reconcile a pending run in the runbook."

for F in "$POL"/*.json; do
  python3 -m json.tool "$F" >/dev/null || { echo "bad JSON in $F"; exit 1; }
  gcloud monitoring policies create --project "$PROJECT" --policy-from-file "$F"
done
```

Notes on the two absence alerts: Monitoring needs to have seen the series at least once, so
they start working after the first successful run and the first paid run. "No paid run in 6
hours" also fires during a real market hold, which is the intended prompt to look.

Budget alert, scoped to this job and bucket by the `app=atlas-live` label. The amount is in
the billing account's own currency; 10 is about five times the estimate below.

```sh
gcloud billing budgets create --billing-account "$BILLING_ACCOUNT" \
  --display-name "Atlas live run" --budget-amount 10 \
  --filter-projects "projects/${PROJECT}" --filter-labels app=atlas-live \
  --threshold-rule percent=0.5 --threshold-rule percent=0.9 \
  --threshold-rule percent=1.0,basis=forecasted-spend
```

A budget sends email to billing admins; it does not stop spend. The kill switch does.

### Reconcile a pending run

Before a transaction is signed the run writes `${PREFIX}/pending/<run_id>.json` (invoice
reference, approval digest, salt, the authorize record's `action_id`) and deletes it once
the run is stored. A marker that stays means the run was killed, or the store failed, after
a transaction may have been sent.

```sh
gcloud storage ls "gs://${BUCKET}/${PREFIX}/pending/"
gcloud storage cat "gs://${BUCKET}/${PREFIX}/pending/RUN_ID.json"
gcloud logging read "resource.labels.job_name=${JOB} AND jsonPayload.run_id=\"RUN_ID\"" --project "$PROJECT" --freshness 7d
```

Look up the `atlas_live_tx` hash on the testnet explorer, or search the vault's events for
the approval digest. Write what happened in the private deploy note, then remove the marker
(`gcloud storage rm`). The approval in the marker is single use and expires two hours after
its hour started, so an orphaned run cannot pay later.

## Kill switch

On chain, independent of Google Cloud, and the step to reach for from a phone: the vault
owner or guardian calls `disableAgent(agent)` or `freeze()` on the vault. Every later submit
is refused by the vault itself.

Stop new runs (takes effect for the next minute 17):

```sh
gcloud scheduler jobs pause "$SCHEDULER_JOB" --project "$PROJECT" --location "$REGION"
```

Stop a run in progress:

```sh
gcloud run jobs executions list --job "$JOB" --project "$PROJECT" --region "$REGION" --limit 3
gcloud run jobs executions cancel EXECUTION_NAME --project "$PROJECT" --region "$REGION"
```

If the cancelled run had printed an `atlas_live_tx` line, a transaction was signed: follow
"Reconcile a pending run".

Stop payments and Seal calls but keep the job runnable:
`gcloud run jobs update "$JOB" --project "$PROJECT" --region "$REGION" --args=--dry-run`.
Dry runs write nothing to the bucket, so the page stops updating and the "no paid run"
alert fires; that is expected while paused this way.

Resume: `gcloud scheduler jobs resume "$SCHEDULER_JOB" --project "$PROJECT" --location "$REGION"`.

## Cost note (estimate, not a quote)

Assumes 720 runs a month at about 60 s each, 1 vCPU and 512 MiB, list prices as last seen;
check the pricing pages before approval.

| Item | Monthly estimate |
|---|---|
| Cloud Run job CPU: 720 x 60 s x 1 vCPU = 43,200 vCPU-seconds | about USD 0.80 before free tier |
| Cloud Run job memory: 43,200 s x 0.5 GiB = 21,600 GiB-seconds | about USD 0.05 |
| Cloud Scheduler: 1 job (3 free per billing account) | USD 0 to 0.10 |
| Secret Manager: 4 active versions, about 2,900 accesses | about USD 0.25 |
| Cloud Storage: a few MB, about 3,000 writes | under USD 0.05 |
| Artifact Registry: one image of a few hundred MB | about USD 0.05 |
| Cloud Build: one build per release | free tier |
| Logging and Monitoring: a few KB of logs per run, 5 log-based metrics, 6 alert policies | free tier at this volume |
| Total | roughly USD 1.50 a month, under USD 3 with margin |

Not Google spend, still budget: CoinMarketCap credits (about 1 to 2 calls a run, so roughly
1,500 credits a month against the plan's monthly allowance), test BNB for gas (free from
the faucet), and Seal transparency log growth (one leaf per hold, two per pay decision:
about 720 to 1,440 a month, permanent). Seal calls: at most 2 a run against a limit of 5 a
minute per key. The free tier is shared across the billing account, so other services may
already consume it; the numbers above assume none is left.

## Rollback

Every image is built from a commit on `origin/main` and deployed by digest. List and roll back:

```sh
gcloud artifacts docker images list "$IMAGE_BASE" --include-tags --project "$PROJECT" --format='table(version,tags,createTime)'
gcloud run jobs update "$JOB" --project "$PROJECT" --region "$REGION" --image "${IMAGE_BASE}@sha256:PREVIOUS_DIGEST"
```

Images built before 6 December 2026 wrote one Seal record after the payment. Do not roll
back to one: the page API drops runs in that shape.

Secrets roll back the same way: point `--update-secrets` at the previous version number.
Recorded runs are never deleted or rewritten as part of a rollback; a bad run stays in the
history and is explained, not hidden. Seal records are permanent by design.

Full teardown, when the reference is retired:

```sh
gcloud scheduler jobs delete "$SCHEDULER_JOB" --project "$PROJECT" --location "$REGION"
gcloud run jobs delete "$JOB" --project "$PROJECT" --region "$REGION"
for S in approver-private-key agent-private-key seal-api-key cmc-api-key; do
  gcloud secrets delete "${SP}-${S}" --project "$PROJECT"; done
gcloud iam service-accounts delete "$JOB_SA" --project "$PROJECT"
gcloud iam service-accounts delete "$SCHED_SA" --project "$PROJECT"
gcloud monitoring policies list --project "$PROJECT" --filter='displayName:"Atlas live"' --format='value(name)'   # delete each by name
for M in atlas_live_paid atlas_live_seal_failed atlas_live_gas_low atlas_live_needs_review atlas_live_held; do
  gcloud logging metrics delete "$M" --project "$PROJECT"; done
# Keep or delete the bucket and image repo by decision; the bucket holds the public run history.
```

Also disable the agent and approver addresses on the vault (below), so the retired keys can
no longer act even if a copy exists somewhere.

## Rotate the testnet keys

Do this on any suspicion of exposure, and when a person leaves the project.

1. Pause the scheduler (kill switch).
2. Make new keys straight into Secret Manager with the `newkey` function in step 3, once for
   `agent-private-key` and once for `approver-private-key`. Note the two new addresses; the
   function prints each new version number.
3. From the machine holding the vault owner key (`DEPLOYER_PRIVATE_KEY`, never in this job):
   - approver: `npm run add-approver -- 0xNEW_APPROVER`, then
     `npm run add-approver -- 0xOLD_APPROVER --remove`;
   - agent: call `setAgent(0xNEW_AGENT, true)` then `setAgent(0xOLD_AGENT, false)` on the
     vault. There is no script for this yet; `scripts/add-approver.ts` is the pattern.
4. Fund the new agent address with test BNB (below).
5. Point the job at the new versions:
   ```sh
   gcloud run jobs update "$JOB" --project "$PROJECT" --region "$REGION" \
     --update-secrets "APPROVER_PRIVATE_KEY=${SP}-approver-private-key:${V_APPROVER},AGENT_PRIVATE_KEY=${SP}-agent-private-key:${V_AGENT}"
   ```
6. Run one dry run and one live run by hand, then resume the scheduler.
7. Disable the old versions:
   `gcloud secrets versions disable OLD --secret "${SP}-agent-private-key" --project "$PROJECT"`
   (and the same for the approver). Destroy them after a week if nothing broke.

The Seal and CoinMarketCap keys rotate the same way (new version, update the job, disable
the old version), after issuing a new key at the provider and revoking the old one there.

## Top up testnet gas and test tokens

Read balances (no key needed):

```sh
# Test BNB on the agent address
curl -sS https://bsc-testnet-rpc.publicnode.com -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["0xAGENT","latest"]}'
```

Gas (test BNB): the agent address pays gas for each submit. Get test BNB from the BNB Chain
testnet faucet (the Telegram faucet; see the `bnb-testnet-wallet` skill) and send it to the
agent address. A week of hourly payments needs well under 1 test BNB at testnet gas prices;
keep a buffer. Each run logs the balance (`agent_gas_bnb`) and the "agent gas low" alert fires
below `AGENT_GAS_MIN_BNB`. If gas runs out, nothing is sent, which is safe but breaks the
reference.

Test token: `TestToken` at `0x3b6875dac9c9a42958f63cd541f8f410fb777595` has open minting
(a test contract). The vault was minted 1,000,000 at deploy. At `PAYMENT_AMOUNT=100` and
24 paid runs a day, that lasts more than a year. To add more, any testnet account calls
`mint(vault, amount)` on the token; it costs test BNB gas and nothing else. Never point any
of this at a mainnet token.

## What this job never holds

The vault owner key, the guardian key, any mainnet key, or any key reused from a laptop demo.
The image holds no secret; secrets are injected at run time and pinned by version. The run
loads `live/.env.live` for local use and never the repository root `.env`; no env file
enters the image (`live/.dockerignore`).
