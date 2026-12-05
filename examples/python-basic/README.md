# python-basic

The node-basic flow in Python: a person approves one payment of 3,400 test tokens, the agent tries a changed recipient (refused on chain, nothing moves), then pays the approved one.

```sh
npx hardhat node        # in another terminal, or: anvil
pip install -r requirements.txt
python pay.py
```

`requirements.txt` installs the package from this repository. Outside a clone, `pip install paybound` has the same functions.

Expected output (hashes vary):

```text
vault 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512 holds 10,000 test tokens

Changed recipient
+--------------------------------------------------------------------------+
| Paybound                                                         Refused |
+--------------------------------------------------------------------------+
| Decision        Recipient is not the one approved                        |
| Code            RecipientMismatch                                        |
| Tried to pay    3,400 to 0x2222…2222                                     |
| Approved        3,400 to 0x1111…1111, 1 use                              |
| Money moved     none                                                     |
| Evidence        0xabbf…8b45 on chain                                     |
+--------------------------------------------------------------------------+

Approved payment
+--------------------------------------------------------------------------+
| Paybound                                                            Paid |
+--------------------------------------------------------------------------+
| Decision        Matches the approval                                     |
| Code            Ok                                                       |
| Paid            3,400 to 0x1111…1111                                     |
| Approved        3,400 to 0x1111…1111, 1 use                              |
| Money moved     3,400                                                    |
| Evidence        0x07e8…8c48 on chain                                     |
+--------------------------------------------------------------------------+

On chain: SpendRefused, SpendExecuted
Supplier 3400, changed address 0, vault 6600
```

## Offline tests

No chain needed:

```sh
python -m unittest test_pure.py
```

They check `new_approval`, `request_for`, `REASONS` and `approval_digest` against `digest-vector.json`. `test/ts/examples.test.ts` checks the TypeScript package against the same file, so a pass on both sides means the two packages sign the same approval bytes.
