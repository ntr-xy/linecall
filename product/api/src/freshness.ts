// How long an answer may be kept, and by whom: the Cache-Control of every response, by route.
//
// Nothing the web app watches live may be kept by any cache. The app refetches a feed, round, reading, market, trade,
// wallet, the leaderboard or the stats when WS /v1/live says it changed (web lib/data/liveUpdates.ts), and a cached
// copy would answer that refetch with the state from before the change. Those are `no-store`, not `no-cache`:
// Cloudflare's Browser Cache TTL rewrites a cacheable answer's `no-cache` to its own max-age (4 h by default, measured
// 2026-12-08), which a browser would then keep, while it passes `no-store` through and stores nothing. What is named
// by its own hash (a spec, a blob) can never change: immutable for a year. The OpenAPI document changes only with a
// deploy: five minutes. A refusal or failure is never stored, so a spec missing for a moment is not missing for a
// year.

/** Content-addressed: named by the sha256 of what they hold. */
const IMMUTABLE = /^\/v1\/(specs|blobs)\/[^/]+$/;
export function cacheControl(method: string, path: string, status: number): string {
  if ((method !== "GET" && method !== "HEAD") || status !== 200) return "no-store";
  if (IMMUTABLE.test(path)) return "public, max-age=31536000, immutable";
  if (path === "/v1/openapi.json") return "public, max-age=300";
  return "no-store";
}
