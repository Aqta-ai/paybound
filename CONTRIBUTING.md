# Contributing

```sh
npm ci && npm run build && npm test
```

runs the Solidity and SDK tests, the same as CI. For the browser stage, see [docs/demos.md](docs/demos.md).

Help is welcome with: an example for your agent framework, new attack ideas for `sim/swarm.ts`, and native-speaker fixes for the Thai and Chinese stage text.

If you change the contract, add a test that fails without your change. Note user-facing changes in [CHANGELOG.md](CHANGELOG.md).

Security bugs go to security@aqta.ai, not to an issue (see [SECURITY.md](SECURITY.md)).

Apache-2.0.
