// The keeper's source-sync duty against the oracle's SBF build in LiteSVM: after a feed's source changes, every round
// the oracle would sync (pending, window not started, the feed's current spec, another source) is synced, several per
// transaction, before anything else the tick sends; a round whose window started out of sync is alerted on; rounds of
// an earlier spec are left alone (the oracle refuses them).

import { formatSource, parseSource, type SourceLocator } from "@parallax/core";
import { oracleIx, oraclePda, SYNC_ROUNDS_PER_TX, type SendOptions } from "@parallax/chain";
import { overrideChain, T0, TEST_SOURCE } from "@parallax/chain/testing";
import { describe, expect, test } from "bun:test";
import { harness, liveWindows, round, type Harness } from "./helpers";

const CADENCE = 300;
const LEAD = 7200; // TEST_PARAMS.maxOpenLeadSecs
const MOVED = parseSource("youtube:3MUS7A8OTXo");
const sourceOf = async (h: Harness, w: number) => formatSource((await round(h, w))!.source);

describe("syncing rounds to their feed's source", async () => {
  // A 5-minute cadence: the lead holds more rounds than one sync transaction takes.
  const h = await harness({ cadenceSecs: CADENCE });
  const { env } = h;
  const sent: SendOptions[] = [];
  const recording = overrideChain(env.chain, {
    send: (ixs, signers, options) => {
      sent.push(options ?? {});
      return env.chain.send(ixs, signers, options);
    },
  });
  const keeper = h.keeper(recording);
  await keeper.tick();
  const upcoming = Array.from({ length: LEAD / CADENCE }, (_, i) => T0 + (i + 1) * CADENCE);
  const setSource = async (source: SourceLocator) =>
    env.chain.send(
      [await oracleIx.setFeedSource({ operator: env.admin.publicKey, feed: h.feed, source })],
      [env.admin],
    );

  test("every pending round not yet started is synced, a full batch per transaction, before anything else", async () => {
    expect(await liveWindows(h)).toEqual(upcoming);
    await setSource(MOVED);
    // The first window has just started: its round keeps the source it has.
    env.chain.setTime(T0 + CADENCE + 1);
    sent.length = 0;
    const { actions, alerts, failed } = await keeper.tick();
    expect(failed).toBe(0);
    const toSync = upcoming.slice(1).map(BigInt);
    const syncs = actions.filter((a) => a.kind === "syncRoundSource");
    expect(syncs.map((a) => a.windowStarts)).toEqual([
      toSync.slice(0, SYNC_ROUNDS_PER_TX),
      toSync.slice(SYNC_ROUNDS_PER_TX),
    ]);
    expect(actions.slice(0, syncs.length)).toEqual(syncs);
    // Each transaction is due by its earliest window.
    expect(sent.slice(0, syncs.length).map((o) => o.deadline)).toEqual(syncs.map((a) => Number(a.windowStarts[0])));
    for (const w of upcoming.slice(1)) expect(await sourceOf(h, w)).toBe(formatSource(MOVED));
    expect(await sourceOf(h, upcoming[0]!)).toBe(formatSource(TEST_SOURCE));
    expect(alerts.filter((a) => a.kind === "unsyncedRound").map((a) => a.message)).toEqual([
      expect.stringContaining(oraclePda.round(h.feed, upcoming[0]!).toBase58()),
    ]);
    // The window the lead now reaches opens on the feed's new source.
    const opened = actions.flatMap((a) =>
      a.kind === "openRound" && a.why === "cadence" ? [Number(a.windowStart)] : [],
    );
    expect(opened).toEqual([T0 + CADENCE + LEAD]);
    expect(await sourceOf(h, T0 + CADENCE + LEAD)).toBe(formatSource(MOVED));
  });

  test("once in sync, nothing more is sent for it", async () => {
    const { actions, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "syncRoundSource")).toEqual([]);
  });

  test("rounds of an earlier spec are not synced (the oracle refuses them)", async () => {
    await env.chain.send(
      [
        await oracleIx.updateFeedSpec({
          authority: env.admin.publicKey,
          feed: h.feed,
          specHash: new Uint8Array(32).fill(0x5e),
          specUri: "specs/next.json",
        }),
      ],
      [env.admin],
    );
    await setSource(TEST_SOURCE);
    const { actions, failed } = await keeper.tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "syncRoundSource")).toEqual([]);
    const refused = await env.chain
      .send([await oracleIx.syncRoundSource({ feed: h.feed, windowStart: BigInt(upcoming.at(-1)!) })], [env.admin])
      .catch((e) => e);
    expect((refused as { errorName?: string }).errorName).toBe("roundSpecOutdated");
  });
});

