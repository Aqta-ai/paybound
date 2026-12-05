// SPDX-License-Identifier: Apache-2.0
// Entrypoint for one live run, meant to be scheduled hourly. All the logic is in live/run.ts;
// this file only wires the real clock, price readers, payment chain, Seal fetch and store.
// Usage: tsx live/run-once.ts [--dry-run]
//
// Environment: live/.env.live only (untracked; see live/.env.live.example). The repository root
// .env is never loaded, because that is where demo keys tend to live. In Cloud Run the values
// come from the job's env vars and Secret Manager and no file is read.
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { readAtlasQuote } from "../agent/atlas.js";
import { quote } from "../agent/market.js";
import type { CmcQuote } from "./types.js";
import { connectPayment, mainnetState } from "./chain.js";
import { main } from "./run.js";
import { storeFromEnv } from "./store.js";

const ENV_FILE = "live/.env.live";
const MANIFEST = "deployments/bsc-testnet.local.json";

if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

function toCmcQuote(q: Awaited<ReturnType<typeof quote>>): CmcQuote {
  // A stage simulation is never set in this process; refuse one anyway so it can never count as a reading.
  if (q.source !== "CoinMarketCap" || q.simulated || q.symbol !== "USDT") throw new Error("CoinMarketCap quote was not a live USDT reading");
  return { source: "CoinMarketCap", symbol: "USDT", price: q.price, lastUpdated: q.lastUpdated };
}

main({
  env: process.env,
  dryRun: process.argv.slice(2).includes("--dry-run"),
  now: () => new Date(),
  suffix: () => randomBytes(3).toString("hex"),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  readAtlas: readAtlasQuote,
  readCmc: async () => {
    if (!process.env.CMC_API_KEY?.trim()) throw new Error("CMC_API_KEY is not set");
    return toCmcQuote(await quote("USDT"));
  },
  fetch: (input, init) => fetch(input, init),
  openStore: (spec) => storeFromEnv({ ATLAS_RUNS_STORE: spec }),
  connect: (cfg) => connectPayment(cfg),
  mainnetState,
  manifest: () => {
    if (!existsSync(MANIFEST)) return null;
    try {
      return JSON.parse(readFileSync(MANIFEST, "utf8"));
    } catch {
      return null;
    }
  },
}).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`error: ${e instanceof Error ? e.message.split("\n")[0] : "unexpected failure"}`);
    process.exit(1);
  },
);
