// The Linecall API over HTTP (contract: product/api/DESIGN.md, /v1/openapi.json).
import type { Spec } from "@parallax/core";
import { liveChannel, liveUrl } from "./live";
import { ApiError, ApiUnreachable, type DataSource } from "./source";
import type {
  Eligibility,
  ErrorBody,
  Feed,
  Health,
  LeaderboardEntry,
  Market,
  RoundDetail,
  RoundSummary,
  Quote,
  Stats,
  StoredReading,
  Trade,
  Wallet,
} from "./types";

type Query = Record<string, string | number | undefined>;

export function httpSource(base: string): DataSource {
  /** Every request to the API: a fetch that gets no response at all is an ApiUnreachable, never a bare TypeError. */
  const call = (url: URL, init?: RequestInit): Promise<Response> =>
    fetch(url, init).catch((e: unknown) => {
      throw new ApiUnreachable(url.origin, e);
    });
  const request = (path: string, query: Query = {}): Promise<Response> => {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    return call(url);
  };
  /** The body of a successful answer; any other answer becomes an ApiError carrying the API's own message. */
  const ok = async <T>(res: Response): Promise<T> => {
    if (res.ok) return (await res.json()) as T;
    const text = await res.text();
    let body: (ErrorBody & { refusal?: string }) | null = null;
    try {
      body = JSON.parse(text) as ErrorBody & { refusal?: string };
    } catch {
      // Not the API's JSON (a proxy's error page): report the status and the text as received.
    }
    // A refused quote names pm-AMM's error in `refusal`; other errors carry `code` where the API defines one.
    throw new ApiError(res.status, body?.error ?? (text || res.statusText), body?.code ?? body?.refusal);
  };
  const get = async <T>(path: string, query?: Query): Promise<T> => ok<T>(await request(path, query));
  const enc = encodeURIComponent;

  return {
    live: liveChannel(liveUrl(base)),
    feeds: async () => (await get<{ feeds: Feed[] }>("/v1/feeds")).feeds,
    feed: (name) => get<Feed>(`/v1/feeds/${enc(name)}`),
    rounds: async (feed, o) =>
      (await get<{ rounds: RoundSummary[] }>(`/v1/feeds/${enc(feed)}/rounds`, { before: o?.before, limit: o?.limit }))
        .rounds,
    spec: (hash) => get<Spec>(`/v1/specs/${enc(hash)}`),
    round: (address) => get<RoundDetail>(`/v1/rounds/${enc(address)}`),
    readings: async (round) =>
      (await get<{ readings: StoredReading[] }>(`/v1/rounds/${enc(round)}/readings`, { kind: "revealed" })).readings,
    markets: async (o) =>
      (await get<{ markets: Market[] }>("/v1/markets", { feed: o?.feed, status: o?.status })).markets,
    market: (address) => get<Market>(`/v1/markets/${enc(address)}`),
    quote: (market, direction, amount) =>
      get<Quote>(`/v1/markets/${enc(market)}/quote`, { direction, amount: amount.toString() }),
    eligibility: (feed, windowStart, threshold) =>
      get<Eligibility>(`/v1/feeds/${enc(feed)}/eligibility`, { windowStart, threshold }),
    trades: async (market, limit) =>
      (await get<{ trades: Trade[] }>(`/v1/markets/${enc(market)}/trades`, { limit })).trades,
    leaderboard: async (limit) =>
      (await get<{ leaderboard: LeaderboardEntry[] }>("/v1/leaderboard", { limit })).leaderboard,
    wallet: (address) => get<Wallet>(`/v1/wallets/${enc(address)}`),
    stats: () => get<Stats>("/v1/stats"),
    claimInitials: async (claim) => {
      await ok<unknown>(
        await call(new URL("/v1/names", base), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(claim),
        }),
      );
    },
    // Readiness answers 503 with the same report when the index is stale: both are an answer, not a failure.
    health: async () => {
      const res = await request("/v1/health");
      return res.status === 503 ? ((await res.json()) as Health) : ok<Health>(res);
    },
  };
}
