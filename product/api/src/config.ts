// The API's configuration, from the environment only (no secrets in the repo). Everything the process needs is here,
// so it runs the same on a laptop and on AWS.
//
//   SOLANA_RPC               comma-separated RPC endpoints, failover in order (default public devnet)
//   PARALLAX_DB              SQLite file (WAL mode; the API is its only writer)              required
//   PARALLAX_CORS_ORIGINS    comma-separated origins the web app is served from (https://host[:port]); CORS and
//                            WebSocket upgrades from a browser are allowed from these only (default: none)
//   PARALLAX_PORT            listen port (default 8787)
//   PARALLAX_POLL_SECS       indexer poll interval: history of the programs and live markets (default 15)
//   PARALLAX_RECONCILE_SECS  how often current state (accounts) is reconciled (default 60)
//   PARALLAX_PROGRAMS_SECS   how often our programs' deployments are read (default 300)
//   PARALLAX_LP_POLL_SECS    how often a live market's liquidity positions are read (default 600)
//   PARALLAX_SETTLED_POLL_SECS  how often a resolved market's history and positions are read (default 21600)
//   PARALLAX_HISTORY_PER_ADDRESS  transactions ingested per followed address per poll, at most (default 100)
//   PARALLAX_RPC_CREDITS_PER_DAY  the indexer's RPC credit budget (Helius credits; default 100000, DESIGN.md §2a)
//   PARALLAX_RPC_RPS         the indexer's RPC request rate, per second (default 10)
//   PARALLAX_HOUSE_WALLETS   comma-separated wallets the leaderboard does not rank (the keeper's)
//   PARALLAX_SPECS_DIR       specs/<hash>.json and specs/blobs/<sha256> (the repo's specs/)      required
//   PARALLAX_TRUSTED_PROXIES comma-separated CIDRs of the reverse proxies in front of the API: X-Forwarded-For is read
//                            only through peers in them (limits.ts) (default: none, so the socket peer is the client)
//   PARALLAX_READINGS_PER_MIN  readings a client address may post per minute (default 30)
//   PARALLAX_NAMES_PER_MIN   arcade initials a client address may post per minute (default 10; an IPv6 /48, 4 times)
//   PARALLAX_DRIP_KEYPAIR    path to the drip wallet's keypair file (solana-keygen JSON); unset: the drip is off.
//                            Read once at start; neither its contents nor its path are ever logged
//   PARALLAX_PRIVY_APP_ID    the web app's Privy app id: the drip funds only that app's signed-in players, verifying
//                            their identity tokens against its keys (https://auth.privy.io/api/v1/apps/<id>/jwks.json).
//                            Required whenever PARALLAX_DRIP_KEYPAIR is set (the API refuses to start without it)
//   PARALLAX_DRIP_COLLATERAL       the collateral (mUSDC base units) each drip sends from the drip wallet's pool
//                                  (default 100000000: 100 mUSDC)
//   PARALLAX_DRIP_HOURLY_LAMPORTS  the drip's global budget over any hour, at each drip's cost (0.01 SOL sent, the
//                                  rent of the player's collateral account, the fee) (default 0.5 SOL: 41 drips)
//   PARALLAX_DRIP_DAILY_LAMPORTS   over any 24 hours (default 2 SOL: 166 drips)
//   PARALLAX_DRIP_RESERVE_LAMPORTS the drip wallet never drops below this (default 0.1 SOL)
//   PARALLAX_DRIP_HOURLY_STAKES    sends (each one stake) over any hour (default 40), and over any 24 hours:
//   PARALLAX_DRIP_DAILY_STAKES     (default 160): the cap on play money handed out
//   PARALLAX_DRIP_PER_CLIENT_PER_HOUR  drips a client address (IPv6: its /64) may receive per hour (default 5)
//   PARALLAX_DRIP_PER_SITE_PER_HOUR    drips an IPv6 /48 may receive per hour, across its /64s (default 10)
//   PARALLAX_DRIP_CONTINUE_SECS    a funded wallet that lost its stake may continue this long after its last send
//                                  (default 21600: 6 h)
//   PARALLAX_DRIP_REFILL_URL       the play-money faucet the drip refills its pool from (drip-refill.ts; POST
//                                  {wallet, role}); unset: the pool is refilled by hand
//   PARALLAX_DRIP_REFILL_BELOW     refill when the pool covers fewer drips than this (default 20)

