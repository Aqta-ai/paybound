// SPDX-License-Identifier: Apache-2.0
// live/chain.ts against a local in-process chain (no network): the vault transaction is signed
// locally, its hash is known before the broadcast, and the vault's own event decides the outcome.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { network } from "hardhat";
import { custom, defineChain, parseEther, parseUnits, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { approvalDigest, type SignedApproval } from "../../sdk/index.js";
import { connectPayment } from "../../live/chain.js";
import { approvalFor, type PaymentChain } from "../../live/run.js";

describe("connectPayment on a local chain", async () => {
  const conn = await network.create();
  const { viem } = conn;
  const publicClient = await viem.getPublicClient();
  const [owner, guardian, supplier] = await viem.getWalletClients();
  const chainId = await publicClient.getChainId();
  const chain = defineChain({ id: chainId, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [] } } });
  // Fresh keys made for this test run; they exist nowhere else.
  const approverKey = generatePrivateKey();
  const agentKey = generatePrivateKey();
  const approver = privateKeyToAccount(approverKey).address;
  const agent = privateKeyToAccount(agentKey).address;
  const amount = parseUnits("100", 18);
  let pay: PaymentChain;
  let vault: Hex;
  let token: Awaited<ReturnType<typeof viem.deployContract<"TestToken">>>;
  let signed: SignedApproval;

  before(async () => {
    token = await viem.deployContract("TestToken");
    const v = await viem.deployContract("SpendGuardVault", [owner.account.address, guardian.account.address, [approver], 1n, 0n]);
    vault = v.address;
    await token.write.mint([vault, parseUnits("1000", 18)]);
    await v.write.setAgent([agent, true]);
    await owner.sendTransaction({ to: agent, value: parseEther("1") });
    pay = connectPayment({ rpcUrl: "http://unused.invalid", vault, approverKey, agentKey }, { chain, transport: custom(conn.provider) });
    const now = new Date(Number((await publicClient.getBlock()).timestamp) * 1000);
    const { approval } = approvalFor({ agent, token: token.address, supplier: supplier.account.address, amount }, now);
    signed = { vault, chainId, approval, signatures: [await pay.signApproval(approval)], digest: approvalDigest(vault, chainId, approval) };
  });

  it("reads the chain id and the agent's gas balance", async () => {
    assert.equal(await pay.chainId(), chainId);
    assert.equal(await pay.gasBalance(agent), parseEther("1"));
  });

  it("knows the hash before the broadcast, then the vault pays", async () => {
    const prepared = await pay.prepare(signed);
    assert.match(prepared.hash, /^0x[0-9a-f]{64}$/);
    assert.equal(await publicClient.getTransaction({ hash: prepared.hash }).catch(() => null), null, "nothing is broadcast by prepare");
    assert.equal(await token.read.balanceOf([supplier.account.address]), 0n);
    await prepared.send();
    const outcome = await pay.waitOutcome(prepared.hash, 10_000);
    assert.equal(outcome?.status, "success");
    assert.deepEqual(outcome?.event, { name: "SpendExecuted" });
    assert.match(outcome!.block, /^\d+$/);
    assert.equal((await publicClient.getTransaction({ hash: prepared.hash })).from.toLowerCase(), agent.toLowerCase());
    assert.equal(await token.read.balanceOf([supplier.account.address]), amount);
  });

  it("a second execution in the same hour is refused by the vault's one-use rule", async () => {
    const prepared = await pay.prepare(signed);
    await prepared.send();
    const outcome = await pay.waitOutcome(prepared.hash, 10_000);
    assert.deepEqual(outcome?.event, { name: "SpendRefused", reason: "UsesExhausted" });
    assert.equal(await token.read.balanceOf([supplier.account.address]), amount, "the supplier was paid once");
  });

  it("refuses to sign for another chain or another vault", async () => {
    await assert.rejects(pay.prepare({ ...signed, chainId: 56 }), /approval is for chain 56/);
    await assert.rejects(pay.prepare({ ...signed, vault: token.address }), /different vault/);
  });

  it("returns null when no receipt arrives in time", async () => {
    assert.equal(await pay.waitOutcome(`0x${"9".repeat(64)}`, 300), null);
  });
});
