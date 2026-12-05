// SPDX-License-Identifier: Apache-2.0
// One live run with every outside dependency injected (clock, price readers, payment chain,
// mainnet probe, Seal fetch, store, stdout), so the fail-closed paths can be tested offline.
//   1. Read the Atlas USDT/USD feed on BNB Smart Chain mainnet (read only) and CoinMarketCap.
//   2. Decide pay or hold. Market data can hold a payment; it never approves one.
//   3. Hold: one Seal record (tool ...hold) with the reading. No payment.
//   4. Pay: Seal first (tool ...authorize). Only when Seal returns a record whose outcome is
//      ALLOWED and whose args_hash matches does the agent submit to the Paybound vault on BSC
//      testnet (test token). Seal refusal, error or timeout means not_sent. The approval is
//      signed by the scripted testnet approver key, one approval per run; in a real deployment a
//      person would sign it.
//   5. After the vault outcome, a second Seal record (tool ...outcome) references the first.
//   6. Print the summary and one JSON log line, then append the run to the store.
// Seal records what was read and decided; it does not check that the price is correct.
// Exit code 0 on pay and on hold; 2 on configuration errors; 1 on bugs or a store failure.
import { getAddress, keccak256, parseUnits, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ATLAS_MAX_AGE_MS, type AtlasQuote } from "../agent/atlas.js";
import { approvalDigest, newApproval, type Approval, type Signature, type SignedApproval } from "../sdk/index.js";
import type { ApprovalRef, CmcQuote, Decision, LiveRun, SealStep, VaultOutcome } from "./types.js";
import { decide } from "./decide.js";
import {
  buildAuthorizeArgs,
  buildHoldArgs,
  buildOutcomeArgs,
  requestSealRecord,
  sealAllowed,
  SEAL_TOOL_AUTHORIZE,
  SEAL_TOOL_HOLD,
  SEAL_TOOL_OUTCOME,
} from "./record.js";
import { serialiseRun, type RunStore } from "./store.js";

export class ConfigError extends Error {}

export const PAYMENT_CHAIN_ID = 97 as const;
export const PRICE_CHAIN_ID = 56 as const;
export const DEFAULT_ATLAS_RPC = "https://bsc-dataseed.bnbchain.org";
export const DEFAULT_SEAL_API = "https://api.aqta.ai";
export const DRY_RUN_STORE = "file:live/out/runs.jsonl";
export const LIVE_DEFAULT_STORE = "file:.atlas-live/runs.jsonl";
export const RECEIPT_WAIT_MS = 90_000;
// No transaction is signed later than this into a run, so the receipt wait, the outcome record
// and the store writes still fit inside the job's task timeout.
export const SEND_DEADLINE_MS = 120_000;
// The approval for an hour expires two hours after that hour starts.
const APPROVAL_VALID_SECONDS = 7200;
const SIGNER_KIND = "scripted testnet approver key" as const;

export type PaymentConfig = {
  rpcUrl: string;
  vault: Address;
  token: Address;
  supplier: Address;
  amount: bigint;
  amountText: string;
  approverKey: Hex;
  agentKey: Hex;
  approver: Address;
  agent: Address;
  sealApiUrl: string;
  sealApiKey: string;
};

export type ChainOutcome = {
  status: "success" | "reverted";
  block: string;
  // The vault's own event in the receipt, or null when there was none.
  event: { name: "SpendExecuted" } | { name: "SpendQueued" } | { name: "SpendRefused"; reason: string } | null;
};

// The payment chain as this run uses it. live/chain.ts is the viem-backed version.
export interface PaymentChain {
  chainId(): Promise<number>;
  gasBalance(address: Address): Promise<bigint>;
  signApproval(approval: Approval): Promise<Signature>;
  // Signs the vault transaction locally. The hash is known before anything is broadcast.
  prepare(signed: SignedApproval): Promise<{ hash: Hex; send(): Promise<void> }>;
  // The receipt, or null when none arrived within timeoutMs.
  waitOutcome(hash: Hex, timeoutMs: number): Promise<ChainOutcome | null>;
}

