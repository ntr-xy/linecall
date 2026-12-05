// A feed's source, source operator and operating hours against the oracle's and the adapter's SBF builds in LiteSVM,
// built only from this package's builders and reads: what registration stores, rounds that follow the hours and
// snapshot the source, the operator changing the source and a permissionless sync bringing an open round up to date,
// an hours change starting a new stats epoch, and a market refused on a round of an earlier epoch. Events come from
// the transactions' inner instructions (transactionEvents).

import { parseSource } from "@parallax/core";
import { Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import {
  ALL_HOURS,
  feedCustodian,
  fetchOracleAccount,
  isProgramError,
  operatingWindowAtOrAfter,
  oracleIx,
  oraclePda,
  openMarketTransaction,
  pmAmmPda,
  type Feed,
  transactionEvents,
  type OracleEventName,
  type OracleEvents,
  type ProgramEvent,
  sourceOperatorCurrent,
} from "../src";
import { OracleEnv, T0, TEST_SOURCE } from "../src/testing";

const SPEC = new Uint8Array(32).fill(0xb7);
const JACKSON = parseSource("youtube:3MUS7A8OTXo");
const HOUR = 3_600;
const DAY = 86_400;
/** Only 09:00–09:59 UTC operates (T0 is 09:00). */
const NINE = 1 << 9;

const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected the transaction to fail");
    },
    (e: unknown) => e,
  );

