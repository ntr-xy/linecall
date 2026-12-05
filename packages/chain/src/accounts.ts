// Account decoding. The layouts come from the IDLs through Anchor's coder (never re-spelled here); decoded values are
// normalized for TypeScript: u64/i64/u128 → bigint, byte arrays → Uint8Array, unit enums → their camelCase variant
// name, stored source locators → @parallax/core's SourceLocator (source.ts). On top of that, the few semantics
// consumers need off-chain mirror the Rust they are named after: `outcome` (Round::outcome), `phase` (Round::phase),
// `retainedUntil` (Round::retained_until), `feedTag` (Feed::tag), `isAligned` (Feed), `hourMean` (HourStats::mean),
// the round horizons `windowCreatable` / `missingRound` (oracle::state), and `roundAwaitsSync` (sync_round_source's
// preconditions); the schedule's are in schedule.ts.
// test/vectors.json, written by the Rust code itself, pins every one of them.

import { BN, type IdlAccounts, type IdlTypes } from "@anchor-lang/core";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { ORACLE_PROGRAM_ID, oracleProgram, PMAMM_PROGRAM_ID, pmammProgram, type Oracle, type Pmamm } from "./programs";
import { remEuclid } from "./ints";
import { isOperating } from "./schedule";
import { formatSource } from "@parallax/core";
import { withSources, type WithSources } from "./source";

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

