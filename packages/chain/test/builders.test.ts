// The builders against the IDLs: every oracle and adapter instruction's account metas exactly as the IDL declares them
// (order, signer, writable, fixed addresses), each ending with the program's event authority and the program itself
// (`#[event_cpi]`); the source, operator and hours instructions at the addresses the program constrains them to, with
// arguments that decode back through the oracle's own coder, a locator as its binary form; and integer arguments
// outside their Rust type refused before encoding.

import { BN, BorshInstructionCoder, type Idl } from "@anchor-lang/core";
import { encodeSource, parseSource, Reveal, toHex } from "@parallax/core";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  ALL_HOURS,
  ORACLE_PROGRAM_ID,
  oracleIx,
  oraclePda,
  oracleProgram,
  pmAmmIx,
  pmammIx,
  pmammPda,
  pmammProgram,
  PMAMM_PROGRAM_ID,
} from "../src";
import { checkArgs } from "../src/args";
import { TEST_PARAMS } from "../src/testing";

const feed = oraclePda.feed("tokyo-yasukuni");
const signer = Keypair.generate().publicKey;
const other = Keypair.generate().publicKey;
const source = parseSource("youtube:a-b_c-D_e-9");
const coder = new BorshInstructionCoder(oracleProgram.idl);

/** The instruction's metas against the IDL's account list, by name; and its decoded arguments. */
function check(ix: TransactionInstruction, name: string, addresses: Record<string, string>) {
  expect(ix.programId.equals(ORACLE_PROGRAM_ID)).toBe(true);
  const def = oracleProgram.idl.instructions.find((i) => i.name === name)!;
  const accounts = def.accounts as readonly { name: string; signer?: boolean; writable?: boolean }[];
  expect(ix.keys.map((k, i) => [accounts[i]?.name, k.isSigner, k.isWritable])).toEqual(
    accounts.map((a) => [a.name, a.signer ?? false, a.writable ?? false]),
  );
  expect(Object.fromEntries(accounts.map((a, i) => [a.name, ix.keys[i]!.pubkey.toBase58()]))).toEqual({
    ...addresses,
    eventAuthority: oraclePda.eventAuthority().toBase58(),
    program: ORACLE_PROGRAM_ID.toBase58(),
  });
  const decoded = coder.decode(ix.data)!;
  expect(decoded.name).toBe(name);
  return decoded.data as Record<string, unknown>;
}

/** Decoded `SourceLocatorParts`, as the bytes of the binary form (platform, id_len, id). */
const parts = (v: unknown) => {
  const p = v as { platform: number; idLen: number; id: number[] };
  return toHex(Uint8Array.of(p.platform, p.idLen, ...p.id));
};

test("register_feed takes the hours, the source as its binary form, and the source operator", async () => {
  const creatorToken = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const ix = await oracleIx.registerFeed({
    creator: signer,
    mint,
    creatorToken,
    name: "tokyo-yasukuni",
    tag: "yasukuni",
    specHash: new Uint8Array(32).fill(0xb7),
    specUri: "specs/x.json",
    cadenceSecs: 900,
    offsetSecs: 300,
    hours: ALL_HOURS & ~1,
    source,
    sourceOperator: other,
  });
  const args = check(ix, "registerFeed", {
    creator: signer.toBase58(),
    config: oraclePda.config().toBase58(),
    feed: feed.toBase58(),
    creatorToken: creatorToken.toBase58(),
    stakeVault: oraclePda.stakeVault(mint).toBase58(),
    tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    systemProgram: "11111111111111111111111111111111",
  });
  expect(args.hours).toBe(ALL_HOURS & ~1);
  expect(parts(args.source)).toBe(toHex(encodeSource(source)));
  expect((args.sourceOperator as typeof other).equals(other)).toBe(true);
});

