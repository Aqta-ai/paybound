// SPDX-License-Identifier: Apache-2.0
// Shared types for the Atlas live run: one scheduled run reads the Atlas USDT/USD feed on
// BNB Smart Chain mainnet (read only) and CoinMarketCap, decides pay or hold, submits the
// approved payment on BSC testnet when the market check passes and Seal has allowed it.
// Order on a pay decision: Seal first (authorize), then the vault, then a second Seal record of
// the vault outcome. A hold writes one Seal record and sends no payment. In this live run the
// approval is signed by a scripted testnet approver key, one approval per run; in a real deployment a
// person would sign it.
import type { AtlasQuote } from "../agent/atlas.js";

export type CmcQuote = { source: "CoinMarketCap"; symbol: "USDT"; price: number; lastUpdated: string };

// Why the agent held. "none" when it paid.
export type HoldReason =
  | "none"
  | "atlas_unreadable"
  | "atlas_stale"
  | "atlas_off_peg"
  | "cmc_unreadable"
  | "cmc_off_peg"
  | "sources_disagree";

export type Decision = {
  action: "pay" | "hold";
  reason: HoldReason;
  detail: string; // one plain sentence with the actual numbers, e.g. "Atlas 0.99868, CoinMarketCap 0.99859, gap 0.00009"
};

export type DecideInput = {
  atlas: AtlasQuote | null;
  cmc: CmcQuote | null;
  now: Date;
  maxAtlasAgeMs: number; // ATLAS_MAX_AGE_MS from agent/atlas.ts by default
  pegTolerance: number; // 0.01 = 1% from 1.00
  maxGap: number; // 0.005 = half a cent between the two sources
};

export type VaultOutcome = {
  // paid: the vault executed the payment. refused: the vault's own refusal event (reason is its
  // code), or "Queued". reverted: the transaction was mined and reverted. unconfirmed: a
  // transaction hash exists but no receipt or vault event was seen in this run. not_sent: no
  // transaction was signed (hold, Seal refused, Seal unavailable, dry run, or a failure before signing).
  status: "paid" | "refused" | "reverted" | "unconfirmed" | "not_sent";
  reason: string; // vault reason code on refusal (e.g. "UsesExhausted"), a plain reason otherwise, "" when none
  tx: string | null; // BSC testnet tx hash, null when not_sent
  block: string | null; // null when not_sent, and when unconfirmed without a receipt
};

export type SealArgs = Record<string, string | string[]>;

export type SealRecordRef = {
  action_id: string;
  args_hash: string; // equals sha256 of canonical(args), recomputed locally
  outcome: string; // the gateway's value: "ALLOWED" or "BLOCKED"
  record: unknown; // the full ACTION-v1 record as returned by Seal
};

// One call to Seal. args are always kept so the args_hash can be recomputed by anyone.
// ref is null when Seal was not called (dry run) or the call failed (error says why).
export type SealStep = {
  tool: string;
  args: SealArgs;
  ref: SealRecordRef | null;
  error: string | null;
};

// The approval a pay decision ran under. signer_kind is fixed in this live run: a scripted
// testnet key signs one approval per run. It is never a person.
export type ApprovalRef = {
  invoice_ref: string; // derived from the scheduled UTC hour, so a duplicate execution reuses it
  digest: string; // EIP-712 digest the vault checks; "" in a dry run (no keys loaded)
  signer: string; // approver address; "" in a dry run
  signer_kind: "scripted testnet approver key";
  payee: string;
  amount: string; // whole test tokens, decimal text
  token: string;
  vault: string;
};

export type LiveRun = {
  run_id: string; // ISO time + short random suffix
  started_at: string;
  finished_at: string;
  network: { payment_chain_id: 97; price_chain_id: 56 };
  atlas: AtlasQuote | null;
  atlas_error: string | null;
  cmc: CmcQuote | null;
  cmc_error: string | null;
  decision: Decision;
  approval: ApprovalRef | null; // null on a hold
  vault: VaultOutcome;
  // Pay decision: seal_authorize is requested BEFORE any transaction is signed; the payment is
  // submitted only when its ref exists, its outcome is ALLOWED and its args_hash matches.
  seal_authorize: SealStep | null;
  // Pay decision: written after the vault outcome, referencing seal_authorize's action_id.
  // null when there is no authorize record to reference.
  seal_outcome: SealStep | null;
  // Hold decision: one record with the reading; no payment.
  seal_hold: SealStep | null;
  labels: string[]; // always includes "testnet payment" and "test token"; "dry run" when no tx or Seal call was made
};

// Written to the store before a transaction is signed and removed once the run is stored, so a
// run killed in between leaves a trace that can be reconciled against the chain.
export type PendingRun = {
  run_id: string;
  started_at: string;
  invoice_ref: string;
  approval_digest: string;
  salt: string;
  seal_authorize_action_id: string;
  agent: string;
  vault: string;
};

// Modules:
//   live/decide.ts    decide(input: DecideInput): Decision
//   live/record.ts    buildAuthorizeArgs, buildOutcomeArgs, buildHoldArgs, canonical, requestSealRecord, sealAllowed
//   live/store.ts     RunStore { append, latest, markPending, clearPending, listPending }, storeFromEnv
//   live/run.ts       runOnce(deps): the whole run with injected clients, clock, fetch and store
//   live/chain.ts     the viem-backed payment chain and mainnet key probe used in production
//   live/run-once.ts  entrypoint: `tsx live/run-once.ts [--dry-run]`