describe("a round whose window starts before the next tick", async () => {
  const h = await harness({ cadenceSecs: CADENCE });
  const { env } = h;
  await h.keeper().tick();
  const upcoming = Array.from({ length: LEAD / CADENCE }, (_, i) => T0 + (i + 1) * CADENCE);

  test("is synced alone, so its landing late cannot revert the syncs of later rounds", async () => {
    await env.chain.send(
      [await oracleIx.setFeedSource({ operator: env.admin.publicKey, feed: h.feed, source: MOVED })],
      [env.admin],
    );
    // The first window starts within the next tick plus the margin; the second does not.
    const [first, second] = [upcoming[0]!, upcoming[1]!];
    const now = first - h.config.tickSecs - h.config.syncAloneMarginSecs + 1;
    expect(second - now).toBeGreaterThan(h.config.tickSecs + h.config.syncAloneMarginSecs);
    env.chain.setTime(now);
    // The first transaction the tick sends lands only once the first window has started (the deadline missed).
    let sends = 0;
    const late = overrideChain(env.chain, {
      send: (ixs, signers, options) => {
        if (sends++ > 0) return env.chain.send(ixs, signers, options);
        env.chain.setTime(first + 1);
        return env.chain.send(ixs, signers);
      },
    });
    const { actions, failed } = await h.keeper(late).tick();
    const syncs = actions.filter((a) => a.kind === "syncRoundSource");
    expect(syncs[0]!.windowStarts).toEqual([BigInt(first)]);
    expect(syncs.slice(1).flatMap((a) => a.windowStarts)).toEqual(upcoming.slice(1).map(BigInt));
    expect(failed).toBe(1);
    // The late round kept its source; every later one was synced.
    expect(await sourceOf(h, first)).toBe(formatSource(TEST_SOURCE));
    for (const w of upcoming.slice(1)) expect(await sourceOf(h, w)).toBe(formatSource(MOVED));
  });
});

describe("a feed whose source keeps changing", async () => {
  const h = await harness({ config: { alerts: { sourceChangesMax: 2, sourceChangesWindowSecs: 3600 } } });
  const { env } = h;
  const setSource = async (source: SourceLocator) =>
    env.chain.send(
      [await oracleIx.setFeedSource({ operator: env.admin.publicKey, feed: h.feed, source })],
      [env.admin],
    );
  // A fresh process every tick: the record of changes lives in the status file.
  const tick = async () => (await h.keeper().tick()).alerts.filter((a) => a.kind === "sourceChurn");
  const recentChanges = async () => JSON.parse(await Bun.file(h.config.statusPath).text()).feeds[0].recentSourceChanges;

  test("is alerted on past the declared number of changes within the declared window, across restarts", async () => {
    expect(await tick()).toEqual([]); // the source as first seen
    for (const [i, source] of [MOVED, TEST_SOURCE].entries()) {
      await setSource(source);
      env.chain.setTime(T0 + 60 * (i + 1));
      expect(await tick()).toEqual([]);
    }
    expect(await recentChanges()).toBe(2);
    await setSource(MOVED);
    env.chain.setTime(T0 + 180);
    expect(await tick()).toEqual([
      expect.objectContaining({ message: expect.stringContaining("changed 3 times within 3600 s") }),
    ]);
    expect(await recentChanges()).toBe(3);
    // An hour after the first change was seen, it has left the window.
    env.chain.setTime(T0 + 60 + 3600);
    expect(await tick()).toEqual([]);
    expect(await recentChanges()).toBe(2);
  });
});
