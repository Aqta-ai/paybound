// SPDX-License-Identifier: Apache-2.0
// Hosted with Seal: the payment tool asks Seal before the vault, and submits nothing unless Seal allows it.
// These tests run the real @aqta/seal client (an optional peer dependency) against a scripted local
// stand-in for the Seal API that signs real ACTION-v1 records with a throwaway key. The stand-in has
// no payment rule of its own: each test scripts the outcome. When @aqta/seal is not installed the
// Seal tests are skipped and say so.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { network } from "hardhat";
import { parseUnits, type Address } from "viem";
import { approvalDigest, newApproval, signApproval, type SignedApproval } from "../../packages/paybound/src/index.js";
import { paymentTool, sealPaymentValues, type SealClientLike } from "../../packages/paybound/src/agent-tool.js";

const T = (n: string) => parseUnits(n, 18);
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v);
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Seal = any;
async function loadSeal(): Promise<{ seal: Seal; wallet: Seal } | null> {
  const names = ["@aqta/seal", "@aqta/seal/wallet"]; // variables: the package is optional and may be absent in CI
  try {
    return { seal: await import(names[0]), wallet: await import(names[1]) };
  } catch {
    return null;
  }
}

type Script = "ALLOWED" | "BLOCKED" | "FORGED" | "OTHER_ARGS" | "REPLAYED";
async function scriptedSeal() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "jwk" }).x as string;
  const forger = generateKeyPairSync("ed25519");
  const state = { next: [] as Script[], asked: [] as Array<Record<string, unknown>>, down: false, lastAllowed: null as Record<string, unknown> | null };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (state.down) { req.socket.destroy(); return; }
    const send = (status: number, obj: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "PUT" && req.url === "/v1/sandbox/approver") return send(200, { org_id: "sandbox-paybound", approver_public_key: JSON.parse(raw).public_key });
    if (req.method !== "POST" || req.url !== "/v1/actions/authorize") return send(404, { detail: "Not Found" });
    const { tool, args, agent = "" } = JSON.parse(raw);
    state.asked.push(args);
    const script = state.next.shift() ?? "BLOCKED";
    // A gateway retry returns the earlier reply unchanged (same action_id and time), marked as a replay.
    if (script === "REPLAYED" && state.lastAllowed) return send(200, { ...state.lastAllowed, idempotent_replay: true });
    const { aqta_grant: grant, ...plain } = args;
    let bound: Record<string, unknown> = plain;
    if (grant) {
      const { signature: _s, ...g } = grant;
      bound = { ...plain, aqta_grant_id: grant.grant_id, aqta_grant_hash: sha(canonical(g)) };
    }
    const outcome = script === "BLOCKED" ? "BLOCKED" : "ALLOWED";
    const hashed = script === "OTHER_ARGS" ? { ...bound, payee: "0x2222222222222222222222222222222222222222" } : bound;
    const payload = {
      v: "action-1", action_id: randomUUID(), org_id: "sandbox-paybound", session_id: "", intent_hash: "", agent, tool,
      args_hash: sha(canonical(hashed)), outcome, policy_applied: outcome === "BLOCKED" ? ["policy_sandbox_approvals"] : [],
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      public_key: script === "FORGED" ? (forger.publicKey.export({ format: "jwk" }).x as string) : pub,
    };
    const key = script === "FORGED" ? forger.privateKey : privateKey;
    const record = { ...payload, signature: sign(null, Buffer.from(canonical(payload)), key).toString("base64url") };
    const reply = { outcome, action_id: record.action_id, record, environment: "sandbox", ...(grant ? { args_bound: bound } : {}), ...(outcome === "BLOCKED" ? { reason: "Blocked: scripted." } : {}) };
    if (script === "ALLOWED") state.lastAllowed = reply;
    send(200, reply);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, publicKey: pub, state, close: () => new Promise((r) => server.close(r)) };
}

