// SPDX-License-Identifier: Apache-2.0
// Pay or hold for one live run. Pure: no I/O, no clock reads (the caller passes `now`).
//
// Market data can hold a payment; it never approves one. A "pay" decision means just that neither
// price source gave a reason to hold the payment a person already approved. Anything that is
// missing, malformed, out of range or not a finite number holds.
//
// Prices are compared in the feed's 18 decimal units, as agent/market.ts does, so a reading one
// unit past a threshold cannot be rounded back inside it by floating point arithmetic.
import { formatUnits, parseUnits } from "viem";
import type { DecideInput, Decision, HoldReason } from "./types.js";

/** CoinMarketCap quotes older than this hold the payment (same limit as agent/market.ts). */
export const CMC_MAX_AGE_MS = 300_000;

const DECIMALS = 18;
const ONE_DOLLAR = 10n ** 18n;
const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 18 });

// A finite, non negative number in 18 decimal units, or null.
function units(value: number): bigint | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  try {
    return parseUnits(decimal.format(value), DECIMALS);
  } catch {
    return null;
  }
}

const abs = (v: bigint) => (v < 0n ? -v : v);
const show = (v: bigint) => Number(formatUnits(v, DECIMALS)).toFixed(5);
const showNum = (v: number) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(5) : String(v));
const seconds = (ms: number) => String(Math.round(ms / 1000));
const hold = (reason: Exclude<HoldReason, "none">, detail: string): Decision => ({ action: "hold", reason, detail });

// The Atlas reading in 18 decimal units, or null when the quote is not internally consistent.
function atlasUnits(atlas: NonNullable<DecideInput["atlas"]>): bigint | null {
  if (atlas.source !== "Atlas" || atlas.symbol !== "USDT" || atlas.chainId !== 56 || atlas.decimals !== 18) return null;
  if (typeof atlas.answer !== "string" || !/^[1-9][0-9]{0,76}$/.test(atlas.answer)) return null;
  if (typeof atlas.price !== "number" || !Number.isFinite(atlas.price) || atlas.price <= 0) return null;
  const answer = BigInt(atlas.answer);
  // price is derived from answer by readAtlasQuote; a mismatch means the quote was altered.
  if (Number(formatUnits(answer, DECIMALS)) !== atlas.price) return null;
  return answer;
}

function decideUnchecked(input: DecideInput): Decision {
  const { atlas, cmc, now, maxAtlasAgeMs, pegTolerance, maxGap } = input;
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  const tolerance = Number.isFinite(pegTolerance) && pegTolerance < 1 ? units(pegTolerance) : null;
  const gapLimit = units(maxGap);

  // 1. Atlas readable.
  if (atlas === null || atlas === undefined) {
    return hold("atlas_unreadable", "The Atlas USDT/USD price could not be read, so the payment is held.");
  }
  const a = atlasUnits(atlas);
  if (a === null) {
    return hold("atlas_unreadable", `The Atlas reading is malformed (price ${showNum(atlas.price)}, answer ${String(atlas.answer)}), so the payment is held.`);
  }

  // 2. Atlas fresh. A future timestamp, an unreadable time or an invalid limit also hold.
  const updatedMs = typeof atlas.lastUpdated === "string" ? Date.parse(atlas.lastUpdated) : Number.NaN;
  const age = nowMs - updatedMs;
  if (!Number.isFinite(nowMs) || !Number.isFinite(updatedMs)) {
    return hold("atlas_stale", `The Atlas update time ${String(atlas.lastUpdated)} could not be compared with the check time, so the payment is held.`);
  }
  if (age < 0) {
    return hold("atlas_stale", `The Atlas update time ${atlas.lastUpdated} is ${seconds(-age)} seconds after the check time, so the payment is held.`);
  }
  if (!(Number.isFinite(maxAtlasAgeMs) && maxAtlasAgeMs > 0 && age <= maxAtlasAgeMs)) {
    return hold("atlas_stale", `The Atlas price ${show(a)} was last updated ${seconds(age)} seconds ago, beyond the ${seconds(maxAtlasAgeMs)} second limit.`);
  }

  // 3. Atlas on peg.
  const atlasOff = abs(a - ONE_DOLLAR);
  if (tolerance === null || atlasOff > tolerance) {
    return hold("atlas_off_peg", `Atlas ${show(a)} is ${show(atlasOff)} from 1.00000, outside the ${showNum(pegTolerance)} peg tolerance.`);
  }

  // 4. CoinMarketCap readable and fresh.
  if (cmc === null || cmc === undefined) {
    return hold("cmc_unreadable", `The CoinMarketCap USDT price could not be read (Atlas ${show(a)}), so the payment is held.`);
  }
  const c = cmc.source === "CoinMarketCap" && cmc.symbol === "USDT" && cmc.price > 0 ? units(cmc.price) : null;
  if (c === null || c === 0n) {
    return hold("cmc_unreadable", `The CoinMarketCap USDT price ${showNum(cmc.price)} is not a valid positive number, so the payment is held.`);
  }
  const cmcUpdatedMs = typeof cmc.lastUpdated === "string" ? Date.parse(cmc.lastUpdated) : Number.NaN;
  const cmcAge = nowMs - cmcUpdatedMs;
  if (!Number.isFinite(cmcUpdatedMs) || cmcAge < 0 || cmcAge > CMC_MAX_AGE_MS) {
    return hold("cmc_unreadable", `The CoinMarketCap price ${show(c)} has a missing, future or stale update time (${String(cmc.lastUpdated)}), so the payment is held.`);
  }

  // 5. CoinMarketCap on peg.
  const cmcOff = abs(c - ONE_DOLLAR);
  if (cmcOff > tolerance) {
    return hold("cmc_off_peg", `CoinMarketCap ${show(c)} is ${show(cmcOff)} from 1.00000, outside the ${showNum(pegTolerance)} peg tolerance.`);
  }

  // 6. The two sources agree.
  const gap = abs(a - c);
  if (gapLimit === null || gap > gapLimit) {
    return hold("sources_disagree", `Atlas ${show(a)} and CoinMarketCap ${show(c)} differ by ${show(gap)}, more than the ${showNum(maxGap)} limit.`);
  }

  return {
    action: "pay",
    reason: "none",
    detail: `Atlas ${show(a)}, CoinMarketCap ${show(c)}, gap ${show(gap)}, within the ${showNum(maxGap)} limit and the ${showNum(pegTolerance)} peg tolerance.`,
  };
}

/** Pay or hold, per live/types.ts. Never throws: an unexpected error holds the payment. */
export function decide(input: DecideInput): Decision {
  try {
    return decideUnchecked(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return hold("atlas_unreadable", `The price check could not complete (${message.replace(/\s+/g, " ").slice(0, 120)}), so the payment is held.`);
  }
}
