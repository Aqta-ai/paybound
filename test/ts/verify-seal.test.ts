// SPDX-License-Identifier: Apache-2.0
// scripts/verify-seal-records.mjs pins Aqta's published key and the verifier version, and stops
// when the key api.aqta.ai serves is not the pinned one. Offline: fetch is replaced before the
// script runs, so nothing here touches the network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/verify-seal-records.mjs", import.meta.url));
const PINNED = "9Y3Eiq6V8QjRDUM5nPqSwKIOPQaoEU4SbagfYFdvWa4";
const stub = (body: string) => "data:text/javascript," + encodeURIComponent(body);
const run = (fetchBody: string) => spawnSync(process.execPath, ["--import", stub(fetchBody), script], { cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 30000 });

describe("verify-seal-records.mjs", () => {
  it("pins the published key and the 1.5.0 verifier", () => {
    const src = readFileSync(script, "utf8");
    assert.ok(src.includes(`PINNED_KEY = "${PINNED}"`));
    assert.ok(src.includes('"aqta-verify-receipt@1.5.0"'));
    assert.ok(!src.includes("aqta-verify-receipt@1.4.0"));
  });

  it("fails loudly, before verifying anything, when the served key differs from the pinned key", () => {
    const r = run(`globalThis.fetch = async () => ({ json: async () => ({ public_key: "NotThePinnedKeyNotThePinnedKeyNotThePinnedK" }) });`);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /serves key NotThePinnedKey/);
    assert.match(r.stderr, new RegExp("pins " + PINNED));
    assert.match(r.stderr, /Nothing was verified/);
    assert.doesNotMatch(r.stdout, /PASS|records verified/);
  });

  it("fails loudly when the key cannot be read at all", () => {
    const r = run(`globalThis.fetch = async () => { throw new Error("offline"); };`);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /could not read the published key/);
    assert.doesNotMatch(r.stdout, /PASS|records verified/);
  });

  it("does not describe the log check as a proof", () => {
    const src = readFileSync(script, "utf8");
    assert.match(src, /public log reports/);
    assert.doesNotMatch(src, /confirm the record is in the public log|log proof/i);
  });
});
