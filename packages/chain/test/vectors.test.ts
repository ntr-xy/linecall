// The client against test/vectors.json, which the programs' own Rust code writes (packages/chain/vectors): PDAs,
// account decoding, and the Round/Feed semantics mirrored here.

import { toHex } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  decodeOracle,
  decodePmamm,
  feedTag,
  fieldOffset,
  variantByte,
  absenceMeansNeverOpened,
  hourMean,
  hourOfDay,
  isAligned,
  nextWindowAfter,
  ORACLE_PROGRAM_ID,
  oraclePda,
  outcome,
  phase,
  PMAMM_PROGRAM_ID,
  pmammPda,
  retainedUntil,
  UnknownOutcome,
  windowCreatable,
  type Feed,
  type Round,
} from "../src";
import vectors from "./vectors.json";

/** The vectors' JSON form: base58 keys, decimal-string big integers, hex bytes. */
function jsonForm(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof PublicKey) return v.toBase58();
  if (v instanceof Uint8Array) return toHex(v);
  if (Array.isArray(v)) return v.map(jsonForm);
  if (v !== null && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonForm(x)]));
  return v;
}

type Case = { account: string; case: string; hex: string; expected: unknown } & Record<string, unknown>;
const cases = vectors.accounts as Case[];
const data = (c: Case) => Buffer.from(c.hex, "hex");
const pk = (s: string) => new PublicKey(s);

describe("PDAs equal the Rust helpers'", () => {
  test("program ids", () => {
    expect(ORACLE_PROGRAM_ID.toBase58()).toBe(vectors.pdas.oracleProgram);
    expect(PMAMM_PROGRAM_ID.toBase58()).toBe(vectors.pdas.pmammProgram);
  });

  test.each(vectors.pdas.oracle.map((c) => [c.kind, c] as const))("oracle %s", (_, c) => {
    const x = c as Record<string, string>;
    const got = {
      config: () => oraclePda.config(),
      pool: () => oraclePda.pool(),
      stakeVault: () => oraclePda.stakeVault(pk(x.mint!)),
      rewardVault: () => oraclePda.rewardVault(pk(x.mint!)),
      treasury: () => oraclePda.treasury(pk(x.mint!)),
      feed: () => oraclePda.feed(x.name!),
      verifier: () => oraclePda.verifier(pk(x.authority!)),
      round: () => oraclePda.round(pk(x.feed!), BigInt(x.windowStart!)),
      commit: () => oraclePda.commit(pk(x.round!), pk(x.verifier!)),
    }[x.kind!]!();
    expect(got.toBase58()).toBe(x.address!);
  });

  test("adapter", () => {
    const [authority, market] = vectors.pdas.pmamm as Record<string, string>[];
    expect(pmammPda.authority().toBase58()).toBe(authority!.address!);
    expect(pmammPda.market(pk(market!.pmAmmMarket!)).toBase58()).toBe(market!.address!);
  });
});

describe("accounts decode as the Rust structs serialize", () => {
  test.each(cases.map((c) => [`${c.account} ${c.case}`, c] as const))("%s", (_, c) => {
    const decoded =
      c.account === "market"
        ? decodePmamm("market", { data: data(c), owner: PMAMM_PROGRAM_ID })
        : decodeOracle(c.account as "round", { data: data(c), owner: ORACLE_PROGRAM_ID });
    expect(jsonForm(decoded)).toEqual(c.expected);
  });

  test("an account of another owner or type is refused", () => {
    const round = cases.find((c) => c.account === "round")!;
    expect(() => decodeOracle("round", { data: data(round), owner: PMAMM_PROGRAM_ID })).toThrow(/owned by/);
    expect(() => decodeOracle("feed", { data: data(round), owner: ORACLE_PROGRAM_ID })).toThrow(/discriminator/);
  });
});

describe("Round semantics", () => {
  const rounds = cases.filter((c) => c.account === "round");

  test.each(rounds.map((c) => [c.case, c] as const))("outcome, phase and retention: %s", (_, c) => {
    const round = decodeOracle("round", { data: data(c), owner: ORACLE_PROGRAM_ID }) as Round;
    if (c.outcome === null) {
      expect(() => outcome(round)).toThrow(UnknownOutcome);
      expect(() => phase(round, 0)).toThrow(UnknownOutcome);
    } else {
      expect(jsonForm(outcome(round))).toEqual(c.outcome);
      for (const p of c.phases as { now: string; phase: string }[])
        expect(phase(round, BigInt(p.now))).toBe(p.phase as never);
    }
    expect(retainedUntil(round).toString()).toBe(c.retainedUntil as string);
  });
});

describe("Feed semantics", () => {
  const c = cases.find((x) => x.account === "feed")!;
  const feed = decodeOracle("feed", { data: data(c), owner: ORACLE_PROGRAM_ID }) as Feed;

  test("tag", () => expect(feedTag(feed)).toBe(c.tagText as string));

  test.each((c.cadence as { t: string; next: string; aligned: boolean }[]).map((x) => [x.t, x] as const))(
    "cadence at %s",
    (_, x) => {
      expect(nextWindowAfter(feed, BigInt(x.t)).toString()).toBe(x.next);
      expect(isAligned(feed, BigInt(x.t))).toBe(x.aligned);
    },
  );

  test.each(vectors.hourOfDay.map((x) => [x.t, x] as const))("hour of day at %s", (_, x) => {
    expect(hourOfDay(BigInt(x.t))).toBe(x.hour);
  });

  test("hour means", () => {
    expect(feed.histogram.map((s) => hourMean(s)?.toString() ?? null)).toEqual(c.hourMeans as (string | null)[]);
  });
});

describe("field offsets from the IDL", () => {
  const at = (c: Case, offset: number, length: number) => toHex(data(c).subarray(offset, offset + length));

  test.each(cases.filter((c) => c.account === "round").map((c) => [c.case, c] as const))(
    "Round fields sit where the Rust serialized them: %s",
    (_, c) => {
      const expected = c.expected as Record<string, string>;
      expect(at(c, fieldOffset("oracle", "round", "feed"), 32)).toBe(toHex(new PublicKey(expected.feed!).toBytes()));
      expect(at(c, fieldOffset("oracle", "round", "payer"), 32)).toBe(toHex(new PublicKey(expected.payer!).toBytes()));
    },
  );

  test.each(cases.filter((c) => c.account === "market").map((c) => [c.case, c] as const))(
    "the Market status byte is its variant: %s",
    (_, c) => {
      const status = (c.expected as { status: string }).status;
      expect(at(c, fieldOffset("pmamm", "market", "status"), 1)).toBe(
        toHex(variantByte("pmamm", "marketStatus", status)),
      );
    },
  );

  test("a field behind a variable-size one has no fixed offset", () => {
    expect(() => fieldOffset("oracle", "feed", "specUri")).toThrow(/no fixed size/);
    expect(() => fieldOffset("oracle", "round", "nope")).toThrow(/no field/);
  });
});

describe("round horizons", () => {
  test.each(vectors.horizons.map((x) => [x.now, x] as const))("window_creatable and absence at %s", (_, x) => {
    expect(windowCreatable(BigInt(x.windowStart), BigInt(x.now))).toBe(x.creatable);
    expect(absenceMeansNeverOpened(BigInt(x.windowStart), BigInt(x.now))).toBe(x.neverOpened);
  });
});
