// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ATLAS_FEED, type AtlasQuote } from "../../agent/atlas.js";
import {
  buildAuthorizeArgs, buildHoldArgs, buildOutcomeArgs, canonical, requestSealRecord, sealAllowed, sha256Hex,
  SEAL_AGENT, SEAL_ALLOWED, SEAL_BLOCKED, SEAL_TOOL_AUTHORIZE, SEAL_TOOL_HOLD, SEAL_TOOL_OUTCOME,
} from "../../live/record.js";
import type { ApprovalRef, LiveRun } from "../../live/types.js";

const VAULT = "0xAbCdEf0000000000000000000000000000000001";
const atlas: AtlasQuote = {
  source: "Atlas", symbol: "USDT", price: 0.99868, lastUpdated: "2026-12-06T07:00:00.000Z", chainId: 56,
  feed: ATLAS_FEED, block: "70000000", blockHash: `0x${"b".repeat(64)}`, round: "1234", answer: "998680000000000000", decimals: 18,
};
type Reading = Pick<LiveRun, "run_id" | "atlas" | "atlas_error" | "cmc" | "decision" | "labels">;

const holdRun: Reading = {
  run_id: "2026-12-06T08:00:00Z-ab12", atlas: null, atlas_error: "Atlas RPC block time is out of range",
  cmc: { source: "CoinMarketCap", symbol: "USDT", price: 0.9998, lastUpdated: "2026-12-06T07:59:00.000Z" },
  decision: { action: "hold", reason: "atlas_unreadable", detail: "Atlas could not be read, so the payment was held" },
  labels: ["testnet payment", "test token"],
};
const payRun: Reading = {
  run_id: "2026-12-06T09:00:00Z-cd34", atlas, atlas_error: null,
  cmc: { source: "CoinMarketCap", symbol: "USDT", price: 0.99859, lastUpdated: "2026-12-06T08:59:00.000Z" },
  decision: { action: "pay", reason: "none", detail: "Atlas 0.99868, CoinMarketCap 0.99859, gap 0.00009" },
  labels: ["testnet payment", "test token", "scripted testnet approver"],
};
const approval: ApprovalRef = {
  invoice_ref: "atlas-live-2026-12-06T09Z", digest: `0x${"d".repeat(64)}`, signer: "0xAAAA000000000000000000000000000000000002",
  signer_kind: "scripted testnet approver key", payee: "0xBBBB000000000000000000000000000000000003", amount: "100",
  token: "0xCCCC000000000000000000000000000000000004", vault: VAULT,
};

