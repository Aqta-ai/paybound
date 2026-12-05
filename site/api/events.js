// Read-only: every payment and refusal of the Paybound vault on BSC testnet, read from the chain,
// and the owner's withdrawals, counted apart from payments.
//
// Each request reads the chain head and every vault event after the snapshot in history.js
// (eth_getLogs, 5,000 blocks per call, the public endpoint's limit). The snapshot holds the older
// events of finalized blocks; scripts/refresh-site-history.mjs rebuilds it from the chain from
// the vault's first block, and anyone can run it. Two snapshot events are re-read from the chain
// on every request as a spot check. If the chain cannot be read, the response is the last good
// read, labelled as a snapshot with its date. No number is ever invented.
import HIST from "../history.js";
import { paymentStats } from "../read-meta.js";

export const RPC = "https://bsc-prebsc-dataseed.bnbchain.org";
export const CHAIN_ID = 97;
export const VAULT = "0x190d9e1a4d9193371aa7b884db61bd93e71ae146";
export const START = 144750619; // the vault's deployment block
export const CHUNK = 5000;
export const SCAN = "https://testnet.bscscan.com";
// The invented supplier of the public example approval (Kowloon Ceramics).
export const SUPPLIER = "0xc2177666cf501222986a3c447f03327f9d366cc6";
export const REASONS = ["Ok", "Paused", "NotAgent", "BadSignature", "NotEnoughApprovers", "Expired", "Revoked", "UsesExhausted", "TokenMismatch", "RecipientMismatch", "RecipientNotAllowed", "ZeroAmount", "AmountAboveApproval", "CapExceeded", "DailyLimitExceeded", "InsufficientBalance"];
// keccak256 of the event signatures in contracts/SpendGuardVault.sol (checked by test/ts/site-events.test.ts).
export const T_EXEC = "0x956921cde5479120cb06d2311b81dab58237a2966828047963ae4a89254b5448"; // SpendExecuted(bytes32,address,address,address,uint256,uint32,uint256)
export const T_REF = "0xf20bba9b3164b676fc624b091d5399791077605c97be6f33081ce1581a867a36"; // SpendRefused(bytes32,address,address,address,uint256,uint8)
export const T_REL = "0x4a2f39306235c8b162742f43b893e66d34e2382e3be5ae41fa7eb0b2fbe74be9"; // SpendReleased(uint256,bytes32,address,address,uint256)
export const T_WD = "0xd1c19fbcd4551a5edfb66d43d2e337c04837afda3482b42bdf569a8fccdae5fb"; // Withdrawn(address,address,uint256): the owner takes funds out; not an agent payment
export const TOPICS = [T_EXEC, T_REF, T_REL, T_WD];
export const PENDING_COUNT = "0xea70b4af"; // pendingCount()

// Per request: at most LIVE_CHUNKS eth_getLogs calls (about 30 hours of BSC testnet blocks),
// 12 at a time, within TIME_BUDGET_MS. Anything older than that and newer than the snapshot is
// reported as a gap, never filled with a guess.
export const LIVE_CHUNKS = 48;
export const PARALLEL = 12;
export const TIME_BUDGET_MS = 4000;

const hex = (n) => "0x" + n.toString(16);
const word = (data, i) => data.slice(2 + 64 * i, 2 + 64 * (i + 1));
const addr = (topicOrWord) => "0x" + topicOrWord.slice(-40).toLowerCase();
const isHex = (s, n) => typeof s === "string" && new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s);

export const txUrl = (tx) => `${SCAN}/tx/${tx}`;
export const blockUrl = (b) => `${SCAN}/block/${b}`;

/**
 * One RPC log of the vault into a decision (kind "paid" or "refused") or an owner withdrawal
 * (kind "withdrawn"), or null for anything else.
 */
export function decodeLog(l) {
  if (!l || l.removed || !Array.isArray(l.topics) || typeof l.data !== "string") return null;
  if (String(l.address || VAULT).toLowerCase() !== VAULT) return null;
  if (!isHex(l.transactionHash, 64)) return null;
  const t0 = l.topics[0];
  const block = parseInt(l.blockNumber, 16), logIndex = parseInt(l.logIndex, 16);
  const time = l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : null;
  const base = { tx: l.transactionHash.toLowerCase(), block, logIndex, time: Number.isInteger(time) ? time : null };
  if (t0 === T_EXEC && l.topics.length === 4 && l.data.length >= 2 + 64 * 4) {
    return { kind: "paid", ...base, digest: l.topics[1], agent: addr(l.topics[2]), recipient: addr(l.topics[3]),
      token: addr(word(l.data, 0)), amount: BigInt("0x" + word(l.data, 1)).toString(), reason: 0 };
  }
  if (t0 === T_REF && l.topics.length === 4 && l.data.length >= 2 + 64 * 3) {
    const reason = parseInt(word(l.data, 2), 16);
    return { kind: "refused", ...base, digest: l.topics[1], agent: addr(l.topics[2]), recipient: addr(l.topics[3]),
      token: addr(word(l.data, 0)), amount: BigInt("0x" + word(l.data, 1)).toString(), reason };
  }
  if (t0 === T_REL && l.topics.length === 4 && l.data.length >= 2 + 64 * 2) {
    // A queued payment released after its delay: the money moves here, so it counts as paid.
    return { kind: "paid", released: true, ...base, digest: l.topics[2], agent: null, recipient: addr(l.topics[3]),
      token: addr(word(l.data, 0)), amount: BigInt("0x" + word(l.data, 1)).toString(), reason: 0 };
  }
  if (t0 === T_WD && l.topics.length === 3 && l.data.length >= 2 + 64) {
    return { kind: "withdrawn", ...base, token: addr(l.topics[1]), to: addr(l.topics[2]), amount: BigInt("0x" + word(l.data, 0)).toString() };
  }
  return null;
}

