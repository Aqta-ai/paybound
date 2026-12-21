# The vault

`SpendGuardVault` ([`contracts/SpendGuardVault.sol`](../contracts/SpendGuardVault.sol)) holds the funds. The agent holds a key that can only ask. A transfer leaves the vault only when it matches an approval a person signed, except owner withdrawals.

## What the vault checks

Every request is checked against the signed approval and against limits the owner sets for the whole vault. A request that fails any check is refused.

| Check | Set by | Refusal reason |
|---|---|---|
| Caller is a registered agent and the agent named in the approval | owner, approver | `NotAgent` |
| Signatures recover to current approvers, sorted, no repeats | approvers | `BadSignature` |
| M-of-N signatures for approvals whose cap is above the token's threshold, and for every approval when the token has no threshold | owner | `NotEnoughApprovers` |
| Not expired, not revoked, uses left | approver | `Expired`, `Revoked`, `UsesExhausted` |
| Same token and same recipient as approved | approver | `TokenMismatch`, `RecipientMismatch` |
| Recipient on the vault allowlist (when enabled) | owner | `RecipientNotAllowed` |
| Amount above zero, within the per-transfer maximum and the cumulative cap | approver | `ZeroAmount`, `AmountAboveApproval`, `CapExceeded` |
| Enough funds in the vault | owner | `InsufficientBalance` |
| Daily outflow per token, across all approvals | owner | `DailyLimitExceeded` |
| Vault not frozen | guardian freezes, owner unfreezes | `Paused` |

A lookalike address is a different address, so it is refused like any other (`test_refuses_lookalikeRecipient` in [`test/solidity/SpendGuardVault.t.sol`](../test/solidity/SpendGuardVault.t.sol)).

**Multi-approval threshold.** Assets with an unset or zero threshold require `requiredApprovals` signatures. A positive threshold permits one signature for caps at or below it. `type(uint256).max` permits one signature for every cap. Native BNB is configured like any token, with `address(0)`. Execution uses the policy in force when the agent submits, not when the approval was signed, so changing a threshold changes what existing approvals need. A transfer already queued stays releasable after the multi-approval threshold is tightened, because release does not check signatures again; the guardian or owner can cancel it during the delay. A zero daily limit or timelock threshold still means that limit is off. The owner cannot renounce ownership (`RenounceDisabled`), so the vault always has someone who can unfreeze and withdraw; hand it over with the two-step transfer instead.

Transfers above a per-token threshold are queued for a delay (up to 30 days) before they can be released. During the delay the guardian or owner can cancel; release checks the freeze, the allowlist and the daily limit again.

## Roles

- **Owner**: configuration and withdrawals. Should be a multisig or hardware wallet.
- **Approvers**: people who sign payment approvals. EOAs or ERC-1271 contract wallets, including a passkey through [`contracts/PasskeyApprover.sol`](../contracts/PasskeyApprover.sol).
- **Guardian**: can freeze the vault, cancel queued transfers, revoke approvals and disable an agent at once. Cannot unfreeze, move funds or change configuration.
- **Agent**: submits requests. Its key alone cannot move funds.

## Reading a decision on BscScan

A refusal is a successful transaction that emits `SpendRefused`, so BscScan shows "Success". Open the event log to see the reason. The reason is a number:

| Code | Reason | Code | Reason |
|---|---|---|---|
| 0 | Ok | 8 | TokenMismatch |
| 1 | Paused | 9 | RecipientMismatch |
| 2 | NotAgent | 10 | RecipientNotAllowed |
| 3 | BadSignature | 11 | ZeroAmount |
| 4 | NotEnoughApprovers | 12 | AmountAboveApproval |
| 5 | Expired | 13 | CapExceeded |
| 6 | Revoked | 14 | DailyLimitExceeded |
| 7 | UsesExhausted | 15 | InsufficientBalance |

`checkRequest` in the libraries is a free dry run (`eth_call` to `check`) that returns the reason a request would be refused before anything is sent. `readLog` and `paybound log` read the decisions back.

