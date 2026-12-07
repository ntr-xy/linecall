// Arcade initials (POST /v1/names; DESIGN.md §4a): a wallet names itself on the leaderboard with three characters it
// signs. The message, the character rules and the signature check are @parallax/core's (initials.ts), shared with the
// web app that asks the wallet to sign. Accepted only when the claim's `at` is within INITIALS_MAX_SKEW_SECS of now
// and newer than the claim stored for the wallet, so a claim cannot be replayed over a newer one; the same claim again
// changes nothing. Requests are limited per client key (and per IPv6 /48) before anything is verified. Only a wallet the
// index has seen play (a pm-AMM flow) or that the drip funded may claim, so throwaway keys cannot grow the table.

import type { Database } from "bun:sqlite";
import {
  INITIALS_MAX_SKEW_SECS,
  initialsDenied,
  initialsSigned,
  initialsValid,
  type InitialsClaim,
} from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { RateLimit, siteKey } from "./limits";

export type NameCode =
  | "tooManyAttempts"
  | "invalidWallet"
  | "unknownWallet"
  | "invalidInitials"
  | "deniedInitials"
  | "clockSkew"
  | "badSignature"
  | "replayed";

export class NameRefused extends Error {
  override name = "NameRefused";
  constructor(
    readonly status: 400 | 401 | 403 | 409 | 422 | 429,
    readonly code: NameCode,
    message: string,
    /** Seconds after which asking again can succeed, when known. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export type NamesOptions = {
  db: Database;
  /** Claims a client key may post per minute (an IPv6 /48, 4 times that). */
  perClientPerMinute: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
};

export class Names {
  readonly #db: Database;
  readonly #clock: () => number;
  readonly #attempts: RateLimit;
  readonly #siteAttempts: RateLimit;

  constructor(o: NamesOptions) {
    this.#db = o.db;
    this.#clock = o.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#attempts = new RateLimit(o.perClientPerMinute, () => this.#clock() * 1000);
    this.#siteAttempts = new RateLimit(4 * o.perClientPerMinute, () => this.#clock() * 1000);
  }

  /**
   * Stores `claim` for `client` (its key, limits.ts; null: unknown, which shares one bucket). Returns what is stored.
   * Throws NameRefused.
   */
  submit(claim: InitialsClaim, client: string | null): Pick<InitialsClaim, "wallet" | "initials" | "at"> {
    const key = client ?? "unknown";
    const site = client === null ? null : siteKey(client);
    if (!this.#attempts.take(key) || (site !== null && !this.#siteAttempts.take(site)))
      throw new NameRefused(429, "tooManyAttempts", "too many initials from this address; retry in a minute", 60);
    let wallet: PublicKey;
    try {
      wallet = new PublicKey(claim.wallet);
    } catch {
      throw new NameRefused(400, "invalidWallet", "wallet is not a public key");
    }
    if (wallet.toBase58() !== claim.wallet)
      throw new NameRefused(400, "invalidWallet", "wallet is not a canonical base58 public key");
    if (!initialsValid(claim.initials))
      throw new NameRefused(400, "invalidInitials", "initials are three of A-Z and 0-9");
    if (initialsDenied(claim.initials)) throw new NameRefused(422, "deniedInitials", "those initials are not allowed");
    const now = this.#clock();
    if (Math.abs(now - claim.at) > INITIALS_MAX_SKEW_SECS)
      throw new NameRefused(
        422,
        "clockSkew",
        `at is more than ${INITIALS_MAX_SKEW_SECS} s from the API's clock (${now}); sign again with the time now`,
      );
    const known = this.#db
      .query(
        `SELECT 1 FROM pm_flows WHERE trader = ?1
         UNION ALL SELECT 1 FROM drips WHERE wallet = ?1 AND state IN ('pending', 'landed') LIMIT 1`,
      )
      .get(claim.wallet);
    if (!known)
      throw new NameRefused(
        403,
        "unknownWallet",
        "only a wallet that has played (or been funded by the drip) can enter initials",
      );
    if (!initialsSigned(claim))
      throw new NameRefused(401, "badSignature", "the signature is not the wallet's over the initials message");

    const stored = { wallet: claim.wallet, initials: claim.initials, at: claim.at };
    const same = this.#db
      .query("SELECT 1 FROM initials WHERE wallet = ? AND at = ? AND initials = ? AND signature = ?")
      .get(claim.wallet, claim.at, claim.initials, claim.signature);
    if (same) return stored;
    const { changes } = this.#db
      .query(
        `INSERT INTO initials (wallet, initials, at, signature, received_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (wallet) DO UPDATE SET
           initials = excluded.initials, at = excluded.at, signature = excluded.signature,
           received_at = excluded.received_at
         WHERE excluded.at > initials.at`,
      )
      .run(claim.wallet, claim.initials, claim.at, claim.signature, now);
    if (changes === 0)
      throw new NameRefused(409, "replayed", "a claim at or after this one's time is already stored for this wallet");
    return stored;
  }
}
