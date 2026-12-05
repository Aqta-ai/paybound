// SPDX-License-Identifier: Apache-2.0
// The page API (site/api/atlas-runs.js): what it shows and what it drops. No network: fetch is a fake.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { canonical, sha256Hex } from "../../live/record.js";

const { default: handler } = await import(new URL("../../site/api/atlas-runs.js", import.meta.url).href);
const sample = (): any[] => JSON.parse(readFileSync(new URL("../../site/samples/atlas-runs-sample.json", import.meta.url), "utf8"));
// The sample with its sample labels removed: the shape a real run has.
const real = (): any[] => sample().map((r) => ({ ...r, labels: r.labels.filter((l: string) => !/sample/i.test(l)) })).map(rehash);

// Labels are part of the Seal args, so changing them means recomputing the hashes the records bind.
function rehash(r: any): any {
  for (const k of ["seal_authorize", "seal_hold", "seal_outcome"]) {
    const s = r[k];
    if (!s) continue;
    if ("labels" in s.args) s.args.labels = r.labels;
    if (!s.ref) continue;
    const h = sha256Hex(canonical(s.args));
    s.ref.args_hash = h;
    s.ref.record.args_hash = h;
  }
  return r;
}

const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ["VERCEL_ENV", "ATLAS_RUNS_URL"]) if (realEnv[k] === undefined) delete process.env[k]; else process.env[k] = realEnv[k];
});

