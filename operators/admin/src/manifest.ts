// The deployment manifest `parallax-admin setup` converges a fresh deployment to: a reviewed JSON file holding the
// cluster's genesis hash (optional; default devnet's), the config's parameters, the feeds to register and vet, and the
// verifiers to approve once they have registered. Amounts of the collateral are written in whole mUSDC (at most 6
// decimals), keys in base58, operating hours as strings; paths are relative to the manifest.
//
// A feed's spec is a content-addressed file (`<hash>.json`, decoded by @parallax/core's decodeSpec); its stream is
// given separately (`source`, `youtube:<id>`), as the oracle stores it on the Feed and not in the spec.

import type { ConfigParams, Tolerance } from "@parallax/chain";
import { decodeSpec, fromHex, parseSource, type SourceLocator } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { parseHours } from "./hours";

const usdc = z
  .string()
  .regex(/^\d+(\.\d{1,6})?$/, "whole mUSDC with at most 6 decimals")
  .transform((s) => {
    const [whole, frac = ""] = s.split(".");
    return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  });
const pubkey = z.string().transform((s, ctx) => {
  try {
    return new PublicKey(s);
  } catch {
    ctx.addIssue({ code: "custom", message: `not a base58 public key: ${s}` });
    return z.NEVER;
  }
});
const u8 = z.number().int().min(0).max(255);
const u16 = z.number().int().min(0).max(65_535);
const u32 = z.number().int().min(0).max(4_294_967_295);
const tolerance = z.strictObject({ abs: u32, bps: u16 });

