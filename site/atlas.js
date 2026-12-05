// SPDX-License-Identifier: Apache-2.0
// Atlas live page: fetches /api/atlas-runs ({ runs: LiveRun[], status }) and renders each run.
// Every run field is written with textContent; nothing from the API is parsed as HTML.

// Local page development: ?sample=1 on localhost reads the static sample array instead of the API.
// The sample file is excluded from the deployment (site/.vercelignore), and this switch is off
// on any other host.
const LOCAL = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const SAMPLE = LOCAL && new URLSearchParams(location.search).get("sample") === "1";
const API = SAMPLE ? "/samples/atlas-runs-sample.json" : "/api/atlas-runs";
const VERIFY_URL = "https://app.aqta.ai/verify";
const PROOF_URL = "https://api.aqta.ai/v1/public/transparency/proof/";
const TX_URL = "https://testnet.bscscan.com/tx/";
const REFRESH_MS = 5 * 60 * 1000;
const MAX_RUNS = 48;

const HOLD_TEXT = {
  none: "Both price checks passed.",
  atlas_unreadable: "Held: the Atlas price could not be read.",
  atlas_stale: "Held: the Atlas price was stale.",
  atlas_off_peg: "Held: the Atlas price was off peg.",
  cmc_unreadable: "Held: the CoinMarketCap price could not be read.",
  cmc_off_peg: "Held: the CoinMarketCap price was off peg.",
  sources_disagree: "Held: Atlas and CoinMarketCap disagreed.",
};

const $ = (id) => document.getElementById(id);
const listEl = $("runs");
const stateEl = $("state");
const metaEl = $("meta");
const refreshBtn = $("refresh");
let loading = false;

function el(tag, opts = {}, ...kids) {
  const n = document.createElement(tag);
  if (opts.className) n.className = opts.className;
  if (opts.text != null) n.textContent = String(opts.text);
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) n.setAttribute(k, String(v));
  for (const k of kids) if (k) n.append(k);
  return n;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : "");
const isTx = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const isId = (v) => typeof v === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(v);

function parseTime(v) {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}

function fmtTime(ms) {
  try {
    return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return new Date(ms).toISOString();
  }
}

function fmtAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const m = Math.round(ms / 60000);
  if (m < 1) return "under a minute old";
  if (m < 60) return `${m} min old`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 48) return rm ? `${h} h ${rm} min old` : `${h} h old`;
  return `${Math.round(h / 24)} days old`;
}

