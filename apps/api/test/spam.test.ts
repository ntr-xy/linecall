// Spam bounds (DESIGN.md §2, §2a). Anyone can send transactions that name our addresses; each one listed must be
// fetched to know it is nothing. So: each signature is fetched at most once whichever addresses list it, each address
// ingests at most `perAddressPerPass` per pass (its cursor advancing), the addresses take turns (the oracle and the
// adapter first, a pass cut short resuming after the address it was cut in, so one flooded address cannot take every
// pass), and every call is paid from a credit budget whose reserve keeps current state readable.

import { ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID, type ChainHistory } from "@parallax/chain";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { budgetedChain, budgetedHistory, RpcBudget, RpcBudgetExhausted } from "../src/budget";
import { Indexer } from "../src/indexer";
import { indexed, quiet } from "./harness";
import { window, world, type World } from "./world";

/** `n` successful plain transactions (a self-transfer), each naming `named` as read-only accounts. */
async function flood(w: World, n: number, named: PublicKey[]): Promise<string[]> {
  const spammer = Keypair.generate();
  w.chain.airdrop(spammer.publicKey, 1);
  const out: string[] = [];
  for (let i = 1; i <= n; i++) {
    const ix = SystemProgram.transfer({ fromPubkey: spammer.publicKey, toPubkey: spammer.publicKey, lamports: i });
    ix.keys.push(...named.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })));
    out.push(await w.chain.send([ix], [spammer]));
  }
  return out;
}

/** The world's history, counting fetches per signature. */
function counting(w: World) {
  const fetches = new Map<string, number>();
  const history: ChainHistory = {
    signaturesFor: (a, o) => w.chain.signaturesFor(a, o),
    fetchTransaction: (s) => (fetches.set(s, (fetches.get(s) ?? 0) + 1), w.chain.fetchTransaction(s)),
  };
  const total = () => [...fetches.values()].reduce((a, b) => a + b, 0);
  return { history, fetches, total };
}

/** Syncs until a pass moves no cursor. */
async function catchUp(x: { db: import("bun:sqlite").Database; indexer: Indexer }) {
  for (let last = ""; ;) {
    await x.indexer.sync();
    const now = JSON.stringify(x.db.query("SELECT * FROM cursors ORDER BY address").all());
    if (now === last) return;
    last = now;
  }
}

const cursor = (x: { db: import("bun:sqlite").Database }, address: PublicKey) =>
  (
    x.db.query("SELECT signature FROM cursors WHERE address = ?").get(address.toBase58()) as {
      signature: string;
    } | null
  )?.signature;

