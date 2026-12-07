// The indexer against the real programs in LiteSVM: rounds (final and failed), commits and reveals, two markets
// opened and traded, one resolved and claimed, a failed transaction, then retention and closing; read back from the
// finalized history and the accounts.

import {
  COLLATERAL_MINT,
  fetchOracleAccount,
  MIN_ROUND_RETENTION_SECS,
  oracleIx,
  oraclePda,
  outcomeTokenAccounts,
  tokenBalance,
} from "@parallax/chain";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { beforeAll, describe, expect, test } from "bun:test";
import { resolvedProfit } from "@parallax/chain";
import { ledgers } from "../src/ledger";
import { indexed, snapshot, type Indexed } from "./harness";
import { Reveal, ROOT, swapIx, USDC, window, world, type World } from "./world";

describe("indexing a world", () => {
  let w: World;
  let ix: Indexed;
  let failedSig = "";
  const r = {} as Record<"a" | "b" | "c", PublicKey>;
  const m = {} as Record<"m1" | "m2", { pmAmmMarket: PublicKey; market: PublicKey }>;
  const t = {} as Record<"yes" | "no", Keypair>;
  const start = {} as Record<"yes" | "no", bigint>;
  const collateral = (k: Keypair) => getAssociatedTokenAddressSync(COLLATERAL_MINT, k.publicKey);

  beforeAll(async () => {
    w = await world();
    r.a = await w.round(window(3));
    r.b = await w.round(window(6));
    r.c = await w.round(window(9));
    m.m1 = await w.market(r.b, 11n, 45n);
    m.m2 = await w.market(r.c, 12n, 45n);
    t.yes = await w.trader([m.m1.pmAmmMarket, m.m2.pmAmmMarket]);
    t.no = await w.trader([m.m1.pmAmmMarket]);
    start.yes = (await tokenBalance(w.chain, collateral(t.yes)))!;
    start.no = (await tokenBalance(w.chain, collateral(t.no)))!;
    await w.swap(t.yes, m.m1.pmAmmMarket, "usdcToYes", 2n * USDC);
    await w.swap(t.no, m.m1.pmAmmMarket, "usdcToNo", 3n * USDC);
    // A transaction that executes a swap, then fails: its inner instructions hold the swap's token movements.
    const stranger = Keypair.generate();
    w.chain.airdrop(stranger.publicKey, 1);
    failedSig = await w.chain.submit(
      [
        await swapIx({
          signer: t.yes.publicKey,
          pmAmmMarket: m.m1.pmAmmMarket,
          direction: "usdcToYes",
          amountIn: USDC,
        }),
        await oracleIx.updateConfig({ authority: stranger.publicKey, params: w.env.params }),
      ],
      [t.yes, stranger],
    );
    await w.settle(r.a, null);
    await w.settle(r.b, 57n);
    await w.resolve(m.m1);
    await w.claim(t.yes, m.m1.pmAmmMarket);
    ix = indexed(w);
    await ix.indexer.sync();
  }, 120_000);

  test("a payout claim is not a sale: the claimant's position bought YES and sold nothing", async () => {
    const wallet = (await ix.request(`/v1/wallets/${t.yes.publicKey.toBase58()}`)).body;
    const p = wallet.markets.find((x: { pmAmmMarket: string }) => x.pmAmmMarket === m.m1.pmAmmMarket.toBase58());
    expect([p.yes, p.no, p.sold]).toEqual(["0", "0", { yes: "0", no: "0" }]);
    expect(BigInt(p.bought.yes)).toBeGreaterThan(0n);
  });

  test("current state is the accounts'", async () => {
    expect(ix.indexer.halts()).toEqual([]);
    const a = ix.views.round(r.a.toBase58())!;
    const b = ix.views.round(r.b.toBase58())!;
    const c = ix.views.round(r.c.toBase58())!;
    expect(a.outcome).toEqual({ kind: "failed", reason: "noQuorum" });
    expect(b.outcome).toMatchObject({ kind: "final", value: "57" });
    expect([a.phase, b.phase, c.phase]).toEqual(["failed", "final", "open"]);
    expect([a.closed, b.closed, c.closed]).toEqual([false, false, false]);
    // A commit is settled (agreement, reward or slash) when it is closed.
    expect(b.commits.map((x) => [x.reveal?.value, x.reveal?.status, x.settlement, x.closed])).toEqual([
      ["57", "ok", null, false],
      ["57", "ok", null, false],
      ["57", "ok", null, false],
    ]);
    expect(b.transactions.opened).not.toBeNull();
    expect(b.transactions.finalized).not.toBeNull();
    const markets = ix.views.markets({});
    expect(markets.map((x) => [x.address, x.status, x.resolved?.outcome ?? null])).toEqual([
      [m.m2.market.toBase58(), "unresolved", null],
      [m.m1.market.toBase58(), "yes", "yes"],
    ]);
    expect(markets[1]!.pmAmm).toMatchObject({ resolved: true, winningSide: 1 });
  });

  test("each swap's flows are exactly what it moved in the trader's accounts", async () => {
    const swaps = ix.db
      .query("SELECT trader, kind, collateral, yes, no FROM pm_flows WHERE kind = 'swap' ORDER BY slot")
      .all() as { trader: string; collateral: string; yes: string; no: string }[];
    expect(swaps.map((s) => [s.trader, s.collateral])).toEqual([
      [t.yes.publicKey.toBase58(), (-2n * USDC).toString()],
      [t.no.publicKey.toBase58(), (-3n * USDC).toString()],
    ]);
    // Each trader did nothing else in collateral but its swap (and the YES trader its claim): the ledger is the
    // balance change, to the unit.
    const { userNo } = outcomeTokenAccounts(m.m1.pmAmmMarket, t.no.publicKey);
    const book = new Map(ledgers(ix.db).map((l) => [`${l.wallet} ${l.pmAmmMarket}`, l]));
    const noBook = book.get(`${t.no.publicKey.toBase58()} ${m.m1.pmAmmMarket.toBase58()}`)!;
    expect(noBook.collateral).toBe((await tokenBalance(w.chain, collateral(t.no)))! - start.no);
    expect(noBook.no).toBe((await tokenBalance(w.chain, userNo))!);
    const yesBook = book.get(`${t.yes.publicKey.toBase58()} ${m.m1.pmAmmMarket.toBase58()}`)!;
    expect(yesBook.collateral).toBe((await tokenBalance(w.chain, collateral(t.yes)))! - start.yes);
    expect(yesBook.yes).toBe(0n); // claimed
    expect(resolvedProfit(yesBook, "yes")).toBe(yesBook.collateral);
    expect(resolvedProfit(noBook, "yes")).toBe(-3n * USDC);
  });

  test("a failed transaction yields its row and nothing else", () => {
    expect(ix.db.query("SELECT failed FROM transactions WHERE signature = ?").get(failedSig)).toEqual({ failed: 1 });
    expect(ix.db.query("SELECT COUNT(*) AS n FROM events WHERE signature = ?").get(failedSig)).toEqual({ n: 0 });
    expect(ix.db.query("SELECT COUNT(*) AS n FROM pm_flows WHERE signature = ?").get(failedSig)).toEqual({ n: 0 });
  });

  test("closed after retention, a round is served from its events, and a fresh backfill agrees", async () => {
    const round = (await fetchOracleAccount(w.chain, "round", r.b))!;
    w.chain.setTime(Number(round.settledAt) + MIN_ROUND_RETENTION_SECS + 60);
    for (const address of [r.a, r.b]) {
      for (const v of w.verifiers) {
        const commit = await fetchOracleAccount(w.chain, "commit", oraclePda.commit(address, v.verifier));
        if (commit)
          await w.chain.send(
            [
              await oracleIx.closeCommit({
                mint: w.env.mint,
                round: address,
                verifier: v.verifier,
                payer: commit.payer,
              }),
            ],
            [w.admin],
          );
      }
      await w.chain.send([await oracleIx.closeRound({ round: address, payer: w.admin.publicKey })], [w.admin]);
    }
    const before = ix.views.round(r.b.toBase58())!;
    await ix.indexer.sync();
    expect(
      ix.db
        .query("SELECT COUNT(*) AS n FROM round_accounts WHERE address IN (?, ?)")
        .get(r.a.toBase58(), r.b.toBase58()),
    ).toEqual({ n: 0 });
    const after = ix.views.round(r.b.toBase58())!;
    expect(after.closed).toBe(true);
    expect(after.account).toBeNull();
    expect(after.transactions.closed).not.toBeNull();
    const { closed: _c1, account: _a1, transactions: _t1, commits: c1, ...was } = before;
    const { closed: _c2, account: _a2, transactions: _t2, commits: c2, ...is } = after;
    expect(is).toEqual(was);
    expect(c2.map(({ closed: _, settlement: __, ...c }) => c)).toEqual(
      c1.map(({ closed: _, settlement: __, ...c }) => c),
    );
    expect(c2.map((c) => [c.closed, c.settlement?.agreed])).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ]);
    const fresh = indexed(w);
    await fresh.indexer.sync();
    expect(snapshot(fresh.db)).toEqual(snapshot(ix.db));
  }, 60_000);
});

test("a commit account read before its reveal does not hide the reveal's event", async () => {
  const w = await world();
  const round = await w.round(window(6));
  const r = await w.roundAccount(round);
  const v = w.verifiers[0]!;
  const reveal = Reveal.of(57n, ROOT, "ok");
  w.chain.setTime(Number(r.commitStart));
  await w.chain.send([await w.commit(round, 0, reveal)], [v.authority]);
  const x = indexed(w);
  await x.indexer.sync();
  expect(x.views.round(round.toBase58())!.commits.map((c) => [c.closed, c.reveal])).toEqual([[false, null]]);
  w.chain.setTime(Number(r.commitEnd));
  await w.chain.send([await w.reveal(round, 0, reveal)], [v.authority]);
  // History is read more often than the accounts: the reveal's event is indexed, the account still unrevealed.
  await x.indexer.ingestHistory();
  expect(x.db.query("SELECT COUNT(*) AS n FROM events WHERE name = 'commitRevealed'").get()).toEqual({ n: 1 });
  expect(x.views.round(round.toBase58())!.commits.map((c) => [c.closed, c.reveal])).toEqual([
    [false, { value: "57", evidenceRoot: Buffer.from(ROOT).toString("hex"), status: "ok" }],
  ]);
}, 60_000);
