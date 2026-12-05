// SPDX-License-Identifier: Apache-2.0
// Run with: npx tsx --test test/live/decide.test.ts
// (hardhat's nodejs runner only collects test/ts, so this file is not part of `npm run test:ts`.)
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatUnits, parseUnits } from "viem";
import { ATLAS_FEED, ATLAS_MAX_AGE_MS, type AtlasQuote } from "../../agent/atlas.js";
import { CMC_MAX_AGE_MS, decide } from "../../live/decide.js";
import type { CmcQuote, DecideInput, Decision } from "../../live/types.js";

const NOW = new Date(Date.UTC(2026, 11, 6, 9, 0, 0));
const iso = (msBeforeNow: number) => new Date(NOW.getTime() - msBeforeNow).toISOString();

// price is derived from answer exactly as readAtlasQuote does it.
function atlasQuote(answer: string | bigint, over: Partial<AtlasQuote> = {}): AtlasQuote {
  const raw = typeof answer === "bigint" ? answer : parseUnits(answer, 18);
  return {
    source: "Atlas", symbol: "USDT", chainId: 56, feed: ATLAS_FEED, block: "70000000",
    blockHash: `0x${"b".repeat(64)}`, round: "12345", answer: String(raw), decimals: 18,
    price: Number(formatUnits(raw, 18)), lastUpdated: iso(60_000), ...over,
  };
}
const cmcQuote = (price: number, over: Partial<CmcQuote> = {}): CmcQuote =>
  ({ source: "CoinMarketCap", symbol: "USDT", price, lastUpdated: iso(30_000), ...over });

function input(over: Partial<DecideInput> = {}): DecideInput {
  return {
    atlas: atlasQuote("0.99868"), cmc: cmcQuote(0.99859), now: NOW,
    maxAtlasAgeMs: ATLAS_MAX_AGE_MS, pegTolerance: 0.01, maxGap: 0.005, ...over,
  };
}

function assertDecision(d: Decision, action: Decision["action"], reason: Decision["reason"]) {
  assert.equal(d.action, action, d.detail);
  assert.equal(d.reason, reason, d.detail);
  assert.equal(typeof d.detail, "string");
  assert.ok(d.detail.length > 0);
  assert.doesNotMatch(d.detail, new RegExp("[\\u2013\\u2014]"), "no en or em dashes");
  assert.doesNotMatch(d.detail, /\n/, "one line");
  assert.match(d.detail, /\.$/, "ends as a sentence");
}
const holds = (d: Decision, reason: Decision["reason"]) => assertDecision(d, "hold", reason);

describe("live decide: pay path", () => {
  it("pays when both sources are fresh, on peg and agree, with real numbers in the detail", () => {
    const d = decide(input());
    assertDecision(d, "pay", "none");
    assert.match(d.detail, /Atlas 0\.99868/);
    assert.match(d.detail, /CoinMarketCap 0\.99859/);
    assert.match(d.detail, /gap 0\.00009/);
  });

  it("is pure: same input, same output, input not mutated", () => {
    const i = input();
    const snapshot = JSON.stringify(i);
    assert.deepEqual(decide(i), decide(i));
    assert.equal(JSON.stringify(i), snapshot);
  });

  it("pays at exactly 1.00000 on both sources with zero tolerances", () => {
    assertDecision(decide(input({ atlas: atlasQuote("1"), cmc: cmcQuote(1), pegTolerance: 0, maxGap: 0 })), "pay", "none");
  });
});

describe("live decide: atlas_unreadable", () => {
  it("holds when atlas is null", () => holds(decide(input({ atlas: null })), "atlas_unreadable"));
  it("holds when atlas price is NaN", () => holds(decide(input({ atlas: atlasQuote("0.99868", { price: Number.NaN }) })), "atlas_unreadable"));
  it("holds when atlas price is negative", () => holds(decide(input({ atlas: atlasQuote("0.99868", { price: -0.99868 }) })), "atlas_unreadable"));
  it("holds when atlas price is zero", () => holds(decide(input({ atlas: atlasQuote("0.99868", { price: 0 }) })), "atlas_unreadable"));
  it("holds when atlas price is Infinity", () => holds(decide(input({ atlas: atlasQuote("0.99868", { price: Number.POSITIVE_INFINITY }) })), "atlas_unreadable"));
  it("holds when atlas answer is negative or zero", () => {
    holds(decide(input({ atlas: atlasQuote("0.99868", { answer: "-998680000000000000" }) })), "atlas_unreadable");
    holds(decide(input({ atlas: atlasQuote("0.99868", { answer: "0" }) })), "atlas_unreadable");
  });
  it("holds when atlas answer is not a decimal integer", () => {
    holds(decide(input({ atlas: atlasQuote("0.99868", { answer: "0x0ddc" }) })), "atlas_unreadable");
    holds(decide(input({ atlas: atlasQuote("0.99868", { answer: "" }) })), "atlas_unreadable");
    holds(decide(input({ atlas: atlasQuote("0.99868", { answer: "1e18" }) })), "atlas_unreadable");
  });
  it("holds when price and answer disagree (altered quote)", () => {
    holds(decide(input({ atlas: atlasQuote("0.99868", { price: 0.99 }) })), "atlas_unreadable");
  });
  it("holds when the quote is for the wrong chain, symbol or decimals", () => {
    holds(decide(input({ atlas: { ...atlasQuote("0.99868"), chainId: 97 as unknown as 56 } })), "atlas_unreadable");
    holds(decide(input({ atlas: { ...atlasQuote("0.99868"), symbol: "USDC" as unknown as "USDT" } })), "atlas_unreadable");
    holds(decide(input({ atlas: { ...atlasQuote("0.99868"), decimals: 8 as unknown as 18 } })), "atlas_unreadable");
  });
  it("takes precedence over every later check", () => {
    holds(decide(input({ atlas: null, cmc: null, maxGap: Number.NaN, pegTolerance: Number.NaN })), "atlas_unreadable");
  });
});

