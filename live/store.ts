// SPDX-License-Identifier: Apache-2.0
// Where finished Atlas live runs are kept. Two backends behind one interface:
//   file:<path>            JSON lines, append only, for local runs and tests.
//   gcs:<bucket>/<prefix>  Google Cloud Storage from Cloud Run, using the metadata server token and
//                          the GCS JSON API over fetch (no new dependencies). Each run is written
//                          once as <prefix>/runs/<run_id>.json, and <prefix>/latest.json is rewritten
//                          with the newest LATEST_LIMIT runs, newest first. The public page reads
//                          latest.json, which is a plain JSON array of LiveRun.
//                          Before a transaction is signed, <prefix>/pending/<run_id>.json is written;
//                          it is deleted once the run is stored. A pending object that stays is a
//                          run that was killed after it may have sent a transaction.
// A run must never carry a secret. Before anything is written, the serialised run is checked
// against the values of secret-looking environment variables; a match refuses the write.
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { LiveRun, PendingRun } from "./types.js";

export interface RunStore {
  append(run: LiveRun): Promise<void>;
  latest(n: number): Promise<LiveRun[]>;
  // Written before a transaction is signed. A failure here means the run must not pay.
  markPending(p: PendingRun): Promise<void>;
  // Removed once the finished run is stored.
  clearPending(run_id: string): Promise<void>;
  // run_ids that were marked pending and never cleared.
  listPending(): Promise<string[]>;
}

export const LATEST_LIMIT = 48;
export const DEFAULT_STORE = "file:.atlas-live/runs.jsonl";
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL|RPC_URL)/i;
// Public values whose names look secret: TOKEN_ADDRESS is the test token's contract address.
const PUBLIC_NAME = /_ADDRESS$/i;

export class StoreError extends Error {}

// Values of environment variables whose names look secret. RPC URLs are included because hosted
// RPC providers put the API key in the path. Short values are ignored to avoid false matches.
export function secretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_NAME.test(name) || PUBLIC_NAME.test(name)) continue;
    const v = value.trim();
    if (v.length >= 12) out.push(v);
  }
  return out;
}

// Serialise a run for storage, refusing it when it is malformed or contains a secret value.
// The error names the variable only by position, never the value.
export function serialiseRun(run: LiveRun, secrets: string[] = secretValues()): string {
  if (!run || typeof run !== "object" || typeof run.run_id !== "string" || !RUN_ID.test(run.run_id)) {
    throw new StoreError("run_id is missing or has characters outside A-Z a-z 0-9 . _ : -");
  }
  const text = JSON.stringify(run);
  if (/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/.test(text)) throw new StoreError("run contains a bearer token; not stored");
  for (const s of secrets) {
    if (text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1))) {
      throw new StoreError("run contains the value of a secret environment variable; not stored");
    }
  }
  return text;
}

// Serialise a pending marker with the same checks as a run.
export function serialisePending(p: PendingRun, secrets: string[] = secretValues()): string {
  if (!p || typeof p !== "object" || typeof p.run_id !== "string" || !RUN_ID.test(p.run_id)) {
    throw new StoreError("pending run_id is missing or has characters outside A-Z a-z 0-9 . _ : -");
  }
  const text = JSON.stringify(p);
  for (const s of secrets) {
    if (text.includes(s)) throw new StoreError("pending marker contains the value of a secret environment variable; not stored");
  }
  return text;
}

function isRun(v: unknown): v is LiveRun {
  return !!v && typeof v === "object" && typeof (v as LiveRun).run_id === "string" &&
    typeof (v as LiveRun).started_at === "string";
}

function newestFirst(runs: LiveRun[]): LiveRun[] {
  // Stable sort on started_at, newest first; ties keep their given order.
  return runs
    .map((r, i) => ({ r, i, t: Date.parse(r.started_at) }))
    .sort((a, b) => (Number.isFinite(b.t) ? b.t : -Infinity) - (Number.isFinite(a.t) ? a.t : -Infinity) || a.i - b.i)
    .map((x) => x.r);
}

