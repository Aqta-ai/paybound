// SPDX-License-Identifier: Apache-2.0
// DOM helpers and the wallet panel shared by the deploy, approve and vault pages.
import * as L from "./lib.js";

/** Builds DOM nodes; string children are inserted as text, never parsed as HTML. */
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const $ = (id) => document.getElementById(id);

export function link(href, text, ext = true) {
  return h("a", { href, ...(ext ? { target: "_blank", rel: "noopener" } : {}) }, text);
}

/** Shows a message in a status box. kind: "info" | "ok" | "bad" | "busy". */
export function say(el, kind, ...content) {
  el.className = `obmsg ${kind}`;
  el.replaceChildren(...content);
  el.hidden = false;
}

export function copyButton(getText, label = "Copy") {
  const b = h("button", { type: "button", class: "obbtn ghostbtn" }, label);
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText());
      b.textContent = "Copied";
    } catch {
      b.textContent = "Select the text and copy it";
    }
    setTimeout(() => (b.textContent = label), 2000);
  });
  return b;
}

export const params = () => new URL(location.href).searchParams;

/** Keeps the local-chain test switch (?chain=31337, localhost only) on links between the pages. */
export function pageHref(page, query, chain) {
  const q = new URLSearchParams(query);
  if (chain.id !== L.TESTNET.id) q.set("chain", String(chain.id));
  const s = q.toString();
  return s ? `${page}?${s}` : page;
}

/**
 * The wallet panel. Calls onChange({ provider, account, chainId, ready }) whenever the connection,
 * account or chain changes. ready is true only on the target chain.
 */
export function walletPanel(root, chain, onChange) {
  const state = { provider: null, account: null, chainId: null, ready: false };
  const msg = h("div", { class: "obmsg info", role: "status", "aria-live": "polite" });
  const actions = h("div", { class: "obrow" });
  root.replaceChildren(actions, msg);
  const emit = () => onChange({ ...state });

  const showConnected = () => {
    const problem = L.chainProblem(state.chainId, chain);
    state.ready = !problem;
    if (problem) {
      say(msg, "bad", problem);
      actions.replaceChildren(h("button", { type: "button", class: "obbtn", onclick: () => switchChain() }, `Switch to ${chain.name}`));
    } else {
      const scan = L.scanAddress(chain, state.account);
      say(msg, "ok", "Connected ", h("span", { class: "m" }, L.short(state.account)), ` on ${chain.name}. `, scan ? link(scan, "View on BscScan") : "");
      actions.replaceChildren();
    }
    emit();
  };

  const switchChain = async () => {
    say(msg, "busy", `Asking your wallet to switch to ${chain.name}…`);
    let err = null;
    try {
      await L.ensureChain(state.provider, chain);
    } catch (e) {
      err = e;
    }
    state.chainId = await L.walletChainId(state.provider).catch(() => null);
    showConnected();
    if (err && state.chainId !== chain.id && state.chainId !== L.MAINNET_ID) say(msg, "bad", L.friendlyError(err));
  };

  const bound = new Set();
  const start = async (w) => {
    state.provider = w.provider;
    say(msg, "busy", `Waiting for ${w.info.name}. Approve the connection in your wallet.`);
    try {
      state.account = await L.connect(w.provider);
    } catch (e) {
      say(msg, "bad", L.friendlyError(e));
      return;
    }
    if (bound.has(w.provider)) {
      state.chainId = await L.walletChainId(w.provider);
      if (state.chainId === L.MAINNET_ID) return showConnected();
      return switchChain();
    }
    bound.add(w.provider);
    w.provider.on?.("accountsChanged", (accs) => {
      state.account = accs?.[0] ? accs[0] : null;
      if (!state.account) {
        state.ready = false;
        say(msg, "info", "Wallet disconnected.");
        render();
        emit();
      } else showConnected();
    });
    w.provider.on?.("chainChanged", (hex) => {
      state.chainId = Number.parseInt(hex, 16);
      showConnected();
    });
    state.chainId = await L.walletChainId(w.provider);
    if (state.chainId === L.MAINNET_ID) {
      // Refuse first, then offer the switch: nothing on this page talks to mainnet.
      showConnected();
      return;
    }
    await switchChain();
  };

  let wallets = [];
  const render = () => {
    if (!wallets.length) {
      actions.replaceChildren();
      say(msg, "info", "No browser wallet found. Install ", link("https://metamask.io/download/", "MetaMask"), " or ", link("https://rabby.io/", "Rabby"), ", or open this page in your wallet app's browser on your phone.");
      return;
    }
    actions.replaceChildren(...wallets.map((w) => h("button", { type: "button", class: "obbtn", onclick: () => start(w) }, `Connect ${w.info.name}`)));
    say(msg, "info", "Your wallet signs everything. This page never sees or stores a private key.");
  };

  say(msg, "busy", "Looking for a browser wallet…");
  L.discoverWallets(window).then((list) => {
    wallets = list;
    render();
  });
  return state;
}