/** An Anchor-decoded value in its Normalized form. */
export function normalize(v: unknown): unknown {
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
/** A Feed; `source` is the stream verifiers read (a valid locator: the program stores only those). */
export type Feed = WithSources<Normalized<OracleRaw["feed"]>>;
export type Verifier = Normalized<OracleRaw["verifier"]>;
/** A Round; `source` is the stream its window is read from (the feed's at open, or since synced). */
export type Round = WithSources<Normalized<OracleRaw["round"]>>;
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

/**
 * One account a scan (getProgramAccounts) found: decoded, or, if it does not decode, its address with the error. A
 * scan never throws for one account (any program-owned account can hold anything a bug or an attack left there); the
 * caller decides what an undecodable one means (`allDecoded` treats it as fatal). Point reads still throw.
 */
export type Scanned<T> =
  { address: PublicKey; account: T; lamports: number } | { address: PublicKey; error: AccountDecodeError };

/** Every account of a scan through `decode`, each decoded or with its AccountDecodeError (any other error throws). */
export function decodeScan<T>(
  found: readonly { address: PublicKey; account: { data: Uint8Array; owner: PublicKey; lamports: number } }[],
  decode: (info: { data: Uint8Array; owner: PublicKey }) => T,
): Scanned<T>[] {
  return found.map(({ address, account }) => {
    try {
      return { address, account: decode(account), lamports: account.lamports };
    } catch (e) {
      if (e instanceof AccountDecodeError) return { address, error: e };
      throw e;
    }
  });
}

/**
 * A scan's accounts, all decoded; throws the first undecodable one's AccountDecodeError otherwise (for a caller that
 * cannot act on a partial view, such as a money path).
 */
export function allDecoded<T>(scan: readonly Scanned<T>[]): { address: PublicKey; account: T; lamports: number }[] {
  return scan.map((x) => {
    if ("error" in x) throw x.error;
    return x;
  });
}

function decodeWith<T>(
  program: typeof oracleProgram | typeof pmammProgram,
  owner: PublicKey,
  name: string,
  info: Pick<AccountInfo<Buffer>, "data" | "owner"> | { data: Uint8Array; owner: PublicKey },
  finish: (decoded: unknown) => unknown,
): T {
  if (!info.owner.equals(owner))
    throw new AccountDecodeError(`${name}: owned by ${info.owner.toBase58()}, not ${owner.toBase58()}`);
  try {
    return finish(normalize(program.coder.accounts.decode(name, Buffer.from(info.data)))) as T;
  } catch (e) {
    throw new AccountDecodeError(`${name}: ${(e as Error).message}`);
  }
}

/**
 * Decodes an oracle account; refuses data of another owner or another account type, and an account holding a source
 * locator the program never stores (an invalid one).
 */
export function decodeOracle<K extends OracleAccountName>(
  name: K,
  info: { data: Uint8Array; owner: PublicKey },
): OracleAccounts[K] {
  return decodeWith(oracleProgram, ORACLE_PROGRAM_ID, name, info, (decoded) => withSources(name, decoded));
}

/** Decodes an adapter account; refuses data of another owner or another account type. */
export function decodePmamm<K extends PmammAccountName>(
  name: K,
  info: { data: Uint8Array; owner: PublicKey },
): PmammAccounts[K] {
  return decodeWith(pmammProgram, PMAMM_PROGRAM_ID, name, info, (decoded) => decoded);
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
 * What a missing round account for a feed's window means at `now` (`oracle::state::MissingRound`):
 * - `notOpenedYet`: the window may still get a round (creatable and operating, or not started yet: its hour may
 *   operate again by then);
 * - `outsideHours`: it has started outside the feed's operating hours, so it has no round and gets none under them;
 * - `neverOpened`: an operating window that can no longer be created: it never had a round (a failed window);
 * - `unknown`: from the retention horizon, a round may have been opened and since closed.
 */
export type MissingRound = "notOpenedYet" | "outsideHours" | "neverOpened" | "unknown";

/**
 * What a missing round account for the window starting at `windowStart`, on a feed with operating hours `hours`,
 * proves at `now` (`oracle::state::missing_round`). Until MIN_ROUND_RETENTION_SECS after the window starts no round
 * of it can have been closed, so the absence is the window's own; from then on it is unknown. A window outside the
 * hours is a failed one (`outsideHours`) only once it has started.
 */
export function missingRound(hours: number, windowStart: bigint | number, now: bigint | number): MissingRound {
  const [w, t] = [BigInt(windowStart), BigInt(now)];
  if (t - w >= BigInt(MIN_ROUND_RETENTION_SECS)) return "unknown";
  if (!isOperating(hours, w) && t >= w) return "outsideHours";
  if (windowCreatable(w, t)) return "notOpenedYet";
  return "neverOpened";
}

/**
 * Whether `round` reads another source than `feed` while `sync_round_source` could copy the feed's onto it but for
 * time: pending, and of the feed's current spec (the instruction's preconditions other than its window).
 */
function outOfSync(round: Round, feed: Feed): boolean {
  return (
    outcome(round).kind === "pending" &&
    sameBytes(round.specHash, feed.specHash) &&
    formatSource(round.source) !== formatSource(feed.source)
  );
}

/**
 * Whether `sync_round_source` would copy `feed`'s source onto `round` at `now` (the preconditions of
 * `oracle::instructions::round::handle_sync_round_source`): the round is pending, its window has not started, it is
 * of the feed's current spec, and its source is not the feed's.
 */
export const roundAwaitsSync = (round: Round, feed: Feed, now: bigint | number): boolean =>
  BigInt(now) < round.windowStart && outOfSync(round, feed);

/**
 * Whether `round`'s window has started while it reads another source than `feed` (pending, of the feed's current
 * spec): it was not synced before its window, or the feed's source changed after the window started. It keeps the
 * source it has.
 */
export const roundStartedOutOfSync = (round: Round, feed: Feed, now: bigint | number): boolean =>
  BigInt(now) >= round.windowStart && outOfSync(round, feed);

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------------------------------------------------------------------------------------------------------------------
// Feed semantics (mirrors of oracle::state::Feed)

/** The feed's display tag (`Feed::tag`). */
export const feedTag = (feed: Feed): string =>
  new TextDecoder().decode(feed.tag.subarray(0, Math.min(feed.tagLen, feed.tag.length)));

/**
 * Who may change what the feed's markets will see (`Feed::custodian`): its spec, hours, retirement and source
 * operator. The creator until the config authority vets the feed for rewards, then the config authority.
 */
export const feedCustodian = (feed: Feed, config: Pick<Config, "authority">): PublicKey =>
  feed.rewarded ? config.authority : feed.creator;

/**
 * Whether the feed's source operator may change its source now (`set_feed_source`'s constraint): only while whoever
 * appointed it is the feed's custodian. Any change of custody (vetting, unvetting, a new config authority) leaves it
 * stale until the custodian appoints one.
 */
export const sourceOperatorCurrent = (feed: Feed, config: Pick<Config, "authority">): boolean =>
  feed.sourceOperatorAppointer.equals(feedCustodian(feed, config));

/** Whether `windowStart` is on the feed's cadence. */
export const isAligned = (feed: Feed, windowStart: bigint | number): boolean =>
  remEuclid(BigInt(windowStart) - BigInt(feed.offsetSecs), BigInt(feed.cadenceSecs)) === 0n;

/** Mean of an hour's finalized values, rounded down (`HourStats::mean`); null without samples. */
export const hourMean = (stats: HourStats): bigint | null =>
  stats.samples > 0 ? stats.sum / BigInt(stats.samples) : null;
