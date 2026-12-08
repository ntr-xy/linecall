// How long an answer may be kept, and by whom: the Cache-Control of every response, by route.
//
// Nothing the web app watches live may be kept by a shared cache. The app refetches a feed, round, reading, market,
// trade, wallet, the leaderboard or the stats when WS /v1/live says it changed (web lib/data/liveUpdates.ts), and a
// cached copy would answer that refetch with the state from before the change. Those are `no-cache`: a cache must ask
// the API every time, and Cloudflare does not store them. What is named by its own hash (a spec, a blob) can never
// change: immutable for a year. The OpenAPI document changes only with a deploy: five minutes. A wallet's view and the
// drip's state are about one player or one pool: never stored anywhere. A refusal or failure is never stored either,
// so a spec missing for a moment is not missing for a year.

/** Content-addressed: named by the sha256 of what they hold. */
const IMMUTABLE = /^\/v1\/(specs|blobs)\/[^/]+$/;
/** About one wallet or the drip's pool. */
const PRIVATE = /^\/v1\/(wallets\/[^/]+|drip)$/;

export function cacheControl(method: string, path: string, status: number): string {
  if ((method !== "GET" && method !== "HEAD") || status !== 200 || PRIVATE.test(path)) return "no-store";
  if (IMMUTABLE.test(path)) return "public, max-age=31536000, immutable";
  if (path === "/v1/openapi.json") return "public, max-age=300";
  return "no-cache";
}