import { endpointsFromEnv } from "@parallax/chain";
import { z } from "zod";
import { parseCidr, type Cidr } from "./limits";

const list = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const int = (fallback: number) => z.coerce.number().int().min(0).default(fallback);

const Env = z.object({
  PARALLAX_DB: z.string().min(1),
  PARALLAX_CORS_ORIGINS: z.string().default(""),
  PARALLAX_PORT: int(8787),
  PARALLAX_POLL_SECS: int(15).pipe(z.number().min(1)),
  PARALLAX_RECONCILE_SECS: int(60).pipe(z.number().min(1)),
  PARALLAX_PROGRAMS_SECS: int(300).pipe(z.number().min(1)),
  PARALLAX_LP_POLL_SECS: int(600),
  PARALLAX_SETTLED_POLL_SECS: int(21_600),
  PARALLAX_HISTORY_PER_ADDRESS: int(100).pipe(z.number().min(1)),
  PARALLAX_RPC_CREDITS_PER_DAY: int(100_000).pipe(z.number().min(1)),
  PARALLAX_RPC_RPS: int(10).pipe(z.number().min(1)),
  PARALLAX_HOUSE_WALLETS: z.string().default(""),
  PARALLAX_SPECS_DIR: z.string().min(1),
  PARALLAX_TRUSTED_PROXIES: z.string().default(""),
  PARALLAX_READINGS_PER_MIN: int(30).pipe(z.number().min(1)),
  PARALLAX_NAMES_PER_MIN: int(10).pipe(z.number().min(1)),
  PARALLAX_DRIP_KEYPAIR: z.string().min(1).optional(),
  PARALLAX_PRIVY_APP_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "a Privy app id (letters, digits, - and _)")
    .optional(),
  PARALLAX_DRIP_COLLATERAL: z
    .string()
    .regex(/^[1-9]\d{0,19}$/, "a positive whole number of base units")
    .default("100000000")
    .transform(BigInt)
    .refine((v) => v < 1n << 64n, "more than a u64"),
  PARALLAX_DRIP_HOURLY_LAMPORTS: int(500_000_000),
  PARALLAX_DRIP_DAILY_LAMPORTS: int(2_000_000_000),
  PARALLAX_DRIP_RESERVE_LAMPORTS: int(100_000_000),
  PARALLAX_DRIP_HOURLY_STAKES: int(40).pipe(z.number().min(1)),
  PARALLAX_DRIP_DAILY_STAKES: int(160).pipe(z.number().min(1)),
  PARALLAX_DRIP_PER_CLIENT_PER_HOUR: int(5).pipe(z.number().min(1)),
  PARALLAX_DRIP_PER_SITE_PER_HOUR: int(10).pipe(z.number().min(1)),
  PARALLAX_DRIP_CONTINUE_SECS: int(21_600).pipe(z.number().min(1)),
  PARALLAX_DRIP_REFILL_URL: z.url().optional(),
  PARALLAX_DRIP_REFILL_BELOW: int(20).pipe(z.number().min(1)),
});

/** An origin a browser sends: scheme, host and optional port, nothing else. */
const ORIGIN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/**
 * Whether the drip serves: the keypair file's path (never logged; null: the drip is off), and the Privy app whose
 * signed-in players it funds, which a serving drip always has.
 */
type DripServing = { keypairPath: null; privyAppId: string | null } | { keypairPath: string; privyAppId: string };

