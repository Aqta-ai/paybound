// SPDX-License-Identifier: Apache-2.0
// Logic shared by the "deploy, approve, watch" pages. No DOM here, so it runs in Node tests too.
// Wallet access goes through an injected EIP-1193 provider (MetaMask, Rabby, any browser wallet):
// this code never sees or stores a private key.
import * as V from "./vendor.js";

export const TESTNET = Object.freeze({
  id: 97,
  hex: "0x61",
  name: "BNB Smart Chain testnet",
  rpc: "https://bsc-prebsc-dataseed.bnbchain.org",
  explorer: "https://testnet.bscscan.com",
  faucet: "https://www.bnbchain.org/en/testnet-faucet",
  symbol: "tBNB",
});

// Used only when the page is opened on localhost with ?chain=31337, for testing against a local node.
export const LOCAL = Object.freeze({
  id: 31337,
  hex: "0x7a69",
  name: "Local development chain",
  rpc: null,
  explorer: null,
  faucet: null,
  symbol: "ETH",
});

export const MAINNET_ID = 56;
export const SEAL_URL = "https://aqta.ai/seal";
export const REFERENCE_VAULT = "0x190d9e1a4d9193371aa7b884db61bd93e71ae146";
export const REFERENCE_VAULT_START = 144750619n;

// The public BNB testnet endpoint answers at most 5,000 blocks per eth_getLogs request.
export const LOG_CHUNK = 5000n;
export const MAX_LOG_RANGE = 600000n;
export const DEFAULT_LOOKBACK = 200000n;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The chain this page talks to. Always BNB testnet, except a local node on localhost when asked. */
export function pickChain(loc) {
  try {
    const url = new URL(loc.href);
    if (LOCAL_HOSTS.has(url.hostname) && url.searchParams.get("chain") === "31337") return LOCAL;
  } catch {
    // fall through
  }
  return TESTNET;
}

export function viemChain(chain) {
  if (chain.id === TESTNET.id) return V.bscTestnet;
  return V.defineChain({
    id: chain.id,
    name: chain.name,
    nativeCurrency: { name: chain.symbol, symbol: chain.symbol, decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  });
}

/** Null when the wallet is on the right chain, otherwise a message a person can act on. */
export function chainProblem(chainId, target) {
  if (chainId === target.id) return null;
  if (chainId === MAINNET_ID) {
    return `Your wallet is on BNB Smart Chain mainnet (chain 56). Paybound is testnet only and not audited, so this page will not deploy, sign or send anything there. Switch your wallet to ${target.name} (chain ${target.id}).`;
  }
  return `Your wallet is on chain ${chainId}. Switch it to ${target.name} (chain ${target.id}) to continue.`;
}

export function scanAddress(chain, address) {
  return chain.explorer ? `${chain.explorer}/address/${address}` : null;
}
export function scanTx(chain, hash) {
  return chain.explorer ? `${chain.explorer}/tx/${hash}` : null;
}

export function short(a) {
  const s = String(a);
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

/** Turns wallet and RPC errors into one plain sentence. */
export function friendlyError(e) {
  const code = e?.code ?? e?.cause?.code ?? e?.data?.originalError?.code;
  const text = String(e?.shortMessage || e?.details || e?.message || e || "");
  if (code === 4001 || /user (rejected|denied)|rejected the request/i.test(text)) {
    return "You declined the request in your wallet. Nothing was sent.";
  }
  if (code === -32002) return "Your wallet already has a request open. Open the wallet to finish or cancel it.";
  if (/insufficient funds/i.test(text)) {
    return "This wallet does not have enough test BNB to pay for gas. Get some from the faucet, then try again.";
  }
  return text.split("\n")[0].slice(0, 300) || "Something went wrong. Try again.";
}

// ------------------------------------------------------------------ wallet

/**
 * Finds browser wallets. EIP-6963 lets MetaMask and Rabby both announce themselves; window.ethereum
 * is the fallback for wallets that do not.
 */
export function discoverWallets(win, waitMs = 250) {
  return new Promise((resolve) => {
    const found = new Map();
    const onAnnounce = (event) => {
      const d = event?.detail;
      if (d?.provider && d?.info?.uuid && !found.has(d.info.uuid)) found.set(d.info.uuid, { info: d.info, provider: d.provider });
    };
    win.addEventListener("eip6963:announceProvider", onAnnounce);
    win.dispatchEvent(new win.Event("eip6963:requestProvider"));
    setTimeout(() => {
      win.removeEventListener("eip6963:announceProvider", onAnnounce);
      const list = [...found.values()];
      const injected = win.ethereum;
      if (injected && !list.some((w) => w.provider === injected)) {
        const name = injected.isRabby ? "Rabby" : injected.isMetaMask ? "MetaMask" : "Browser wallet";
        list.push({ info: { uuid: "injected", name }, provider: injected });
      }
      resolve(list);
    }, waitMs);
  });
}

export async function connect(provider) {
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  if (!Array.isArray(accounts) || !accounts.length) throw new Error("The wallet did not share an account.");
  return V.getAddress(accounts[0]);
}

export async function walletChainId(provider) {
  return Number.parseInt(await provider.request({ method: "eth_chainId" }), 16);
}

/** Asks the wallet to switch to the target chain (adding BNB testnet if it does not know it). */
export async function ensureChain(provider, target) {
  let id = await walletChainId(provider);
  if (id === target.id) return id;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target.hex }] });
  } catch (e) {
    const code = e?.code ?? e?.data?.originalError?.code;
    if (code === 4902 && target.rpc) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [{
          chainId: target.hex,
          chainName: target.name,
          nativeCurrency: { name: target.symbol, symbol: target.symbol, decimals: 18 },
          rpcUrls: [target.rpc],
          blockExplorerUrls: target.explorer ? [target.explorer] : [],
        }],
      }).catch((addErr) => {
        if ((addErr?.code ?? addErr?.data?.originalError?.code) === 4001) throw new Error(chainProblem(id, target));
        throw addErr;
      });
    } else if (code === 4001) {
      throw new Error(chainProblem(id, target));
    } else {
      throw e;
    }
  }
  id = await walletChainId(provider);
  const problem = chainProblem(id, target);
  if (problem) throw new Error(problem);
  return id;
}

