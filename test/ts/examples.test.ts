// SPDX-License-Identifier: Apache-2.0
// Runs the projects in examples/ against an in-process Hardhat chain, so CI proves
// they work. The examples import "paybound" as a user would; here that name resolves
// to this repository's package source (packages/paybound/src), not the npm copy.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { network } from "hardhat";
import { parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { approvalDigest, newApproval, REASONS } from "../../sdk/index.js";

const root = new URL("../../", import.meta.url);
const examples = new URL("examples/", root).href;
const pkg = new URL("packages/paybound/src/index.ts", root).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "paybound" && context.parentURL?.startsWith(examples)) return { url: pkg, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const load = (path: string) => import(new URL(path, examples).href);

async function wallets() {
  const { viem } = await network.create();
  const client = await viem.getPublicClient();
  const [owner, approver, agent, guardian] = await viem.getWalletClients();
  return { client, owner, approver, agent, guardian, print: () => {} };
}

describe("examples/node-basic", () => {
  it("refuses a changed recipient, pays the approved one, and logs both", async () => {
    const { run } = await load("node-basic/pay.mjs");
    const r = await run(await wallets());
    assert.equal(r.refused.outcome, "Refused");
    assert.equal(r.refused.reason, "RecipientMismatch");
    assert.equal(r.paid.outcome, "Executed");
    assert.deepEqual(r.log.map((e: { event: string }) => e.event), ["SpendRefused", "SpendExecuted"]);
    assert.equal(r.balances.changed, 0n);
    assert.equal(r.balances.supplier, parseUnits("3400", 18));
    assert.equal(r.balances.vault, parseUnits("6600", 18));
  });
});

describe("examples/agent-tool", () => {
  it("a fooled model's call is refused; the approved call pays once", async () => {
    const { run } = await load("agent-tool/tool.mjs");
    const r = await run(await wallets());
    assert.equal(r.tool.definition.function.name, "pay_invoice");
    assert.deepEqual(
      r.results.map((x: { status: string; reason: string }) => [x.status, x.reason]),
      [["refused", "RecipientMismatch"], ["paid", "Ok"], ["refused", "UsesExhausted"]],
    );
  });
});

describe("examples/python-basic/digest-vector.json", () => {
  // test_pure.py checks the Python SDK against the same file.
  const v = JSON.parse(readFileSync(fileURLToPath(new URL("python-basic/digest-vector.json", examples)), "utf8"));
  const approval = newApproval({
    agent: v.approval.agent as Address,
    token: v.approval.token as Address,
    recipient: v.approval.recipient as Address,
    amount: BigInt(v.inputs.amount),
    maxUses: v.inputs.maxUses,
    validForSeconds: v.inputs.validForSeconds,
    now: v.inputs.now,
    salt: v.approval.salt as Hex,
  });

  it("newApproval builds the approval in the vector", () => {
    assert.equal(approval.cap, BigInt(v.approval.cap));
    assert.equal(approval.expiry, BigInt(v.approval.expiry));
    assert.notEqual(approval.token, zeroAddress);
  });

  it("the TypeScript digest matches the vector on both chains", () => {
    assert.equal(approvalDigest(v.vault, 31337, approval), v.digest["31337"]);
    assert.equal(approvalDigest(v.vault, 97, approval), v.digest["97"]);
  });

  it("refusal reason codes are in the same order", () => {
    assert.deepEqual([...REASONS], v.reasons);
  });
});
