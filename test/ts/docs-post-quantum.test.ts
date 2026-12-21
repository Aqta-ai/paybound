// SPDX-License-Identifier: Apache-2.0
// Keeps docs/post-quantum.md true to the code: the approval type it prints is the contract's,
// every test it cites exists, and it never claims more than the repository does.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const page = read("docs/post-quantum.md");
const vault = read("contracts/SpendGuardVault.sol");
const tests = read("test/solidity/SpendGuardVault.t.sol");

describe("docs/post-quantum.md", () => {
  it("prints the contract's own approval type and domain", () => {
    const typeString = /keccak256\(\s*"(Approval\([^"]+\))"/.exec(vault)?.[1];
    assert.ok(typeString, "APPROVAL_TYPEHASH string found in the contract");
    assert.ok(page.includes(typeString), "page shows the exact signed type");
    assert.match(vault, /EIP712\("SpendGuardVault", "1"\)/);
    assert.match(page, /`SpendGuardVault`, version `1`/);
  });

  it("names only tests that exist", () => {
    for (const [, name] of page.matchAll(/`(test_[A-Za-z_]+)`/g)) {
      assert.ok(tests.includes(`function ${name}(`), `${name} exists in SpendGuardVault.t.sol`);
    }
  });

  it("states the status first and claims no post-quantum protection", () => {
    const firstParagraph = page.split(/\n\s*\n/)[1] ?? "";
    assert.match(page, /^# Post-quantum readiness\n/, "page starts with its title");
    assert.ok(
      firstParagraph.startsWith("**Status: nothing in this repository uses post-quantum signatures today.**"),
      "the status is the first paragraph after the title",
    );
    assert.match(firstParagraph, /With the approver\s+types this repository supplies/, "the scope is qualified to the supplied approvers");
    assert.match(firstParagraph, /ERC-1271 a contract approver can run any verifier its author chooses/);
    assert.match(page, /The vault is not quantum-safe, quantum-resistant or post-quantum today/);
    for (const banned of [/quantum-proof/i, /unbreakable/i, /post-quantum secure/i, /future-proof/i, /\bis quantum-safe\b/i]) {
      assert.doesNotMatch(page, banned);
    }
  });

  it("uses no em or en dashes", () => {
    assert.doesNotMatch(page, /[\u2013\u2014]/);
  });
});
