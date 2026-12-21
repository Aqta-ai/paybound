# Post-quantum readiness

**Status: nothing in this repository uses post-quantum signatures today.** With the approver
types this repository supplies (a wallet signing EIP-712, and `PasskeyApprover`), every signature
the vault checks, and every transaction that reaches it, uses classical elliptic-curve
cryptography. Through ERC-1271 a contract approver can run any verifier its author chooses; none
supplied here is post-quantum.
This page lists what signs what, what a large enough quantum computer would let an attacker do,
and what moving would involve. It is a readiness note, not a design: nothing below is built.

## What is signed today

| What | Signed with | Checked by |
|---|---|---|
| A person's approval | EIP-712 typed data, ECDSA over secp256k1, from the approver's wallet | The vault, on chain, through OpenZeppelin `SignatureChecker` |
| A person's approval, passkey path | WebAuthn assertion, ECDSA over P-256 (secp256r1) | `PasskeyApprover`, an ERC-1271 contract approver, on chain |
| The agent's request | An ordinary BSC transaction from the agent's secp256k1 key | The chain; the vault then checks `msg.sender` is the registered agent named in the approval |
| Owner and guardian actions (freeze, cancel, revoke, configure, withdraw) | Ordinary BSC transactions, secp256k1 | The chain; the vault checks the sender's role |
| The approval digest | keccak-256 over the EIP-712 encoding | The vault recomputes it |

The approval the person signs is this EIP-712 type, with the domain `SpendGuardVault`, version `1`,
the chain id and the vault's address:

```
Approval(address agent,address token,address recipient,uint256 maxAmount,uint256 cap,uint32 maxUses,uint64 expiry,bytes32 salt)
```

Signed records from Seal, if you use the optional hosted check, come from a separate service
outside this repository. Its published verifier documents the algorithms it checks.

## What a large quantum computer would change

Shor's algorithm, on a quantum computer far larger than any demonstrated, would recover an
elliptic-curve private key from its public key. On BSC, as on other EVM chains, the public key can
be recovered from any signature or transaction a key has made, so any approver, agent, owner or
guardian key that has signed once would be exposed. We make no estimate of when or whether such a
machine will exist.

If that happened:

- **Approvals could be forged.** An attacker holding an approver's recovered key could sign an
  approval for any recipient and amount, and the vault would accept the signature. Two-of-N
  approvals raise the work to two recovered keys, not to a different kind of problem.
- **Vault-wide limits help only while the keys behind them hold.** The recipient allowlist, daily
  limit, timelock and guardian freeze bound the damage of one forged approval, but the owner and
  guardian keys are secp256k1 too.
- **Old approvals stop telling genuine from forged.** A signature made before the break still
  verifies afterwards, and so would a forgery made afterwards and dated earlier. What still
  separates them is independent evidence of time, such as the block in which an approval was used.
- **The chain itself is affected in the same way.** Agent and admin transactions are authenticated
  by the chain's own account keys. Changing the vault alone would not protect funds held under
  classical account keys.

Hash functions are not the weak point here: keccak-256 digests keep a large margin against known
quantum attacks.

## What migration would involve

1. **Approver signatures, without changing the vault.** The vault already accepts contract
   approvers through ERC-1271; `PasskeyApprover` is the working example. An approver contract that
   verifies a post-quantum signature, for example ML-DSA (FIPS 204) or SLH-DSA (FIPS 205), would
   plug in the same way. Open questions: gas cost of verifying such a signature on chain without a
   precompile, and calldata size. Published sizes: an ML-DSA-44 signature is 2,420 bytes, ML-DSA-87
   is 4,627 bytes, SLH-DSA-SHA2-128s is 7,856 bytes, against 65 bytes for ECDSA today. Not built,
   not measured.
2. **Hybrid approvals.** A hybrid approval is accepted only when both a classical and a
   post-quantum signature over the same approval verify, so a break in one scheme alone does not
   forge it. Where it could fit: the approver interface above, and the approval file the person
   signs off chain. The design is not settled.
3. **Off-chain approval records.** The approval file (`approvals/*.json`, see the command line in
   [QUICKSTART.md](QUICKSTART.md)) could carry a post-quantum signature next to the EIP-712 one,
   checkable offline later. That would strengthen the record, not the enforcement: the vault would
   still decide on the classical signature until step 1 exists.
4. **Agent and admin keys.** These sign chain transactions, so they move when the chain's account
   model supports post-quantum signatures, for example through smart accounts that verify them.
   That is outside this repository.
5. **A new approval format means a new vault.** Changing the signed type or the domain version
   produces different digests; approvals for the old vault are refused by a new one, as the
   cross-vault test (`test_refuses_approvalSignedForAnotherVault`) shows today.

## What this page does not claim

The vault is not quantum-safe, quantum-resistant or post-quantum today, and adding a post-quantum
approver would not make a deployment post-quantum while its owner, guardian, agent and chain
account keys stay classical. The contracts are not audited, and run on BSC testnet (chain 97) only.
