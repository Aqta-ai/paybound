// Reads, never writes: the latest Atlas live runs, read from ATLAS_RUNS_URL (the public latest.json the
// hourly run writes to Cloud Storage). Each run is rebuilt field by field from the LiveRun shape
// in live/types.ts; anything not in that shape is dropped, never passed through.
// Price data from Atlas is real BNB Smart Chain mainnet data. Payments are on BSC testnet with a
// test token, under an approval signed by a scripted testnet approver key. A Seal record shows what
// was read and decided; it does not say the price was correct.
//
// Order the page relies on, checked here before a run is shown: on a pay decision Seal is asked
// first, and a run with a transaction but no ALLOWED authorize record is dropped.
//
// Dry runs are never shown, in any environment. site/samples/atlas-runs-sample.json is for local
// page development (atlas.html?sample=1 on localhost reads it directly) and is excluded from the
// deployment by site/.vercelignore; a sample URL or a run labelled "sample" is refused on Vercel.
import { createHash } from "node:crypto";

const MAX_RUNS = 48;
const HOLD_REASONS = ["none", "atlas_unreadable", "atlas_stale", "atlas_off_peg", "cmc_unreadable", "cmc_off_peg", "sources_disagree"];
const VAULT_STATUS = ["paid", "refused", "reverted", "unconfirmed", "not_sent"];
const TOOL_AUTHORIZE = "bnb.vault.atlas_live_run.authorize";
const TOOL_OUTCOME = "bnb.vault.atlas_live_run.outcome";
const TOOL_HOLD = "bnb.vault.atlas_live_run.hold";
// The gateway's outcome values for POST /v1/actions/authorize.
const SEAL_OUTCOMES = ["ALLOWED", "BLOCKED"];
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const RECORD_FIELDS = ["v", "action_id", "org_id", "session_id", "intent_hash", "agent", "tool", "args_hash", "outcome", "policy_applied", "timestamp", "public_key", "signature"];
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DIGITS = /^\d{1,40}$/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// A string of bounded length, or undefined. Never truncated: a cut hash would look real.
const str = (v, max = 300) => (typeof v === "string" && v.length <= max ? v : undefined);
const strOrNull = (v, max) => (v === null ? null : str(v, max));
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const iso = (v) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : undefined);

function atlasQuote(a) {
  if (!isObj(a)) return undefined;
  const q = {
    source: a.source === "Atlas" ? "Atlas" : undefined,
    symbol: a.symbol === "USDT" ? "USDT" : undefined,
    price: num(a.price),
    lastUpdated: iso(a.lastUpdated),
    chainId: a.chainId === 56 ? 56 : undefined,
    feed: typeof a.feed === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.feed) ? a.feed : undefined,
    block: typeof a.block === "string" && DIGITS.test(a.block) ? a.block : undefined,
    blockHash: typeof a.blockHash === "string" && HEX32.test(a.blockHash) ? a.blockHash : undefined,
    round: typeof a.round === "string" && DIGITS.test(a.round) ? a.round : undefined,
    answer: typeof a.answer === "string" && DIGITS.test(a.answer) ? a.answer : undefined,
    decimals: a.decimals === 18 ? 18 : undefined,
  };
  return Object.values(q).some((v) => v === undefined) ? undefined : q;
}

function cmcQuote(c) {
  if (!isObj(c)) return undefined;
  const q = { source: c.source === "CoinMarketCap" ? "CoinMarketCap" : undefined, symbol: c.symbol === "USDT" ? "USDT" : undefined, price: num(c.price), lastUpdated: iso(c.lastUpdated) };
  return Object.values(q).some((v) => v === undefined) ? undefined : q;
}

function decision(d) {
  if (!isObj(d)) return undefined;
  if (d.action !== "pay" && d.action !== "hold") return undefined;
  if (!HOLD_REASONS.includes(d.reason)) return undefined;
  // A payment needs reason "none"; a hold needs a real reason.
  if ((d.action === "pay") !== (d.reason === "none")) return undefined;
  const detail = str(d.detail, 500);
  return detail === undefined ? undefined : { action: d.action, reason: d.reason, detail };
}