export type Config = {
  rpc: string[];
  dbPath: string;
  corsOrigins: string[];
  port: number;
  pollSecs: number;
  reconcileSecs: number;
  programsSecs: number;
  lpPollSecs: number;
  settledPollSecs: number;
  historyPerAddress: number;
  rpcBudget: { creditsPerDay: number; requestsPerSecond: number };
  houseWallets: string[];
  specsDir: string;
  trustedProxies: Cidr[];
  readingsPerMinute: number;
  namesPerMinute: number;
  drip: DripServing & {
    /** Collateral base units each drip sends. */
    collateral: bigint;
    hourlyLamports: number;
    dailyLamports: number;
    hourlyStakes: number;
    dailyStakes: number;
    reserveLamports: number;
    perClientPerHour: number;
    perSitePerHour: number;
    /** A funded wallet that lost its stake may continue this long after its last send. */
    continueSecs: number;
  };
  /** Refilling the drip's pool from the faucet; null: by hand. */
  refill: { faucetUrl: string; belowDrips: number } | null;
};

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success)
    throw new Error(`configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const e = parsed.data;
  const corsOrigins = list(e.PARALLAX_CORS_ORIGINS);
  for (const o of corsOrigins)
    if (!ORIGIN.test(o))
      throw new Error(`configuration: PARALLAX_CORS_ORIGINS: not an origin (scheme://host[:port]): ${o}`);
  let trustedProxies: Cidr[];
  try {
    trustedProxies = list(e.PARALLAX_TRUSTED_PROXIES).map(parseCidr);
  } catch (err) {
    throw new Error(`configuration: PARALLAX_TRUSTED_PROXIES: ${(err as Error).message}`);
  }
  let serving: DripServing;
  if (e.PARALLAX_DRIP_KEYPAIR === undefined)
    serving = { keypairPath: null, privyAppId: e.PARALLAX_PRIVY_APP_ID ?? null };
  else if (e.PARALLAX_PRIVY_APP_ID === undefined)
    throw new Error(
      "configuration: PARALLAX_PRIVY_APP_ID: required with PARALLAX_DRIP_KEYPAIR (the drip funds only signed-in players)",
    );
  else serving = { keypairPath: e.PARALLAX_DRIP_KEYPAIR, privyAppId: e.PARALLAX_PRIVY_APP_ID };
  return {
    rpc: endpointsFromEnv(env),
    dbPath: e.PARALLAX_DB,
    corsOrigins,
    port: e.PARALLAX_PORT,
    pollSecs: e.PARALLAX_POLL_SECS,
    reconcileSecs: e.PARALLAX_RECONCILE_SECS,
    programsSecs: e.PARALLAX_PROGRAMS_SECS,
    lpPollSecs: e.PARALLAX_LP_POLL_SECS,
    settledPollSecs: e.PARALLAX_SETTLED_POLL_SECS,
    historyPerAddress: e.PARALLAX_HISTORY_PER_ADDRESS,
    rpcBudget: { creditsPerDay: e.PARALLAX_RPC_CREDITS_PER_DAY, requestsPerSecond: e.PARALLAX_RPC_RPS },
    houseWallets: list(e.PARALLAX_HOUSE_WALLETS),
    specsDir: e.PARALLAX_SPECS_DIR,
    trustedProxies,
    readingsPerMinute: e.PARALLAX_READINGS_PER_MIN,
    namesPerMinute: e.PARALLAX_NAMES_PER_MIN,
    drip: {
      ...serving,
      collateral: e.PARALLAX_DRIP_COLLATERAL,
      hourlyLamports: e.PARALLAX_DRIP_HOURLY_LAMPORTS,
      dailyLamports: e.PARALLAX_DRIP_DAILY_LAMPORTS,
      hourlyStakes: e.PARALLAX_DRIP_HOURLY_STAKES,
      dailyStakes: e.PARALLAX_DRIP_DAILY_STAKES,
      reserveLamports: e.PARALLAX_DRIP_RESERVE_LAMPORTS,
      perClientPerHour: e.PARALLAX_DRIP_PER_CLIENT_PER_HOUR,
      perSitePerHour: e.PARALLAX_DRIP_PER_SITE_PER_HOUR,
      continueSecs: e.PARALLAX_DRIP_CONTINUE_SECS,
    },
    refill:
      e.PARALLAX_DRIP_REFILL_URL === undefined
        ? null
        : { faucetUrl: e.PARALLAX_DRIP_REFILL_URL, belowDrips: e.PARALLAX_DRIP_REFILL_BELOW },
  };
}
