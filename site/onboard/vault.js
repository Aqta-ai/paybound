// SPDX-License-Identifier: Apache-2.0
// "My vault": reads a bounded block range of a vault's events in 5,000-block chunks and decodes them.
import * as L from "./lib.js";
import { $, h, say, link, pageHref, params, walletPanel } from "./ui.js";
import { formatUnits, zeroAddress } from "./vendor.js";

const chain = L.pickChain(location);
const form = $("form"), rmsg = $("rmsg"), readBtn = $("read"), earlier = $("earlier");
let w = { ready: false };
let entries = [];
let range = null;
let vault = null;
let filter = "all";
let busy = false;

// A local node is only reachable through the wallet; on testnet the public endpoint is used.
if (!chain.rpc) {
  $("wallet").hidden = false;
  walletPanel($("wallet"), chain, (s) => (w = s));
}

const q = params();
let last = {};
try {
  last = JSON.parse(localStorage.getItem("paybound:lastVault") || "{}");
  if (last.chainId !== chain.id) last = {};
} catch {
  last = {};
}
$("vault").value = q.get("vault") || last.vault || "";
$("from").value = q.get("from") || (!q.get("vault") && last.fromBlock ? last.fromBlock : "");

// The reference vault's showcase decisions sit in the 400,000 blocks after it was created.
let refTo;
$("ref").addEventListener("click", () => {
  $("vault").value = L.REFERENCE_VAULT;
  $("from").value = String(L.REFERENCE_VAULT_START);
  refTo = chain.rpc ? L.REFERENCE_VAULT_START + 399_999n : undefined;
  form.requestSubmit();
});

const client = () => L.readClient(chain, w.provider);

form.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  if (busy) return;
  $("vault").removeAttribute("aria-invalid");
  $("from").removeAttribute("aria-invalid");
  let addr, from;
  try {
    addr = L.parseAddress($("vault").value, "vault address");
  } catch (e) {
    $("vault").setAttribute("aria-invalid", "true");
    $("vault").focus();
    return say(rmsg, "bad", e.message);
  }
  const fv = $("from").value.trim().replace(/[,_\s]/g, "");
  if (fv) {
    if (!/^\d+$/.test(fv)) {
      $("from").setAttribute("aria-invalid", "true");
      $("from").focus();
      return say(rmsg, "bad", "Enter the start block as a whole number, or leave it empty.");
    }
    from = BigInt(fv);
  }
  vault = addr;
  entries = [];
  range = null;
  const u = new URL(location.href);
  u.searchParams.set("vault", addr);
  if (fv) u.searchParams.set("from", fv);
  else u.searchParams.delete("from");
  history.replaceState(null, "", u);
  const to = refTo && addr.toLowerCase() === L.REFERENCE_VAULT && from === L.REFERENCE_VAULT_START ? refTo : undefined;
  refTo = undefined;
  await load(from, to, false);
});

earlier.addEventListener("click", async () => {
  if (!range || range.from === 0n || busy) return;
  const to = range.from - 1n;
  const from = to >= L.DEFAULT_LOOKBACK ? to - L.DEFAULT_LOOKBACK + 1n : 0n;
  await load(from, to, true);
});

async function load(from, to, append) {
  busy = true;
  readBtn.disabled = true;
  earlier.disabled = true;
  try {
    const c = client();
    const head = to ?? (await c.getBlockNumber());
    const start = from ?? (head >= L.DEFAULT_LOOKBACK ? head - L.DEFAULT_LOOKBACK + 1n : 0n);
    const problem = L.rangeProblem(start, head);
    if (problem) {
      say(rmsg, "bad", problem);
      $("from").setAttribute("aria-invalid", "true");
      return;
    }
    if (!append) {
      const code = await c.getCode({ address: vault });
      if (!code || code === "0x") say(rmsg, "info", `There is no contract at this address on ${chain.name} right now. Reading its events anyway.`);
    }
    const n = Number((head - start) / L.LOG_CHUNK) + 1;
    say(rmsg, "busy", `Reading blocks ${start.toLocaleString("en-GB")} to ${head.toLocaleString("en-GB")} in ${n.toLocaleString("en-GB")} requests…`);
    const res = await L.readVaultLog(c, vault, {
      from: start,
      to: head,
      onProgress: ({ done, total }) => say(rmsg, "busy", `Reading blocks ${start.toLocaleString("en-GB")} to ${head.toLocaleString("en-GB")}: ${Math.floor(Number((done * 100n) / total))}% done`),
    });
    entries = append ? [...res.entries, ...entries] : res.entries;
    range = { from: res.from, to: append ? range.to : res.to };
    say(rmsg, "ok", `Read blocks ${range.from.toLocaleString("en-GB")} to ${range.to.toLocaleString("en-GB")}: ${entries.length.toLocaleString("en-GB")} vault events.`);
    await render();
  } catch (e) {
    say(rmsg, "bad", e instanceof RangeError ? e.message : L.friendlyError(e));
  } finally {
    busy = false;
    readBtn.disabled = false;
    earlier.disabled = false;
  }
}

