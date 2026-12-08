// The HTTP API: routes defined with @hono/zod-openapi, so the OpenAPI 3.1 document at /v1/openapi.json is generated
// from the same schemas that validate requests and type responses. Every route reads SQLite only (views.ts), except
// POST /v1/drip, which sends (drip.ts): no other request reaches the RPC.

import { cacheControl } from "./freshness";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { PmAmmMathError } from "@parallax/chain";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { timeout } from "hono/timeout";
import type { Context } from "hono";
import { DripRefused } from "./drip";
import type { DripService } from "./drip-opening";
import type { Halt, PassState } from "./indexer";
import { clientAddress, RateLimit, type Cidr } from "./limits";
import { NameRefused, type Names } from "./names";
import { EnvelopeSchema } from "./reading-version";
import { ReadingRefused, type Readings } from "./readings";
import type { SpecStore } from "./specs";
import type { Logger } from "./log";
import * as S from "./schemas";
import type { Views } from "./views";

/** The largest request body a route accepts unless it sets its own. */
export const MAX_BODY_BYTES = 64 * 1024;
/** POST /v1/rounds/{address}/readings: a Reading lists every counted crossing (some 50 bytes each). */
export const MAX_READING_BYTES = 512 * 1024;
/** The longest request URL (path and query) any route accepts. */
export const MAX_URL_BYTES = 2_048;
/** A request not answered by then is answered 504 (the drip waits at most 20 s for its send). */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Headers every answer carries, the app's and the server's own (server.ts): a browser must take each body as the type
 * it is served as, never sniff it into another (an error's JSON rendered as HTML).
 */
export const EVERY_ANSWER = { "X-Content-Type-Options": "nosniff" } as const;

/** The request header POST /v1/drip reads the player's Privy identity token from (drip.ts). */
export const IDENTITY_HEADER = "privy-id-token";

export type AppEnv = { Bindings: { ip: string | null } };

export type AppDeps = {
  views: Views;
  readings: Readings;
  /** Arcade initials (POST /v1/names). */
  names: Names;
  specs: SpecStore;
  /** Readings a client address may post per minute. */
  readingsPerMinute: number;
  /** Reverse proxies in front of the API (CIDRs): X-Forwarded-For is read only through them (limits.ts). */
  trustedProxies: Cidr[];
  /** The drip (once open; OpeningDrip refuses until then); null when it is off (no keypair configured). */
  drip: DripService | null;
  /** The indexer's state, for health. */
  indexer: {
    lastReconcile: PassState | null;
    lastHistory: PassState | null;
    lastPrograms: PassState | null;
    halts(): Halt[];
  };
  log: Logger;
  corsOrigins: string[];
  /** The indexer's poll interval: a history pass older than three of them (plus a minute) is stale. */
  pollSecs: number;
  /** The reconcile's interval (default pollSecs): a reconcile older than three of them (plus a minute) is stale. */
  reconcileSecs?: number;
  /** How often the programs are read (default pollSecs): a read older than three of them (plus a minute) is stale. */
  programsSecs?: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
  /** Default REQUEST_TIMEOUT_MS (tests). */
  requestTimeoutMs?: number;
};

class NotFound extends Error {
  override name = "NotFound";
}

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const error = (description: string) => json(S.ErrorBody, description);

const FeedName = z.object({
  name: z.string().openapi({ param: { name: "name", in: "path" }, example: "tokyo-yasukuni" }),
});
const Address = z.object({
  address: z
    .string()
    .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
    .openapi({ param: { name: "address", in: "path" } }),
});
const decimal = z.string().regex(/^\d{1,15}$/);
const Hash = z.object({ hash: z.string().openapi({ param: { name: "hash", in: "path" } }) });
const u64Query = z
  .string()
  .regex(/^\d{1,20}$/)
  .refine((v) => /^\d{1,20}$/.test(v) && BigInt(v) < 1n << 64n, "not a u64");

/** Answers any route can give (the shared limits and failures), documented on each. */
const SHARED = {
  414: error("The request URL is too long"),
  500: error("Internal error (details are logged, never served)"),
  504: error("The request timed out"),
};
const route: typeof createRoute = (r) => createRoute({ ...r, responses: { ...SHARED, ...r.responses } });

export const routes = {
  feeds: route({
    method: "get",
    path: "/v1/feeds",
    summary: "Every feed: spec, operating hours, stats epoch, source, histogram, next window",
    responses: { 200: json(z.strictObject({ feeds: z.array(S.Feed) }), "Feeds") },
  }),
  feed: route({
    method: "get",
    path: "/v1/feeds/{name}",
    request: { params: FeedName },
    responses: { 200: json(S.Feed, "The feed"), 404: error("No such feed") },
  }),
  feedRounds: route({
    method: "get",
    path: "/v1/feeds/{name}/rounds",
    summary: "The feed's round timeline, newest window first",
    request: {
      params: FeedName,
      query: z.object({
        before: decimal.optional().openapi({ description: "only windows starting before (unix s)" }),
        limit: decimal.optional().openapi({ description: "default 50, at most 500" }),
      }),
    },
    responses: {
      200: json(z.strictObject({ rounds: z.array(S.RoundSummary) }), "Rounds"),
      400: error("Invalid query"),
      404: error("No such feed"),
    },
  }),
  eligibility: route({
    method: "get",
    path: "/v1/feeds/{name}/eligibility",
    summary: "Whether a market 'value > threshold' may open on a window, and at what price (the oracle's rule)",
    request: {
      params: FeedName,
      query: z.object({
        threshold: u64Query,
        windowStart: decimal.optional().openapi({ description: "unix seconds; default the next operating window" }),
      }),
    },
    responses: {
      200: json(S.Eligibility, "Eligibility"),
      400: error("Invalid query"),
      404: error("No such feed"),
    },
  }),
  round: route({
    method: "get",
    path: "/v1/rounds/{address}",
    summary: "A round: phase, outcome, deadlines, source, commits and reveals, transactions",
    request: { params: Address },
    responses: { 200: json(S.RoundDetail, "The round"), 400: error("Not an address"), 404: error("No such round") },
  }),
  markets: route({
    method: "get",
    path: "/v1/markets",
    summary: "Adapter markets, the latest window first",
    request: {
      query: z.object({
        feed: z.string().optional().openapi({ description: "feed name" }),
        status: z.enum(["unresolved", "yes", "no"]).optional(),
      }),
    },
    responses: {
      200: json(z.strictObject({ markets: z.array(S.Market) }), "Markets"),
      400: error("Invalid query"),
      404: error("No such feed"),
    },
  }),
  market: route({
    method: "get",
    path: "/v1/markets/{address}",
    request: { params: Address },
    responses: { 200: json(S.Market, "The market"), 400: error("Not an address"), 404: error("No such market") },
  }),
  trades: route({
    method: "get",
    path: "/v1/markets/{address}/trades",
    summary: "The market's recent pm-AMM swaps, newest first, as they moved each trader's tokens",
    request: {
      params: Address,
      query: z.object({ limit: decimal.optional().openapi({ description: "default 20, at most 100" }) }),
    },
    responses: {
      200: json(z.strictObject({ trades: z.array(S.Trade) }), "Trades"),
      400: error("Invalid query"),
      404: error("No such market"),
    },
  }),
  quote: route({
    method: "get",
    path: "/v1/markets/{address}/quote",
    summary: "What a swap would do now: pm-AMM's own maths on the market's last reconciled state",
    request: {
      params: Address,
      query: z.object({
        direction: S.SWAP_DIRECTION,
        amount: u64Query.openapi({ description: "amount in, base units" }),
        minOutput: u64Query.optional().openapi({ description: "refuse less (after the fee); default 0" }),
      }),
    },
    responses: {
      200: json(S.Quote, "The quote"),
      400: error("Invalid query"),
      404: error("No such market"),
      422: json(z.strictObject({ error: z.string(), refusal: z.string() }), "pm-AMM would refuse the swap"),
      503: error("The index has not read the chain yet"),
    },
  }),
  leaderboard: route({
    method: "get",
    path: "/v1/leaderboard",
    summary: "Wallets by profit from their recorded pm-AMM trades (realized on resolved markets, unrealized at exit)",
    request: { query: z.object({ limit: decimal.optional().openapi({ description: "default 100, at most 1000" }) }) },
    responses: {
      200: json(z.strictObject({ leaderboard: z.array(S.LeaderboardEntry) }), "Ranking"),
      400: error("Invalid query"),
    },
  }),
  wallet: route({
    method: "get",
    path: "/v1/wallets/{address}",
    summary: "A wallet's ledgers on our markets and their valuation (none for a wallet that never traded)",
    request: { params: Address },
    responses: {
      200: json(S.Wallet, "The wallet"),
      400: error("Not an address"),
      503: error("The index has not read the chain yet"),
    },
  }),
  stats: route({
    method: "get",
    path: "/v1/stats",
    summary: "Volume, markets, rounds finalized and failed per feed, verifier participation",
    responses: { 200: json(S.Stats, "Figures (cached up to 15 s)") },
  }),
  postReading: route({
    method: "post",
    path: "/v1/rounds/{address}/readings",
    summary: "Publish a verifier's signed Reading (after commits are sealed); idempotent",
    request: {
      params: Address,
      body: { content: { "application/json": { schema: EnvelopeSchema } }, required: true },
    },
    responses: {
      201: json(S.StoredReading, "Stored"),
      200: json(S.StoredReading, "Already stored (the same envelope)"),
      400: error("Not a signed Reading"),
      401: error("The signature does not verify"),
      403: error("Not the verifier's operator, or not an approved verifier"),
      404: error("No such round"),
      409: error("Too early (see Retry-After), never revealed, or a different reading is stored"),
      413: error("Body too large"),
      422: error("Not of this round, not following its spec, or not what the verifier revealed"),
      429: error("Too many readings from this address"),
      503: error("The API does not serve the round's spec, or has not read the chain yet"),
    },
  }),
  readings: route({
    method: "get",
    path: "/v1/rounds/{address}/readings",
    summary: "The round's published readings, each with every counted crossing",
    request: { params: Address, query: z.object({ kind: z.enum(["revealed", "observation"]).optional() }) },
    responses: {
      200: json(z.strictObject({ readings: z.array(S.StoredReading) }), "Readings"),
      400: error("Invalid request"),
    },
  }),
  observations: route({
    method: "get",
    path: "/v1/feeds/{name}/observations",
    summary: "Verifiers' failure observations on the feed (signed, uncommitted readings), newest window first",
    request: {
      params: FeedName,
      query: z.object({
        before: decimal.optional().openapi({ description: "only windows starting before (unix s)" }),
        limit: decimal.optional().openapi({ description: "default 50, at most 500" }),
      }),
    },
    responses: {
      200: json(z.strictObject({ observations: z.array(S.Observation) }), "Observations"),
      400: error("Invalid query"),
      404: error("No such feed"),
    },
  }),
  spec: route({
    method: "get",
    path: "/v1/specs/{hash}",
    summary: "A spec's exact canonical bytes: sha256('parallax/spec/v1\\n' || body) is its hash",
    request: { params: Hash },
    responses: {
      200: { content: { "application/json": { schema: z.any() } }, description: "The spec (immutable)" },
      404: error("No such spec"),
    },
  }),
  blob: route({
    method: "get",
    path: "/v1/blobs/{hash}",
    summary: "A view-check blob by its sha256",
    request: { params: Hash },
    responses: {
      200: { content: { "application/octet-stream": { schema: z.any() } }, description: "The blob (immutable)" },
      404: error("No such blob"),
    },
  }),
  names: route({
    method: "post",
    path: "/v1/names",
    summary: "Set a wallet's arcade initials on the leaderboard, signed by the wallet",
    request: { body: { content: { "application/json": { schema: S.NameClaim } }, required: true } },
    responses: {
      200: json(S.StoredName, "Stored (or already stored: the same claim)"),
      400: error("Not a canonical address, or not three of A-Z and 0-9 (invalidWallet, invalidInitials)"),
      401: error("The signature is not the wallet's over the initials message (badSignature)"),
      403: error("The wallet has never played nor been funded by the drip (unknownWallet)"),
      409: error("A claim signed at or after this one's time is stored for the wallet (replayed)"),
      413: error("Body too large"),
      422: error("Initials not allowed (deniedInitials), or `at` too far from the API's clock (clockSkew)"),
      429: error("Too many claims from this client address (tooManyAttempts; see Retry-After)"),
    },
  }),
  drip: route({
    method: "post",
    path: "/v1/drip",
    summary:
      "What a signed-in player's own embedded wallet needs to play, in one transaction: for a new wallet 0.01 SOL of " +
      "fee money and a stake of mUSDC; for a funded wallet that lost its stake, a continue every 6 h (the SOL only if " +
      "it has none left); one wallet per player and one player per wallet; limited per client and globally",
    request: {
      headers: z.object({
        [IDENTITY_HEADER]: z
          .string()
          .optional()
          .openapi({
            description:
              "the player's Privy identity token (required: without a valid one, 401 signInRequired); the player must " +
              "have signed in with an email or Google, and `wallet` must be one of its embedded Solana wallets",
          }),
      }),
      body: { content: { "application/json": { schema: S.DripRequest } }, required: true },
    },
    responses: {
      200: json(S.DripResult, "Sent and confirmed"),
      202: json(S.DripResult, "Sent, not yet settled: watch the signature"),
      400: error("Not a keypair's canonical address, or the client is unknown"),
      401: error(
        "No identity token, or not a valid one: malformed, not Privy's, not this app's, expired (signInRequired)",
      ),
      403: error(
        "The player is a guest: no email or Google sign-in (signInRequired), or the wallet is not one of its embedded " +
          "Solana wallets (notYourWallet)",
      ),
      409: error(
        "The player's play money went to another wallet (playerHasWallet), the wallet is another player's " +
          "(walletTaken), the wallet has a drip in flight (dripInProgress), was never funded and can already pay fees " +
          "(walletFunded), or was funded and still holds 1 mUSDC or more (stillPlaying)",
      ),
      413: error("Body too large"),
      429: error(
        "Too many requests or drips from this client address, or the wallet's next continue is not due yet " +
          "(continueTooSoon); see Retry-After",
      ),
      502: error("The transfer would fail, failed or did not land (the wallet may ask again)"),
      503: error(
        "The drip is off, busy, out of budget, at its SOL reserve or out of play money (poolLow), the chain is " +
          "unreachable, or Privy's keys cannot be fetched to check the identity token (identityUnavailable)",
      ),
    },
  }),
  dripStatus: route({
    method: "get",
    path: "/v1/drip",
    summary: "Whether the drip is on, what it sends, its budgets, and its balances as last read",
    responses: {
      200: json(S.DripStatus, "The drip"),
      503: error(
        "The drip is on but not serving: still opening, the chain has not answered (chainUnavailable, see " +
          "Retry-After), or another process serves this database's drip (dripDisabled)",
      ),
    },
  }),
  livez: route({
    method: "get",
    path: "/v1/livez",
    summary: "Liveness, for load balancers: the process serves requests",
    responses: { 200: json(z.strictObject({ ok: z.literal(true) }), "Serving") },
  }),
  health: route({
    method: "get",
    path: "/v1/health",
    summary: "Readiness: the index is fresh and not halted",
    responses: { 200: json(S.Health, "Fresh"), 503: json(S.Health, "Stale, failing or halted") },
  }),
};

const limitOf = (s: string | undefined, fallback: number, max: number) => Math.min(s ? Number(s) : fallback, max);

export function createApp(d: AppDeps): OpenAPIHono<AppEnv> {
  const clock = d.clock ?? (() => Math.floor(Date.now() / 1000));
  const limiter = new RateLimit(d.readingsPerMinute);
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success)
        return c.json(
          { error: result.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ") },
          400,
        );
    },
  });

  // Outermost, so every answer carries them: preflights, refusals and errors included.
  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(EVERY_ANSWER)) c.header(name, value);
  });
  // CORS next, so that every answer (refusals included) carries it. A read is public, read-only and credential-free,
  // so any origin may make it (`*`), and its answer is the same whoever asks: no `Vary: Origin`, so a shared cache
  // (Cloudflare's ignores Vary) can never hand one site an answer made for another. A write (the drip, names,
  // readings) and every preflight stay with the web app's origins only.
  const anyOrigin = cors({ origin: "*", allowMethods: ["GET"], exposeHeaders: ["retry-after"] });
  const appOrigins = cors({
    origin: d.corsOrigins,
    allowMethods: ["GET", "POST"],
    allowHeaders: ["content-type", IDENTITY_HEADER],
    exposeHeaders: ["retry-after"],
    maxAge: 600,
  });
  app.use("*", (c, next) =>
    c.req.method === "GET" || c.req.method === "HEAD" ? anyOrigin(c, next) : appOrigins(c, next),
  );
  // Every answer says how fresh it must be (freshness.ts): what a shared cache may keep, and for how long.
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", cacheControl(c.req.method, c.req.path, c.res.status));
  });
  app.use(
    "*",
    timeout(
      d.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      () => new HTTPException(504, { message: "the request timed out" }),
    ),
  );
  app.use("*", async (c, next) => {
    if (c.req.url.length - new URL(c.req.url).origin.length > MAX_URL_BYTES)
      return c.json({ error: `the request URL is longer than ${MAX_URL_BYTES} bytes` }, 414);
    return next();
  });
  const tooLarge = (c: Context) => c.json({ error: "request body too large" }, 413);
  const readingsBody = bodyLimit({ maxSize: MAX_READING_BYTES, onError: tooLarge });
  const otherBody = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });
  const isReadingPost = (c: Context) => c.req.method === "POST" && /^\/v1\/rounds\/[^/]+\/readings$/.test(c.req.path);
  app.use("*", (c, next) => (isReadingPost(c) ? readingsBody(c, next) : otherBody(c, next)));
  // Rate limited before anything is parsed or verified.
  const client = (c: Context<AppEnv>) =>
    clientAddress(c.env?.ip ?? null, c.req.header("x-forwarded-for"), d.trustedProxies);
  app.use("/v1/rounds/:address/readings", async (c, next) => {
    if (c.req.method !== "POST") return next();
    if (!limiter.take(client(c) ?? "unknown"))
      return c.json({ error: "too many readings from this address; retry in a minute" }, 429);
    return next();
  });
  app.onError((e, c) => {
    if (e instanceof NotFound) return c.json({ error: e.message }, 404);
    if (e instanceof DripRefused) {
      if (e.retryAfter !== undefined) c.header("Retry-After", String(Math.max(1, Math.ceil(e.retryAfter))));
      return c.json({ error: e.message, code: e.code }, e.status);
    }
    if (e instanceof NameRefused) {
      if (e.retryAfter !== undefined) c.header("Retry-After", String(e.retryAfter));
      return c.json({ error: e.message, code: e.code }, e.status);
    }
    if (e instanceof ReadingRefused) {
      if (e.retryAfter !== undefined) c.header("Retry-After", String(Math.ceil(e.retryAfter)));
      return c.json({ error: e.message }, e.status);
    }
    // Hono's own refusals (malformed JSON, the timeout): their status and message, as JSON.
    if (e instanceof HTTPException) return c.json({ error: e.message || "request refused" }, e.status);
    // Anything else is ours: logged with its stack, never shown.
    d.log.error(`${c.req.method} ${c.req.path}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return c.json({ error: "internal error" }, 500);
  });
  app.notFound((c) => c.json({ error: `no route ${c.req.method} ${c.req.path}` }, 404));

  const feedOr404 = (name: string) => {
    const f = d.views.feedByName(name);
    if (!f) throw new NotFound(`no feed ${name}`);
    return f;
  };

  app.openapi(routes.feeds, (c) => c.json({ feeds: d.views.feeds() }, 200));

  app.openapi(routes.feed, (c) => c.json(feedOr404(c.req.valid("param").name), 200));

  app.openapi(routes.feedRounds, (c) => {
    const f = feedOr404(c.req.valid("param").name);
    const q = c.req.valid("query");
    const rounds = d.views.feedRounds(f.address, q.before ? Number(q.before) : null, limitOf(q.limit, 50, 500));
    return c.json({ rounds }, 200);
  });

  app.openapi(routes.eligibility, (c) => {
    const { name } = c.req.valid("param");
    const q = c.req.valid("query");
    const e = d.views.eligibility(name, BigInt(q.threshold), q.windowStart ? Number(q.windowStart) : null);
    if (!e) throw new NotFound(`no feed ${name}`);
    return c.json(e, 200);
  });

  app.openapi(routes.round, (c) => {
    const { address } = c.req.valid("param");
    const round = d.views.round(address);
    if (!round) throw new NotFound(`no round ${address}`);
    return c.json(round, 200);
  });

  app.openapi(routes.markets, (c) => {
    const q = c.req.valid("query");
    const feed = q.feed === undefined ? undefined : feedOr404(q.feed).address;
    return c.json({ markets: d.views.markets({ ...(feed && { feed }), ...(q.status && { status: q.status }) }) }, 200);
  });

  app.openapi(routes.market, (c) => {
    const { address } = c.req.valid("param");
    const market = d.views.market(address);
    if (!market) throw new NotFound(`no market ${address}`);
    return c.json(market, 200);
  });

  app.openapi(routes.trades, (c) => {
    const { address } = c.req.valid("param");
    const trades = d.views.trades(address, limitOf(c.req.valid("query").limit, 20, 100));
    if (!trades) throw new NotFound(`no market ${address}`);
    return c.json({ trades }, 200);
  });

  app.openapi(routes.quote, (c) => {
    const { address } = c.req.valid("param");
    const q = c.req.valid("query");
    if (d.views.now() === null) return c.json({ error: "the index has not read the chain yet" }, 503);
    try {
      const quote = d.views.quote(address, q.direction, BigInt(q.amount), BigInt(q.minOutput ?? "0"));
      if (!quote) throw new NotFound(`no market ${address}`);
      return c.json(quote, 200);
    } catch (e) {
      if (e instanceof PmAmmMathError)
        return c.json({ error: `pm-AMM would refuse this swap: ${e.error}`, refusal: e.error }, 422);
      throw e;
    }
  });

  app.openapi(routes.leaderboard, (c) =>
    c.json({ leaderboard: d.views.leaderboard(limitOf(c.req.valid("query").limit, 100, 1000)) }, 200),
  );

  app.openapi(routes.stats, (c) => c.json(d.views.stats(), 200));

  app.openapi(routes.wallet, (c) => {
    const { address } = c.req.valid("param");
    const wallet = d.views.wallet(address);
    if (!wallet) return c.json({ error: "the index has not read the chain yet" }, 503);
    return c.json(wallet, 200);
  });

  app.openapi(routes.postReading, async (c) => {
    const { address } = c.req.valid("param");
    const { created, ...stored } = await d.readings.submit(address, c.req.valid("json"));
    return created ? c.json(stored, 201) : c.json(stored, 200);
  });

  app.openapi(routes.readings, (c) => {
    const { address } = c.req.valid("param");
    return c.json({ readings: d.readings.list(address, c.req.valid("query").kind) }, 200);
  });

  app.openapi(routes.observations, (c) => {
    const f = feedOr404(c.req.valid("param").name);
    const q = c.req.valid("query");
    const observations = d.readings.observations(
      f.address,
      q.before ? Number(q.before) : null,
      limitOf(q.limit, 50, 500),
    );
    return c.json({ observations }, 200);
  });

  const immutable = { "cache-control": "public, max-age=31536000, immutable" };
  app.openapi(routes.spec, (c) => {
    const { hash } = c.req.valid("param");
    const spec = d.specs.spec(hash);
    if (!spec) throw new NotFound(`no spec ${hash}`);
    // The exact canonical bytes, not a re-serialization: they are what the hash is over.
    return c.body(spec.bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/json",
      ...immutable,
    }) as never;
  });

  app.openapi(routes.blob, (c) => {
    const { hash } = c.req.valid("param");
    const blob = d.specs.blob(hash);
    if (!blob) throw new NotFound(`no blob ${hash}`);
    return c.body(blob as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/octet-stream",
      ...immutable,
    }) as never;
  });

  app.openapi(routes.names, (c) => c.json(d.names.submit(c.req.valid("json"), client(c)), 200));

  app.openapi(routes.drip, async (c) => {
    if (!d.drip) throw new DripRefused(503, "dripDisabled", "the drip is off");
    const token = c.req.valid("header")[IDENTITY_HEADER] ?? null;
    const wallet = c.req.valid("json").wallet;
    try {
      const r = await d.drip.request(wallet, client(c), token);
      return r.status === "confirmed" ? c.json(r, 200) : c.json(r, 202);
    } catch (e) {
      // A refusal is the player's answer, and the operator's only trace of a sign-in that did not get its play money.
      if (e instanceof DripRefused)
        d.log.info(
          `drip refused ${wallet} (${token === null ? "no" : "an"} identity token): ${e.status} ${e.code}: ${e.message}`,
        );
      throw e;
    }
  });

  app.openapi(routes.dripStatus, (c) =>
    c.json(d.drip ? { enabled: true as const, ...d.drip.status() } : { enabled: false as const }, 200),
  );

  app.openapi(routes.livez, (c) => c.json({ ok: true as const }, 200));

  app.openapi(routes.health, (c) => {
    const now = clock();
    const fresh = (p: PassState | null, every: number) => !!p && p.ok && now - p.at <= 3 * every + 60;
    const pass = (p: PassState | null, every: number) => ({
      at: p?.at ?? null,
      ok: fresh(p, every),
      error: p && !p.ok ? p.error : null,
    });
    const halts = d.indexer.halts();
    const reconcile = pass(d.indexer.lastReconcile, Math.max(d.pollSecs, d.reconcileSecs ?? d.pollSecs));
    const history = pass(d.indexer.lastHistory, d.pollSecs);
    const programs = pass(d.indexer.lastPrograms, Math.max(d.pollSecs, d.programsSecs ?? d.pollSecs));
    const body = { ok: reconcile.ok && history.ok && halts.length === 0, now, reconcile, history, programs, halts };
    return body.ok ? c.json(body, 200) : c.json(body, 503);
  });

  app.doc31("/v1/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "Parallax API",
      version: "1.0.0",
      description:
        "Camera-count oracle and prediction markets on Solana devnet: feeds, rounds and markets, indexed from " +
        "finalized accounts and transactions.",
    },
  });
  return app;
}
