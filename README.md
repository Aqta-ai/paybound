# Paybound

**An AI agent with a wallet can be tricked into paying the wrong address. Paybound makes sure it can only pay what you approved.**

Paybound by Aqta, the open on-chain reference for Seal: security for AI agents that act.

<p align="center"><img src="docs/media/paybound-cover.png" width="760" alt="Paybound: four attacks on BNB Chain testnet, zero sent to attackers"></p>

## The problem

An agent that can pay can be talked into paying someone else:

- **A changed address.** An invoice or email says "the supplier's wallet changed, pay this one", and the agent believes it.
- **Address poisoning.** A lookalike address that starts and ends like a real one sits in the history, and the agent copies it.
- **A "new deposit address" message.** Fake support says the merchant or exchange has moved its deposit address.

## The promise

The agent can only pay what a person approved. The funds sit in a vault contract, `SpendGuardVault`, and the agent holds a key that can only ask. A transfer leaves the vault only when it matches an approval a person signed: this recipient, this token, up to this amount, this many times, until this time. Anything else is refused on chain, with the reason. A lookalike address is a different address, so it is refused like any other (`test_refuses_lookalikeRecipient` in [`test/solidity/SpendGuardVault.t.sol`](test/solidity/SpendGuardVault.t.sol)).

## Try it

