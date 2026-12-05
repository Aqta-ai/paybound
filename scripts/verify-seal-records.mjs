// Reproduce the Seal record checks: for every record in the wp10 evidence files,
// recompute the args hash, verify the signature with the published verifier against Aqta's
// published key, and ask the public log for the record. The log check is narrow: it passes when
// the API reports an integer leaf index for the record. It does not verify a Merkle inclusion
// proof or a signed tree head.
// The key is pinned below. If api.aqta.ai serves a different key, this script stops: a key you
// did not expect is a reason to look, not a reason to verify against it.
// Usage: node scripts/verify-seal-records.mjs
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FILES = ["evidence/wp10-seal-records-testnet-2026-11-27.json", "evidence/wp10b-seal-records-real-ai-testnet-2026-11-26.json", "evidence/wp10c-seal-records-phantom-testnet-2026-11-27.json"];
const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v);
const PINNED_KEY = "9Y3Eiq6V8QjRDUM5nPqSwKIOPQaoEU4SbagfYFdvWa4";
const VERIFIER = "aqta-verify-receipt@1.5.0";
let served;
try {
  served = (await fetch("https://api.aqta.ai/v1/attestation/public-key", { signal: AbortSignal.timeout(15000) }).then((r) => r.json())).public_key;
} catch (e) {
  console.error(`FAIL  could not read the published key from api.aqta.ai (${e.message}). Nothing was verified.`);
  process.exit(2);
}
if (served !== PINNED_KEY) {
  console.error(`FAIL  api.aqta.ai serves key ${served}, but this script pins ${PINNED_KEY}. Nothing was verified. If Aqta rotated its key on purpose, check the announcement, then update PINNED_KEY in a reviewed change.`);
  process.exit(2);
}
const key = PINNED_KEY;
console.log(`Aqta published key, matches the pinned key: ${key}`);
const dir = mkdtempSync(join(tmpdir(), "seal-records-"));
let ok = 0, total = 0;
for (const f of FILES) {
  for (const r of JSON.parse(readFileSync(f, "utf8")).records) {
    total++;
    const hashOk = createHash("sha256").update(canonical(r.args)).digest("hex") === r.record.args_hash;
    const file = join(dir, `${r.record.action_id}.json`);
    writeFileSync(file, JSON.stringify(r.record));
    let sigOk = false;
    try { execFileSync("npx", ["-y", VERIFIER, file, "--profile", "action-1", "--key", key], { stdio: "pipe" }); sigOk = true; } catch {}
    const proof = await fetch(`https://api.aqta.ai/v1/public/transparency/proof/${r.record.action_id}`).then((x) => x.json()).catch(() => ({}));
    const logged = Number.isInteger(proof.leaf_index); // the API reports a leaf; the inclusion proof itself is not verified here
    const pass = hashOk && sigOk && logged;
    if (pass) ok++;
    console.log(`${pass ? "PASS" : "FAIL"}  ${r.vault_outcome.padEnd(8)} ${(r.vault_reason || "-").padEnd(20)} tx ${r.args.tx_hash.slice(0, 12)}…  args hash ${hashOk ? "ok" : "MISMATCH"}, signature ${sigOk ? "valid" : "INVALID"}, public log reports ${logged ? "leaf " + proof.leaf_index : "no leaf"}`);
  }
}
console.log("Scope: hash and signature are checked here. The public log is only asked for a leaf number; no inclusion proof is verified.");
console.log(`${ok} of ${total} records verified`);
process.exit(ok === total ? 0 : 1);