describe("a feed's source, operator and hours", async () => {
  const env = await OracleEnv.create();
  const { chain, admin } = env;
  const watcher = Keypair.generate();
  chain.airdrop(watcher.publicKey, 1);
  const feed = oraclePda.feed("tokyo-yasukuni");
  const getFeed = async () => (await fetchOracleAccount(chain, "feed", feed))!;
  const getRound = async (round: PublicKey) => (await fetchOracleAccount(chain, "round", round))!;
  /** Sends as `signer` and returns the events of the (successful) transaction. */
  const send = async (ix: Promise<TransactionInstruction>, signer = admin): Promise<ProgramEvent[]> => {
    const got = transactionEvents(chain.transaction(await chain.send([await ix], [signer])));
    if (got.status !== "ok") throw new Error("a sent transaction failed");
    return got.events;
  };
  /** The data of the oracle's events named `name`, in order. */
  const named = <N extends OracleEventName>(events: ProgramEvent[], name: N): OracleEvents[N][] =>
    events.filter((e) => e.program === "oracle" && e.name === name).map((e) => e.data as OracleEvents[N]);

  // Windows every 15 minutes at 5 past: 09:05, 09:20, 09:35, 09:50 operate; then 09:05 the next day.
  const last = T0 + 3_000;

  test("registration stores the source, its operator (appointed by the creator) and the hours", async () => {
    const creatorToken = await env.fund(admin.publicKey, env.params.feedBond);
    const events = await send(
      oracleIx.registerFeed({
        creator: admin.publicKey,
        mint: env.mint,
        creatorToken,
        name: "tokyo-yasukuni",
        tag: "yasukuni",
        specHash: SPEC,
        specUri: "specs/test.json",
        cadenceSecs: 900,
        offsetSecs: 300,
        hours: NINE,
        source: TEST_SOURCE,
        sourceOperator: admin.publicKey,
      }),
    );
    const f = await getFeed();
    expect(f.source).toEqual(TEST_SOURCE);
    expect([f.sourceOperator, f.sourceOperatorAppointer].map((k) => k.toBase58())).toEqual([
      admin.publicKey.toBase58(),
      admin.publicKey.toBase58(),
    ]);
    expect([f.hours, f.statsEpoch]).toEqual([NINE, 1]);
    const [registered] = named(events, "feedRegistered");
    expect(registered).toMatchObject({ source: TEST_SOURCE, hours: NINE, cadenceSecs: 900, offsetSecs: 300 });
    expect(registered!.sourceOperator.equals(admin.publicKey)).toBe(true);
  });

  test("a cadence above an hour must operate every hour", async () => {
    const creatorToken = await env.fund(admin.publicKey, env.params.feedBond);
    const register = (hours: number) =>
      oracleIx.registerFeed({
        creator: admin.publicKey,
        mint: env.mint,
        creatorToken,
        name: "two-hourly",
        tag: "slow",
        specHash: SPEC,
        specUri: "specs/test.json",
        cadenceSecs: 7_200,
        offsetSecs: 0,
        hours,
        source: TEST_SOURCE,
        sourceOperator: admin.publicKey,
      });
    expect(isProgramError(await fail(send(register(NINE))), "hoursNeedHourlyCadence")).toBe(true);
    expect(isProgramError(await fail(send(register(0))), "invalidHours")).toBe(true);
  });

  test("a round opens only in the hours, snapshots the source and epoch, and points at the next operating window", async () => {
    const outside = await fail(env.openRound(feed, T0 + HOUR + 300));
    expect(isProgramError(outside, "windowOutsideHours")).toBe(true);

    const events = await send(oracleIx.openRound({ payer: admin.publicKey, feed, windowStart: BigInt(last) }));
    const round = await getRound(oraclePda.round(feed, last));
    expect(round.source).toEqual(TEST_SOURCE);
    expect(round.statsEpoch).toBe(1);
    // Past hour 9's last window, the next operating one is 09:05 the next day: the client's mirror agrees.
    expect(round.nextWindowStart).toBe(BigInt(T0 + DAY + 300));
    expect(operatingWindowAtOrAfter(await getFeed(), BigInt(last) + 1n)).toBe(round.nextWindowStart);
    expect(named(events, "roundOpened")).toMatchObject([{ windowStart: BigInt(last), source: TEST_SOURCE }]);
  });

  test("the custodian appoints a source operator; only it changes the source", async () => {
    const events = await send(
      oracleIx.setFeedSourceOperator({ authority: admin.publicKey, feed, operator: watcher.publicKey }),
    );
    const [set] = named(events, "feedSourceOperatorSet");
    expect([set!.previous, set!.operator, set!.appointer].map((k) => k.toBase58())).toEqual([
      admin.publicKey.toBase58(),
      watcher.publicKey.toBase58(),
      admin.publicKey.toBase58(),
    ]);
    const notOperator = await fail(send(oracleIx.setFeedSource({ operator: admin.publicKey, feed, source: JACKSON })));
    expect(isProgramError(notOperator, "notSourceOperator")).toBe(true);

    const updated = await send(oracleIx.setFeedSource({ operator: watcher.publicKey, feed, source: JACKSON }), watcher);
    expect(named(updated, "feedSourceUpdated")).toEqual([{ feed, previous: TEST_SOURCE, source: JACKSON }]);
    expect((await getFeed()).source).toEqual(JACKSON);
    const unchanged = await fail(
      send(oracleIx.setFeedSource({ operator: watcher.publicKey, feed, source: JACKSON }), watcher),
    );
    expect(isProgramError(unchanged, "sourceUnchanged")).toBe(true);
  });

  test("an open round keeps its source until anyone syncs it, and only before its window starts", async () => {
    const round = oraclePda.round(feed, last);
    expect((await getRound(round)).source).toEqual(TEST_SOURCE);

    const anyone = Keypair.generate();
    chain.airdrop(anyone.publicKey, 1);
    const synced = await send(oracleIx.syncRoundSource({ feed, windowStart: BigInt(last) }), anyone);
    expect(named(synced, "roundSourceSynced")).toEqual([{ round, feed, previous: TEST_SOURCE, source: JACKSON }]);
    expect((await getRound(round)).source).toEqual(JACKSON);
    const inSync = await fail(send(oracleIx.syncRoundSource({ feed, windowStart: BigInt(last) })));
    expect(isProgramError(inSync, "roundSourceInSync")).toBe(true);

    // From the window start the round's source is fixed: verifiers may be reading it.
    await send(oracleIx.setFeedSource({ operator: watcher.publicKey, feed, source: TEST_SOURCE }), watcher);
    chain.setTime(last);
    const started = await fail(send(oracleIx.syncRoundSource({ feed, windowStart: BigInt(last) })));
    expect(isProgramError(started, "windowStarted")).toBe(true);
    expect((await getRound(round)).source).toEqual(JACKSON);
  });

  test("new hours start a new stats epoch: the history resets, rounds already open keep their epoch", async () => {
    await env.recordHistory(feed, (h) => (h === 9 ? [40n, 50n, 60n] : []));
    const before = await getFeed();
    expect([before.cleanRounds, before.histogram[9]!.samples]).toEqual([3n, 3]);

    const nineAndTen = NINE | (1 << 10);
    const events = await send(oracleIx.setFeedHours({ authority: admin.publicKey, feed, hours: nineAndTen }));
    expect(named(events, "feedHoursSet")).toEqual([{ feed, previous: NINE, hours: nineAndTen }]);
    expect(named(events, "feedStatsEpochStarted")).toEqual([{ feed, statsEpoch: 2 }]);
    const after = await getFeed();
    expect([after.hours, after.statsEpoch, after.cleanRounds, after.failures]).toEqual([nineAndTen, 2, 0n, 0n]);
    expect(after.histogram.every((h) => h.samples === 0 && h.failures === 0 && h.sum === 0n)).toBe(true);
    expect((await getRound(oraclePda.round(feed, last))).statsEpoch).toBe(1);

    const same = await fail(send(oracleIx.setFeedHours({ authority: admin.publicKey, feed, hours: nineAndTen })));
    expect(isProgramError(same, "hoursUnchanged")).toBe(true);
    const notCustodian = await fail(
      send(oracleIx.setFeedHours({ authority: watcher.publicKey, feed, hours: ALL_HOURS }), watcher),
    );
    expect(isProgramError(notCustodian, "notCustodian")).toBe(true);
  });
});

