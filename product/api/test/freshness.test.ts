// The freshness policy (src/freshness.ts), route by route.
import { expect, test } from "bun:test";
import { cacheControl } from "../src/freshness";

const H = "ab".repeat(32);

test("what the web app watches live is no-store: no cache, a browser's included, answers a refetch after WS /v1/live says 'changed'", () => {
  for (const path of [
    "/v1/feeds",
    "/v1/feeds/tokyo-yasukuni",
    "/v1/feeds/tokyo-yasukuni/rounds",
    "/v1/feeds/tokyo-yasukuni/eligibility",
    "/v1/feeds/tokyo-yasukuni/observations",
    "/v1/rounds/R",
    "/v1/rounds/R/readings",
    "/v1/markets",
    "/v1/markets/M",
    "/v1/markets/M/trades",
    "/v1/markets/M/quote",
    "/v1/leaderboard",
    "/v1/stats",
    "/v1/health",
  ])
    expect([path, cacheControl("GET", path, 200)]).toEqual([path, "no-store"]);
});

test("content named by its hash is immutable; the OpenAPI document keeps five minutes", () => {
  expect(cacheControl("GET", `/v1/specs/${H}`, 200)).toBe("public, max-age=31536000, immutable");
  expect(cacheControl("GET", `/v1/blobs/${H}`, 200)).toBe("public, max-age=31536000, immutable");
  expect(cacheControl("HEAD", `/v1/specs/${H}`, 200)).toBe("public, max-age=31536000, immutable");
  expect(cacheControl("GET", "/v1/openapi.json", 200)).toBe("public, max-age=300");
});

test("a wallet, the drip, a write, and any answer but 200 are never stored", () => {
  expect(cacheControl("GET", "/v1/wallets/W", 200)).toBe("no-store");
  expect(cacheControl("GET", "/v1/drip", 200)).toBe("no-store");
  expect(cacheControl("POST", "/v1/rounds/R/readings", 201)).toBe("no-store");
  expect(cacheControl("GET", `/v1/specs/${H}`, 404)).toBe("no-store");
  expect(cacheControl("GET", "/v1/feeds", 503)).toBe("no-store");
});
