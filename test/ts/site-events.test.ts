// SPDX-License-Identifier: Apache-2.0
// The site's chain reader (site/api/events.js): decoding vault logs, counting decisions, merging the
// snapshot with the live read, reporting gaps, and falling back to a labelled snapshot. Fixture logs
// only; nothing here touches a network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keccak256, toHex, toFunctionSelector } from "viem";
// @ts-ignore plain JavaScript served as is by the site
import * as E from "../../site/api/events.js";
// @ts-ignore plain JavaScript served as is by the site
import HIST from "../../site/history.js";
// @ts-ignore plain JavaScript served as is by the site
import { describeRead, paymentStats, isApprovedPayment } from "../../site/read-meta.js";
// @ts-ignore plain JavaScript served as is by the site
import { IDS } from "../../site/api/proof.js";

const pad = (h: string) => h.replace(/^0x/, "").padStart(64, "0");
const word = (n: bigint | number) => pad(BigInt(n).toString(16));
const TOKEN = "0x3b6875dac9c9a42958f63cd541f8f410fb777595";
const AGENT = "0xd7ed8d1aeb93235226934a48cf5fb523f602bb35";
const OTHER = "0x47a31a6ab2c43488f56b6444daec1f2032fb2aca";
const DIGEST = "0x" + "ab".repeat(32);
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const amt = (usd: number) => BigInt(usd) * 10n ** 18n;

function paidLog(n: number, block: number, recipient = E.SUPPLIER, usd = 3400) {
  return { address: E.VAULT, topics: [E.T_EXEC, DIGEST, "0x" + pad(AGENT), "0x" + pad(recipient)],
    data: "0x" + word(BigInt(TOKEN)) + word(amt(usd)) + word(1) + word(amt(usd)),
    blockNumber: toHex(block), transactionHash: tx(n), logIndex: "0x0", blockTimestamp: toHex(1795732268 + block - 145059850), removed: false };
}
function refusedLog(n: number, block: number, reason: number, recipient = OTHER) {
  return { address: E.VAULT, topics: [E.T_REF, DIGEST, "0x" + pad(AGENT), "0x" + pad(recipient)],
    data: "0x" + word(BigInt(TOKEN)) + word(amt(3400)) + word(reason),
    blockNumber: toHex(block), transactionHash: tx(n), logIndex: "0x1", blockTimestamp: toHex(1795732268), removed: false };
}
function withdrawnLog(n: number, block: number, to = OTHER, usd = 50) {
  return { address: E.VAULT, topics: [E.T_WD, "0x" + pad(TOKEN), "0x" + pad(to)], data: "0x" + word(amt(usd)),
    blockNumber: toHex(block), transactionHash: tx(n), logIndex: "0x3", blockTimestamp: toHex(1795732300), removed: false };
}
function releasedLog(n: number, block: number) {
  return { address: E.VAULT, topics: [E.T_REL, "0x" + word(1), DIGEST, "0x" + pad(E.SUPPLIER)],
    data: "0x" + word(BigInt(TOKEN)) + word(amt(9000)), blockNumber: toHex(block), transactionHash: tx(n), logIndex: "0x0", removed: false };
}

/** A fake JSON-RPC endpoint over a fixed set of logs. */
function fakeChain({ head, logs, fail = new Set<string>(), receipts = {} as Record<string, unknown>, calls = [] as string[] }:
  { head: number; logs: any[]; fail?: Set<string>; receipts?: Record<string, unknown>; calls?: string[] }) {
  return async (method: string, params: any[]) => {
    calls.push(method);
    if (fail.has(method)) throw new Error(method + " failed");
    if (method === "eth_getBlockByNumber") return { number: toHex(head), timestamp: toHex(1796504673) };
    if (method === "eth_call") return "0x" + word(0);
    if (method === "eth_getTransactionReceipt") return receipts[params[0]] ?? null;
    if (method === "eth_getLogs") {
      const { fromBlock, toBlock, address } = params[0];
      const a = parseInt(fromBlock, 16), b = parseInt(toBlock, 16);
      assert.ok(b - a + 1 <= E.CHUNK, "never asks for more than one chunk");
      assert.equal(address, E.VAULT);
      return logs.filter((l: any) => parseInt(l.blockNumber, 16) >= a && parseInt(l.blockNumber, 16) <= b);
    }
    throw new Error("unexpected " + method);
  };
}

