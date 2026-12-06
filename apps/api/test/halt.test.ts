// An event of ours that does not decode (an authenticated self-CPI whose bytes are not exactly an event: a client out
// of step with the program) halts the oracle's history at that transaction: nothing of it is written, the cursor stays
// on the transaction before, later ones wait, the halt is reported, and current state stays fresh. The halt is retried
// from the bytes held (never fetched twice by one process); once the transaction reads (a fix, then a restart),
// ingestion resumes where it stopped. A transaction served without its stack heights is an incomplete answer, not a
// halt: refused, kept nowhere, fetched again. A pm-AMM instruction that only appends our market (and our programs) as
// remaining accounts halts nothing: attribution reads the IDL's slots only.

import { BN } from "@anchor-lang/core";
import {
  EVENT_IX_TAG,
  ORACLE_PROGRAM_ID,
  PM_AMM_PROGRAM_ID,
  pmAmmPda,
  pmAmmProgram,
  PMAMM_PROGRAM_ID,
  type ChainHistory,
  type RecordedTransaction,
} from "@parallax/chain";
import { base58 } from "@scure/base";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { Indexer } from "../src/indexer";
import { indexed, quiet, snapshot } from "./harness";
import { USDC, window, world, type World } from "./world";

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
  let badFetches = 0;
  const history: ChainHistory = {
    signaturesFor: (a, o) => w.chain.signaturesFor(a, o),
    fetchTransaction: async (s) => {
      if (s === bad) badFetches++;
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
  // Retried from the bytes held, never fetched again by this process.
  expect(badFetches).toBe(1);
  // The fix (here: bytes that read) and a restart: the restarted indexer fetches it again and resumes.
  corrupt = false;
  const restarted = new Indexer({ db: ix.db, chain: w.chain, history, log: quiet, settledPollSecs: 0 });
  await restarted.sync();
  expect(restarted.halts()).toEqual([]);
  expect(ix.db.query("SELECT COUNT(*) AS n FROM events WHERE name = 'roundOpened'").get()).toEqual({ n: 2 });
  expect((await ix.request("/v1/health")).status).toBe(200);
  const clean = indexed(w);
  await clean.indexer.sync();
  expect(snapshot(ix.db)).toEqual(snapshot(clean.db));
}, 120_000);

test("a transaction served without stack heights is refused, not read: the pass fails, nothing is kept", async () => {
  const w = await world();
  await w.round(window(3));
  const served = w.chain.signatures().at(-1)!;
  // The oracle's transaction before it: where its cursor must stay.
  const before = (await w.chain.signaturesFor(ORACLE_PROGRAM_ID, { before: served, limit: 1 }))[0]!.signature;
  let incomplete = true;
  let fetches = 0;
  const history: ChainHistory = {
    signaturesFor: (a, o) => w.chain.signaturesFor(a, o),
    fetchTransaction: async (s) => {
      const tx = await w.chain.fetchTransaction(s);
      if (s !== served || !tx) return tx;
      fetches++;
      expect(tx.meta!.innerInstructions!.length).toBeGreaterThan(0);
      return incomplete
        ? {
            ...tx,
            meta: tx.meta && {
              ...tx.meta,
              innerInstructions: tx.meta.innerInstructions!.map((inner) => ({
                ...inner,
                instructions: inner.instructions.map((ix) => ({ ...ix, stackHeight: null })),
              })),
            },
          }
        : tx;
    },
  };
  const ix = indexed(w, { history });
  for (let pass = 1; pass <= 2; pass++) {
    await expect(ix.indexer.sync()).rejects.toThrow(/without its inner instructions' stack heights/);
    // Not a halt, and not read: no row, the cursor stays, and the next poll fetches it again.
    expect(ix.indexer.halts()).toEqual([]);
    expect(ix.db.query("SELECT COUNT(*) AS n FROM transactions WHERE signature = ?").get(served)).toEqual({ n: 0 });
    expect(ix.db.query("SELECT signature FROM cursors WHERE address = ?").get(ORACLE_PROGRAM_ID.toBase58())).toEqual({
      signature: before,
    });
    expect(fetches).toBe(pass);
    const health = await ix.request("/v1/health");
    expect([health.status, health.body.history.error]).toEqual([503, expect.stringContaining("stack heights")]);
  }
  incomplete = false;
  await ix.indexer.sync();
  expect(ix.db.query("SELECT COUNT(*) AS n FROM transactions WHERE signature = ?").get(served)).toEqual({ n: 1 });
  expect((await ix.request("/v1/health")).status).toBe(200);
}, 120_000);

/**
 * The review's probe: a successful pm-AMM instruction with no `market` slot (initialize_group_market) carrying our
 * market and our programs as remaining accounts, which Anchor ignores. It lists in the oracle's, the adapter's and the
 * market's histories, and must halt none of them.
 */
async function probe(w: World, ourMarket: PublicKey, groupId: bigint) {
  const attacker = Keypair.generate();
  w.chain.airdrop(attacker.publicKey, 1);
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(groupId);
  const [groupMarket] = PublicKey.findProgramAddressSync([Buffer.from("group"), id], PM_AMM_PROGRAM_ID);
  const now = Number(await w.chain.now());
  const ix = await pmAmmProgram.methods.initializeGroupMarket!(
    new BN(groupId.toString()),
    new BN(now + 100_000),
    "x",
    2,
  )
    .accountsStrict({ authority: attacker.publicKey, groupMarket, systemProgram: SystemProgram.programId })
    .remainingAccounts(
      [ourMarket, ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID].map((pubkey) => ({
        pubkey,
        isSigner: false,
        isWritable: false,
      })),
    )
    .instruction();
  return w.chain.send([ix], [attacker]);
}

test("our market as a remaining account of a foreign pm-AMM instruction halts nothing, in either order", async () => {
  const w = await world();
  const live = indexed(w);
  const r = await w.round(window(6));
  // Before the market exists: the oracle's history passes it while the market is unknown.
  const early = await probe(w, pmAmmPda.market(11n), 777n);
  await live.indexer.sync();
  const m = await w.market(r, 11n, 45n);
  await live.indexer.sync();
  // After: every history passes it with the market known.
  const late = await probe(w, m.pmAmmMarket, 778n);
  const t = await w.trader([m.pmAmmMarket]);
  await w.swap(t, m.pmAmmMarket, "usdcToYes", 2n * USDC);
  const later = await w.round(window(9));
  await live.indexer.sync();

  const backfill = indexed(w);
  await backfill.indexer.sync();
  for (const x of [live, backfill]) {
    expect(x.indexer.halts()).toEqual([]);
    const stored = x.db.query("SELECT signature FROM transactions WHERE signature IN (?, ?)").all(early, late);
    expect(stored.length).toBe(2);
    expect(x.db.query("SELECT kind, trader FROM pm_flows").all()).toEqual([
      ...(x.db.query("SELECT kind, trader FROM pm_flows WHERE kind = 'depositLiquidity'").all() as unknown[]),
      { kind: "swap", trader: t.publicKey.toBase58() },
    ]);
    expect(x.db.query("SELECT name FROM events WHERE round = ?").all(later.toBase58())).toEqual([
      { name: "roundOpened" },
    ]);
    expect((await x.request("/v1/health")).status).toBe(200);
  }
  expect(snapshot(live.db)).toEqual(snapshot(backfill.db));
}, 120_000);
