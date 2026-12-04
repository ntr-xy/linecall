// Account decoding. The layouts come from the IDLs through Anchor's coder (never re-spelled here); decoded values are
// normalized for TypeScript: u64/i64/u128 → bigint, byte arrays → Uint8Array, unit enums → their camelCase variant
// name. On top of that, the few semantics consumers need off-chain mirror the Rust they are named after:
// `outcome` (Round::outcome), `phase` (Round::phase), `retainedUntil` (Round::retained_until), `feedTag`
// (Feed::tag), `isAligned` / `nextWindowAfter` (Feed), `hourMean` (HourStats::mean), `hourOfDay`, and the round
// horizons `windowCreatable` / `absenceMeansNeverOpened` (oracle::state). test/vectors.json, written by the Rust code
// itself, pins every one of them.

import { BN, type IdlAccounts, type IdlTypes } from "@anchor-lang/core";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { ORACLE_PROGRAM_ID, oracleProgram, PMAMM_PROGRAM_ID, pmammProgram, type Oracle, type Pmamm } from "./programs";

// ---------------------------------------------------------------------------------------------------------------------
// Normalization

/** Whether T is one variant of a fieldless (unit) enum as Anchor decodes it: `{ name: {} }`. */
type IsUnitVariant<T> = {
  [K in keyof T]-?: Exclude<T[K], undefined> extends Record<string, never> ? true : false;
}[keyof T] extends true
  ? true
  : false;

export type Normalized<T> = T extends BN
  ? bigint
  : T extends PublicKey
    ? PublicKey
    : T extends number[]
      ? Uint8Array
      : T extends readonly (infer U)[]
        ? Normalized<U>[]
        : T extends object
          ? IsUnitVariant<T> extends true
            ? { [K in keyof T]-?: Exclude<T[K], undefined> extends never ? never : K }[keyof T] & string
            : { [K in keyof T]: Normalized<T[K]> }
          : T;

function normalize(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (BN.isBN(v)) return BigInt((v as BN).toString());
  if (v instanceof PublicKey) return v;
  if (Array.isArray(v)) return v.length > 0 && typeof v[0] === "number" ? Uint8Array.from(v) : v.map(normalize);
  const entries = Object.entries(v);
  const only = entries.length === 1 ? entries[0]! : undefined;
  if (only && only[1] !== null && typeof only[1] === "object" && Object.keys(only[1]).length === 0) return only[0];
  return Object.fromEntries(entries.map(([k, x]) => [k, normalize(x)]));
}

// ---------------------------------------------------------------------------------------------------------------------
// Account types

type OracleRaw = IdlAccounts<Oracle>;
type PmammRaw = IdlAccounts<Pmamm>;

export type Config = Normalized<OracleRaw["config"]>;
export type RewardPool = Normalized<OracleRaw["rewardPool"]>;
export type Feed = Normalized<OracleRaw["feed"]>;
export type Verifier = Normalized<OracleRaw["verifier"]>;
export type Round = Normalized<OracleRaw["round"]>;
export type Commit = Normalized<OracleRaw["commit"]>;
export type Market = Normalized<PmammRaw["market"]>;

export type ConfigParams = Config["params"];
export type HourStats = Feed["histogram"][number];
export type Tolerance = Round["tolerance"];
export type Revealed = NonNullable<Commit["reveal"]>;
export type VerifierStatus = Verifier["status"];
export type FeedStatus = Feed["status"];
export type MarketStatus = Market["status"];
export type FailReason = Normalized<IdlTypes<Oracle>["failReason"]>;

export type OracleAccounts = {
  config: Config;
  rewardPool: RewardPool;
  feed: Feed;
  verifier: Verifier;
  round: Round;
  commit: Commit;
};
export type PmammAccounts = { market: Market };
export type OracleAccountName = keyof OracleAccounts;
export type PmammAccountName = keyof PmammAccounts;

export class AccountDecodeError extends Error {
  override name = "AccountDecodeError";
}

function decodeWith<T>(
  program: typeof oracleProgram | typeof pmammProgram,
  owner: PublicKey,
  name: string,
  info: Pick<AccountInfo<Buffer>, "data" | "owner"> | { data: Uint8Array; owner: PublicKey },
): T {
  if (!info.owner.equals(owner))
    throw new AccountDecodeError(`${name}: owned by ${info.owner.toBase58()}, not ${owner.toBase58()}`);
  try {
    return normalize(program.coder.accounts.decode(name, Buffer.from(info.data))) as T;
  } catch (e) {
    throw new AccountDecodeError(`${name}: ${(e as Error).message}`);
  }
}

/** Decodes an oracle account; refuses data of another owner or another account type. */
export function decodeOracle<K extends OracleAccountName>(
  name: K,
  info: { data: Uint8Array; owner: PublicKey },
): OracleAccounts[K] {
  return decodeWith(oracleProgram, ORACLE_PROGRAM_ID, name, info);
}

/** Decodes an adapter account; refuses data of another owner or another account type. */
export function decodePmamm<K extends PmammAccountName>(
  name: K,
  info: { data: Uint8Array; owner: PublicKey },
): PmammAccounts[K] {
  return decodeWith(pmammProgram, PMAMM_PROGRAM_ID, name, info);
}

/** The 8-byte Anchor discriminator of an oracle account type (for getProgramAccounts filters). */
export function oracleDiscriminator(name: OracleAccountName): Uint8Array {
  const def = oracleProgram.idl.accounts?.find((a) => a.name === name);
  if (!def) throw new Error(`IDL: no account ${name}`);
  return Uint8Array.from(def.discriminator);
}

