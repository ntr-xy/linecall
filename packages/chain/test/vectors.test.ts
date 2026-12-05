// The client against test/vectors.json, which the programs' own Rust code writes (packages/chain/vectors): program ids,
// PDAs, account and event decoding, every field's offset, and the Round/Feed and schedule semantics mirrored here.

import type { Idl, IdlDefinedFields, IdlType } from "@anchor-lang/core";
import { toHex } from "@parallax/core";
import { base58 } from "@scure/base";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  AccountDecodeError,
  ALL_HOURS,
  COLLATERAL_MINT,
  decodeOracle,
  decodePmamm,
  EVENT_IX_TAG,
  EventDecodeError,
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
  oraclePda,
  oracleProgram,
  outcome,
  phase,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  pmammPda,
  pmammProgram,
  retainedUntil,
  TOKEN_METADATA_PROGRAM_ID,
  UnknownOutcome,
  variantByte,
  transactionEvents,
  windowCreatable,
  type FetchedTransaction,
  type Feed,
  type Round,
} from "../src";
import constants from "../src/constants.json";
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

/** Bytes of each fixed-size IDL type. */
const FIXED_SIZE: Record<string, number> = {
  bool: 1,
  u8: 1,
  i8: 1,
  u16: 2,
  i16: 2,
  u32: 4,
  i32: 4,
  f32: 4,
  u64: 8,
  i64: 8,
  f64: 8,
  u128: 16,
  i128: 16,
  u256: 32,
  i256: 32,
  pubkey: 32,
};