describe("site chain reader: decoding", () => {
  it("uses the vault's real event topics and the pendingCount selector", () => {
    const src = readFileSync(new URL("../../contracts/SpendGuardVault.sol", import.meta.url), "utf8");
    assert.match(src, /event SpendExecuted\(\s*bytes32 indexed digest,\s*address indexed agent,\s*address indexed recipient,\s*address token,\s*uint256 amount,\s*uint32 useIndex,\s*uint256 totalSpent\s*\)/);
    assert.equal(E.T_EXEC, keccak256(toHex("SpendExecuted(bytes32,address,address,address,uint256,uint32,uint256)")));
    assert.equal(E.T_REF, keccak256(toHex("SpendRefused(bytes32,address,address,address,uint256,uint8)")));
    assert.equal(E.T_REL, keccak256(toHex("SpendReleased(uint256,bytes32,address,address,uint256)")));
    assert.equal(E.PENDING_COUNT, toFunctionSelector("pendingCount()"));
    assert.match(src, /event Withdrawn\(address indexed token, address indexed to, uint256 amount\)/);
    assert.equal(E.T_WD, keccak256(toHex("Withdrawn(address,address,uint256)")));
    assert.deepEqual(E.TOPICS, [E.T_EXEC, E.T_REF, E.T_REL, E.T_WD]);
  });

  it("decodes an owner withdrawal as its own kind, apart from payments and refusals", () => {
    const w = E.decodeLog(withdrawnLog(9, 145060100, OTHER, 50));
    assert.deepEqual({ kind: w.kind, token: w.token, to: w.to, amount: w.amount, block: w.block }, { kind: "withdrawn", token: TOKEN, to: OTHER, amount: amt(50).toString(), block: 145060100 });
    const split = E.splitLogs([paidLog(1, 10), withdrawnLog(2, 11), refusedLog(3, 12, 9)]);
    assert.deepEqual(split.decisions.map((e: any) => e.kind), ["paid", "refused"]);
    assert.deepEqual(split.withdrawals.map((e: any) => e.kind), ["withdrawn"]);
    assert.equal(E.decodeLog({ ...withdrawnLog(2, 11), topics: [E.T_WD, "0x" + pad(TOKEN)] }), null, "a withdrawal without its recipient topic is ignored");
  });

  it("decodes a payment, a refusal with its reason and a released payment", () => {
    const p = E.decodeLog(paidLog(1, 145059850));
    assert.deepEqual({ kind: p.kind, recipient: p.recipient, agent: p.agent, token: p.token, amount: p.amount, reason: p.reason, time: p.time },
      { kind: "paid", recipient: E.SUPPLIER, agent: AGENT, token: TOKEN, amount: amt(3400).toString(), reason: 0, time: 1795732268 });
    const r = E.decodeLog(refusedLog(2, 145059835, 9));
    assert.equal(r.kind, "refused");
    assert.equal(E.REASONS[r.reason], "RecipientMismatch");
    assert.equal(r.recipient, OTHER);
    const rel = E.decodeLog(releasedLog(3, 145060000));
    assert.equal(rel.kind, "paid");
    assert.equal(rel.released, true);
    assert.equal(rel.amount, amt(9000).toString());
    assert.equal(rel.time, null);
  });

  it("ignores removed logs, other contracts, other events and malformed data", () => {
    assert.equal(E.decodeLog({ ...paidLog(1, 1), removed: true }), null);
    assert.equal(E.decodeLog({ ...paidLog(1, 1), address: OTHER }), null);
    assert.equal(E.decodeLog({ ...paidLog(1, 1), topics: ["0x" + "00".repeat(32), DIGEST, DIGEST, DIGEST] }), null);
    assert.equal(E.decodeLog({ ...paidLog(1, 1), data: "0x" + word(1) }), null);
    assert.equal(E.decodeLog({ ...paidLog(1, 1), transactionHash: "0x12" }), null);
    assert.equal(E.decodeLog(null), null);
  });
});

