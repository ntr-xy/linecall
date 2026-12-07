// The keeper's configuration file and its pause list.
//
// The configuration names the feeds the keeper serves (it pays rent for their rounds, so it never adopts feeds on its
// own: anyone can register a feed with any cadence) and its market and alert policy. Relative paths in it are relative
// to the configuration file. The pause list is a separate file, re-read every tick, so an operator can stop new markets
// on a feed before a planned spec change without a restart (architecture §12: a rewarded feed's spec changes only
// after its markets are paused and the open ones resolved). It fails closed: a missing or unreadable pause list pauses
// every feed.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const usdc = z
  .string()
  .regex(/^\d+(\.\d{1,6})?$/, "whole tokens with at most 6 decimals")
  .transform((s) => {
    const [whole, frac = ""] = s.split(".");
    return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  });
const sol = z
  .number()
  .nonnegative()
  .transform((x) => BigInt(Math.round(x * 1e9)));

export const KeeperConfigSchema = z
  .strictObject({
    /** Names of the oracle feeds whose rounds the keeper opens and cranks. */
    feeds: z.array(z.string().min(1)).min(1),
    /** Open each round this long before its window, capped at the oracle's `max_open_lead_secs`. Default: that cap. */
    roundLeadSecs: z.number().int().positive().optional(),
    /** Seconds between ticks. */
    tickSecs: z.number().int().positive().default(20),
    /**
     * A round to sync whose window starts within the next tick plus this margin is synced in a transaction of its own:
     * a transaction is due by its earliest window, and one landing after that window started would revert the syncs of
     * every later round batched with it. The margin covers sending and confirmation.
     */
    syncAloneMarginSecs: z.number().int().nonnegative().default(60),
    /**
     * A settled round's commits are closed by their verifiers (who get the rent back); the keeper closes whatever is left
     * this long after settlement, so unrevealed commits are penalized and exposure is released even if a verifier is
     * gone.
     */
    commitCloseGraceSecs: z.number().int().nonnegative().default(600),
    /**
     * Windows that started without a round are opened late (NotOpened) at most this many per tick, oldest first: after a
     * long outage the backfill spreads over ticks instead of spending the wallet at once.
     */
    lateOpensPerTick: z.number().int().nonnegative().default(6),
    /** Open no late round and no market unless the wallet keeps at least this much SOL after the tick's spending. */
    reserveSol: sol.prefault(0.4),
    /** Where the status JSON is written after every tick (atomically). */
    statusPath: z.string().min(1),
    /** JSON file `{ "paused": ["<feed name>", …] }`. Missing or unreadable: every feed is paused. */
    pauseListPath: z.string().min(1),
    markets: z
      .strictObject({
        /** Collateral the keeper deposits as liquidity into each market it opens (whole mUSDC). */
        seedUsdc: usdc.refine((v) => v > 0n, "pm-AMM refuses an empty deposit").prefault("50"),
        /**
         * Markets open on one window of each period of this many seconds (UTC-aligned), not on every window: each market
         * locks ~0.0278 SOL that pm-AMM never returns (its market, mints and vault, two Metaplex metadata accounts
         * holding Metaplex's 0.01 SOL fee each, and the adapter's Market).
         */
        windowEverySecs: z
          .number()
          .int()
          .positive()
          .default(12 * 3600),
        /**
         * Open a market only on a window at least this far ahead: time to trade, and pm-AMM refuses an end_ts less
         * than 300 s away.
         */
        minLeadSecs: z.number().int().min(360).default(1800),
        /** What one market costs the opener, for the reserve check: the ~0.0278 SOL measured on devnet, rounded up. */
        costSol: sol.prefault(0.03),
      })
      .prefault({}),
    alerts: z
      .strictObject({
        /**
         * Alert below these wallet balances. lowSol must exceed `reserveSol`: at the reserve the keeper has already
         * stopped opening markets, so the alert has to come first (by about a day of markets, to leave time to top up).
         */
        lowSol: sol.prefault(1),
        lowUsdc: usdc.prefault("100"),
        /** Alert on an unresolved market whose followed window started longer ago than this. */
        unresolvedSecs: z.number().int().positive().default(3600),
        /** Alert on a round still settling this long after its reveal phase ended. */
        stuckSettlingSecs: z.number().int().positive().default(900),
        /**
         * Alert when a served feed's source has been seen to change more than `sourceChangesMax` times within the last
         * `sourceChangesWindowSecs` (chain time): a source operator flapping, or a compromised one.
         */
        sourceChangesMax: z.number().int().nonnegative().default(3),
        sourceChangesWindowSecs: z
          .number()
          .int()
          .positive()
          .default(24 * 3600),
      })
      .prefault({}),
  })
  .refine((c) => c.alerts.lowSol > c.reserveSol, {
    message: "alerts.lowSol must exceed reserveSol: at the reserve the keeper has already stopped opening markets",
    path: ["alerts", "lowSol"],
  });

export type KeeperConfig = z.output<typeof KeeperConfigSchema>;

/** Reads and checks the configuration; its relative paths become relative to the configuration file. */
export function loadConfig(path: string): KeeperConfig {
  const config = KeeperConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const dir = dirname(resolve(path));
  return { ...config, statusPath: resolve(dir, config.statusPath), pauseListPath: resolve(dir, config.pauseListPath) };
}

const PauseListSchema = z.strictObject({ paused: z.array(z.string()) });

/** The feed names paused for new markets. Throws if the file is missing, unreadable or malformed: the caller fails
 *  closed (pauses every feed). */
export function readPauseList(path: string): Set<string> {
  return new Set(PauseListSchema.parse(JSON.parse(readFileSync(path, "utf8"))).paused);
}
