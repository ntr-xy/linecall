// Order-independence: one world's history ingested live (a sync after each step), backfilled at the end one signature
// per page, and through nodes lagging by random amounts per address (and one where the programs' histories show up
// only after every market's, and one that reads history before any account) ends in the same database, row for row.

import {
  fetchOracleAccount,
  MIN_ROUND_RETENTION_SECS,
  ORACLE_PROGRAM_ID,
  oracleIx,
  oraclePda,
  PMAMM_PROGRAM_ID,
  type ChainHistory,
} from "@parallax/chain";
import { ComputeBudgetProgram, Keypair, type PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { indexed, snapshot } from "./harness";
import { swapIx, USDC, window, world, type World } from "./world";

/** A node behind by `lag(address)` signatures (the newest ones), per listing. */
function lagging(base: ChainHistory, lag: (address: string) => number): ChainHistory {
  return {
    fetchTransaction: (s) => base.fetchTransaction(s),
    async signaturesFor(address, o) {
      const all = await base.signaturesFor(address, { ...o, limit: Number.MAX_SAFE_INTEGER });
      const visible = o.before === undefined ? all.slice(Math.min(lag(address.toBase58()), all.length)) : all;
      return visible.slice(0, o.limit);
    },
  };
}

/** A deterministic pseudo-random sequence (LCG). */
const random = (seed: number) => () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;

async function scenario(w: World, step: () => Promise<void>) {
  const a = await w.round(window(3));
  const b = await w.round(window(6));
  const c = await w.round(window(9));
  await step();
  const m1 = await w.market(b, 11n, 45n);
  await step();
  const m2 = await w.market(c, 12n, 45n);
  const t = await w.trader([m1.pmAmmMarket, m2.pmAmmMarket]);
  const u = await w.trader([m1.pmAmmMarket]);
  await w.swap(t, m1.pmAmmMarket, "usdcToYes", 2n * USDC);
  await step();
  await w.swap(u, m1.pmAmmMarket, "usdcToNo", USDC);
  await w.commitAndReveal(a, 57n);
  await w.chain.send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      await w.finalizeIx(a),
      await swapIx({ signer: t.publicKey, pmAmmMarket: m1.pmAmmMarket, direction: "usdcToNo", amountIn: 500n }),
      await swapIx({ signer: t.publicKey, pmAmmMarket: m2.pmAmmMarket, direction: "usdcToYes", amountIn: 700n }),
    ],
    [w.admin, t],
  );
  await step();
  const stranger = Keypair.generate();
  w.chain.airdrop(stranger.publicKey, 1);
  await w.chain.submit(
    [
      await swapIx({ signer: u.publicKey, pmAmmMarket: m1.pmAmmMarket, direction: "usdcToYes", amountIn: 300n }),
      await oracleIx.updateConfig({ authority: stranger.publicKey, params: w.env.params }),
    ],
    [u, stranger],
  );
  await w.settle(b, 57n);
  await w.resolve(m1);
  await step();
  await w.claim(t, m1.pmAmmMarket);
  const settled = (await fetchOracleAccount(w.chain, "round", a))!;
  w.chain.setTime(Number(settled.settledAt) + MIN_ROUND_RETENTION_SECS + 60);
  await closeRound(w, a);
  await step();
}

async function closeRound(w: World, round: PublicKey) {
  for (const v of w.verifiers) {
    const commit = await fetchOracleAccount(w.chain, "commit", oraclePda.commit(round, v.verifier));
    if (commit)
      await w.chain.send(
        [await oracleIx.closeCommit({ mint: w.env.mint, round, verifier: v.verifier, payer: commit.payer })],
        [w.admin],
      );
  }
  await w.chain.send([await oracleIx.closeRound({ round, payer: w.admin.publicKey })], [w.admin]);
}

test("live, backfill and lagging nodes end in the same index", async () => {
  const w = await world();
  const live = indexed(w);
  await scenario(w, () => live.indexer.sync());
  const expected = snapshot(live.db);
  expect(live.indexer.halts()).toEqual([]);
  expect(expected.pm_flows!.length).toBeGreaterThan(6);

  const pagedOne = indexed(w, { pageSize: 1 });
  await pagedOne.indexer.sync();
  expect(snapshot(pagedOne.db)).toEqual(expected);

  // History alone, before any reconcile: markets are learned from marketOpened only, after the oracle has passed
  // transactions with swaps on them (re-attributed from their recorded form when the market's history lists them).
  const historyOnly = indexed(w);
  await historyOnly.indexer.ingestHistory();
  const history = (x: Record<string, string[]>) =>
    Object.fromEntries(
      ["events", "pm_flows", "transactions", "pm_amm_transactions", "cursors", "halts"].map((t) => [t, x[t]]),
    );
  expect(history(snapshot(historyOnly.db))).toEqual(history(expected));

  for (const seed of [1, 2, 3]) {
    const next = random(seed);
    let lag = true;
    const node = indexed(w, { history: lagging(w.chain, () => (lag ? Math.floor(next() * 8) : 0)), pageSize: 3 });
    for (let pass = 0; pass < 4; pass++) await node.indexer.sync();
    lag = false;
    await node.indexer.sync();
    expect(snapshot(node.db)).toEqual(expected);
  }

  // The programs' histories arrive only after every market's has been read in full.
  const programs = new Set([ORACLE_PROGRAM_ID.toBase58(), PMAMM_PROGRAM_ID.toBase58()]);
  let hidden = true;
  const late = indexed(w, { history: lagging(w.chain, (a) => (hidden && programs.has(a) ? 1e9 : 0)) });
  await late.indexer.sync();
  expect(late.db.query("SELECT COUNT(*) AS n FROM pm_flows").get()).toEqual({ n: expected.pm_flows!.length });
  hidden = false;
  await late.indexer.sync();
  expect(snapshot(late.db)).toEqual(expected);
}, 180_000);
