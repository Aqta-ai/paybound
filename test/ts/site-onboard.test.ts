// SPDX-License-Identifier: Apache-2.0
// The browser pages' logic (site/onboard/lib.js), run against a local chain through an injected-style
// EIP-1193 provider, the same way MetaMask or Rabby would be used in the browser.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { getAddress, parseEther } from "viem";
import * as L from "../../site/onboard/lib.js";
import { fromJson, checkRequest, submit, requestFor } from "../../sdk/index.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

describe("site onboarding: pure logic", () => {
  it("talks to BNB testnet unless a local node is asked for on localhost", () => {
    assert.equal(L.pickChain({ href: "https://paybound.aqta.ai/start.html" }).id, 97);
    assert.equal(L.pickChain({ href: "https://paybound.aqta.ai/start.html?chain=31337" }).id, 97);
    assert.equal(L.pickChain({ href: "http://localhost:4173/start.html?chain=31337" }).id, 31337);
    assert.equal(L.pickChain({ href: "http://127.0.0.1:4173/start.html?chain=56" }).id, 97);
  });

  it("refuses mainnet with a clear message", () => {
    assert.equal(L.chainProblem(97, L.TESTNET), null);
    assert.match(L.chainProblem(56, L.TESTNET)!, /mainnet \(chain 56\).*testnet only and not audited/);
    assert.match(L.chainProblem(1, L.TESTNET)!, /chain 1\. Switch it to BNB Smart Chain testnet \(chain 97\)/);
  });

  it("validates addresses, amounts, uses and expiry", () => {
    assert.equal(L.parseAddress(` ${A.toLowerCase()} `, "agent address"), getAddress(A));
    assert.throws(() => L.parseAddress("0x123", "agent address"), /not a valid address/);
    assert.throws(() => L.parseAddress("0x" + "0".repeat(40), "recipient address"), /zero address/);
    assert.equal(L.parseAddress("0x" + "0".repeat(40), "token address", { allowZero: true }), "0x" + "0".repeat(40));
    assert.equal(L.parseAmount("1,000.5", 18), parseEther("1000.5"));
    assert.throws(() => L.parseAmount("0", 18), /more than zero/);
    assert.throws(() => L.parseAmount("1.234", 2), /2 decimal places/);
    assert.throws(() => L.parseAmount("1e3", 18), /as a number/);
    assert.equal(L.parseUses("3"), 3);
    assert.throws(() => L.parseUses("0"), /between 1 and 1,000/);
    assert.throws(() => L.parseUses("1.5"), /whole number/);
    const now = Math.floor(Date.now() / 1000);
    const in2h = L.localDateTimeValue(new Date((now + 7200) * 1000));
    assert.ok(Math.abs(L.parseExpiry(in2h, now) - (now + 7200)) < 60);
    assert.throws(() => L.parseExpiry(L.localDateTimeValue(new Date((now - 60) * 1000)), now), /at least a minute/);
  });

  it("builds an approval with the package's defaults", () => {
    const now = 1_800_000_000;
    const a = L.buildApproval({ agent: A, recipient: B, amount: "0.25", uses: "2", expiry: L.localDateTimeValue(new Date((now + 86400) * 1000)) }, now);
    assert.equal(a.maxAmount, parseEther("0.25"));
    assert.equal(a.cap, parseEther("0.5"));
    assert.equal(a.maxUses, 2);
    assert.equal(a.token, "0x0000000000000000000000000000000000000000");
    assert.ok(Math.abs(Number(a.expiry) - (now + 86400)) < 60);
    assert.match(a.salt, /^0x[0-9a-f]{64}$/);
    assert.throws(() => L.buildApproval({ agent: A, recipient: A, amount: "1", uses: "1", expiry: L.localDateTimeValue(new Date((now + 86400) * 1000)) }, now), /recipient is the agent/);
  });

  it("plans 5,000-block chunks and bounds the range", () => {
    assert.deepEqual(L.planChunks(0n, 12_000n), [[0n, 4_999n], [5_000n, 9_999n], [10_000n, 12_000n]]);
    assert.deepEqual(L.planChunks(10n, 9n), []);
    assert.equal(L.rangeProblem(0n, 599_999n), null);
    assert.match(L.rangeProblem(0n, 600_000n)!, /600,001 blocks.*at most 600,000.*Enter a later start block/);
    assert.match(L.rangeProblem(10n, 5n)!, /after the latest block/);
  });

  it("splits a chunk the endpoint refuses as too large, and retries other errors", async () => {
    const calls: [bigint, bigint][] = [];
    let flaky = 1;
    const client = {
      async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
        calls.push([fromBlock, toBlock]);
        if (toBlock - fromBlock + 1n > 1000n) throw Object.assign(new Error("exceed maximum block range 1000"), { code: -32602 });
        if (flaky-- > 0) throw new Error("fetch failed");
        return [{ blockNumber: toBlock, logIndex: 0 }];
      },
    };
    const logs = await L.fetchLogsChunked(client, A, 0n, 3_999n, { chunk: 4_000n, concurrency: 1, sleep: async () => {} });
    const covered = logs.map((l) => l.blockNumber);
    assert.deepEqual(covered, [...covered].sort((x, y) => (x < y ? -1 : 1)));
    assert.equal(logs.length, 4); // 4,000 blocks split to four 1,000-block reads
    assert.ok(calls.length >= 8);
    const stuck = { async getLogs() { throw Object.assign(new Error("exceed maximum block range 10"), { code: -32602 }); } };
    await assert.rejects(L.fetchLogsChunked(stuck, A, 0n, 200n, { minChunk: 50n, sleep: async () => {} }), /Could not read blocks/);
  });

  it("says plainly when a wallet request is declined", () => {
    assert.match(L.friendlyError({ code: 4001, message: "User rejected the request." }), /declined.*Nothing was sent/);
    assert.match(L.friendlyError(new Error("insufficient funds for gas * price + value")), /faucet/);
  });
});

