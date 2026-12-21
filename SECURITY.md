# Security

Paybound runs on BNB Smart Chain testnet (chain 97) and local chains, with a test token. The contracts have not had an external audit. Do not deploy them to mainnet or use them with real funds.

## Reporting a vulnerability

Email **security@aqta.ai** with:

- what you found;
- the steps, test or transaction that show it;
- the commit you tested.

Please do not open a public issue for a vulnerability.

## Scope

In scope: the contracts in `contracts/`, the SDK and CLI, the libraries in `packages/`, the demo server and the read-only API in `site/api/`.

Known limits are listed in the [threat model](docs/vault.md#threat-model) and are not new findings. Contract changes are listed in the [changelog](CHANGELOG.md); the vault deployed on BSC testnet can predate them. The test token mints to anyone by design.

## No bounty

There is no bug bounty for this repository, and no payment is offered for reports.
