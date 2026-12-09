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
// submitted to the vault. The check itself runs inside the separate, optional
// @aqta/seal package and the Seal service, under their own terms: this file
// calls their public API and contains none of Seal's logic, and the Apache-2.0
// licence of this file grants nothing in Seal.
import { getAddress, isAddress, parseUnits, zeroAddress, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { assertAllowedChain, submit, type SignedApproval } from "./index.js";

/** The part of an `@aqta/seal` decision this tool reads. */
export type SealDecisionLike = {
  allowed: boolean;
  outcome: string;
  code: string;
  reason: string;
  actionId: string | null;
  record: object | null;
  args?: Readonly<Record<string, unknown>>;
  argsBound?: Readonly<Record<string, unknown>>;
  approval?: object | null;
};
/**
 * The part of an `@aqta/seal` SealClient this tool uses. The type is for
 * documentation: at run time the client must be an instance of SealClient from
 * the installed @aqta/seal, which verifies the signed record, and the decision is
 * checked again with its isAllowedFor, using the keys SealClient.trustOf reads
 * from the client's private fields, before anything is submitted.
 */
export type SealClientLike = {
  authorize(input: { tool: string; args: Record<string, string>; approval?: object | null; agent?: string; client?: string }): Promise<SealDecisionLike>;
  readonly trustedKeys?: readonly string[];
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
  /** Hosted with Seal: check with Seal before the vault and keep a signed record of each decision. */
  seal?: SealPaymentOptions;
};

export type PaymentToolResult = {
  status: "paid" | "queued" | "refused" | "invalid";
  reason: string;
  tx?: Hex;
  link?: string;
  /**
   * With `seal`: Seal's decision and its signed record, for refusals too. Keep
   * `record`, `args`, `argsBound` and `approval` together: with them a reviewer
   * can recompute the record's args_hash and check the approval.
   */
  seal?: { outcome: string; code: string; actionId: string | null; record: object | null; args?: Readonly<Record<string, unknown>>; argsBound?: Readonly<Record<string, unknown>>; approval?: object | null };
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
      "Pay a supplier from the payment vault. A payment a person approved goes through; anything else is refused on chain and the reason is returned.",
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

type SealModule = {
  SealClient: (abstract new (...args: never[]) => object) & { trustOf(client: object): { trustedKeys: readonly string[]; maxSkewSeconds: number } };
  isAllowedFor(decision: unknown, tool: string, args: Record<string, unknown>, trustedKeys: readonly string[], options?: { maxSkewSeconds?: number }): Promise<boolean>;
};
let sealModule: Promise<SealModule | null> | undefined;
/** Loads the installed @aqta/seal (an optional peer dependency) once. */
function loadSeal(): Promise<SealModule | null> {
  const name = "@aqta/seal"; // a variable, so TypeScript and bundlers do not require the optional package
  sealModule ??= import(name).then(
    (m: Partial<SealModule>) => (typeof m.SealClient === "function" && typeof m.SealClient.trustOf === "function" && typeof m.isAllowedFor === "function" ? (m as SealModule) : null),
    () => null,
  );
  return sealModule;
}

async function askSeal(seal: SealPaymentOptions, payment: Record<string, string>): Promise<SealDecisionLike> {
  const closed = (code: string, reason: string, decision?: SealDecisionLike): SealDecisionLike => ({ allowed: false, outcome: decision?.outcome ?? "UNAVAILABLE", code, reason, actionId: decision?.actionId ?? null, record: decision?.record ?? null });
  const mod = await loadSeal();
  if (!mod) return closed("SEAL_NOT_INSTALLED", "Install @aqta/seal to use the seal option; nothing was submitted.");
  if (!(seal.client instanceof mod.SealClient)) return closed("SEAL_CLIENT_REFUSED", "seal.client must be a SealClient from @aqta/seal; nothing was submitted.");
  const tool = seal.tool ?? "payments.transfer";
  let approval: object | null = null;
  try {
    approval = (await seal.approvalFor?.(payment)) ?? null;
  } catch {
    return closed("APPROVAL_LOOKUP_FAILED", "The Seal approval could not be looked up, so nothing was submitted.");
  }
  try {
    const decision = await seal.client.authorize({ tool, args: { ...payment }, approval, agent: seal.agent ?? "paybound-agent", client: "paybound" });
    if (!decision || typeof decision !== "object") return closed("SEAL_BAD_REPLY", "Seal gave no decision.");
    if (decision.allowed !== true) return decision;
    // Checked again here: a verified ALLOWED record from a trusted key, for exactly this tool and these values.
    // Keys and window come from the client's private fields (SealClient.trustOf), never from its getters.
    const trust = mod.SealClient.trustOf(seal.client);
    if (!(await mod.isAllowedFor(decision, tool, { ...payment }, trust.trustedKeys, { maxSkewSeconds: trust.maxSkewSeconds }))) return closed("SEAL_DECISION_MISMATCH", "The Seal decision did not check out for this payment; nothing was submitted.", decision);
    return decision;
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
    // The approval, the wallet and the client must all be on one chain before anyone is asked.
    const [walletChain, clientChain] = await Promise.all([opts.wallet.getChainId(), opts.client.getChainId()]);
    if (walletChain !== signed.chainId || clientChain !== signed.chainId) {
      return { status: "refused", reason: `chain mismatch: the approval is for chain ${signed.chainId}, the wallet is on ${walletChain} and the client reads ${clientChain}; nothing was submitted` };
    }
    let sealPart: PaymentToolResult["seal"];
    if (opts.seal) {
      const decision = await askSeal(opts.seal, sealPaymentValues({ chainId: signed.chainId, recipient, amount, token: signed.approval.token }));
      sealPart = {
        outcome: decision.outcome, code: decision.code, actionId: decision.actionId, record: decision.record,
        ...(decision.args ? { args: decision.args } : {}),
        ...(decision.argsBound ? { argsBound: decision.argsBound } : {}),
        ...(decision.approval !== undefined ? { approval: decision.approval } : {}),
      };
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