// ---------------------------------------------------------------------------------------------------------------------
// Round semantics (mirrors of oracle::state::Round)

/** A round's result. */
export type Outcome =
  | { kind: "pending" }
  | { kind: "final"; value: bigint; evidenceRoot: Uint8Array }
  | { kind: "failed"; reason: FailReason };

/** Where a round is at a given time; derived from its deadlines and outcome, never stored. */
export type Phase = "open" | "observing" | "commit" | "reveal" | "settling" | "final" | "failed";

/** `OutcomeRecord` tags (oracle::state::OutcomeRecord::{PENDING, FINAL, FAILED}). */
const OUTCOME_TAG = { pending: 0, final: 1, failed: 2 } as const;

/** FailReason names by code: the IDL's variant order, which the program asserts equals the code. */
export const FAIL_REASONS: readonly FailReason[] = (() => {
  const def = oracleProgram.idl.types?.find((t) => t.name === "failReason");
  if (def?.type.kind !== "enum") throw new Error("IDL: no FailReason enum");
  return def.type.variants.map((v) => v.name as FailReason);
})();

export class UnknownOutcome extends Error {
  override name = "UnknownOutcome";
}

/** The round's outcome. Throws UnknownOutcome on bytes the program never writes (as `Round::outcome` errs). */
export function outcome(round: Round): Outcome {
  const r = round.result;
  switch (r.tag) {
    case OUTCOME_TAG.pending:
      return { kind: "pending" };
    case OUTCOME_TAG.final:
      return { kind: "final", value: r.value, evidenceRoot: r.evidenceRoot };
    case OUTCOME_TAG.failed: {
      const reason = FAIL_REASONS[r.reason];
      if (reason === undefined) throw new UnknownOutcome(`unknown fail reason ${r.reason}`);
      return { kind: "failed", reason };
    }
    default:
      throw new UnknownOutcome(`unknown outcome tag ${r.tag}`);
  }
}

/** The round's phase at chain time `now` (unix seconds). */
export function phase(round: Round, now: bigint | number): Phase {
  const o = outcome(round);
  if (o.kind !== "pending") return o.kind;
  const t = BigInt(now);
  if (t < round.windowStart) return "open";
  if (t < round.commitStart) return "observing";
  if (t < round.commitEnd) return "commit";
  if (t < round.revealEnd) return "reveal";
  return "settling";
}

/** Final or Failed. */
export const isSettled = (round: Round): boolean => outcome(round).kind !== "pending";

/**
 * `oracle::constants::OPEN_HORIZON_SECS`: a round can be created until this long after its window starts (opened at
 * or after the start it is `Failed { NotOpened }`). Pinned with the functions below by test/vectors.json.
 */
export const OPEN_HORIZON_SECS = 6 * 3_600;
/** `oracle::constants::MIN_ROUND_RETENTION_SECS`: no round is closed earlier than this after its window starts. */
export const MIN_ROUND_RETENTION_SECS = 12 * 3_600;

/**
 * The earliest time the round may be closed: its retention (at least MIN_ROUND_RETENTION_SECS, whatever it
 * snapshotted) after the later of its settlement and its window start.
 */
export function retainedUntil(round: Round): bigint {
  const retention = Math.max(round.roundRetentionSecs, MIN_ROUND_RETENTION_SECS);
  return (round.settledAt > round.windowStart ? round.settledAt : round.windowStart) + BigInt(retention);
}

/** Whether a round can still be created for the window, as far as time goes (`oracle::state::window_creatable`). */
export const windowCreatable = (windowStart: bigint | number, now: bigint | number): boolean =>
  BigInt(now) - BigInt(windowStart) < BigInt(OPEN_HORIZON_SECS);

/**
 * Whether a missing round account proves the window never had one (`oracle::state::absence_means_never_opened`):
 * no longer creatable, and not yet past the retention horizon (before which no round of the window can be closed).
 */
export const absenceMeansNeverOpened = (windowStart: bigint | number, now: bigint | number): boolean =>
  !windowCreatable(windowStart, now) && BigInt(now) - BigInt(windowStart) < BigInt(MIN_ROUND_RETENTION_SECS);

// ---------------------------------------------------------------------------------------------------------------------
// Feed semantics (mirrors of oracle::state::Feed)

const remEuclid = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** The feed's display tag (`Feed::tag`). */
export const feedTag = (feed: Feed): string =>
  new TextDecoder().decode(feed.tag.subarray(0, Math.min(feed.tagLen, feed.tag.length)));

/** Whether `windowStart` is on the feed's cadence. */
export const isAligned = (feed: Feed, windowStart: bigint | number): boolean =>
  remEuclid(BigInt(windowStart) - BigInt(feed.offsetSecs), BigInt(feed.cadenceSecs)) === 0n;

/** The first window on the feed's cadence starting strictly after `t`. */
export function nextWindowAfter(feed: Feed, t: bigint | number): bigint {
  const time = BigInt(t);
  const cadence = BigInt(feed.cadenceSecs);
  return time - remEuclid(time - BigInt(feed.offsetSecs), cadence) + cadence;
}

/** Mean of an hour's finalized values, rounded down (`HourStats::mean`); null without samples. */
export const hourMean = (stats: HourStats): bigint | null =>
  stats.samples > 0 ? stats.sum / BigInt(stats.samples) : null;

/** UTC hour of day (0..24) of a unix timestamp: the feed histogram's index. */
export const hourOfDay = (unixSecs: bigint | number): number => Number(remEuclid(BigInt(unixSecs), 86_400n) / 3_600n);