describe("a flood of plain transactions naming our addresses", () => {
  test("each is fetched once across every address that lists it, a bounded number per pass", async () => {
    const w = await world();
    const r = await w.round(window(6));
    const m = await w.market(r, 11n, 45n);
    const c = counting(w);
    const x = indexed(w, { history: c.history, perAddressPerPass: 10 });
    await catchUp(x);
    const caughtUp = c.total();
    const spam = await flood(w, 45, [ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID, m.pmAmmMarket]);
    const passes: number[] = [];
    for (let pass = 0; pass < 6; pass++) {
      const before = c.total();
      await x.indexer.sync();
      passes.push(c.total() - before);
    }
    // At most 10 per address per pass, and the oracle's 10 are the others' too: no signature is fetched twice.
    expect(passes.every((n) => n <= 30)).toBe(true);
    expect(passes).toEqual([10, 10, 10, 10, 5, 0]);
    expect(spam.map((s) => c.fetches.get(s))).toEqual(spam.map(() => 1));
    expect(c.total()).toBe(caughtUp + spam.length);
    for (const a of [ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID, m.pmAmmMarket]) expect(cursor(x, a)).toBe(spam.at(-1));
    expect(x.indexer.halts()).toEqual([]);
  }, 60_000);

  test("on the markets, it does not delay the oracle: the oracle and the adapter go first, every pass", async () => {
    const w = await world();
    const r = await w.round(window(6));
    const m1 = await w.market(r, 11n, 45n);
    const m2 = await w.market(r, 12n, 45n);
    const c = counting(w);
    const x = indexed(w, { history: c.history, perAddressPerPass: 5 });
    await catchUp(x);
    await flood(w, 30, [m1.pmAmmMarket, m2.pmAmmMarket]);
    const later = await w.round(window(9));
    const before = c.total();
    await x.indexer.sync();
    // One pass: the new round is indexed while the markets' backlogs are still being worked through.
    expect(x.db.query("SELECT name FROM events WHERE round = ?").all(later.toBase58())).toEqual([
      { name: "roundOpened" },
    ]);
    expect(c.total() - before).toBeLessThanOrEqual(5 * 4);
    expect(cursor(x, m1.pmAmmMarket)).not.toBe(cursor(x, ORACLE_PROGRAM_ID));
  }, 60_000);

  test("the addresses take turns: a pass cut short resumes after the address it was cut in", async () => {
    const w = await world();
    const r = await w.round(window(6));
    const markets = [(await w.market(r, 11n, 45n)).pmAmmMarket, (await w.market(r, 12n, 45n)).pmAmmMarket]
      .map((m) => m.toBase58())
      .sort() as [string, string];
    const order: string[] = [];
    let cut: string | null = markets[0];
    const history: ChainHistory = {
      signaturesFor: async (a, o) => {
        if (o.before === undefined) order.push(a.toBase58());
        if (a.toBase58() === cut) {
          cut = null;
          throw new RpcBudgetExhausted("spent");
        }
        return w.chain.signaturesFor(a, o);
      },
      fetchTransaction: (s) => w.chain.fetchTransaction(s),
    };
    const x = indexed(w, { history });
    const programs = [ORACLE_PROGRAM_ID.toBase58(), PMAMM_PROGRAM_ID.toBase58()];
    await expect(x.indexer.sync()).rejects.toThrow(/spent/);
    expect(order).toEqual([...programs, markets[0]]);
    order.length = 0;
    await x.indexer.sync();
    expect(order).toEqual([markets[1], ...programs, markets[0]]);
    // A pass that finishes ends the cycle where it started: the next goes on from there.
    order.length = 0;
    await x.indexer.sync();
    expect(order).toEqual([markets[1], ...programs, markets[0]]);
  }, 60_000);

  test("a flood on one market over the budget's headroom delays no other address: each progresses every pass", async () => {
    const w = await world();
    const r = await w.round(window(6));
    const markets: PublicKey[] = [];
    for (const id of [11n, 12n, 13n]) markets.push((await w.market(r, id, 45n)).pmAmmMarket);
    // The flooded market is the middle one in the cycle: one market before it, one after.
    const [a, flooded, c] = markets.sort((p, q) => p.toBase58().localeCompare(q.toBase58())) as [
      PublicKey,
      PublicKey,
      PublicKey,
    ];
    // History is paid from a budget only once the index has caught up; then each pass has 12 credits above the
    // reserve (a second refills one credit): the others need 6 (5 listings and the pass's one new transaction).
    let now = 0;
    let budget: RpcBudget | null = null;
    const paid = () => (budget ? budgetedHistory(w.chain, budget) : w.chain);
    const history: ChainHistory = {
      signaturesFor: (address, o) => paid().signaturesFor(address, o),
      fetchTransaction: (s) => paid().fetchTransaction(s),
    };
    const x = indexed(w, { history });
    await catchUp(x);
    await flood(w, 60, [flooded]);
    budget = new RpcBudget({
      creditsPerDay: 86_400,
      requestsPerSecond: 1e6,
      reserveCredits: 86_400 - 12,
      clockMs: () => now,
    });
    const others = [ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID, a, c];
    const name = (p: PublicKey) => (p.equals(a) ? "a" : p.equals(c) ? "c" : p.toBase58());
    for (let pass = 1; pass <= 5; pass++) {
      const [tick] = await flood(w, 1, others);
      const floodedAt = cursor(x, flooded);
      await expect(x.indexer.sync()).rejects.toThrow(/RPC credit budget/);
      // The first pass meets the flood after the adapter and `a`, and is cut there; from then on every pass serves
      // every other address before the flooded market's turn, which takes what is left.
      const current = others.filter((o) => cursor(x, o) === tick).map(name);
      expect({ pass, current }).toEqual({
        pass,
        current: pass === 1 ? others.filter((o) => !o.equals(c)).map(name) : others.map(name),
      });
      expect(cursor(x, flooded)).not.toBe(floodedAt);
      now += 12_000;
    }
  }, 60_000);

  test("a failed transaction is recorded from its listing, never fetched", async () => {
    const w = await world();
    const c = counting(w);
    const x = indexed(w, { history: c.history });
    await x.indexer.sync();
    const stranger = Keypair.generate();
    w.chain.airdrop(stranger.publicKey, 1);
    const ix = SystemProgram.transfer({
      fromPubkey: stranger.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 10 ** 12,
    });
    ix.keys.push({ pubkey: ORACLE_PROGRAM_ID, isSigner: false, isWritable: false });
    const failed = await w.chain.submit([ix], [stranger]);
    await x.indexer.sync();
    expect(x.db.query("SELECT failed FROM transactions WHERE signature = ?").get(failed)).toEqual({ failed: 1 });
    expect(c.fetches.get(failed)).toBeUndefined();
  }, 60_000);
});