/** The most bytes a value of `type` can encode to; Infinity for a string, bytes or a vec, which the IDL leaves unbounded. */
function maxSize(idl: Idl, type: IdlType): number {
  const fields = (f: IdlDefinedFields | undefined) =>
    (f ?? []).reduce((n, x) => n + maxSize(idl, typeof x === "object" && "name" in x ? x.type : x), 0);
  if (typeof type === "string") {
    if (type === "string" || type === "bytes") return Infinity;
    const size = FIXED_SIZE[type];
    if (size === undefined) throw new Error(`IDL type ${type}`);
    return size;
  }
  if ("option" in type) return 1 + maxSize(idl, type.option);
  if ("coption" in type) return 4 + maxSize(idl, type.coption);
  if ("vec" in type) return Infinity;
  if ("array" in type) {
    const [inner, length] = type.array;
    if (typeof length !== "number") throw new Error(`IDL generic array ${JSON.stringify(type)}`);
    return length * maxSize(idl, inner);
  }
  if ("defined" in type) {
    const def = idl.types?.find((t) => t.name === type.defined.name);
    if (def === undefined) throw new Error(`IDL: no type ${type.defined.name}`);
    if (def.type.kind === "struct") return fields(def.type.fields);
    if (def.type.kind === "enum") return 1 + Math.max(0, ...def.type.variants.map((v) => fields(v.fields)));
  }
  throw new Error(`IDL type ${JSON.stringify(type)}`);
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
  // A transaction as fetched: account keys (payer, the two programs and their event authorities, another program),
  // and inner instructions made of the vectors' self-CPI data.
  const payer = new PublicKey(new Uint8Array(32).fill(1));
  const stranger = new PublicKey(new Uint8Array(32).fill(2));
  const keys = [
    payer,
    ORACLE_PROGRAM_ID,
    oraclePda.eventAuthority(),
    PMAMM_PROGRAM_ID,
    pmammPda.eventAuthority(),
    stranger,
  ];
  const [PAYER, ORACLE, ORACLE_AUTHORITY, PMAMM, PMAMM_AUTHORITY, STRANGER] = keys.map((_, i) => i) as number[];
  type Inner = { programIdIndex: number; accounts: number[]; data: string };
  const inner = (programIdIndex: number, accounts: number[], hex: string): Inner => ({
    programIdIndex,
    accounts,
    data: base58.encode(Buffer.from(hex, "hex")),
  });
  const own = (e: { program: string; hex: string }) =>
    e.program === "oracle" ? inner(ORACLE!, [ORACLE_AUTHORITY!], e.hex) : inner(PMAMM!, [PMAMM_AUTHORITY!], e.hex);
  const tx = (byInstruction: Inner[][], err: unknown = null, staticKeys = keys): FetchedTransaction => ({
    transaction: { message: { staticAccountKeys: staticKeys, addressTableLookups: [] } },
    meta: { err, innerInstructions: byInstruction.map((instructions, index) => ({ index, instructions })) },
  });
  const events = (t: FetchedTransaction): { program: string; name: string; data: unknown }[] => {
    const got = transactionEvents(t);
    if (got.status !== "ok") throw new Error("expected a successful transaction");
    return got.events.map((x) => ({ program: x.program, name: x.name, data: jsonForm(x.data) }));
  };
  const [first, second] = vectors.events;
  const adapterEvent = vectors.events.find((e) => e.program === "pmamm")!;
  const withByte = (hex: string, at: number, byte: number) => {
    const b = Buffer.from(hex, "hex");
    b[at] = byte;
    return b.toString("hex");
  };

  test("the event tag is Anchor's", () => expect(toHex(EVENT_IX_TAG)).toBe(constants.eventIxTag));

  test.each(vectors.events.map((e) => [`${e.program} ${e.name}`, e] as const))("%s", (_, e) => {
    expect(events(tx([[own(e)]]))).toEqual([{ program: e.program, name: e.name, data: e.expected }]);
  });

  test("events come in execution order, across outer instructions and both programs", () => {
    const t = tx([[own(first!)], [own(adapterEvent), own(second!)]]);
    const reversed = { ...t, meta: { ...t.meta!, innerInstructions: [...t.meta!.innerInstructions!].reverse() } };
    for (const x of [t, reversed])
      expect(events(x).map((e) => e.name)).toEqual([first!.name, adapterEvent.name, second!.name]);
  });

  test("a failed transaction has no events, whatever its inner instructions record", () => {
    const err = { InstructionError: [1, { Custom: 6001 }] };
    expect(transactionEvents(tx([[own(first!)], []], err))).toEqual({ status: "failed", err });
  });

  test("another program's inner instruction is never one of our events, even with our tag, data and authority", () => {
    const forged = inner(STRANGER!, [ORACLE_AUTHORITY!], first!.hex);
    expect(events(tx([[forged, own(second!)]])).map((e) => e.name)).toEqual([second!.name]);
  });

  test("a call of our program without the event tag is not an event", () => {
    const call = inner(ORACLE!, [PAYER!], first!.hex.slice(16));
    expect(events(tx([[call]]))).toEqual([]);
  });

  test("an event of ours not by the program's own event authority is refused", () => {
    for (const accounts of [[PAYER!], [], [ORACLE_AUTHORITY!, PAYER!], [PMAMM_AUTHORITY!]])
      expect(() => transactionEvents(tx([[inner(ORACLE!, accounts, first!.hex)]]))).toThrow(EventDecodeError);
    expect(() => transactionEvents(tx([[inner(PMAMM!, [ORACLE_AUTHORITY!], adapterEvent.hex)]]))).toThrow(
      /event authority/,
    );
  });

  test("an event of ours that does not decode is an EventDecodeError, whatever failed inside", () => {
    const refused = (hex: string) => () => transactionEvents(tx([[inner(ORACLE!, [ORACLE_AUTHORITY!], hex)]]));
    // An unknown discriminator, an adapter event from the oracle, a cut body, an invalid stored locator (the
    // platform byte of FeedSourceUpdated's `previous`, after the tag, the discriminator and the feed).
    const updated = vectors.events.find((e) => e.name === "feedSourceUpdated")!;
    for (const hex of [
      withByte(first!.hex, 8, 0),
      adapterEvent.hex,
      first!.hex.slice(0, 40),
      withByte(updated.hex, 48, 0xff),
    ])
      expect(refused(hex)).toThrow(EventDecodeError);
    expect(() => transactionEvents(tx([[{ ...own(first!), data: "0OIl" }]]))).toThrow(EventDecodeError);
  });

  // events.ts re-encodes every event it decodes with Anchor's types coder, whose `encode` (BorshTypesCoder,
  // @anchor-lang/core 1.2.2) writes into a 1000-byte buffer: an event whose fields encode to more would be refused.
  const ANCHOR_ENCODE_BUFFER = 1000;

  test.each(vectors.largestEvents.map((e) => [`${e.program} ${e.name}`, e] as const))(
    "the largest %s, every string at its cap, decodes",
    (_, e) => {
      expect(events(tx([[own(e)]]))).toEqual([{ program: e.program, name: e.name, data: e.expected }]);
      expect(e.hex.length / 2 - EVENT_IX_TAG.length - 8).toBeLessThanOrEqual(ANCHOR_ENCODE_BUFFER);
    },
  );

  test("every event fits Anchor's encode buffer at its largest, or its largest encoding is a vector", () => {
    const programs = [
      ["oracle", oracleProgram.idl],
      ["pmamm", pmammProgram.idl],
    ] as const;
    for (const [program, idl] of programs)
      for (const { name } of idl.events) {
        const size = maxSize(idl as Idl, { defined: { name } });
        const largest = vectors.largestEvents.some((e) => e.program === program && e.name === name);
        expect([program, name, size <= ANCHOR_ENCODE_BUFFER || largest]).toEqual([program, name, true]);
      }
  });

  test("an event's data must be its encoding exactly: nothing left over, nothing cut", () => {
    const registered = vectors.events.find((e) => e.name === "feedRegistered")!;
    const refused = (hex: string) => () => transactionEvents(tx([[inner(ORACLE!, [ORACLE_AUTHORITY!], hex)]]));
    expect(events(tx([[own(registered)]])).map((e) => e.name)).toEqual(["feedRegistered"]);
    expect(refused(registered.hex + "00")).toThrow(/244 bytes are not the 243 of the feedRegistered/);
    expect(refused(registered.hex + "00".repeat(32))).toThrow(EventDecodeError);
    // Cut inside the spec URI (bytes 146..165 after the tag and discriminator, the feed, creator, name, tag and hash).
    expect(refused(registered.hex.slice(0, 2 * 150))).toThrow(EventDecodeError);
  });

  test("each event names the top-level instruction that emitted it and its position in the transaction", () => {
    // Instructions 0 and 2 emit; 1 has no inner instructions, so the meta records none for it.
    const t: FetchedTransaction = {
      transaction: { message: { staticAccountKeys: keys, addressTableLookups: [] } },
      meta: {
        err: null,
        innerInstructions: [
          { index: 2, instructions: [own(adapterEvent), inner(STRANGER!, [PAYER!], "00"), own(second!)] },
          { index: 0, instructions: [own(first!)] },
        ],
      },
    };
    const got = transactionEvents(t);
    if (got.status !== "ok") throw new Error("expected a successful transaction");
    expect(got.events.map((e): unknown[] => [e.name, e.instruction, e.position])).toEqual([
      [first!.name, 0, 0],
      [adapterEvent.name, 2, 1],
      [second!.name, 2, 2],
    ]);
  });

  test("a transaction that cannot be read in full is refused", () => {
    const ok = tx([[own(first!)]]);
    expect(() => transactionEvents({ ...ok, meta: null })).toThrow(/no meta/);
    expect(() => transactionEvents({ ...ok, meta: { err: null, innerInstructions: null } })).toThrow(/not recorded/);
    expect(() => transactionEvents(tx([[own(first!)]], null, keys.slice(0, ORACLE_AUTHORITY)))).toThrow(
      /past the 2 account keys/,
    );
  });

  test("a v0 transaction's loaded addresses follow its own keys, writable then read-only", () => {
    // The oracle's event authority is loaded read-only through a lookup table; one writable address precedes it.
    const statics = [payer, ORACLE_PROGRAM_ID];
    const loadedAddresses = { writable: [stranger], readonly: [oraclePda.eventAuthority()] };
    const lookups = [{ writableIndexes: [4], readonlyIndexes: [7] }];
    const v0 = (loaded: typeof loadedAddresses | undefined): FetchedTransaction => ({
      transaction: { message: { staticAccountKeys: statics, addressTableLookups: lookups } },
      meta: {
        err: null,
        innerInstructions: [{ index: 0, instructions: [inner(1, [3], first!.hex)] }],
        loadedAddresses: loaded,
      },
    });
    expect(events(v0(loadedAddresses)).map((e) => e.name)).toEqual([first!.name]);
    // Read-only before writable puts another key at index 3: refused, not misread.
    const swapped = { writable: loadedAddresses.readonly, readonly: loadedAddresses.writable };
    expect(() => transactionEvents(v0(swapped))).toThrow(/event authority/);
    expect(() => transactionEvents(v0(undefined))).toThrow(/loads 0 \+ 0 addresses for lookups of 1 \+ 1/);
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