function vault(v) {
  if (!isObj(v) || !VAULT_STATUS.includes(v.status)) return undefined;
  const out = { status: v.status, reason: str(v.reason, 300), tx: v.tx === null ? null : typeof v.tx === "string" && HEX32.test(v.tx) ? v.tx : undefined, block: v.block === null ? null : typeof v.block === "string" && DIGITS.test(v.block) ? v.block : undefined };
  if (Object.values(out).some((x) => x === undefined)) return undefined;
  if (out.status === "not_sent") return out.tx === null && out.block === null ? out : undefined;
  // Every other status has a transaction. Only "unconfirmed" may lack a block (no receipt was seen).
  if (out.tx === null) return undefined;
  if (out.block === null && out.status !== "unconfirmed") return undefined;
  return out;
}

// Seal args are kept whole or not at all: dropping one key would break the args_hash check.
function sealArgs(a) {
  if (a === null) return null;
  if (!isObj(a)) return undefined;
  const keys = Object.keys(a);
  if (keys.length > 64) return undefined;
  const out = {};
  for (const k of keys) {
    if (!/^[a-z0-9_]{1,64}$/.test(k)) return undefined;
    const v = a[k];
    if (typeof v === "string" && v.length <= 600) out[k] = v;
    else if (Array.isArray(v) && v.length <= 16 && v.every((x) => typeof x === "string" && x.length <= 600)) out[k] = [...v];
    else return undefined;
  }
  return out;
}

// The ACTION-v1 record is kept whole (its 13 fields) or not at all, so its signature stays checkable.
function actionRecord(r) {
  if (!isObj(r)) return null;
  const out = {};
  for (const f of RECORD_FIELDS) {
    const v = r[f];
    if (f === "policy_applied") {
      if (!Array.isArray(v) || v.length > 32 || !v.every((x) => typeof x === "string" && x.length <= 200)) return null;
      out[f] = [...v];
    } else {
      if (typeof v !== "string" || v.length > 300) return null;
      out[f] = v;
    }
  }
  return out;
}

// Canonical JSON for an object of strings and arrays of strings: sorted keys, no spaces (live/record.ts).
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

// A record is shown only when it binds the tool and the exact args shown beside it.
function sealRef(s, tool, args) {
  if (s === null) return null;
  if (!isObj(s)) return undefined;
  const record = actionRecord(s.record);
  const out = { action_id: str(s.action_id, 64), args_hash: typeof s.args_hash === "string" && /^[0-9a-f]{64}$/.test(s.args_hash) ? s.args_hash : undefined, outcome: SEAL_OUTCOMES.includes(s.outcome) ? s.outcome : undefined, record };
  if (!out.action_id || out.args_hash === undefined || out.outcome === undefined || record === null) return undefined;
  if (record.tool !== tool || record.outcome !== out.outcome || record.action_id !== out.action_id || record.args_hash !== out.args_hash) return undefined;
  if (createHash("sha256").update(canonical(args), "utf8").digest("hex") !== out.args_hash) return undefined;
  return out;
}

// One call to Seal: { tool, args, ref, error }. null means the step did not apply to this run.
function sealStep(s, tool) {
  if (s === null) return null;
  if (!isObj(s) || s.tool !== tool) return undefined;
  const args = sealArgs(s.args);
  if (!args) return undefined;
  const out = { tool, args, ref: sealRef(s.ref, tool, args), error: strOrNull(s.error, 300) };
  return out.ref === undefined || out.error === undefined ? undefined : out;
}

// The approval a pay decision ran under. signer_kind is fixed: a scripted testnet key, never a person.
function approvalRef(a) {
  if (a === null) return null;
  if (!isObj(a)) return undefined;
  const addr = (v) => (typeof v === "string" && (v === "" || ADDRESS.test(v)) ? v : undefined);
  const out = {
    invoice_ref: typeof a.invoice_ref === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(a.invoice_ref) ? a.invoice_ref : undefined,
    digest: typeof a.digest === "string" && (a.digest === "" || HEX32.test(a.digest)) ? a.digest : undefined,
    signer: addr(a.signer),
    signer_kind: a.signer_kind === "scripted testnet approver key" ? a.signer_kind : undefined,
    payee: addr(a.payee),
    amount: typeof a.amount === "string" && /^\d{1,30}(\.\d{1,18})?$/.test(a.amount) ? a.amount : undefined,
    token: addr(a.token),
    vault: addr(a.vault),
  };
  return Object.values(out).some((v) => v === undefined) ? undefined : out;
}