export function clientsFor(provider, account, chain) {
  const c = viemChain(chain);
  const transport = V.custom(provider);
  return {
    wallet: V.createWalletClient({ account, chain: c, transport }),
    client: V.createPublicClient({ chain: c, transport }),
  };
}

/** A read-only client: the public RPC on testnet, the wallet's own connection on a local node. */
export function readClient(chain, provider) {
  const c = viemChain(chain);
  if (chain.rpc) return V.createPublicClient({ chain: c, transport: V.http(chain.rpc, { retryCount: 2 }) });
  if (!provider) throw new Error("Connect a wallet to read a local chain.");
  return V.createPublicClient({ chain: c, transport: V.custom(provider) });
}

// ------------------------------------------------------------------ input

export function parseAddress(value, label, { allowZero = false } = {}) {
  const v = String(value ?? "").trim();
  if (!v) throw new Error(`Enter the ${label}.`);
  if (!V.isAddress(v, { strict: false })) throw new Error(`The ${label} is not a valid address. It should start with 0x and have 40 hexadecimal characters.`);
  const a = V.getAddress(v);
  if (!allowZero && a === V.zeroAddress) throw new Error(`The ${label} cannot be the zero address.`);
  return a;
}

export function parseAmount(value, decimals) {
  const v = String(value ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(v)) throw new Error("Enter the amount as a number, for example 0.05.");
  const places = v.includes(".") ? v.split(".")[1].length : 0;
  if (places > decimals) throw new Error(`This token has ${decimals} decimal places; the amount has ${places}.`);
  const n = V.parseUnits(v, decimals);
  if (n <= 0n) throw new Error("The amount must be more than zero.");
  return n;
}

export function parseUses(value) {
  const v = String(value ?? "").trim();
  if (!/^\d+$/.test(v)) throw new Error("Enter the number of uses as a whole number.");
  const n = Number(v);
  if (n < 1 || n > 1000) throw new Error("Uses must be between 1 and 1,000.");
  return n;
}

/** Expiry from a datetime-local value (the viewer's local time). Returns unix seconds. */
export function parseExpiry(value, nowSec) {
  const ms = new Date(String(value ?? "")).getTime();
  if (!Number.isFinite(ms)) throw new Error("Choose when the approval expires.");
  const sec = Math.floor(ms / 1000);
  if (sec <= nowSec + 60) throw new Error("The expiry must be at least a minute from now.");
  if (sec > nowSec + 366 * 86400) throw new Error("Keep the expiry within a year.");
  return sec;
}

