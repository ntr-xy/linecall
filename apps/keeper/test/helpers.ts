// A keeper over a LiteSVM oracle (optionally with the adapter, pm-AMM and Metaplex), and verifiers that commit and
// reveal like the real ones, all through @parallax/chain.

import {
  allDecoded,
  allOracleAccounts,
  commitsOfRound,
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  type Chain,
  type Round,
} from "@parallax/chain";
import { OracleEnv, type TestVerifier } from "@parallax/chain/testing";
import { commitment, Reveal } from "@parallax/core";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeeperConfigSchema, type KeeperConfig } from "../src/config";
import { Keeper } from "../src/keeper";
import type { Snapshot } from "../src/snapshot";
import type { Logger } from "../src/log";
import { StatusBook } from "../src/status";

export const FEED = "tokyo-yasukuni";
export const SPEC = new Uint8Array(32).fill(0xb7);
export const ROOT = new Uint8Array(32).fill(0x0c);

export type Harness = {
  env: OracleEnv;
  feed: PublicKey;
  payer: Keypair;
  config: KeeperConfig;
  paused: Set<string>;
  logs: string[];
  /** A keeper as a fresh process would build it (same key, status file and pause list), optionally over another chain. */
  keeper: (chain?: Chain) => Keeper;
};

export async function harness(
  options: {
    markets?: boolean;
    config?: Record<string, unknown>;
    cadenceSecs?: number;
    /** The feed's operating hours (default: every hour). */
    hours?: number;
    /** Chain time at which the oracle is set up and the feed registered (default T0). */
    now?: number;
  } = {},
): Promise<Harness> {
  const env = await OracleEnv.create({
    markets: options.markets ?? false,
    ...(options.now !== undefined && { now: options.now }),
  });
  const feed = await env.registerFeed({
    name: FEED,
    specHash: SPEC,
    cadenceSecs: options.cadenceSecs ?? 600,
    ...(options.hours !== undefined && { hours: options.hours }),
  });
  const payer = Keypair.generate();
  env.chain.airdrop(payer.publicKey, 10);
  const dir = mkdtempSync(join(tmpdir(), "keeper-"));
  const config = KeeperConfigSchema.parse({
    feeds: [FEED],
    statusPath: join(dir, "status.json"),
    pauseListPath: join(dir, "pause.json"),
    ...options.config,
  });
  const paused = new Set<string>();
  const logs: string[] = [];
  const log: Logger = {
    info: (m) => logs.push(`INFO ${m}`),
    warn: (m) => logs.push(`WARN ${m}`),
    error: (m) => logs.push(`ERROR ${m}`),
  };
  const keeper = (chain: Chain = env.chain) =>
    new Keeper({
      chain,
      payer,
      config,
      paused: () => paused,
      status: new StatusBook(config.statusPath, payer.publicKey),
      log,
    });
  return { env, feed, payer, config, paused, logs, keeper };
}

/** Rounds of the feed that exist now, by window start. */
export async function liveWindows(h: Harness): Promise<number[]> {
  return allDecoded(await allOracleAccounts(h.env.chain, "round"))
    .filter((r) => r.account.feed.equals(h.feed))
    .map((r) => Number(r.account.windowStart))
    .sort((a, b) => a - b);
}

export async function round(h: Harness, windowStart: number): Promise<Round | null> {
  return fetchOracleAccount(h.env.chain, "round", oraclePda.round(h.feed, windowStart));
}

/** Verifiers commit (during the commit phase) and reveal (during the reveal phase) `values` on the window's round. */
export async function verify(
  h: Harness,
  verifiers: TestVerifier[],
  windowStart: number,
  values: readonly bigint[],
  options: { reveal?: boolean } = {},
): Promise<void> {
  const { chain } = h.env;
  const address = oraclePda.round(h.feed, windowStart);
  const r = (await round(h, windowStart))!;
  const salt = new Uint8Array(32).fill(7);
  const reveals = values.map((v) => Reveal.of(v, ROOT, "ok"));
  chain.setTime(Number(r.commitStart));
  for (const [i, { authority, verifier }] of verifiers.entries()) {
    const c = commitment({ round: address.toBytes(), verifier: verifier.toBytes(), reveal: reveals[i]!, salt });
    await chain.send(
      [await oracleIx.commit({ operator: authority.publicKey, verifier, round: address, commitment: c })],
      [authority],
    );
  }
  if (options.reveal === false) return;
  chain.setTime(Number(r.commitEnd));
  for (const [i, { authority, verifier }] of verifiers.entries())
    await chain.send(
      [await oracleIx.reveal({ operator: authority.publicKey, verifier, round: address, reveal: reveals[i]!, salt })],
      [authority],
    );
}

export const commitsOf = async (h: Harness, windowStart: number) =>
  allDecoded(await commitsOfRound(h.env.chain, oraclePda.round(h.feed, windowStart)));

/** The snapshot's round side, which a test expects to have been read. */
export function roundSide(s: Snapshot): Extract<Snapshot["rounds"], { ok: true }> {
  if (!s.rounds.ok) throw new Error(`round side unreadable: ${s.rounds.error}`);
  return s.rounds;
}
