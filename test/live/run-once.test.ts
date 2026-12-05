// SPDX-License-Identifier: Apache-2.0
// The fail-closed paths of one live run, with every outside dependency injected. No network:
// the payment chain, the mainnet probe, Seal, the price readers, the clock and the store are fakes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ATLAS_FEED, type AtlasQuote } from "../../agent/atlas.js";
import { approvalDigest } from "../../sdk/index.js";
import { canonical, sha256Hex, SEAL_TOOL_AUTHORIZE, SEAL_TOOL_HOLD, SEAL_TOOL_OUTCOME } from "../../live/record.js";
import {
  approvalFor, DRY_RUN_STORE, invoiceRefFor, main, RECEIPT_WAIT_MS, SEND_DEADLINE_MS,
  type ChainOutcome, type Deps, type MainnetState, type PaymentChain, type PaymentConfig,
} from "../../live/run.js";
import type { RunStore } from "../../live/store.js";
import type { CmcQuote, LiveRun, PendingRun } from "../../live/types.js";

// Throwaway keys used only inside this file; they sign nothing outside it.
const APPROVER_KEY = `0x${"11".repeat(32)}` as Hex;
const AGENT_KEY = `0x${"22".repeat(32)}` as Hex;
const SEAL_KEY = "seal-test-key-not-real-000000";
const TX = `0x${"7".repeat(64)}` as Hex;
const NOW = new Date("2026-12-06T17:17:05.000Z");

const ANSWER = "1000250682475725324";
const atlas: AtlasQuote = {
  source: "Atlas", symbol: "USDT", price: Number(formatUnits(BigInt(ANSWER), 18)), lastUpdated: "2026-12-06T09:00:00.000Z", chainId: 56,
  feed: ATLAS_FEED, block: "70000000", blockHash: `0x${"b".repeat(64)}`, round: "1234", answer: ANSWER, decimals: 18,
};
const cmc: CmcQuote = { source: "CoinMarketCap", symbol: "USDT", price: 1.0001, lastUpdated: "2026-12-06T17:16:30.000Z" };

const ENV = {
  BSC_TESTNET_RPC_URL: "https://testnet-rpc.invalid/k-abcdef123456",
  ATLAS_BSC_RPC_URL: "https://mainnet-rpc.invalid",
  VAULT_ADDRESS: "0x190d9e1a4d9193371aa7b884db61bd93e71ae146",
  TOKEN_ADDRESS: "0x3b6875dac9c9a42958f63cd541f8f410fb777595",
  SUPPLIER_ADDRESS: "0x00000000000000000000000000000000000000aa",
  PAYMENT_AMOUNT: "100",
  APPROVER_PRIVATE_KEY: APPROVER_KEY,
  AGENT_PRIVATE_KEY: AGENT_KEY,
  SEAL_API_URL: "https://seal.invalid",
  SEAL_API_KEY: SEAL_KEY,
  ATLAS_RUNS_STORE: "gcs:some-shared-bucket/runs",
};

type SealMode = "ALLOWED" | "BLOCKED" | "timeout" | "http503" | "wrong_hash";
type Opts = {
  env?: Record<string, string | undefined>;
  dryRun?: boolean;
  chainId?: number | "unreachable";
  mainnet?: (address: string) => MainnetState | "unreachable";
  atlas?: AtlasQuote | null;
  cmc?: CmcQuote | null;
  seal?: Partial<Record<string, SealMode>>;
  receipt?: ChainOutcome | null | "throws";
  sendThrows?: boolean;
  prepareThrows?: boolean;
  appendThrows?: boolean;
  pendingThrows?: boolean;
  gas?: bigint;
  clock?: () => Date;
};