describe("site chain reader: counting", () => {
  it("counts paid, refused by reason and where payments went", () => {
    const events = E.mergeEvents([paidLog(1, 10), paidLog(2, 11), paidLog(3, 12, OTHER, 5),
      refusedLog(4, 13, 9), refusedLog(5, 14, 9), refusedLog(6, 15, 7), refusedLog(7, 16, 3), releasedLog(8, 17)].map(E.decodeLog));
    const c = E.summarize(events);
    assert.equal(c.decisions, 8);
    assert.equal(c.paid, 4);
    assert.equal(c.refused, 4);
    assert.deepEqual(c.refusedByReason, { RecipientMismatch: 2, UsesExhausted: 1, BadSignature: 1 });
    assert.equal(c.paidToSupplier, 3);
    assert.equal(c.paidToOther, 1);
    assert.deepEqual(c.paidTo, { [E.SUPPLIER]: 3, [OTHER]: 1 });
    assert.equal(c.paidAmount, (amt(3400) * 2n + amt(5) + amt(9000)).toString());
    assert.equal(c.refusedAmount, (amt(3400) * 4n).toString());
  });

  it("counts nothing from nothing", () => {
    const c = E.summarize([]);
    assert.equal(c.decisions + c.paid + c.refused + c.paidToOther + c.paidToApprovedRecipient, 0);
    assert.deepEqual(c.refusedByReason, {});
    assert.equal(c.ownerWithdrawals, null, "unknown, not zero, when withdrawals were not read");
  });

  it("counts payments under a signed approval apart from owner withdrawals", () => {
    const events = E.mergeEvents([paidLog(1, 10), paidLog(2, 11, OTHER, 5), refusedLog(3, 12, 9)].map(E.decodeLog));
    const withdrawals = [withdrawnLog(4, 13), withdrawnLog(5, 14)].map(E.decodeLog);
    const c = E.summarize(events, { withdrawals });
    assert.equal(c.paid, 2);
    assert.equal(c.paidToApprovedRecipient, 2, "every payment event names a recipient under an approval digest");
    assert.equal(c.ownerWithdrawals, 2);
    assert.equal(c.decisions, 3, "withdrawals are not decisions");
    assert.equal(E.summarize(events, { withdrawals: [] }).ownerWithdrawals, 0);
  });

  it("reads P of P from the events and does not count a payment that names no approval or recipient", () => {
    const good = E.decodeLog(paidLog(1, 10));
    assert.equal(isApprovedPayment(good), true);
    assert.equal(isApprovedPayment({ ...good, digest: "0x12" }), false);
    assert.equal(isApprovedPayment({ ...good, recipient: "0x" + "00".repeat(20) }), false);
    assert.equal(isApprovedPayment({ ...good, kind: "refused" }), false);
    assert.deepEqual(paymentStats([good, { ...good, tx: tx(2), digest: "" }, E.decodeLog(refusedLog(3, 11, 9))]), { paid: 2, toApprovedRecipient: 1 });
    assert.deepEqual(paymentStats([]), { paid: 0, toApprovedRecipient: 0 });
  });

  it("merges newest first and keeps one entry per log", () => {
    const a = E.decodeLog(paidLog(1, 10)), b = E.decodeLog(refusedLog(2, 20, 9));
    const merged = E.mergeEvents([a], [b, { ...a, time: 99 }]);
    assert.deepEqual(merged.map((e: any) => e.tx), [b.tx, a.tx]);
    assert.equal(merged[1].time, 99, "the later source wins");
  });
});

