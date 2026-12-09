// SPDX-License-Identifier: Apache-2.0
// Hosted with Seal: the payment tool asks Seal before the vault, and submits nothing unless Seal allows it.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { parseUnits, type Address } from "viem";
import { approvalDigest, newApproval, signApproval, type SignedApproval } from "../../packages/paybound/src/index.js";
import { paymentTool, sealPaymentValues, type SealClientLike } from "../../packages/paybound/src/agent-tool.js";

const T = (n: string) => parseUnits(n, 18);

// A stand-in for @aqta/seal's SealClient: allows a payment whose values equal the approved ones, once.
function fakeSeal(mode: { down?: boolean } = {}) {
  const asked: Array<Record<string, string>> = [];
  let approved: Record<string, string> | null = null;
  let used = false;
  const client: SealClientLike = {
    async authorize({ args, approval }) {
      asked.push(args);
      if (mode.down) return { allowed: false, outcome: "UNAVAILABLE", code: "SEAL_UNREACHABLE", reason: "Seal could not be reached.", actionId: null, record: null };
      const ok = !!approval && !!approved && !used && JSON.stringify(args) === JSON.stringify(approved);
      if (ok) used = true;
      return { allowed: ok, outcome: ok ? "ALLOWED" : "BLOCKED", code: ok ? "ALLOWED" : "SEAL_REFUSED", reason: ok ? "Seal allowed this action." : "Blocked.", actionId: `act-${asked.length}`, record: { v: "action-1", outcome: ok ? "ALLOWED" : "BLOCKED" } };
    },
  };
  return { client, asked, approve: (values: Record<string, string>) => { approved = values; } };
}

describe("pay_invoice agent tool, hosted with Seal", async () => {
  const { viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [owner, approver, guardian, agent, supplier, attacker] = await viem.getWalletClients();
  const chainId = await publicClient.getChainId();
  let signed: SignedApproval;
  let token: Awaited<ReturnType<typeof viem.deployContract<"TestToken">>>;

  before(async () => {
    token = await viem.deployContract("TestToken");
    const vault = await viem.deployContract("SpendGuardVault", [owner.account.address, guardian.account.address, [approver.account.address], 1n, 0n]);
    await token.write.mint([vault.address, T("10000")]);
    await vault.write.setAgent([agent.account.address, true]);
    const now = Number((await publicClient.getBlock()).timestamp);
    const approval = newApproval({ agent: agent.account.address, token: token.address, recipient: supplier.account.address, amount: T("3400"), maxUses: 2, now });
    signed = { vault: vault.address, chainId, approval, signatures: [await signApproval(approver, vault.address, chainId, approval)], digest: approvalDigest(vault.address, chainId, approval) };
  });

  it("states the exact values Seal checks", () => {
    const v = sealPaymentValues({ chainId: 97, recipient: "0xc2177666CF501222986A3c447f03327F9D366cc6" as Address, amount: 3400n, token: "0x190d9e1a4d9193371aa7b884db61bd93e71ae146" as Address });
    assert.deepEqual(v, {
      payee: "0xc2177666cf501222986a3c447f03327f9d366cc6",
      payee_account: "eip155:97:0xc2177666cf501222986a3c447f03327f9d366cc6",
      amount_cents: "3400",
      currency: "erc20:eip155:97:0x190d9e1a4d9193371aa7b884db61bd93e71ae146",
    });
    assert.equal(sealPaymentValues({ chainId: 97, recipient: "0xc2177666CF501222986A3c447f03327F9D366cc6" as Address, amount: 1n, token: "0x0000000000000000000000000000000000000000" }).currency, "native:eip155:97");
  });

  it("a payment Seal refuses never reaches the vault, and the signed refusal comes back", async () => {
    const seal = fakeSeal();
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: seal.client, approvalFor: () => ({ grant: "approval" }) } });
    const before = await publicClient.getTransactionCount({ address: agent.account.address });
    const r = await tool.handle({ recipient: attacker.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /^Seal: SEAL_REFUSED/);
    assert.equal(r.seal?.outcome, "BLOCKED");
    assert.ok(r.seal?.record);
    assert.equal(await publicClient.getTransactionCount({ address: agent.account.address }), before, "no vault transaction");
  });

  it("when Seal is unreachable nothing is submitted", async () => {
    const seal = fakeSeal({ down: true });
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: seal.client } });
    const before = await publicClient.getTransactionCount({ address: agent.account.address });
    const r = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(r.status, "refused");
    assert.match(r.reason, /SEAL_UNREACHABLE/);
    assert.equal(await publicClient.getTransactionCount({ address: agent.account.address }), before);
  });

  it("the approved payment passes Seal and the vault, with both decisions in the result", async () => {
    const seal = fakeSeal();
    seal.approve(sealPaymentValues({ chainId, recipient: supplier.account.address, amount: T("3400"), token: token.address }));
    const tool = paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: seal.client, approvalFor: () => ({ grant: "approval" }) } });
    const paid = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(paid.status, "paid");
    assert.equal(paid.seal?.outcome, "ALLOWED");
    assert.equal(await token.read.balanceOf([supplier.account.address]), T("3400"));
    // Seal's approval was single use: the second attempt stops at Seal even though the vault approval has a use left.
    const again = await tool.handle({ recipient: supplier.account.address, amount: "3400" });
    assert.equal(again.status, "refused");
    assert.equal(await token.read.balanceOf([supplier.account.address]), T("3400"));
  });

  it("refuses to start with something that is not a Seal client", () => {
    assert.throws(() => paymentTool({ wallet: agent, client: publicClient, approvals: [signed], seal: { client: {} as SealClientLike } }), /SealClient/);
  });
});