function allStrings(args: Record<string, unknown>) {
  for (const [k, v] of Object.entries(args)) {
    assert.ok(typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string")), `${k} is not a string`);
  }
}

describe("canonical", () => {
  it("sorts keys, has no spaces and uses JSON.stringify for strings", () => {
    assert.equal(canonical({ b: ["x", "y"], a: "1" }), `{"a":"1","b":["x","y"]}`);
    assert.equal(canonical({}), "{}");
    assert.equal(canonical([]), "[]");
    assert.equal(canonical(""), `""`);
    assert.equal(canonical({ z: "", a: { c: "2", b: "1" } }), `{"a":{"b":"1","c":"2"},"z":""}`);
    assert.equal(canonical({ q: "say \"hi\"\n", u: "caf\u00e9 \u{1f600}" }), `{"q":"say \\"hi\\"\\n","u":"caf\u00e9 \u{1f600}"}`);
    assert.equal(canonical({ B: "1", a: "2", _: "3" }), `{"B":"1","_":"3","a":"2"}`);
  });

  it("hashes to the known SHA-256", () => {
    assert.equal(sha256Hex(canonical({ b: ["x", "y"], a: "1" })), "ca6c8b6e4c1db6db2999d379789b26787a902050226cec8b11469e68cffce538");
  });
});

describe("Seal args", () => {
  it("a hold carries the reading and no payment fields", () => {
    const args = buildHoldArgs(holdRun);
    allStrings(args);
    assert.deepEqual(args, {
      chain_id_payment: "97", chain_id_price: "56", run_id: holdRun.run_id,
      atlas_feed: "", atlas_block: "", atlas_block_hash: "", atlas_round: "", atlas_answer: "", atlas_decimals: "",
      atlas_last_updated: "", atlas_error: "Atlas RPC block time is out of range", cmc_price: "0.999800",
      cmc_last_updated: "2026-12-06T07:59:00.000Z",
      decision: "hold", hold_reason: "atlas_unreadable", decision_detail: "Atlas could not be read, so the payment was held",
      labels: ["testnet payment", "test token"],
    });
  });

  it("the authorize args carry the exact payment, the approval and both readings", () => {
    const args = buildAuthorizeArgs(payRun, approval);
    allStrings(args);
    assert.equal(args.run_id, payRun.run_id);
    assert.equal(args.invoice_ref, "atlas-live-2026-12-06T09Z");
    assert.equal(args.approval_digest, approval.digest);
    assert.equal(args.approval_signer, approval.signer.toLowerCase());
    assert.equal(args.approval_signer_kind, "scripted testnet approver key");
    assert.equal(args.payee, approval.payee.toLowerCase());
    assert.equal(args.amount, "100");
    assert.equal(args.token, approval.token.toLowerCase());
    assert.equal(args.vault, VAULT.toLowerCase());
    assert.equal(args.atlas_feed, ATLAS_FEED);
    assert.equal(args.atlas_block, "70000000");
    assert.equal(args.atlas_block_hash, atlas.blockHash);
    assert.equal(args.atlas_round, "1234");
    assert.equal(args.atlas_answer, "998680000000000000");
    assert.equal(args.atlas_decimals, "18");
    assert.equal(args.atlas_last_updated, atlas.lastUpdated);
    assert.equal(args.cmc_price, "0.998590");
    assert.equal(args.decision, "pay");
    assert.equal(args.hold_reason, "none");
    // Written before the payment: it cannot carry a vault outcome.
    assert.ok(!Object.keys(args).some((k) => k.startsWith("vault_")));
  });

  it("the outcome args reference the authorize record and carry the vault result", () => {
    const args = buildOutcomeArgs({
      run_id: payRun.run_id, invoice_ref: approval.invoice_ref, authorize_action_id: "act_1",
      vault: { status: "paid", reason: "", tx: `0x${"c".repeat(64)}`, block: "80000000" },
    });
    allStrings(args);
    assert.deepEqual(args, {
      chain_id_payment: "97", run_id: payRun.run_id, invoice_ref: approval.invoice_ref, authorize_action_id: "act_1",
      vault_status: "paid", vault_reason: "", vault_tx: `0x${"c".repeat(64)}`, vault_block: "80000000",
    });
    const none = buildOutcomeArgs({ run_id: "r", invoice_ref: "i", authorize_action_id: "a", vault: { status: "not_sent", reason: "Seal refused", tx: null, block: null } });
    assert.equal(none.vault_tx, "");
    assert.equal(none.vault_block, "");
    assert.equal(none.vault_reason, "Seal refused");
  });

  it("uses empty strings when CoinMarketCap is missing", () => {
    const args = buildHoldArgs({ ...holdRun, cmc: null });
    assert.equal(args.cmc_price, "");
    assert.equal(args.cmc_last_updated, "");
    allStrings(args);
  });
});

describe("requestSealRecord", () => {
  const args = buildAuthorizeArgs(payRun, approval);
  const goodHash = sha256Hex(canonical(args));
  const good = (over: Record<string, unknown> = {}) => ({ action_id: "act_1", args_hash: goodHash, tool: SEAL_TOOL_AUTHORIZE, agent: SEAL_AGENT, outcome: "ALLOWED", ...over });

  function mock(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) {
    return async (url: string, init?: RequestInit) => {
      if (seen) { seen.url = url; seen.init = init; }
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
  }
  const opts = (f: (url: string, init?: RequestInit) => Promise<Response>) => ({ apiUrl: "https://seal.invalid/", apiKey: " test-key \n", fetch: f });

  it("returns the record when Seal binds the same tool and args", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const record = good();
    const ref = await requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(200, { outcome: "ALLOWED", action_id: "act_1", record }, seen)));
    assert.deepEqual(ref, { action_id: "act_1", args_hash: goodHash, outcome: "ALLOWED", record });
    assert.equal(seen.url, "https://seal.invalid/v1/actions/authorize");
    assert.equal(seen.init?.method, "POST");
    assert.equal((seen.init?.headers as Record<string, string>).authorization, "Bearer test-key");
    assert.ok(seen.init?.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(String(seen.init?.body)), { tool: SEAL_TOOL_AUTHORIZE, agent: SEAL_AGENT, args });
    assert.equal(sealAllowed(ref, args), true);
  });

  it("returns a BLOCKED record as a record, and it is not permission", async () => {
    const record = good({ outcome: "BLOCKED" });
    const ref = await requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(200, { outcome: "BLOCKED", record, reason: "Blocked by policy" })));
    assert.equal(ref.outcome, SEAL_BLOCKED);
    assert.equal(sealAllowed(ref, args), false);
  });

  it("uses the gateway's exact outcome values", () => {
    assert.equal(SEAL_ALLOWED, "ALLOWED");
    assert.equal(SEAL_BLOCKED, "BLOCKED");
    assert.deepEqual([SEAL_TOOL_AUTHORIZE, SEAL_TOOL_OUTCOME, SEAL_TOOL_HOLD], [
      "bnb.vault.atlas_live_run.authorize", "bnb.vault.atlas_live_run.outcome", "bnb.vault.atlas_live_run.hold",
    ]);
  });

  it("sealAllowed is false for anything but an ALLOWED record over these exact args", () => {
    const ref = { action_id: "act_1", args_hash: goodHash, outcome: "ALLOWED", record: good() };
    assert.equal(sealAllowed(ref, args), true);
    assert.equal(sealAllowed(null, args), false);
    assert.equal(sealAllowed(undefined, args), false);
    assert.equal(sealAllowed({ ...ref, outcome: "allowed" }, args), false);
    assert.equal(sealAllowed({ ...ref, outcome: "BLOCKED" }, args), false);
    assert.equal(sealAllowed({ ...ref, record: good({ outcome: "BLOCKED" }) }, args), false, "the signed record decides");
    assert.equal(sealAllowed({ ...ref, record: null }, args), false);
    assert.equal(sealAllowed(ref, { ...args, amount: "101" }), false, "a record for other args is not permission");
  });

  it("fails on a non-200 response", async () => {
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(429, { detail: "rate limited" }))), /Seal returned 429/);
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(503, { detail: "Action record could not be stored" }))), /Seal returned 503/);
  });

  it("fails on a 200 response without a record", async () => {
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(200, { outcome: "ALLOWED" }))), /without a record/);
  });

  it("fails when the record does not bind these args, this tool, this agent or a known outcome", async () => {
    const call = (record: unknown, top: Record<string, unknown> = {}) => requestSealRecord(SEAL_TOOL_AUTHORIZE, args, opts(mock(200, { record, ...top })));
    await assert.rejects(call(good({ args_hash: "0".repeat(64) })), /args_hash does not match/);
    await assert.rejects(call(good({ tool: SEAL_TOOL_HOLD })), /different tool/);
    await assert.rejects(call(good({ agent: "someone-else/1.0" })), /different agent/);
    await assert.rejects(call(good({ action_id: "" })), /no action_id/);
    await assert.rejects(call(good({ outcome: "allowed" })), /unknown outcome/);
    await assert.rejects(call(good({ outcome: undefined })), /unknown outcome/);
    await assert.rejects(call(good({ outcome: "BLOCKED" }), { outcome: "ALLOWED" }), /disagree on the outcome/);
    await assert.rejects(call(good(), { action_id: "act_other" }), /disagree on action_id/);
  });

  it("fails when Seal does not answer in time", async () => {
    const hang = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, args, { ...opts(hang), timeoutMs: 50 }), (e: Error) => e.name === "TimeoutError");
  });

  it("fails without a key or a tool and never calls fetch", async () => {
    let called = false;
    const f = async () => { called = true; return new Response("{}"); };
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, args, { apiUrl: "https://seal.invalid", apiKey: "  ", fetch: f }), /key is not set/);
    await assert.rejects(requestSealRecord("", args, opts(f)), /tool is not set/);
    await assert.rejects(requestSealRecord(SEAL_TOOL_AUTHORIZE, { bad: 1 as unknown as string }, opts(f)), /not a string/);
    assert.equal(called, false);
  });
});
