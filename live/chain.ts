// SPDX-License-Identifier: Apache-2.0
// The viem-backed payment chain and the read-only mainnet key probe used by live/run-once.ts.
// The vault transaction is signed locally and its hash computed before anything is broadcast,
// so the hash can be logged the moment it exists.
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  keccak256,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Chain,
  type Hex,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bsc, bscTestnet } from "viem/chains";
import { REASONS, requestFor, signApproval, sortSignatures, spendGuardVaultAbi } from "../sdk/index.js";
import type { ChainOutcome, MainnetState, PaymentChain, PaymentConfig } from "./run.js";

// One retry and a 15 second timeout: a slow testnet RPC must not eat the job's task timeout.
export const TESTNET_RETRIES = 1;
export const TESTNET_TIMEOUT_MS = 15_000;

type ChainConfig = Pick<PaymentConfig, "rpcUrl" | "vault" | "approverKey" | "agentKey">;

// opts exist for the local-chain test; production uses BSC testnet over HTTP.
export function connectPayment(cfg: ChainConfig, opts: { chain?: Chain; transport?: Transport } = {}): PaymentChain {
  const chain = opts.chain ?? bscTestnet;
  const transport = opts.transport ?? http(cfg.rpcUrl, { retryCount: TESTNET_RETRIES, timeout: TESTNET_TIMEOUT_MS });
  const client = createPublicClient({ chain, transport });
  const approverAcct = privateKeyToAccount(cfg.approverKey);
  const agentAcct = privateKeyToAccount(cfg.agentKey);
  const approver = createWalletClient({ chain, transport, account: approverAcct });
  const agent = createWalletClient({ chain, transport, account: agentAcct });
  return {
    chainId: () => client.getChainId(),
    gasBalance: (address: Address) => client.getBalance({ address }),
    signApproval: (approval) => signApproval(approver, cfg.vault, chain.id, approval),
    async prepare(signed) {
      if (signed.chainId !== chain.id) throw new Error(`approval is for chain ${signed.chainId}, not ${chain.id}`);
      if (signed.vault.toLowerCase() !== cfg.vault.toLowerCase()) throw new Error("approval is for a different vault");
      const data = encodeFunctionData({
        abi: spendGuardVaultAbi,
        functionName: "execute",
        args: [signed.approval, sortSignatures(signed.signatures), requestFor(signed.approval)],
      });
      const request = await agent.prepareTransactionRequest({ account: agentAcct, chain, to: cfg.vault, data });
      // EIP-155: the signature commits to this chain id, so the transaction cannot be replayed elsewhere.
      if (request.chainId !== chain.id) throw new Error("prepared transaction has the wrong chain id");
      const serialized = await agentAcct.signTransaction(request as Parameters<typeof agentAcct.signTransaction>[0]);
      const hash = keccak256(serialized);
      return {
        hash,
        async send() {
          const sent = await client.sendRawTransaction({ serializedTransaction: serialized });
          if (sent.toLowerCase() !== hash.toLowerCase()) throw new Error("node returned a different transaction hash");
        },
      };
    },
    async waitOutcome(hash: Hex, timeoutMs: number): Promise<ChainOutcome | null> {
      let receipt;
      try {
        receipt = await client.waitForTransactionReceipt({ hash, timeout: timeoutMs });
      } catch (e) {
        if (e instanceof WaitForTransactionReceiptTimeoutError) return null;
        throw e;
      }
      const block = receipt.blockNumber.toString();
      if (receipt.status !== "success") return { status: "reverted", block, event: null };
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== cfg.vault.toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: spendGuardVaultAbi, data: log.data, topics: log.topics });
          if (ev.eventName === "SpendExecuted") return { status: "success", block, event: { name: "SpendExecuted" } };
          if (ev.eventName === "SpendQueued") return { status: "success", block, event: { name: "SpendQueued" } };
          if (ev.eventName === "SpendRefused") {
            const code = REASONS[(ev.args as { reason: number }).reason] ?? "Unknown";
            return { status: "success", block, event: { name: "SpendRefused", reason: code } };
          }
        } catch {
          // not one of the vault's events
        }
      }
      return { status: "success", block, event: null };
    },
  };
}

// Read only, no account: what BNB Smart Chain mainnet knows about an address. Used at startup to
// refuse any key that has ever been used there.
export async function mainnetState(rpcUrl: string, address: Address): Promise<MainnetState> {
  const client = createPublicClient({ chain: bsc, transport: http(rpcUrl, { retryCount: 1, timeout: 8000 }) });
  const [chainId, nonce, balance] = await Promise.all([
    client.getChainId(),
    client.getTransactionCount({ address }),
    client.getBalance({ address }),
  ]);
  return { chainId, nonce, balance };
}