// Token labels: native test BNB, or the token's own symbol and decimals when it answers.
const tokens = new Map();
async function tokenLabel(token) {
  if (!token || token.toLowerCase() === zeroAddress) return { decimals: 18, symbol: chain.symbol };
  const key = token.toLowerCase();
  if (!tokens.has(key)) {
    const abi = [
      { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
      { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
    ];
    tokens.set(key, Promise.all([
      client().readContract({ address: token, abi, functionName: "decimals" }),
      client().readContract({ address: token, abi, functionName: "symbol" }).catch(() => "tokens"),
    ]).then(([d, s]) => ({ decimals: Number(d), symbol: String(s).slice(0, 12) })).catch(() => ({ decimals: null, symbol: "token units" })));
  }
  return tokens.get(key);
}

async function amountText(e) {
  if (typeof e.args.amount !== "bigint") return null;
  const t = await tokenLabel(e.args.token);
  const n = t.decimals == null ? e.args.amount.toString() : Number(formatUnits(e.args.amount, t.decimals)).toLocaleString("en-GB", { maximumFractionDigits: 6 });
  return `${n} ${t.symbol}`;
}

function detail(e) {
  const a = e.args;
  const bits = [];
  if (a.recipient) bits.push(["to", a.recipient]);
  if (a.agent && e.event !== "AgentSet") bits.push(["agent", a.agent]);
  if (e.event === "AgentSet") bits.push(["agent", a.agent]);
  if (e.event === "ApproverSet") bits.push(["approver", a.approver]);
  if (e.event === "GuardianSet") bits.push(["guardian", a.current]);
  if (e.event === "OwnershipTransferred" || e.event === "OwnershipTransferStarted") bits.push(["owner", a.newOwner]);
  if (e.event === "RecipientAllowed") bits.push([a.allowed ? "allowed" : "removed", a.recipient]);
  if (a.digest) bits.push(["approval", a.digest]);
  return bits;
}

async function render() {
  const s = L.summarise(entries);
  $("sPay").textContent = s.payments;
  $("sRef").textContent = s.refusals;
  $("sApp").textContent = s.approvals;
  $("sSet").textContent = s.setup;
  $("out").hidden = false;
  if ($("empty")) $("empty").hidden = true;
  const scan = L.scanAddress(chain, vault);
  $("meta").replaceChildren(`Vault ${L.short(vault)} · blocks ${range.from.toLocaleString("en-GB")} to ${range.to.toLocaleString("en-GB")} · newest first `, scan ? link(scan, "Vault on BscScan") : "");
  earlier.hidden = range.from === 0n;
  const rows = await Promise.all([...entries].reverse().map(async (e) => {
    const kind = L.kindOf(e);
    const paid = e.event === "SpendExecuted" || e.event === "SpendReleased";
    const badge = kind === "refusal" ? h("span", { class: "badge refused" }, "Refused") : paid ? h("span", { class: "badge paid" }, "Paid") : h("span", { class: "badge neutral" }, kind === "approval" ? "Approval" : kind === "payment" ? "Payment" : "Settings");
    const amt = await amountText(e);
    const t = L.scanTx(chain, e.txHash);
    return h("div", { class: "row logrow", "data-kind": kind },
      h("span", null, badge),
      h("span", null, h("b", null, L.titleOf(e)), amt ? ` · ${amt}` : "",
        h("span", { class: "kv" }, ...detail(e).map(([k, v]) => h("span", null, `${k} `, h("span", { class: "m" }, typeof v === "string" && v.length > 20 ? L.short(v) : String(v)))))),
      h("span", { class: "m" }, `block ${e.blockNumber.toLocaleString("en-GB")}`),
      h("span", null, t ? h("a", { class: "btn", href: t, target: "_blank", rel: "noopener" }, "BscScan") : h("span", { class: "m" }, L.short(e.txHash))));
  }));
  const list = $("list");
  list.replaceChildren(...(rows.length ? rows : [h("div", { class: "skel empty" }, `No vault events in these blocks. If the vault is older, load earlier blocks or enter the block it was created in.`)]));
  applyFilter();
}

function applyFilter() {
  for (const r of document.querySelectorAll("#list .logrow")) r.hidden = filter !== "all" && r.dataset.kind !== filter;
}

for (const b of document.querySelectorAll(".filters .chip2")) {
  b.addEventListener("click", () => {
    filter = b.dataset.f;
    for (const o of document.querySelectorAll(".filters .chip2")) {
      o.classList.toggle("on", o === b);
      o.setAttribute("aria-pressed", String(o === b));
    }
    applyFilter();
  });
}

for (const a of document.querySelectorAll(".tabs a[data-page], #empty a[data-page]")) a.href = pageHref(a.dataset.page, {}, chain);
if ($("vault").value && chain.rpc) form.requestSubmit();
