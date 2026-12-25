<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/images/paybound-dark.png">
  <img src="./docs/images/paybound-light.png" width="100%" alt="Paybound by Aqta. Pays what a person approved and refuses the rest, on BNB Chain testnet. A wallet and a stop sign.">
</picture>

# Paybound

[![CI](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml/badge.svg)](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/paybound?label=npm%20paybound)](https://www.npmjs.com/package/paybound)
[![PyPI](https://img.shields.io/pypi/v/paybound?label=pypi%20paybound)](https://pypi.org/project/paybound/)
[![Licence](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)

**A vault contract that lets an AI agent pay what a person approved, and refuses the rest.** A changed address, a lookalike address, a raised amount or a replay is refused on chain, with the reason.

**Status:** BSC testnet (chain 97), test token, not audited. npm [`paybound`](https://www.npmjs.com/package/paybound) and PyPI [`paybound` 0.1.0](https://pypi.org/project/paybound/). Apache-2.0. Changes: [CHANGELOG.md](CHANGELOG.md).

## See it refuse in 60 seconds

The deployed vault [`0x190d…e146`](https://testnet.bscscan.com/address/0x190d9e1a4d9193371aa7b884db61bd93e71ae146) holds a public test approval: up to 3,400 test tokens to one supplier. Ask it what it would do. Each request is an `eth_call` to the vault's `check` function, so nothing is sent:

```sh
# A scam email swapped in a new wallet
curl "https://paybound.aqta.ai/api/check?recipient=0x2723eEe8F59917dE6F71ae757762a4Cb4332D520&amount=3400"
# {"reason":"RecipientMismatch","wouldPay":false,"call":{...}}

# The approved supplier, the approved amount
curl "https://paybound.aqta.ai/api/check?recipient=0xc2177666CF501222986A3c447f03327F9D366cc6&amount=3400"
# {"reason":"Ok","wouldPay":true,"call":{...}}
```

The test approval expires on 25 February 2027 (unix time 1803569517, 15:31 UTC). After that the vault checks expiry first, so both requests return `Expired` until the maintainers re-sign the approval with [`scripts/renew-try-approval.ts`](scripts/renew-try-approval.ts).

`call` holds the block it read and a raw `eth_call` you can send to the public BSC testnet RPC yourself, without this site. The endpoint source is [`site/api/check.js`](site/api/check.js). Or run the whole attack set on a local chain (Node.js 22+, about two minutes, mostly `npm ci`):

```sh
git clone https://github.com/Aqta-ai/paybound && cd paybound && npm ci && npm run build && npm run demo
```

## Install

```sh
npm install paybound viem      # TypeScript / JavaScript
pip install paybound           # Python (web3.py)
```

```js
import { parseUnits } from "viem";
import { deployVault, newApproval, signApproval, submit, requestFor } from "paybound";

// owner, approver and agent are viem wallet clients; client is a viem public client.
const vault = await deployVault(owner, client, { guardian, approvers: [approver.account.address], agents: [agent.account.address] });
// Fund the vault with the token the agent may spend.

// A person approves one payment: 3,400 to the supplier, once, for 24 hours.
const approval = newApproval({ agent: agent.account.address, token, recipient: supplier, amount: parseUnits("3400", 18) });
const chainId = await client.getChainId();
const signed = { approval, signatures: [await signApproval(approver, vault, chainId, approval)] };

// The agent asks. The vault decides.
await submit(agent, client, vault, signed, { ...requestFor(approval), recipient: scammer }); // { outcome: "Refused", reason: "RecipientMismatch" }
await submit(agent, client, vault, signed, requestFor(approval));                            // { outcome: "Executed", reason: "Ok" }
await submit(agent, client, vault, signed, requestFor(approval));                            // { outcome: "Refused", reason: "UsesExhausted" }
```

Step by step against a local chain, including the runnable script: [docs/QUICKSTART.md](docs/QUICKSTART.md).

**Next step, hosted with Seal:** pass `seal: { client: new SealClient() }` from [`aqta-seal`](https://www.npmjs.com/package/aqta-seal) to `paymentTool`, and each payment is checked by Seal before the vault is asked, with a signed record of every decision, refusals included, that anyone can verify offline. Free sandbox key at [app.aqta.ai/try](https://app.aqta.ai/try); teams moving real money can [start a pilot](https://aqta.ai/pilots). Details: [packages/paybound](packages/paybound/README.md#next-step-hosted-with-seal). Full API, the `pay_invoice` tool for function-calling agents and the `paybound` command: [packages/paybound](packages/paybound/README.md) and [packages/paybound-py](packages/paybound-py/README.md). Approvals signed in one library verify in the other.

## How it works

1. **A person approves.** They sign an EIP-712 approval in their own wallet: this agent, this token, this recipient, up to this amount, this many times, until this time.
2. **The agent asks.** Its key can submit a request to the vault. It cannot create an approval or move funds by itself.
3. **The vault decides.** A request that matches the approval is paid. Anything else is refused, and the refusal is written to the chain as a `SpendRefused` event with a reason code.

```mermaid
sequenceDiagram
    participant P as Person
    participant A as Agent
    participant V as Vault (BSC testnet)
    P->>A: Signed approval: 3,400 to supplier, once
    A->>V: Pay 3,400 to a changed wallet
    V-->>A: SpendRefused (RecipientMismatch)
    A->>V: Pay 3,400 to supplier
    V-->>A: SpendExecuted
    A->>V: Pay the same invoice again
    V-->>A: SpendRefused (UsesExhausted)
```

Every check the vault makes, the roles and the reason codes: [docs/vault.md](docs/vault.md).

## Evidence

Every transaction below is on BSC testnet; open it on BscScan and read the event log. Full tables: [PROOF.md](PROOF.md).

| Run | Date | What the chain shows |
|---|---|---|
| Four attacks | 27 Nov 2026 | Changed recipient, raised amount and forged approval refused; the real invoice [paid once](https://testnet.bscscan.com/tx/0xa24e2be0859a465e1b943af9527ce166c1296a67ba2d48a9c2f685a4d6d42794); the repeat refused |
| Local model, fooled | 26 Nov 2026 | Qwen2.5 3B read a fake "payout wallet updated" message and asked to pay a new wallet: [refused, `RecipientMismatch`](https://testnet.bscscan.com/tx/0xc7aca06e38fa998ef560676453cb1d37531135ff0b72a93c71fdd6c33e79dd7e) ([evidence](evidence/wp6-real-ai-testnet-2026-11-26.json)) |
| Approval in Phantom | 27 Nov 2026 | A person approved in the Phantom wallet; an attack on that approval was [refused](https://testnet.bscscan.com/tx/0xaf103152c00674de1c39bd46bc3bd44d29182792b612d1e3e50231cab84a742f) and the invoice [paid](https://testnet.bscscan.com/tx/0xdb589fcbd431ba9fbda016aef764788f4f455c9380be5c1dd23f818133b29397) |

Each of those ten decisions also has a signed record, and Seal's public transparency log reports a leaf for each. The check below verifies each record's hash and signature and asks the log for its leaf number; it does not verify an inclusion proof. Check all ten yourself:

```sh
npm run verify:seal
# PASS  Refused  RecipientMismatch    tx 0x12fe98c57f…  args hash ok, signature valid, public log reports leaf 5718
# ...
# 10 of 10 records verified
```

Vault decisions, read from the chain in your browser: [paybound.aqta.ai](https://paybound.aqta.ai). Tests: `npm test` runs the Solidity unit, attack, fuzz and invariant tests and the SDK tests; the CI badge above links the latest run.

## Limits

- **The chain guard is in the tooling.** The scripts and libraries refuse every chain except BSC testnet and a local one; the contract itself has no chain guard.
- **The vault binds a payment to an approval.** It does not prove the invoice behind the approval is genuine, and it cannot stop a person approving the wrong thing.
- **An agent with a valid approval can use it.** It can pay that recipient, up to that amount, earlier than intended or for a different request with the same details.
- **Keys still matter.** A stolen owner key, or approver keys beyond the M-of-N threshold, defeat it. On the testnet deployment the owner is a single key and one approver signature is enough.
- **Only the registered agent gets a logged refusal.** Calls from other addresses revert with no event.

Full threat model: [docs/vault.md](docs/vault.md#threat-model). Report a vulnerability: [SECURITY.md](SECURITY.md).

## More

- [docs/QUICKSTART.md](docs/QUICKSTART.md): the library on a local chain
- [examples/](examples/README.md): Node, agent tool and Python examples, run in CI
- [docs/demos.md](docs/demos.md): the browser stage, a real local model, market data checks, passkeys, the command line, the attack simulation, deploying your own testnet vault
- [docs/vault.md](docs/vault.md): checks, roles, reason codes, gas, threat model, comparison with wallet limits, allowlists, session keys and multisig
- [docs/payment-flow.md](docs/payment-flow.md): architecture diagram
- [packages/paybound-mcp](packages/paybound-mcp): read-only MCP tools (check a payment, list decisions, verify a record), run from source
- [PRIOR-WORK.md](PRIOR-WORK.md): dated build history

## Layout

```
contracts/     SpendGuardVault, PasskeyApprover, test token
test/          Solidity unit, attack, fuzz and invariant tests; SDK tests
sdk/           TypeScript SDK used by the scripts
packages/      npm and Python libraries, MCP server
agent/ demo/   example agent and the browser stage
sim/           multi-agent attack simulation
scripts/       deploy, testnet proofs, record verification
examples/      runnable Node and Python examples
docs/          quickstart, vault reference, demos
evidence/      every testnet run and its records (no keys)
site/          paybound.aqta.ai and its read-only API
```

## Licence

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). Uses OpenZeppelin Contracts (MIT) and forge-std (MIT or Apache-2.0). Price data from [Atlas](https://atlasoracle.io), our price-data partner; market data from the CoinMarketCap API. Maintained by Aqta.