async function call(data: unknown, env: { VERCEL_ENV?: string; ATLAS_RUNS_URL?: string } = {}, method = "GET") {
  process.env.ATLAS_RUNS_URL = env.ATLAS_RUNS_URL ?? "https://storage.invalid/bucket/runs/latest.json";
  if (env.VERCEL_ENV) process.env.VERCEL_ENV = env.VERCEL_ENV; else delete process.env.VERCEL_ENV;
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; return Response.json(data); }) as typeof fetch;
  const out: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
  const res = {
    setHeader(k: string, v: string) { out.headers[k] = v; },
    status(s: number) { out.status = s; return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  await handler({ method }, res);
  return { ...out, fetched };
}

const ids = (body: any) => body.runs.map((r: any) => r.run_id);

describe("atlas-runs API", () => {
  it("shows every real-shaped run in production, rebuilt from the allowlist", async () => {
    const data = real();
    data[0].injected = "<script>alert(1)</script>";
    data[0].vault.extra = "x";
    const r = await call(data, { VERCEL_ENV: "production" });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "ok");
    assert.equal(r.body.runs.length, data.length);
    assert.ok(!JSON.stringify(r.body).includes("injected") && !JSON.stringify(r.body).includes('"extra"'));
    const paid = r.body.runs.find((x: any) => x.vault.status === "paid");
    assert.equal(paid.seal_authorize.ref.outcome, "ALLOWED");
    assert.equal(paid.seal_outcome.args.authorize_action_id, paid.seal_authorize.ref.action_id);
    assert.equal(paid.approval.signer_kind, "scripted testnet approver key");
  });

  it("never shows a dry run, in any environment", async () => {
    for (const VERCEL_ENV of [undefined, "preview", "production"]) {
      const data = real();
      data[0].labels.push("dry run");
      rehash(data[0]);
      const r = await call(data, { VERCEL_ENV });
      assert.equal(r.body.runs.length, data.length - 1);
      assert.ok(!ids(r.body).includes(data[0].run_id));
    }
  });

  it("serves sample data only outside Vercel production and preview", async () => {
    assert.equal((await call(sample())).body.runs.length, sample().length);
    for (const VERCEL_ENV of ["production", "preview"]) {
      assert.equal((await call(sample(), { VERCEL_ENV })).body.runs.length, 0, "runs labelled sample are dropped");
      const viaUrl = await call(real(), { VERCEL_ENV, ATLAS_RUNS_URL: "https://paybound.aqta.ai/samples/atlas-runs-sample.json" });
      assert.deepEqual(viaUrl.body, { runs: [], status: "unavailable" });
      assert.equal(viaUrl.fetched, 0, "a sample URL is not even fetched");
    }
  });

  it("drops a run with a transaction but no ALLOWED Seal record made before it", async () => {
    const cases: ((r: any) => void)[] = [
      (r) => { r.seal_authorize.ref = null; r.seal_outcome = null; },
      (r) => { r.seal_authorize.ref.outcome = "BLOCKED"; r.seal_authorize.ref.record.outcome = "BLOCKED"; },
      (r) => { r.seal_authorize = null; r.seal_outcome = null; },
      (r) => { r.seal_authorize.args.amount = "999999"; }, // args no longer match the record's args_hash
      (r) => { r.seal_authorize.ref.record.tool = "bnb.vault.atlas_live_run.hold"; },
      (r) => { r.seal_authorize.ref.outcome = "allowed"; },
    ];
    for (const tamper of cases) {
      const data = real();
      const paid = data.find((x) => x.vault.status === "paid");
      tamper(paid);
      const r = await call(data, { VERCEL_ENV: "production" });
      assert.ok(!ids(r.body).includes(paid.run_id));
      assert.equal(r.body.runs.length, data.length - 1);
    }
  });

  it("drops a hold that carries a payment, and a pay decision without its approval", async () => {
    const data = real();
    const hold = data.find((x) => x.decision.action === "hold");
    const paid = data.find((x) => x.vault.status === "paid");
    hold.vault = { ...paid.vault };
    const pay = data.find((x) => x.vault.reason === "Seal refused");
    pay.approval = null;
    const r = await call(data, { VERCEL_ENV: "production" });
    assert.ok(!ids(r.body).includes(hold.run_id));
    assert.ok(!ids(r.body).includes(pay.run_id));
  });

  it("drops an outcome record that does not match the run", async () => {
    for (const tamper of [
      (r: any) => { r.seal_outcome.args.authorize_action_id = "someone-else"; },
      (r: any) => { r.seal_outcome.args.vault_status = "refused"; },
      (r: any) => { r.vault.tx = `0x${"e".repeat(64)}`; },
    ]) {
      const data = real();
      const paid = data.find((x) => x.vault.status === "paid");
      tamper(paid);
      rehash(paid);
      assert.ok(!ids((await call(data, { VERCEL_ENV: "production" })).body).includes(paid.run_id));
    }
  });

  it("accepts each vault status only in its valid shape", async () => {
    const mk = (vault: any) => {
      const data = real();
      const paid = data.find((x) => x.vault.status === "paid");
      paid.vault = vault;
      paid.seal_outcome.args = { ...paid.seal_outcome.args, vault_status: vault.status, vault_reason: vault.reason, vault_tx: vault.tx ?? "", vault_block: vault.block ?? "" };
      rehash(paid);
      return { data, id: paid.run_id };
    };
    const tx = `0x${"1".repeat(64)}`;
    const shown = async (vault: any) => { const { data, id } = mk(vault); return ids((await call(data, { VERCEL_ENV: "production" })).body).includes(id); };
    assert.equal(await shown({ status: "unconfirmed", reason: "no receipt within 90 seconds", tx, block: null }), true);
    assert.equal(await shown({ status: "reverted", reason: "transaction reverted", tx, block: "5" }), true);
    assert.equal(await shown({ status: "reverted", reason: "transaction reverted", tx, block: null }), false);
    assert.equal(await shown({ status: "paid", reason: "", tx, block: null }), false);
    assert.equal(await shown({ status: "paid", reason: "", tx: null, block: null }), false);
    assert.equal(await shown({ status: "not_sent", reason: "", tx, block: null }), false);
    assert.equal(await shown({ status: "pending", reason: "", tx, block: "5" }), false);
  });

  it("drops runs in the retired shape and answers unavailable on bad input", async () => {
    const old = { ...real()[0], seal_args: null, seal: null, seal_error: null };
    delete old.seal_authorize;
    assert.equal((await call([old], { VERCEL_ENV: "production" })).body.runs.length, 0);
    assert.deepEqual((await call({ not: "an array" })).body, { runs: [], status: "unavailable" });
    assert.deepEqual((await call(real(), { ATLAS_RUNS_URL: "ftp://x" })).body, { runs: [], status: "unavailable" });
    const post = await call(real(), {}, "POST");
    assert.equal(post.status, 405);
  });
});
