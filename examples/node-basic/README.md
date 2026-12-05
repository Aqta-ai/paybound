# node-basic

A person approves one payment of 3,400 test tokens. The agent first tries a changed recipient, which the vault refuses on chain with nothing moved, then pays the approved one.

```sh
npx hardhat node        # in another terminal, or: anvil
npm install
npm start
```

Set `RPC_URL` to use another local chain. Expected output (addresses and hashes vary):

```text
vault 0xe7f1725e7734ce288f8367e1bb143e90bb3f0512 holds 10,000 test tokens

Changed recipient
+--------------------------------------------------------------------------+
| Paybound                                                         Refused |
+--------------------------------------------------------------------------+
| Decision        Recipient is not the one approved                        |
| Code            RecipientMismatch                                        |
| Tried to pay    3,400 to 0x2222…2222                                     |
| Approved        3,400 to 0x1111…1111, 1 use                              |
| Money moved     none                                                     |
| Evidence        0xc763…6809 on chain                                     |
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
| Evidence        0xe490…c7b8 on chain                                     |
+--------------------------------------------------------------------------+

On chain: SpendRefused, SpendExecuted
Supplier 3400, changed address 0, vault 6600
```

`run()` in `pay.mjs` takes any viem clients, which is how `test/ts/examples.test.ts` runs it in CI.
