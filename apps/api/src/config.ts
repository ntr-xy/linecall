// The API's configuration, from the environment only (no secrets in the repo). Everything the process needs is here,
// so it runs the same on a laptop and on AWS.
//
//   SOLANA_RPC               comma-separated RPC endpoints, failover in order (default public devnet)
//   PARALLAX_DB              SQLite file (WAL mode; the API is its only writer)              required
//   PARALLAX_CORS_ORIGINS    comma-separated allowed origins, or * (default: none)
//   PARALLAX_PORT            listen port (default 8787)
//   PARALLAX_POLL_SECS       indexer poll interval (default 15)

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
});

export type Config = {
  rpc: string[];
  dbPath: string;
  corsOrigins: string[];
  port: number;
  pollSecs: number;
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
  };
}
