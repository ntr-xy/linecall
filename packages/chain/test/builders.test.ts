// The oracle builders for the source, operator and hours instructions: account metas exactly as the IDL declares them
// (order, signer, writable) at the addresses the program constrains them to, and arguments that decode back through
// the oracle's own coder, a locator as its binary form.

import { BorshInstructionCoder } from "@anchor-lang/core";
import { encodeSource, parseSource, toHex } from "@parallax/core";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { ALL_HOURS, ORACLE_PROGRAM_ID, oracleIx, oraclePda, oracleProgram } from "../src";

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
  expect(Object.fromEntries(accounts.map((a, i) => [a.name, ix.keys[i]!.pubkey.toBase58()]))).toEqual(addresses);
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
