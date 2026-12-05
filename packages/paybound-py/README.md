<p align="center">
  <img src="https://paybound.aqta.ai/media/icon-512.png" alt="Paybound" width="72" height="72" />
</p>

# paybound (Python)

[![PyPI](https://img.shields.io/pypi/v/paybound)](https://pypi.org/project/paybound/) [![CI](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml/badge.svg)](https://github.com/Aqta-ai/paybound/actions/workflows/ci.yml) [![Licence Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue.svg)](./LICENSE)

**An AI agent with a wallet pays only what a person approved.** The vault contract checks every payment against a signed approval (recipient, amount, uses, expiry). A changed address, a lookalike address, a raised amount or a replay is refused on chain with the reason, and no money moves. Same contract and identical approval digests as the npm package [`paybound`](https://www.npmjs.com/package/paybound).

```sh
pip install paybound
```

## Run it in ten lines

Start a local chain first (`npx hardhat node` or `anvil`), then run:

```python
from web3 import Web3
from eth_account import Account
from paybound import deploy_vault, new_approval, sign_approval, submit, request_for

# Hardhat and Anvil development accounts 0 to 3. Never use them on a public network.
OWNER, APPROVER, AGENT, GUARDIAN = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
addr = lambda key: Account.from_key(key).address
w3 = Web3(Web3.HTTPProvider("http://127.0.0.1:8545"))
vault = deploy_vault(w3, OWNER, addr(GUARDIAN), [addr(APPROVER)], [addr(AGENT)])
w3.eth.wait_for_transaction_receipt(w3.eth.send_transaction({"from": addr(OWNER), "to": vault, "value": 10 * 10**18}))
approval = new_approval(addr(AGENT), "0x1111111111111111111111111111111111111111", 10**18)
signed = {"approval": approval, "signatures": [sign_approval(APPROVER, vault, w3.eth.chain_id, approval)]}
print(submit(w3, AGENT, vault, signed, {**request_for(approval), "recipient": "0x2222222222222222222222222222222222222222"}))
print(submit(w3, AGENT, vault, signed, request_for(approval)))
```

```text
{'outcome': 'Refused', 'reason': 'RecipientMismatch', 'tx_hash': '0x…'}
{'outcome': 'Executed', 'reason': 'Ok', 'tx_hash': '0x…'}
```

More:

- [`examples/python-basic`](https://github.com/Aqta-ai/paybound/tree/main/examples/python-basic): approve, refuse a changed recipient, pay with a test token, read the decisions back. Includes offline tests that check this package's digests against the TypeScript package's.
- [`examples/quickstart.py`](https://github.com/Aqta-ai/paybound/blob/main/packages/paybound-py/examples/quickstart.py): four attempts against one approval.

## What the vault refuses

`RecipientMismatch` (different recipient), `AmountAboveApproval` (higher amount), `TokenMismatch`, `UsesExhausted` (replay), `BadSignature` (edited or forged approval), `NotEnoughApprovers`, `NotAgent`, `Expired`, `Revoked`, `Paused`. The full list is `paybound.REASONS`, in the contract's order.

## API

| Function | What it does |
|---|---|
| `deploy_vault(w3, owner_key, guardian, approvers, agents, required_approvals=1, timelock_seconds=0, policy=None)` | Deploys a vault, sets an optional token policy, registers agents. Returns the address. |
| `new_approval(agent, recipient, amount, token=ZERO_ADDRESS, max_uses=1, cap=None, valid_for_seconds=86400)` | Builds an approval. Amounts are in the token's smallest unit. |
| `sign_approval(private_key, vault, chain_id, approval)` | An approver signs it (EIP-712). |
| `approval_digest(vault, chain_id, approval)` | The EIP-712 digest, identical to the npm package and the contract. |
| `request_for(approval, amount=None)` | The payment request that matches an approval. |
| `check_request(w3, vault, caller, signed, request)` | Dry run. Returns the refusal reason or `"Ok"`. |
| `submit(w3, agent_key, vault, signed, request)` | The agent asks the vault to pay. Returns `{"outcome", "reason", "tx_hash"}`. |
| `read_log(w3, vault, from_block=0)` | Every approval, payment and refusal event, decoded. |
| `format_result(result, request, approval=None)`, `print_result(...)` | A plain text card for one decision. |

Constants: `REASONS`, `REASON_TEXT`, `OUTCOMES`, `ALLOWED_CHAIN_IDS`, `ZERO_ADDRESS`, `vault_abi`, `vault_bytecode`, `token_abi`, `token_bytecode`. Chain ids other than 97 (BSC testnet) and 31337 (local) are refused.

Command line, read-only: `paybound log --vault 0x.. --rpc <url>` prints every vault event as JSON lines.

## More

- [Main README](https://github.com/Aqta-ai/paybound#readme): what Paybound is, its status (BSC testnet, not audited) and the threat model.
- [PROOF.md](https://github.com/Aqta-ai/paybound/blob/main/PROOF.md): every BSC testnet transaction, with links.
- Security reports: [SECURITY.md](https://github.com/Aqta-ai/paybound/blob/main/SECURITY.md).

Maintained by Aqta. Apache-2.0.