describe("live decide: atlas_stale", () => {
  it("pays at exactly the max age", () => {
    assertDecision(decide(input({ atlas: atlasQuote("0.99868", { lastUpdated: iso(ATLAS_MAX_AGE_MS) }) })), "pay", "none");
  });
  it("holds one second past the max age", () => {
    const d = decide(input({ atlas: atlasQuote("0.99868", { lastUpdated: iso(ATLAS_MAX_AGE_MS + 1000) }) }));
    holds(d, "atlas_stale");
    assert.match(d.detail, /0\.99868/);
    assert.match(d.detail, /86701 seconds ago/);
    assert.match(d.detail, /86700 second limit/);
  });
  it("holds when lastUpdated is in the future", () => {
    holds(decide(input({ atlas: atlasQuote("0.99868", { lastUpdated: iso(-5000) }) })), "atlas_stale");
  });
  it("pays when lastUpdated equals now", () => {
    assertDecision(decide(input({ atlas: atlasQuote("0.99868", { lastUpdated: iso(0) }) })), "pay", "none");
  });
  it("holds when lastUpdated is unparseable", () => {
    holds(decide(input({ atlas: atlasQuote("0.99868", { lastUpdated: "yesterday" }) })), "atlas_stale");
  });
  it("holds when now is an invalid date", () => {
    holds(decide(input({ now: new Date(Number.NaN) })), "atlas_stale");
  });
  it("holds when the age limit is NaN, zero or negative", () => {
    holds(decide(input({ maxAtlasAgeMs: Number.NaN })), "atlas_stale");
    holds(decide(input({ maxAtlasAgeMs: 0 })), "atlas_stale");
    holds(decide(input({ maxAtlasAgeMs: -1 })), "atlas_stale");
  });
  it("comes before the peg check", () => {
    holds(decide(input({ atlas: atlasQuote("0.5", { lastUpdated: iso(ATLAS_MAX_AGE_MS + 1000) }) })), "atlas_stale");
  });
});

describe("live decide: atlas_off_peg", () => {
  it("pays at exactly 0.99 and 1.01 with a 0.01 tolerance (exact decimal comparison)", () => {
    assertDecision(decide(input({ atlas: atlasQuote("0.99"), cmc: cmcQuote(0.99), maxGap: 0.005 })), "pay", "none");
    assertDecision(decide(input({ atlas: atlasQuote("1.01"), cmc: cmcQuote(1.01) })), "pay", "none");
  });
  it("holds one unit (1e-18) below 0.99 and above 1.01", () => {
    holds(decide(input({ atlas: atlasQuote(parseUnits("0.99", 18) - 1n), cmc: cmcQuote(0.99) })), "atlas_off_peg");
    holds(decide(input({ atlas: atlasQuote(parseUnits("1.01", 18) + 1n), cmc: cmcQuote(1.01) })), "atlas_off_peg");
  });
  it("holds a depeg with the numbers in the detail", () => {
    const d = decide(input({ atlas: atlasQuote("0.98") }));
    holds(d, "atlas_off_peg");
    assert.match(d.detail, /Atlas 0\.98000 is 0\.02000 from 1\.00000/);
    assert.match(d.detail, /0\.01000 peg tolerance/);
  });
  it("holds on an invalid tolerance (NaN, negative, 1 or more)", () => {
    holds(decide(input({ pegTolerance: Number.NaN })), "atlas_off_peg");
    holds(decide(input({ pegTolerance: -0.01 })), "atlas_off_peg");
    holds(decide(input({ pegTolerance: 1 })), "atlas_off_peg");
    holds(decide(input({ pegTolerance: Number.POSITIVE_INFINITY })), "atlas_off_peg");
  });
  it("comes before the CoinMarketCap checks", () => {
    holds(decide(input({ atlas: atlasQuote("1.5"), cmc: null })), "atlas_off_peg");
  });
});

