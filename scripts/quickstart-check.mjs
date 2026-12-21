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
// account 0, which holds nothing on any real network. The approval file and the deployment
// manifest go to a temp folder of this run's own. With --here, npm run build still updates this
// checkout's build output and caches (artifacts/, cache/), as it would for a developer.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

// A clean environment: role, key, resume, Hardhat and Node.js variables from the caller's shell
// (npm_config_node_options too, which npm would turn back into NODE_OPTIONS)
// must not change the run, and scripts/deploy.ts skips .env when PAYBOUND_NO_DOTENV is 1.
const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", PAYBOUND_NO_DOTENV: "1" };
const STRIP = /PRIVATE_KEY|_ADDRESS(ES)?$|^RPC_URL$|^BSC_|^RESUME$|REQUIRED_APPROVALS|TIMELOCK_SECONDS|^HARDHAT_|^NODE_OPTIONS$|^npm_config_node_options$|^NODE_PATH$|^PAYBOUND_DEPLOY_MANIFEST$/;
for (const k of Object.keys(env)) if (STRIP.test(k)) delete env[k];

const started = Date.now();
const deadline = started + budgetSeconds * 1000;
let workdir = repoRoot;
const tempDirs = [];

class Failure extends Error {}
const elapsed = (t) => ((Date.now() - t) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (label, t) => console.log(`ok  ${label.padEnd(50)} ${elapsed(t).padStart(6)} s`);

function remainingMs(label) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Failure(`${label}: over the ${budgetSeconds} s budget before it started`);
  return left;
}

// ------------------------------------------------------------------ process groups
// Every child runs detached, so it leads a new process group whose id is its pid. The group is
// tracked until it is empty, so descendants are still signalled after the leader has exited.
const groups = new Set();

function signalGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid || !groups.has(pgid)) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (e) {
    if (e.code === "ESRCH") groups.delete(pgid); // group is empty
    return false;
  }
}

const groupAlive = (pgid) => signalGroup(pgid, 0);

async function waitGroupGone(pgid, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!groupAlive(pgid)) return true;
    await sleep(100);
  }
  return !groupAlive(pgid);
}

// SIGTERM, up to 3 s to exit, then SIGKILL, up to 2 s more. Asynchronous, so children are reaped.
async function terminateGroup(pgid) {
  if (!groupAlive(pgid)) return;
  signalGroup(pgid, "SIGTERM");
  if (await waitGroupGone(pgid, 3000)) return;
  signalGroup(pgid, "SIGKILL");
  if (!(await waitGroupGone(pgid, 2000))) console.error(`warning: process group ${pgid} did not exit`);
  groups.delete(pgid);
}

function startGroup(cmd, cmdArgs, options) {
  const child = spawn(cmd, cmdArgs, { cwd: workdir, env, ...options, detached: true });
  if (Number.isInteger(child.pid)) groups.add(child.pid);
  return child;
}

// Runs one step in its own process group with the time left in the budget as a hard limit.
function run(label, cmd, cmdArgs, { expect = [], extraEnv = {}, cwd = workdir } = {}) {
  const t = Date.now();
  const left = remainingMs(label);
  return new Promise((done, reject) => {
    const child = startGroup(cmd, cmdArgs, { cwd, env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    // On timeout the step fails at once; it does not wait for close, which a descendant holding the
    // pipes could delay. Shutdown then stops the group.
    const timer = setTimeout(() => {
      settled = true;
      signalGroup(child.pid, "SIGKILL");
      reject(new Failure(`${label}: stopped at the ${budgetSeconds} s budget`));
    }, left);
    child.on("error", (e) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Failure(`${label}: could not start ${cmd}: ${e.message}`));
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      await terminateGroup(child.pid); // anything the step left running in its group
      if (code !== 0) return reject(new Failure(`${label}: command failed (${signal ?? `exit ${code}`})\n${out}${err}`));
      for (const want of expect) {
        const hit = want instanceof RegExp ? want.test(out) : out.includes(want);
        if (!hit) return reject(new Failure(`${label}: expected ${want} in the output\n${out}`));
      }
      ok(label, t);
      done(out);
    });
  });
}

// "in use", "free", or "unknown" if nothing answers either way within 2 s.
function probePort(port) {
  return new Promise((done) => {
    const s = createConnection({ host: "127.0.0.1", port });
    const finish = (state) => {
      clearTimeout(timer);
      s.destroy();
      done(state);
    };
    const timer = setTimeout(() => finish("unknown"), 2000);
    s.once("connect", () => finish("in use"));
    s.once("error", () => finish("free"));
  });
}

