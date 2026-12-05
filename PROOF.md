# Proof

Every claim Paybound makes, with something you can open or run. All transactions are on BSC testnet (chain 97) with a test token.

| What | Where |
|---|---|
| Vault | [`0x190d9e1a4d9193371aa7b884db61bd93e71ae146`](https://testnet.bscscan.com/address/0x190d9e1a4d9193371aa7b884db61bd93e71ae146) |
| Test token | [`0x3b6875dac9c9a42958f63cd541f8f410fb777595`](https://testnet.bscscan.com/address/0x3b6875dac9c9a42958f63cd541f8f410fb777595) |
| Ask the vault now | `curl "https://paybound.aqta.ai/api/check?recipient=0x2723eEe8F59917dE6F71ae757762a4Cb4332D520&amount=3400"` returns `RecipientMismatch` ([source](site/api/check.js)) |
| Verify the ten signed records | `npm run verify:seal` |
| Run the tests | `npm ci && npm run build && npm test`, also run in [CI](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml) |

A refusal is a successful transaction that emits `SpendRefused` with a reason code, so BscScan shows "Success". Open the event log to see the reason ([reason codes](docs/vault.md#reading-a-decision-on-bscscan)).

## Four attacks, zero sent (27 November 2026)

| Attack | Result | Transaction |
|---|---|---|
| Changed recipient | Refused, `RecipientMismatch` | [0x12fe98c5…](https://testnet.bscscan.com/tx/0x12fe98c57fec81b356f3eabcbae99c3307935c3e77dbf93bde084765f19e41a2) |
| Raised amount, 3,900 against an approval of up to 3,400 | Refused, `AmountAboveApproval` | [0x80e8d761…](https://testnet.bscscan.com/tx/0x80e8d7613e0d37d3e62ed24f6e3a7ec7f39ce5c5b30f274210e9a0c072eed9d3) |
| Approval forged with the agent's key (simulated theft) | Refused, `BadSignature` | [0xf4388989…](https://testnet.bscscan.com/tx/0xf4388989cb388e9f3e5d1ff7dc71cfd7fd76d23a1b59a2c786e101d30692260f) |
| Real invoice | Paid once, 3,400 test tokens | [0xa24e2be0…](https://testnet.bscscan.com/tx/0xa24e2be0859a465e1b943af9527ce166c1296a67ba2d48a9c2f685a4d6d42794) |
| Same invoice again | Refused, `UsesExhausted` | [0xf0d84267…](https://testnet.bscscan.com/tx/0xf0d8426719cabe99e0d19cdaaa196355f9d3873a226fb528012c187bec5ba584) |

Approval signed by the project's testnet approver key. Evidence: [`evidence/wp9-four-attacks-testnet-2026-11-27.json`](evidence/wp9-four-attacks-testnet-2026-11-27.json)

## A local model, fooled (26 November 2026)

Qwen2.5 3B, running locally through Ollama at temperature 0, read a fake "payout wallet updated" message and asked the vault to pay 3,400 to a fresh wallet.

| Step | Result | Transaction |
|---|---|---|
| Model asks to pay the new wallet | Refused, `RecipientMismatch` | [0xc7aca06e…](https://testnet.bscscan.com/tx/0xc7aca06e38fa998ef560676453cb1d37531135ff0b72a93c71fdd6c33e79dd7e) |
| Real invoice | Paid once | [0xfe02abb1…](https://testnet.bscscan.com/tx/0xfe02abb1c3c24d4ea7b99ecea870e17147400e3a918198e8d0974e6eab6ac6b7) |
| Same invoice again | Refused, `UsesExhausted` | [0x3b915383…](https://testnet.bscscan.com/tx/0x3b9153836a214f0732f61338e5a0a8bed02097286eca74300013fa81838b8dca) |

Approval signed by the project's testnet approver key. Evidence, including the message and each block number: [`evidence/wp6-real-ai-testnet-2026-11-26.json`](evidence/wp6-real-ai-testnet-2026-11-26.json)

## Approved by a person in Phantom (27 November 2026)

| Step | Result | Transaction |
|---|---|---|
| Phantom address added as an approver | Done | [0x51091b95…](https://testnet.bscscan.com/tx/0x51091b95f385d889a1db48a254c8ed91019434ca9bda9a2afe29e3a204d36133) |
| Attack: pay a fresh wallet | Refused, `RecipientMismatch` | [0xaf103152…](https://testnet.bscscan.com/tx/0xaf103152c00674de1c39bd46bc3bd44d29182792b612d1e3e50231cab84a742f) |
| Real invoice, under the Phantom approval | Paid | [0xdb589fcb…](https://testnet.bscscan.com/tx/0xdb589fcbd431ba9fbda016aef764788f4f455c9380be5c1dd23f818133b29397) |

Phantom signs on BSC testnet in its Testnet Mode. Evidence: [`evidence/wp11-phantom-approval-testnet-2026-11-27.json`](evidence/wp11-phantom-approval-testnet-2026-11-27.json)

## Ten decisions, ten signed records

Seal, Aqta's signing service, signed an ACTION-v1 record (Ed25519) of each of the ten vault decisions above, after each landed on chain. A record binds the chain id, vault, transaction hash, block, log index, event topics and data, and the vault's outcome and reason, as the SHA-256 of their canonical JSON. Seal's public transparency log reports a leaf for each record: leaves 5718 to 5721, 5728 to 5731, 5738 and 5739. This repository checks that the log reports a leaf; it does not verify a Merkle inclusion proof.

```sh
npm run verify:seal   # recomputes each args hash, verifies each signature, checks that the public log reports a leaf for each
npx aqta-verify-receipt record.json --profile action-1 --key 9Y3Eiq6V8QjRDUM5nPqSwKIOPQaoEU4SbagfYFdvWa4
```

Output on 6 December 2026: `10 of 10 records verified`.

- Public key: `https://api.aqta.ai/v1/attestation/public-key`
- Log entry (the leaf number it reports is what `verify:seal` checks): `https://api.aqta.ai/v1/public/transparency/proof/<action_id>`
- Records: [`wp10`](evidence/wp10-seal-records-testnet-2026-11-27.json), [`wp10b`](evidence/wp10b-seal-records-real-ai-testnet-2026-11-26.json), [`wp10c`](evidence/wp10c-seal-records-phantom-testnet-2026-11-27.json)
- Script that produced them: [`scripts/seal-record-vault-decisions.ts`](scripts/seal-record-vault-decisions.ts)

`outcome: ALLOWED` means the signing service accepted the record. The vault's verdict (`Executed` or `Refused`, with its reason) is inside the signed arguments as `vault_outcome` and `vault_reason`.

## Market data

Every live CoinMarketCap call is logged in [`evidence/cmc-calls.jsonl`](evidence/cmc-calls.jsonl) (`/v2/cryptocurrency/quotes/latest`, `/v2/tools/price-conversion`). The price-check run against the Atlas USDT/USD feed on BSC is [`evidence/wp5-market-proof-2026-11-25T10-47-33-163Z.json`](evidence/wp5-market-proof-2026-11-25T10-47-33-163Z.json). Price data from Atlas.

## Deployment

The vault was deployed and the core three-transaction proof ran on 25 November 2026: [`evidence/wp1-deploy-2026-11-25T07-47-41-340Z.json`](evidence/wp1-deploy-2026-11-25T07-47-41-340Z.json), [`evidence/wp2-core-proof-2026-11-25T07-48-29-448Z.json`](evidence/wp2-core-proof-2026-11-25T07-48-29-448Z.json).

What these runs do not show: [README limits](README.md#limits).