describe("live decide: cmc_unreadable", () => {
  it("holds when cmc is null, keeping the Atlas reading in the detail", () => {
    const d = decide(input({ cmc: null }));
    holds(d, "cmc_unreadable");
    assert.match(d.detail, /0\.99868/);
  });
  it("holds on NaN, negative, zero and infinite prices", () => {
    for (const price of [Number.NaN, -1, -0.99859, 0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      holds(decide(input({ cmc: cmcQuote(price) })), "cmc_unreadable");
    }
  });
  it("holds on a non number price", () => {
    holds(decide(input({ cmc: cmcQuote("0.999" as unknown as number) })), "cmc_unreadable");
  });
  it("holds on the wrong source or symbol", () => {
    holds(decide(input({ cmc: { ...cmcQuote(0.99859), symbol: "USDC" as unknown as "USDT" } })), "cmc_unreadable");
    holds(decide(input({ cmc: { ...cmcQuote(0.99859), source: "Binance" as unknown as "CoinMarketCap" } })), "cmc_unreadable");
  });
  it("holds on a missing, future or stale update time; pays at exactly the limit", () => {
    holds(decide(input({ cmc: cmcQuote(0.99859, { lastUpdated: "" }) })), "cmc_unreadable");
    holds(decide(input({ cmc: cmcQuote(0.99859, { lastUpdated: iso(-1000) }) })), "cmc_unreadable");
    holds(decide(input({ cmc: cmcQuote(0.99859, { lastUpdated: iso(CMC_MAX_AGE_MS + 1) }) })), "cmc_unreadable");
    assertDecision(decide(input({ cmc: cmcQuote(0.99859, { lastUpdated: iso(CMC_MAX_AGE_MS) }) })), "pay", "none");
  });
  it("comes before the CoinMarketCap peg check", () => {
    holds(decide(input({ cmc: cmcQuote(0.5, { lastUpdated: iso(CMC_MAX_AGE_MS + 1000) }) })), "cmc_unreadable");
  });
});

describe("live decide: cmc_off_peg", () => {
  it("holds a CoinMarketCap depeg with the numbers in the detail", () => {
    const d = decide(input({ atlas: atlasQuote("0.99"), cmc: cmcQuote(0.985) }));
    holds(d, "cmc_off_peg");
    assert.match(d.detail, /CoinMarketCap 0\.98500 is 0\.01500 from 1\.00000/);
  });
  it("pays at exactly the boundary and holds just past it", () => {
    assertDecision(decide(input({ atlas: atlasQuote("1.006"), cmc: cmcQuote(1.01) })), "pay", "none");
    holds(decide(input({ atlas: atlasQuote("1.006"), cmc: cmcQuote(1.0100000001) })), "cmc_off_peg");
    holds(decide(input({ atlas: atlasQuote("0.994"), cmc: cmcQuote(0.9899999999) })), "cmc_off_peg");
  });
  it("comes before the disagreement check", () => {
    holds(decide(input({ atlas: atlasQuote("1"), cmc: cmcQuote(1.2) })), "cmc_off_peg");
  });
});

describe("live decide: sources_disagree", () => {
  it("pays at exactly the max gap", () => {
    assertDecision(decide(input({ atlas: atlasQuote("1"), cmc: cmcQuote(0.995) })), "pay", "none");
    assertDecision(decide(input({ atlas: atlasQuote("0.995"), cmc: cmcQuote(1) })), "pay", "none");
  });
  it("holds just past the max gap in either direction", () => {
    holds(decide(input({ atlas: atlasQuote("1"), cmc: cmcQuote(0.99499999) })), "sources_disagree");
    holds(decide(input({ atlas: atlasQuote(parseUnits("1.005", 18) + 1n), cmc: cmcQuote(1) })), "sources_disagree");
  });
  it("holds with both prices and the gap in the detail", () => {
    const d = decide(input({ atlas: atlasQuote("0.99868"), cmc: cmcQuote(0.992) }));
    holds(d, "sources_disagree");
    assert.match(d.detail, /Atlas 0\.99868 and CoinMarketCap 0\.99200 differ by 0\.00668, more than the 0\.00500 limit/);
  });
  it("holds on an invalid gap limit (NaN, negative)", () => {
    holds(decide(input({ maxGap: Number.NaN })), "sources_disagree");
    holds(decide(input({ maxGap: -0.001 })), "sources_disagree");
  });
});

describe("live decide: never throws", () => {
  it("holds instead of throwing on a garbage input", () => {
    const d = decide(null as unknown as DecideInput);
    assert.equal(d.action, "hold");
    assert.notEqual(d.reason, "none");
  });
  it("holds instead of throwing on a garbage atlas object", () => {
    const d = decide(input({ atlas: {} as AtlasQuote }));
    holds(d, "atlas_unreadable");
  });
  it("never pays for any non finite or negative price on either side", () => {
    const bad = [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, -0];
    for (const p of bad) {
      assert.equal(decide(input({ atlas: atlasQuote("1", { price: p }) })).action, "hold");
      assert.equal(decide(input({ cmc: cmcQuote(p) })).action, "hold");
    }
  });
});