function clampN(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export class FileStore implements RunStore {
  readonly path: string;
  constructor(path: string, private readonly secrets: () => string[] = () => secretValues()) {
    if (!path) throw new StoreError("file store needs a path");
    this.path = resolve(path);
  }

  async append(run: LiveRun): Promise<void> {
    const line = serialiseRun(run, this.secrets());
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, line + "\n", { encoding: "utf8", mode: 0o600 });
  }

  async latest(n: number): Promise<LiveRun[]> {
    const want = clampN(n);
    if (want === 0) return [];
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const runs: LiveRun[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line);
        if (isRun(v)) runs.push(v);
      } catch {
        // A torn final line from an interrupted write is skipped, not fatal.
      }
    }
    // Append order is the record of what happened; newest is the last line.
    return runs.reverse().slice(0, want);
  }

  private pendingPath(run_id: string): string {
    if (!RUN_ID.test(run_id)) throw new StoreError("invalid run_id");
    return resolve(`${this.path}.pending`, `${run_id}.json`);
  }

  async markPending(p: PendingRun): Promise<void> {
    const text = serialisePending(p, this.secrets());
    const file = this.pendingPath(p.run_id);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text + "\n", { encoding: "utf8", mode: 0o600 });
  }

  async clearPending(run_id: string): Promise<void> {
    await rm(this.pendingPath(run_id), { force: true });
  }

  async listPending(): Promise<string[]> {
    try {
      return (await readdir(`${this.path}.pending`)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type GcsOptions = {
  fetch?: FetchLike;
  now?: () => number;
  secrets?: () => string[];
  tokenUrl?: string;
  apiBase?: string; // https://storage.googleapis.com
};

export const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const TIMEOUT_MS = 10_000;

export class GcsStore implements RunStore {
  readonly bucket: string;
  readonly prefix: string;
  private readonly f: FetchLike;
  private readonly now: () => number;
  private readonly secrets: () => string[];
  private readonly tokenUrl: string;
  private readonly apiBase: string;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(bucket: string, prefix: string, opts: GcsOptions = {}) {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) throw new StoreError("invalid GCS bucket name");
    const p = prefix.replace(/^\/+|\/+$/g, "");
    if (p.split("/").some((s) => s === "." || s === "..")) throw new StoreError("invalid GCS prefix");
    this.bucket = bucket;
    this.prefix = p;
    this.f = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
    this.secrets = opts.secrets ?? (() => secretValues());
    this.tokenUrl = opts.tokenUrl ?? METADATA_TOKEN_URL;
    this.apiBase = (opts.apiBase ?? "https://storage.googleapis.com").replace(/\/+$/, "");
  }

  objectName(rel: string): string {
    return this.prefix ? `${this.prefix}/${rel}` : rel;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    const r = await this.f(this.tokenUrl, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new StoreError(`metadata token request failed with HTTP ${r.status}`);
    const j = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof j.access_token !== "string" || !j.access_token) throw new StoreError("metadata server returned no access token");
    const ttl = typeof j.expires_in === "number" && j.expires_in > 0 ? j.expires_in : 300;
    // Refresh a minute early so a token never expires mid-request.
    this.token = { value: j.access_token, expiresAt: this.now() + Math.max(0, ttl - 60) * 1000 };
    return j.access_token;
  }

  // Reads latest.json. Returns its runs and generation (0 when the object does not exist yet),
  // so the rewrite can be conditional on nobody else having changed it in between.
  private async readLatest(token: string): Promise<{ runs: LiveRun[]; generation: string }> {
    const url = `${this.apiBase}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/` +
      `${encodeURIComponent(this.objectName("latest.json"))}?alt=media`;
    const r = await this.f(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 404) return { runs: [], generation: "0" };
    if (!r.ok) throw new StoreError(`reading latest.json failed with HTTP ${r.status}`);
    const generation = r.headers.get("x-goog-generation") ?? "";
    let body: unknown;
    try {
      body = await r.json();
    } catch {
      throw new StoreError("latest.json is not valid JSON");
    }
    const list = Array.isArray(body) ? body : [];
    return { runs: list.filter(isRun), generation };
  }

  // publicRead is set on latest.json alone (fine-grained bucket, see live/RUNBOOK.md); per-run
  // objects keep the bucket's private default ACL.
  private async upload(token: string, name: string, body: string, cacheControl: string, ifGenerationMatch?: string, publicRead = false): Promise<Response> {
    const boundary = `atlas-live-${Math.random().toString(36).slice(2)}${this.now().toString(36)}`;
    const meta = JSON.stringify({ name, contentType: "application/json", cacheControl });
    const multipart =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--\r\n`;
    const q = new URLSearchParams({ uploadType: "multipart" });
    if (ifGenerationMatch !== undefined && /^\d+$/.test(ifGenerationMatch)) q.set("ifGenerationMatch", ifGenerationMatch);
    if (publicRead) q.set("predefinedAcl", "publicRead");
    return this.f(`${this.apiBase}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${q}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async append(run: LiveRun): Promise<void> {
    const text = serialiseRun(run, this.secrets());
    const token = await this.accessToken();
    // The per-run object is the durable copy and is never rewritten afterwards.
    const one = await this.upload(token, this.objectName(`runs/${run.run_id}.json`), text, "private, max-age=0");
    if (!one.ok) throw new StoreError(`writing run object failed with HTTP ${one.status}`);
    const clean = JSON.parse(text) as LiveRun;
    // Two attempts at the conditional rewrite of latest.json; a concurrent writer causes HTTP 412.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { runs, generation } = await this.readLatest(token);
      const merged = newestFirst([clean, ...runs.filter((r) => r.run_id !== clean.run_id)]).slice(0, LATEST_LIMIT);
      const r = await this.upload(token, this.objectName("latest.json"), JSON.stringify(merged), "public, max-age=60", generation || undefined, true);
      if (r.ok) return;
      if (r.status !== 412) throw new StoreError(`writing latest.json failed with HTTP ${r.status}`);
    }
    throw new StoreError("latest.json changed during the update twice; run object was written, index was not");
  }

  async latest(n: number): Promise<LiveRun[]> {
    const want = clampN(n);
    if (want === 0) return [];
    const { runs } = await this.readLatest(await this.accessToken());
    return newestFirst(runs).slice(0, Math.min(want, LATEST_LIMIT));
  }

  private objectUrl(name: string): string {
    return `${this.apiBase}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(name)}`;
  }

  async markPending(p: PendingRun): Promise<void> {
    const text = serialisePending(p, this.secrets());
    const token = await this.accessToken();
    const r = await this.upload(token, this.objectName(`pending/${p.run_id}.json`), text, "private, max-age=0");
    if (!r.ok) throw new StoreError(`writing pending marker failed with HTTP ${r.status}`);
  }

  async clearPending(run_id: string): Promise<void> {
    if (!RUN_ID.test(run_id)) throw new StoreError("invalid run_id");
    const token = await this.accessToken();
    const r = await this.f(this.objectUrl(this.objectName(`pending/${run_id}.json`)), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok && r.status !== 404) throw new StoreError(`removing pending marker failed with HTTP ${r.status}`);
  }

  async listPending(): Promise<string[]> {
    const token = await this.accessToken();
    const prefix = this.objectName("pending/");
    const q = new URLSearchParams({ prefix, fields: "items(name)", maxResults: "200" });
    const r = await this.f(`${this.apiBase}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new StoreError(`listing pending markers failed with HTTP ${r.status}`);
    const j = (await r.json().catch(() => ({}))) as { items?: { name?: unknown }[] };
    const out: string[] = [];
    for (const it of Array.isArray(j.items) ? j.items : []) {
      if (typeof it?.name === "string" && it.name.startsWith(prefix) && it.name.endsWith(".json")) out.push(it.name.slice(prefix.length, -5));
    }
    return out.sort();
  }
}

// ATLAS_RUNS_STORE=file:<path> | gcs:<bucket>/<prefix>. Unset means DEFAULT_STORE.
export function storeFromEnv(env: NodeJS.ProcessEnv = process.env, opts: GcsOptions = {}): RunStore {
  const spec = (env.ATLAS_RUNS_STORE ?? "").trim() || DEFAULT_STORE;
  if (spec.startsWith("file:")) return new FileStore(spec.slice(5));
  if (spec.startsWith("gcs:")) {
    const rest = spec.slice(4).replace(/^\/+/, "");
    const slash = rest.indexOf("/");
    const bucket = slash < 0 ? rest : rest.slice(0, slash);
    const prefix = slash < 0 ? "" : rest.slice(slash + 1);
    return new GcsStore(bucket, prefix, opts);
  }
  throw new StoreError("ATLAS_RUNS_STORE must be file:<path> or gcs:<bucket>/<prefix>");
}
