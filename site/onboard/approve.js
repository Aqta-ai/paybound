// SPDX-License-Identifier: Apache-2.0
// Approval page: the approver signs one EIP-712 approval with the connected wallet (signApproval semantics).
import * as L from "./lib.js";
import { $, h, say, copyButton, pageHref, params, walletPanel } from "./ui.js";

const chain = L.pickChain(location);
const form = $("form"), signBtn = $("sign"), smsg = $("smsg");
const f = (id) => $(id);
let w = { ready: false };
let busy = false;
let tokenInfo = { decimals: 18, symbol: chain.symbol };

// Prefill: query string first, then the vault this browser deployed last.
let last = {};
try {
  last = JSON.parse(localStorage.getItem("paybound:lastVault") || "{}");
  if (last.chainId !== chain.id) last = {};
} catch {
  last = {};
}
const q = params();
f("vault").value = q.get("vault") || last.vault || "";
f("agent").value = q.get("agent") || last.agent || "";
f("expiry").value = L.localDateTimeValue(new Date(Date.now() + 86400_000));
f("expiry").min = L.localDateTimeValue(new Date(Date.now() + 120_000));

const refresh = () => {
  signBtn.disabled = busy || !w.ready;
};

walletPanel($("wallet"), chain, (state) => {
  w = state;
  refresh();
  checkVault();
});

// Tells the approver early if the vault is missing or would not accept their signature.
let checkSeq = 0;
async function checkVault() {
  const out = f("vaultState");
  const seq = ++checkSeq;
  out.textContent = "";
  let vault;
  try {
    vault = L.parseAddress(f("vault").value, "vault address");
  } catch {
    return;
  }
  if (!w.ready) return;
  try {
    const { client } = L.clientsFor(w.provider, w.account, chain);
    const s = await L.vaultStatus(client, vault, w.account);
    if (seq !== checkSeq) return;
    if (!s.exists) out.textContent = `No contract at this address on ${chain.name}.`;
    else if (!s.isVault) out.textContent = "This contract does not look like a Paybound vault.";
    else if (!s.isApprover) out.textContent = "Your connected wallet is not an approver on this vault, so the vault would refuse this signature.";
    else out.textContent = "Your wallet is an approver on this vault.";
  } catch {
    // advisory only
  }
}
f("vault").addEventListener("change", checkVault);

// Token: native test BNB, or a token contract whose decimals are read from the chain.
const tokenKind = f("tokenKind");
tokenKind.addEventListener("change", () => {
  const erc = tokenKind.value === "erc20";
  f("tokenAddrF").hidden = !erc;
  f("decF").hidden = !erc;
  tokenInfo = erc ? { decimals: Number(f("decimals").value) || 18, symbol: "tokens" } : { decimals: 18, symbol: chain.symbol };
});
f("token").addEventListener("change", async () => {
  const hint = f("decHint");
  let token;
  try {
    token = L.parseAddress(f("token").value, "token address");
  } catch (e) {
    hint.textContent = e.message;
    return;
  }
  if (!w.ready) {
    hint.textContent = "Connect your wallet to read the token's decimals, or enter them yourself.";
    return;
  }
  try {
    const { client } = L.clientsFor(w.provider, w.account, chain);
    const abi = [
      { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
      { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
    ];
    const [d, s] = await Promise.all([
      client.readContract({ address: token, abi, functionName: "decimals" }),
      client.readContract({ address: token, abi, functionName: "symbol" }).catch(() => "tokens"),
    ]);
    f("decimals").value = String(d);
    tokenInfo = { decimals: Number(d), symbol: String(s).slice(0, 12) || "tokens" };
    hint.textContent = `Read from the token: ${d} decimals (${tokenInfo.symbol}).`;
  } catch {
    hint.textContent = "Could not read the token's decimals. Check the address, or enter them yourself.";
  }
});
f("decimals").addEventListener("change", () => {
  tokenInfo = { ...tokenInfo, decimals: Number(f("decimals").value) };
});

const FIELDS = ["vault", "agent", "recipient", "token", "decimals", "amount", "uses", "expiry"];

form.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  for (const id of FIELDS) f(id).removeAttribute("aria-invalid");
  let vault, approval;
  try {
    vault = mark("vault", () => L.parseAddress(f("vault").value, "vault address"));
    const erc = tokenKind.value === "erc20";
    approval = L.buildApproval({
      agent: f("agent").value,
      recipient: f("recipient").value,
      token: erc ? f("token").value : "",
      decimals: erc ? f("decimals").value : 18,
      amount: f("amount").value,
      uses: f("uses").value,
      expiry: f("expiry").value,
    });
  } catch (e) {
    const field = fieldFor(e.message);
    if (field) {
      f(field).setAttribute("aria-invalid", "true");
      f(field).focus();
    }
    say(smsg, "bad", e.message);
    return;
  }
  busy = true;
  refresh();
  say(smsg, "busy", "Check the details in your wallet, then sign. Signing is free: it sends no transaction.");
  try {
    const chainId = await L.ensureChain(w.provider, chain);
    const { wallet } = L.clientsFor(w.provider, w.account, chain);
    const { signed, json } = await L.signApprovalJson({ wallet, vault, chainId, approval, signer: w.account });
    say(smsg, "ok", "Signed. The signature checks out against your wallet address.");
    showResult(signed, json);
  } catch (e) {
    say(smsg, "bad", L.friendlyError(e));
  } finally {
    busy = false;
    refresh();
  }
});

function mark(id, fn) {
  try {
    return fn();
  } catch (e) {
    f(id).setAttribute("aria-invalid", "true");
    f(id).focus();
    throw e;
  }
}

function fieldFor(message) {
  const m = message.toLowerCase();
  if (m.includes("vault")) return "vault";
  if (m.includes("recipient")) return "recipient";
  if (m.includes("agent")) return "agent";
  if (m.includes("token address")) return "token";
  if (m.includes("amount")) return "amount";
  if (m.includes("decimal")) return "decimals";
  if (m.includes("uses")) return "uses";
  if (m.includes("expir")) return "expiry";
  return null;
}

function showResult(signed, json) {
  $("summary").textContent = L.describeApproval(signed.approval, tokenInfo);
  $("json").textContent = json;
  const blob = new Blob([json], { type: "application/json" });
  const dl = h("a", { class: "obbtn ghostbtn", href: URL.createObjectURL(blob), download: `approval-${signed.digest.slice(2, 10)}.json` }, "Download JSON");
  $("resActions").replaceChildren(copyButton(() => json, "Copy JSON"), dl);
  $("nextActions").replaceChildren(h("a", { class: "obbtn ghostbtn", href: pageHref("vault.html", { vault: signed.vault, ...(last.vault === signed.vault && last.fromBlock ? { from: last.fromBlock } : {}) }, chain) }, "Watch this vault"));
  const r = $("result");
  r.hidden = false;
  r.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  $("resTitle").setAttribute("tabindex", "-1");
  $("resTitle").focus({ preventScroll: true });
}

for (const a of document.querySelectorAll(".tabs a[data-page]")) a.href = pageHref(a.dataset.page, {}, chain);