/** Value for a datetime-local input, in the viewer's local time. */
export function localDateTimeValue(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** Builds the approval from form values. Same shape and defaults as the package's newApproval. */
export function buildApproval(form, nowSec = Math.floor(Date.now() / 1000)) {
  const agent = parseAddress(form.agent, "agent address");
  const recipient = parseAddress(form.recipient, "recipient address");
  const token = form.token ? parseAddress(form.token, "token address", { allowZero: true }) : V.zeroAddress;
  const decimals = Number(form.decimals ?? 18);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Token decimals must be a whole number from 0 to 36.");
  const amount = parseAmount(form.amount, decimals);
  const uses = parseUses(form.uses);
  const expiry = parseExpiry(form.expiry, nowSec);
  if (recipient === agent) throw new Error("The recipient is the agent itself. Approve a payment to someone else.");
  return V.newApproval({ agent, token, recipient, amount, maxUses: uses, validForSeconds: expiry - nowSec, now: nowSec, salt: form.salt });
}

export function describeApproval(approval, { decimals = 18, symbol = "tBNB" } = {}) {
  const amount = V.formatUnits(approval.maxAmount, decimals);
  const uses = approval.maxUses === 1 ? "once" : `up to ${approval.maxUses} times`;
  const until = new Date(Number(approval.expiry) * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  return `Pay up to ${amount} ${symbol} to ${approval.recipient}, ${uses}, until ${until}. Only agent ${approval.agent} can use it.`;
}

/** The approver signs in their wallet (EIP-712), then the page checks the signature recovers to them. */
export async function signApprovalJson({ wallet, vault, chainId, approval, signer }) {
  const signature = await V.signApproval(wallet, vault, chainId, approval, signer);
  const recovered = await V.recoverTypedDataAddress({
    domain: V.domain(vault, chainId),
    types: V.APPROVAL_TYPES,
    primaryType: "Approval",
    message: approval,
    signature: signature.signature,
  });
  if (recovered.toLowerCase() !== signer.toLowerCase()) throw new Error("The signature does not match the connected wallet. Nothing was saved.");
  const signed = { vault, chainId, approval, signatures: [signature], digest: V.approvalDigest(vault, chainId, approval) };
  return { signed, json: V.toJson(signed) };
}

/** Is there a vault at this address, and can this wallet approve for it? */
export async function vaultStatus(client, vault, who) {
  const code = await client.getCode({ address: vault });
  if (!code || code === "0x") return { exists: false, isApprover: false };
  let isApprover = false;
  if (who) {
    try {
      isApprover = await client.readContract({ address: vault, abi: V.spendGuardVaultAbi, functionName: "isApprover", args: [who] });
    } catch {
      return { exists: true, isVault: false, isApprover: false };
    }
  }
  return { exists: true, isVault: true, isApprover };
}

// ------------------------------------------------------------------ deploy

/**
 * Deploys a SpendGuardVault with the package's deployVault: the connected wallet is owner, guardian and
 * the one approver; the agent is registered. The wallet confirms two transactions.
 */
export async function deployTestVault({ wallet, client, owner, agent }) {
  if (agent.toLowerCase() === owner.toLowerCase()) {
    throw new Error("Use a separate address for the agent. If the agent used your wallet, it could change the vault's settings and approve its own payments.");
  }
  const fromBlock = await client.getBlockNumber();
  const vault = await V.deployVault(wallet, client, { owner, guardian: owner, approvers: [owner], agents: [agent] });
  return { vault: V.getAddress(vault), fromBlock };
}

// ------------------------------------------------------------------ log

export function planChunks(from, to, size = LOG_CHUNK) {
  if (to < from) return [];
  const out = [];
  for (let a = from; a <= to; a += size) out.push([a, a + size - 1n > to ? to : a + size - 1n]);
  return out;
}

/** Null when the range is readable here, otherwise what to do instead. */
export function rangeProblem(from, to, max = MAX_LOG_RANGE) {
  if (from < 0n) return "The start block cannot be negative.";
  if (to < from) return `The start block ${from.toLocaleString("en-GB")} is after the latest block ${to.toLocaleString("en-GB")}.`;
  const size = to - from + 1n;
  if (size > max) {
    return `That is ${size.toLocaleString("en-GB")} blocks. This page reads at most ${max.toLocaleString("en-GB")} blocks at a time, because the public BNB testnet endpoint answers 5,000 blocks per request. Enter a later start block, such as the block your vault was created in (shown on BscScan).`;
  }
  return null;
}

const isRangeError = (e) => {
  const code = e?.code ?? e?.cause?.code;
  const text = String(e?.details || e?.shortMessage || e?.message || "");
  if (/rate limit|too many requests/i.test(text)) return false;
  return code === -32602 || code === -32005 || /block range|range (is )?too (large|wide|big)|too many (blocks|results)|query returned more than/i.test(text);
};

/**
 * eth_getLogs in chunks. A chunk the endpoint still refuses as too large is split in half and retried.
 * Other errors are retried twice, then reported.
 */
export async function fetchLogsChunked(client, address, from, to, opts = {}) {
  const { chunk = LOG_CHUNK, concurrency = 4, minChunk = 50n, onProgress, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;
  const queue = planChunks(from, to, chunk).map(([a, b]) => ({ a, b, tries: 0 }));
  const total = to - from + 1n;
  let done = 0n;
  const logs = [];
  const worker = async () => {
    while (queue.length) {
      const job = queue.shift();
      try {
        logs.push(...(await client.getLogs({ address, fromBlock: job.a, toBlock: job.b })));
        done += job.b - job.a + 1n;
        onProgress?.({ done, total });
      } catch (e) {
        const span = job.b - job.a + 1n;
        if (isRangeError(e) && span > minChunk) {
          const mid = job.a + span / 2n - 1n;
          queue.unshift({ a: job.a, b: mid, tries: 0 }, { a: mid + 1n, b: job.b, tries: 0 });
        } else if (!isRangeError(e) && job.tries < 2) {
          await sleep(300 * (job.tries + 1));
          queue.push({ ...job, tries: job.tries + 1 });
        } else {
          throw new Error(`Could not read blocks ${job.a.toLocaleString("en-GB")}–${job.b.toLocaleString("en-GB")}: ${friendlyError(e)}`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return logs.sort((x, y) => (x.blockNumber === y.blockNumber ? Number(x.logIndex) - Number(y.logIndex) : x.blockNumber < y.blockNumber ? -1 : 1));
}

/** The decoding of the package's readLog, kept here so the browser can read a bounded range. */
export function decodeVaultLogs(logs) {
  const out = [];
  for (const log of logs) {
    try {
      const ev = V.decodeEventLog({ abi: V.spendGuardVaultAbi, data: log.data, topics: log.topics });
      const args = { ...ev.args };
      if (ev.eventName === "SpendRefused") args.reason = V.REASONS[args.reason] ?? String(args.reason);
      out.push({ event: ev.eventName, blockNumber: log.blockNumber, txHash: log.transactionHash, logIndex: log.logIndex, args });
    } catch {
      // not one of the vault's events
    }
  }
  return out;
}

const KIND = {
  SpendExecuted: "payment",
  SpendReleased: "payment",
  SpendQueued: "payment",
  SpendCancelled: "payment",
  SpendRefused: "refusal",
  ApprovalRevoked: "approval",
};

const TITLE = {
  SpendExecuted: "Paid",
  SpendReleased: "Paid after waiting",
  SpendQueued: "Waiting before release",
  SpendCancelled: "Waiting payment cancelled",
  SpendRefused: "Refused",
  ApprovalRevoked: "Approval revoked",
  AgentSet: "Agent changed",
  ApproverSet: "Approver changed",
  GuardianSet: "Guardian set",
  PolicySet: "Token limits set",
  RequiredApprovalsSet: "Approvals needed set",
  TimelockDelaySet: "Waiting time set",
  AllowlistEnabled: "Recipient allowlist changed",
  RecipientAllowed: "Allowed recipient changed",
  Frozen: "Vault frozen",
  Unfrozen: "Vault unfrozen",
  Withdrawn: "Owner withdrew funds",
  OwnershipTransferStarted: "Ownership transfer started",
  OwnershipTransferred: "Owner set",
};

export function kindOf(entry) {
  return KIND[entry.event] ?? "setup";
}

export function titleOf(entry) {
  if (entry.event === "SpendRefused") return `Refused: ${entry.args.reason}`;
  if (entry.event === "AgentSet") return entry.args.enabled ? "Agent added" : "Agent removed";
  if (entry.event === "ApproverSet") return entry.args.enabled ? "Approver added" : "Approver removed";
  return TITLE[entry.event] ?? entry.event;
}

/** Counts for the summary: payments, refusals, distinct approvals seen in use, settings changes. */
export function summarise(entries) {
  const digests = new Set();
  const s = { payments: 0, refusals: 0, approvals: 0, revoked: 0, setup: 0, total: entries.length };
  for (const e of entries) {
    const k = kindOf(e);
    if (e.event === "SpendExecuted" || e.event === "SpendReleased") s.payments++;
    if (k === "refusal") s.refusals++;
    if (e.event === "ApprovalRevoked") s.revoked++;
    if (k === "setup") s.setup++;
    if (typeof e.args?.digest === "string" && e.event !== "ApprovalRevoked") digests.add(e.args.digest.toLowerCase());
  }
  s.approvals = digests.size;
  return s;
}

/** Reads and decodes a bounded block range of the vault's events. */
export async function readVaultLog(client, vault, { from, to, ...opts } = {}) {
  const head = to ?? (await client.getBlockNumber());
  const start = from ?? (head > DEFAULT_LOOKBACK ? head - DEFAULT_LOOKBACK + 1n : 0n);
  const problem = rangeProblem(start, head, opts.maxRange ?? MAX_LOG_RANGE);
  if (problem) throw new RangeError(problem);
  const logs = await fetchLogsChunked(client, vault, start, head, opts);
  const entries = decodeVaultLogs(logs);
  return { from: start, to: head, entries, summary: summarise(entries) };
}