/** Splits RPC logs into decisions (payments and refusals) and owner withdrawals. */
export function splitLogs(logs) {
  const decoded = logs.map(decodeLog).filter(Boolean);
  return { decisions: decoded.filter((e) => e.kind !== "withdrawn"), withdrawals: decoded.filter((e) => e.kind === "withdrawn") };
}

/** Newest first, one entry per (tx, logIndex). Later sources win, so a live read replaces a snapshot copy. */
export function mergeEvents(...lists) {
  const byKey = new Map();
  for (const list of lists) for (const e of list) byKey.set(e.tx + ":" + e.logIndex, e);
  return [...byKey.values()].sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
}

/** The counts the homepage shows, computed only from the events given. */
export function summarize(events, { supplier = SUPPLIER, withdrawals = null } = {}) {
  const paid = events.filter((e) => e.kind === "paid");
  const refused = events.filter((e) => e.kind === "refused");
  const refusedByReason = {};
  for (const e of refused) {
    const name = REASONS[e.reason] ?? String(e.reason);
    refusedByReason[name] = (refusedByReason[name] || 0) + 1;
  }
  const paidTo = {};
  for (const e of paid) paidTo[e.recipient] = (paidTo[e.recipient] || 0) + 1;
  const sum = (list) => list.reduce((s, e) => s + BigInt(e.amount), 0n).toString();
  return {
    decisions: events.length,
    paid: paid.length,
    refused: refused.length,
    refusedByReason,
    paidTo,
    paidToSupplier: paid.filter((e) => e.recipient === supplier).length,
    paidToOther: paid.filter((e) => e.recipient !== supplier).length,
    // Payments whose event names a recipient under a signed approval (see read-meta.js), of all payments.
    paidToApprovedRecipient: paymentStats(events).toApprovedRecipient,
    // Owner withdrawals are not agent payments and are never counted in paid. null: the snapshot predates withdrawal tracking.
    ownerWithdrawals: Array.isArray(withdrawals) ? withdrawals.length : null,
    paidAmount: sum(paid),
    refusedAmount: sum(refused),
  };
}

const withLinks = (e) => ({ ...e, url: txUrl(e.tx), at: e.time ? new Date(e.time * 1000).toISOString() : null });

export function makeRpc(url = RPC, { fetchImpl = fetch, tries = 3, timeoutMs = 6000 } = {}) {
  return async function rpc(method, params) {
    let last;
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetchImpl(url, { method: "POST", signal: AbortSignal.timeout(timeoutMs), headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        const j = await r.json();
        if (!j.error) return j.result;
        last = new Error(method + ": " + (j.error.message || "error"));
      } catch (e) {
        last = e;
      }
      await new Promise((s) => setTimeout(s, 250 * (i + 1)));
    }
    throw last || new Error(method + " failed");
  };
}

/**
 * Reads the chain. Throws if the head or any requested block range cannot be read: a partial
 * read is never presented as a full one. A range the time budget does not reach is a gap.
 */
