// Every read the app makes, with its freshness policy in one place. Live state (rounds, markets, the player's
// tickets) is refetched when the API's change stream names it (live.ts, useLiveUpdates), with a slow poll as a safety
// net; without the stream (it dropped, or the source has none) it polls on a short beat. Quotes also poll
// on a short beat, besides refetching on their market's changes: pm-AMM's liquidity winds down with time, so a quote
// changes with no event. History and specs never change once they exist.
import { queryOptions } from "@tanstack/react-query";
import type { DataSource } from "../api/source";
import type { Market, SwapDirection } from "../api/types";

/** How often live state is re-read without the change stream (the API's indexer itself polls every few seconds). */
export const LIVE_MS = 4_000;
/** The poll under an open change stream: only a safety net. */
const SAFETY_MS = 30_000;
const SLOW_MS = 15_000;

/** Live state's poll interval, chosen at each refetch from the stream's state. */
const live = (d: DataSource) => () => (d.live?.state() === "open" ? SAFETY_MS : LIVE_MS);

export const q = {
  feeds: (d: DataSource) => queryOptions({ queryKey: ["feeds"], queryFn: () => d.feeds(), refetchInterval: SLOW_MS }),
  feed: (d: DataSource, name: string) =>
    queryOptions({ queryKey: ["feed", name], queryFn: () => d.feed(name), refetchInterval: SLOW_MS }),
  spec: (d: DataSource, hash: string) =>
    queryOptions({ queryKey: ["spec", hash], queryFn: () => d.spec(hash), staleTime: Infinity }),
  rounds: (d: DataSource, feed: string) =>
    queryOptions({
      queryKey: ["rounds", feed],
      queryFn: () => d.rounds(feed, { limit: 24 }),
      refetchInterval: live(d),
    }),
  /** The feed's round at window `windowStart` (a market's receipt: the round it settled on), or null if none. */
  roundAt: (d: DataSource, feed: string, windowStart: number) =>
    queryOptions({
      queryKey: ["roundAt", feed, windowStart],
      queryFn: async () =>
        (await d.rounds(feed, { before: windowStart + 1, limit: 1 })).find((r) => r.windowStart === windowStart) ??
        null,
      staleTime: Infinity,
    }),
  round: (d: DataSource, address: string) =>
    queryOptions({ queryKey: ["round", address], queryFn: () => d.round(address), refetchInterval: live(d) }),
  readings: (d: DataSource, round: string) =>
    queryOptions({ queryKey: ["readings", round], queryFn: () => d.readings(round), refetchInterval: live(d) }),
  markets: (d: DataSource, feed: string) =>
    queryOptions({ queryKey: ["markets", feed], queryFn: () => d.markets({ feed }), refetchInterval: live(d) }),
  /** Every market (the player's tickets span feeds). */
  allMarkets: (d: DataSource) =>
    queryOptions({ queryKey: ["markets", "*"], queryFn: () => d.markets(), refetchInterval: live(d) }),
  quote: (d: DataSource, market: Market, direction: SwapDirection, amount: bigint) =>
    queryOptions({
      queryKey: ["quote", market.address, direction, amount.toString()],
      queryFn: () => d.quote(market.address, direction, amount),
      refetchInterval: LIVE_MS,
      retry: false,
    }),
  /** Whether a market can open on a window (a free-call round's "market opens soon", or why it won't). */
  eligibility: (d: DataSource, feed: string, windowStart: number, threshold: number) =>
    queryOptions({
      queryKey: ["eligibility", feed, windowStart, threshold],
      queryFn: () => d.eligibility(feed, windowStart, threshold),
      refetchInterval: SLOW_MS,
    }),
  /** The market's latest plays. */
  trades: (d: DataSource, market: string) =>
    queryOptions({ queryKey: ["trades", market], queryFn: () => d.trades(market, 12), refetchInterval: live(d) }),
  wallet: (d: DataSource, address: string) =>
    queryOptions({ queryKey: ["wallet", address], queryFn: () => d.wallet(address), refetchInterval: live(d) }),
  leaderboard: (d: DataSource) =>
    queryOptions({ queryKey: ["leaderboard"], queryFn: () => d.leaderboard(50), refetchInterval: SLOW_MS }),
  stats: (d: DataSource) => queryOptions({ queryKey: ["stats"], queryFn: () => d.stats(), refetchInterval: SLOW_MS }),
  health: (d: DataSource) =>
    queryOptions({ queryKey: ["health"], queryFn: () => d.health(), refetchInterval: SLOW_MS }),
};