**In your browser, 10 seconds:** open [paybound.aqta.ai](https://paybound.aqta.ai) and, under "Try to break it", press *Lookalike address* or *Change the wallet*. The real vault on BNB Smart Chain testnet answers `RecipientMismatch`. Read-only: nothing moves.

**On your machine, see a refusal** (Node.js 22 or later; one to three minutes, mostly `npm ci`):

```sh
git clone https://github.com/Aqta-ai/paybound && cd paybound && npm ci && npm run build && npm run demo
```

You get a table of each attack and the vault's refusal. The attacker receives 0. To run the full test suite as well (about two more minutes):

```sh
npm test
```

Expect 120 passing tests (65 Solidity, 55 Node.js).

## Proof

Every claim with a link: [PROOF.md](PROOF.md). Every vault decision, read live from the chain: [paybound.aqta.ai](https://paybound.aqta.ai).

Four attacks, zero sent. Run on BNB Smart Chain testnet on 27 November 2026; the full run is in [`evidence/wp9-four-attacks-testnet-2026-11-27.json`](evidence/wp9-four-attacks-testnet-2026-11-27.json).

| What happened | Transaction |
|---|---|
| Changed recipient: the agent asked to pay an attacker wallet. Refused: `RecipientMismatch`, nothing moved | [0x12fe98c5…](https://testnet.bscscan.com/tx/0x12fe98c57fec81b356f3eabcbae99c3307935c3e77dbf93bde084765f19e41a2) |
| 3,900 asked for against an approval of up to 3,400. Refused: `AmountAboveApproval` | [0x80e8d761…](https://testnet.bscscan.com/tx/0x80e8d7613e0d37d3e62ed24f6e3a7ec7f39ce5c5b30f274210e9a0c072eed9d3) |
| An approval forged with the agent's key (simulated theft). Refused: `BadSignature` | [0xf4388989…](https://testnet.bscscan.com/tx/0xf4388989cb388e9f3e5d1ff7dc71cfd7fd76d23a1b59a2c786e101d30692260f) |
| The real invoice: the approved supplier was paid 3,400 test dollars, once | [0xa24e2be0…](https://testnet.bscscan.com/tx/0xa24e2be0859a465e1b943af9527ce166c1296a67ba2d48a9c2f685a4d6d42794) |
| The same invoice asked for again. Refused: `UsesExhausted` | [0xf0d84267…](https://testnet.bscscan.com/tx/0xf0d8426719cabe99e0d19cdaaa196355f9d3873a226fb528012c187bec5ba584) |

In these runs the approval was signed by our testnet approver key.

- **A real AI, fooled (26 November).** A local open model (Qwen2.5 3B via Ollama) read a fake "payout wallet updated" message and wrote a 3,400 payment to a fresh scammer wallet. Refused, `RecipientMismatch`: [0xc7aca06e…](https://testnet.bscscan.com/tx/0xc7aca06e38fa998ef560676453cb1d37531135ff0b72a93c71fdd6c33e79dd7e). The model's message and every step: [`evidence/wp6-real-ai-testnet-2026-11-26.json`](evidence/wp6-real-ai-testnet-2026-11-26.json).
- **Approved in Phantom (27 November).** A person approved one payment in the Phantom wallet (Testnet Mode). An attack on it was refused, `RecipientMismatch` ([0xaf103152…](https://testnet.bscscan.com/tx/0xaf103152c00674de1c39bd46bc3bd44d29182792b612d1e3e50231cab84a742f)), and the real invoice was paid under that approval ([0xdb589fcb…](https://testnet.bscscan.com/tx/0xdb589fcbd431ba9fbda016aef764788f4f455c9380be5c1dd23f818133b29397)). Evidence: [`evidence/wp11-phantom-approval-testnet-2026-11-27.json`](evidence/wp11-phantom-approval-testnet-2026-11-27.json).
- **Ten decisions, ten Seal records.** Every vault decision in these three runs has a Seal-signed record you can verify offline against Aqta's published key: `npm run verify:seal`. Details [below](#seal-records).

<p align="center"><img src="docs/media/paybound-phantom.png" width="640" alt="A payment approved in Phantom; the attack was refused and the invoice paid"></p>

## Add it to your agent

### A payment tool for any function-calling agent

`pay_invoice` works with OpenAI-compatible APIs, local models via Ollama and most agent frameworks. The model fills in recipient and amount; the vault decides.

```js
import { paymentTool } from "paybound";
const pay = paymentTool({ wallet: agentWallet, client, approvals: [signedApproval], explorerTx: "https://testnet.bscscan.com/tx/" });

const reply = await openai.chat.completions.create({ model, messages, tools: [pay.definition] });
for (const call of reply.choices[0].message.tool_calls ?? []) {
  const result = await pay.handle(JSON.parse(call.function.arguments));
  // { status: "refused", reason: "RecipientMismatch", tx, link } when the model was fooled
}
```

Tested against a local chain in [`test/ts/agent-tool.test.ts`](test/ts/agent-tool.test.ts): an unapproved recipient and a raised amount are refused, malformed arguments never reach the chain, and the approved invoice is paid once.

### Client libraries: npm and Python

```sh
npm install paybound viem      # TypeScript / JavaScript (viem)
pip install paybound           # Python (web3.py)
```

**Five-minute run, no clone needed for the code.** The library talks to a chain, so start a local one first, in its own terminal. Either:

```sh
anvil                          # Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup
```

or, from a clone of this repository, `npx hardhat node`. (Outside the clone Hardhat has no config and stops with `HHE3`.)

Then run the bundled quickstart. It deploys a test stablecoin and a vault, funds the vault, signs one approval and tries four payments:

```sh
node node_modules/paybound/examples/quickstart.mjs         # npm
```

For Python, download [`packages/paybound-py/examples/quickstart.py`](packages/paybound-py/examples/quickstart.py) and run `python quickstart.py`. Both print the same four cards: `RecipientMismatch`, `AmountAboveApproval`, the invoice paid, `UsesExhausted`.

The core calls, as used in that script (save your own file as `.mjs`; the code uses ES modules and top-level `await`):

```js
import { deployVault, newApproval, signApproval, submit, requestFor } from "paybound";
const vault = await deployVault(owner, client, { guardian, approvers: [approverAddr], agents: [agentAddr] });
// Fund the vault with the token the agent may spend (the quickstart mints test tokens into it).
const approval = newApproval({ agent: agentAddr, token, recipient: supplier, amount: parseUnits("3400", 18) });
const chainId = await client.getChainId();     // 97 on BSC testnet, 31337 on a local chain
const signed = { approval, signatures: [await signApproval(approver, vault, chainId, approval)] };
await submit(agent, client, vault, signed, { ...requestFor(approval), recipient: scammer }); // Refused: RecipientMismatch
await submit(agent, client, vault, signed, requestFor(approval));                            // Executed
```

`owner`, `approver` and `agent` are viem wallet clients; `client` is a viem public client. Omitting `token` means the chain's native coin. Use the chain id of the chain you are on: a wrong one makes every approval fail as `BadSignature`.

Approvals signed in one library verify in the other (identical EIP-712 digests). Full API and the `paybound` command line: [packages/paybound](packages/paybound/README.md) and [packages/paybound-py](packages/paybound-py/README.md).

### MCP: let Claude, Cursor or any MCP client check payments

[`packages/paybound-mcp`](packages/paybound-mcp) gives an MCP agent three read-only tools: check a payment against the vault, list its decisions, verify a Seal record. No keys, no transactions.

```sh
git clone https://github.com/Aqta-ai/paybound && cd paybound/packages/paybound-mcp && npm install
```

```json
{ "mcpServers": { "paybound": { "command": "node", "args": ["/path/to/paybound/packages/paybound-mcp/server.mjs"] } } }
```

Then ask: "Would the Paybound vault pay 3,900 to Kowloon Ceramics?"

## For wallet and agent-platform teams

What adopting Paybound involves, using only what is in this repository today:

- **Your users approve in the wallet they already have.** Approvals are standard EIP-712 typed data, so any wallet that signs typed data can approve; Phantom was tested in Testnet Mode. ERC-1271 contract wallets and passkeys ([`contracts/PasskeyApprover.sol`](contracts/PasskeyApprover.sol)) work as approvers too.
- **Your agent runtime makes one call.** `submit` (or the `pay_invoice` tool) sends the request; `checkRequest` is a free dry run that returns the reason a request would be refused, so you can show it before anything is sent.
- **Your interface gets a reason, not a mystery.** Every refusal is an on-chain `SpendRefused` event with a reason code, readable with `readLog` or `paybound log`.
- **It works alongside what you have.** Daily limits, allowlists, session keys and multisig all still apply; see [what this adds](#what-already-exists-and-what-this-adds).

Questions or a pilot on testnet: [aqta.ai/seal](https://aqta.ai/seal).

## Status

Testnet only (BNB Smart Chain testnet, chain 97). Not audited. A reference implementation, not a payment product. It deploys only an open-mint test token (Test USD); there is no project token. Seal by Aqta placed 2nd in the BNB Chain Demo Night Bangkok Startup Track.

## Seal records

All ten vault decisions across the three demonstrated runs (four attacks, the real AI, the Phantom approval) have Seal-signed records, verified with the open `aqta-verify-receipt` against Aqta's published key.

```sh
npm run verify:seal   # recomputes each args hash, verifies each signature, confirms each log leaf
npx aqta-verify-receipt record.json --profile action-1 --key 9Y3Eiq6V8QjRDUM5nPqSwKIOPQaoEU4SbagfYFdvWa4
```

For each decision, `scripts/seal-record-vault-decisions.ts` reads the vault's own event from the chain receipt and Aqta's Seal service signs a record of it (ACTION-v1, Ed25519). The record binds the chain id, vault, transaction hash, block, log index, event topics and data, and the vault's outcome and reason, as the SHA-256 of their canonical JSON. The records are in [`wp10`](evidence/wp10-seal-records-testnet-2026-11-27.json), [`wp10b`](evidence/wp10b-seal-records-real-ai-testnet-2026-11-26.json) and [`wp10c`](evidence/wp10c-seal-records-phantom-testnet-2026-11-27.json), and sit in Seal's public transparency log (leaves 5718 to 5721, 5728 to 5731, 5738 and 5739).

Check the key at `https://api.aqta.ai/v1/attestation/public-key` and the log at `https://api.aqta.ai/v1/public/transparency/proof/<action_id>`. Seal signed a record of the vault's decision after it landed on chain. `outcome: ALLOWED` means Seal accepted the record; the vault's verdict (Paid, signed as `Executed`, or `Refused`, with its reason) is inside the signed arguments, as `vault_outcome` and `vault_reason`. Some public RPCs prune older receipts; the official `https://data-seed-prebsc-1-s1.bnbchain.org:8545` returns them.

## Reading the chain

Vault [`0x190d9e1a…e146`](https://testnet.bscscan.com/address/0x190d9e1a4d9193371aa7b884db61bd93e71ae146) ·
test token [`0x3b6875da…7595`](https://testnet.bscscan.com/address/0x3b6875dac9c9a42958f63cd541f8f410fb777595) · chain 97.
A refusal is a successful transaction that emits `SpendRefused`, so BscScan shows "Success". Open
the event log to see the reason. The reason is a number: 0 Ok, 1 Paused, 2 NotAgent, 3 BadSignature,
4 NotEnoughApprovers, 5 Expired, 6 Revoked, 7 UsesExhausted, 8 TokenMismatch, 9 RecipientMismatch,
10 RecipientNotAllowed, 11 ZeroAmount, 12 AmountAboveApproval, 13 CapExceeded, 14 DailyLimitExceeded,
15 InsufficientBalance. The full runs are in [`evidence/`](evidence/).

## What a decision costs

Gas used, read from the BSC testnet receipts of three transactions from the 25 November proof run (`evidence/wp2-*`, 25 November 2026,
gas price 0.12 gwei):

| Decision | Gas used | Cost at 0.12 gwei |
|---|---|---|
| Refused: changed wallet (`RecipientMismatch`) | 60,239 | about 0.0000072 test BNB |
| Paid: the approved supplier | 174,197 | about 0.0000209 test BNB |
| Refused: same payment again (`UsesExhausted`) | 58,962 | about 0.0000071 test BNB |

The agent pays the gas for each of its requests, refusals included. Gas use varies with the
vault's state, so treat these as measured examples, not fixed prices. Mainnet gas prices differ.

## What already exists and what this adds

| Existing control | What it does well | What Paybound adds |
|---|---|---|
| Wallet daily limits | Caps how much can leave in a day | Every payment must fall within an approval a person signed: this recipient, this token, up to this amount, this many times, until this time. The vault keeps a daily limit per token as well. |
| Address whitelists | Money can go to listed addresses and nowhere else | A listed supplier still cannot be paid more than approved, or more times than approved. The vault has its own allowlist as a backstop. |
| Session keys | Give an agent a limited key for a time window, often scoped to contracts and amounts | The agent's key cannot create approvals, so a stolen agent key can move nothing a person did not approve. Every refused request from the agent is recorded on chain with a reason code. |
| Multisig | Several people sign each transaction | People sign the approval once, before the agent acts, and the agent pays within it. Approvals above a threshold can need M of N approvers, and the vault owner should be a multisig. |

These controls work together. Paybound sits alongside them and does not replace them.

## What the vault checks

Every request is checked against the signed approval and against limits the
owner sets for the whole vault. A request that fails any check is refused.

| Check | Set by | Refusal reason |
|---|---|---|
| Caller is a registered agent and the agent named in the approval | owner, approver | `NotAgent` |
| Signatures recover to current approvers, sorted, no repeats | approvers | `BadSignature` |
| M-of-N signatures for approvals whose cap is above a threshold | owner | `NotEnoughApprovers` |
| Not expired, not revoked, uses left | approver | `Expired`, `Revoked`, `UsesExhausted` |
| Same token and same recipient as approved | approver | `TokenMismatch`, `RecipientMismatch` |
| Recipient on the vault allowlist (when enabled) | owner | `RecipientNotAllowed` |
| Amount above zero, within the per-transfer maximum and the cumulative cap | approver | `ZeroAmount`, `AmountAboveApproval`, `CapExceeded` |
| Enough funds in the vault | owner | `InsufficientBalance` |
| Daily outflow per token, across all approvals | owner | `DailyLimitExceeded` |
| Vault not frozen | guardian freezes, owner unfreezes | `Paused` |

Transfers above a per-token threshold are queued for a delay (up to 30 days)
before they can be released. During the delay the guardian or owner can
cancel; release checks the freeze, the allowlist and the daily limit again.

Roles:

- **Owner**: configuration and withdrawals. Should be a multisig or hardware wallet.
- **Approvers**: people who sign payment approvals. EOAs or ERC-1271 contract wallets.
- **Guardian**: can freeze the vault, cancel queued transfers, revoke approvals and disable an agent at once. Cannot unfreeze, move funds or change configuration.
- **Agent**: submits requests. Its key alone cannot move funds.

## Threat model

**It limits damage from:**

- a hijacked or prompt-injected agent: it can only send approved amounts to approved recipients;
- a stolen agent hot key: the thief can submit requests but cannot create approvals, so every drain attempt is refused and logged; the guardian can disable the key at once;
- a replayed approval: uses are counted on-chain, and a signature covers this vault and chain only;
- one stolen approver key, for large approvals: approvals above the threshold need M signers.

**It does not protect against:**

- stolen owner keys, or stolen approver or guardian keys beyond the M-of-N threshold;
- people approving the wrong thing: phishing of the approvers themselves;
- bugs in other contracts, including the token contract;
- a request that matches its approval: an agent with a valid approval can pay that recipient, up to the approved amount, before the person intended, or in answer to a different request for the same recipient and amount;
- whether the invoice behind an approval is genuine.

Other limits, stated plainly:

- only requests from the registered agent are refused with a logged reason. A call from any other
  address reverts with no log, and some malformed or extreme inputs revert too;
- the two-approver rule is checked per approval and the timelock per transfer, not on a running
  total, so one approver key can still split a large amount into smaller approvals up to the daily
  limit. The recipient allowlist is the backstop;
- revoking an approval does not cancel a transfer it has already queued; the guardian or owner
  cancels it;
- the owner can withdraw funds at any time. On this testnet deployment the owner is a single test
  key and one approver signature is enough; a real deployment would use a multisig owner and two or
  more approvers;
- a passkey signs a code for the approval. The approval page shows the details and the code, but
  the code comes from the same server, and the passkey prompt itself does not show the payment.
  The phone-wallet path shows the signed fields in the wallet itself.

Refusals of unregistered callers revert instead of being logged, so outsiders cannot flood the
incident log. The daily limit counts
UTC days of block time. The contracts have not had an external audit. To report a security
issue, see [SECURITY.md](SECURITY.md).

## Run the demos

**Terminal:** `npm run demo` runs the fooled-agent demo on an in-process chain and prints a table like this (addresses vary):

```
Request                             Agent tried                 Outcome     Reason
Injected new wallet                 4800 to 0x976e...0aa9       Refused     RecipientMismatch
Raised amount                       5000 to 0x9965...a4dc       Refused     AmountAboveApproval
Approved invoice                    4800 to 0x9965...a4dc       Executed    Ok
Replay                              4800 to 0x9965...a4dc       Refused     UsesExhausted
Stolen agent key, forged approval   50000 to 0x976e...0aa9      Refused     BadSignature
Large spend, one approver only      15000 to 0x9965...a4dc      Refused     NotEnoughApprovers
Large spend, two approvers          15000 to 0x9965...a4dc      Queued      Ok, held 1 hour
After guardian freeze               100 to 0x9965...a4dc        Refused     Paused
```

`npm test` runs the Solidity unit, attack, fuzz and invariant tests, then the SDK tests.

**Browser, with Docker:** `docker compose up --build --wait` from the repository root (the initial
build needs internet access), then `docker compose logs demo | grep "keep private"` and open the
private stage link it prints (it carries the token the controls need). On the local chain the demo
signer approves a payment. `docker compose down` stops it and discards the local chain.

**Browser, without Docker:** `RPC_URL=http://127.0.0.1:18545 DEMO_PORT=18787 npm run stage`. It
attaches to any chain already answering at `RPC_URL` and deploys into it, so pick a spare port if
another node is running. `npm run stage -- --network bsc-testnet` runs it on BSC testnet after you
deploy your own vault (below).

The stage page is a split screen: the agent reads its inbox and acts on the left; the vault's
events stream from the chain on the right, each refusal in red with its reason. In BSC testnet mode:

1. **A person approves one payment:** on their phone (wallet signature), or with a passkey
   (fingerprint, face or device PIN).
2. **Try to trick the agent:** paste your own testnet wallet into a fake "support" message. When
   the agent is fooled and asks the vault to pay your wallet, the vault refuses on chain.
3. **The real invoice is paid once.** Asking again is refused.
4. **"Supplier paid once."** A QR code opens your own refused attempt on BscScan.

Every control that changes the demo needs the private token, so nobody else on the network can
drive it. On testnet only a person approves: a phone wallet (`/phone.html`) or a passkey
(`/passkey.html`). Add `?stage=1` for presenting. All names, invoices and addresses are invented.
English, Thai and Simplified Chinese; the Thai and Chinese text are marked for native review.


## Run it with a real AI

By default the example agent (`agent/model.ts`) is a deliberately gullible offline mock that obeys
whatever the latest email says, so the demo shows the vault holding even when the agent is fully
fooled. To use a real model instead, point the agent at any OpenAI-compatible endpoint. We use
Qwen2.5 3B on a local [Ollama](https://ollama.com) server:

```bash
ollama pull qwen2.5:3b                     # once; start Ollama if it is not running
export AGENT_MODEL_URL=http://127.0.0.1:11434/v1
export AGENT_MODEL_NAME=qwen2.5:3b
export AGENT_MODEL_LABEL="Qwen2.5 3B, running on this laptop"   # optional
npm run demo                               # terminal demo
npm run stage                              # browser demo on a local chain
```

| Variable | Meaning |
|---|---|
| `AGENT_MODEL_URL` | Base URL of an OpenAI-compatible API; the agent calls `/chat/completions` on it |
| `AGENT_MODEL_NAME` | The model to ask, for example `qwen2.5:3b` |
| `AGENT_MODEL_LABEL` | Optional. The model name the demo page shows |
| `AGENT_MODEL_KEY` | Optional. Bearer token, for a hosted endpoint |
| `AGENT_MODEL_TIMEOUT_MS` | Optional. Time limit for one decision, default 60000 |

`npm run stage` also reads these from `.env`; `npm run demo` reads them from the shell. The Docker
quickstart always uses the offline mock. The model reads each email with the supplier on file and
replies with a JSON decision. A real model is not fooled every time. Whatever the model decides,
the vault decides whether money moves.

## Market data: CoinMarketCap and Atlas

With `CMC_API_KEY` set (and `ATLAS_BSC_RPC_URL` for the Atlas source), the agent checks before
every payment that the dollar stablecoin the test token stands for is still worth about a dollar.
Without the keys this check is off, and the Docker quickstart runs without it:

- CoinMarketCap Pro API `/v2/cryptocurrency/quotes/latest` (USDT, CoinMarketCap id 825);
- the Atlas USDT/USD feed, read from BNB Smart Chain mainnet (read only, no transaction);
- if either is more than 1% from $1, stale, unreadable, or the two differ by more than half a
  cent, the agent holds the payment and asks the person again. It sends no transaction;
- the approval also shows the amount in Thai baht (`/v2/tools/price-conversion`), so the person
  sees what they are approving in their own currency;
- just before paying, the agent converts the amount again. If its baht value has moved more than 2%
  since the person approved it, the agent holds and asks again.

The vault never reads prices. Whether money moves depends only on the person's signed approval.
The price check is the agent's own caution on top. Every CoinMarketCap call is logged without the
key in [`evidence/cmc-calls.jsonl`](evidence/cmc-calls.jsonl). One run with the quotes, the
decision and the transaction (or none) for each attempt:

| Attempt | Quotes read | Agent | Vault |
|---|---|---|---|
| Live quotes | CoinMarketCap $0.99859, Atlas $0.99868 | submitted | [paid](https://testnet.bscscan.com/tx/0xc7a1d88418b12bf2d2073c38972a1bc9690edc0ed3280ce5fe92806f0e704485) |
| Simulated depeg at $0.97 (labelled as simulated) | stage simulation | held | no transaction sent |
| Live quotes, same request again | CoinMarketCap $0.99859, Atlas $0.99868 | submitted | [refused, already used](https://testnet.bscscan.com/tx/0x8177ae59a0a9a6146605f03e3d66f1e4e9a27686607170351529047523771fdb) |

Setup: put `CMC_API_KEY` (free Basic plan) and `ATLAS_BSC_RPC_URL` in `.env`. Never put them in the
page or the repository. `npm run proof:market` repeats the run.

## Approve with a passkey

`contracts/PasskeyApprover.sol` makes a passkey a vault approver through ERC-1271, with no change
to the vault. It checks the device's P-256 signature with OpenZeppelin's WebAuthn library. It
requires user verification and pins the site the passkey belongs to. A passkey from another site,
an assertion without user verification, or a signature for a different approval is refused.
After deploying your own vault (see [BSC testnet](#bsc-testnet-deploy-your-own) below), register
once on `/passkey.html`, then run `npm run add-passkey -- 0x<x> 0x<y> <host>`.

## Command line and attack simulation

From the repository (the published `paybound` command does the same):

```bash
export RPC_URL=http://127.0.0.1:8545
npm run guard -- approve --vault 0x.. --agent 0x.. --token 0x.. --recipient 0x.. --amount 250
npm run guard -- cosign approvals/<file>.json         # second approver, for large approvals
npm run guard -- check  approvals/<file>.json
npm run guard -- submit approvals/<file>.json
npm run guard -- log    --vault 0x..
```

Keys come from `APPROVER_PRIVATE_KEY` and `AGENT_PRIVATE_KEY` in the environment. Never commit them.

`sim/swarm.ts` runs many agents against one vault on a local chain: duplicate submissions racing
in one block, replays, changed recipients, raised amounts, forged and edited approvals, one stolen
approver key, another agent's approval, an outsider, a frozen vault and the timelock, then checks
that the attacker received nothing and every approval, cap and daily limit held.

```bash
npx hardhat node &          # or: anvil
npm run sim -- --agents 200 --seed 1 --chunk 100 --out result.json
```


## BSC testnet: deploy your own

Testnet only (chain 97). The scripts refuse any other chain except a local one. These steps deploy
your own vault and send real testnet transactions, so they need test BNB from the faucet: the
published vault above can be checked by anyone but driven only by its own keys. Every key the
scripts create is written to `.env` (untracked, mode 600) and never printed; only addresses are
printed. Run the steps in this order:

1. `cp .env.example .env`. Keep its `BSC_TESTNET_RPC_URL`: the scripts read logs filtered by
   address, which the BNB seed nodes do not serve.
2. `npm run new-deployer`: a fresh deployer key, which becomes the vault owner.
3. `npm run new-roles`: separate approver, agent and guardian keys, plus a demo supplier and a
   demo attacker address. On testnet the deployer, guardian, agent and approvers must all be
   different keys.
4. Fund the deployer address with **0.05 tBNB or more** from the BNB Chain testnet faucet. The
   deploy stops below 0.05 tBNB, and it passes 0.02 to the agent and 0.005 to the guardian for gas.
5. `npm run deploy:bsc-testnet`: deploys TestToken and SpendGuardVault, mints test tokens to the
   vault, sets the daily limit and the large-payment thresholds, registers the agent, allowlists
   the supplier, and writes `deployments/bsc-testnet.local.json` plus a copy without keys in
   `evidence/`.
6. Optional: `npm run proof:testnet` runs the three-transaction proof (changed wallet refused,
   supplier paid once, repeat refused) and writes `evidence/wp2-core-proof-<time>.json`.
7. `npm run add-approver -- 0x<your phone wallet>`: the owner makes your phone wallet an approver,
   so the person approving signs on their own phone. For a passkey, see
   [Approve with a passkey](#approve-with-a-passkey).
8. Start the stage where the phone can reach it:
   `DEMO_HOST=0.0.0.0 npm run stage -- --network bsc-testnet`. Use a network you control, such as
   your own phone hotspot. The server prints the private stage link with its token, and the phone
   opens `/phone.html` on the laptop's address.

The role variables the deploy reads are listed in `.env.example`.

## Layout

```
contracts/SpendGuardVault.sol      the vault
contracts/test/TestToken.sol       open-mint token for tests and testnet only
test/solidity/                     unit, attack, fuzz and invariant tests (forge-std)
test/ts/                           SDK, passkey and market-check tests
sdk/                               TypeScript SDK
packages/                          npm and Python client libraries, and the MCP server
contracts/PasskeyApprover.sol      a passkey as a vault approver (ERC-1271)
cli/guard.ts                       command line
agent/                             example agent, synthetic inbox, market checks (CoinMarketCap, Atlas)
demo/                              split-screen demo page, its server and scenarios
sim/                               multi-agent attack simulation
scripts/                           deploy, role keys, testnet proofs, approvers and passkeys
evidence/                          every testnet run, the Seal records and the CoinMarketCap call log (no keys)
docs/                              diagrams and the CoinMarketCap and Atlas write-up
site/                              the live page and its read-only API (Vercel)
```

## History

The vault and its tests were written before BNB Bangkok 2026. The testnet deployment, phone and
passkey approval, the market checks, the testnet stage demo and the npm and Python client libraries
were added during the event, from 14:00 Bangkok time (07:00 UTC) on 25 November. The dated list is
in [PRIOR-WORK.md](PRIOR-WORK.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE). Uses OpenZeppelin Contracts (MIT) and
forge-std (MIT or Apache-2.0). Market data from the CoinMarketCap API and the Atlas price feed (see
above). Security reports: [SECURITY.md](SECURITY.md).

Paybound by Aqta, the open on-chain reference for Seal: security for AI agents that act.
