// What every route shares: CORS for the configured app origins only (refusals included), the configuration refusing
// wildcard or malformed origins and proxies, URL, query and body limits, the request timeout, JSON errors for unknown
// routes and malformed bodies, and no internal detail in a 500. Liveness stays up while readiness is not. Bun resets a
// connection whose handler outlasts its idle timeout, so the timeouts are ordered: drip wait < request < idle.

import { expect, test } from "bun:test";
import { REQUEST_TIMEOUT_MS } from "../src/app";
import { configFromEnv } from "../src/config";
import { DRIP_WAIT_MS, type Drip } from "../src/drip";
import { LIVE_DEFAULTS, Live } from "../src/live";
import { lineLogger } from "../src/log";
import { IDLE_TIMEOUT_SECS, serve } from "../src/server";
import { bareApp, quiet } from "./harness";

const ORIGIN = "https://parallax.example";
const env = { PARALLAX_DB: ":memory:", PARALLAX_SPECS_DIR: "/tmp" };

test("CORS: a read is anyone's and the same for every origin; a write and a preflight, the app's origins only", async () => {
  const { app } = bareApp();
  const get = (origin: string) =>
    app.fetch(new Request("http://api.test/v1/livez", { headers: { origin } }), { ip: "203.0.113.7" });
  for (const origin of [ORIGIN, "https://another.example"]) {
    const ok = await get(origin);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    // Nothing varies by origin, so a cache that ignores Vary (Cloudflare's) cannot serve one site another's answer.
    expect(ok.headers.get("vary") ?? "").not.toContain("Origin");
    expect(ok.headers.get("access-control-expose-headers")).toBe("retry-after");
  }

  const preflight = (origin: string) =>
    app.fetch(
      new Request("http://api.test/v1/drip", {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type, x-evil",
        },
      }),
      { ip: "203.0.113.7" },
    );
  const allowed = await preflight(ORIGIN);
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  expect(allowed.headers.get("access-control-allow-methods")).toBe("GET,POST");
  // The drip reads the player's identity token from its own header (drip.ts), so a browser may send it.
  expect(allowed.headers.get("access-control-allow-headers")).toBe("content-type,privy-id-token");
  expect((await preflight("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();

  // A refusal carries it too, so the web app can read it.
  const refused = await app.fetch(
    new Request("http://api.test/v1/drip", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: "x".repeat(70_000),
    }),
    { ip: "203.0.113.7" },
  );
  expect(refused.status).toBe(413);
  expect(refused.headers.get("access-control-allow-origin")).toBe(ORIGIN);
});

test("configuration refuses a wildcard or malformed origin, a proxy that is not a CIDR, a drip of no collateral", () => {
  expect(configFromEnv({ ...env, PARALLAX_CORS_ORIGINS: `${ORIGIN}, http://localhost:5173` }).corsOrigins).toEqual([
    ORIGIN,
    "http://localhost:5173",
  ]);
  for (const bad of ["*", "https://parallax.example/", "parallax.example", "https://*.example"])
    expect(() => configFromEnv({ ...env, PARALLAX_CORS_ORIGINS: bad })).toThrow("PARALLAX_CORS_ORIGINS");
  expect(configFromEnv({ ...env, PARALLAX_TRUSTED_PROXIES: "10.0.0.0/8, fd00::/8" }).trustedProxies).toHaveLength(2);
  expect(() => configFromEnv({ ...env, PARALLAX_TRUSTED_PROXIES: "2" })).toThrow("PARALLAX_TRUSTED_PROXIES");
  expect(configFromEnv(env).drip.keypairPath).toBeNull();
  expect(configFromEnv(env).drip.collateral).toBe(100_000_000n);
  expect(configFromEnv(env).drip.continueSecs).toBe(21_600);
  expect(configFromEnv({ ...env, PARALLAX_DRIP_CONTINUE_SECS: "60" }).drip.continueSecs).toBe(60);
  expect(() => configFromEnv({ ...env, PARALLAX_DRIP_CONTINUE_SECS: "0" })).toThrow("PARALLAX_DRIP_CONTINUE_SECS");
  expect(configFromEnv({ ...env, PARALLAX_DRIP_COLLATERAL: "25000000" }).drip.collateral).toBe(25_000_000n);
  for (const bad of ["0", "1.5", "-1", "18446744073709551616"])
    expect(() => configFromEnv({ ...env, PARALLAX_DRIP_COLLATERAL: bad })).toThrow("PARALLAX_DRIP_COLLATERAL");
});

test("a drip is configured with the Privy app whose signed-in players it funds, or not at all", () => {
  const keypair = { ...env, PARALLAX_DRIP_KEYPAIR: "/keys/drip.json" };
  expect(() => configFromEnv(keypair)).toThrow("PARALLAX_PRIVY_APP_ID: required with PARALLAX_DRIP_KEYPAIR");
  expect(configFromEnv({ ...keypair, PARALLAX_PRIVY_APP_ID: "cm0abc123def" }).drip).toMatchObject({
    keypairPath: "/keys/drip.json",
    privyAppId: "cm0abc123def",
  });
  // Its id is part of the URL its keys are fetched from: nothing but an id.
  for (const bad of ["", "app/../other", "app id", "a?b"])
    expect(() => configFromEnv({ ...keypair, PARALLAX_PRIVY_APP_ID: bad })).toThrow("PARALLAX_PRIVY_APP_ID");
  expect(configFromEnv(env).drip).toMatchObject({ keypairPath: null, privyAppId: null });
});

test("limits: URL length, repeated or unknown query values, body sizes (64 KiB; readings 512 KiB)", async () => {
  const { request } = bareApp();
  expect((await request(`/v1/leaderboard?limit=${"1".repeat(3_000)}`)).status).toBe(414);
  expect((await request("/v1/leaderboard?limit=1&limit=2")).status).toBe(400);
  expect((await request("/v1/leaderboard?limit=-1")).status).toBe(400);
  const post = (path: string, bytes: number) =>
    request(path, { method: "POST", headers: { "content-type": "application/json" }, body: " ".repeat(bytes) + "{}" });
  expect((await post("/v1/drip", 64 * 1024)).status).toBe(413);
  expect((await post("/v1/drip", 1_000)).status).toBe(400);
  expect((await post(`/v1/rounds/${"1".repeat(32)}/readings`, 300 * 1024)).status).toBe(400);
  expect((await post(`/v1/rounds/${"1".repeat(32)}/readings`, 512 * 1024)).status).toBe(413);
});

test("errors are JSON: unknown routes, malformed bodies, timeouts; a 500 shows nothing internal", async () => {
  const lines: string[] = [];
  const never = { request: () => new Promise(() => {}), status: () => ({}) } as unknown as Drip;
  const { app, views } = bareApp({ drip: never, requestTimeoutMs: 50, log: lineLogger((l) => lines.push(l)) });
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await app.fetch(new Request(`http://api.test${path}`, init), { ip: "203.0.113.7" });
    return { status: res.status, type: res.headers.get("content-type"), body: (await res.json()) as any };
  };
  expect(await call("/v1/nope")).toEqual({
    status: 404,
    type: "application/json",
    body: { error: "no route GET /v1/nope" },
  });
  expect((await call("/v1/feeds", { method: "DELETE" })).status).toBe(404);
  const malformed = await call("/v1/drip", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  expect([malformed.status, typeof malformed.body.error]).toEqual([400, "string"]);
  const slow = await call("/v1/drip", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: "x" }),
  });
  expect(slow).toEqual({ status: 504, type: "application/json", body: { error: "the request timed out" } });

  views.stats = () => {
    throw new Error("secret detail at /srv/parallax");
  };
  const crashed = await call("/v1/stats");
  expect(crashed).toEqual({ status: 500, type: "application/json", body: { error: "internal error" } });
  expect(lines.some((l) => l.includes("ERROR") && l.includes("secret detail") && l.includes(" at "))).toBe(true);
});

