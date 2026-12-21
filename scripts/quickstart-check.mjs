#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Runs the README and docs/QUICKSTART.md path end to end, the way a new developer would, and fails
// if any step prints something other than what the docs promise or the whole path takes longer
// than the budget (5 minutes by default).
//
//   npm run quickstart:check              fresh copy of the committed HEAD in a temp folder: npm ci, build, demo, local vault
//   npm run quickstart:check -- --here    this checkout as it is (skips the copy and npm ci)
//   npm run quickstart:check -- --budget 180
//
// Everything runs on a local Hardhat chain on 127.0.0.1:8545. No keys of your own, no .env,
// no testnet, no network writes. The only key used is Hardhat's public development key for
// account 0, which holds nothing on any real network.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const here = args.includes("--here");
const budgetIdx = args.indexOf("--budget");
const budgetSeconds = budgetIdx >= 0 ? Number(args[budgetIdx + 1]) : 300;
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

// The documented local addresses and the public Hardhat development accounts (docs/QUICKSTART.md, step 5).
const K = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ME = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SUPPLIER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const TOKEN = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const VAULT = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

// A clean environment: role and key variables from the caller's shell must not leak into the run.
const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
for (const k of Object.keys(env)) {
  if (/PRIVATE_KEY|_ADDRESSES?$|^RPC_URL$|^BSC_|REQUIRED_APPROVALS|TIMELOCK_SECONDS/.test(k)) delete env[k];
}

const started = Date.now();
const steps = [];
let node;
let workdir = repoRoot;
let tempdir;

function elapsed(t) {
  return ((Date.now() - t) / 1000).toFixed(1);
}

function run(label, cmd, cmdArgs, { expect = [], extraEnv = {} } = {}) {
  const t = Date.now();
  let out;
  try {
    out = execFileSync(cmd, cmdArgs, {
      cwd: workdir,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    fail(`${label}: command failed\n${e.stdout ?? ""}${e.stderr ?? ""}`);
  }
  for (const want of expect) {
    const ok = want instanceof RegExp ? want.test(out) : out.includes(want);
    if (!ok) fail(`${label}: expected ${want} in the output\n${out}`);
  }
  steps.push([label, elapsed(t)]);
  console.log(`ok  ${label.padEnd(50)} ${elapsed(t).padStart(6)} s`);
  return out;
}

function portInUse(port) {
  return new Promise((done) => {
    const s = createConnection({ host: "127.0.0.1", port });
    s.once("connect", () => {
      s.destroy();
      done(true);
    });
    s.once("error", () => done(false));
  });
}

async function rpcReady() {
  for (let i = 0; i < 300; i++) {
    try {
      const r = await fetch("http://127.0.0.1:8545", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      const j = await r.json();
      if (j.result === "0x7a69") return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  fail("local chain did not answer on 127.0.0.1:8545 within 60 s");
}

function cleanup() {
  if (node && node.exitCode === null) node.kill("SIGTERM");
  if (tempdir) rmSync(tempdir, { recursive: true, force: true });
}

function fail(msg) {
  console.error(`FAIL ${msg}`);
  cleanup();
  process.exit(1);
}

process.on("SIGINT", () => fail("interrupted"));

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) fail(`Node.js ${process.versions.node}: the quick start needs Node.js 22 or later`);
if (await portInUse(8545)) fail("port 8545 is already in use; stop the other local chain first (the quick start deploys to it)");

console.log(`quick start check: ${here ? "this checkout" : "fresh copy of HEAD"}, budget ${budgetSeconds} s\n`);

if (!here) {
  tempdir = mkdtempSync(join(tmpdir(), "paybound-quickstart-"));
  const t = Date.now();
  execFileSync("sh", ["-c", `git -C "${repoRoot}" archive HEAD | tar -x -C "${tempdir}"`], { env });
  workdir = tempdir;
  steps.push(["copy committed HEAD", elapsed(t)]);
  console.log(`ok  ${"copy committed HEAD".padEnd(50)} ${elapsed(t).padStart(6)} s`);
  run("npm ci", "npm", ["ci", "--no-audit", "--no-fund"]);
}

// README "Or run the whole attack set on a local chain", and QUICKSTART steps 2 and 3.
run("npm run build", "npm", ["run", "build"], { expect: [/Compiled \d+ Solidity files|No contracts to compile/] });
run("npm run demo: first refusal on a local chain", "npm", ["run", "demo"], {
  expect: [
    /Injected new wallet\s.+Refused\s+RecipientMismatch/,
    /Raised amount\s.+Refused\s+AmountAboveApproval/,
    /Approved invoice\s.+Executed\s+Ok/,
    /Replay\s.+Refused\s+UsesExhausted/,
    /Stolen agent key, forged approval\s.+Refused\s+BadSignature/,
    "attacker received 0 tUSD",
  ],
});
const firstRefusal = elapsed(started);

// QUICKSTART step 5: a local node, a vault, one approval, three requests through the command line.
const t5 = Date.now();
node = spawn("npx", ["hardhat", "node"], { cwd: workdir, env, stdio: "ignore" });
await rpcReady();
steps.push(["npx hardhat node", elapsed(t5)]);
console.log(`ok  ${"npx hardhat node".padEnd(50)} ${elapsed(t5).padStart(6)} s`);

run("npm run deploy:local", "npm", ["run", "deploy:local"], { expect: [VAULT, TOKEN] });
const guard = (label, cliArgs, expect, extraEnv) => run(label, "npm", ["run", "-s", "guard", "--", ...cliArgs], { expect, extraEnv });

guard(
  "guard approve: 250 tUSD to the supplier, one use",
  ["approve", "--vault", VAULT, "--agent", ME, "--token", TOKEN, "--recipient", SUPPLIER, "--amount", "250"],
  [/signed approval 0x[0-9a-f]{64}/, /written to approvals\/0x[0-9a-f]+\.json/],
  { APPROVER_PRIVATE_KEY: K },
);
const approvalsDir = join(workdir, "approvals");
const file = readdirSync(approvalsDir)
  .filter((f) => f.endsWith(".json") && f !== "example.json")
  .map((f) => join("approvals", f))
  .sort((a, b) => statSync(join(workdir, b)).mtimeMs - statSync(join(workdir, a)).mtimeMs)[0];

guard("guard check: changed recipient (dry run)", ["check", file, "--recipient", OTHER], [/RecipientMismatch/], { AGENT_PRIVATE_KEY: K });
guard("guard submit: changed recipient", ["submit", file, "--recipient", OTHER], ["Refused RecipientMismatch"], { AGENT_PRIVATE_KEY: K });
guard("guard submit: approved payment", ["submit", file], ["Executed Ok"], { AGENT_PRIVATE_KEY: K });
guard("guard submit: replay", ["submit", file], ["Refused UsesExhausted"], { AGENT_PRIVATE_KEY: K });
guard("guard log: the vault's own record", ["log", "--vault", VAULT], [
  /SpendRefused recipient=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC amount=250000000000000000000 reason=RecipientMismatch/,
  /SpendExecuted recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000/,
  /SpendRefused recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000 reason=UsesExhausted/,
]);

if (here) rmSync(join(workdir, file), { force: true });
const total = (Date.now() - started) / 1000;
cleanup();

console.log(`\nfirst refusal after ${firstRefusal} s; whole quick start ${total.toFixed(1)} s (budget ${budgetSeconds} s)`);
if (total > budgetSeconds) {
  console.error(`FAIL the quick start took ${total.toFixed(1)} s, over the ${budgetSeconds} s budget`);
  process.exit(1);
}
console.log("PASS quick start");
