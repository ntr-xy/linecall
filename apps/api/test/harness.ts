// The indexer and the app over a LiteSVM world. `request` goes through the Hono app and checks every response against
// its route's documented schema for that status (the schemas the OpenAPI document is generated from). The chain and
// history the indexer uses count their calls, so tests can show that requests never reach them.

import type { Database } from "bun:sqlite";
import type { Chain, ChainHistory } from "@parallax/chain";
import { overrideChain } from "@parallax/chain/testing";
import { expect } from "bun:test";
import { createApp, routes } from "../src/app";
import { openDatabase } from "../src/db";
import type { Drip } from "../src/drip";
import type { Cidr } from "../src/limits";
import { Indexer } from "../src/indexer";
import { Names } from "../src/names";
import { lineLogger } from "../src/log";
import { Readings } from "../src/readings";
import { SpecStore } from "../src/specs";
import { Views } from "../src/views";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeSpec } from "@parallax/core";
import specVectors from "../../../vectors/spec_hash.json";

/** The spec the reading vectors follow ("tokyo-yasukuni v1"). */
export const SPEC = decodeSpec(
  new TextEncoder().encode(specVectors.valid.find((c) => c.name === "tokyo-yasukuni v1")!.canonical),
);

/** A specs directory with SPEC under its hash and one blob. */
export function specsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "api-specs-"));
  mkdirSync(join(dir, "blobs"));
  writeFileSync(join(dir, `${SPEC.hash}.json`), SPEC.bytes);
  const bytes = new TextEncoder().encode("a view mask");
  writeFileSync(join(dir, "blobs", new Bun.CryptoHasher("sha256").update(bytes).digest("hex")), bytes);
  return dir;
}
import type { World } from "./world";

export const quiet = lineLogger(() => {});

type RouteDef = {
  method: string;
  path: string;
  responses: Record<number, { content?: Record<string, { schema: unknown }> }>;
};