test("liveness is the process only; readiness reports the index (503 before the first pass)", async () => {
  const { request } = bareApp();
  expect(await request("/v1/livez").then((r) => [r.status, r.body])).toEqual([200, { ok: true }]);
  const health = await request("/v1/health");
  expect([health.status, health.body.ok, health.body.halts]).toEqual([503, false, []]);
});

test("Bun resets a connection whose answer outlasts its idle timeout; ours are ordered so the 504 comes first", async () => {
  // Bun's behaviour, pinned: a handler slower than the idle timeout gets no response through, the connection is reset.
  // (Bun's idle timer ticks every 4 s: a 1-s timeout fires at about 4 s.)
  const raw = Bun.serve({
    port: 0,
    idleTimeout: 1,
    async fetch() {
      await Bun.sleep(6_000);
      return new Response("late");
    },
  });
  try {
    const got = await fetch(`http://127.0.0.1:${raw.port}/`).then(
      (r) => `answered ${r.status}`,
      () => "reset",
    );
    expect(got).toBe("reset");
  } finally {
    raw.stop(true);
  }
  // So the configured timeouts must keep this order: the drip's wait, then the app's request timeout, then Bun's.
  expect(DRIP_WAIT_MS).toBeLessThan(REQUEST_TIMEOUT_MS);
  // With more than one 4-s tick of margin between the request timeout and the idle timeout.
  expect(IDLE_TIMEOUT_SECS * 1000 - REQUEST_TIMEOUT_MS).toBeGreaterThan(4_000);
  // Through our server, with the same ordering scaled down: a request that never answers ends in the app's 504.
  const never = { request: () => new Promise(() => {}), status: () => ({}) } as unknown as Drip;
  const { app } = bareApp({ drip: never, requestTimeoutMs: 1_000 });
  const liveOptions = { ...LIVE_DEFAULTS, origins: [ORIGIN] };
  const server = serve({
    port: 0,
    app,
    live: new Live(liveOptions, quiet),
    liveOptions,
    trustedProxies: [],
    idleTimeoutSecs: 2,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/drip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: "x" }),
    });
    expect([res.status, await res.json()]).toEqual([504, { error: "the request timed out" }]);
  } finally {
    server.stop(true);
  }
}, 20_000);

