// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  FileStore, GcsStore, LATEST_LIMIT, METADATA_TOKEN_URL, StoreError, secretValues, serialiseRun, storeFromEnv,
} from "../../live/store.js";
import type { LiveRun, PendingRun } from "../../live/types.js";

const pending = (run_id: string): PendingRun => ({
  run_id, started_at: "2026-12-06T08:17:00.000Z", invoice_ref: "atlas-live-2026-12-06T08Z", approval_digest: `0x${"d".repeat(64)}`,
  salt: `0x${"5".repeat(64)}`, seal_authorize_action_id: "act_1", agent: `0x${"a".repeat(40)}`, vault: `0x${"b".repeat(40)}`,
});

function run(i: number, extra: Partial<LiveRun> = {}): LiveRun {
  const t = new Date(Date.UTC(2026, 11, 6, 0, 0) + i * 3_600_000).toISOString();
  return {
    run_id: `${t}-r${i}`,
    started_at: t,
    finished_at: t,
    network: { payment_chain_id: 97, price_chain_id: 56 },
    atlas: null,
    atlas_error: "Atlas RPC returned the wrong chain",
    cmc: null,
    cmc_error: null,
    decision: { action: "hold", reason: "atlas_unreadable", detail: "Atlas could not be read" },
    vault: { status: "not_sent", reason: "", tx: null, block: null },
    approval: null,
    seal_authorize: null,
    seal_outcome: null,
    seal_hold: null,
    labels: ["testnet payment", "test token", "dry run"],
    ...extra,
  };
}

describe("serialiseRun", () => {
  it("refuses a run carrying a secret env value or bearer token", () => {
    const secret = "sk_live_abcdefghijklmnop";
    assert.throws(() => serialiseRun(run(1, { cmc_error: `failed with ${secret}` }), [secret]), StoreError);
    assert.throws(() => serialiseRun(run(1, { cmc_error: "Authorization: Bearer abcdefghijkl" }), []), StoreError);
    assert.doesNotThrow(() => serialiseRun(run(1), [secret]));
  });
  it("refuses unsafe run ids", () => {
    assert.throws(() => serialiseRun(run(1, { run_id: "../../etc" }), []), StoreError);
    assert.throws(() => serialiseRun(run(1, { run_id: "" }), []), StoreError);
  });
  it("collects only secret-looking env names with long values", () => {
    const got = secretValues({ SEAL_API_KEY: "abcdefghijklmnop", CMC_API_KEY: "short", HOME: "/Users/someone/long/path",
      ATLAS_BSC_RPC_URL: "https://rpc.example/v1/key123456" });
    assert.deepEqual(got.sort(), ["abcdefghijklmnop", "https://rpc.example/v1/key123456"].sort());
  });
  it("does not treat public addresses as secrets", () => {
    const token = "0x3b6875dac9c9a42958f63cd541f8f410fb777595";
    const env = { TOKEN_ADDRESS: token, VAULT_ADDRESS: `0x${"1".repeat(40)}`, SUPPLIER_ADDRESS: `0x${"2".repeat(40)}`, AGENT_PRIVATE_KEY: `0x${"9".repeat(64)}` };
    assert.deepEqual(secretValues(env), [env.AGENT_PRIVATE_KEY]);
    // A run that carries the token address stores; one that carries the key does not.
    assert.doesNotThrow(() => serialiseRun(run(1, { cmc_error: `token ${token}` }), secretValues(env)));
    assert.throws(() => serialiseRun(run(1, { cmc_error: env.AGENT_PRIVATE_KEY }), secretValues(env)), StoreError);
  });
});

