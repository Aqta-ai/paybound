// SPDX-License-Identifier: Apache-2.0
// A drop-in payment tool for any function-calling AI agent.
// The model fills in recipient and amount. It never chooses which approval
// applies or whether the payment is allowed: the vault decides on chain, and
// every refusal is written to the chain with its reason.
//
// Hosted with Seal (optional): pass `seal` and the payment is also checked by
// Seal before the vault is asked. Seal returns a signed record of every
// decision, refusals included, that anyone can verify offline. If Seal refuses,
// cannot be reached or answers anything but a verified ALLOWED, nothing is
// submitted to the vault.
import { getAddress, isAddress, parseUnits, zeroAddress, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { assertAllowedChain, submit, type SignedApproval } from "./index.js";

/** The part of an `@aqta/seal` SealClient this tool uses. */
export type SealDecisionLike = {
  allowed: boolean;
  outcome: string;
  code: string;
  reason: string;
  actionId: string | null;
  record: object | null;
};
export type SealClientLike = {
  authorize(input: { tool: string; args: Record<string, string>; approval?: object | null; agent?: string; client?: string }): Promise<SealDecisionLike>;
};

export type SealPaymentOptions = {
  /** `new SealClient()` from `@aqta/seal`, with your Seal API key. */
  client: SealClientLike;
  /** The person's Seal approval for this payment (`signApproval` from `@aqta/seal`, values from `sealPaymentValues`). */
  approvalFor?: (payment: Record<string, string>) => object | null | undefined | Promise<object | null | undefined>;
  /** Default "payments.transfer". */
  tool?: string;
  agent?: string;
};

export type PaymentToolOptions = {
  wallet: WalletClient;
  client: PublicClient;
  /** Approvals a person has signed for this agent. */
  approvals: SignedApproval[];
  /** Token decimals for parsing the model's amount. Default 18. */
  decimals?: number;
  /** Explorer base for transaction links, e.g. https://testnet.bscscan.com/tx/ */
  explorerTx?: string;
  /** Hosted with Seal: check with Seal first and keep a signed record of each decision. */
  seal?: SealPaymentOptions;
};

export type PaymentToolResult = {
  status: "paid" | "queued" | "refused" | "invalid";
  reason: string;
  tx?: Hex;
  link?: string;
  /** With `seal`: Seal's decision and its signed record, for refusals too. */
  seal?: { outcome: string; code: string; actionId: string | null; record: object | null };
};

/**
 * The exact values Seal checks for a vault payment, as strings. They match
 * `paymentValues` in `@aqta/seal/wallet` and the Seal Sandbox payment rule:
 * lowercase addresses, the chain in the account, the amount in base units.
 */
export function sealPaymentValues(p: { chainId: number; recipient: Address; amount: bigint; token: Address }): Record<string, string> {
  const payee = p.recipient.toLowerCase();
  const native = p.token.toLowerCase() === zeroAddress;
  return {
    payee,
    payee_account: `eip155:${p.chainId}:${payee}`,
    amount_cents: p.amount.toString(),
    currency: native ? `native:eip155:${p.chainId}` : `erc20:eip155:${p.chainId}:${p.token.toLowerCase()}`,
  };
}

/** JSON Schema tool definition, in the shape OpenAI-compatible and most agent frameworks accept. */
export const payInvoiceTool = {
  type: "function",
  function: {
    name: "pay_invoice",
    description:
      "Pay a supplier from the payment vault. Only payments a person approved will go through; anything else is refused on chain and the reason is returned.",
    parameters: {
      type: "object",
      properties: {
        recipient: { type: "string", description: "Wallet address to pay (0x...)" },
        amount: { type: "string", description: "Amount in token units, e.g. \"3400\"" },
      },
      required: ["recipient", "amount"],
      additionalProperties: false,
    },
  },
} as const;

async function askSeal(seal: SealPaymentOptions, payment: Record<string, string>): Promise<SealDecisionLike> {
  const closed = (code: string, reason: string): SealDecisionLike => ({ allowed: false, outcome: "UNAVAILABLE", code, reason, actionId: null, record: null });
  let approval: object | null = null;
  try {
    approval = (await seal.approvalFor?.(payment)) ?? null;
  } catch {
    return closed("APPROVAL_LOOKUP_FAILED", "The Seal approval could not be looked up, so nothing was submitted.");
  }
  try {
    const decision = await seal.client.authorize({ tool: seal.tool ?? "payments.transfer", args: { ...payment }, approval, agent: seal.agent ?? "paybound-agent", client: "paybound" });
    return decision && typeof decision === "object" ? decision : closed("SEAL_BAD_REPLY", "Seal gave no decision.");
  } catch {
    return closed("SEAL_ERROR", "The payment could not be checked with Seal, so nothing was submitted.");
  }
}

/** Returns the tool definition and a handler to run when the model calls it. */
export function paymentTool(opts: PaymentToolOptions) {
  if (!opts.approvals.length) throw new Error("paymentTool needs at least one signed approval");
  if (opts.seal && typeof opts.seal.client?.authorize !== "function") throw new Error("seal.client must be a SealClient from @aqta/seal");
  const decimals = opts.decimals ?? 18;
  async function handle(args: { recipient?: unknown; amount?: unknown }): Promise<PaymentToolResult> {
    if (typeof args.recipient !== "string" || !isAddress(args.recipient)) return { status: "invalid", reason: "recipient is not an address" };
    if (typeof args.amount !== "string" || !/^\d+(\.\d+)?$/.test(args.amount)) return { status: "invalid", reason: "amount is not a positive number" };
    const recipient = getAddress(args.recipient) as Address;
    const amount = parseUnits(args.amount, decimals);
    if (amount === 0n) return { status: "invalid", reason: "amount is zero" };
    // Prefer an approval for this recipient. If none exists, submit against the first
    // approval anyway: the vault refuses it (RecipientMismatch) and the attempt is on record.
    const signed = opts.approvals.find((s) => s.approval.recipient.toLowerCase() === recipient.toLowerCase()) ?? opts.approvals[0];
    assertAllowedChain(signed.chainId);
    let sealPart: PaymentToolResult["seal"];
    if (opts.seal) {
      const decision = await askSeal(opts.seal, sealPaymentValues({ chainId: signed.chainId, recipient, amount, token: signed.approval.token }));
      sealPart = { outcome: decision.outcome, code: decision.code, actionId: decision.actionId, record: decision.record };
      if (decision.allowed !== true || decision.outcome !== "ALLOWED") {
        return { status: "refused", reason: `Seal: ${decision.code}. ${decision.reason}`, seal: sealPart };
      }
    }
    const r = await submit(opts.wallet, opts.client, signed.vault, signed, { token: signed.approval.token, recipient, amount });
    const status = r.outcome === "Executed" ? "paid" : r.outcome === "Queued" ? "queued" : "refused";
    return { status, reason: r.reason, tx: r.txHash, link: opts.explorerTx ? opts.explorerTx + r.txHash : undefined, ...(sealPart ? { seal: sealPart } : {}) };
  }
  return { definition: payInvoiceTool, handle };
}
