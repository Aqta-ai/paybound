// SPDX-License-Identifier: Apache-2.0
// Regenerates site/samples/atlas-runs-sample.json with the real decide() and record builders, so
// the sample always has the shape and the args hashes the live run produces.
//   npx tsx test/live/make-sample.ts
// Sample data only: the addresses, hashes, action ids and signatures below are made up and are
// labelled as such. The file is for local page development (atlas.html?sample=1 on localhost)
// and is excluded from the deployment by site/.vercelignore.
import { writeFileSync } from "node:fs";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { ATLAS_FEED, ATLAS_MAX_AGE_MS, type AtlasQuote } from "../../agent/atlas.js";
import { approvalDigest } from "../../sdk/index.js";
import { decide } from "../../live/decide.js";
import {
  buildAuthorizeArgs, buildHoldArgs, buildOutcomeArgs, canonical, sha256Hex,
  SEAL_AGENT, SEAL_TOOL_AUTHORIZE, SEAL_TOOL_HOLD, SEAL_TOOL_OUTCOME,
} from "../../live/record.js";
import { approvalFor } from "../../live/run.js";
import type { ApprovalRef, CmcQuote, LiveRun, SealArgs, SealStep, VaultOutcome } from "../../live/types.js";

const hex = (n: number, len: number) => `0x${n.toString(16).padStart(len, "0")}`;
const VAULT = getAddress("0x190d9e1a4d9193371aa7b884db61bd93e71ae146");
const TOKEN = getAddress("0x3b6875dac9c9a42958f63cd541f8f410fb777595");
const AGENT = hex(0xa1, 40) as Address;
const APPROVER = hex(0xa2, 40) as Address;
const SUPPLIER = hex(0xa3, 40) as Address;
const LABELS = ["sample", "sample data, not a real run", "testnet payment", "test token"];
let actions = 0;

function atlasAt(answer: string, updated: string, n: number): AtlasQuote {
  return {
    source: "Atlas", symbol: "USDT", price: Number(formatUnits(BigInt(answer), 18)), lastUpdated: updated, chainId: 56, feed: ATLAS_FEED,
    block: String(70000000 + n * 100), blockHash: hex(n, 64), round: String(1200 + n), answer, decimals: 18,
  };
}
const cmcAt = (price: number, updated: string): CmcQuote => ({ source: "CoinMarketCap", symbol: "USDT", price, lastUpdated: updated });

function step(tool: string, args: SealArgs, at: string, outcome: "ALLOWED" | "BLOCKED" | null, error: string | null = null): SealStep {
  if (!outcome) return { tool, args, ref: null, error };
  const action_id = `00000000-0000-0000-0000-${String(++actions).padStart(12, "0")}`;
  const args_hash = sha256Hex(canonical(args));
  return {
    tool, args, error: null,
    ref: {
      action_id, args_hash, outcome,
      record: {
        v: "action-1", action_id, org_id: "00000000-0000-0000-0000-000000000000", session_id: "", intent_hash: "", agent: SEAL_AGENT, tool,
        args_hash, outcome, policy_applied: [], timestamp: at, public_key: "sample-not-a-real-key", signature: "sample-not-a-real-signature",
      },
    },
  };
}

type Spec = {
  n: number; started: string; atlas: AtlasQuote | null; atlas_error?: string; cmc: CmcQuote | null; cmc_error?: string;
  seal?: "ALLOWED" | "BLOCKED" | "unavailable"; vault?: (tx: string) => VaultOutcome;
};