describe("FileStore", () => {
  let dir: string;
  before(() => { dir = mkdtempSync(join(tmpdir(), "atlas-store-")); });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("returns nothing for a missing file", async () => {
    assert.deepEqual(await new FileStore(join(dir, "none.jsonl"), () => []).latest(5), []);
  });

  it("appends JSON lines and reads newest first", async () => {
    const path = join(dir, "nested", "runs.jsonl");
    const s = new FileStore(path, () => []);
    for (let i = 0; i < 5; i++) await s.append(run(i));
    const lines = readFileSync(path, "utf8").trim().split("\n");
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(lines[0]).run_id, run(0).run_id);
    const latest = await s.latest(3);
    assert.deepEqual(latest.map((r) => r.run_id), [run(4).run_id, run(3).run_id, run(2).run_id]);
    assert.equal((await s.latest(0)).length, 0);
    assert.equal((await s.latest(100)).length, 5);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it("is append only and skips a torn line", async () => {
    const path = join(dir, "torn.jsonl");
    writeFileSync(path, JSON.stringify(run(1)) + "\n");
    const s = new FileStore(path, () => []);
    await s.append(run(2));
    appendFileSync(path, '{"run_id":"half');
    const all = await s.latest(10);
    assert.deepEqual(all.map((r) => r.run_id), [run(2).run_id, run(1).run_id]);
  });

  it("marks, lists and clears a pending run", async () => {
    const s = new FileStore(join(dir, "pend", "runs.jsonl"), () => []);
    assert.deepEqual(await s.listPending(), []);
    await s.markPending(pending("2026-12-06T08:17:00.000Z-aa"));
    await s.markPending(pending("2026-12-06T08:17:01.000Z-bb"));
    assert.deepEqual(await s.listPending(), ["2026-12-06T08:17:00.000Z-aa", "2026-12-06T08:17:01.000Z-bb"]);
    await s.clearPending("2026-12-06T08:17:00.000Z-aa");
    await s.clearPending("2026-12-06T08:17:00.000Z-aa"); // clearing twice is not an error
    assert.deepEqual(await s.listPending(), ["2026-12-06T08:17:01.000Z-bb"]);
    await assert.rejects(s.markPending(pending("../escape")), StoreError);
    await assert.rejects(new FileStore(join(dir, "pend2", "runs.jsonl"), () => ["act_1"]).markPending(pending("x")), StoreError);
  });

  it("does not write a run that contains a secret", async () => {
    const path = join(dir, "secret.jsonl");
    const s = new FileStore(path, () => ["topsecretvalue123"]);
    await assert.rejects(s.append(run(1, { cmc_error: "key topsecretvalue123 rejected" })), StoreError);
    assert.deepEqual(await s.latest(5), []);
  });
});

type Call = { url: string; init?: RequestInit };

function fakeGcs() {
  const objects = new Map<string, { body: string; meta: Record<string, unknown>; generation: number; acl?: string | null }>();
  const calls: Call[] = [];
  let gen = 100;
  let tokenCalls = 0;
  let conflictOnce = false;
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const h = new Headers(init?.headers);
    if (url === METADATA_TOKEN_URL) {
      assert.equal(h.get("Metadata-Flavor"), "Google");
      tokenCalls++;
      return Response.json({ access_token: `tok${tokenCalls}`, expires_in: 3599, token_type: "Bearer" });
    }
    assert.match(h.get("Authorization") ?? "", /^Bearer tok\d+$/);
    const read = url.match(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\/([^?]+)\?alt=media$/);
    if (read) {
      const o = objects.get(decodeURIComponent(read[2]));
      if (!o) return new Response("not found", { status: 404 });
      return new Response(o.body, { status: 200, headers: { "x-goog-generation": String(o.generation) } });
    }
    const up = url.match(/^https:\/\/storage\.googleapis\.com\/upload\/storage\/v1\/b\/([^/]+)\/o\?(.*)$/);
    if (up && init?.method === "POST") {
      const q = new URLSearchParams(up[2]);
      assert.equal(q.get("uploadType"), "multipart");
      const boundary = (h.get("Content-Type") ?? "").match(/boundary=(.+)$/)![1];
      const parts = String(init.body).split(`--${boundary}`).slice(1, 3)
        .map((p) => p.slice(p.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, ""));
      const meta = JSON.parse(parts[0]) as Record<string, unknown>;
      const name = String(meta.name);
      const existing = objects.get(name);
      const want = q.get("ifGenerationMatch");
      if (conflictOnce && name.endsWith("latest.json")) {
        conflictOnce = false;
        return new Response("precondition", { status: 412 });
      }
      if (want !== null && String(existing ? existing.generation : 0) !== want) return new Response("precondition", { status: 412 });
      objects.set(name, { body: parts[1], meta, generation: ++gen, acl: q.get("predefinedAcl") });
      return Response.json({ name, generation: String(gen) });
    }
    const del = url.match(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\/([^?]+)$/);
    if (del && init?.method === "DELETE") {
      return new Response(null, { status: objects.delete(decodeURIComponent(del[2])) ? 204 : 404 });
    }
    const list = url.match(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\?(.*)$/);
    if (list && (init?.method ?? "GET") === "GET") {
      const prefix = new URLSearchParams(list[2]).get("prefix") ?? "";
      return Response.json({ items: [...objects.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })) });
    }
    return new Response("unexpected", { status: 500 });
  };
  return { f, objects, calls, tokens: () => tokenCalls, conflict: () => { conflictOnce = true; } };
}