export type MainnetState = { chainId: number; nonce: number; balance: bigint };
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type Deps = {
  env: Record<string, string | undefined>;
  dryRun: boolean;
  now: () => Date;
  suffix: () => string; // short random hex for the run_id
  out: (line: string) => void; // stdout, one line per call
  err: (line: string) => void; // stderr
  readAtlas: (rpcUrl: string) => Promise<AtlasQuote>;
  readCmc: () => Promise<CmcQuote>;
  fetch: FetchLike; // Seal API
  openStore: (spec: string) => RunStore;
  connect: (cfg: PaymentConfig) => PaymentChain;
  // Read only: chain id, transaction count and balance of an address on BNB Smart Chain mainnet.
  mainnetState: (rpcUrl: string, address: Address) => Promise<MainnetState>;
  manifest: () => { vault?: string; token?: string } | null; // deployments/bsc-testnet.local.json when present
};

// Error text that is stored and published: first line only, URLs removed (an RPC URL can carry an
// API key, and the store refuses any run containing a secret-like env value), capped at 200
// characters so composed messages stay inside the page API's 300 character limit.
export const msg = (e: unknown) =>
  (e instanceof Error ? e.message : String(e))
    .split(/\r?\n/)[0]
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .trim()
    .slice(0, 200);

const notSent = (reason: string): VaultOutcome => ({ status: "not_sent", reason, tx: null, block: null });

// The scheduled hour names the invoice, so two executions in the same hour build the same
// approval (same salt, same expiry, same digest) and the vault's one-use rule refuses the second.
export function invoiceRefFor(at: Date): string {
  return `atlas-live-${at.toISOString().slice(0, 13)}Z`;
}

export function approvalFor(cfg: Pick<PaymentConfig, "agent" | "token" | "supplier" | "amount">, at: Date): { invoiceRef: string; approval: Approval } {
  const invoiceRef = invoiceRefFor(at);
  const hourStart = Math.floor(at.getTime() / 3_600_000) * 3600;
  const approval = newApproval({
    agent: cfg.agent,
    token: cfg.token,
    recipient: cfg.supplier,
    amount: cfg.amount,
    now: hourStart,
    validForSeconds: APPROVAL_VALID_SECONDS,
    salt: keccak256(toHex(invoiceRef)),
  });
  return { invoiceRef, approval };
}

function reader(d: Deps) {
  const env = (k: string) => d.env[k]?.trim() || undefined;
  const need = (k: string) => {
    const v = env(k);
    if (!v) throw new ConfigError(`${k} is not set`);
    return v;
  };
  const number = (k: string, fallback: number, min: number, max: number): number => {
    const raw = env(k);
    const n = raw === undefined ? fallback : Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(`${k} must be a number between ${min} and ${max}`);
    return n;
  };
  return { env, need, number };
}

function amountFrom(env: (k: string) => string | undefined): { amount: bigint; amountText: string } {
  // PAYMENT_AMOUNT is the name in live/.env.live.example and the runbook; LIVE_AMOUNT is kept as an alias.
  const amountText = env("PAYMENT_AMOUNT") ?? env("LIVE_AMOUNT") ?? "25";
  if (!/^\d+(\.\d{1,18})?$/.test(amountText)) throw new ConfigError("PAYMENT_AMOUNT must be a positive decimal number");
  const amount = parseUnits(amountText, 18);
  if (amount <= 0n) throw new ConfigError("PAYMENT_AMOUNT must be above zero");
  return { amount, amountText };
}

