// The client against test/vectors.json, which the programs' own Rust code writes (packages/chain/vectors): program ids,
// PDAs, account and event decoding, every field's offset, and the Round/Feed and schedule semantics mirrored here.

import { toHex } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  AccountDecodeError,
  ALL_HOURS,
  COLLATERAL_MINT,
  decodeOracle,
  decodePmamm,
  feedTag,
  fieldOffset,
  hourMean,
  hourOfDay,
  isAligned,
  isOperating,
  MIN_ROUND_RETENTION_SECS,
  missingRound,
  OPEN_HORIZON_SECS,
  operatingWindowAtOrAfter,
  ORACLE_PROGRAM_ID,
  oracleEvents,
  oraclePda,
  outcome,
  phase,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  pmammPda,
  retainedUntil,
  TOKEN_METADATA_PROGRAM_ID,
  UnknownOutcome,
  variantByte,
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
  test("program ids and the adapter's pinned accounts", () => {
    expect(ORACLE_PROGRAM_ID.toBase58()).toBe(vectors.pdas.oracleProgram);
    expect(PMAMM_PROGRAM_ID.toBase58()).toBe(vectors.pdas.pmammProgram);
    expect(PM_AMM_PROGRAM_ID.toBase58()).toBe(vectors.pdas.pmAmmProgram);
    expect(COLLATERAL_MINT.toBase58()).toBe(vectors.pdas.collateralMint);
    expect(TOKEN_METADATA_PROGRAM_ID.toBase58()).toBe(vectors.pdas.tokenMetadataProgram);
  });

  test("each program's event authority", () => {
    expect(oraclePda.eventAuthority().toBase58()).toBe(vectors.pdas.oracleEventAuthority);
    expect(pmammPda.eventAuthority().toBase58()).toBe(vectors.pdas.pmammEventAuthority);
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

  test.each(vectors.refusedAccounts.map((c) => [`${c.account} with an invalid source: ${c.case}`, c] as const))(
    "%s is refused",
    (_, c) => {
      const info = { data: Buffer.from(c.hex, "hex"), owner: ORACLE_PROGRAM_ID };
      expect(() => decodeOracle(c.account as "round" | "feed", info)).toThrow(AccountDecodeError);
    },
  );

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

  test.each((c.aligned as { t: string; aligned: boolean }[]).map((x) => [x.t, x] as const))("aligned at %s", (_, x) => {
    expect(isAligned(feed, BigInt(x.t))).toBe(x.aligned);
  });

  test("hour means", () => {
    expect(feed.histogram.map((s) => hourMean(s)?.toString() ?? null)).toEqual(c.hourMeans as (string | null)[]);
  });
});