Some public RPCs prune older receipts; `https://data-seed-prebsc-1-s1.bnbchain.org:8545` returns them.

## What a decision costs

Gas used, read from the BSC testnet receipts of the 25 November 2026 proof run ([`evidence/wp2-core-proof-2026-11-25T07-48-29-448Z.json`](../evidence/wp2-core-proof-2026-11-25T07-48-29-448Z.json)), gas price 0.12 gwei:

| Decision | Gas used | Cost at 0.12 gwei |
|---|---|---|
| Refused: changed wallet (`RecipientMismatch`) | 60,239 | about 0.0000072 test BNB |
| Paid: the approved supplier | 174,197 | about 0.0000209 test BNB |
| Refused: same payment again (`UsesExhausted`) | 58,962 | about 0.0000071 test BNB |

The agent pays the gas for each of its requests, refusals included. Gas use varies with the vault's state, so treat these as measured examples. Mainnet gas prices differ.

## Alongside existing controls

| Existing control | What it does well | What the vault adds |
|---|---|---|
| Wallet daily limits | Caps how much can leave in a day | Every payment must fall within an approval a person signed: recipient, token, amount, uses and expiry. The vault keeps a daily limit per token as well. |
| Address allowlists | Money goes to listed addresses and nowhere else | A listed supplier still cannot be paid more than approved, or more times than approved. The vault has its own allowlist as a backstop. |
| Session keys | Give an agent a limited key for a time window | The agent's key cannot create approvals, so a stolen agent key moves nothing a person did not approve. Every refused request from the agent is recorded on chain with a reason code. |
| Multisig | Several people sign each transaction | People sign the approval once, before the agent acts, and the agent pays within it. Approvals above a threshold can need M of N approvers, and the vault owner should be a multisig. |

These controls work together; the vault does not replace them.

## Threat model

**It limits damage from:**

- a hijacked or prompt-injected agent: it can only send approved amounts to approved recipients;
- a stolen agent hot key: the thief can submit requests but cannot create approvals, so every drain attempt is refused and logged; the guardian can disable the key at once;
- a replayed approval: uses are counted on chain, and a signature covers this vault and chain only;
- one stolen approver key, for large approvals and for any asset without a policy: those need M signers.

**It does not protect against:**

- stolen owner keys, or stolen approver or guardian keys beyond the M-of-N threshold;
- people approving the wrong thing, including phishing of the approvers themselves;
- bugs in other contracts, including the token contract;
- an attacker able to recover elliptic-curve private keys, such as a large quantum computer: every key here is secp256k1 or P-256 (see [post-quantum.md](post-quantum.md));
- a request that matches its approval: an agent with a valid approval can pay that recipient, up to the approved amount, before the person intended, or in answer to a different request for the same recipient and amount;
- whether the invoice behind an approval is genuine.

**Other limits:**

- only requests from the registered agent are refused with a logged reason. A call from any other address reverts with no log, so outsiders cannot flood the decision log; some malformed or extreme inputs revert too;
- the two-approver rule is checked per approval and the timelock per transfer, not on a running total, so one approver key can still split a large amount into smaller approvals up to the daily limit. The recipient allowlist is the backstop;
- revoking an approval, or its expiry passing, does not cancel a transfer it has already queued; the guardian or owner cancels it during the delay;
- the owner can withdraw funds at any time. On the testnet deployment the owner is a single test key, one approver signature is enough, and the contract predates the fail-closed rule for unconfigured assets; a real deployment would use a multisig owner and two or more approvers;
- the daily limit counts UTC days of block time;
- a refusal event records the agent's request, not proof that a matching approval existed;
- a passkey signs a code for the approval. The approval page shows the details and the code, but the code comes from the same server, and the passkey prompt itself does not show the payment. The phone-wallet path shows the signed fields in the wallet itself.

Report a vulnerability: [SECURITY.md](../SECURITY.md).