export function paymentConfig(d: Deps): PaymentConfig {
  const { env, need } = reader(d);
  const manifest = d.manifest() ?? {};
  const vaultRaw = env("VAULT_ADDRESS") ?? manifest.vault;
  const tokenRaw = env("TOKEN_ADDRESS") ?? manifest.token;
  if (!vaultRaw || !tokenRaw) throw new ConfigError("set VAULT_ADDRESS and TOKEN_ADDRESS or provide deployments/bsc-testnet.local.json");
  const { amount, amountText } = amountFrom(env);
  const key = (k: string) => {
    const v = need(k);
    if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new ConfigError(`${k} is not a 32 byte hex key`);
    return v as Hex;
  };
  try {
    const approverKey = key("APPROVER_PRIVATE_KEY");
    const agentKey = key("AGENT_PRIVATE_KEY");
    const approver = privateKeyToAccount(approverKey).address;
    const agent = privateKeyToAccount(agentKey).address;
    // One key in both roles would let the agent write its own approvals.
    if (approver.toLowerCase() === agent.toLowerCase()) {
      throw new ConfigError("APPROVER_PRIVATE_KEY and AGENT_PRIVATE_KEY are the same key; the approver and the agent must be different addresses");
    }
    return {
      rpcUrl: need("BSC_TESTNET_RPC_URL"),
      vault: getAddress(vaultRaw),
      token: getAddress(tokenRaw),
      supplier: getAddress(need("SUPPLIER_ADDRESS")),
      amount,
      amountText,
      approverKey,
      agentKey,
      approver,
      agent,
      sealApiUrl: env("SEAL_API_URL") ?? DEFAULT_SEAL_API,
      // Seal comes before the payment, so a live run without a Seal key is a configuration error.
      sealApiKey: need("SEAL_API_KEY"),
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`invalid payment address: ${msg(e)}`);
  }
}

const checksum = (v: string | undefined): string => {
  try {
    return v ? getAddress(v) : "";
  } catch {
    return "";
  }
};

async function readSources(d: Deps, atlasRpc: string) {
  const [a, c] = await Promise.allSettled([d.readAtlas(atlasRpc), d.readCmc()]);
  return {
    atlas: a.status === "fulfilled" ? a.value : null,
    atlas_error: a.status === "rejected" ? msg(a.reason) : null,
    cmc: c.status === "fulfilled" ? c.value : null,
    cmc_error: c.status === "rejected" ? msg(c.reason) : null,
  };
}

function fromChain(hash: Hex, o: ChainOutcome | null, sendError: string | null): VaultOutcome {
  if (!o) {
    const why = sendError ? `broadcast error: ${sendError}` : `no receipt within ${RECEIPT_WAIT_MS / 1000} seconds`;
    return { status: "unconfirmed", reason: why, tx: hash, block: null };
  }
  if (o.status !== "success") return { status: "reverted", reason: "transaction reverted", tx: hash, block: o.block };
  if (o.event?.name === "SpendExecuted") return { status: "paid", reason: "", tx: hash, block: o.block };
  // Queued means the vault held the payment for later release: it is not paid in this run.
  if (o.event?.name === "SpendQueued") return { status: "refused", reason: "Queued", tx: hash, block: o.block };
  if (o.event?.name === "SpendRefused") return { status: "refused", reason: o.event.reason, tx: hash, block: o.block };
  return { status: "unconfirmed", reason: "no vault event in the transaction", tx: hash, block: o.block };
}

const stepOk = (s: SealStep | null): boolean | null => (s ? s.ref !== null : null);