describe("site onboarding: deploy, approve and read against a local chain", async () => {
  const { viem, provider } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [owner, agent, supplier, stranger] = await viem.getWalletClients();
  const ownerAddr = getAddress(owner.account.address);
  const agentAddr = getAddress(agent.account.address);

  // An injected-wallet stand-in: the node's unlocked account behind the browser wallet's methods.
  const calls: string[] = [];
  const injected = {
    async request(args: { method: string; params?: unknown[] }) {
      calls.push(args.method);
      if (args.method === "eth_requestAccounts") return [ownerAddr];
      if (args.method === "eth_accounts") return [ownerAddr];
      if (args.method === "wallet_switchEthereumChain") {
        const want = (args.params?.[0] as { chainId: string }).chainId;
        if (want !== "0x7a69") throw Object.assign(new Error("Unrecognised chain"), { code: 4902 });
        return null;
      }
      if (args.method === "wallet_addEthereumChain") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return provider.request(args as never);
    },
  };

  it("connects and stays on the local chain", async () => {
    assert.equal(await L.connect(injected), ownerAddr);
    assert.equal(await L.ensureChain(injected, L.LOCAL), 31337);
    await assert.rejects(L.ensureChain(injected, L.TESTNET), /on chain 31337\. Switch it to BNB Smart Chain testnet \(chain 97\)/);
  });

  it("refuses a wallet on mainnet before asking it to sign", async () => {
    const onMainnet = { async request({ method }: { method: string }) { if (method === "eth_chainId") return "0x38"; throw Object.assign(new Error("User rejected"), { code: 4001 }); } };
    await assert.rejects(L.ensureChain(onMainnet, L.TESTNET), /mainnet \(chain 56\)/);
  });

  let vault: `0x${string}`;
  let fromBlock: bigint;
  let json: string;

  it("deploys a vault with the bundled bytecode: wallet is owner, guardian and approver", async () => {
    const { wallet, client } = L.clientsFor(injected, ownerAddr, L.LOCAL);
    await assert.rejects(L.deployTestVault({ wallet, client, owner: ownerAddr, agent: ownerAddr }), /separate address/);
    ({ vault, fromBlock } = await L.deployTestVault({ wallet, client, owner: ownerAddr, agent: agentAddr }));
    const st = await L.vaultStatus(client, vault, ownerAddr);
    assert.deepEqual(st, { exists: true, isVault: true, isApprover: true });
    assert.equal((await L.vaultStatus(client, vault, getAddress(stranger.account.address))).isApprover, false);
    await owner.sendTransaction({ to: vault, value: parseEther("1") });
  });

  it("signs an approval through the wallet and the agent's request clears it", async () => {
    const { wallet } = L.clientsFor(injected, ownerAddr, L.LOCAL);
    const now = Number((await publicClient.getBlock()).timestamp);
    const approval = L.buildApproval({ agent: agentAddr, recipient: supplier.account.address, amount: "0.1", uses: "1", expiry: L.localDateTimeValue(new Date((now + 86400) * 1000)) }, now);
    ({ json } = await L.signApprovalJson({ wallet, vault, chainId: 31337, approval, signer: ownerAddr }));
    assert.ok(calls.includes("eth_signTypedData_v4"));
    const signed = fromJson(json);
    assert.equal(signed.signatures[0].signer, ownerAddr);
    assert.equal(await checkRequest(publicClient, vault, agentAddr, signed, requestFor(signed.approval)), "Ok");
    assert.equal(await checkRequest(publicClient, vault, agentAddr, signed, { ...requestFor(signed.approval), recipient: stranger.account.address }), "RecipientMismatch");
    assert.equal((await submit(agent, publicClient, vault, signed, requestFor(signed.approval))).outcome, "Executed");
    assert.equal((await submit(agent, publicClient, vault, signed, requestFor(signed.approval))).reason, "UsesExhausted");
  });

  it("reads the vault log in small chunks and decodes payments, refusals and settings", async () => {
    const client = L.readClient(L.LOCAL, injected);
    const res = await L.readVaultLog(client, vault, { from: fromBlock, chunk: 2n });
    const names = res.entries.map((e) => e.event);
    assert.ok(names.includes("SpendExecuted"));
    assert.ok(names.includes("SpendRefused"));
    assert.ok(names.includes("AgentSet"));
    assert.equal(res.summary.payments, 1);
    assert.equal(res.summary.refusals, 1);
    assert.equal(res.summary.approvals, 1);
    assert.ok(res.summary.setup >= 3);
    const refusal = res.entries.find((e) => e.event === "SpendRefused")!;
    assert.equal(refusal.args.reason, "UsesExhausted");
    assert.equal(L.titleOf(refusal), "Refused: UsesExhausted");
    assert.equal(L.kindOf(refusal), "refusal");
    await assert.rejects(L.readVaultLog(client, vault, { from: 0n, maxRange: 1n }), RangeError);
  });
});