/** The documented route a request hits (path templates `{x}` match one segment). */
function routeOf(method: string, path: string): RouteDef {
  const found = Object.values(routes as unknown as Record<string, RouteDef>).find((r) => {
    if (r.method !== method.toLowerCase()) return false;
    return new RegExp(`^${r.path.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(path);
  });
  if (!found) throw new Error(`no documented route for ${method} ${path}`);
  return found;
}

/**
 * Tables that record what the reconciles saw when they ran (commits kept after their accounts close) and when the
 * programs were read, not a function of the chain's state: two indexes that ran at different times differ there by
 * design.
 */
const SIGHTINGS = new Set(["commits_seen", "commit_sets", "program_reads"]);

/** Every row of every table but the sightings, for comparing two indexes. */
export function snapshot(db: Database): Record<string, string[]> {
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]
  )
    .map((t) => t.name)
    .filter((t) => !SIGHTINGS.has(t));
  const key = (row: unknown) =>
    JSON.stringify(row, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v));
  return Object.fromEntries(
    tables.map((t) => [t, (db.query(`SELECT * FROM ${t}`).all() as unknown[]).map(key).sort()]),
  );
}

export type Indexed = ReturnType<typeof indexed>;

/** A fresh index of the world (an in-memory database), whose chain and history count their calls. */
export function indexed(
  w: World,
  o: {
    history?: ChainHistory;
    pageSize?: number;
    perAddressPerPass?: number;
    settledPollSecs?: number;
    programsSecs?: number;
    clock?: () => number;
    houseWallets?: string[];
    specsDir?: string;
    readingsPerMinute?: number;
    namesPerMinute?: number;
    /** The chain's methods replaced (fault injection), after the call counting. */
    chain?: Partial<Chain>;
  } = {},
) {
  const calls = { chain: 0, history: 0 };
  const chain = overrideChain(w.chain, {
    accounts: (a) => (calls.chain++, w.chain.accounts(a)),
    accountHeads: (a, n) => (calls.chain++, w.chain.accountHeads(a, n)),
    programAccounts: (p, f) => (calls.chain++, w.chain.programAccounts(p, f)),
    now: () => (calls.chain++, w.chain.now()),
    ...o.chain,
  });
  const base = o.history ?? w.chain;
  const history: ChainHistory = {
    signaturesFor: (a, x) => (calls.history++, base.signaturesFor(a, x)),
    fetchTransaction: (s) => (calls.history++, base.fetchTransaction(s)),
  };
  const db = openDatabase(":memory:");
  const indexer = new Indexer({
    db,
    chain,
    history,
    log: quiet,
    settledPollSecs: o.settledPollSecs ?? 0,
    programsSecs: o.programsSecs ?? 0,
    ...(o.pageSize ? { pageSize: o.pageSize } : {}),
    ...(o.perAddressPerPass ? { perAddressPerPass: o.perAddressPerPass } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const views = new Views(db, () => indexer.chainNow(), {
    ...(o.houseWallets ? { houseWallets: o.houseWallets } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const specs = new SpecStore(o.specsDir ?? specsDir());
  const readings = new Readings({ db, views, specs, pollSecs: 15 });
  const names = new Names({
    db,
    perClientPerMinute: o.namesPerMinute ?? 1000,
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const app = createApp({
    views,
    readings,
    names,
    specs,
    indexer,
    log: quiet,
    corsOrigins: ["https://parallax.example"],
    pollSecs: 15,
    readingsPerMinute: o.readingsPerMinute ?? 1000,
    trustedProxies: [],
    drip: null,
  });

  const request = requester(app);

  return { db, indexer, views, readings, names, specs, app, request, calls };
}

/**
 * Requests through an app, from a peer address (default 203.0.113.7); each response is checked against its route's
 * documented schema for its status.
 */
export function requester(app: { fetch(req: Request, env: { ip: string | null }): Response | Promise<Response> }) {
  return async function request(
    path: string,
    init: RequestInit & { ip?: string | null } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const res = await app.fetch(new Request(`http://api.test${path}`, init), {
      ip: init.ip === undefined ? "203.0.113.7" : init.ip,
    });
    const method = init.method ?? "GET";
    const pathname = path.split("?")[0]!;
    if (pathname === "/v1/openapi.json") return { status: res.status, body: await res.json(), headers: res.headers };
    const documented = routeOf(method, pathname).responses[res.status];
    expect(documented, `${method} ${path} answered ${res.status}, which its route does not document`).toBeDefined();
    const type = res.headers.get("content-type") ?? "";
    if (res.status === 200 && !type.startsWith("application/json"))
      return { status: res.status, body: new Uint8Array(await res.arrayBuffer()), headers: res.headers };
    const body = await res.json();
    const schema = documented!.content?.["application/json"]?.schema as { parse(v: unknown): unknown } | undefined;
    expect(schema, `${method} ${path} ${res.status} has no JSON schema`).toBeDefined();
    schema!.parse(body);
    return { status: res.status, body, headers: res.headers };
  };
}

/** The app over an empty index (no world): for routes that do not read the chain's index (the drip, limits). */
export function bareApp(
  o: {
    drip?: Drip | null;
    trustedProxies?: Cidr[];
    readingsPerMinute?: number;
    requestTimeoutMs?: number;
    log?: ReturnType<typeof lineLogger>;
    namesPerMinute?: number;
    /** Local time, unix seconds. */
    clock?: () => number;
  } = {},
) {
  const db = openDatabase(":memory:");
  const views = new Views(db, () => null);
  const specs = new SpecStore(specsDir());
  const app = createApp({
    views,
    readings: new Readings({ db, views, specs, pollSecs: 15 }),
    names: new Names({
      db,
      perClientPerMinute: o.namesPerMinute ?? 1000,
      ...(o.clock ? { clock: o.clock } : {}),
    }),
    specs,
    indexer: { lastReconcile: null, lastHistory: null, lastPrograms: null, halts: () => [] },
    log: o.log ?? quiet,
    corsOrigins: ["https://parallax.example"],
    pollSecs: 15,
    readingsPerMinute: o.readingsPerMinute ?? 1000,
    trustedProxies: o.trustedProxies ?? [],
    drip: o.drip ?? null,
    ...(o.requestTimeoutMs ? { requestTimeoutMs: o.requestTimeoutMs } : {}),
  });
  return { app, db, views, request: requester(app) };
}
