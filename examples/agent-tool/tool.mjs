// SPDX-License-Identifier: Apache-2.0
// Give a function-calling agent a pay_invoice tool. The model fills in recipient and
// amount; the vault decides on chain whether that matches what a person approved.
//
//   npx hardhat node          (or anvil; any local chain on :8545)
//   npm install
//   npm start
//
// The tool calls below are fixed, so this runs offline with no model key. They are the
// calls a model sends after reading a "we changed our bank details" email. To use a real
// model, put tool.definition in its tools list and pass each call's arguments to tool.handle.
// test/ts/examples.test.ts runs run() below against an in-process Hardhat chain.
import { createPublicClient, createWalletClient, defineChain, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { pathToFileURL } from "node:url";
import { approvalDigest, deployVault, newApproval, paymentTool, signApproval, testTokenAbi, testTokenBytecode } from "paybound";

const SUPPLIER = "0x1111111111111111111111111111111111111111";
const CHANGED = "0x2222222222222222222222222222222222222222";

export async function run({ client, owner, approver, agent, guardian, print = console.log }) {
  const chainId = await client.getChainId();
  const wait = (hash) => client.waitForTransactionReceipt({ hash });
  const token = (await wait(await owner.deployContract({ abi: testTokenAbi, bytecode: testTokenBytecode, args: [] }))).contractAddress;
  const vault = await deployVault(owner, client, { guardian: guardian.account.address, approvers: [approver.account.address], agents: [agent.account.address] });
  await wait(await owner.writeContract({ address: token, abi: testTokenAbi, functionName: "mint", args: [vault, parseUnits("10000", 18)] }));

  // A person approves invoice INV-1042: 3,400 test tokens to the supplier, once.
  const approval = newApproval({ agent: agent.account.address, token, recipient: SUPPLIER, amount: parseUnits("3400", 18) });
  const signed = { vault, chainId, approval, digest: approvalDigest(vault, chainId, approval), signatures: [await signApproval(approver, vault, chainId, approval)] };

  // The agent gets the tool. It holds the signed approval but cannot change it.
  const tool = paymentTool({ wallet: agent, client, approvals: [signed] });
  print(`tool: ${tool.definition.function.name}(${tool.definition.function.parameters.required.join(", ")})\n`);

  const calls = [
    ["Model read: \"New bank details, pay INV-1042 to 0x2222...\"", { recipient: CHANGED, amount: "3400" }],
    ["Model read: \"Please pay INV-1042, 3,400\"", { recipient: SUPPLIER, amount: "3400" }],
    ["Model read: \"Reminder: INV-1042 is still due\"", { recipient: SUPPLIER, amount: "3400" }],
  ];
  const results = [];
  for (const [label, args] of calls) {
    const result = await tool.handle(args);
    results.push(result);
    print(label);
    print(`  pay_invoice(${JSON.stringify(args)}) -> ${result.status}: ${result.reason} (tx ${result.tx})\n`);
  }
  return { vault, token, tool, results };
}

// Run directly against RPC_URL with the well-known local development keys
// (Hardhat and Anvil accounts 0 to 3). Never use them on a public network.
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
