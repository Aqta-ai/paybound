#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Runs the README and docs/QUICKSTART.md path end to end, the way a new developer would, and fails
// if any step prints something other than what the docs promise or the whole path takes longer
// than the budget (5 minutes by default). The budget is enforced while it runs: each step is given
// only the time left and is killed when it runs out.
//
//   npm run quickstart:check              fresh copy of the committed HEAD in a temp folder: npm ci, build, demo, local vault (CI runs this)
//   npm run quickstart:check -- --here    this checkout as it is (skips the copy and npm ci, so install time is not in the budget)
//   npm run quickstart:check -- --budget 180
//
// Everything runs on a local Hardhat chain bound to 127.0.0.1:8545. No keys of your own, no .env,
// no testnet, no network writes. The only key used is Hardhat's public development key for
// account 0, which holds nothing on any real network. With --here, the approval file goes to a
// temp folder and any existing deployments/local.local.json is restored afterwards.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const here = args.includes("--here");
const budgetIdx = args.indexOf("--budget");
const budgetSeconds = budgetIdx >= 0 ? Number(args[budgetIdx + 1]) : 300;
if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0) {
  console.error("FAIL --budget takes a positive number of seconds");
  process.exit(1);
}
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

// The documented local addresses and the public Hardhat development accounts (docs/QUICKSTART.md, step 5).
const K = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ME = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SUPPLIER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const TOKEN = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const VAULT = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512";

// A clean environment: role, key and resume variables from the caller's shell must not leak into
// the run, and scripts/deploy.ts skips .env when PAYBOUND_NO_DOTENV is 1.
const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", PAYBOUND_NO_DOTENV: "1" };
for (const k of Object.keys(env)) {
  if (/PRIVATE_KEY|_ADDRESS(ES)?$|^RPC_URL$|^BSC_|^RESUME$|REQUIRED_APPROVALS|TIMELOCK_SECONDS/.test(k)) delete env[k];
}

const started = Date.now();
const deadline = started + budgetSeconds * 1000;
const steps = [];
let node;
let workdir = repoRoot;
let tempdir;
let scratch;
let manifest; // { file, saved } when this checkout's deployment manifest must be restored
let cleanedUp = false;

function elapsed(t) {
  return ((Date.now() - t) / 1000).toFixed(1);
}

function remainingMs(label) {
  const left = deadline - Date.now();
  if (left <= 0) fail(`${label}: over the ${budgetSeconds} s budget before it started`);
  return left;
}

// Steps run asynchronously so a signal or the budget can stop them at any moment. Each step runs in
// its own process group, which is killed when the budget runs out or the check is interrupted.
let current;
function run(label, cmd, cmdArgs, { expect = [], extraEnv = {} } = {}) {
  const t = Date.now();
  const left = remainingMs(label);
  return new Promise((done) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: workdir,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    current = child;
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      killGroup(child, "SIGKILL");
      fail(`${label}: stopped at the ${budgetSeconds} s budget`);
    }, left);
    child.on("error", (e) => fail(`${label}: could not start ${cmd}: ${e.message}`));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      current = undefined;
      if (code !== 0) fail(`${label}: command failed (${signal ?? `exit ${code}`})\n${out}${err}`);
      for (const want of expect) {
        const ok = want instanceof RegExp ? want.test(out) : out.includes(want);
        if (!ok) fail(`${label}: expected ${want} in the output\n${out}`);
      }
      steps.push([label, elapsed(t)]);
      console.log(`ok  ${label.padEnd(50)} ${elapsed(t).padStart(6)} s`);
      done(out);
    });
  });
}

