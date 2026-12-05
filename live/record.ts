// SPDX-License-Identifier: Apache-2.0
// Builds the Seal ACTION-v1 args for one live run and asks Seal to sign a record of them.
// Three tools, one per moment:
//   bnb.vault.atlas_live_run.authorize  before the payment. The agent submits to the vault only
//                                       when Seal returns a record whose outcome is ALLOWED.
//   bnb.vault.atlas_live_run.outcome    after the vault outcome, referencing the authorize record.
//   bnb.vault.atlas_live_run.hold       a hold: the reading and the reason, no payment.
// Seal records what was read and decided; it does not check that the Atlas price is correct.
// ACTION-v1 has no numerics, so every value is a string or an array of strings, and a missing
// value becomes "".
import { createHash } from "node:crypto";
import type { ApprovalRef, LiveRun, SealArgs, SealRecordRef, VaultOutcome } from "./types.js";

export const SEAL_TOOL_AUTHORIZE = "bnb.vault.atlas_live_run.authorize";
export const SEAL_TOOL_OUTCOME = "bnb.vault.atlas_live_run.outcome";
export const SEAL_TOOL_HOLD = "bnb.vault.atlas_live_run.hold";
export const SEAL_AGENT = "paybound-live/1.0";
export const SEAL_TIMEOUT_MS = 15_000;
// The gateway's outcome values for POST /v1/actions/authorize (gateway/app/main.py, authorize_action).
export const SEAL_ALLOWED = "ALLOWED";
export const SEAL_BLOCKED = "BLOCKED";

type Reading = Pick<LiveRun, "run_id" | "atlas" | "atlas_error" | "cmc" | "decision" | "labels">;
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// Canonical JSON for an object of strings and arrays of strings: sorted keys, no spaces.
// Byte for byte the same as scripts/seal-record-vault-decisions.ts.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function str(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "bigint" || typeof v === "boolean") return String(v);
  return "";
}

// The fields every record carries: which run, what was read, what was decided.
function readingArgs(run: Reading): SealArgs {
  const a = run.atlas;
  const cmcPrice = run.cmc && typeof run.cmc.price === "number" && Number.isFinite(run.cmc.price) ? run.cmc.price.toFixed(6) : "";
  return {
    chain_id_payment: "97",
    chain_id_price: "56",
    run_id: str(run.run_id),
    atlas_feed: str(a?.feed),
    atlas_block: str(a?.block),
    atlas_block_hash: str(a?.blockHash),
    atlas_round: str(a?.round),
    atlas_answer: str(a?.answer),
    atlas_decimals: str(a?.decimals),
    atlas_last_updated: str(a?.lastUpdated),
    atlas_error: str(run.atlas_error),
    cmc_price: cmcPrice,
    cmc_last_updated: str(run.cmc?.lastUpdated),
    decision: str(run.decision?.action),
    hold_reason: str(run.decision?.reason),
    decision_detail: str(run.decision?.detail),
    labels: Array.isArray(run.labels) ? run.labels.map(str) : [],
  };
}

// Before the payment: the exact payment the agent intends to submit and the readings behind it.
export function buildAuthorizeArgs(run: Reading, approval: ApprovalRef): SealArgs {
  return {
    ...readingArgs(run),
    invoice_ref: str(approval.invoice_ref),
    approval_digest: str(approval.digest),
    approval_signer: str(approval.signer).toLowerCase(),
    approval_signer_kind: str(approval.signer_kind),
    payee: str(approval.payee).toLowerCase(),
    amount: str(approval.amount),
    token: str(approval.token).toLowerCase(),
    vault: str(approval.vault).toLowerCase(),
  };
}

// After the vault outcome. authorize_action_id ties this record to the one made before the payment.
export function buildOutcomeArgs(input: { run_id: string; invoice_ref: string; authorize_action_id: string; vault: VaultOutcome }): SealArgs {
  return {
    chain_id_payment: "97",
    run_id: str(input.run_id),
    invoice_ref: str(input.invoice_ref),
    authorize_action_id: str(input.authorize_action_id),
    vault_status: str(input.vault?.status),
    vault_reason: str(input.vault?.reason),
    vault_tx: str(input.vault?.tx),
    vault_block: str(input.vault?.block),
  };
}

// A hold: the reading and why the agent held. No payment fields, because none was attempted.
export function buildHoldArgs(run: Reading): SealArgs {
  return readingArgs(run);
}

function assertStringArgs(args: SealArgs): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Seal args must be an object");
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") continue;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) continue;
    throw new Error(`Seal arg ${k} is not a string or an array of strings`);
  }
}

// Posts the args to Seal and checks the returned record binds exactly this tool and these args.
// Throws on any failure. A returned ref is a record, not permission: the caller must also check
// sealAllowed(ref) before a payment.
export async function requestSealRecord(
  tool: string,
  args: SealArgs,
  opts: { apiUrl: string; apiKey: string; timeoutMs?: number; fetch?: FetchLike },
): Promise<SealRecordRef> {
  const apiUrl = (opts.apiUrl || "").trim().replace(/\/+$/, "");
  const apiKey = (opts.apiKey || "").trim();
  if (!apiUrl) throw new Error("Seal API URL is not set");
  if (!apiKey) throw new Error("Seal API key is not set");
  if (typeof tool !== "string" || !tool) throw new Error("Seal tool is not set");
  assertStringArgs(args);
  const f: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const res = await f(`${apiUrl}/v1/actions/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ tool, agent: SEAL_AGENT, args }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? SEAL_TIMEOUT_MS),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || !body || !body.record || typeof body.record !== "object") throw new Error(`Seal returned ${res.status} without a record`);
  const record = body.record;
  const local = sha256Hex(canonical(args));
  if (record.args_hash !== local) throw new Error("Seal record args_hash does not match the local args");
  if (record.tool !== tool) throw new Error("Seal record names a different tool");
  if (record.agent !== SEAL_AGENT) throw new Error("Seal record names a different agent");
  const actionId = record.action_id;
  if (typeof actionId !== "string" || !actionId) throw new Error("Seal record has no action_id");
  if (body.action_id !== undefined && body.action_id !== actionId) throw new Error("Seal response and record disagree on action_id");
  const outcome = record.outcome;
  if (outcome !== SEAL_ALLOWED && outcome !== SEAL_BLOCKED) throw new Error("Seal record has an unknown outcome");
  // The signed record is the authority; a response whose top level disagrees with it is refused.
  if (body.outcome !== undefined && body.outcome !== outcome) throw new Error("Seal response and record disagree on the outcome");
  return { action_id: actionId, args_hash: local, outcome, record };
}

// True only for a record whose signed outcome is ALLOWED and whose args_hash is the local hash.
// Anything else, including a missing ref, is not permission to pay.
export function sealAllowed(ref: SealRecordRef | null | undefined, args: SealArgs): boolean {
  if (!ref || typeof ref !== "object") return false;
  const record = ref.record as { outcome?: unknown; args_hash?: unknown } | null;
  if (!record || typeof record !== "object") return false;
  const local = sha256Hex(canonical(args));
  return ref.outcome === SEAL_ALLOWED && record.outcome === SEAL_ALLOWED && ref.args_hash === local && record.args_hash === local;
}
