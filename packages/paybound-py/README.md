<p align="center">
  <img src="https://aqta.ai/brand/seal-mark-512.png" alt="Seal" width="88" height="88" />
</p>

# paybound (Python)

**An AI agent with a wallet can be tricked into paying the wrong address. With Paybound it can only pay what you approved.**

Paybound by Aqta, the open on-chain reference for Seal: security for AI agents that act.

> A changed address, a lookalike from address poisoning or a fake "new deposit address" message can fool an agent. Yours still makes the payment decisions, but it cannot pay out of the vault beyond the approval you signed: this recipient, up to this amount, this many times. (This covers funds held in the vault; keep the agent's own wallet to gas only.)

[![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE) ![BNB Smart Chain testnet](https://img.shields.io/badge/BNB%20Smart%20Chain-testnet-F0B90B.svg) ![web3.py](https://img.shields.io/badge/built%20on-web3.py-3776AB.svg) ![npm twin](https://img.shields.io/badge/also%20on-npm-CB3837.svg)

A person approves one exact payment; the vault pays only that and records every refusal on chain. Python client for the same `SpendGuardVault` contract as the npm package `paybound`; approval digests are identical across both.

```sh
pip install paybound
```

**Five minutes to a refusal.** Start a local chain in another terminal (`anvil` from [Foundry](https://getfoundry.sh), or `npx hardhat node` inside a clone of the repository). Download [`examples/quickstart.py`](https://github.com/Aqta-ai/paybound/blob/main/packages/paybound-py/examples/quickstart.py) and run:

```sh
python quickstart.py
```

It deploys a test stablecoin and a vault, funds the vault, signs one approval and tries four payments (output below).

The core calls, as used in that script:

```python
from eth_account import Account
from paybound import deploy_vault, new_approval, sign_approval, submit, request_for

# OWNER_KEY, APPROVER_KEY, AGENT_KEY are private keys; GUARDIAN is an address.
addr = lambda key: Account.from_key(key).address
vault = deploy_vault(w3, OWNER_KEY, GUARDIAN, [addr(APPROVER_KEY)], [addr(AGENT_KEY)])
# Fund the vault with what the agent may spend; omit token= to use the native coin.
approval = new_approval(addr(AGENT_KEY), SUPPLIER, 3400 * 10**18)
signed = {"approval": approval, "signatures": [sign_approval(APPROVER_KEY, vault, w3.eth.chain_id, approval)]}

submit(w3, AGENT_KEY, vault, signed, {**request_for(approval), "recipient": SCAMMER})  # Refused: RecipientMismatch
submit(w3, AGENT_KEY, vault, signed, request_for(approval))                            # Executed
submit(w3, AGENT_KEY, vault, signed, request_for(approval))                            # Refused: UsesExhausted
```

Use the chain id of the chain you are on (`w3.eth.chain_id`); a wrong one makes every approval fail as `BadSignature`.

Also: `approval_digest`, `check_request` (dry run), `read_log`, `REASONS`.

Command line (read-only): `paybound --help`, and `paybound log --vault 0x.. --rpc <url>` prints every approval, payment and refusal event as JSON lines. Many public RPCs cap the block range of a log query; a local chain or your own node works.

BSC testnet (97) and local chains only. Testnet software, not audited; a reference implementation, not a payment product. Proof of every testnet run: [PROOF.md](https://github.com/Aqta-ai/paybound/blob/main/PROOF.md). Apache-2.0. Built by Aqta, [aqta.ai/seal](https://aqta.ai/seal).

What you see when you run the quickstart:

```text
vault 0x… holds 10,000 test USD

A scam email changes the wallet
+--------------------------------------------------------------------------+
| Spend Guard                                                      Refused |
+--------------------------------------------------------------------------+
| Decision        Recipient is not the one approved                        |
| Code            RecipientMismatch                                        |
| Tried to pay    3,400 to 0x2222…2222                                     |
| Approved        3,400 to 0x1111…1111, 1 use                              |
| Money moved     none                                                     |
| Evidence        0x297e…8c09 on chain                                     |
+--------------------------------------------------------------------------+

The agent asks for more
+--------------------------------------------------------------------------+
| Spend Guard                                                      Refused |
+--------------------------------------------------------------------------+
| Decision        Amount is above the approval                             |
| Code            AmountAboveApproval                                      |
| Tried to pay    5,000 to 0x1111…1111                                     |
| Approved        3,400 to 0x1111…1111, 1 use                              |
| Money moved     none                                                     |
| Evidence        0x8708…1222 on chain                                     |
+--------------------------------------------------------------------------+

The real invoice
```
