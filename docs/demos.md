# Demos and tools

Everything here runs from a clone of this repository (`npm ci && npm run build`, Node.js 22+). For the library on its own, see [QUICKSTART.md](QUICKSTART.md).

## Terminal demo

`npm run demo` runs a fooled agent against a vault on an in-process chain and prints a table like this (addresses vary):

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

## Browser stage

**With Docker:** `docker compose up --build --wait` from the repository root (the build needs internet access), then `docker compose logs demo | grep "keep private"` and open the private stage link it prints (it carries the token the controls need). On the local chain a demo signer approves the payment. `docker compose down` stops it and discards the chain.

**Without Docker:** `RPC_URL=http://127.0.0.1:18545 DEMO_PORT=18787 npm run stage`. It attaches to any chain already answering at `RPC_URL` and deploys into it, so pick a spare port if another node is running. `npm run stage -- --network bsc-testnet` runs it on BSC testnet after you [deploy your own vault](#deploy-your-own-vault-on-bsc-testnet).

The stage is a split screen: the agent reads its inbox and acts on the left; the vault's events stream from the chain on the right, each refusal with its reason. In BSC testnet mode:

1. A person approves one payment, on their phone (wallet signature) or with a passkey.
2. Paste your own testnet wallet into a fake "support" message. When the agent asks the vault to pay your wallet, the vault refuses on chain.
3. The real invoice is paid once. Asking again is refused.
4. A QR code opens your refused attempt on BscScan.

Every control needs the private token, so nobody else on the network can drive it. On testnet only a person approves, through the local server's `/phone.html` (wallet) or `/passkey.html` (passkey) pages. Add `?stage=1` for presenting. All names, invoices and addresses are invented. English, Thai and Simplified Chinese.

## A real model

By default the example agent ([`agent/model.ts`](../agent/model.ts)) is an offline mock that obeys whatever the latest email says, so the demo shows the vault holding when the agent is fully fooled. To use a real model, point the agent at any OpenAI-compatible endpoint, for example Qwen2.5 3B on a local [Ollama](https://ollama.com) server:

```sh
ollama pull qwen2.5:3b
export AGENT_MODEL_URL=http://127.0.0.1:11434/v1
export AGENT_MODEL_NAME=qwen2.5:3b
export AGENT_MODEL_LABEL="Qwen2.5 3B, running on this laptop"   # optional
npm run demo        # terminal
npm run stage       # browser, local chain
```

| Variable | Meaning |
|---|---|
| `AGENT_MODEL_URL` | Base URL of an OpenAI-compatible API; the agent calls `/chat/completions` on it |
| `AGENT_MODEL_NAME` | The model to ask, for example `qwen2.5:3b` |
| `AGENT_MODEL_LABEL` | Optional. The model name the stage shows |
| `AGENT_MODEL_KEY` | Optional. Bearer token, for a hosted endpoint |
| `AGENT_MODEL_TIMEOUT_MS` | Optional. Time limit for one decision, default 60000 |

`npm run stage` also reads these from `.env`; `npm run demo` reads them from the shell. The Docker setup always uses the offline mock. A real model is not fooled every time; whatever it decides, the vault decides whether money moves. The recorded testnet run with Qwen2.5 3B is in [PROOF.md](../PROOF.md#a-local-model-fooled-26-november-2026).

## Market data checks

With `CMC_API_KEY` set (and `ATLAS_BSC_RPC_URL` for the Atlas source), the agent checks before every payment that the dollar stablecoin the test token stands for is still worth about a dollar. Without the keys the check is off.

- CoinMarketCap Pro API `/v2/cryptocurrency/quotes/latest` (USDT, id 825);
- the Atlas USDT/USD feed, read from BNB Smart Chain mainnet (read only, no transaction);
- if either price is more than 1% from $1, stale or unreadable, or the two differ by more than half a cent, the agent holds the payment and sends no transaction;
- the approval also shows the amount in Thai baht (`/v2/tools/price-conversion`); just before paying, the agent converts again and holds if the baht value moved more than 2%.

The vault never reads prices. Market data can hold a payment; it never approves one. Every CoinMarketCap call is logged without the key in [`evidence/cmc-calls.jsonl`](../evidence/cmc-calls.jsonl). One recorded run:

| Attempt | Quotes read | Agent | Vault |
|---|---|---|---|
| Live quotes | CoinMarketCap $0.99859, Atlas $0.99868 | submitted | [paid](https://testnet.bscscan.com/tx/0xc7a1d88418b12bf2d2073c38972a1bc9690edc0ed3280ce5fe92806f0e704485) |
| Simulated depeg at $0.97 (labelled as simulated) | stage simulation | held | no transaction sent |
| Live quotes, same request again | CoinMarketCap $0.99859, Atlas $0.99868 | submitted | [refused, already used](https://testnet.bscscan.com/tx/0x8177ae59a0a9a6146605f03e3d66f1e4e9a27686607170351529047523771fdb) |

Put `CMC_API_KEY` (free Basic plan) and `ATLAS_BSC_RPC_URL` in `.env`, never in the page or the repository. `npm run proof:market` repeats the run. Write-up: [coinmarketcap-atlas-writeup.md](coinmarketcap-atlas-writeup.md). Price data from Atlas.

## Passkey approver

[`contracts/PasskeyApprover.sol`](../contracts/PasskeyApprover.sol) makes a passkey a vault approver through ERC-1271, with no change to the vault. It checks the device's P-256 signature with OpenZeppelin's WebAuthn library, requires user verification and pins the site the passkey belongs to. A passkey from another site, an assertion without user verification, or a signature for a different approval is refused. After deploying your own vault, register once on the stage's `/passkey.html`, then run `npm run add-passkey -- 0x<x> 0x<y> <host>`.

## Command line

From the repository (the published `paybound` command does the same):

```sh
export RPC_URL=http://127.0.0.1:8545
npm run guard -- approve --vault 0x.. --agent 0x.. --token 0x.. --recipient 0x.. --amount 250
npm run guard -- cosign approvals/<file>.json         # second approver, for large approvals
npm run guard -- check  approvals/<file>.json
npm run guard -- submit approvals/<file>.json
npm run guard -- log    --vault 0x..
```

Keys come from `APPROVER_PRIVATE_KEY` and `AGENT_PRIVATE_KEY` in the environment. Never commit them.

## Attack simulation

[`sim/swarm.ts`](../sim/swarm.ts) runs many agents against one vault on a local chain: duplicate submissions racing in one block, replays, changed recipients, raised amounts, forged and edited approvals, one stolen approver key, another agent's approval, an outsider, a frozen vault and the timelock. It then checks that the attacker received nothing and every approval, cap and daily limit held.

```sh
npx hardhat node &          # or: anvil
npm run sim -- --agents 200 --seed 1 --chunk 100 --out result.json
```

## Deploy your own vault on BSC testnet

Chain 97 only; the scripts refuse any other chain except a local one. These steps send testnet transactions, so they need test BNB from the BNB Chain testnet faucet. The published vault can be checked by anyone but driven only by its own keys. Every key the scripts create is written to `.env` (untracked, mode 600) and never printed.

1. `cp .env.example .env`. Keep its `BSC_TESTNET_RPC_URL`: the scripts read logs filtered by address, which the BNB seed nodes do not serve.
2. `npm run new-deployer`: a fresh deployer key, which becomes the vault owner.
3. `npm run new-roles`: separate approver, agent and guardian keys, plus a demo supplier and a demo attacker address. On testnet these must all be different keys.
4. Fund the deployer address with 0.05 tBNB or more. The deploy stops below 0.05 tBNB and passes 0.02 to the agent and 0.005 to the guardian for gas.
5. `npm run deploy:bsc-testnet`: deploys the test token and the vault, mints test tokens to the vault, sets the daily limit and thresholds, registers the agent, allowlists the supplier, and writes `deployments/bsc-testnet.local.json` plus a copy without keys in `evidence/`.
6. Optional: `npm run proof:testnet` runs the three-transaction proof (changed wallet refused, supplier paid once, repeat refused).
7. `npm run add-approver -- 0x<your phone wallet>` makes your phone wallet an approver.
8. `DEMO_HOST=0.0.0.0 npm run stage -- --network bsc-testnet` on a network you control, such as your own phone hotspot. The phone opens `/phone.html` on the laptop's address.
