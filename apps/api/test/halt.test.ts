// An event of ours that does not decode (an authenticated self-CPI whose bytes are not exactly an event: a client out
// of step with the program) halts the oracle's history at that transaction: nothing of it is written, the cursor stays
// on the transaction before, later ones wait, the halt is reported, and current state stays fresh. Once the
// transaction reads, ingestion resumes where it stopped.

import { EVENT_IX_TAG, ORACLE_PROGRAM_ID, type ChainHistory, type RecordedTransaction } from "@parallax/chain";
import { base58 } from "@scure/base";
import { expect, test } from "bun:test";
import { indexed, snapshot } from "./harness";
import { window, world } from "./world";

/** `tx` with one trailing byte added to each of the oracle's event self-CPIs. */
function corrupted(tx: RecordedTransaction): RecordedTransaction {
  const keys = tx.transaction.message.staticAccountKeys;
  return {
    ...tx,
    meta: tx.meta && {
      ...tx.meta,
      innerInstructions: tx.meta.innerInstructions!.map((inner) => ({
        ...inner,
        instructions: inner.instructions.map((ix) => {
          const data = base58.decode(ix.data);
          const event =
            keys[ix.programIdIndex]?.equals(ORACLE_PROGRAM_ID) && EVENT_IX_TAG.every((b, i) => data[i] === b);
          return event ? { ...ix, data: base58.encode(Uint8Array.from([...data, 0])) } : ix;
        }),
      })),
    },
  };
}

test("an undecodable event halts its address there, loudly, and ingestion resumes once it reads", async () => {
  const w = await world();
  const r1 = await w.round(window(3));
  const bad = w.chain.signatures().at(-1)!;
  const r2 = await w.round(window(6));
  const after = w.chain.signatures().at(-1)!;
  // The oracle's transaction before the bad one: where its cursor must stay.
  const before = (await w.chain.signaturesFor(ORACLE_PROGRAM_ID, { before: bad, limit: 1 }))[0]!.signature;
  let corrupt = true;
  const history: ChainHistory = {
    signaturesFor: (a, o) => w.chain.signaturesFor(a, o),
    fetchTransaction: async (s) => {
      const tx = await w.chain.fetchTransaction(s);
      return tx && corrupt && s === bad ? corrupted(tx) : tx;
    },
  };
  const ix = indexed(w, { history });
  for (let pass = 0; pass < 2; pass++) {
    await ix.indexer.sync();
    expect(ix.indexer.halts()).toEqual([
      { address: ORACLE_PROGRAM_ID.toBase58(), signature: bad, error: expect.stringContaining("EventDecodeError") },
    ]);
    const oracle = ix.db.query("SELECT signature FROM cursors WHERE address = ?").get(ORACLE_PROGRAM_ID.toBase58());
    expect(oracle).toEqual({ signature: before });
    const stored = (s: string) => ix.db.query("SELECT COUNT(*) AS n FROM transactions WHERE signature = ?").get(s);
    expect([stored(bad), stored(after)]).toEqual([{ n: 0 }, { n: 0 }]);
    // Current state does not wait for history: both rounds are served from their accounts, the halted one's opening
    // transaction not yet known.
    expect(ix.views.round(r1.toBase58())).toMatchObject({ closed: false, transactions: { opened: null } });
    expect(ix.views.round(r2.toBase58())).toMatchObject({ closed: false, transactions: { opened: null } });
    const health = await ix.request("/v1/health");
    expect(health.status).toBe(503);
    expect(health.body.halts.map((h: { signature: string }) => h.signature)).toEqual([bad]);
  }
  corrupt = false;
  await ix.indexer.sync();
  expect(ix.indexer.halts()).toEqual([]);
  expect(ix.db.query("SELECT COUNT(*) AS n FROM events WHERE name = 'roundOpened'").get()).toEqual({ n: 2 });
  expect((await ix.request("/v1/health")).status).toBe(200);
  const clean = indexed(w);
  await clean.indexer.sync();
  expect(snapshot(ix.db)).toEqual(snapshot(clean.db));
}, 120_000);
