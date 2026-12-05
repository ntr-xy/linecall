// The API's configuration, from the environment only (no secrets in the repo). Everything the process needs is here,
// so it runs the same on a laptop and on AWS.
//
//   SOLANA_RPC               comma-separated RPC endpoints, failover in order (default public devnet)
//   PARALLAX_DB              SQLite file (WAL mode; the API is its only writer)              required
//   PARALLAX_CORS_ORIGINS    comma-separated allowed origins, or * (default: none)
//   PARALLAX_PORT            listen port (default 8787)
//   PARALLAX_POLL_SECS       indexer poll interval (default 15)
//   PARALLAX_SETTLED_POLL_SECS  how often a resolved market's history and positions are read (default 600)
//   PARALLAX_HOUSE_WALLETS   comma-separated wallets the leaderboard does not rank (the keeper's)
//   PARALLAX_SPECS_DIR       specs/<hash>.json and specs/blobs/<sha256> (the repo's specs/)      required
//   PARALLAX_TRUSTED_PROXIES reverse proxies in front of the API whose X-Forwarded-For entries are trusted (default 0)
//   PARALLAX_READINGS_PER_MIN  readings a client address may post per minute (default 30)

import { endpointsFromEnv } from "@parallax/chain";
import { z } from "zod";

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
  PARALLAX_SETTLED_POLL_SECS: int(600),
  PARALLAX_HOUSE_WALLETS: z.string().default(""),
  PARALLAX_SPECS_DIR: z.string().min(1),
  PARALLAX_TRUSTED_PROXIES: int(0),
  PARALLAX_READINGS_PER_MIN: int(30).pipe(z.number().min(1)),
});

export type Config = {
  rpc: string[];
  dbPath: string;
  corsOrigins: string[];
  port: number;
  pollSecs: number;
  settledPollSecs: number;
  houseWallets: string[];
  specsDir: string;
  trustedProxies: number;
  readingsPerMinute: number;
};

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success)
    throw new Error(`configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const e = parsed.data;
  return {
    rpc: endpointsFromEnv(env),
    dbPath: e.PARALLAX_DB,
    corsOrigins: list(e.PARALLAX_CORS_ORIGINS),
    port: e.PARALLAX_PORT,
    pollSecs: e.PARALLAX_POLL_SECS,
    settledPollSecs: e.PARALLAX_SETTLED_POLL_SECS,
    houseWallets: list(e.PARALLAX_HOUSE_WALLETS),
    specsDir: e.PARALLAX_SPECS_DIR,
    trustedProxies: e.PARALLAX_TRUSTED_PROXIES,
    readingsPerMinute: e.PARALLAX_READINGS_PER_MIN,
  };
}
