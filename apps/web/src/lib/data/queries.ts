// Every read the app makes, with its freshness policy in one place. Live state (rounds, markets, the player's
// tickets) refreshes on a short beat; history and specs are immutable once they exist.
import { queryOptions } from "@tanstack/react-query";
import type { DataSource } from "../api/source";
import type { Market, SwapDirection } from "../api/types";

/** How often live state is re-read (the API's indexer itself polls the chain every few seconds). */
export const LIVE_MS = 4_000;
const SLOW_MS = 15_000;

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
      refetchInterval: LIVE_MS,
    }),
  round: (d: DataSource, address: string) =>
    queryOptions({ queryKey: ["round", address], queryFn: () => d.round(address), refetchInterval: LIVE_MS }),
  readings: (d: DataSource, round: string) =>
    queryOptions({ queryKey: ["readings", round], queryFn: () => d.readings(round), refetchInterval: LIVE_MS }),
  markets: (d: DataSource, feed: string) =>
    queryOptions({ queryKey: ["markets", feed], queryFn: () => d.markets({ feed }), refetchInterval: LIVE_MS }),
  /** Every market (the player's tickets span feeds). */
  allMarkets: (d: DataSource) =>
    queryOptions({ queryKey: ["markets", "*"], queryFn: () => d.markets(), refetchInterval: LIVE_MS }),
  quote: (d: DataSource, market: Market, direction: SwapDirection, amount: bigint) =>
    queryOptions({
      queryKey: ["quote", market.address, direction, amount.toString()],
      queryFn: () => d.quote(market.address, direction, amount),
      refetchInterval: LIVE_MS,
      retry: false,
    }),
  /** The market's latest plays. */
  trades: (d: DataSource, market: string) =>
    queryOptions({ queryKey: ["trades", market], queryFn: () => d.trades(market, 12), refetchInterval: LIVE_MS }),
  wallet: (d: DataSource, address: string) =>
    queryOptions({ queryKey: ["wallet", address], queryFn: () => d.wallet(address), refetchInterval: LIVE_MS }),
  leaderboard: (d: DataSource) =>
    queryOptions({ queryKey: ["leaderboard"], queryFn: () => d.leaderboard(50), refetchInterval: SLOW_MS }),
  stats: (d: DataSource) => queryOptions({ queryKey: ["stats"], queryFn: () => d.stats(), refetchInterval: SLOW_MS }),
  health: (d: DataSource) =>
    queryOptions({ queryKey: ["health"], queryFn: () => d.health(), refetchInterval: SLOW_MS }),
};
