// SPDX-License-Identifier: Apache-2.0
// "Deploy your own test vault": the connected wallet deploys SpendGuardVault with the package's deployVault.
import * as L from "./lib.js";
import { $, h, say, link, copyButton, pageHref, params, walletPanel } from "./ui.js";
import { formatUnits } from "./vendor.js";

const chain = L.pickChain(location);
const deployBtn = $("deploy"), agentIn = $("agent"), dmsg = $("dmsg"), bal = $("bal");
let w = { ready: false };
let busy = false;

const preset = params().get("agent");
if (preset) agentIn.value = preset;

const refresh = () => {
  deployBtn.disabled = busy || !w.ready;
};

walletPanel($("wallet"), chain, async (state) => {
  w = state;
  refresh();
  bal.textContent = "";
  if (!state.ready) return;
  try {
    const { client } = L.clientsFor(state.provider, state.account, chain);
    const b = await client.getBalance({ address: state.account });
    bal.textContent = `Your balance: ${Number(formatUnits(b, 18)).toLocaleString("en-GB", { maximumFractionDigits: 4 })} ${chain.symbol}`;
  } catch {
    // the balance is a convenience only
  }
});

deployBtn.addEventListener("click", async () => {
  let agent;
  try {
    agent = L.parseAddress(agentIn.value, "agent address");
  } catch (e) {
    say(dmsg, "bad", e.message);
    agentIn.setAttribute("aria-invalid", "true");
    agentIn.focus();
    return;
  }
  agentIn.removeAttribute("aria-invalid");
  busy = true;
  refresh();
  say(dmsg, "busy", "Confirm the first transaction in your wallet: create the vault. Then confirm the second: register the agent. This usually takes under a minute on testnet.");
  try {
    await L.ensureChain(w.provider, chain);
    const { wallet, client } = L.clientsFor(w.provider, w.account, chain);
    const { vault, fromBlock } = await L.deployTestVault({ wallet, client, owner: w.account, agent });
    say(dmsg, "ok", "Vault created and agent registered.");
    showResult(vault, agent, fromBlock);
  } catch (e) {
    say(dmsg, "bad", L.friendlyError(e));
  } finally {
    busy = false;
    refresh();
  }
});

function showResult(vault, agent, fromBlock) {
  const scan = L.scanAddress(chain, vault);
  const approveHref = pageHref("approve.html", { vault, agent }, chain);
  const vaultHref = pageHref("vault.html", { vault, from: String(fromBlock) }, chain);
  const fundBtn = h("button", { type: "button", class: "obbtn ghostbtn" }, `Add 0.01 ${chain.symbol} to the vault`);
  const fundMsg = h("div", { class: "obmsg", role: "status", "aria-live": "polite", hidden: true });
  fundBtn.addEventListener("click", async () => {
    fundBtn.disabled = true;
    say(fundMsg, "busy", "Confirm the transfer in your wallet.");
    try {
      await L.ensureChain(w.provider, chain);
      const { wallet, client } = L.clientsFor(w.provider, w.account, chain);
      const hash = await wallet.sendTransaction({ to: vault, value: 10n ** 16n });
      await client.waitForTransactionReceipt({ hash });
      const t = L.scanTx(chain, hash);
      say(fundMsg, "ok", `The vault now holds test BNB your agent can ask for. `, t ? link(t, "Transaction on BscScan") : "");
    } catch (e) {
      say(fundMsg, "bad", L.friendlyError(e));
    } finally {
      fundBtn.disabled = false;
    }
  });
  $("resBody").replaceChildren(
    h("p", { class: "vaultaddr" }, h("span", { class: "m big" }, vault)),
    h("div", { class: "obrow" }, copyButton(() => vault, "Copy address"), scan ? h("a", { class: "obbtn ghostbtn", href: scan, target: "_blank", rel: "noopener" }, "View on BscScan") : ""),
    h("dl", { class: "obdl" },
      h("dt", null, "Owner, guardian and approver"), h("dd", { class: "m" }, w.account),
      h("dt", null, "Agent"), h("dd", { class: "m" }, agent),
      h("dt", null, "Chain"), h("dd", null, `${chain.name} (${chain.id})`)),
    h("p", { class: "hint" }, "Optional: give the vault some test BNB so a payment can go through."),
    h("div", { class: "obrow" }, fundBtn),
    fundMsg,
    h("h3", null, "Next"),
    h("div", { class: "obrow" },
      h("a", { class: "obbtn go", href: approveHref }, "Approve a payment"),
      h("a", { class: "obbtn ghostbtn", href: vaultHref }, "Watch this vault")),
  );
  const r = $("result");
  r.hidden = false;
  r.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  $("resTitle").setAttribute("tabindex", "-1");
  $("resTitle").focus({ preventScroll: true });
  try {
    localStorage.setItem("paybound:lastVault", JSON.stringify({ vault, agent, fromBlock: String(fromBlock), chainId: chain.id }));
  } catch {
    // storage is a convenience only
  }
}

for (const a of document.querySelectorAll(".tabs a[data-page]")) a.href = pageHref(a.dataset.page, {}, chain);
