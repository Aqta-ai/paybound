# SPDX-License-Identifier: Apache-2.0
"""paybound: command line for the Python client. Read-only: it never signs or sends."""
from __future__ import annotations

import argparse
import json
import os
import sys
from importlib.metadata import PackageNotFoundError, version

DESCRIPTION = (
    "Paybound: an AI agent can only pay what a person approved. "
    "BNB Smart Chain testnet (chain 97) and local chains only; testnet software, not audited."
)
EPILOG = (
    "Library: from paybound import new_approval, sign_approval, check_request, submit, read_log. "
    "Docs: https://github.com/Aqta-ai/paybound"
)


def _version() -> str:
    try:
        return version("paybound")
    except PackageNotFoundError:
        return "unknown"


def _plain(v: object) -> str:
    if isinstance(v, (bytes, bytearray)):
        return "0x" + bytes(v).hex()
    return str(v)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="paybound", description=DESCRIPTION, epilog=EPILOG)
    parser.add_argument("--version", action="version", version=f"paybound {_version()}")
    sub = parser.add_subparsers(dest="cmd")
    log = sub.add_parser("log", help="print every approval, payment and refusal event of a vault, as JSON lines")
    log.add_argument("--vault", required=True, help="vault address, 0x...")
    log.add_argument("--from-block", type=int, default=0, help="first block to read (default 0)")
    log.add_argument("--rpc", default=os.environ.get("RPC_URL", "http://127.0.0.1:8545"),
                     help="RPC URL of BNB testnet or a local chain (default: $RPC_URL or http://127.0.0.1:8545)")
    args = parser.parse_args(argv)
    if args.cmd != "log":
        parser.print_help()
        return 0

    from web3 import Web3
    from . import ALLOWED_CHAIN_IDS, read_log

    w3 = Web3(Web3.HTTPProvider(args.rpc))
    chain_id = w3.eth.chain_id
    if chain_id not in ALLOWED_CHAIN_IDS:
        print(f"paybound: chain {chain_id} is not supported; use BNB testnet (97) or a local chain", file=sys.stderr)
        return 2
    try:
        events = read_log(w3, args.vault, args.from_block)
    except Exception as exc:  # RPC limits differ: many public nodes cap the block range of a log query
        print(f"paybound: the RPC could not return the log ({exc}). Try a later --from-block or another RPC.", file=sys.stderr)
        return 1
    for ev in events:
        print(json.dumps(ev, default=_plain))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