describe("field offsets from the IDL", () => {
  const at = (c: Case, offset: number, length: number) => toHex(data(c).subarray(offset, offset + length));

  // Each field's own bytes, at the offset Anchor serialized it to: the IDL's offsets (filters.ts) must agree for every
  // field with a fixed offset, and only fields behind a variable-size one may have none.
  test.each([
    ["round", vectors.layouts.round, []],
    ["feed", vectors.layouts.feed, ["specUri"]],
  ] as const)("%s: every field where the Rust serialized it", (account, layout, variable) => {
    const bytes = Buffer.from(layout.hex, "hex");
    const unplaced: string[] = [];
    for (const field of layout.fields) {
      let offset: number;
      try {
        offset = fieldOffset("oracle", account, field.name);
      } catch {
        unplaced.push(field.name);
        continue;
      }
      expect([field.name, offset]).toEqual([field.name, field.offset]);
      expect(toHex(bytes.subarray(offset, offset + field.hex.length / 2))).toBe(field.hex);
    }
    expect(unplaced).toEqual([...variable]);
  });

  test("account sizes: a Round is fixed-width, a Feed is allocated at its full space", () => {
    for (const c of cases.filter((x) => x.account === "round"))
      expect(data(c).length).toBe(vectors.layouts.round.space);
    expect(Buffer.from(vectors.layouts.round.hex, "hex").length).toBe(vectors.layouts.round.space);
    for (const c of cases.filter((x) => x.account === "feed")) expect(data(c).length).toBe(vectors.layouts.feed.space);
  });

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

describe("events decode as the Rust structs emit them", () => {
  const invoke = `Program ${ORACLE_PROGRAM_ID.toBase58()} invoke [1]`;
  const success = `Program ${ORACLE_PROGRAM_ID.toBase58()} success`;
  const dataLine = (hex: string) => `Program data: ${Buffer.from(hex, "hex").toString("base64")}`;

  test.each(vectors.events.map((e) => [e.name, e] as const))("%s", (_, e) => {
    const events = oracleEvents([invoke, "Program log: Instruction: X", dataLine(e.hex), success]);
    expect(events.map((x) => ({ name: x.name, data: jsonForm(x.data) }))).toEqual([
      { name: e.name as never, data: e.expected },
    ]);
  });

  test("only the oracle's own data lines are its events; nothing undecodable or missing passes silently", () => {
    const [first, second] = vectors.events;
    const other = `Program ${PMAMM_PROGRAM_ID.toBase58()}`;
    // Another program's data line, here inside the oracle's invocation, is not an oracle event.
    const nested = [
      invoke,
      `${other} invoke [2]`,
      dataLine(first!.hex),
      `${other} success`,
      dataLine(second!.hex),
      success,
    ];
    expect(oracleEvents(nested).map((x) => x.name)).toEqual([second!.name as never]);
    expect(() => oracleEvents([invoke, "Program data: AAAA", success])).toThrow(/not an oracle event/);
    expect(() => oracleEvents([invoke, dataLine(first!.hex), "Log truncated"])).toThrow(/truncated/);
  });
});

describe("the schedule", () => {
  test("constants", () => {
    expect(ALL_HOURS).toBe(vectors.constants.allHours);
    expect(OPEN_HORIZON_SECS).toBe(vectors.constants.openHorizonSecs);
    expect(MIN_ROUND_RETENTION_SECS).toBe(vectors.constants.minRoundRetentionSecs);
  });

  test("hour of day", () => {
    for (const x of vectors.hourOfDay) expect([x.t, hourOfDay(BigInt(x.t))]).toEqual([x.t, x.hour]);
  });

  test(`isOperating: ${vectors.isOperating.length} cases`, () => {
    for (const x of vectors.isOperating)
      expect([x.hours, x.t, isOperating(x.hours, BigInt(x.t))]).toEqual([x.hours, x.t, x.operating]);
  });

  test(`operatingWindowAtOrAfter: ${vectors.operatingWindowAtOrAfter.length} cases`, () => {
    for (const x of vectors.operatingWindowAtOrAfter) {
      const got = operatingWindowAtOrAfter(x, BigInt(x.t));
      expect({ ...x, window: got === null ? null : got.toString() }).toEqual(x);
    }
  });

  test(`missingRound and windowCreatable: ${vectors.missingRound.length} cases`, () => {
    for (const x of vectors.missingRound) {
      const [w, now] = [BigInt(x.windowStart), BigInt(x.now)];
      const got = { ...x, creatable: windowCreatable(w, now), missing: missingRound(x.hours, w, now) as string };
      expect(got).toEqual(x);
    }
  });

  test("inputs outside the Rust types are refused, not wrapped", () => {
    const schedule = { cadenceSecs: 900, offsetSecs: 0, hours: ALL_HOURS };
    expect(() => operatingWindowAtOrAfter(schedule, 1n << 63n)).toThrow(RangeError);
    expect(() => operatingWindowAtOrAfter({ ...schedule, cadenceSecs: 2 ** 32 }, 0)).toThrow(RangeError);
    expect(() => isOperating(-1, 0)).toThrow(RangeError);
    expect(() => isOperating(1.5, 0)).toThrow(RangeError);
  });
});