describe("the RPC budget", () => {
  test("history stops at the reserve, current state may spend it, and both refill with time", async () => {
    let now = 0;
    const b = new RpcBudget({ creditsPerDay: 100, requestsPerSecond: 1000, reserveCredits: 40, clockMs: () => now });
    for (let i = 0; i < 60; i++) await b.take(1, 1, "history");
    await expect(b.take(1, 1, "history")).rejects.toBeInstanceOf(RpcBudgetExhausted);
    await b.take(10, 1, "state");
    await b.take(30, 1, "state");
    await expect(b.take(1, 1, "state")).rejects.toBeInstanceOf(RpcBudgetExhausted);
    now += 86_400_000 / 2; // half a day: 50 credits
    await b.take(10, 1, "history");
    await expect(b.take(1, 1, "history")).rejects.toBeInstanceOf(RpcBudgetExhausted);
    expect(b.spent).toEqual({ credits: 110, requests: 63 });
  });

  test("requests wait for the rate", async () => {
    let now = 0;
    const waits: number[] = [];
    const b = new RpcBudget({
      creditsPerDay: 1e9,
      requestsPerSecond: 2,
      clockMs: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    for (let i = 0; i < 4; i++) await b.take(1, 1, "history");
    // A burst of 2, then one every 500 ms.
    expect(waits).toEqual([500, 500]);
    expect(now).toBe(1000);
  });

  test("a flood that would overspend stops the history pass at the reserve, never the reconcile", async () => {
    const w = await world();
    await w.round(window(6));
    await flood(w, 40, [ORACLE_PROGRAM_ID]);
    const budget = new RpcBudget({ creditsPerDay: 100, requestsPerSecond: 1e6, reserveCredits: 60 });
    const db = indexed(w).db;
    const indexer = new Indexer({
      db,
      chain: budgetedChain(w.chain, budget),
      history: budgetedHistory(w.chain, budget),
      log: quiet,
      settledPollSecs: 0,
    });
    await expect(indexer.sync()).rejects.toThrow(/RPC credit budget/);
    expect(indexer.lastReconcile).toMatchObject({ ok: true });
    expect(indexer.lastHistory).toMatchObject({ ok: false });
    // The reconcile ran first; history then spent down to the reserve and no further; the programs read (current
    // state, two getMultipleAccounts) came last and may spend the reserve, as the reconcile may.
    expect(indexer.lastPrograms).toMatchObject({ ok: true });
    expect(budget.credits).toBeGreaterThanOrEqual(57);
    expect(budget.credits).toBeLessThan(59);
    expect(budget.spent.credits).toBeLessThanOrEqual(43);
  }, 60_000);
});
