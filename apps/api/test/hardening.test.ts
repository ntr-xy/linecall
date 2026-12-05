// What every route shares: CORS for the configured app origins only (refusals included), the configuration refusing
// wildcard or malformed origins and proxies, URL, query and body limits, the request timeout, JSON errors for unknown
// routes and malformed bodies, and no internal detail in a 500. Liveness stays up while readiness is not.

import { expect, test } from "bun:test";
import { configFromEnv } from "../src/config";
import type { Drip } from "../src/drip";
import { lineLogger } from "../src/log";
import { bareApp } from "./harness";

const ORIGIN = "https://parallax.example";
const env = { PARALLAX_DB: ":memory:", PARALLAX_SPECS_DIR: "/tmp" };

test("CORS: the app's origins only, on every answer; preflight names the methods and headers", async () => {
  const { app } = bareApp();
  const get = (origin: string) =>
    app.fetch(new Request("http://api.test/v1/livez", { headers: { origin } }), { ip: "203.0.113.7" });
  const ok = await get(ORIGIN);
  expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  expect(ok.headers.get("vary")).toContain("Origin");
  expect(ok.headers.get("access-control-expose-headers")).toBe("retry-after");
  expect((await get("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();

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
  expect(allowed.headers.get("access-control-allow-headers")).toBe("content-type");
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

test("configuration refuses a wildcard or malformed origin, and a proxy that is not a CIDR", () => {
  expect(configFromEnv({ ...env, PARALLAX_CORS_ORIGINS: `${ORIGIN}, http://localhost:5173` }).corsOrigins).toEqual([
    ORIGIN,
    "http://localhost:5173",
  ]);
  for (const bad of ["*", "https://parallax.example/", "parallax.example", "https://*.example"])
    expect(() => configFromEnv({ ...env, PARALLAX_CORS_ORIGINS: bad })).toThrow("PARALLAX_CORS_ORIGINS");
  expect(configFromEnv({ ...env, PARALLAX_TRUSTED_PROXIES: "10.0.0.0/8, fd00::/8" }).trustedProxies).toHaveLength(2);
  expect(() => configFromEnv({ ...env, PARALLAX_TRUSTED_PROXIES: "2" })).toThrow("PARALLAX_TRUSTED_PROXIES");
  expect(configFromEnv(env).drip.keypairPath).toBeNull();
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