describe("GcsStore", () => {
  it("writes each run object and a trimmed latest.json, newest first", async () => {
    const g = fakeGcs();
    const s = new GcsStore("atlas-live-bucket", "atlas/live", { fetch: g.f, secrets: () => [] });
    for (let i = 0; i < LATEST_LIMIT + 3; i++) await s.append(run(i));
    const one = g.objects.get(`atlas/live/runs/${run(0).run_id}.json`)!;
    assert.equal(JSON.parse(one.body).run_id, run(0).run_id);
    assert.equal(one.meta.contentType, "application/json");
    const latest = g.objects.get("atlas/live/latest.json")!;
    assert.equal(latest.meta.contentType, "application/json");
    assert.equal(latest.meta.cacheControl, "public, max-age=60");
    assert.equal(latest.acl, "publicRead", "latest.json is the one public object");
    assert.equal(one.acl, null, "per-run objects keep the private default ACL");
    assert.equal(one.meta.cacheControl, "private, max-age=0");
    const arr = JSON.parse(latest.body) as LiveRun[];
    assert.ok(Array.isArray(arr));
    assert.equal(arr.length, LATEST_LIMIT);
    assert.equal(arr[0].run_id, run(LATEST_LIMIT + 2).run_id);
    assert.equal(arr[LATEST_LIMIT - 1].run_id, run(3).run_id);
    assert.equal(g.tokens(), 1, "token is cached across calls");
    const got = await s.latest(2);
    assert.deepEqual(got.map((r) => r.run_id), [run(LATEST_LIMIT + 2).run_id, run(LATEST_LIMIT + 1).run_id]);
    assert.equal((await s.latest(500)).length, LATEST_LIMIT);
  });

  it("returns nothing before the first run and replaces a retried run id", async () => {
    const g = fakeGcs();
    const s = new GcsStore("atlas-live-bucket", "", { fetch: g.f, secrets: () => [] });
    assert.deepEqual(await s.latest(5), []);
    await s.append(run(1));
    await s.append(run(1, { cmc_error: "retry" }));
    const arr = JSON.parse(g.objects.get("latest.json")!.body) as LiveRun[];
    assert.equal(arr.length, 1);
    assert.equal(arr[0].cmc_error, "retry");
  });

  it("retries the latest.json rewrite once on a generation conflict", async () => {
    const g = fakeGcs();
    const s = new GcsStore("atlas-live-bucket", "p", { fetch: g.f, secrets: () => [] });
    await s.append(run(1));
    g.conflict();
    await s.append(run(2));
    const arr = JSON.parse(g.objects.get("p/latest.json")!.body) as LiveRun[];
    assert.deepEqual(arr.map((r) => r.run_id), [run(2).run_id, run(1).run_id]);
  });

  it("refreshes an expired token", async () => {
    const g = fakeGcs();
    let now = 0;
    const s = new GcsStore("atlas-live-bucket", "p", { fetch: g.f, secrets: () => [], now: () => now });
    await s.latest(1);
    now += 3600 * 1000;
    await s.latest(1);
    assert.equal(g.tokens(), 2);
  });

  it("fails closed on metadata or storage errors and never sends a secret", async () => {
    const bad = async () => new Response("no", { status: 403 });
    await assert.rejects(new GcsStore("atlas-live-bucket", "p", { fetch: bad, secrets: () => [] }).append(run(1)), StoreError);
    const g = fakeGcs();
    const s = new GcsStore("atlas-live-bucket", "p", { fetch: g.f, secrets: () => ["supersecretkey99"] });
    await assert.rejects(s.append(run(1, { cmc_error: "supersecretkey99" })), StoreError);
    assert.equal(g.calls.length, 0, "nothing is sent when a secret is found");
  });

  it("writes a private pending marker, lists it and deletes it", async () => {
    const g = fakeGcs();
    const s = new GcsStore("atlas-live-bucket", "p", { fetch: g.f, secrets: () => [] });
    const id = "2026-12-06T08:17:00.000Z-aa";
    await s.markPending(pending(id));
    const o = g.objects.get(`p/pending/${id}.json`)!;
    assert.equal(JSON.parse(o.body).approval_digest, pending(id).approval_digest);
    assert.equal(o.acl, null, "the pending marker is never public");
    assert.deepEqual(await s.listPending(), [id]);
    await s.clearPending(id);
    await s.clearPending(id); // already gone: 404 is fine
    assert.deepEqual(await s.listPending(), []);
    const bad = async () => new Response("no", { status: 403 });
    await assert.rejects(new GcsStore("atlas-live-bucket", "p", { fetch: bad, secrets: () => [] }).markPending(pending(id)), StoreError);
  });

  it("rejects bad bucket names and path traversal", () => {
    assert.throws(() => new GcsStore("Bad Bucket", "p"), StoreError);
    assert.throws(() => new GcsStore("atlas-live-bucket", "a/../b"), StoreError);
  });
});

describe("storeFromEnv", () => {
  it("parses file and gcs specs", () => {
    const f = storeFromEnv({ ATLAS_RUNS_STORE: "file:/tmp/x/runs.jsonl" });
    assert.ok(f instanceof FileStore);
    assert.equal((f as FileStore).path, "/tmp/x/runs.jsonl");
    const g = storeFromEnv({ ATLAS_RUNS_STORE: "gcs:atlas-live-bucket/atlas/live" });
    assert.ok(g instanceof GcsStore);
    assert.equal((g as GcsStore).bucket, "atlas-live-bucket");
    assert.equal((g as GcsStore).prefix, "atlas/live");
    assert.ok(storeFromEnv({}) instanceof FileStore);
    assert.throws(() => storeFromEnv({ ATLAS_RUNS_STORE: "s3:bucket" }), StoreError);
  });
});
