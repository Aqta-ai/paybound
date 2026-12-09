<p align="center">
  <img src="https://paybound.aqta.ai/media/icon-512.png" alt="Paybound" width="72" height="72" />
</p>

# paybound

[![npm](https://img.shields.io/npm/v/paybound)](https://www.npmjs.com/package/paybound) [![CI](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml/badge.svg)](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml) [![Licence Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue.svg)](./LICENSE)

**An AI agent with a wallet pays only what a person approved.** The vault contract checks every payment against a signed approval (recipient, amount, uses, expiry). A changed address, a lookalike address, a raised amount or a replay is refused on chain with the reason, and no money moves.

```sh
npm install paybound viem
```

## Run it in ten lines

Start a local chain first (`npx hardhat node` or `anvil`), then save this as `pay.mjs` and run `node pay.mjs`:

```js
import { createPublicClient, createWalletClient, http, parseEther } from "viem";
import { hardhat as chain } from "viem/chains";
import { mnemonicToAccount } from "viem/accounts";
import { deployVault, newApproval, signApproval, submit, requestFor } from "paybound";

const client = createPublicClient({ chain, transport: http() });
const [owner, approver, agent, guardian] = [0, 1, 2, 3].map((i) => createWalletClient({ chain, transport: http(), account: mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }) }));
const vault = await deployVault(owner, client, { guardian: guardian.account.address, approvers: [approver.account.address], agents: [agent.account.address] });
await client.waitForTransactionReceipt({ hash: await owner.sendTransaction({ to: vault, value: parseEther("10") }) });
const approval = newApproval({ agent: agent.account.address, recipient: "0x1111111111111111111111111111111111111111", amount: parseEther("1") });
const signed = { approval, signatures: [await signApproval(approver, vault, chain.id, approval)] };
console.log(await submit(agent, client, vault, signed, { ...requestFor(approval), recipient: "0x2222222222222222222222222222222222222222" }));
console.log(await submit(agent, client, vault, signed, requestFor(approval)));
```

```text
{ outcome: 'Refused', reason: 'RecipientMismatch', pendingId: 0n, txHash: '0x…' }
{ outcome: 'Executed', reason: 'Ok', pendingId: 0n, txHash: '0x…' }
```

The mnemonic is the public Hardhat and Anvil development wallet. Never use it on a public network.

More, each one run in CI against a local chain:

- [`examples/node-basic`](https://github.com/Aqta-ai/paybound/tree/main/examples/node-basic): approve, refuse a changed recipient, pay, read the decisions back from the chain.
- [`examples/agent-tool`](https://github.com/Aqta-ai/paybound/tree/main/examples/agent-tool): a `pay_invoice` tool for any function-calling model.
- `node node_modules/paybound/examples/quickstart.mjs`: four attempts against one approval, shipped inside the package.

## Next step: hosted with Seal

The vault refuses on chain. Hosted with Seal adds a check before the vault is asked, and a signed record of every decision, refusals included, that anyone can verify offline with `npx aqta-verify-receipt`. Start with a free sandbox key; plans cover production, and teams moving real money can [start a pilot](https://aqta.ai/pilots).

```sh
npm install @aqta/seal
export SEAL_API_KEY=aqta_sbx_...   # free sandbox key: https://app.aqta.ai/try
```

```js
import { SealClient } from "@aqta/seal";
import { paymentTool } from "paybound";

// sealApproval: the person's Seal approval for this payment, signed with signApproval from @aqta/seal
// over sealPaymentValues({ chainId, recipient, amount, token }).
const tool = paymentTool({ wallet: agent, client, approvals: [signed], seal: { client: new SealClient(), approvalFor: () => sealApproval } });

await tool.handle({ recipient: scammer, amount: "3400" });
// { status: "refused", reason: "Seal: SEAL_REFUSED. ...", seal: { outcome: "BLOCKED", record: {...} } }  (the vault is never asked)
await tool.handle({ recipient: supplier, amount: "3400" });
// { status: "paid", reason: "Ok", tx: "0x...", seal: { outcome: "ALLOWED", record: {...} } }
```

If Seal refuses, cannot be reached or answers with anything but a verified allow, nothing is submitted to the vault. Save `result.seal.record` and check it with `npx aqta-verify-receipt record.json --profile action-1 --key <key>`; the [`@aqta/seal` README](https://www.npmjs.com/package/@aqta/seal) has the five-minute walkthrough and the approval steps.

## What the vault refuses

| Attempt | Reason |
|---|---|
| Different recipient | `RecipientMismatch` |
| Higher amount | `AmountAboveApproval` |
| Different token | `TokenMismatch` |
| Same approval again | `UsesExhausted` |
| Edited or forged approval | `BadSignature` |
| Large payment with one signer | `NotEnoughApprovers` |
| Another agent's approval | `NotAgent` |
| Expired or revoked approval | `Expired`, `Revoked` |
| Vault frozen by the guardian | `Paused` |

A refusal is a successful transaction that writes a `SpendRefused` event naming the approval, the agent, the attempted recipient, the amount and the reason. Callers that are not registered agents revert outright.

## API

Everything below is exported from `paybound`.

**Approve and pay**

| Export | What it does |
|---|---|
| `deployVault(wallet, client, setup)` | Deploys a vault, sets an optional token policy, registers agents. Returns the address. |
| `newApproval({ agent, recipient, amount, token?, maxUses?, cap?, validForSeconds? })` | Builds an approval. No `token` means the native coin. Defaults: one use, 24 hours. |
| `signApproval(wallet, vault, chainId, approval)` | An approver signs it (EIP-712). Works with any viem wallet: local key, injected or hardware. |
| `requestFor(approval, amount?)` | The payment request that matches an approval. |
| `checkRequest(client, vault, caller, signed, request)` | Dry run with `eth_call`. Returns the refusal reason or `"Ok"`. |
| `submit(wallet, client, vault, signed, request)` | The agent asks the vault to pay. Returns `{ outcome, reason, pendingId, txHash }`. |
| `readLog(client, vault, fromBlock?, { chunk? })` | Every approval, payment and refusal event, decoded. Use `chunk` on RPCs that cap log ranges. |

**Agents**

| Export | What it does |
|---|---|
| `paymentTool({ wallet, client, approvals, decimals?, explorerTx? })` | Returns `{ definition, handle }`: a `pay_invoice` tool definition and its handler. |
| `payInvoiceTool` | The JSON Schema tool definition on its own, in the OpenAI-compatible shape. |
| `paymentTool({ ..., seal: { client, approvalFor?, tool?, agent? } })` | Hosted with Seal: Seal checks each payment before the vault is asked; the result carries Seal's signed record. |
| `sealPaymentValues({ chainId, recipient, amount, token })` | The exact strings Seal checks for a vault payment, for the person's Seal approval. |

**Output and serialisation**

| Export | What it does |
|---|---|
| `formatResult(result, request, approval?, { decimals?, explorer? })`, `printResult(...)` | A plain text card for one decision. |
| `toJson(signed)`, `fromJson(text)` | Pass a signed approval from the approver to the agent. |
| `approvalDigest(vault, chainId, approval)` | The EIP-712 digest. Identical in the Python package. |
| `sortSignatures(sigs)`, `domain(vault, chainId)`, `randomSalt()`, `APPROVAL_TYPES` | Lower-level signing helpers. |

**Constants and contracts:** `REASONS`, `REASON_TEXT`, `OUTCOMES`, `ALLOWED_CHAIN_IDS`, `assertAllowedChain`, `spendGuardVaultAbi`, `spendGuardVaultBytecode`, `testTokenAbi`, `testTokenBytecode`.

**Types:** `Approval`, `SignedApproval`, `Signature`, `Request`, `SubmitResult`, `LogEntry`, `VaultSetup`, `ReasonName`, `OutcomeName`, `PaymentToolOptions`, `PaymentToolResult`, `SealPaymentOptions`, `SealClientLike`, `SealDecisionLike`.

Chain ids other than 97 (BSC testnet) and 31337 (local) are refused by the library.

## Command line

```sh
npx paybound approve --vault 0x.. --agent 0x.. --token 0x.. --recipient 0x.. --amount 3400
npx paybound cosign approval.json
npx paybound check approval.json --recipient 0x..
npx paybound submit approval.json
npx paybound log --vault 0x..
```

Environment: `RPC_URL`, `APPROVER_PRIVATE_KEY` (approve, cosign), `AGENT_PRIVATE_KEY` (check, submit).

## More

- [Main README](https://github.com/Aqta-ai/paybound#readme): what Paybound is, its status (BSC testnet, not audited) and the threat model.
- [PROOF.md](https://github.com/Aqta-ai/paybound/blob/main/PROOF.md): every BSC testnet transaction, with links.
- Python package with the same contract and identical digests: [`pip install paybound`](https://pypi.org/project/paybound/).
- Security reports: [SECURITY.md](https://github.com/Aqta-ai/paybound/blob/main/SECURITY.md).

Maintained by Aqta. Apache-2.0.