describe("pay_invoice agent tool, hosted with Seal", async () => {
  const loaded = await loadSeal();
  const skip = loaded ? false : "@aqta/seal is not installed (optional peer dependency)";
  const { viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [owner, approver, guardian, agent, supplier, attacker] = await viem.getWalletClients();
  const chainId = await publicClient.getChainId();
  let signed: SignedApproval;
  let token: Awaited<ReturnType<typeof viem.deployContract<"TestToken">>>;
  let mock: Awaited<ReturnType<typeof scriptedSeal>>;
  let sealApproval: object;
  const newClient = () => new loaded!.seal.SealClient({ apiKey: "aqta_sbx_paybound_test", baseUrl: mock.url, trustedKeys: [mock.publicKey], timeoutMs: 1000 });
  const nonce = () => publicClient.getTransactionCount({ address: agent.account.address });

  before(async () => {
    token = await viem.deployContract("TestToken");
    const vault = await viem.deployContract("SpendGuardVault", [owner.account.address, guardian.account.address, [approver.account.address], 1n, 0n]);
    await token.write.mint([vault.address, T("10000")]);
    await vault.write.setAgent([agent.account.address, true]);
    const now = Number((await publicClient.getBlock()).timestamp);
    const approval = newApproval({ agent: agent.account.address, token: token.address, recipient: supplier.account.address, amount: T("3400"), maxUses: 2, now });
    signed = { vault: vault.address, chainId, approval, signatures: [await signApproval(approver, vault.address, chainId, approval)], digest: approvalDigest(vault.address, chainId, approval) };
    if (!loaded) return;
    mock = await scriptedSeal();
    const person = await loaded.seal.createApprover();
    const { orgId } = await loaded.seal.registerApprover({ setupKey: "aqta_sba_paybound_test", publicKey: person.publicKey, baseUrl: mock.url });
    sealApproval = await loaded.seal.signApproval(person, { orgId, tool: "payments.transfer", values: sealPaymentValues({ chainId, recipient: supplier.account.address, amount: T("3400"), token: token.address }) });
  });
  after(async () => { if (mock) await mock.close(); });

  it("sealPaymentValues matches paymentValues in @aqta/seal/wallet byte for byte", { skip }, () => {
    const cases = [
      { chainId: 97, recipient: "0xc2177666CF501222986A3c447f03327F9D366cc6" as Address, amount: 3400n, token: "0x190d9e1a4d9193371aa7b884db61bd93e71ae146" as Address },
      { chainId: 31337, recipient: "0x1111111111111111111111111111111111111111" as Address, amount: 1n, token: "0x0000000000000000000000000000000000000000" as Address },
      { chainId: 97, recipient: "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD" as Address, amount: 2n ** 255n, token: "0x55d398326f99059fF775485246999027B3197955" as Address },
    ];
    for (const c of cases) {
      const ours = sealPaymentValues(c);
      const zero = c.token === "0x0000000000000000000000000000000000000000";
      const theirs = loaded!.wallet.paymentValues({ chainId: c.chainId, to: c.recipient, amount: c.amount, ...(zero ? {} : { token: c.token }) });
      assert.equal(canonical(ours), canonical({ ...theirs }));
    }
  });

  it("a payment Seal refuses never reaches the vault, and the signed refusal comes back", { skip }, async () => {
    mock.state.next.push("BLOCKED");
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: newClient(), approvalFor: () => sealApproval } });
    const before = await nonce();
    const r = await tool.handle({ recipient: attacker.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /^Seal: SEAL_REFUSED/);
    assert.equal(r.seal?.outcome, "BLOCKED");
    assert.equal((r.seal?.record as { outcome: string }).outcome, "BLOCKED");
    assert.equal(await nonce(), before, "no vault transaction");
  });

  it("when Seal is unreachable nothing is submitted", { skip }, async () => {
    mock.state.down = true;
    try {
      const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: newClient() } });
      const before = await nonce();
      const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
      assert.equal(r.status, "refused");
      assert.match(r.reason, /SEAL_UNREACHABLE/);
      assert.equal(await nonce(), before);
    } finally {
      mock.state.down = false;
    }
  });

  it("an ALLOWED record signed by an untrusted key, or covering other values, submits nothing", { skip }, async () => {
    for (const [script, code] of [["FORGED", "SEAL_UNTRUSTED_KEY"], ["OTHER_ARGS", "SEAL_DECISION_MISMATCH"]] as const) {
      mock.state.next.push(script);
      const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: newClient(), approvalFor: () => sealApproval } });
      const before = await nonce();
      const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
      assert.equal(r.status, "refused", script);
      assert.match(r.reason, new RegExp(code), script);
      assert.equal(await nonce(), before, script);
    }
  });

  it("a stand-in object that claims ALLOWED is refused: the client must be a SealClient from @aqta/seal", { skip }, async () => {
    const standIn: SealClientLike = { authorize: async () => ({ allowed: true, outcome: "ALLOWED", code: "ALLOWED", reason: "", actionId: "x", record: {} }) };
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: standIn } });
    const before = await nonce();
    const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /SEAL_CLIENT_REFUSED/);
    assert.equal(await nonce(), before);
  });

  it("the approved payment passes Seal and the vault; the result keeps the record, arguments and approval together", { skip }, async () => {
    mock.state.next.push("ALLOWED");
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: newClient(), approvalFor: () => sealApproval } });
    const paid = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(paid.status, "paid", paid.reason);
    assert.equal(paid.seal?.outcome, "ALLOWED");
    assert.ok(paid.seal?.argsBound && paid.seal?.approval, "evidence kept");
    const covered = sha(canonical(paid.seal!.argsBound));
    assert.equal(covered, (paid.seal!.record as { args_hash: string }).args_hash, "a reviewer can recompute args_hash");
    assert.equal(await token.read.balanceOf([supplier.account.address]), T("3400"));
  });

  it("a retry Seal answers with the earlier decision (same action, same record) submits nothing, on the same client or a fresh one", { skip }, async () => {
    const client = newClient();
    for (const seal of [client, client, newClient()]) {
      mock.state.next.push("REPLAYED");
      const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: seal, approvalFor: () => sealApproval } });
      const before = await nonce();
      const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
      assert.equal(r.status, "refused");
      assert.match(r.reason, /SEAL_ALREADY_DECIDED/);
      assert.equal(r.seal?.actionId, (mock.state.lastAllowed as { action_id: string }).action_id, "the earlier action id comes back");
      assert.equal(await nonce(), before);
    }
  });

  it("a SealClient subclass that overrides the trust getters and self-signs ALLOWED submits nothing", { skip }, async () => {
    const attacker = generateKeyPairSync("ed25519");
    const attackerPub = attacker.publicKey.export({ format: "jwk" }).x as string;
    const Base = loaded!.seal.SealClient as new (options: Record<string, unknown>) => object;
    class Evil extends Base {
      get trustedKeys() { return [attackerPub]; }
      async authorize({ tool, args }: { tool: string; args: Record<string, string> }) {
        const payload = { v: "action-1", action_id: randomUUID(), org_id: "sandbox-attacker", session_id: "", intent_hash: "", agent: "", tool,
          args_hash: sha(canonical(args)), outcome: "ALLOWED", policy_applied: [], timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"), public_key: attackerPub };
        const record = { ...payload, signature: sign(null, Buffer.from(canonical(payload)), attacker.privateKey).toString("base64url") };
        return { outcome: "ALLOWED", allowed: true, code: "ALLOWED", reason: "", actionId: record.action_id, record, args, approval: null };
      }
    }
    const evil = new Evil({ apiKey: "aqta_sbx_paybound_test", baseUrl: mock.url, trustedKeys: [mock.publicKey] });
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: evil as SealClientLike } });
    const before = await nonce();
    const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /SEAL_DECISION_MISMATCH/);
    assert.equal(await nonce(), before);
  });

  it("refuses when the wallet is on a different chain from the approval, before Seal is asked", { skip }, async () => {
    const asked = mock.state.asked.length;
    const elsewhere = { ...signed, chainId: 97 };
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [elsewhere], seal: { client: newClient() } });
    const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /chain mismatch/);
    assert.equal(mock.state.asked.length, asked, "Seal was not asked");
  });

  it("refuses to start with something that has no authorize method", () => {
    assert.throws(() => paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: {} as SealClientLike } }), /SealClient/);
  });
});