const FeedSchema = z.strictObject({
  /** The feed's name (its account is derived from it). */
  name: z.string().min(1),
  tag: z.string().min(1),
  /** Path of the spec file, named `<hash>.json`. */
  spec: z.string().min(1),
  /** Where the spec is published; default `specs/<hash>.json`. */
  specUri: z.string().min(1).optional(),
  /** The stream verifiers read, `youtube:<id>`. */
  source: z.string().transform((s, ctx) => {
    try {
      return parseSource(s);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: `source: ${(e as Error).message}` });
      return z.NEVER;
    }
  }),
  /** The key that may change the source (an unattended watcher's, never the config authority's). */
  sourceOperator: pubkey,
  /**
   * Operating hours, always a string (hours.ts): UTC hours and ranges (`"12"`, `"8-17,22"`) or a hex mask (`"0x…"`).
   * A JSON number is refused: `12` could mean hour 12 or the mask 12 (hours 2 and 3).
   */
  hours: z.unknown().transform((h, ctx) => {
    if (typeof h !== "string") {
      ctx.addIssue({
        code: "custom",
        message: `hours must be a string ("12" for UTC hour 12, "8-17,22" for ranges, "0x…" for a mask), not ${JSON.stringify(h)}: a number could be read as an hour or as a mask`,
      });
      return z.NEVER;
    }
    try {
      return parseHours(h);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
  cadenceSecs: u32,
  offsetSecs: u32,
  quorum: u8,
  tolerance,
  /** Vetted: rewards are allocated to its rounds, markets may open on it, and the config authority becomes its custodian. */
  rewarded: z.boolean(),
});

/** The config's parameters as the manifest's `config` block (and `update-config`'s params file) write them. */
export const ConfigBlockSchema = z
  .strictObject({
    minStakeUsdc: usdc,
    feedBondUsdc: usdc,
    slashAmountUsdc: usdc,
    quorum: u8,
    tolerance,
    // A verifier's last read sees the live edge observe + commit − 45 s after the window start: the engine times a
    // YouTube window only within LAG_MS (10 min) of the edge (packages/engine/src/time-guard.ts), so keep
    // observeSecs + commitSecs − 45 − (window + postroll) ≤ 600 or late retries abstain (today 460).
    phases: z.strictObject({ observeSecs: u32, commitSecs: u32, revealSecs: u32 }),
    roundRetentionSecs: u32,
    maxOpenLeadSecs: u32,
    allocationBps: u16,
  })
  .transform((c): ConfigParams => ({
    minStake: c.minStakeUsdc,
    feedBond: c.feedBondUsdc,
    slashAmount: c.slashAmountUsdc,
    quorum: c.quorum,
    tolerance: c.tolerance,
    phases: c.phases,
    roundRetentionSecs: c.roundRetentionSecs,
    maxOpenLeadSecs: c.maxOpenLeadSecs,
    allocationBps: c.allocationBps,
  }));

export const ManifestSchema = z.strictObject({
  /** The genesis hash of the cluster the deployment lives on (default: devnet's; cluster.ts). */
  genesisHash: z.string().optional(),
  config: ConfigBlockSchema,
  feeds: z.array(FeedSchema),
  /** Verifier accounts (not their authorities) the config authority approves once they have registered. */
  verifiers: z.array(pubkey).default([]),
});

/** `value` parsed by `schema`, or an error naming each problem by its path (`feeds.0.hours: …`). */
function parsed<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = result.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`);
  throw new Error(`${what}: ${problems.join("; ")}`);
}

export type FeedPlan = {
  name: string;
  tag: string;
  specHash: Uint8Array;
  specHex: string;
  specUri: string;
  source: SourceLocator;
  sourceOperator: PublicKey;
  hours: number;
  cadenceSecs: number;
  offsetSecs: number;
  quorum: number;
  tolerance: Tolerance;
  rewarded: boolean;
};

export type Manifest = {
  genesisHash: string | undefined;
  params: ConfigParams;
  feeds: FeedPlan[];
  verifiers: PublicKey[];
};

/** A spec file as a feed takes it: content-addressed (named `<hash>.json`), decoded by @parallax/core. */
export type SpecFile = { specHash: Uint8Array; specHex: string; platform: SourceLocator["platform"] };

/** The spec file at `path`, decoded; throws unless it is named by its hash. */
export function specFrom(path: string): SpecFile {
  const { spec, hash } = decodeSpec(new Uint8Array(readFileSync(path)));
  if (basename(path) !== `${hash}.json`)
    throw new Error(`spec file ${path} hashes to ${hash}; it must be named ${hash}.json`);
  return { specHash: fromHex(hash), specHex: hash, platform: spec.source.platform };
}

/** The manifest `value` (relative paths from `dir`), each feed's spec read, decoded and checked against its source. */
export function manifestFrom(value: unknown, dir: string): Manifest {
  const m = parsed(ManifestSchema, value, "manifest");
  const names = new Set<string>();
  const feeds = m.feeds.map((f) => {
    if (names.has(f.name)) throw new Error(`feed ${f.name} is listed twice`);
    names.add(f.name);
    const spec = specFrom(resolve(dir, f.spec));
    if (spec.platform !== f.source.platform)
      throw new Error(`feed ${f.name}: its spec reads ${spec.platform}, its source is on ${f.source.platform}`);
    return {
      name: f.name,
      tag: f.tag,
      specHash: spec.specHash,
      specHex: spec.specHex,
      specUri: f.specUri ?? `specs/${spec.specHex}.json`,
      source: f.source,
      sourceOperator: f.sourceOperator,
      hours: f.hours,
      cadenceSecs: f.cadenceSecs,
      offsetSecs: f.offsetSecs,
      quorum: f.quorum,
      tolerance: f.tolerance,
      rewarded: f.rewarded,
    };
  });
  return { genesisHash: m.genesisHash, params: m.config, feeds, verifiers: m.verifiers };
}

/** Reads the manifest file at `path`. */
export const loadManifest = (path: string): Manifest =>
  manifestFrom(JSON.parse(readFileSync(path, "utf8")), dirname(resolve(path)));

/** The config parameters in `value`, written as the manifest's `config` block. */
export const paramsFrom = (value: unknown): ConfigParams => parsed(ConfigBlockSchema, value, "params");

/** Reads `update-config`'s params file at `path` (the manifest's `config` block on its own). */
export const loadParams = (path: string): ConfigParams => paramsFrom(JSON.parse(readFileSync(path, "utf8")));
