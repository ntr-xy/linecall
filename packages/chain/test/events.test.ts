// Events as the oracle's SBF build in LiteSVM records them: in a transaction's inner instructions, as self-CPIs by the
// event authority. A failed transaction yields none though its inner instructions keep the events of the instructions
// before the one that failed; logs cut by padding lose nothing; a v0 transaction loading the event authority through a
// lookup table decodes the same.

import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { base58 } from "@scure/base";
import {
  EVENT_IX_TAG,
  ORACLE_PROGRAM_ID,
  oracleIx,
  oraclePda,
  transactionEvents,
  type FetchedTransaction,
  type ProgramEvent,
} from "../src";
import { TransactionMetadata } from "litesvm";
import { OracleEnv } from "../src/testing";

/** SPL Memo, which LiteSVM loads: each instruction logs its memo. */
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const ok = (tx: FetchedTransaction): ProgramEvent[] => {
  const got = transactionEvents(tx);
  if (got.status !== "ok") throw new Error(`expected a successful transaction, got ${JSON.stringify(got)}`);
  return got.events;
};

/** The inner instructions of the oracle carrying the event tag, whatever the transaction's outcome. */
const recordedEvents = (tx: FetchedTransaction) =>
  tx
    .meta!.innerInstructions!.flatMap((i) => i.instructions)
    .filter((ix) => {
      const data = base58.decode(ix.data);
      const keys = tx.transaction.message.staticAccountKeys;
      return keys[ix.programIdIndex]?.equals(ORACLE_PROGRAM_ID) && EVENT_IX_TAG.every((b, i) => data[i] === b);
    });

describe("events from the oracle's inner instructions", async () => {
  const env = await OracleEnv.create();
  const { chain, admin } = env;
  const successor = Keypair.generate();
  const stranger = Keypair.generate();
  chain.airdrop(stranger.publicKey, 1);
  const propose = (proposed: PublicKey) =>
    oracleIx.proposeAuthority({ authority: admin.publicKey, newAuthority: proposed });

  test("a failed transaction has no events, though its inner instructions record those before the failure", async () => {
    const refused = await oracleIx.updateConfig({ authority: stranger.publicKey, params: env.params });
    const signature = await chain.submit([await propose(successor.publicKey), refused], [admin, stranger]);
    const tx = chain.transaction(signature);
    expect(recordedEvents(tx).length).toBe(1);
    const got = transactionEvents(tx);
    expect(got.status).toBe("failed");
    expect(got).not.toHaveProperty("events");
    expect(await chain.signatureLanded(signature)).toBe(false);
  });

  test("logs cut by what ran first lose no event", async () => {
    // 60 memos log past the runtime's 10 kB log limit before the oracle runs.
    const memos = Array.from(
      { length: 60 },
      () => new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from("padding") }),
    );
    const signature = await chain.send([...memos, await propose(successor.publicKey)], [admin]);
    const found = chain.svm.getTransaction(signature as Parameters<typeof chain.svm.getTransaction>[0]);
    if (!(found instanceof TransactionMetadata)) throw new Error("the padded transaction failed");
    const logs = found.logs();
    const cut = logs.indexOf("Log truncated");
    expect(cut).toBeGreaterThan(-1);
    expect(logs.slice(0, cut).some((l) => l.includes(ORACLE_PROGRAM_ID.toBase58()))).toBe(false);
    const events = ok(chain.transaction(signature));
    expect(events.map((e) => [e.program, e.name])).toEqual([["oracle", "authorityProposed"]]);
    const [proposed] = events as Extract<ProgramEvent, { name: "authorityProposed" }>[];
    expect([proposed!.data.authority, proposed!.data.proposed].map((k) => k?.toBase58())).toEqual([
      admin.publicKey.toBase58(),
      successor.publicKey.toBase58(),
    ]);
  });

  test("a v0 transaction loading the event authority from a lookup table decodes the same", async () => {
    const table = chain.lookupTable([oraclePda.config(), oraclePda.eventAuthority()]);
    const signature = await chain.submit([await propose(stranger.publicKey)], [admin], [table]);
    const tx = chain.transaction(signature);
    // The event's only account is a loaded (read-only) address: past the message's own keys.
    const statics = tx.transaction.message.staticAccountKeys.length;
    expect(tx.meta!.loadedAddresses!.readonly.map((k) => k.toBase58())).toEqual([
      oraclePda.eventAuthority().toBase58(),
    ]);
    const event = tx.meta!.innerInstructions!.flatMap((i) => i.instructions).find((ix) => ix.accounts.length === 1)!;
    expect(event.accounts[0]!).toBeGreaterThanOrEqual(statics);
    expect(ok(tx).map((e) => e.name)).toEqual(["authorityProposed"]);
  });
});