describe("site chain reader: reading the chain", () => {
  // Fixture blocks sit above the vault's deployment block, as on chain.
  const S = E.START;
  const hist = { upTo: S + 200_000, generatedAt: "2026-12-05T21:07:24.255Z", events: [E.decodeLog(paidLog(1, S + 150_000)), E.decodeLog(refusedLog(2, S + 160_000, 7))] };
  const receipts = Object.fromEntries([paidLog(1, S + 150_000), refusedLog(2, S + 160_000, 7)].map((l) => [l.transactionHash, { blockNumber: l.blockNumber, logs: [l] }]));

  it("adds live events after the snapshot, covers every block and reports the read", async () => {
    const calls: string[] = [];
    const rpc = fakeChain({ head: S + 212_345, logs: [paidLog(3, S + 205_000), refusedLog(4, S + 212_345, 9), paidLog(5, S + 199_000)], receipts, calls });
    const out = await E.readChain({ rpc, hist, now: () => Date.parse("2026-12-05T21:08:00Z") });
    assert.equal(out.source, "chain");
    assert.equal(out.readAt, "2026-12-05T21:08:00.000Z");
    assert.equal(out.head, S + 212_345);
    assert.equal(out.liveFrom, S + 200_001);
    assert.equal(out.gap, null);
    assert.equal(out.complete, true);
    assert.equal(out.queued, 0);
    assert.equal(out.counts.decisions, 4, "the log at block 199,000 is inside the snapshot range and not read live");
    assert.equal(out.counts.paid, 2);
    assert.deepEqual(out.counts.refusedByReason, { UsesExhausted: 1, RecipientMismatch: 1 });
    assert.equal(out.latest.tx, tx(4));
    assert.equal(out.latest.url, "https://testnet.bscscan.com/tx/" + tx(4));
    assert.equal(out.events[0].at, new Date(1795732268 * 1000).toISOString());
    assert.deepEqual(out.snapshot.spotCheck.map((s: any) => s.ok), [true, true]);
    assert.equal(calls.filter((m) => m === "eth_getLogs").length, 3);
  });

  it("reads owner withdrawals live and from the snapshot, apart from the decisions", async () => {
    const withHist = { ...hist, withdrawals: [E.decodeLog(withdrawnLog(7, S + 120_000))] };
    const rpc = fakeChain({ head: S + 212_345, logs: [withdrawnLog(8, S + 205_000), paidLog(3, S + 205_001)], receipts });
    const out = await E.readChain({ rpc, hist: withHist });
    assert.equal(out.counts.ownerWithdrawals, 2);
    assert.equal(out.withdrawals.length, 2);
    assert.equal(out.withdrawals[0].tx, tx(8));
    assert.equal(out.withdrawals[0].url, "https://testnet.bscscan.com/tx/" + tx(8));
    assert.equal(out.counts.decisions, 3, "withdrawals are not decisions");
    assert.ok(out.events.every((e: any) => e.kind === "paid" || e.kind === "refused"));
  });

  it("does not report zero withdrawals from a snapshot that predates withdrawal tracking", async () => {
    const out = await E.readChain({ rpc: fakeChain({ head: S + 212_345, logs: [withdrawnLog(8, S + 205_000)], receipts }), hist });
    assert.equal(out.withdrawals, null);
    assert.equal(out.counts.ownerWithdrawals, null);
  });

  it("is not complete when a spot check could not read the chain", async () => {
    const noReceipts = fakeChain({ head: S + 200_010, logs: [], receipts: {} });
    const out = await E.readChain({ rpc: noReceipts, hist, random: () => 0 });
    assert.ok(out.snapshot.spotCheck.every((s: any) => s.ok === null || s.ok === false));
    assert.equal(out.complete, false);
  });

  it("reports a gap instead of guessing when the snapshot is older than the live window", async () => {
    const rpc = fakeChain({ head: S + 200_000 + E.CHUNK * 10, logs: [paidLog(3, S + 200_500)], receipts });
    const out = await E.readChain({ rpc, hist, liveChunks: 4 });
    assert.deepEqual(out.gap, { from: S + 200_001, to: S + 200_000 + E.CHUNK * 6 });
    assert.equal(out.complete, false);
    assert.equal(out.counts.decisions, 2, "the payment inside the gap is not counted");
  });

  it("marks the read incomplete when a snapshot event does not match the chain", async () => {
    const changed = { ...receipts, [tx(1)]: { blockNumber: toHex(S + 150_000), logs: [paidLog(1, S + 150_000, OTHER)] } };
    const out = await E.readChain({ rpc: fakeChain({ head: S + 200_010, logs: [], receipts: changed }), hist, random: () => 0 });
    assert.ok(out.snapshot.spotCheck.some((s: any) => s.ok === false));
    assert.equal(out.complete, false);
  });

  it("throws rather than return a partial read when a range fails", async () => {
    await assert.rejects(E.readChain({ rpc: fakeChain({ head: S + 212_345, logs: [], fail: new Set(["eth_getLogs"]) }), hist }));
    await assert.rejects(E.readChain({ rpc: fakeChain({ head: S + 212_345, logs: [], fail: new Set(["eth_getBlockByNumber"]) }), hist }));
  });

  it("falls back to the snapshot, labelled with its date, when the chain cannot be read", () => {
    const s = E.snapshotResponse({ hist, error: new Error("down") });
    assert.equal(s.source, "snapshot");
    assert.equal(s.snapshotOf, hist.generatedAt);
    assert.equal(s.readAt, null);
    assert.equal(s.complete, false);
    assert.equal(s.counts.decisions, 2);
    assert.match(s.note, /could not be read/);
    const last = { source: "chain", readAt: "2026-12-05T21:00:00.000Z", counts: { decisions: 3 } };
    const t = E.snapshotResponse({ lastGood: { ...last, complete: true }, hist, error: new Error("down") });
    assert.equal(t.source, "snapshot");
    assert.equal(t.complete, false, "a snapshot is never complete, whatever the last read said");
    assert.equal(t.snapshotOf, last.readAt);
    assert.equal(t.counts.decisions, 3);
  });

  it("the handler answers 200 with the labelled snapshot when the endpoint is down", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
    try {
      let status = 0, body: any, headers: Record<string, string> = {};
      const res = { setHeader: (k: string, v: string) => { headers[k] = v; }, status: (s: number) => { status = s; return res; }, json: (j: unknown) => { body = j; } };
      await E.default({ query: {} }, res);
      assert.equal(status, 200);
      assert.equal(body.source, "snapshot");
      assert.equal(headers["cache-control"], "s-maxage=15");
      assert.equal(body.counts.decisions, HIST.events.length);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("site read description", () => {
  const S = E.START;
  const base = { source: "chain", head: S + 212_345, indexedTo: S + 200_000, liveFrom: S + 200_001, gap: null, complete: true,
    snapshot: { to: S + 200_000, spotCheck: [{ tx: tx(1), ok: true }, { tx: tx(2), ok: true }] } };
  const n = (x: number) => x.toLocaleString("en-GB");

  it("a complete read says snapshot to block X, spot-checked, read live from X+1 to the head", () => {
    const d = describeRead(base, 78);
    assert.equal(d.text, `78 decisions · snapshot to block ${n(S + 200_000)}, spot-checked · read live from block ${n(S + 200_001)} to ${n(S + 212_345)}`);
    assert.equal(d.warning, null);
    assert.equal(d.complete, true);
  });

  it("an incomplete read never says live or spot-checked and warns that the spot check did not complete", () => {
    for (const ev of [
      { ...base, complete: false, snapshot: { ...base.snapshot, spotCheck: [{ tx: tx(1), ok: false }, { tx: tx(2), ok: true }] } },
      { ...base, complete: false, snapshot: { ...base.snapshot, spotCheck: [{ tx: tx(1), ok: null }, { tx: tx(2), ok: true }] } },
      { ...base, complete: false, liveFrom: S + 205_001, gap: { from: S + 200_001, to: S + 205_000 } },
      { ...base, complete: undefined },
    ]) {
      const d = describeRead(ev, 78);
      assert.doesNotMatch(d.text, /live|spot-checked/i);
      assert.match(d.warning, /spot check did not complete/);
      assert.match(d.warning, /not confirmed complete/);
      assert.equal(d.complete, false);
    }
    assert.match(describeRead({ ...base, complete: false, snapshot: { ...base.snapshot, spotCheck: [{ ok: false }] } }, 1).warning, /does not match the chain/);
    assert.match(describeRead({ ...base, complete: false, snapshot: { ...base.snapshot, spotCheck: [{ ok: null }, { ok: true }] } }, 1).warning, /1 of 2 stored events could not be re-read/);
    assert.match(describeRead({ ...base, complete: false, liveFrom: S + 205_001, gap: { from: S + 200_001, to: S + 205_000 } }, 1).warning, new RegExp(`blocks ${n(S + 200_001)} to ${n(S + 205_000)} were not read`));
  });

  it("a snapshot served because the chain could not be read says so and is never described as live", () => {
    const snap = E.snapshotResponse({ hist: { upTo: S + 1000, generatedAt: "2026-12-05T21:07:24.255Z", events: [] }, error: new Error("down") });
    const d = describeRead(snap, 0);
    assert.doesNotMatch(d.text, /\blive\b|spot-checked/);
    assert.match(d.warning, /spot check did not run/);
    assert.match(d.warning, /could not be read just now/);
  });

  it("the page uses these descriptions, the P of P stat and the vault's event log", () => {
    const html = readFileSync(new URL("../../site/index.html", import.meta.url), "utf8");
    const app = readFileSync(new URL("../../site/app.js", import.meta.url), "utf8");
    assert.match(html, /id="sApproved"/);
    assert.match(html, /payments went to a recipient named in a signed approval/);
    assert.match(html, /bscscan\.com\/address\/0x190d9e1a4d9193371aa7b884db61bd93e71ae146#events"[^>]*><b id="sApproved"/, "the headline stat opens the vault's event log, not the token-transfer list");
    assert.doesNotMatch(html, /tokentxns/);
    assert.doesNotMatch(html + app, /paid to anyone but the approved supplier|sWrong/);
    assert.doesNotMatch(app, /"Approved supplier"/, "a paid row names the recipient, never an unconditional approved-supplier label");
    assert.match(html, /id="readWarn"/);
  });

  it("every Kowloon Ceramics mention on the page is marked invented and token amounts are plural", () => {
    for (const f of ["site/index.html", "site/app.js"]) {
      const src = readFileSync(new URL("../../" + f, import.meta.url), "utf8");
      const mentions = src.match(/Kowloon Ceramics/g) || [];
      const marked = src.match(/Kowloon Ceramics \(invented\)/g) || [];
      assert.ok(mentions.length > 0 && mentions.length === marked.length, f + ": every mention is marked invented");
      assert.doesNotMatch(src, /3,400 test token\b(?!s)/, f + ": 3,400 test tokens");
    }
  });
});

describe("site data files", () => {
  it("history.js is a sorted, de-duplicated read of the vault with block times", () => {
    assert.equal(HIST.vault, E.VAULT);
    assert.equal(HIST.start, E.START);
    const keys = HIST.events.map((e: any) => e.tx + ":" + e.logIndex);
    assert.equal(new Set(keys).size, keys.length);
    for (let i = 1; i < HIST.events.length; i++) assert.ok(HIST.events[i - 1].block >= HIST.events[i].block);
    for (const e of HIST.events) {
      assert.ok(e.block >= E.START && e.block <= HIST.upTo);
      assert.ok(Number.isInteger(e.time), "every snapshot event carries its block time");
      assert.match(e.tx, /^0x[0-9a-f]{64}$/);
    }
  });

  it("history.js carries the owner withdrawals of the vault, apart from the decisions", () => {
    assert.ok(Array.isArray(HIST.withdrawals), "withdrawals are tracked in the snapshot");
    const keys = HIST.withdrawals.map((e: any) => e.tx + ":" + e.logIndex);
    assert.equal(new Set(keys).size, keys.length);
    for (const e of HIST.withdrawals) {
      assert.equal(e.kind, "withdrawn");
      assert.ok(e.block >= E.START && e.block <= HIST.upTo);
      assert.match(e.to, /^0x[0-9a-f]{40}$/);
    }
  });

  it("every Seal record names a vault decision that is in the chain read, with the same outcome", () => {
    const records = JSON.parse(readFileSync(new URL("../../site/records.json", import.meta.url), "utf8"));
    assert.deepEqual(new Set(records.map((r: any) => r.record.action_id)), IDS);
    for (const r of records) {
      const e = HIST.events.find((x: any) => x.tx === r.tx && x.logIndex === Number(r.args.log_index));
      assert.ok(e, "record " + r.record.action_id + " names a decision in history.js");
      assert.equal(r.args.vault.toLowerCase(), E.VAULT);
      assert.equal(r.args.vault_outcome, e.kind === "paid" ? "Executed" : "Refused");
      if (e.kind === "refused") assert.equal(r.args.vault_reason, E.REASONS[e.reason]);
    }
  });
});
