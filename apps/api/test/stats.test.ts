// GET /v1/stats over an indexed world: markets and trading from events and flows, rounds finalized and failed (by
// reason) per feed, a feed without rounds listed with zeros, verifier participation, our programs' deployments;
// cached, and never the chain.

import { canonicalMetadataAddress, ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID } from "@parallax/chain";
import { address, lamports } from "@solana/kit";
import { expect, test } from "bun:test";
import devnet from "../../../packages/chain/test/deployment-devnet.json";
import { indexed } from "./harness";
import { FEED_NAME, SPEC_HASH, USDC, window, world } from "./world";

test("volume, markets, rounds per feed and verifier participation, from the index", async () => {
  const w = await world();
  await w.env.registerFeed({ name: "jackson-hole", tag: "jackson", specHash: SPEC_HASH, cadenceSecs: 900 });
  const a = await w.round(window(3));
  const b = await w.round(window(6));
  const c = await w.round(window(9));
  const m = await w.market(b, 11n, 45n);
  const t1 = await w.trader([m.pmAmmMarket]);
  const t2 = await w.trader([m.pmAmmMarket]);
  await w.swap(t1, m.pmAmmMarket, "usdcToYes", 2n * USDC);
  await w.swap(t1, m.pmAmmMarket, "yesToUsdc", USDC);
  await w.swap(t2, m.pmAmmMarket, "usdcToNo", 3n * USDC);
  await w.settle(a, null);
  await w.settle(b, 57n);
  await w.settle(c, 40n);
  await w.resolve(m);

  // The oracle's IDL as published on devnet (the adapter has none here).
  const metadata = canonicalMetadataAddress(ORACLE_PROGRAM_ID).toBase58();
  const published = devnet.accounts.find((a) => a.address === metadata)!;
  const data = Buffer.from(published.data, "base64");
  w.env.svm.setAccount({
    address: address(metadata),
    data,
    executable: false,
    lamports: lamports(w.env.svm.minimumBalanceForRentExemption(BigInt(data.length))),
    programAddress: address(published.owner),
    space: BigInt(data.length),
  });

  const clock = { now: 1_000 };
  const ix = indexed(w, { clock: () => clock.now });
  expect((await ix.request("/v1/stats")).body.markets.opened).toBe(0);
  await ix.indexer.sync();
  // Cached for 15 s.
  expect((await ix.request("/v1/stats")).body.markets.opened).toBe(0);
  clock.now += 15;
  const calls = { ...ix.calls };
  const stats = (await ix.request("/v1/stats")).body;

  const flows = ix.db.query("SELECT collateral FROM pm_flows WHERE kind = 'swap'").all() as { collateral: string }[];
  const volume = flows.reduce(
    (s, f) => s + (BigInt(f.collateral) < 0n ? -BigInt(f.collateral) : BigInt(f.collateral)),
    0n,
  );
  expect(volume > 5n * USDC).toBe(true);
  expect(stats.markets).toEqual({
    opened: 1,
    resolvedYes: 1,
    resolvedNo: 0,
    trades: 3,
    traders: 2,
    volume: volume.toString(),
  });
  const feed = (name: string) => stats.feeds.find((f: { name: string }) => f.name === name);
  expect(feed(FEED_NAME)).toMatchObject({
    address: w.feed.toBase58(),
    rounds: { opened: 3, finalized: 2, failed: 1, failedBy: { noQuorum: 1 } },
    markets: { opened: 1, trades: 3, volume: volume.toString() },
  });
  expect(feed("jackson-hole")).toMatchObject({
    rounds: { opened: 0, finalized: 0, failed: 0, failedBy: {} },
    markets: { opened: 0, trades: 0, volume: "0" },
  });
  expect(stats.verifiers).toHaveLength(3);
  for (const v of stats.verifiers) expect(v).toMatchObject({ status: "approved", commits: 2, reveals: 2 });
  expect(new Set(stats.verifiers.map((v: { address: string }) => v.address))).toEqual(
    new Set(w.verifiers.map((v) => v.verifier.toBase58())),
  );
  // LiteSVM deploys both programs at one slot; the oracle is upgradeable by the deployer, the adapter by nobody.
  expect(stats.programs).toEqual({
    readAt: 1_000,
    ok: true,
    error: null,
    programs: [
      {
        name: "oracle",
        id: ORACLE_PROGRAM_ID.toBase58(),
        loader: "upgradeable",
        upgradeAuthority: w.env.admin.publicKey.toBase58(),
        deploySlot: expect.any(Number),
        idl: { status: "matches", metadataAddress: metadata, reason: null },
      },
      {
        name: "pmamm",
        id: PMAMM_PROGRAM_ID.toBase58(),
        loader: "upgradeable",
        upgradeAuthority: null,
        deploySlot: expect.any(Number),
        idl: {
          status: "missing",
          metadataAddress: canonicalMetadataAddress(PMAMM_PROGRAM_ID).toBase58(),
          reason: null,
        },
      },
    ],
  });
  expect(ix.calls).toEqual(calls);
}, 120_000);