function harness(o: Opts = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const events: string[] = []; // the order things happened in
  const sealCalls: { tool: string; args: Record<string, string | string[]>; action_id: string }[] = [];
  const stored: LiveRun[] = [];
  const pending = new Map<string, PendingRun>();
  const storeSpecs: string[] = [];
  let connected = 0;
  let cfgSeen: PaymentConfig | null = null;

  const store: RunStore = {
    async append(run) {
      events.push("store.append");
      if (o.appendThrows) throw new Error("writing run object failed with HTTP 503");
      stored.push(run);
    },
    async latest() { return stored; },
    async markPending(p) {
      events.push("store.markPending");
      if (o.pendingThrows) throw new Error("writing pending marker failed with HTTP 503");
      pending.set(p.run_id, p);
    },
    async clearPending(id) { events.push("store.clearPending"); pending.delete(id); },
    async listPending() { return [...pending.keys()]; },
  };

  const chain: PaymentChain = {
    async chainId() {
      if (o.chainId === "unreachable") throw new Error("HTTP request failed. URL: https://testnet-rpc.invalid/k-abcdef123456");
      return o.chainId ?? 97;
    },
    async gasBalance() { return o.gas ?? 500_000_000_000_000_000n; },
    async signApproval(approval) {
      events.push("chain.signApproval");
      return { signer: privateKeyToAccount(APPROVER_KEY).address, signature: `0x${"ab".repeat(65)}` as Hex };
    },
    async prepare() {
      events.push("chain.prepare");
      if (o.prepareThrows) throw new Error("insufficient funds for gas");
      return {
        hash: TX,
        async send() {
          events.push("chain.send");
          if (o.sendThrows) throw new Error("request timed out");
        },
      };
    },
    async waitOutcome(hash, timeoutMs) {
      events.push("chain.waitOutcome");
      assert.equal(hash, TX);
      assert.equal(timeoutMs, RECEIPT_WAIT_MS);
      if (o.receipt === "throws") throw new Error("rpc down");
      return o.receipt === undefined ? { status: "success", block: "80000000", event: { name: "SpendExecuted" } } : o.receipt;
    },
  };

  const fetchSeal = async (url: string, init?: RequestInit): Promise<Response> => {
    assert.equal(url, "https://seal.invalid/v1/actions/authorize");
    assert.equal((init?.headers as Record<string, string>).authorization, `Bearer ${SEAL_KEY}`);
    const body = JSON.parse(String(init?.body)) as { tool: string; agent: string; args: Record<string, string | string[]> };
    const mode: SealMode = o.seal?.[body.tool] ?? "ALLOWED";
    events.push(`seal.${body.tool.split(".").pop()}`);
    if (mode === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (mode === "http503") return Response.json({ detail: "Action record could not be stored; the decision was not issued" }, { status: 503 });
    const action_id = `act_${sealCalls.length + 1}`;
    sealCalls.push({ tool: body.tool, args: body.args, action_id });
    const outcome = mode === "BLOCKED" ? "BLOCKED" : "ALLOWED";
    const args_hash = mode === "wrong_hash" ? "0".repeat(64) : sha256Hex(canonical(body.args));
    const record = {
      v: "action-1", action_id, org_id: "org_test", session_id: "", intent_hash: "", agent: body.agent, tool: body.tool,
      args_hash, outcome, policy_applied: [], timestamp: NOW.toISOString(), public_key: "test", signature: "test",
    };
    return Response.json({ outcome, action_id, record, ...(mode === "BLOCKED" ? { reason: "Blocked by policy" } : {}) });
  };

  const deps: Deps = {
    env: { ...ENV, ...(o.env ?? {}) },
    dryRun: o.dryRun ?? false,
    now: o.clock ?? (() => NOW),
    suffix: () => "abc123",
    out: (l) => { out.push(l); events.push(l.includes('"event":"atlas_live_tx"') ? "log.tx" : l.includes('"event":"atlas_live_run"') ? "log.run" : "log.other"); },
    err: (l) => err.push(l),
    readAtlas: async () => { const a = o.atlas === undefined ? atlas : o.atlas; if (!a) throw new Error("Atlas RPC returned the wrong chain"); return a; },
    readCmc: async () => { const c = o.cmc === undefined ? cmc : o.cmc; if (!c) throw new Error("CMC_API_KEY is not set"); return c; },
    fetch: fetchSeal,
    openStore: (spec) => { storeSpecs.push(spec); return store; },
    connect: (cfg) => { connected++; cfgSeen = cfg; return chain; },
    mainnetState: async (_rpc, address) => {
      const s = o.mainnet ? o.mainnet(address) : { chainId: 56, nonce: 0, balance: 0n };
      if (s === "unreachable") throw new Error("HTTP request failed.");
      return s;
    },
    manifest: () => null,
  };

  const json = (event: string) => out.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((j) => j.event === event);
  const count = (name: string) => events.filter((e) => e === name).length;
  return { deps, out, err, events, sealCalls, stored, pending, storeSpecs, json, count, connected: () => connected, cfg: () => cfgSeen };
}

// No transaction was signed or sent, on any path.
function assertNoTx(h: ReturnType<typeof harness>) {
  assert.equal(h.count("chain.prepare"), 0, "no transaction was signed");
  assert.equal(h.count("chain.send"), 0, "no transaction was sent");
  assert.equal(h.json("atlas_live_tx").length, 0);
  for (const r of h.stored) assert.equal(r.vault.tx, null);
}

function assertNoSecrets(h: ReturnType<typeof harness>) {
  const all = [...h.out, ...h.err, JSON.stringify(h.stored)].join("\n");
  for (const s of [APPROVER_KEY, AGENT_KEY, SEAL_KEY, "k-abcdef123456"]) assert.ok(!all.includes(s), "a secret reached the output");
}

describe("configuration and key safety", () => {
  it("a wrong payment chain id exits 2 without a transaction, a reading or a Seal call", async () => {
    const h = harness({ chainId: 56 });
    assert.equal(await main(h.deps), 2);
    assertNoTx(h);
    assert.equal(h.sealCalls.length, 0);
    assert.equal(h.stored.length, 0);
    assert.match(h.err[0], /config error: payment chain id is 56/);
    assert.equal(h.json("atlas_live_config_error").length, 1);
    assertNoSecrets(h);
  });

  it("refuses the same key as approver and agent", async () => {
    const h = harness({ env: { AGENT_PRIVATE_KEY: APPROVER_KEY } });
    assert.equal(await main(h.deps), 2);
    assert.equal(h.connected(), 0);
    assertNoTx(h);
    assert.match(h.err[0], /must be different addresses/);
  });

  it("refuses a key whose address has a nonce or a balance on BNB Smart Chain mainnet", async () => {
    const agent = privateKeyToAccount(AGENT_KEY).address;
    const approver = privateKeyToAccount(APPROVER_KEY).address;
    const used = harness({ mainnet: (a) => ({ chainId: 56, nonce: a === agent ? 3 : 0, balance: 0n }) });
    assert.equal(await main(used.deps), 2);
    assertNoTx(used);
    assert.match(used.err[0], /AGENT_PRIVATE_KEY address has a nonce of 3/);
    const funded = harness({ mainnet: (a) => ({ chainId: 56, nonce: 0, balance: a === approver ? 1n : 0n }) });
    assert.equal(await main(funded.deps), 2);
    assertNoTx(funded);
    assert.match(funded.err[0], /APPROVER_PRIVATE_KEY address has a nonce of 0 and a balance of 1 wei/);
    assertNoSecrets(funded);
  });

  it("sends nothing when the mainnet key check cannot be completed", async () => {
    for (const mainnet of [() => "unreachable" as const, () => ({ chainId: 97, nonce: 0, balance: 0n })]) {
      const h = harness({ mainnet });
      assert.equal(await main(h.deps), 0);
      assertNoTx(h);
      assert.equal(h.stored[0].vault.status, "not_sent");
      assert.equal(h.stored[0].vault.reason, "mainnet key check unavailable");
      assert.equal(h.count("seal.authorize"), 0, "Seal is not asked to allow a payment that cannot be sent");
    }
  });

  it("sends nothing when the payment chain is unreachable, and still records the run", async () => {
    const h = harness({ chainId: "unreachable" });
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.equal(h.stored[0].vault.reason, "payment chain unreachable");
    assertNoSecrets(h);
  });

  it("needs a Seal key for a live run, because Seal comes before the payment", async () => {
    const h = harness({ env: { SEAL_API_KEY: "" } });
    assert.equal(await main(h.deps), 2);
    assert.match(h.err[0], /SEAL_API_KEY is not set/);
    assertNoTx(h);
  });
});

describe("hold", () => {
  it("sends no transaction and writes one Seal hold record with the reading", async () => {
    const h = harness({ cmc: null });
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.equal(h.count("chain.signApproval"), 0);
    assert.deepEqual(h.sealCalls.map((c) => c.tool), [SEAL_TOOL_HOLD]);
    const run = h.stored[0];
    assert.equal(run.decision.action, "hold");
    assert.equal(run.decision.reason, "cmc_unreadable");
    assert.deepEqual(run.vault, { status: "not_sent", reason: "", tx: null, block: null });
    assert.equal(run.approval, null);
    assert.equal(run.seal_authorize, null);
    assert.equal(run.seal_outcome, null);
    assert.equal(run.seal_hold?.ref?.action_id, "act_1");
    assert.equal(run.seal_hold?.args.atlas_answer, ANSWER);
    assert.equal(run.seal_hold?.args.hold_reason, "cmc_unreadable");
    assert.ok(!("payee" in run.seal_hold!.args), "a hold record carries no payment fields");
    const line = h.json("atlas_live_run")[0];
    assert.equal(line.decision, "hold");
    assert.equal(line.hold_reason, "cmc_unreadable");
    assert.equal(line.seal_hold_ok, true);
    assert.equal(line.seal_ok, true);
    assert.equal(line.seal_authorize_ok, null);
  });

  it("a hold whose Seal record fails is still stored, and the log line says so", async () => {
    const h = harness({ atlas: null, seal: { [SEAL_TOOL_HOLD]: "http503" } });
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.equal(h.stored[0].seal_hold?.ref, null);
    assert.match(h.stored[0].seal_hold?.error ?? "", /Seal returned 503/);
    assert.equal(h.json("atlas_live_run")[0].seal_ok, false);
    assert.equal(h.json("atlas_live_run")[0].severity, "WARNING");
  });
});

describe("Seal before the payment", () => {
  it("a Seal refusal sends no transaction and is recorded as Seal refused", async () => {
    const h = harness({ seal: { [SEAL_TOOL_AUTHORIZE]: "BLOCKED" } });
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.equal(h.count("chain.signApproval"), 0, "the approval is not even signed");
    const run = h.stored[0];
    assert.deepEqual(run.vault, { status: "not_sent", reason: "Seal refused", tx: null, block: null });
    assert.equal(run.seal_authorize?.ref?.outcome, "BLOCKED");
    // The outcome record still closes the pair: it says nothing was sent.
    assert.equal(run.seal_outcome?.args.authorize_action_id, run.seal_authorize?.ref?.action_id);
    assert.equal(run.seal_outcome?.args.vault_status, "not_sent");
    assert.equal(run.seal_outcome?.args.vault_reason, "Seal refused");
    assert.equal(h.json("atlas_live_run")[0].seal_authorize_outcome, "BLOCKED");
  });

  for (const mode of ["timeout", "http503", "wrong_hash"] as const) {
    it(`Seal ${mode} sends no transaction and is recorded as Seal unavailable`, async () => {
      const h = harness({ seal: { [SEAL_TOOL_AUTHORIZE]: mode } });
      assert.equal(await main(h.deps), 0);
      assertNoTx(h);
      assert.equal(h.count("chain.signApproval"), 0);
      const run = h.stored[0];
      assert.deepEqual(run.vault, { status: "not_sent", reason: "Seal unavailable", tx: null, block: null });
      assert.equal(run.seal_authorize?.ref, null);
      assert.ok(run.seal_authorize?.error);
      assert.equal(run.seal_outcome, null, "there is no authorize record to reference");
      const line = h.json("atlas_live_run")[0];
      assert.equal(line.seal_authorize_ok, false);
      assert.equal(line.seal_ok, false);
      assertNoSecrets(h);
    });
  }

  it("Seal allows, then the vault pays: authorize comes first, the hash is logged before the broadcast, and the outcome record references the first", async () => {
    const h = harness();
    assert.equal(await main(h.deps), 0);
    const order = h.events.filter((e) => !e.startsWith("log.other"));
    assert.deepEqual(order, [
      "seal.authorize", "chain.signApproval", "store.markPending", "chain.prepare", "log.tx", "chain.send", "chain.waitOutcome",
      "seal.outcome", "log.run", "store.append", "store.clearPending",
    ]);
    const run = h.stored[0];
    assert.deepEqual(run.vault, { status: "paid", reason: "", tx: TX, block: "80000000" });
    const [auth, outcome] = h.sealCalls;
    assert.equal(auth.tool, SEAL_TOOL_AUTHORIZE);
    assert.equal(outcome.tool, SEAL_TOOL_OUTCOME);
    // The authorize args name the exact payment and the approval it runs under.
    const cfg = h.cfg()!;
    const { approval, invoiceRef } = approvalFor(cfg, NOW);
    assert.equal(invoiceRef, "atlas-live-2026-12-06T17Z");
    assert.equal(auth.args.invoice_ref, invoiceRef);
    assert.equal(auth.args.approval_digest, approvalDigest(cfg.vault, 97, approval));
    assert.equal(auth.args.payee, ENV.SUPPLIER_ADDRESS);
    assert.equal(auth.args.amount, "100");
    assert.equal(auth.args.token, ENV.TOKEN_ADDRESS);
    assert.equal(auth.args.vault, ENV.VAULT_ADDRESS);
    assert.equal(auth.args.atlas_answer, ANSWER);
    assert.equal(auth.args.cmc_price, "1.000100");
    assert.equal(auth.args.approval_signer_kind, "scripted testnet approver key");
    assert.ok(!Object.keys(auth.args).some((k) => k.startsWith("vault_")), "written before the vault outcome exists");
    assert.deepEqual(outcome.args, {
      chain_id_payment: "97", run_id: run.run_id, invoice_ref: invoiceRef, authorize_action_id: auth.action_id,
      vault_status: "paid", vault_reason: "", vault_tx: TX, vault_block: "80000000",
    });
    assert.equal(run.seal_authorize?.ref?.outcome, "ALLOWED");
    assert.equal(run.seal_outcome?.ref?.action_id, outcome.action_id);
    assert.equal(run.approval?.signer_kind, "scripted testnet approver key");
    assert.ok(run.labels.includes("scripted testnet approver"));
    assert.equal(h.pending.size, 0, "the pending marker is cleared once the run is stored");
    const tx = h.json("atlas_live_tx")[0];
    assert.equal(tx.tx, TX);
    assert.equal(tx.run_id, run.run_id);
    const line = h.json("atlas_live_run")[0];
    assert.deepEqual(
      [line.decision, line.hold_reason, line.vault_status, line.seal_authorize_ok, line.seal_outcome_ok, line.seal_ok, line.agent_gas_bnb, line.agent_gas_low],
      ["pay", "none", "paid", true, true, true, 0.5, false],
    );
    assert.equal(h.storeSpecs[0], ENV.ATLAS_RUNS_STORE);
    assertNoSecrets(h);
  });

  it("Seal allows, then the vault refuses: both are recorded", async () => {
    const h = harness({ receipt: { status: "success", block: "80000001", event: { name: "SpendRefused", reason: "UsesExhausted" } } });
    assert.equal(await main(h.deps), 0);
    const run = h.stored[0];
    assert.deepEqual(run.vault, { status: "refused", reason: "UsesExhausted", tx: TX, block: "80000001" });
    assert.equal(run.seal_authorize?.ref?.outcome, "ALLOWED");
    assert.equal(run.seal_outcome?.args.vault_status, "refused");
    assert.equal(run.seal_outcome?.args.vault_reason, "UsesExhausted");
    assert.equal(run.seal_outcome?.args.vault_tx, TX);
    assert.equal(run.seal_outcome?.args.authorize_action_id, run.seal_authorize?.ref?.action_id);
    assert.ok(run.seal_outcome?.ref);
  });

  it("the outcome record failing does not hide the payment", async () => {
    const h = harness({ seal: { [SEAL_TOOL_OUTCOME]: "timeout" } });
    assert.equal(await main(h.deps), 0);
    assert.equal(h.stored[0].vault.status, "paid");
    assert.equal(h.stored[0].seal_outcome?.ref, null);
    const line = h.json("atlas_live_run")[0];
    assert.equal(line.seal_authorize_ok, true);
    assert.equal(line.seal_outcome_ok, false);
    assert.equal(line.seal_ok, false);
  });
});

describe("a sent transaction is never lost or mislabelled", () => {
  it("a store failure still logs the transaction hash and prints the run", async () => {
    const h = harness({ appendThrows: true });
    assert.equal(await main(h.deps), 1);
    assert.equal(h.json("atlas_live_tx")[0].tx, TX);
    assert.ok(h.events.indexOf("log.tx") < h.events.indexOf("chain.send"));
    assert.ok(h.events.indexOf("log.run") < h.events.indexOf("store.append"), "the summary is printed before the store write");
    assert.ok(h.out.some((l) => !l.startsWith("{") && l.includes(TX)), "the plain summary line carries the hash");
    const failed = h.json("atlas_live_store_failed")[0];
    assert.equal(failed.vault_tx, TX);
    assert.equal(failed.run.vault.status, "paid");
    assert.equal(failed.run.seal_authorize.ref.outcome, "ALLOWED");
    assert.equal(h.pending.size, 1, "the pending marker stays as the trace");
    assertNoSecrets(h);
  });

  it("does not sign a transaction when the pending marker cannot be written", async () => {
    const h = harness({ pendingThrows: true });
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.match(h.stored[0].vault.reason, /^run store unavailable/);
    assert.equal(h.stored[0].seal_outcome?.args.vault_status, "not_sent");
  });

  it("no receipt in time is unconfirmed, with the hash and no block", async () => {
    const h = harness({ receipt: null });
    assert.equal(await main(h.deps), 0);
    assert.deepEqual(h.stored[0].vault, { status: "unconfirmed", reason: "no receipt within 90 seconds", tx: TX, block: null });
    const failing = harness({ receipt: "throws" });
    assert.equal(await main(failing.deps), 0);
    assert.equal(failing.stored[0].vault.status, "unconfirmed");
  });

  it("a broadcast error keeps the hash: the node may have accepted the transaction", async () => {
    const lost = harness({ sendThrows: true, receipt: null });
    assert.equal(await main(lost.deps), 0);
    assert.deepEqual(lost.stored[0].vault, { status: "unconfirmed", reason: "broadcast error: request timed out", tx: TX, block: null });
    const landed = harness({ sendThrows: true });
    assert.equal(await main(landed.deps), 0);
    assert.equal(landed.stored[0].vault.status, "paid", "the receipt decides, not the broadcast error");
  });

  it("a mined revert is reverted, a queued payment is not paid, and a receipt without a vault event is unconfirmed", async () => {
    const reverted = harness({ receipt: { status: "reverted", block: "80000002", event: null } });
    await main(reverted.deps);
    assert.deepEqual(reverted.stored[0].vault, { status: "reverted", reason: "transaction reverted", tx: TX, block: "80000002" });
    const queued = harness({ receipt: { status: "success", block: "80000003", event: { name: "SpendQueued" } } });
    await main(queued.deps);
    assert.deepEqual(queued.stored[0].vault, { status: "refused", reason: "Queued", tx: TX, block: "80000003" });
    const bare = harness({ receipt: { status: "success", block: "80000004", event: null } });
    await main(bare.deps);
    assert.equal(bare.stored[0].vault.status, "unconfirmed");
    assert.equal(bare.stored[0].vault.block, "80000004");
  });

  it("an error before signing is not_sent and never invents a hash from the error text", async () => {
    const h = harness({ prepareThrows: true });
    assert.equal(await main(h.deps), 0);
    assert.equal(h.count("chain.send"), 0);
    assert.equal(h.stored[0].vault.status, "not_sent");
    assert.equal(h.stored[0].vault.tx, null);
    assert.match(h.stored[0].vault.reason, /before a transaction was signed: insufficient funds/);
  });

  it("does not sign late in a slow run", async () => {
    let t = NOW.getTime();
    // The clock jumps past the send deadline while Seal is answering.
    const h = harness({ clock: () => new Date(t) });
    const realFetch = h.deps.fetch;
    h.deps.fetch = async (u, i) => { const r = await realFetch(u, i); t += SEND_DEADLINE_MS + 1; return r; };
    assert.equal(await main(h.deps), 0);
    assertNoTx(h);
    assert.equal(h.stored[0].vault.reason, "run was too slow to send safely");
  });

  it("reports low gas on the log line", async () => {
    const h = harness({ gas: 1_000_000_000_000_000n });
    await main(h.deps);
    const line = h.json("atlas_live_run")[0];
    assert.equal(line.agent_gas_bnb, 0.001);
    assert.equal(line.agent_gas_low, true);
    assert.equal(line.severity, "WARNING");
  });
});

describe("dry run", () => {
  it("never opens the shared store, connects to no chain and calls Seal for nothing", async () => {
    const h = harness({ dryRun: true });
    assert.equal(await main(h.deps), 0);
    assert.deepEqual(h.storeSpecs, [DRY_RUN_STORE], "a gcs: store in the environment is ignored");
    assert.equal(h.connected(), 0);
    assert.equal(h.events.filter((e) => e.startsWith("seal.") || e.startsWith("chain.")).length, 0);
    const run = h.stored[0];
    assert.ok(run.labels.includes("dry run"));
    assert.equal(run.decision.action, "pay");
    assert.deepEqual(run.vault, { status: "not_sent", reason: "dry run", tx: null, block: null });
    assert.equal(run.seal_authorize?.ref, null);
    assert.equal(run.seal_authorize?.error, null);
    assert.equal(run.approval?.digest, "");
    assert.equal(h.json("atlas_live_run")[0].seal_ok, null);
    assert.match(h.out[0], /\(dry run\): pay; .*vault not_sent dry run; Seal authorize not called$/);
  });

  it("keeps a file: store when one is set, and needs no keys", async () => {
    const h = harness({ dryRun: true, cmc: null, env: { ATLAS_RUNS_STORE: "file:/tmp/x.jsonl", APPROVER_PRIVATE_KEY: undefined, AGENT_PRIVATE_KEY: undefined, SEAL_API_KEY: undefined } });
    assert.equal(await main(h.deps), 0);
    assert.deepEqual(h.storeSpecs, ["file:/tmp/x.jsonl"]);
    assert.equal(h.stored[0].decision.action, "hold");
    assert.equal(h.stored[0].seal_hold?.ref, null);
  });
});

describe("one approval per scheduled hour", () => {
  const cfg = { agent: privateKeyToAccount(AGENT_KEY).address, token: ENV.TOKEN_ADDRESS as Hex, supplier: ENV.SUPPLIER_ADDRESS as Hex, amount: 100n * 10n ** 18n };
  const vault = ENV.VAULT_ADDRESS as Hex;

  it("two executions in the same hour build the same approval digest, so the vault's one-use rule refuses the second", () => {
    const a = approvalFor(cfg, new Date("2026-12-06T17:17:05.000Z"));
    const b = approvalFor(cfg, new Date("2026-12-06T17:48:59.000Z"));
    assert.equal(a.invoiceRef, b.invoiceRef);
    assert.deepEqual(a.approval, b.approval);
    assert.equal(approvalDigest(vault, 97, a.approval), approvalDigest(vault, 97, b.approval));
    assert.equal(a.approval.maxUses, 1);
    assert.equal(a.approval.maxAmount, cfg.amount);
    assert.equal(a.approval.cap, cfg.amount);
    assert.equal(a.approval.expiry, BigInt(Date.parse("2026-12-06T19:00:00.000Z") / 1000));
  });

  it("the next hour is a new approval", () => {
    const a = approvalFor(cfg, new Date("2026-12-06T17:59:59.000Z"));
    const b = approvalFor(cfg, new Date("2026-12-06T18:00:00.000Z"));
    assert.notEqual(approvalDigest(vault, 97, a.approval), approvalDigest(vault, 97, b.approval));
    assert.equal(invoiceRefFor(new Date("2026-12-06T18:00:00.000Z")), "atlas-live-2026-12-06T18Z");
  });
});
