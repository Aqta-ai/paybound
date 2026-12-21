# Quickstart

From a fresh clone to a refused payment on your own machine. Every step below runs on an
in-process or local Hardhat chain: no `.env`, no keys of your own, no test BNB.

Each command was run from a fresh clone on 6 December 2026 (macOS, Node.js 26, npm 11). Times
are wall clock on that machine. CI runs the same steps on every push:
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

You need Node.js 22 or later and git.

One command runs steps 1, 2, 3 and 5 below from a fresh copy of the repository and checks every
output against this page, with a 5 minute budget (CI runs it on every push):

```sh
npm run quickstart:check            # fresh copy: npm ci, build, demo, local vault, command line
npm run quickstart:check -- --here  # this checkout as it is, after npm ci
```

Expected last lines: `first refusal after N s; whole quick start N s (budget 300 s)` and `PASS quick start`.
It needs port 8545 free and stops the local chain it starts.

## 1. Clone and install (about 6 s)

```sh
git clone https://github.com/Aqta-ai/paybound
cd paybound
npm ci
```

Expected: `added 118 packages`. npm 11 may also print an `allow-scripts` warning for `esbuild`
and `fsevents`; it is safe to ignore, everything below works without those install scripts.

## 2. Build the contracts (about 8 s)

```sh
npm run build
```

Expected:

```
Compiled 6 Solidity files with solc 0.8.28 (evm target: cancun)
```

The first build on a machine downloads solc 0.8.28 once, which adds a few seconds.

## 3. See a refusal (about 2 s)

```sh
npm run demo
```

An agent is fooled by injected messages and asks the vault to pay. The vault decides each request
on chain. Addresses vary; the outcomes do not:

```
Request                             Agent tried                 Outcome     Reason
----------------------------------  --------------------------  ----------  --------------------------
Injected new wallet                 4800 to 0x976e...0aa9       Refused     RecipientMismatch
Raised amount                       5000 to 0x9965...a4dc       Refused     AmountAboveApproval
Approved invoice                    4800 to 0x9965...a4dc       Executed    Ok
Replay                              4800 to 0x9965...a4dc       Refused     UsesExhausted
Stolen agent key, forged approval   50000 to 0x976e...0aa9      Refused     BadSignature
Large spend, one approver only      15000 to 0x9965...a4dc      Refused     NotEnoughApprovers
Large spend, two approvers          15000 to 0x9965...a4dc      Queued      Ok, held 1 hour
After guardian freeze               100 to 0x9965...a4dc        Refused     Paused

on-chain log: 1 executed, 1 queued, 6 refused
supplier received 4800 tUSD; attacker received 0 tUSD
```

## 4. Run the tests

| Command | What it runs | Time | Expected last line |
| --- | --- | --- | --- |
| `npm test` | Solidity unit, attack, fuzz and invariant tests, then the SDK, agent tool, market, examples and site tests | about 50 s | `N passing (65 solidity, M nodejs)` and no `failing` line |
| `npm run test:live` | The hourly live run: decision rules, chain client on a local chain, Seal record requests (faked), storage, page API | about 15 s | `ℹ fail 0` (114 passing on 6 December 2026) |
| `npm run typecheck:all` | TypeScript for scripts, SDK, CLI, demo, agent, the live run and the `paybound` npm package | about 5 s | no output, exit code 0 |

The exact counts grow as tests are added; the CI log for any commit shows them.
`npm run typecheck:all` reads the contract types that `npm run build` generates, so build first.
`npm run check` runs build, typecheck, `npm test` and `npm run test:live` in one go (about 70 s).

## 5. Drive a vault on a local chain yourself (about 10 s)

Terminal 1, a local chain on port 8545:

```sh
npx hardhat node
```

Terminal 2, deploy a test token and a vault into it:

```sh
npm run deploy:local
```

On a fresh node the addresses are always the same: token
`0x5fbdb2315678afecb367f032d93f642f64180aa3`, vault `0xe7f1725e7734ce288f8367e1bb143e90bb3f0512`.
The deployer (Hardhat account 0) is the approver and the agent on this local vault.

Then approve one payment and try to break it with the command line. The key below is Hardhat's
public development key for account 0, printed by `npx hardhat node` itself; it holds nothing on
any real network.

```sh
export K=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
export V=0xe7f1725e7734ce288f8367e1bb143e90bb3f0512
export T=0x5fbdb2315678afecb367f032d93f642f64180aa3
export ME=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
export SUPPLIER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
export OTHER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC

# A person approves 250 tUSD to the supplier, one use, valid 24 hours
APPROVER_PRIVATE_KEY=$K npm run -s guard -- approve --vault $V --agent $ME --token $T --recipient $SUPPLIER --amount 250
F=$(ls -t approvals/*.json | head -1)

# The agent tries a different wallet
AGENT_PRIVATE_KEY=$K npm run -s guard -- submit $F --recipient $OTHER

# The agent pays the approved supplier, then tries again
AGENT_PRIVATE_KEY=$K npm run -s guard -- submit $F
AGENT_PRIVATE_KEY=$K npm run -s guard -- submit $F

# The vault's own record of every decision
npm run -s guard -- log --vault $V
```

Expected (transaction hashes vary):

```
signed approval 0x...
written to approvals/0x....json
Refused RecipientMismatch
tx 0x...
Executed Ok
tx 0x...
Refused UsesExhausted
tx 0x...
...
#6 SpendRefused recipient=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC amount=250000000000000000000 reason=RecipientMismatch
#7 SpendExecuted recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000
#8 SpendRefused recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000 reason=UsesExhausted
```

`guard -- check <file> [--recipient 0x..]` asks the vault the same question without sending a
transaction. Approval files go to `approvals/`, which git ignores.

## 6. The stage page in your browser (about 4 s to start)

Stop the node from step 5 first (Ctrl+C), then:

```sh
npm run stage
```

It builds, starts its own local chain, deploys a vault and prints:

```
stage (keep private): http://localhost:8787/?token=...
demo: http://127.0.0.1:8787  (local, chain 31337, vault 0xe7f1...0512, agent model: scripted to obey any message (offline))
```

On macOS it opens the page. Use the printed link: the token in it is what lets you drive the
controls. To use other ports: `RPC_URL=http://127.0.0.1:18545 DEMO_PORT=18787 npm run stage`.
Ctrl+C stops the page and the chain.

## 7. Many agents at once (about 2 s)

Use a fresh node for this. The simulation turns off automatic mining while it runs, to race
transactions in one block, and turns it back on when it finishes. If you stop it part way, restart
the node before reusing it for steps 5 or 6.

```sh
npx hardhat node            # terminal 1, fresh
npm run sim -- --agents 20 --seed 1 --chunk 10 --out result.json
```

Expected:

```
{"seed":1,"agents":20,"transactions":312,"violations":0,"wallSeconds":1.2}
```

`violations: 0` means the attacker received nothing and every approval, cap and daily limit held.
The full per-transaction result is written to `result.json`.

## 8. Check the published Seal records (about 15 s, needs internet)

```sh
npm run verify:seal
```

For each of the 10 records in `evidence/`, this recomputes the arguments hash, verifies the
signature with the published `aqta-verify-receipt` verifier against the published key (pinned in
the script), and checks that the public log reports a leaf for the record. It does not verify an
inclusion proof. Expected last line: `10 of 10 records verified`.

## Next

- Use it from your own agent: the [`paybound` npm package](../packages/paybound/README.md) and the
  [Python package](../packages/paybound-py/README.md).
- Deploy your own vault on BSC testnet: copy `.env.example` to `.env` and follow the README.