function liveRun(r) {
  if (!isObj(r)) return undefined;
  const run = {
    run_id: str(r.run_id, 80),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    network: isObj(r.network) && r.network.payment_chain_id === 97 && r.network.price_chain_id === 56 ? { payment_chain_id: 97, price_chain_id: 56 } : undefined,
    atlas: r.atlas === null ? null : atlasQuote(r.atlas),
    atlas_error: strOrNull(r.atlas_error, 300),
    cmc: r.cmc === null ? null : cmcQuote(r.cmc),
    cmc_error: strOrNull(r.cmc_error, 300),
    decision: decision(r.decision),
    vault: vault(r.vault),
    approval: approvalRef(r.approval),
    seal_authorize: sealStep(r.seal_authorize, TOOL_AUTHORIZE),
    seal_outcome: sealStep(r.seal_outcome, TOOL_OUTCOME),
    seal_hold: sealStep(r.seal_hold, TOOL_HOLD),
    labels: Array.isArray(r.labels) && r.labels.length <= 16 && r.labels.every((l) => typeof l === "string" && l.length <= 80) ? [...r.labels] : undefined,
  };
  if (Object.values(run).some((v) => v === undefined)) return undefined;
  // Fail closed on display too: a run that says it paid without a paid vault outcome is not shown.
  if (run.vault.status === "paid" && run.decision.action !== "pay") return undefined;
  if (run.decision.action === "hold") {
    // A hold has no payment: nothing sent, no approval, no authorize or outcome record.
    if (run.vault.status !== "not_sent" || run.approval !== null || run.seal_authorize !== null || run.seal_outcome !== null) return undefined;
  } else {
    if (run.seal_hold !== null || run.approval === null || run.seal_authorize === null) return undefined;
  }
  // Seal comes before the payment: a transaction needs an ALLOWED authorize record for this run.
  const auth = run.seal_authorize && run.seal_authorize.ref;
  if (run.vault.tx !== null) {
    if (!auth || auth.outcome !== "ALLOWED") return undefined;
    if (run.seal_authorize.args.run_id !== run.run_id || run.seal_authorize.args.approval_digest !== run.approval.digest) return undefined;
  }
  // The outcome record must point at this run's authorize record and say what the vault did.
  if (run.seal_outcome !== null) {
    const o = run.seal_outcome.args;
    if (!auth || o.authorize_action_id !== auth.action_id || o.run_id !== run.run_id) return undefined;
    if (o.vault_status !== run.vault.status || o.vault_tx !== (run.vault.tx ?? "")) return undefined;
  }
  return run;
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("allow", "GET");
    res.setHeader("cache-control", "no-store");
    return res.status(405).json({ error: "Use GET." });
  }
  res.setHeader("cache-control", "public, s-maxage=60, stale-while-revalidate=300");
  // Production and preview deployments both refuse sample data; only local development may read it.
  const deployed = process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview";
  const url = (process.env.ATLAS_RUNS_URL || "").trim();
  const unavailable = () => res.status(200).json({ runs: [], status: "unavailable" });
  if (!url || !/^https?:\/\//.test(url)) return unavailable();
  if (deployed && (!url.startsWith("https://") || /sample/i.test(url))) return unavailable();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" }, redirect: "error" });
    if (!r.ok) return unavailable();
    const data = await r.json();
    if (!Array.isArray(data)) return unavailable();
    const runs = [];
    for (const item of data) {
      if (runs.length >= MAX_RUNS) break;
      const run = liveRun(item);
      if (!run) continue;
      // A dry run could never pay; it is not a run of the live reference and is never shown.
      if (run.labels.some((l) => /dry.?run/i.test(l))) continue;
      if (deployed && run.labels.some((l) => /sample/i.test(l))) continue;
      runs.push(run);
    }
    return res.status(200).json({ runs, status: "ok" });
  } catch {
    return unavailable();
  }
}