test("set_feed_hours and set_feed_source_operator: the custodian signs", async () => {
  const hours = check(await oracleIx.setFeedHours({ authority: signer, feed, hours: 1 << 9 }), "setFeedHours", {
    config: oraclePda.config().toBase58(),
    feed: feed.toBase58(),
    authority: signer.toBase58(),
  });
  expect(hours.hours).toBe(1 << 9);
  const operator = check(
    await oracleIx.setFeedSourceOperator({ authority: signer, feed, operator: other }),
    "setFeedSourceOperator",
    { config: oraclePda.config().toBase58(), feed: feed.toBase58(), authority: signer.toBase58() },
  );
  expect((operator.operator as typeof other).equals(other)).toBe(true);
});

test("set_feed_source: the operator signs; the source goes as its binary form", async () => {
  const args = check(await oracleIx.setFeedSource({ operator: signer, feed, source }), "setFeedSource", {
    config: oraclePda.config().toBase58(),
    feed: feed.toBase58(),
    operator: signer.toBase58(),
  });
  expect(parts(args.source)).toBe(toHex(encodeSource(source)));
  expect(() =>
    oracleIx.setFeedSource({ operator: signer, feed, source: { platform: "youtube", id: "short" } }),
  ).toThrow(/11 characters/);
});

test("sync_round_source: the canonical round of the feed's window, no signer", async () => {
  check(await oracleIx.syncRoundSource({ feed, windowStart: 1_796_461_200n }), "syncRoundSource", {
    feed: feed.toBase58(),
    round: oraclePda.round(feed, 1_796_461_200n).toBase58(),
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Every builder against the IDL

const mint = Keypair.generate().publicKey;
const round = oraclePda.round(feed, 1_796_461_200n);
const verifier = oraclePda.verifier(signer);
const key = () => Keypair.generate().publicKey;
const bytes = new Uint8Array(32).fill(5);

/** One call of every builder, by the IDL's instruction name. */
const ORACLE_SAMPLES: Record<string, () => Promise<TransactionInstruction>> = {
  initConfig: () => oracleIx.initConfig({ authority: signer, mint, params: TEST_PARAMS }),
  updateConfig: () => oracleIx.updateConfig({ authority: signer, params: TEST_PARAMS }),
  proposeAuthority: () => oracleIx.proposeAuthority({ authority: signer, newAuthority: other }),
  acceptAuthority: () => oracleIx.acceptAuthority({ newAuthority: signer }),
  withdrawTreasury: () => oracleIx.withdrawTreasury({ authority: signer, mint, destination: key(), amount: 5n }),
  approveVerifier: () => oracleIx.approveVerifier({ authority: signer, verifier }),
  revokeVerifier: () => oracleIx.revokeVerifier({ authority: signer, verifier }),
  updateFeedTerms: () =>
    oracleIx.updateFeedTerms({ authority: signer, feed, quorum: 2, tolerance: { abs: 2, bps: 300 } }),
  setFeedRewarded: () => oracleIx.setFeedRewarded({ authority: signer, feed, rewarded: true }),
  registerFeed: () =>
    oracleIx.registerFeed({
      creator: signer,
      mint,
      creatorToken: key(),
      name: "tokyo-yasukuni",
      tag: "yasukuni",
      specHash: bytes,
      specUri: "specs/x.json",
      cadenceSecs: 900,
      offsetSecs: 0,
      hours: ALL_HOURS,
      source,
      sourceOperator: other,
    }),
  retireFeed: () => oracleIx.retireFeed({ authority: signer, mint, feed, destination: key() }),
  updateFeedSpec: () => oracleIx.updateFeedSpec({ authority: signer, feed, specHash: bytes, specUri: "specs/y.json" }),
  setFeedSpecUri: () => oracleIx.setFeedSpecUri({ creator: signer, feed, specUri: "specs/y.json" }),
  setFeedHours: () => oracleIx.setFeedHours({ authority: signer, feed, hours: 1 }),
  setFeedSourceOperator: () => oracleIx.setFeedSourceOperator({ authority: signer, feed, operator: other }),
  setFeedSource: () => oracleIx.setFeedSource({ operator: signer, feed, source }),
  registerVerifier: () =>
    oracleIx.registerVerifier({ authority: signer, mint, authorityToken: key(), operator: other, stake: 9n }),
  addStake: () => oracleIx.addStake({ authority: signer, mint, authorityToken: key(), amount: 1n }),
  withdrawStake: () => oracleIx.withdrawStake({ authority: signer, mint, authorityToken: key(), amount: 1n }),
  setOperator: () => oracleIx.setOperator({ authority: signer, operator: other }),
  openRound: () => oracleIx.openRound({ payer: signer, feed, windowStart: 1_796_461_200n }),
  syncRoundSource: () => oracleIx.syncRoundSource({ feed, windowStart: 1_796_461_200n }),
  commit: () => oracleIx.commit({ operator: signer, verifier, round, commitment: bytes }),
  reveal: () =>
    oracleIx.reveal({ operator: signer, verifier, round, reveal: Reveal.of(57n, bytes, "ok"), salt: bytes }),
  finalize: () => oracleIx.finalize({ mint, feed, round, revealedCommits: [key(), key()] }),
  closeCommit: () => oracleIx.closeCommit({ mint, round, verifier, payer: signer }),
  closeRound: () => oracleIx.closeRound({ round, payer: signer }),
  depositRewards: () => oracleIx.depositRewards({ depositor: signer, mint, depositorToken: key(), amount: 3n }),
  claimRewards: () => oracleIx.claimRewards({ authority: signer, mint, destination: key() }),
};

const PMAMM_SAMPLES: Record<string, () => Promise<TransactionInstruction>> = {
  openMarket: () => pmammIx.openMarket({ payer: signer, feed, round, marketId: 7n, threshold: 45n }),
  resolve: () => pmammIx.resolve({ market: key(), pmAmmMarket: key(), feed, windowStart: 1_796_461_200n }),
  sweepFees: () => pmammIx.sweepFees({ feeAccount: key() }),
};

type IdlAccount = { name: string; signer?: boolean; writable?: boolean; address?: string };

describe.each([
  ["oracle", oracleProgram, ORACLE_PROGRAM_ID, oraclePda.eventAuthority(), ORACLE_SAMPLES],
  ["adapter", pmammProgram, PMAMM_PROGRAM_ID, pmammPda.eventAuthority(), PMAMM_SAMPLES],
] as const)("every %s instruction", (_, program, programId, eventAuthority, samples) => {
  test("has a builder", () => {
    expect(Object.keys(samples).sort()).toEqual(program.idl.instructions.map((i) => i.name).sort());
  });

  test.each(Object.entries(samples))(
    "%s: the IDL's metas, ending with the event authority and the program",
    async (name, build) => {
      const ix = await build();
      expect(ix.programId.equals(programId)).toBe(true);
      const accounts = program.idl.instructions.find((i) => i.name === name)!.accounts as readonly IdlAccount[];
      const metas = name === "finalize" ? ix.keys.slice(0, accounts.length) : ix.keys;
      expect(metas.map((k, i) => [accounts[i]?.name, k.isSigner, k.isWritable])).toEqual(
        accounts.map((a) => [a.name, a.signer ?? false, a.writable ?? false]),
      );
      accounts.forEach((a, i) => {
        if (a.address !== undefined) expect([a.name, metas[i]!.pubkey.toBase58()]).toEqual([a.name, a.address]);
      });
      expect(accounts.slice(-2).map((a) => a.name)).toEqual(["eventAuthority", "program"]);
      expect(metas.slice(-2).map((k) => k.pubkey.toBase58())).toEqual([
        eventAuthority.toBase58(),
        programId.toBase58(),
      ]);
      expect(new BorshInstructionCoder(program.idl).decode(ix.data)!.name).toBe(name);
    },
  );
});

test("init_config names the oracle as `oracleProgram`, beside the program data that names its upgrade authority", async () => {
  const ix = await ORACLE_SAMPLES.initConfig!();
  const names = oracleProgram.idl.instructions.find((i) => i.name === "initConfig")!.accounts.map((a) => a.name);
  expect(ix.keys[names.indexOf("oracleProgram")]!.pubkey.equals(ORACLE_PROGRAM_ID)).toBe(true);
});

test("an integer argument outside its Rust type is refused before encoding, whichever builder takes it", () => {
  const register = (over: Partial<Parameters<typeof oracleIx.registerFeed>[0]>) => () =>
    oracleIx.registerFeed({
      creator: signer,
      mint,
      creatorToken: other,
      name: "x",
      tag: "x",
      specHash: bytes,
      specUri: "x",
      cadenceSecs: 900,
      offsetSecs: 0,
      hours: ALL_HOURS,
      source,
      sourceOperator: other,
      ...over,
    });
  for (const bad of [1.5, -1, 2 ** 32, Number.NaN, Infinity])
    for (const field of ["cadenceSecs", "offsetSecs", "hours"] as const)
      expect(register({ [field]: bad })).toThrow(RangeError);
  expect(() => oracleIx.setFeedHours({ authority: signer, feed, hours: 2 ** 32 })).toThrow(/hours is not a u32/);
  expect(() =>
    oracleIx.updateFeedTerms({ authority: signer, feed, quorum: 256, tolerance: { abs: 2, bps: 300 } }),
  ).toThrow(/quorum is not a u8/);
  expect(() =>
    oracleIx.updateConfig({
      authority: signer,
      params: { ...TEST_PARAMS, phases: { ...TEST_PARAMS.phases, revealSecs: -1 } },
    }),
  ).toThrow(/params\.phases\.revealSecs is not a u32/);
  expect(() => oracleIx.addStake({ authority: signer, mint, authorityToken: other, amount: -1n })).toThrow(RangeError);
  expect(() => oracleIx.withdrawStake({ authority: signer, mint, authorityToken: other, amount: 1n << 64n })).toThrow(
    /amount is not a u64/,
  );
  expect(() => oracleIx.openRound({ payer: signer, feed, windowStart: 1n << 63n })).toThrow(/is not an? i64/);
  expect(() => pmammIx.openMarket({ payer: signer, feed, round, marketId: 7n, threshold: -1n })).toThrow(
    /threshold is not a u64/,
  );
  expect(() => pmAmmIx.depositLiquidity({ signer, pmAmmMarket: other, amount: 1n << 64n })).toThrow(RangeError);
});

test("every element of a vec argument is range-checked", () => {
  // No instruction of ours takes a vec of integers yet: a synthetic IDL with a vec<u32> and a vec<struct { u64 }>.
  const idl = {
    address: ORACLE_PROGRAM_ID.toBase58(),
    metadata: { name: "synthetic", version: "0.0.0", spec: "0.1.0" },
    instructions: [
      {
        name: "take",
        discriminator: [0, 0, 0, 0, 0, 0, 0, 0],
        accounts: [],
        args: [
          { name: "counts", type: { vec: "u32" } },
          { name: "amounts", type: { vec: { defined: { name: "amount" } } } },
        ],
      },
    ],
    types: [{ name: "amount", type: { kind: "struct", fields: [{ name: "value", type: "u64" }] } }],
  } as unknown as Idl;
  const amounts = (...values: BN[]) => values.map((value) => ({ value }));
  const take = (counts: number[], values: BN[]) => () => checkArgs(idl, "take", [counts, amounts(...values)]);
  const u64Max = new BN(2).pow(new BN(64)).subn(1);
  expect(take([0, 2 ** 32 - 1], [new BN(0), u64Max])).not.toThrow();
  expect(take([0, 1, 2 ** 32], [])).toThrow(/take\.counts\[2\] is not a u32/);
  expect(take([0, -1], [])).toThrow(/take\.counts\[1\] is not a u32/);
  expect(take([], [new BN(1), u64Max.addn(1)])).toThrow(/take\.amounts\[1\]\.value is not a u64/);
  expect(take([], [new BN(-1)])).toThrow(/take\.amounts\[0\]\.value is not a u64/);
});
