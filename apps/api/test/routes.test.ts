// The read routes over an indexed world: every response is checked against its documented schema; feeds carry hours,
// stats epoch and source; rounds and markets with their filters; refusals; readiness before and after the first
// sync; and no request reaches the chain or the history.

import { ALL_HOURS, operatingWindowAtOrAfter, type Schedule } from "@parallax/chain";
import { expect, test } from "bun:test";
import { indexed } from "./harness";
import { FEED_NAME, SPEC_HASH, USDC, window, world } from "./world";

/** UTC hours 14..23. */
const AFTERNOON = ALL_HOURS & ~((1 << 14) - 1);

test("feeds, rounds and markets, from the index only", async () => {
  const w = await world();
  await w.env.registerFeed({
    name: "jackson-hole",
    tag: "jackson",
    specHash: SPEC_HASH,
    cadenceSecs: 900,
    offsetSecs: 300,
    hours: AFTERNOON,
  });
  const a = await w.round(window(3));
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const t = await w.trader([m.pmAmmMarket]);
  await w.swap(t, m.pmAmmMarket, "usdcToYes", 2n * USDC);
  await w.swap(t, m.pmAmmMarket, "yesToUsdc", USDC);
  await w.settle(a, null);
  await w.settle(b, 57n);
  await w.resolve(m);

  const ix = indexed(w);
  expect((await ix.request("/v1/livez")).body).toEqual({ ok: true });
  const cold = await ix.request("/v1/health");
  expect([cold.status, cold.body.reconcile.ok, cold.body.history.ok]).toEqual([503, false, false]);
  // Before the index has read the chain no wallet can be valued: not ready, rather than "no such wallet".
  expect((await ix.request(`/v1/wallets/${t.publicKey.toBase58()}`)).status).toBe(503);
  expect((await ix.request("/v1/feeds")).body).toEqual({ feeds: [] });

  await ix.indexer.sync();
  const calls = { ...ix.calls };

  expect((await ix.request("/v1/health")).status).toBe(200);
  const { feeds } = (await ix.request("/v1/feeds")).body;
  expect(feeds.map((f: { name: string }) => f.name)).toEqual(["jackson-hole", FEED_NAME]);
  const jackson = (await ix.request("/v1/feeds/jackson-hole")).body;
  const now = await w.chain.now();
  const schedule: Schedule = { cadenceSecs: 900, offsetSecs: 300, hours: AFTERNOON };
  expect(jackson).toMatchObject({
    tag: "jackson",
    status: "active",
    hours: { mask: AFTERNOON, utc: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23] },
    statsEpoch: expect.any(Number),
    source: { platform: "youtube", id: "ErHJBXTmm2Q", locator: "youtube:ErHJBXTmm2Q" },
    nextWindowStart: Number(operatingWindowAtOrAfter(schedule, now + 1)),
  });
  expect(new Date(jackson.nextWindowStart * 1000).getUTCHours()).toBe(14);
  const tokyo = (await ix.request(`/v1/feeds/${FEED_NAME}`)).body;
  expect(tokyo.histogram).toHaveLength(24);
  expect(tokyo.histogram[0]).toMatchObject({ hour: 0, samples: 12, mean: "45" });
  expect((await ix.request("/v1/feeds/nope")).status).toBe(404);

  const rounds = (await ix.request(`/v1/feeds/${FEED_NAME}/rounds`)).body.rounds;
  expect(rounds.map((r: { windowStart: number; phase: string }) => [r.windowStart, r.phase])).toEqual([
    [window(6), "final"],
    [window(3), "failed"],
  ]);
  const page = (await ix.request(`/v1/feeds/${FEED_NAME}/rounds?before=${window(6)}&limit=1`)).body.rounds;
  expect(page.map((r: { address: string }) => r.address)).toEqual([a.toBase58()]);
  expect((await ix.request(`/v1/feeds/${FEED_NAME}/rounds?limit=x`)).status).toBe(400);

  const round = (await ix.request(`/v1/rounds/${b.toBase58()}`)).body;
  expect(round).toMatchObject({
    feedName: FEED_NAME,
    outcome: { kind: "final", value: "57" },
    account: { revealCount: 3 },
  });
  expect(round.commits).toHaveLength(3);
  expect((await ix.request("/v1/rounds/not-an-address!")).status).toBe(400);
  expect((await ix.request(`/v1/rounds/${m.market.toBase58()}`)).status).toBe(404);

  const markets = (await ix.request(`/v1/markets?feed=${FEED_NAME}&status=yes`)).body.markets;
  expect(markets).toHaveLength(1);
  expect(markets[0]).toMatchObject({
    address: m.market.toBase58(),
    pmAmmMarket: m.pmAmmMarket.toBase58(),
    status: "yes",
    threshold: "45",
    opened: { marketId: "11", round: b.toBase58() },
    resolved: { outcome: "yes", value: "57" },
    pmAmm: { resolved: true, winningSide: 1 },
    trades: 2,
  });
  // Volume: what the two swaps moved in collateral, both ways.
  const flows = ix.db.query("SELECT collateral FROM pm_flows WHERE kind = 'swap'").all() as { collateral: string }[];
  const abs = (v: bigint) => (v < 0n ? -v : v);
  expect(BigInt(markets[0].volume)).toBe(flows.reduce((s, f) => s + abs(BigInt(f.collateral)), 0n));
  expect((await ix.request(`/v1/markets?status=unresolved`)).body.markets).toEqual([]);
  expect((await ix.request(`/v1/markets?feed=nope`)).status).toBe(404);
  expect((await ix.request(`/v1/markets?status=maybe`)).status).toBe(400);
  expect((await ix.request(`/v1/markets/${m.market.toBase58()}`)).body).toEqual(markets[0]);
  expect((await ix.request(`/v1/markets/${b.toBase58()}`)).status).toBe(404);

  const doc = (await ix.request("/v1/openapi.json")).body;
  expect(doc.openapi).toBe("3.1.0");
  expect(Object.keys(doc.paths).sort()).toEqual([
    "/v1/blobs/{hash}",
    "/v1/drip",
    "/v1/feeds",
    "/v1/feeds/{name}",
    "/v1/feeds/{name}/eligibility",
    "/v1/feeds/{name}/observations",
    "/v1/feeds/{name}/rounds",
    "/v1/health",
    "/v1/leaderboard",
    "/v1/livez",
    "/v1/markets",
    "/v1/markets/{address}",
    "/v1/markets/{address}/quote",
    "/v1/markets/{address}/trades",
    "/v1/names",
    "/v1/rounds/{address}",
    "/v1/rounds/{address}/readings",
    "/v1/specs/{hash}",
    "/v1/stats",
    "/v1/wallets/{address}",
  ]);
  expect((await ix.request(`/v1/feeds/jackson-hole/eligibility?threshold=10`)).body).toMatchObject({
    eligible: false,
    refusal: "ineligibleFeedHistory",
  });
  expect((await ix.request(`/v1/feeds/${FEED_NAME}/eligibility?threshold=x`)).status).toBe(400);
  expect((await ix.request(`/v1/feeds/nope/eligibility?threshold=1`)).status).toBe(404);
  expect((await ix.request("/v1/leaderboard")).status).toBe(200);
  expect((await ix.request(`/v1/wallets/${t.publicKey.toBase58()}`)).status).toBe(200);
  // A wallet that never traded is a new player, not a missing one: an empty record.
  const fresh = "11111111111111111111111111111112";
  expect((await ix.request(`/v1/wallets/${fresh}`)).body).toEqual({
    wallet: fresh,
    initials: null,
    house: false,
    profit: "0",
    realized: "0",
    unrealized: "0",
    markets: [],
  });
  const resolvedQuote = await ix.request(`/v1/markets/${m.market.toBase58()}/quote?direction=usdcToYes&amount=1000`);
  expect(resolvedQuote.body).toMatchObject({ refusal: "marketAlreadyResolved" });
  expect((await ix.request(`/v1/rounds/${b.toBase58()}/readings`)).body).toEqual({ readings: [] });
  // The market's swaps, newest first, as they moved the trader's own tokens; the keeper's seed is not a swap.
  const { trades } = (await ix.request(`/v1/markets/${m.market.toBase58()}/trades`)).body;
  expect(trades.map((x: { direction: string }) => x.direction)).toEqual(["yesToUsdc", "usdcToYes"]);
  expect(trades.every((x: { trader: string; house: boolean }) => x.trader === t.publicKey.toBase58() && !x.house)).toBe(
    true,
  );
  expect(trades[1]).toMatchObject({ collateral: (-2n * USDC).toString(), no: "0" });
  expect(BigInt(trades[1].yes) > 0n && BigInt(trades[0].yes) < 0n && BigInt(trades[0].collateral) > 0n).toBe(true);
  expect(trades[0].tx.slot).toBeGreaterThan(trades[1].tx.slot);
  expect((await ix.request(`/v1/markets/${m.market.toBase58()}/trades?limit=1`)).body.trades).toEqual([trades[0]]);
  expect((await ix.request(`/v1/markets/${m.market.toBase58()}/trades?limit=x`)).status).toBe(400);
  expect((await ix.request(`/v1/markets/${m.pmAmmMarket.toBase58()}/trades`)).status).toBe(404);
  // None of it reached the chain or its history.
  expect(ix.calls).toEqual(calls);
}, 120_000);
