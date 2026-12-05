# Examples

Small projects that use the published packages against a local chain. No testnet, no keys beyond the public Hardhat and Anvil development accounts.

| Example | Shows | Checked by |
|---|---|---|
| [`node-basic`](node-basic) | Approve one payment, refuse a changed recipient, pay, read the decisions back from the chain | `test/ts/examples.test.ts` |
| [`agent-tool`](agent-tool) | A `pay_invoice` tool for a function-calling model: the fooled call is refused, the approved one pays once | `test/ts/examples.test.ts` |
| [`python-basic`](python-basic) | The node-basic flow in Python, plus offline tests of the pure functions | `test_pure.py` |

Every example needs a local chain on port 8545:

```sh
npx hardhat node        # from a clone of this repository, or: anvil
```

In CI, `npm test` runs the two Node examples against an in-process Hardhat chain, with `paybound` resolved to this repository's package source. The digest vector in `python-basic/digest-vector.json` is checked by both the TypeScript test and `test_pure.py`, so the two packages must sign the same bytes.
