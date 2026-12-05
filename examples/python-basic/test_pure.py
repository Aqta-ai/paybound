# SPDX-License-Identifier: Apache-2.0
"""Offline checks of the Python SDK's pure functions: no chain, no keys, no network.

    pip install -r requirements.txt
    python -m unittest test_pure.py

digest-vector.json is shared with test/ts/examples.test.ts, so a passing run here and
there means the Python and TypeScript SDKs sign the same approval bytes.
"""
import json
import pathlib
import unittest

from paybound import ALLOWED_CHAIN_IDS, REASONS, approval_digest, new_approval, request_for

V = json.loads((pathlib.Path(__file__).parent / "digest-vector.json").read_text())


def vector_approval():
    a, i = V["approval"], V["inputs"]
    return new_approval(a["agent"], a["recipient"], int(i["amount"]), token=a["token"], max_uses=i["maxUses"],
                        valid_for_seconds=i["validForSeconds"], salt=a["salt"], now=i["now"])


class PureFunctions(unittest.TestCase):
    def test_new_approval_matches_vector(self):
        a = vector_approval()
        self.assertEqual(a["cap"], int(V["approval"]["cap"]))
        self.assertEqual(a["expiry"], int(V["approval"]["expiry"]))
        self.assertEqual(a["maxUses"], 2)

    def test_digest_matches_typescript(self):
        a = vector_approval()
        self.assertEqual(approval_digest(V["vault"], 31337, a), V["digest"]["31337"])
        self.assertEqual(approval_digest(V["vault"], 97, a), V["digest"]["97"])

    def test_digest_binds_the_recipient(self):
        a = vector_approval()
        changed = {**a, "recipient": "0x2222222222222222222222222222222222222222"}
        self.assertNotEqual(approval_digest(V["vault"], 31337, changed), V["digest"]["31337"])

    def test_request_for(self):
        a = vector_approval()
        self.assertEqual(request_for(a), {"token": a["token"], "recipient": a["recipient"], "amount": a["maxAmount"]})
        self.assertEqual(request_for(a, 5)["amount"], 5)

    def test_reasons_and_chains(self):
        self.assertEqual(REASONS, V["reasons"])
        self.assertEqual(ALLOWED_CHAIN_IDS, {97, 31337})


if __name__ == "__main__":
    unittest.main()