describe("a market on a round of an earlier stats epoch", async () => {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin } = env;
  const feed = await env.registerFeed({ name: "tokyo-yasukuni", specHash: SPEC });
  await env.setFeedRewarded(feed);
  const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];
  await env.recordHistory(feed, HISTORY);
  const openMarket = async (windowStart: number, marketId: bigint) =>
    chain.send(
      await openMarketTransaction({
        payer: admin.publicKey,
        feed,
        round: oraclePda.round(feed, windowStart),
        marketId,
        threshold: 45n,
      }),
      [admin],
    );

  test("is refused once the hours change, though the new epoch's history would price it", async () => {
    const old = T0 + 1_800;
    await env.openRound(feed, old);
    // Every hour but midnight: a new epoch, then the same history again in it.
    await chain.send(
      [await oracleIx.setFeedHours({ authority: admin.publicKey, feed, hours: ALL_HOURS & ~1 })],
      [admin],
    );
    await env.recordHistory(feed, HISTORY);
    const f: Feed = (await fetchOracleAccount(chain, "feed", feed))!;
    expect(f.statsEpoch).toBe(2);

    const refused = await fail(openMarket(old, 1n));
    expect(isProgramError(refused, "roundEpochNotCurrent")).toBe(true);
    expect((await chain.accounts([pmAmmPda.market(1n)]))[0]).toBeNull();

    // A round of the current epoch opens a market at the same threshold.
    const current = T0 + 2_400;
    await env.openRound(feed, current);
    await openMarket(current, 2n);
    expect((await chain.accounts([pmAmmPda.market(2n)]))[0]).not.toBeNull();
  });
});

describe("custody of a feed and its source operator", async () => {
  const env = await OracleEnv.create();
  const { chain, admin } = env;
  const creator = Keypair.generate();
  const watcher = Keypair.generate();
  for (const k of [creator, watcher]) chain.airdrop(k.publicKey, 1);
  const feed = oraclePda.feed("custody");
  const config = (await fetchOracleAccount(chain, "config", oraclePda.config()))!;
  const getFeed = async () => (await fetchOracleAccount(chain, "feed", feed))!;
  const setSource = async (source = JACKSON) =>
    chain.send([await oracleIx.setFeedSource({ operator: watcher.publicKey, feed, source })], [watcher]);

  test("feedCustodian and sourceOperatorCurrent agree with the oracle through vetting and re-appointment", async () => {
    await chain.send(
      [
        await oracleIx.registerFeed({
          creator: creator.publicKey,
          mint: env.mint,
          creatorToken: await env.fund(creator.publicKey, env.params.feedBond),
          name: "custody",
          tag: "custody",
          specHash: SPEC,
          specUri: "specs/test.json",
          cadenceSecs: 600,
          offsetSecs: 0,
          hours: ALL_HOURS,
          source: TEST_SOURCE,
          sourceOperator: watcher.publicKey,
        }),
      ],
      [creator],
    );
    // Unvetted: the creator is custodian and appointed the watcher, which may change the source.
    expect(feedCustodian(await getFeed(), config).toBase58()).toBe(creator.publicKey.toBase58());
    expect(sourceOperatorCurrent(await getFeed(), config)).toBe(true);
    await setSource();

    // Vetted: the config authority is custodian, and the creator's appointee is stale.
    await env.setFeedRewarded(feed);
    expect(feedCustodian(await getFeed(), config).toBase58()).toBe(admin.publicKey.toBase58());
    expect(sourceOperatorCurrent(await getFeed(), config)).toBe(false);
    expect(isProgramError(await fail(setSource(TEST_SOURCE)), "staleSourceOperator")).toBe(true);

    // The new custodian re-appoints it.
    await chain.send(
      [await oracleIx.setFeedSourceOperator({ authority: admin.publicKey, feed, operator: watcher.publicKey })],
      [admin],
    );
    expect(sourceOperatorCurrent(await getFeed(), config)).toBe(true);
    await setSource(TEST_SOURCE);
  });
});