async function rpcReady(chain) {
  const until = Math.min(deadline, Date.now() + 60_000);
  while (Date.now() < until) {
    if (chain.exitCode !== null || chain.signalCode !== null) throw new Failure(`the local chain exited early (${chain.signalCode ?? chain.exitCode})`);
    try {
      const r = await fetch("http://127.0.0.1:8545", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, until - Date.now()))),
      });
      const j = await r.json();
      if (j.result === "0x7a69") return;
    } catch {
      // not up yet, or the request timed out
    }
    await sleep(200);
  }
  throw new Failure("local chain did not answer on 127.0.0.1:8545 in time");
}

// ------------------------------------------------------------------ shutdown
let shuttingDown = false;

function removeTempDirs() {
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch (e) {
      console.error(`warning: could not remove ${d}: ${e.message}`);
    }
  }
}

async function shutdown(code, msg) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (msg) console.error(`FAIL ${msg}`);
  try {
    await Promise.allSettled([...groups].map(terminateGroup));
  } finally {
    removeTempDirs();
    process.exit(code);
  }
}

// Last resort on every exit, including a second signal during shutdown: synchronous, so no waiting.
process.on("exit", () => {
  for (const pgid of [...groups]) signalGroup(pgid, "SIGKILL");
  removeTempDirs();
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (shuttingDown) process.exit(1);
    void shutdown(1, sig === "SIGINT" ? "interrupted" : "terminated");
  });
}
process.on("uncaughtException", (e) => void shutdown(1, e instanceof Failure ? e.message : (e?.stack ?? String(e))));
process.on("unhandledRejection", (e) => void shutdown(1, e instanceof Failure ? e.message : (e?.stack ?? String(e))));

// ------------------------------------------------------------------ the quick start
async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) throw new Failure(`Node.js ${process.versions.node}: the quick start needs Node.js 22 or later`);
  const port = await probePort(8545);
  if (port === "in use") throw new Failure("port 8545 is already in use; stop the other local chain first (the quick start deploys to it)");
  if (port === "unknown") throw new Failure("could not tell within 2 s whether port 8545 is free");

  console.log(`quick start check: ${here ? "this checkout" : "fresh copy of HEAD"}, budget ${budgetSeconds} s\n`);

  // Scratch space outside the repository: the archive, the approval file and the deployment manifest.
  const scratch = mkdtempSync(join(tmpdir(), "paybound-quickstart-scratch-"));
  tempDirs.push(scratch);

  if (!here) {
    const copy = mkdtempSync(join(tmpdir(), "paybound-quickstart-"));
    tempDirs.push(copy);
    const tar = join(scratch, "head.tar");
    await run("git archive HEAD", "git", ["-C", repoRoot, "archive", "--format=tar", "-o", tar, "HEAD"], { cwd: scratch });
    await run("extract the copy", "tar", ["-x", "-f", tar, "-C", copy], { cwd: scratch });
    workdir = copy;
    await run("npm ci", "npm", ["ci", "--no-audit", "--no-fund"]);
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
  // own process group so shutdown can stop it and anything it started.
  const t5 = Date.now();
  const hardhat = join(workdir, "node_modules", ".bin", "hardhat");
  if (!existsSync(hardhat)) throw new Failure(`${hardhat} not found; run npm ci first`);
  const chain = startGroup(hardhat, ["node", "--hostname", "127.0.0.1", "--port", "8545"], { stdio: "ignore" });
  chain.on("error", (e) => void shutdown(1, `could not start the local chain: ${e.message}`));
  await rpcReady(chain);
  ok("hardhat node (127.0.0.1:8545)", t5);

  // The manifest goes to this run's scratch folder; deployments/local.local.json is never touched.
  const manifest = join(scratch, "deployment.json");
  await run("npm run deploy:local", "npm", ["run", "deploy:local"], { expect: [VAULT, TOKEN], extraEnv: { PAYBOUND_DEPLOY_MANIFEST: manifest } });
  if (!existsSync(manifest)) throw new Failure(`deploy:local did not write ${manifest}`);
  const guard = (label, cliArgs, expect, extraEnv) => run(label, "npm", ["run", "-s", "guard", "--", ...cliArgs], { expect, extraEnv });

  // The approval goes to a path of this run's own, so no other approval file is read or removed.
  const file = join(scratch, "approval.json");
  await guard(
    "guard approve: 250 tUSD to the supplier, one use",
    ["approve", "--vault", VAULT, "--agent", ME, "--token", TOKEN, "--recipient", SUPPLIER, "--amount", "250", "--out", file],
    [/signed approval 0x[0-9a-f]{64}/, `written to ${file}`],
    { APPROVER_PRIVATE_KEY: K },
  );
  if (!existsSync(file)) throw new Failure(`guard approve did not write ${file}`);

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
  if (total > budgetSeconds) throw new Failure(`the quick start took ${total.toFixed(1)} s, over the ${budgetSeconds} s budget`);
  console.log("PASS quick start");
}

main().then(
  () => shutdown(0),
  (e) => shutdown(1, e instanceof Failure ? e.message : (e?.stack ?? String(e))),
);