test("every answer says not to sniff its type: reads, writes, preflights, refusals, errors, the server's own", async () => {
  const { app } = bareApp();
  const at = async (path: string, init: RequestInit = {}) => {
    const res = await app.fetch(new Request(`http://api.test${path}`, init), { ip: "203.0.113.7" });
    return [res.status, res.headers.get("x-content-type-options")];
  };
  const json = { "content-type": "application/json" };
  expect(await at("/v1/livez")).toEqual([200, "nosniff"]);
  expect(await at("/v1/openapi.json")).toEqual([200, "nosniff"]);
  expect(await at(`/v1/specs/${"0".repeat(64)}`)).toEqual([404, "nosniff"]);
  expect(await at("/v1/nope")).toEqual([404, "nosniff"]);
  expect(await at(`/v1/leaderboard?limit=${"1".repeat(3_000)}`)).toEqual([414, "nosniff"]);
  expect(await at("/v1/drip", { method: "POST", headers: json, body: "{" })).toEqual([400, "nosniff"]);
  expect(await at("/v1/drip", { method: "POST", headers: json, body: " ".repeat(70_000) })).toEqual([413, "nosniff"]);
  expect(await at("/v1/drip", { method: "POST", headers: json, body: JSON.stringify({ wallet: "x" }) })).toEqual([
    503,
    "nosniff",
  ]);
  const preflight = {
    origin: ORIGIN,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type",
  };
  expect(await at("/v1/drip", { method: "OPTIONS", headers: preflight })).toEqual([204, "nosniff"]);

  const liveOptions = { ...LIVE_DEFAULTS, origins: [ORIGIN] };
  const server = serve({ port: 0, app, live: new Live(liveOptions, quiet), liveOptions, trustedProxies: [] });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/live`);
    expect([res.status, res.headers.get("x-content-type-options")]).toEqual([426, "nosniff"]);
  } finally {
    server.stop(true);
  }
});

test("freshness: live data is never kept by a shared cache; hashed content is immutable; refusals are never stored", async () => {
  const { app } = bareApp();
  const at = async (path: string, init: RequestInit = {}) =>
    (await app.fetch(new Request(`http://api.test${path}`, init), { ip: "203.0.113.7" })).headers.get("cache-control");
  expect(await at("/v1/livez")).toBe("no-store");
  expect(await at("/v1/openapi.json")).toBe("public, max-age=300");
  expect(await at("/v1/feeds/nope")).toBe("no-store"); // a 404
  expect(await at("/v1/nope")).toBe("no-store");
  expect(await at("/v1/drip", { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).toBe(
    "no-store",
  );
});