function killGroup(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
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
  const until = Math.min(deadline, Date.now() + 60_000);
  while (Date.now() < until) {
    if (node.exitCode !== null) fail(`the local chain exited early with code ${node.exitCode}`);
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
  fail("local chain did not answer on 127.0.0.1:8545 in time");
}

// Synchronous so it can run from a signal handler or process exit. The local chain runs in its own
// process group, so the whole group is stopped, then killed if it is still there.
function stopNode() {
  if (!node || node.exitCode !== null || node.signalCode !== null) return;
  try {
    process.kill(-node.pid, "SIGTERM");
  } catch {
    // already gone
  }
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    try {
      process.kill(-node.pid, 0);
    } catch {
      return; // group has exited
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try {
    process.kill(-node.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  killGroup(current, "SIGKILL");
  stopNode();
  if (manifest) {
    if (manifest.saved === null) rmSync(manifest.file, { force: true });
    else writeFileSync(manifest.file, manifest.saved);
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  if (tempdir) rmSync(tempdir, { recursive: true, force: true });
}

function fail(msg) {
  console.error(`FAIL ${msg}`);
  cleanup();
  process.exit(1);
}

process.on("exit", cleanup);
process.on("SIGINT", () => fail("interrupted"));
process.on("SIGTERM", () => fail("terminated"));
process.on("uncaughtException", (e) => fail(e?.stack ?? String(e)));
process.on("unhandledRejection", (e) => fail(e?.stack ?? String(e)));

try {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) fail(`Node.js ${process.versions.node}: the quick start needs Node.js 22 or later`);
  if (await portInUse(8545)) fail("port 8545 is already in use; stop the other local chain first (the quick start deploys to it)");

  console.log(`quick start check: ${here ? "this checkout" : "fresh copy of HEAD"}, budget ${budgetSeconds} s\n`);

  // Scratch space outside the repository: the approval file and the archive go here.
  scratch = mkdtempSync(join(tmpdir(), "paybound-quickstart-scratch-"));

  if (!here) {
    tempdir = mkdtempSync(join(tmpdir(), "paybound-quickstart-"));
    const t = Date.now();
    const tar = join(scratch, "head.tar");
    try {
      execFileSync("git", ["-C", repoRoot, "archive", "--format=tar", "-o", tar, "HEAD"], { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      fail(`git archive HEAD failed\n${e.stderr ?? ""}`);
    }
    try {
      execFileSync("tar", ["-x", "-f", tar, "-C", tempdir], { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      fail(`extracting the archive failed\n${e.stderr ?? ""}`);
    }
    workdir = tempdir;
    steps.push(["copy committed HEAD", elapsed(t)]);
    console.log(`ok  ${"copy committed HEAD".padEnd(50)} ${elapsed(t).padStart(6)} s`);
    await run("npm ci", "npm", ["ci", "--no-audit", "--no-fund"]);
  } else {
    // deploy:local writes deployments/local.local.json; keep whatever this checkout had there.
    const file = join(workdir, "deployments", "local.local.json");
    manifest = { file, saved: existsSync(file) ? readFileSync(file) : null };
  }

  // README "Or run the whole attack set on a local chain", and QUICKSTART steps 2 and 3.
  await run("npm run build", "npm", ["run", "build"], { expect: [/Compiled \d+ Solidity files|No contracts to compile/] });
  await run("npm run demo: first refusal on a local chain", "npm", ["run", "demo"], {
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
  // The docs say `npx hardhat node`; here the same binary runs directly, bound to 127.0.0.1, in its
  // own process group so cleanup can stop it and anything it started.
  const t5 = Date.now();
  const hardhat = join(workdir, "node_modules", ".bin", "hardhat");
  if (!existsSync(hardhat)) fail(`${hardhat} not found; run npm ci first`);
  node = spawn(hardhat, ["node", "--hostname", "127.0.0.1", "--port", "8545"], {
    cwd: workdir,
    env,
    stdio: "ignore",
    detached: true,
  });
  node.on("error", (e) => fail(`could not start the local chain: ${e.message}`));
  await rpcReady();
  steps.push(["hardhat node (127.0.0.1:8545)", elapsed(t5)]);
  console.log(`ok  ${"hardhat node (127.0.0.1:8545)".padEnd(50)} ${elapsed(t5).padStart(6)} s`);

  await run("npm run deploy:local", "npm", ["run", "deploy:local"], { expect: [VAULT, TOKEN] });
  const guard = (label, cliArgs, expect, extraEnv) => run(label, "npm", ["run", "-s", "guard", "--", ...cliArgs], { expect, extraEnv });

  // The approval goes to a path of this run's own, so no other approval file is read or removed.
  const file = join(scratch, "approval.json");
  await guard(
    "guard approve: 250 tUSD to the supplier, one use",
    ["approve", "--vault", VAULT, "--agent", ME, "--token", TOKEN, "--recipient", SUPPLIER, "--amount", "250", "--out", file],
    [/signed approval 0x[0-9a-f]{64}/, `written to ${file}`],
    { APPROVER_PRIVATE_KEY: K },
  );
  if (!existsSync(file)) fail(`guard approve did not write ${file}`);

  await guard("guard check: changed recipient (dry run)", ["check", file, "--recipient", OTHER], [/RecipientMismatch/], { AGENT_PRIVATE_KEY: K });
  await guard("guard submit: changed recipient", ["submit", file, "--recipient", OTHER], ["Refused RecipientMismatch"], { AGENT_PRIVATE_KEY: K });
  await guard("guard submit: approved payment", ["submit", file], ["Executed Ok"], { AGENT_PRIVATE_KEY: K });
  await guard("guard submit: replay", ["submit", file], ["Refused UsesExhausted"], { AGENT_PRIVATE_KEY: K });
  await guard("guard log: the vault's own record", ["log", "--vault", VAULT], [
    /SpendRefused recipient=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC amount=250000000000000000000 reason=RecipientMismatch/,
    /SpendExecuted recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000/,
    /SpendRefused recipient=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 amount=250000000000000000000 reason=UsesExhausted/,
  ]);

  const total = (Date.now() - started) / 1000;
  console.log(`\nfirst refusal after ${firstRefusal} s; whole quick start ${total.toFixed(1)} s (budget ${budgetSeconds} s)`);
  if (total > budgetSeconds) fail(`the quick start took ${total.toFixed(1)} s, over the ${budgetSeconds} s budget`);
  console.log("PASS quick start");
} finally {
  cleanup();
}
