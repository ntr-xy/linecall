// The HTTP API: routes defined with @hono/zod-openapi, so the OpenAPI 3.1 document at /v1/openapi.json is generated
// from the same schemas that validate requests and type responses. Every route here reads SQLite only (views.ts): no
// request reaches the RPC.

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { Halt, PassState } from "./indexer";
import type { Logger } from "./log";
import * as S from "./schemas";
import type { Views } from "./views";

/** The largest request body any route accepts until a route sets its own (B1 has no request bodies). */
export const MAX_BODY_BYTES = 64 * 1024;

export type AppDeps = {
  views: Views;
  /** The indexer's state, for health. */
  indexer: { lastReconcile: PassState | null; lastHistory: PassState | null; halts(): Halt[] };
  log: Logger;
  corsOrigins: string[];
  /** The indexer's poll interval: a pass older than three of them (plus a minute) is stale. */
  pollSecs: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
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

export const routes = {
  feeds: createRoute({
    method: "get",
    path: "/v1/feeds",
    summary: "Every feed: spec, operating hours, stats epoch, source, histogram, next window",
    responses: { 200: json(z.strictObject({ feeds: z.array(S.Feed) }), "Feeds") },
  }),
  feed: createRoute({
    method: "get",
    path: "/v1/feeds/{name}",
    request: { params: FeedName },
    responses: { 200: json(S.Feed, "The feed"), 404: error("No such feed") },
  }),
  feedRounds: createRoute({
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
  round: createRoute({
    method: "get",
    path: "/v1/rounds/{address}",
    summary: "A round: phase, outcome, deadlines, source, commits and reveals, transactions",
    request: { params: Address },
    responses: { 200: json(S.RoundDetail, "The round"), 400: error("Not an address"), 404: error("No such round") },
  }),
  markets: createRoute({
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
  market: createRoute({
    method: "get",
    path: "/v1/markets/{address}",
    request: { params: Address },
    responses: { 200: json(S.Market, "The market"), 400: error("Not an address"), 404: error("No such market") },
  }),
  livez: createRoute({
    method: "get",
    path: "/v1/livez",
    summary: "Liveness, for load balancers: the process serves requests",
    responses: { 200: json(z.strictObject({ ok: z.literal(true) }), "Serving") },
  }),
  health: createRoute({
    method: "get",
    path: "/v1/health",
    summary: "Readiness: the index is fresh and not halted",
    responses: { 200: json(S.Health, "Fresh"), 503: json(S.Health, "Stale, failing or halted") },
  }),
};

const limitOf = (s: string | undefined, fallback: number, max: number) => Math.min(s ? Number(s) : fallback, max);

export function createApp(d: AppDeps): OpenAPIHono {
  const clock = d.clock ?? (() => Math.floor(Date.now() / 1000));
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success)
        return c.json(
          { error: result.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ") },
          400,
        );
    },
  });

  app.use(
    "*",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "request body too large" }, 413) }),
  );
  app.use("*", cors({ origin: d.corsOrigins.includes("*") ? "*" : d.corsOrigins }));
  app.onError((e, c) => {
    if (e instanceof NotFound) return c.json({ error: e.message }, 404);
    d.log.error(`${c.req.method} ${c.req.path}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return c.json({ error: "internal error" }, 500);
  });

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

  app.openapi(routes.livez, (c) => c.json({ ok: true as const }, 200));

  app.openapi(routes.health, (c) => {
    const now = clock();
    const fresh = (p: PassState | null) => !!p && p.ok && now - p.at <= 3 * d.pollSecs + 60;
    const pass = (p: PassState | null) => ({ at: p?.at ?? null, ok: fresh(p), error: p && !p.ok ? p.error : null });
    const halts = d.indexer.halts();
    const reconcile = pass(d.indexer.lastReconcile);
    const history = pass(d.indexer.lastHistory);
    const body = { ok: reconcile.ok && history.ok && halts.length === 0, now, reconcile, history, halts };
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
