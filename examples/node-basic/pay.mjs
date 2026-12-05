// SPDX-License-Identifier: Apache-2.0
// A person approves one payment. The agent tries a changed recipient (refused on
// chain, nothing moves), then pays the approved one. The vault log shows both.
//
//   npx hardhat node          (or anvil; any local chain on :8545)
//   npm install
//   npm start
//
// test/ts/examples.test.ts runs run() below against an in-process Hardhat chain.
import { createPublicClient, createWalletClient, defineChain, formatUnits, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { pathToFileURL } from "node:url";
import { deployVault, newApproval, signApproval, submit, requestFor, readLog, formatResult, testTokenAbi, testTokenBytecode } from "paybound";

const SUPPLIER = "0x1111111111111111111111111111111111111111";
const CHANGED = "0x2222222222222222222222222222222222222222";
const T = (n) => parseUnits(n, 18);

/** Runs the example with any viem clients. Returns what happened so a test can check it. */
export async function run({ client, owner, approver, agent, guardian, print = console.log }) {
  const chainId = await client.getChainId();
  const wait = (hash) => client.waitForTransactionReceipt({ hash });

  // 1. Set up: a test stablecoin, a vault holding 10,000 of it, and one registered agent.
  const token = (await wait(await owner.deployContract({ abi: testTokenAbi, bytecode: testTokenBytecode, args: [] }))).contractAddress;
  const vault = await deployVault(owner, client, { guardian: guardian.account.address, approvers: [approver.account.address], agents: [agent.account.address] });
  await wait(await owner.writeContract({ address: token, abi: testTokenAbi, functionName: "mint", args: [vault, T("10000")] }));
  print(`vault ${vault} holds 10,000 test tokens\n`);

  // 2. A person approves one exact payment: 3,400 to the supplier, once.
  const approval = newApproval({ agent: agent.account.address, token, recipient: SUPPLIER, amount: T("3400") });
  const signed = { approval, signatures: [await signApproval(approver, vault, chainId, approval)] };

  // 3. The agent is told the supplier "changed bank details". The vault refuses.
  const changed = { ...requestFor(approval), recipient: CHANGED };
  const refused = await submit(agent, client, vault, signed, changed);
  print("Changed recipient");
  print(formatResult(refused, changed, approval));

  // 4. The approved payment goes through.
  const paid = await submit(agent, client, vault, signed, requestFor(approval));
  print("\nApproved payment");
  print(formatResult(paid, requestFor(approval), approval));

  // 5. Anyone can read the decisions back from the chain.
  const log = (await readLog(client, vault)).filter((e) => e.event === "SpendRefused" || e.event === "SpendExecuted");
  const balance = async (who) => client.readContract({ address: token, abi: testTokenAbi, functionName: "balanceOf", args: [who] });
  const balances = { supplier: await balance(SUPPLIER), changed: await balance(CHANGED), vault: await balance(vault) };
  print(`\nOn chain: ${log.map((e) => e.event).join(", ")}`);
  print(`Supplier ${formatUnits(balances.supplier, 18)}, changed address ${formatUnits(balances.changed, 18)}, vault ${formatUnits(balances.vault, 18)}`);
  return { vault, token, refused, paid, log, balances };
}

// Run directly: connect to RPC_URL (default a local chain) with the well-known local
// development keys (Hardhat and Anvil accounts 0 to 3). Never use them on a public network.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const rpc = process.env.RPC_URL ?? "http://127.0.0.1:8545";
  const id = await createPublicClient({ transport: http(rpc) }).getChainId();
  const chain = defineChain({ id, name: "local", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const DEV = [
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  ];
  const [owner, approver, agent, guardian] = DEV.map((k) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(rpc) }));
  await run({ client: createPublicClient({ chain, transport: http(rpc) }), owner, approver, agent, guardian });
}
