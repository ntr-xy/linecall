// What the web app reads, as one interface: the Linecall API (http.ts) or the in-browser simulation (mock.ts).
import type { InitialsClaim, Spec } from "@parallax/core";
import type { LiveChannel } from "./live";
import type {
  Eligibility,
  Feed,
  Health,
  LeaderboardEntry,
  Market,
  Quote,
  RoundDetail,
  RoundSummary,
  Stats,
  StoredReading,
  SwapDirection,
  Trade,
  Wallet,
} from "./types";

export interface DataSource {
  /** Change notifications to refetch on, or null when the source has none (the app then polls). */
  readonly live: LiveChannel | null;
  feeds(): Promise<Feed[]>;
  feed(name: string): Promise<Feed>;
  /** The feed spec by hash (the pinned recipe: window length, the counting line). */
  spec(hash: string): Promise<Spec>;
  /** Newest first. */
  rounds(feed: string, opts?: { before?: number; limit?: number }): Promise<RoundSummary[]>;
  round(address: string): Promise<RoundDetail>;
  readings(round: string): Promise<StoredReading[]>;
  markets(opts?: { feed?: string; status?: Market["status"] }): Promise<Market[]>;
  market(address: string): Promise<Market>;
  /** amount in base units of what is sold. */
  quote(market: string, direction: SwapDirection, amount: bigint): Promise<Quote>;
  /** Whether the oracle would take a market on the feed's window at `threshold` now (and why not). */
  eligibility(feed: string, windowStart: number, threshold: number): Promise<Eligibility>;
  /** The market's swaps, newest first. */
  trades(market: string, limit?: number): Promise<Trade[]>;
  leaderboard(limit?: number): Promise<LeaderboardEntry[]>;
  wallet(address: string): Promise<Wallet>;
  stats(): Promise<Stats>;
  /** Publish a wallet's signed arcade initials (POST /v1/names); refusals are ApiErrors with the API's code. */
  claimInitials(claim: InitialsClaim): Promise<void>;
  health(): Promise<Health>;
}

/** The API never answered: the request failed before any response (offline, DNS, CORS, the API down). */
export class ApiUnreachable extends Error {
  override name = "ApiUnreachable";
  constructor(url: string, cause: unknown) {
    super(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** A refusal or failure from the data source, with the API's stable code when it gave one. */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}