export async function readChain({ rpc, hist = HIST, now = () => Date.now(), budgetMs = TIME_BUDGET_MS, liveChunks = LIVE_CHUNKS, random = Math.random } = {}) {
  const t0 = now();
  const headBlock = await rpc("eth_getBlockByNumber", ["latest", false]);
  const head = parseInt(headBlock?.number, 16), headTime = parseInt(headBlock?.timestamp, 16);
  if (!Number.isInteger(head) || head <= 0) throw new Error("bad head");
  const snapTo = Math.max(START - 1, Math.min(hist.upTo ?? START - 1, head));
  const ranges = [];
  for (let b = head; b > snapTo && ranges.length < liveChunks; b -= CHUNK) ranges.push([Math.max(snapTo + 1, b - CHUNK + 1), b]);
  const logs = [];
  let liveFrom = head + 1;
  for (let i = 0; i < ranges.length; i += PARALLEL) {
    if (i > 0 && now() - t0 > budgetMs) break;
    const batch = ranges.slice(i, i + PARALLEL);
    const parts = await Promise.all(batch.map(([a, b]) => rpc("eth_getLogs", [{ address: VAULT, fromBlock: hex(a), toBlock: hex(b), topics: [TOPICS] }])));
    for (const p of parts) {
      if (!Array.isArray(p)) throw new Error("bad logs");
      logs.push(...p);
    }
    liveFrom = batch[batch.length - 1][0];
  }
  const { decisions: fresh, withdrawals: freshWd } = splitLogs(logs);
  const events = mergeEvents(hist.events || [], fresh);
  // Withdrawals older than the snapshot come from the snapshot; a snapshot made before they were tracked has none to offer.
  const withdrawals = Array.isArray(hist.withdrawals) ? mergeEvents(hist.withdrawals, freshWd) : null;
  const gap = liveFrom > snapTo + 1 ? { from: snapTo + 1, to: liveFrom - 1 } : null;

  // Queued payments are not decisions yet; the vault's own counter says whether any exist.
  const queuedP = rpc("eth_call", [{ to: VAULT, data: PENDING_COUNT }, hex(head)]).then((r) => Number(BigInt(r))).catch(() => null);

  // Spot check: re-read two snapshot events from the chain and confirm each log is there, unchanged.
  // ok is true or false from the chain, or null when the receipt could not be read.
  const pool = (hist.events || []).filter((e) => e.block <= snapTo);
  const picks = [];
  for (let k = 0; k < 2 && pool.length; k++) picks.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  const spot = await Promise.all(picks.map(async (e) => {
    try {
      const rc = await rpc("eth_getTransactionReceipt", [e.tx]);
      const log = (rc?.logs || []).find((l) => parseInt(l.logIndex, 16) === e.logIndex);
      const d = log && decodeLog(log);
      return { tx: e.tx, ok: !!d && d.kind === e.kind && d.recipient === e.recipient && d.amount === e.amount && d.reason === e.reason && parseInt(rc.blockNumber, 16) === e.block };
    } catch {
      return { tx: e.tx, ok: null };
    }
  }));
  const queued = await queuedP;

  return {
    source: "chain",
    readAt: new Date(now()).toISOString(),
    chainId: CHAIN_ID, rpc: RPC, vault: VAULT, start: START,
    head, headTime: Number.isInteger(headTime) ? new Date(headTime * 1000).toISOString() : null,
    snapshot: { to: snapTo, at: hist.generatedAt ?? null, events: (hist.events || []).length, spotCheck: spot },
    liveFrom, liveTo: head, gap,
    // Complete means every block from the vault's deployment to the head is covered and every spot check
    // re-read its event from the chain and found it unchanged. A check that could not read the chain is not a pass.
    complete: !gap && spot.every((x) => x.ok === true),
    queued,
    counts: summarize(events, { withdrawals }),
    latest: events[0] ? withLinks(events[0]) : null,
    events: events.map(withLinks),
    withdrawals: withdrawals ? withdrawals.map(withLinks) : null,
    // Older field names, kept for existing readers (site/app.js, paybound-mcp).
    indexedTo: snapTo,
  };
}

/** The response when the chain cannot be read: the newest good read, clearly marked. */
export function snapshotResponse({ lastGood, hist = HIST, error }) {
  if (lastGood) return { ...lastGood, source: "snapshot", complete: false, snapshotOf: lastGood.readAt, note: "BSC testnet could not be read just now. These are the results of the last good read, at " + lastGood.readAt + ".", error: undefined, readError: String(error?.message || error || "") };
  const events = mergeEvents(hist.events || []);
  const withdrawals = Array.isArray(hist.withdrawals) ? mergeEvents(hist.withdrawals) : null;
  return {
    source: "snapshot",
    readAt: null,
    snapshotOf: hist.generatedAt ?? null,
    note: "BSC testnet could not be read just now. These are the events indexed to block " + hist.upTo + (hist.generatedAt ? ", read at " + hist.generatedAt : "") + ".",
    chainId: CHAIN_ID, rpc: RPC, vault: VAULT, start: START,
    head: hist.upTo, headTime: hist.upToTime ?? null,
    snapshot: { to: hist.upTo, at: hist.generatedAt ?? null, events: events.length, spotCheck: [] },
    liveFrom: null, liveTo: null, gap: null, complete: false,
    queued: null,
    counts: summarize(events, { withdrawals }),
    latest: events[0] ? withLinks(events[0]) : null,
    events: events.map(withLinks),
    withdrawals: withdrawals ? withdrawals.map(withLinks) : null,
    indexedTo: hist.upTo,
  };
}

// The last good chain read in this warm instance, served (labelled) if the next read fails.
let lastGood = null;

export default async function handler(req, res) {
  try {
    const out = await readChain({ rpc: makeRpc(RPC, { tries: 2, timeoutMs: 4000 }) });
    lastGood = out;
    res.setHeader("cache-control", "s-maxage=60, stale-while-revalidate=300");
    res.status(200).json(out);
  } catch (e) {
    res.setHeader("cache-control", "s-maxage=15");
    res.status(200).json(snapshotResponse({ lastGood, error: e }));
  }
}