export async function runOnce(d: Deps): Promise<number> {
  const { env, number } = reader(d);
  const t0 = d.now().getTime();
  const log = (o: Record<string, unknown>) => d.out(JSON.stringify(o));

  const pegTolerance = number("PEG_TOLERANCE", 0.01, 0, 0.5);
  const maxGap = number("MAX_SOURCE_GAP", 0.005, 0, 0.5);
  // ATLAS_MAX_AGE_MS can tighten the feed's own stale period, never loosen it.
  const maxAtlasAgeMs = number("ATLAS_MAX_AGE_MS", ATLAS_MAX_AGE_MS, 1, ATLAS_MAX_AGE_MS);
  const gasMinBnb = number("AGENT_GAS_MIN_BNB", 0.02, 0, 100);
  const atlasRpc = env("ATLAS_BSC_RPC_URL") ?? DEFAULT_ATLAS_RPC;

  // A dry run never writes to the shared store, whatever the environment says: its runs must
  // not reach the public page.
  const wanted = env("ATLAS_RUNS_STORE");
  const storeSpec = d.dryRun ? (wanted?.startsWith("file:") ? wanted : DRY_RUN_STORE) : wanted ?? LIVE_DEFAULT_STORE;

  // Configuration, the payment chain guard and the key checks run before any reading, so a
  // misconfigured scheduler fails loudly instead of recording holds forever.
  let cfg: PaymentConfig | null = null;
  let chain: PaymentChain | null = null;
  let blocker: string | null = null; // a reason no payment can be sent in this run
  let gasWei: bigint | null = null;
  if (!d.dryRun) {
    cfg = paymentConfig(d);
    chain = d.connect(cfg);
    let chainId: number | null = null;
    try {
      chainId = await chain.chainId();
    } catch {
      chainId = null; // unreachable: the run still records, and a pay decision becomes not_sent
    }
    if (chainId !== null && chainId !== PAYMENT_CHAIN_ID) {
      throw new ConfigError(`payment chain id is ${chainId}; this run pays on BSC testnet (97) only`);
    }
    if (chainId === null) blocker = "payment chain unreachable";

    // Testnet keys only. An address with any history or balance on BNB Smart Chain mainnet is a
    // key that has been used for real funds, and this run refuses to hold it.
    for (const [name, address] of [["APPROVER_PRIVATE_KEY", cfg.approver], ["AGENT_PRIVATE_KEY", cfg.agent]] as const) {
      let s: MainnetState;
      try {
        s = await d.mainnetState(atlasRpc, address);
      } catch {
        blocker ??= "mainnet key check unavailable";
        continue;
      }
      if (s.chainId !== PRICE_CHAIN_ID) {
        blocker ??= "mainnet key check unavailable";
        continue;
      }
      if (s.nonce !== 0 || s.balance !== 0n) {
        throw new ConfigError(`the ${name} address has a nonce of ${s.nonce} and a balance of ${s.balance} wei on BNB Smart Chain mainnet; this run accepts keys that were never used there`);
      }
    }
    try {
      gasWei = await chain.gasBalance(cfg.agent);
    } catch {
      gasWei = null;
    }
  }
  const store = d.openStore(storeSpec);
  let orphans: number | null = null;
  if (!d.dryRun) {
    try {
      orphans = (await store.listPending()).length;
    } catch {
      orphans = null;
    }
  }

  const started = d.now();
  const run_id = `${started.toISOString()}-${d.suffix()}`;
  const sources = await readSources(d, atlasRpc);

  let decision: Decision;
  try {
    decision = decide({ atlas: sources.atlas, cmc: sources.cmc, now: d.now(), maxAtlasAgeMs, pegTolerance, maxGap });
  } catch (e) {
    throw new Error(`decide failed: ${msg(e)}`);
  }
  // Fail closed on a malformed decision.
  if (decision.action !== "pay" && decision.action !== "hold") throw new Error("decide returned an unknown action");
  if (decision.action === "pay" && decision.reason !== "none") throw new Error("decide returned pay with a hold reason");

  const labels = ["testnet payment", "test token"];
  if (d.dryRun) labels.push("dry run");

  let vault: VaultOutcome = notSent("");
  let approvalRef: ApprovalRef | null = null;
  let seal_authorize: SealStep | null = null;
  let seal_outcome: SealStep | null = null;
  let seal_hold: SealStep | null = null;
  let pendingMarked = false;
  const sealOpts = cfg ? { apiUrl: cfg.sealApiUrl, apiKey: cfg.sealApiKey, fetch: d.fetch } : null;

  if (decision.action === "hold") {
    const args = buildHoldArgs({ run_id, ...sources, decision, labels });
    seal_hold = { tool: SEAL_TOOL_HOLD, args, ref: null, error: null };
    if (sealOpts) {
      try {
        seal_hold.ref = await requestSealRecord(SEAL_TOOL_HOLD, args, sealOpts);
      } catch (e) {
        seal_hold.error = msg(e);
      }
    }
  } else {
    labels.push("scripted testnet approver");
    const built = cfg ? approvalFor(cfg, started) : null;
    const invoiceRef = built?.invoiceRef ?? invoiceRefFor(started);
    approvalRef = {
      invoice_ref: invoiceRef,
      digest: cfg && built ? approvalDigest(cfg.vault, PAYMENT_CHAIN_ID, built.approval) : "",
      signer: cfg?.approver ?? "",
      signer_kind: SIGNER_KIND,
      payee: cfg?.supplier ?? checksum(env("SUPPLIER_ADDRESS")),
      amount: cfg?.amountText ?? amountFrom(env).amountText,
      token: cfg?.token ?? checksum(env("TOKEN_ADDRESS") ?? d.manifest()?.token),
      vault: cfg?.vault ?? checksum(env("VAULT_ADDRESS") ?? d.manifest()?.vault),
    };
    const authArgs = buildAuthorizeArgs({ run_id, ...sources, decision, labels }, approvalRef);
    seal_authorize = { tool: SEAL_TOOL_AUTHORIZE, args: authArgs, ref: null, error: null };

    if (d.dryRun || !cfg || !chain || !built || !sealOpts) vault = notSent("dry run");
    else if (blocker) vault = notSent(blocker);
    else {
      // Seal first. No record, or a record that is not ALLOWED for exactly these args, means no payment.
      try {
        seal_authorize.ref = await requestSealRecord(SEAL_TOOL_AUTHORIZE, authArgs, sealOpts);
      } catch (e) {
        seal_authorize.error = msg(e);
      }
      if (!seal_authorize.ref) vault = notSent("Seal unavailable");
      else if (!sealAllowed(seal_authorize.ref, authArgs)) vault = notSent("Seal refused");
      else {
        vault = await submitToVault(cfg, chain, built.approval, invoiceRef, approvalRef.digest, seal_authorize.ref.action_id);
      }
      // The second record: what the vault did, tied to the record made before the payment.
      if (seal_authorize.ref) {
        const outArgs = buildOutcomeArgs({ run_id, invoice_ref: invoiceRef, authorize_action_id: seal_authorize.ref.action_id, vault });
        seal_outcome = { tool: SEAL_TOOL_OUTCOME, args: outArgs, ref: null, error: null };
        try {
          seal_outcome.ref = await requestSealRecord(SEAL_TOOL_OUTCOME, outArgs, sealOpts);
        } catch (e) {
          seal_outcome.error = msg(e);
        }
      }
    }
  }

  async function submitToVault(c: PaymentConfig, ch: PaymentChain, approval: Approval, invoiceRef: string, digest: string, authorizeId: string): Promise<VaultOutcome> {
    if (d.now().getTime() - t0 > SEND_DEADLINE_MS) return notSent("run was too slow to send safely");
    let prepared: { hash: Hex; send(): Promise<void> };
    try {
      // The chain id is checked again right before signing.
      const chainId = await ch.chainId();
      if (chainId !== PAYMENT_CHAIN_ID) return notSent(`payment chain ${chainId} is not BSC testnet`);
      const signature = await ch.signApproval(approval);
      // The pending marker proves the store is writable and leaves a trace if this run is killed.
      try {
        await store.markPending({
          run_id,
          started_at: started.toISOString(),
          invoice_ref: invoiceRef,
          approval_digest: digest,
          salt: approval.salt,
          seal_authorize_action_id: authorizeId,
          agent: c.agent,
          vault: c.vault,
        });
        pendingMarked = true;
      } catch (e) {
        return notSent(`run store unavailable: ${msg(e)}`);
      }
      prepared = await ch.prepare({ vault: c.vault, chainId, approval, signatures: [signature], digest: digest as Hex });
    } catch (e) {
      return notSent(`submit failed before a transaction was signed: ${msg(e)}`);
    }
    // A transaction hash exists from here on. It is logged before the broadcast, so a run killed
    // at any later point still leaves the hash in the job log.
    log({ severity: "NOTICE", event: "atlas_live_tx", run_id, tx: prepared.hash, invoice_ref: invoiceRef, approval_digest: digest, seal_authorize_action_id: authorizeId });
    let sendError: string | null = null;
    try {
      await prepared.send();
    } catch (e) {
      sendError = msg(e); // the node may still have accepted it: wait for a receipt anyway
    }
    let outcome: ChainOutcome | null = null;
    try {
      outcome = await ch.waitOutcome(prepared.hash, RECEIPT_WAIT_MS);
    } catch {
      outcome = null;
    }
    return fromChain(prepared.hash, outcome, sendError);
  }

  // Fail closed on the record too: a transaction without an ALLOWED authorize record is a bug.
  if (vault.tx !== null && !(seal_authorize?.ref && sealAllowed(seal_authorize.ref, seal_authorize.args))) {
    throw new Error("a transaction exists without an allowed Seal record");
  }

  const run: LiveRun = {
    run_id,
    started_at: started.toISOString(),
    finished_at: d.now().toISOString(),
    network: { payment_chain_id: PAYMENT_CHAIN_ID, price_chain_id: PRICE_CHAIN_ID },
    ...sources,
    decision,
    approval: approvalRef,
    vault,
    seal_authorize,
    seal_outcome,
    seal_hold,
    labels,
  };

  // The summary and the structured line are printed before the store write, so a store failure
  // or a kill during the write still leaves the outcome in the job log.
  const price = (q: { price: number } | null) => (q ? String(q.price) : "unread");
  const sealText = (name: string, s: SealStep | null) => (s ? `${name} ${s.ref ? `${s.ref.outcome} ${s.ref.action_id}` : s.error ? `error: ${s.error}` : "not called"}` : "");
  const sealSummary = [sealText("authorize", seal_authorize), sealText("outcome", seal_outcome), sealText("hold", seal_hold)].filter(Boolean).join(", ") || "not called";
  d.out(
    [
      `${run_id}${d.dryRun ? " (dry run)" : ""}:`,
      `${decision.action}${decision.action === "hold" ? ` (${decision.reason})` : ""};`,
      `Atlas ${price(sources.atlas)}${sources.atlas ? ` at block ${sources.atlas.block}` : ""}, CoinMarketCap ${price(sources.cmc)};`,
      `vault ${vault.status}${vault.reason ? ` ${vault.reason}` : ""}${vault.tx ? ` ${vault.tx}` : ""};`,
      `Seal ${sealSummary}`,
    ].join(" "),
  );

  const gasBnb = gasWei === null ? null : Number(gasWei) / 1e18;
  // Expected records: a hold needs its hold record; a pay decision needs the authorize record,
  // and the outcome record whenever an authorize record exists. null in a dry run.
  const seal_ok = d.dryRun
    ? null
    : decision.action === "hold"
      ? stepOk(seal_hold) === true
      : stepOk(seal_authorize) === true && stepOk(seal_outcome) === true;
  const gas_low = gasBnb === null ? null : gasBnb < gasMinBnb;
  log({
    severity: !d.dryRun && (seal_ok === false || gas_low === true || vault.status === "unconfirmed" || vault.status === "reverted") ? "WARNING" : "INFO",
    event: "atlas_live_run",
    run_id,
    dry_run: d.dryRun,
    decision: decision.action,
    hold_reason: decision.reason,
    vault_status: vault.status,
    vault_reason: vault.reason,
    vault_tx: vault.tx,
    seal_authorize_ok: d.dryRun ? null : stepOk(seal_authorize),
    seal_authorize_outcome: seal_authorize?.ref?.outcome ?? null,
    seal_outcome_ok: d.dryRun ? null : stepOk(seal_outcome),
    seal_hold_ok: d.dryRun ? null : stepOk(seal_hold),
    seal_ok,
    agent_gas_bnb: gasBnb,
    agent_gas_low: gas_low,
    pending_orphans: orphans,
    duration_ms: d.now().getTime() - t0,
  });

  try {
    await store.append(run);
  } catch (e) {
    // The run is not lost: print it, unless it would leak a secret (then the reason alone).
    let printable: unknown = null;
    try {
      printable = JSON.parse(serialiseRun(run));
    } catch {
      printable = null;
    }
    log({ severity: "ERROR", event: "atlas_live_store_failed", run_id, error: msg(e), vault_status: vault.status, vault_tx: vault.tx, run: printable });
    return 1;
  }
  if (pendingMarked) {
    try {
      await store.clearPending(run_id);
    } catch (e) {
      log({ severity: "WARNING", event: "atlas_live_pending_not_cleared", run_id, error: msg(e) });
    }
  }
  return 0;
}

// The entrypoint's wrapper: maps errors to exit codes and never prints more than one clean line.
export async function main(d: Deps): Promise<number> {
  try {
    return await runOnce(d);
  } catch (e) {
    const config = e instanceof ConfigError;
    d.err(`${config ? "config error" : "error"}: ${msg(e)}`);
    d.out(JSON.stringify({ severity: "ERROR", event: config ? "atlas_live_config_error" : "atlas_live_error", error: msg(e) }));
    return config ? 2 : 1;
  }
}
