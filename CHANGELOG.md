# Changelog

Dates are UTC. Package versions are the ones published to npm and PyPI; the contract has one deployment on BSC testnet. Repository tags are not yet created.

## Unreleased

- README rewritten around a live check, install and evidence; demos, vault checks and the threat model moved to [docs/demos.md](docs/demos.md) and [docs/vault.md](docs/vault.md).
- This changelog.
- Vault (21 Dec, contract change, not yet deployed): Assets with an unset or zero threshold require `requiredApprovals` signatures. A positive threshold permits one signature for caps at or below it. `type(uint256).max` permits one signature for every cap. Execution uses the current policy. `renounceOwnership` reverts with `RenounceDisabled`. The vault deployed on BSC testnet predates this change.
- `npm run quickstart:check` (22 Dec): runs the README and [docs/QUICKSTART.md](docs/QUICKSTART.md) path end to end on a local Hardhat chain and fails if any step's output differs from the docs or the whole path takes over 5 minutes. Runs in CI on a fresh copy of the commit. `--here` checks the current checkout instead; either way the approval and deployment manifest go to a temp folder, not the checkout. `scripts/deploy.ts` reads `PAYBOUND_DEPLOY_MANIFEST` on a local chain only.
- [docs/post-quantum.md](docs/post-quantum.md) (22 Dec): what signs what today, what a quantum attacker could forge, and what moving would involve. Nothing post-quantum is built.
- Source for an hourly Atlas price live run in `live/` (6 Dec). Not running yet.
- Python `paybound` 0.1.1 in source (2 Dec): the `paybound` command with `--help`, `--version` and a read-only `log`. Not yet on PyPI.

## Site

- 2 Dec 2026: the site moved to [paybound.aqta.ai](https://paybound.aqta.ai). Deploy a test vault, approve a payment and watch a vault from a browser wallet; self-hosted viem bundle.
- 29 Nov 2026: the check API fails closed on unexpected input; security headers.
- 27 Nov 2026: read-only vault explorer with record checks; "Try to break it" check against the deployed vault; test approval renewed to 25 Feb 2027.

## npm `paybound`

- **0.1.5**: the optional Seal step now uses the published package name `aqta-seal` (0.1.4 referred to `@aqta/seal`, which was never published, so its Seal step could not load). No other change.
- **0.1.4** (published 9 Dec 2026): hosted with Seal. `paymentTool` takes an optional `seal` option: each payment is checked by Seal (`aqta-seal`, optional peer dependency) before the vault is asked, nothing is submitted unless Seal allows it, and the result carries Seal's signed record with the arguments and approval it covers, refusals included. `seal.client` must be a `SealClient` from `aqta-seal`, and the decision is checked again with its `isAllowedFor`, using the keys and time window `SealClient.trustOf` reads from the client's private fields, before submitting. A retry Seal answers with its earlier decision (`SEAL_ALREADY_DECIDED`) submits nothing. The package ships a NOTICE. New `sealPaymentValues` (tested equal to `paymentValues` in `@aqta/seal/wallet`). The chain guard now covers `signApproval`, `checkRequest`, `submit` and `readLog` as well as `deployVault`, the CLI and `paymentTool`; `submit` refuses a wallet and client on different chains, and `paymentTool` refuses an approval for another chain before Seal is asked. New `assertClientChain`. Requires Node.js 22. The bundled quickstart derives the development keys from the public mnemonic. No change to the vault or the approval format.
- **0.1.3** (2 Dec 2026): package homepage set to paybound.aqta.ai.
- **0.1.2** (2 Dec 2026): README and package metadata.
- **0.1.1** (28 Nov 2026): the `paybound` command installs, and `--help` works without a chain.
- **0.1.0** (28 Nov 2026): `deployVault`, `newApproval`, `signApproval`, `checkRequest`, `submit`, `readLog`, the `pay_invoice` agent tool and a bundled quickstart.

## PyPI `paybound`

- **0.1.0** (27 Nov 2026): the same approval format and calls in Python (web3.py). Approvals signed here verify in the npm library and the reverse.

## MCP server, from source

- 27 Nov 2026: `packages/paybound-mcp`, three read-only tools: check a payment against the vault, list its decisions, verify a record. Not published to npm.

## Contract and testnet runs

- 27 Nov 2026: four-attack run, Phantom approval run and signed records for all ten decisions. See [PROOF.md](PROOF.md).
- 26 Nov 2026: a local model (Qwen2.5 3B) fooled into paying a new wallet; the vault refused.
- 25 Nov 2026: `SpendGuardVault` and the test token deployed to BSC testnet at [`0x190d9e1a4d9193371aa7b884db61bd93e71ae146`](https://testnet.bscscan.com/address/0x190d9e1a4d9193371aa7b884db61bd93e71ae146); core proof (changed wallet refused, supplier paid once, repeat refused); market price check run with CoinMarketCap and Atlas.
- Before 25 Nov 2026: the vault contract, its Solidity unit, attack, fuzz and invariant tests, the TypeScript SDK, the CLI and the attack simulation. Dated list: [PRIOR-WORK.md](PRIOR-WORK.md).
