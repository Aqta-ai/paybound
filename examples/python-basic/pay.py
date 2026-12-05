# SPDX-License-Identifier: Apache-2.0
"""A person approves one payment. The agent tries a changed recipient (refused on
chain, nothing moves), then pays the approved one. The vault log shows both.

    npx hardhat node            # or anvil; any local chain on :8545
    pip install -r requirements.txt
    python pay.py
"""
import os

from eth_account import Account
from web3 import Web3

from paybound import (deploy_vault, format_result, new_approval, read_log, request_for, sign_approval, submit,
                      token_abi, token_bytecode)

SUPPLIER = "0x1111111111111111111111111111111111111111"
CHANGED = "0x2222222222222222222222222222222222222222"
E = 10**18
# Well-known local development keys (Hardhat and Anvil accounts 0 to 3). Never use them on a public network.
OWNER, APPROVER, AGENT, GUARDIAN = (
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
)
addr = lambda key: Account.from_key(key).address


def send(w3: Web3, key: str, fn):
    acct = Account.from_key(key)
    tx = fn.build_transaction({"from": acct.address, "nonce": w3.eth.get_transaction_count(acct.address), "chainId": w3.eth.chain_id})
    return w3.eth.wait_for_transaction_receipt(w3.eth.send_raw_transaction(acct.sign_transaction(tx).raw_transaction))


def main() -> None:
    w3 = Web3(Web3.HTTPProvider(os.environ.get("RPC_URL", "http://127.0.0.1:8545")))

    # 1. Set up: a test stablecoin, a vault holding 10,000 of it, and one registered agent.
    token = send(w3, OWNER, w3.eth.contract(abi=token_abi, bytecode=token_bytecode).constructor()).contractAddress
    vault = deploy_vault(w3, OWNER, addr(GUARDIAN), [addr(APPROVER)], [addr(AGENT)])
    erc20 = w3.eth.contract(address=token, abi=token_abi)
    send(w3, OWNER, erc20.functions.mint(vault, 10_000 * E))
    print(f"vault {vault} holds 10,000 test tokens\n")

    # 2. A person approves one exact payment: 3,400 to the supplier, once.
    approval = new_approval(addr(AGENT), SUPPLIER, 3400 * E, token=token)
    signed = {"approval": approval, "signatures": [sign_approval(APPROVER, vault, w3.eth.chain_id, approval)]}

    # 3. The agent is told the supplier "changed bank details". The vault refuses.
    changed = {**request_for(approval), "recipient": CHANGED}
    print("Changed recipient")
    print(format_result(submit(w3, AGENT, vault, signed, changed), changed, approval))

    # 4. The approved payment goes through.
    print("\nApproved payment")
    print(format_result(submit(w3, AGENT, vault, signed, request_for(approval)), request_for(approval), approval))

    # 5. Anyone can read the decisions back from the chain.
    events = [e["event"] for e in read_log(w3, vault) if e["event"] in ("SpendRefused", "SpendExecuted")]
    bal = lambda who: erc20.functions.balanceOf(Web3.to_checksum_address(who)).call() // E
    print(f"\nOn chain: {', '.join(events)}")
    print(f"Supplier {bal(SUPPLIER)}, changed address {bal(CHANGED)}, vault {bal(vault)}")


if __name__ == "__main__":
    main()