function fmtPrice(v) {
  return typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(5)} USD` : "";
}

function short(v, a = 10, b = 6) {
  return v.length > a + b + 1 ? `${v.slice(0, a)}...${v.slice(-b)}` : v;
}

// Paid, Refused, Queued and Reverted come from the vault's own transaction. Unconfirmed means a
// transaction was signed but no outcome was seen. Not sent means the agent decided to pay and
// nothing was signed (Seal refused or could not be reached, or a failure before signing).
function outcome(run) {
  const vault = isObj(run.vault) ? run.vault : {};
  const decision = isObj(run.decision) ? run.decision : {};
  if (vault.status === "paid") return { key: "paid", label: "Paid" };
  if (vault.status === "refused") return { key: "refused", label: str(vault.reason) === "Queued" ? "Queued" : "Refused" };
  if (vault.status === "reverted") return { key: "refused", label: "Reverted" };
  if (vault.status === "unconfirmed") return { key: "held", label: "Unconfirmed" };
  if (decision.action === "pay") return { key: "held", label: "Not sent" };
  return { key: "held", label: "Held" };
}

function reasonText(run, oc) {
  const vault = isObj(run.vault) ? run.vault : {};
  const decision = isObj(run.decision) ? run.decision : {};
  const detail = str(decision.detail);
  const code = str(vault.reason);
  if (oc.label === "Paid") return `Seal allowed the payment, then the vault paid it under the scripted testnet approval. ${detail || HOLD_TEXT.none}`;
  if (oc.label === "Queued") return "Seal allowed the payment, then the vault queued it for later release. It was not paid in this run.";
  if (oc.label === "Refused") {
    const why = code === "UsesExhausted" ? " The approval for this hour had already been used." : "";
    return `Seal allowed the payment, then the vault refused it${code ? ` (${code})` : ""}.${why}`;
  }
  if (oc.label === "Reverted") return "The testnet transaction was mined and reverted. Nothing was paid.";
  if (oc.label === "Unconfirmed") return "A testnet transaction was signed, but this run did not see the vault's outcome. Check it on the explorer.";
  if (oc.label === "Not sent") {
    if (code === "Seal refused") return "Seal refused the payment before it was sent, so nothing was sent.";
    if (code === "Seal unavailable") return "Seal could not be reached before the payment, so nothing was sent.";
    return `The price checks passed, but nothing was sent${code ? `: ${code}` : ""}.`;
  }
  // The decision detail already names the reason with its numbers; the short text is the fallback.
  if (detail) return `Held. ${detail}`;
  return HOLD_TEXT[decision.reason] || "Held: the run did not complete its checks.";
}

// One Seal record cell: the action id, what Seal answered, and the links to check it.
function sealCell(label, step, showOutcome) {
  const ref = isObj(step) && isObj(step.ref) ? step.ref : null;
  if (!ref || !isId(ref.action_id)) {
    return kv(label, isObj(step) && step.error ? "Not recorded in this run" : "Not available");
  }
  const said = showOutcome ? (ref.outcome === "ALLOWED" ? "Allowed " : ref.outcome === "BLOCKED" ? "Refused " : "") : "";
  const box = el("span", {}, said ? document.createTextNode(said) : null, el("span", { className: "atl-mono", text: short(ref.action_id, 12, 6) }));
  const links = el("small", {},
    extLink(VERIFY_URL, "Verify"),
    document.createTextNode(" · "),
    extLink(PROOF_URL + encodeURIComponent(ref.action_id), "Log entry"));
  return kv(label, box, links);
}

const sentence = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function kv(label, ...vals) {
  const dd = el("dd");
  let any = false;
  for (const v of vals) {
    if (v == null || v === "") continue;
    any = true;
    dd.append(typeof v === "string" ? document.createTextNode(v) : v);
  }
  if (!any) dd.textContent = "Not available";
  return el("div", {}, el("dt", { text: label }), dd);
}

function extLink(href, text, mono = false) {
  const a = el("a", { text, className: mono ? "atl-mono" : "", attrs: { href, target: "_blank", rel: "noopener" } });
  a.append(el("span", { className: "sr", text: " (opens in a new tab)" }));
  return a;
}

function downloadRun(run) {
  const blob = new Blob([JSON.stringify(run, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const safe = (str(run.run_id) || "run").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
  const a = el("a", { attrs: { href: url, download: `atlas-run-${safe}.json` } });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderRun(run) {
  const oc = outcome(run);
  const started = parseTime(run.started_at);
  const finished = parseTime(run.finished_at);
  const when = started ?? finished;

  const head = el("div", { className: "atl-head" },
    el("span", { className: `atl-badge ${oc.key}`, text: oc.label }));
  if (when != null) head.append(el("time", { text: fmtTime(when), attrs: { datetime: new Date(when).toISOString() } }));
  if (Array.isArray(run.labels)) {
    for (const l of run.labels.slice(0, 6)) if (typeof l === "string" && l) head.append(el("span", { className: "atl-tag", text: sentence(l) }));
  }

  const dl = el("dl", { className: "atl-kv" });

  // Atlas reading.
  const atlas = isObj(run.atlas) ? run.atlas : null;
  if (atlas) {
    const updated = parseTime(atlas.lastUpdated);
    const ref = started ?? finished;
    const age = updated != null && ref != null ? fmtAge(ref - updated) : "";
    const sub = el("small", { text: [isId(atlas.round) ? `Round ${short(atlas.round, 8, 6)}` : "", age ? `${age} when read` : ""].filter(Boolean).join(" · ") });
    dl.append(kv("Atlas price (BNB Smart Chain mainnet)", fmtPrice(atlas.price), sub.textContent ? sub : null));
  } else {
    dl.append(kv("Atlas price (BNB Smart Chain mainnet)", "Could not be read"));
  }

  // CoinMarketCap reading.
  const cmc = isObj(run.cmc) ? run.cmc : null;
  dl.append(kv("CoinMarketCap price", cmc ? fmtPrice(cmc.price) : "Could not be read"));

  // Testnet payment.
  const vault = isObj(run.vault) ? run.vault : {};
  if (isTx(vault.tx)) {
    dl.append(kv("Testnet transaction", extLink(TX_URL + vault.tx, short(vault.tx), true)));
  } else {
    dl.append(kv("Testnet transaction", vault.status === "not_sent" ? "Not sent" : "Not available"));
  }

  // Seal records. A pay decision has two: one made before the payment and one of the vault outcome.
  // A hold has one.
  const decision = isObj(run.decision) ? run.decision : {};
  if (decision.action === "pay") {
    const approval = isObj(run.approval) ? run.approval : null;
    const amount = approval && /^\d+(\.\d+)?$/.test(str(approval.amount)) ? `${approval.amount} test tokens` : "";
    const ref = approval && isId(approval.invoice_ref) ? approval.invoice_ref : "";
    dl.append(kv("Approval", "Scripted testnet approver key", el("small", { text: [amount, ref].filter(Boolean).join(" · ") || "Not a person" })));
    dl.append(sealCell("Seal record before the payment", run.seal_authorize, true));
    if (run.seal_outcome) dl.append(sealCell("Seal record of the vault outcome", run.seal_outcome, false));
    else dl.append(kv("Seal record of the vault outcome", "Not written: there was no Seal record to follow"));
  } else {
    dl.append(sealCell("Seal record of the hold", run.seal_hold, false));
  }

  const btn = el("button", { className: "obbtn ghostbtn", text: "Download record", attrs: { type: "button" } });
  btn.addEventListener("click", () => downloadRun(run));
  const actions = el("div", { className: "atl-actions" }, btn);

  return el("li", { className: "atl-run" }, head, el("p", { className: "atl-reason", text: reasonText(run, oc) }), dl, actions);
}

function showState(text, kind) {
  stateEl.className = `skel${kind ? ` ${kind}` : ""}`;
  stateEl.textContent = text;
  stateEl.hidden = false;
}

async function load() {
  if (loading) return;
  loading = true;
  refreshBtn.disabled = true;
  if (listEl.hidden) showState("Loading the latest runs", "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(API, { headers: { accept: "application/json" }, cache: "no-store", signal: ctl.signal });
    if (!res.ok) throw new Error("bad status");
    const raw = await res.json();
    const body = SAMPLE && Array.isArray(raw) ? { runs: raw, status: "ok" } : raw;
    const all = isObj(body) && Array.isArray(body.runs) ? body.runs.filter(isObj) : null;
    if (!all) throw new Error("bad body");
    // The API answers 200 with status "unavailable" when the run store cannot be read.
    if (body.status === "unavailable" && !all.length) throw new Error("unavailable");
    const t = (r) => parseTime(r.started_at) ?? parseTime(r.finished_at) ?? 0;
    const runs = all.sort((a, b) => t(b) - t(a)).slice(0, MAX_RUNS);
    listEl.replaceChildren(...runs.map((r) => {
      try { return renderRun(r); } catch { return null; }
    }).filter(Boolean));
    if (!listEl.children.length) {
      listEl.hidden = true;
      showState("No runs recorded yet. Once the hourly job is scheduled, each run appears here with its transaction.", "empty");
    } else {
      listEl.hidden = false;
      stateEl.hidden = true;
    }
    metaEl.textContent = `${SAMPLE ? "Sample data, not real runs. " : ""}Updated ${fmtTime(Date.now())}. Newest run at the top.`;
  } catch {
    if (listEl.hidden) showState("The run log could not be read just now.", "err");
    else metaEl.textContent = "Could not refresh just now; showing the last runs loaded.";
  } finally {
    clearTimeout(timer);
    loading = false;
    refreshBtn.disabled = false;
  }
}

refreshBtn.addEventListener("click", load);
setInterval(() => { if (document.visibilityState === "visible") load(); }, REFRESH_MS);
load();