function make(s: Spec): LiveRun {
  const started = new Date(s.started);
  const run_id = `${s.started}-sample${s.n}`;
  const decision = decide({ atlas: s.atlas, cmc: s.cmc, now: started, maxAtlasAgeMs: ATLAS_MAX_AGE_MS, pegTolerance: 0.01, maxGap: 0.005 });
  const sources = { atlas: s.atlas, atlas_error: s.atlas_error ?? null, cmc: s.cmc, cmc_error: s.cmc_error ?? null };
  const finished = new Date(started.getTime() + 14_000).toISOString();
  const base = { run_id, started_at: s.started, finished_at: finished, network: { payment_chain_id: 97, price_chain_id: 56 } as const, ...sources, decision };
  if (decision.action === "hold") {
    const labels = [...LABELS];
    const hold = step(SEAL_TOOL_HOLD, buildHoldArgs({ run_id, ...sources, decision, labels }), finished, "ALLOWED");
    return { ...base, approval: null, vault: { status: "not_sent", reason: "", tx: null, block: null }, seal_authorize: null, seal_outcome: null, seal_hold: hold, labels };
  }
  const labels = [...LABELS, "scripted testnet approver"];
  const { approval, invoiceRef } = approvalFor({ agent: AGENT, token: TOKEN, supplier: SUPPLIER, amount: parseUnits("100", 18) }, started);
  const ref: ApprovalRef = {
    invoice_ref: invoiceRef, digest: approvalDigest(VAULT, 97, approval), signer: APPROVER, signer_kind: "scripted testnet approver key",
    payee: SUPPLIER, amount: "100", token: TOKEN, vault: VAULT,
  };
  const authArgs = buildAuthorizeArgs({ run_id, ...sources, decision, labels }, ref);
  const authorize = s.seal === "unavailable"
    ? step(SEAL_TOOL_AUTHORIZE, authArgs, s.started, null, "The operation was aborted due to timeout")
    : step(SEAL_TOOL_AUTHORIZE, authArgs, s.started, s.seal ?? "ALLOWED");
  const vault: VaultOutcome = s.seal === "unavailable"
    ? { status: "not_sent", reason: "Seal unavailable", tx: null, block: null }
    : s.seal === "BLOCKED"
      ? { status: "not_sent", reason: "Seal refused", tx: null, block: null }
      : s.vault!(hex(0x10 + s.n, 64));
  const outcome = authorize.ref
    ? step(SEAL_TOOL_OUTCOME, buildOutcomeArgs({ run_id, invoice_ref: invoiceRef, authorize_action_id: authorize.ref.action_id, vault }), finished, "ALLOWED")
    : null;
  return { ...base, approval: ref, vault, seal_authorize: authorize, seal_outcome: outcome, seal_hold: null, labels };
}

const good = (n: number, minute: string) => ({
  atlas: atlasAt("998680000000000000", `2026-12-06T${minute}:10.000Z`, n),
});

const runs: LiveRun[] = [
  // Seal allowed, the vault paid.
  make({ n: 1, started: "2026-12-06T08:17:04.000Z", ...good(1, "07:41"), cmc: cmcAt(0.99859, "2026-12-06T08:16:00.000Z"),
    vault: (tx) => ({ status: "paid", reason: "", tx, block: "70000113" }) }),
  // The two sources disagreed: hold, one Seal record, no payment.
  make({ n: 2, started: "2026-12-06T09:17:03.000Z", atlas: atlasAt("999100000000000000", "2026-12-06T08:55:40.000Z", 2), cmc: cmcAt(0.9921, "2026-12-06T09:16:00.000Z") }),
  // Seal refused before the payment: nothing was sent.
  make({ n: 3, started: "2026-12-06T10:17:05.000Z", ...good(3, "09:41"), cmc: cmcAt(0.99861, "2026-12-06T10:16:00.000Z"), seal: "BLOCKED" }),
  // Seal did not answer: nothing was sent.
  make({ n: 4, started: "2026-12-06T11:17:02.000Z", ...good(4, "10:41"), cmc: cmcAt(0.9986, "2026-12-06T11:16:00.000Z"), seal: "unavailable" }),
  // The hour's payment went through at 12:17; this second execution in the same hour was refused by the vault.
  make({ n: 5, started: "2026-12-06T12:17:04.000Z", ...good(5, "11:41"), cmc: cmcAt(0.99859, "2026-12-06T12:16:00.000Z"),
    vault: (tx) => ({ status: "paid", reason: "", tx, block: "70000513" }) }),
  make({ n: 6, started: "2026-12-06T12:44:30.000Z", ...good(6, "11:41"), cmc: cmcAt(0.99858, "2026-12-06T12:43:00.000Z"),
    vault: (tx) => ({ status: "refused", reason: "UsesExhausted", tx, block: "70000613" }) }),
  // Atlas could not be read: hold.
  make({ n: 7, started: "2026-12-06T13:17:06.000Z", atlas: null, atlas_error: "Atlas RPC block time is out of range", cmc: cmcAt(0.99862, "2026-12-06T13:16:00.000Z") }),
];

const out = new URL("../../site/samples/atlas-runs-sample.json", import.meta.url);
writeFileSync(out, JSON.stringify(runs.reverse(), null, 2) + "\n");
console.log(`wrote ${runs.length} sample runs: ${runs.map((r) => `${r.decision.action}/${r.vault.status}`).join(", ")}`);