test("the programs read is a job of its own: its failure keeps the last read, is reported, and stops nothing else", async () => {
  const w = await world();
  const m = await w.market(await w.round(window(3)), 11n, 45n);
  // Near the wall clock, which the app's health is computed against.
  const T = Math.floor(Date.now() / 1000) - 60;
  const clock = { now: T };
  const fault = { on: false };
  const ix = indexed(w, {
    clock: () => clock.now,
    chain: {
      accountHeads: (a, n) => (fault.on ? Promise.reject(new Error("dataSlice refused")) : w.chain.accountHeads(a, n)),
    },
  });
  await ix.indexer.sync();
  fault.on = true;
  clock.now += 60;
  await expect(ix.indexer.sync()).rejects.toThrow("programs: dataSlice refused");
  // The index is whole: markets reconciled, history read.
  expect(ix.db.query("SELECT address FROM market_accounts").all()).toEqual([{ address: m.market.toBase58() }]);
  expect(ix.indexer.lastReconcile).toMatchObject({ ok: true });
  expect(ix.indexer.lastHistory).toMatchObject({ ok: true });
  // Health stays ready and reports the read; stats keep the last read and say why the next failed.
  const health = await ix.request("/v1/health");
  expect(health.status).toBe(200);
  expect(health.body.programs).toEqual({ at: T + 60, ok: false, error: "dataSlice refused" });
  const { programs } = (await ix.request("/v1/stats")).body;
  expect(programs).toMatchObject({ readAt: T, ok: false, error: "dataSlice refused" });
  expect(programs.programs.map((p: { name: string; loader: string }) => [p.name, p.loader])).toEqual([
    ["oracle", "upgradeable"],
    ["pmamm", "upgradeable"],
  ]);
  // The next read that succeeds replaces it.
  fault.on = false;
  clock.now += 60;
  await ix.indexer.sync();
  clock.now += 15;
  expect((await ix.request("/v1/stats")).body.programs).toMatchObject({ readAt: T + 120, ok: true, error: null });
}, 120_000);

test("a programs read that keeps failing is retried on its cadence, not on every poll", async () => {
  const w = await world();
  const clock = { now: Math.floor(Date.now() / 1000) - 600 };
  const tries = { n: 0 };
  const ix = indexed(w, {
    clock: () => clock.now,
    programsSecs: 300,
    chain: { accountHeads: () => (tries.n++, Promise.reject(new Error("dataSlice refused"))) },
  });
  await expect(ix.indexer.sync()).rejects.toThrow("programs: dataSlice refused");
  expect(tries.n).toBe(1);
  const failedAt = clock.now;
  // Polls inside the cadence (the reconcile and history still run) leave the failed read alone.
  for (const after of [15, 60, 299]) {
    clock.now = failedAt + after;
    await ix.indexer.sync();
  }
  expect(tries.n).toBe(1);
  clock.now = failedAt + 300;
  await expect(ix.indexer.sync()).rejects.toThrow("programs: dataSlice refused");
  expect(tries.n).toBe(2);
}, 120_000);
