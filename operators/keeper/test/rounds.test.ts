// The keeper's round duties against the oracle's SBF build in LiteSVM: opening on the cadence within the lead,
// backfilling windows nobody opened (NotOpened) inside the open horizon, finalizing, closing commits and rounds. Every
// lifecycle runs twice: with one keeper process, and with a fresh process (same key and status file) before every
// tick, which is a restart in every state.

import { fetchOracleAccount, oracleIx, oraclePda, outcome, retainedUntil, type SendOptions } from "@parallax/chain";
import { T0, overrideChain } from "@parallax/chain/testing";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Status } from "../src/status";
import { commitsOf, FEED, harness, liveWindows, round, verify, type Harness } from "./helpers";

const CADENCE = 600;
const LEAD = 7200; // TEST_PARAMS.maxOpenLeadSecs
const HOUR = 3600;
const OPEN_HORIZON = 6 * HOUR;
const windowsAhead = (now: number, lead = LEAD) =>
  Array.from({ length: lead / CADENCE }, (_, i) => Math.floor(now / CADENCE) * CADENCE + (i + 1) * CADENCE);
/** Windows that started in (now - span, now]. */
const windowsBehind = (now: number, span: number) =>
  Array.from(
    { length: span / CADENCE },
    (_, i) => Math.floor(now / CADENCE) * CADENCE - (span / CADENCE - 1 - i) * CADENCE,
  );

for (const mode of ["one process", "restarted before every tick"] as const) {
  describe(`round lifecycle (${mode})`, async () => {
    const h = await harness();
    const { env } = h;
    const process = h.keeper();
    const tick = async () => {
      const result = await (mode === "one process" ? process : h.keeper()).tick();
      expect(result.failed).toBe(0);
      return result;
    };
    const verifiers = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
    const w1 = T0 + CADENCE;

    test("opens every window up to max_open_lead ahead, then the one that started, then nothing", async () => {
      const first = await tick();
      expect(await liveWindows(h)).toEqual(windowsAhead(T0));
      // The feed registered at T0, so its window at T0 has started. A late open waits until a round shows its rent.
      expect(first.alerts.map((a) => a.kind)).toEqual(["lateOpensDeferred"]);
      const second = await tick();
      expect(second.actions).toMatchObject([
        { kind: "openRound", why: "late", windowStart: BigInt(T0), deadline: null },
      ]);
      expect(outcome((await round(h, T0))!)).toEqual({ kind: "failed", reason: "notOpened" });
      const third = await tick();
      expect([third.actions, third.alerts]).toEqual([[], []]);
    });

    test("finalizes a round once its reveal phase is over", async () => {
      await verify(h, verifiers, w1, [57n, 58n, 57n]);
      const r = (await round(h, w1))!;
      env.chain.setTime(Number(r.revealEnd) - 1);
      expect((await tick()).actions.filter((a) => a.kind === "finalize")).toEqual([]);
      env.chain.setTime(Number(r.revealEnd));
      await tick();
      expect(outcome((await round(h, w1))!)).toMatchObject({ kind: "final", value: 57n });
      expect(outcome((await round(h, w1 + CADENCE))!).kind).toBe("pending");
      expect((await liveWindows(h)).at(-1)).toBe(windowsAhead(Number(r.revealEnd)).at(-1)!);
    });

    test("leaves commits to their verifiers for the grace period, then closes them", async () => {
      const r = (await round(h, w1))!;
      env.chain.setTime(Number(r.settledAt) + h.config.commitCloseGraceSecs - 1);
      await tick();
      expect((await commitsOf(h, w1)).length).toBe(3);
      env.chain.setTime(Number(r.settledAt) + h.config.commitCloseGraceSecs);
      const before = await env.chain.accounts(verifiers.map((v) => v.authority.publicKey));
      await tick();
      expect(await commitsOf(h, w1)).toEqual([]);
      const after = await env.chain.accounts(verifiers.map((v) => v.authority.publicKey));
      // The commits' rent went back to the verifiers that paid it.
      after.forEach((a, i) => expect(a!.lamports).toBeGreaterThan(before[i]!.lamports));
      const vs = await Promise.all(verifiers.map((v) => fetchOracleAccount(env.chain, "verifier", v.verifier)));
      for (const v of vs) expect([v!.exposure, v!.agreements]).toEqual([0n, 1n]);
    });

    test("closes the round once retention is over, returning its rent to the keeper", async () => {
      const r = (await round(h, w1))!;
      env.chain.setTime(Number(retainedUntil(r)) - 1);
      await tick();
      expect(await round(h, w1)).not.toBeNull();
      env.chain.setTime(Number(retainedUntil(r)));
      const [rent] = await env.chain.accounts([oraclePda.round(h.feed, w1)]);
      const [before] = await env.chain.accounts([h.payer.publicKey]);
      const result = await tick();
      expect(await round(h, w1)).toBeNull();
      const [after] = await env.chain.accounts([h.payer.publicKey]);
      // Rent back, minus this tick's fees and the rent of the rounds it opened.
      const opened = result.actions.filter((a) => a.kind === "openRound").length;
      const closed = result.actions.filter((a) => a.kind === "closeRound").length;
      const fees = 5000 * result.actions.length;
      expect(after!.lamports - before!.lamports).toBe(rent!.lamports * (closed - opened) - fees);
    });

    test("back after three hours: opens the lead, then the windows it missed late, at most lateOpensPerTick a tick", async () => {
      const now = (await env.chain.now()) + 3 * HOUR;
      env.chain.setTime(now);
      const lateCounts: number[] = [];
      for (;;) {
        const result = await tick();
        for (const a of result.actions)
          if (a.kind === "openRound") {
            expect(Number(a.windowStart) - now).toBeLessThanOrEqual(LEAD);
            expect(a.why).toBe(Number(a.windowStart) <= now ? "late" : "cadence");
          }
        const late = result.actions.filter((a) => a.kind === "openRound" && a.why === "late").length;
        if (late === 0) break;
        lateCounts.push(late);
      }
      expect(lateCounts.length).toBeGreaterThan(1);
      for (const n of lateCounts) expect(n).toBeLessThanOrEqual(h.config.lateOpensPerTick);
      const live = await liveWindows(h);
      expect(live.filter((w) => w > now)).toEqual(windowsAhead(now));
      for (const w of windowsBehind(now, 3 * HOUR)) {
        expect(live).toContain(w);
        const r = (await round(h, w))!;
        // Opened before the keeper left, or now: either way settled or pending, never missing.
        if (r.payer.equals(h.payer.publicKey) && w > now - 3 * HOUR + LEAD)
          expect(outcome(r)).toEqual({ kind: "failed", reason: "notOpened" });
      }
    });

    test("keeps its counters across restarts", async () => {
      const status = JSON.parse(readFileSync(h.config.statusPath, "utf8")) as Status;
      const counts = status.counts[FEED]!;
      expect(counts.closeCommit).toBe(3);
      expect(counts.closeRound).toBeGreaterThanOrEqual(1);
      expect(counts.openRoundLate).toBeGreaterThan(0);
      // Every round it opened is either still there or closed by it.
      expect(counts.openRound! + counts.openRoundLate! - counts.closeRound!).toBe((await liveWindows(h)).length);
      expect(status.feeds[0]).toMatchObject({ name: FEED, exists: true, status: "active" });
      expect(status.alerts).toEqual([]);
    });
  });
}

describe("the open horizon", async () => {
  test("back after eight hours: only the windows of the last six hours are opened late, oldest first", async () => {
    const h = await harness({ config: { roundLeadSecs: 600, lateOpensPerTick: 100 } });
    await h.keeper().tick();
    const now = T0 + 8 * HOUR;
    h.env.chain.setTime(now);
    const { actions, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    const late = actions.flatMap((a) => (a.kind === "openRound" && a.why === "late" ? [Number(a.windowStart)] : []));
    expect(late).toEqual(windowsBehind(now, OPEN_HORIZON));
    const live = await liveWindows(h);
    expect(live.filter((w) => w > T0 + 600 && w <= now - OPEN_HORIZON)).toEqual([]);
  });

  test("upcoming windows are sent with their window start as deadline, earliest first", async () => {
    const h = await harness();
    const sent: { options: SendOptions | undefined }[] = [];
    const recording = overrideChain(h.env.chain, {
      send: (ixs, signers, options) => {
        sent.push({ options });
        return h.env.chain.send(ixs, signers);
      },
    });
    const { actions } = await h.keeper(recording).tick();
    const starts = actions.flatMap((a) =>
      a.kind === "openRound" && a.why === "cadence" ? [Number(a.windowStart)] : [],
    );
    expect(starts).toEqual(windowsAhead(T0));
    expect(sent.map((s) => s.options?.deadline)).toEqual(starts);
    // Next tick, the T0 window (started) is opened late, without a deadline.
    sent.length = 0;
    await h.keeper(recording).tick();
    expect(sent.map((s) => s.options?.deadline)).toEqual([undefined]);
  });
});

describe("late opens and the SOL reserve", () => {
  test("late opens stop where the wallet would fall below the reserve after them", async () => {
    const h = await harness({ config: { roundLeadSecs: 600, lateOpensPerTick: 100 } });
    const { env } = h;
    await h.keeper().tick();
    const [rentInfo] = await env.chain.accounts([oraclePda.round(h.feed, T0 + CADENCE)]);
    const rent = BigInt(rentInfo!.lamports);
    const fee = 5_000n;
    env.chain.setTime(T0 + 3 * HOUR);
    // Leave the wallet the reserve and about five rounds' worth: less than the missed windows need.
    const [wallet] = await env.chain.accounts([h.payer.publicKey]);
    const keep = h.config.reserveSol + (rent + fee) * 5n;
    const drain = BigInt(wallet!.lamports) - keep - fee; // the transfer pays its own fee
    const sink = (await import("@solana/web3.js")).Keypair.generate();
    await env.chain.send(
      [
        (await import("@solana/web3.js")).SystemProgram.transfer({
          fromPubkey: h.payer.publicKey,
          toPubkey: sink.publicKey,
          lamports: drain,
        }),
      ],
      [h.payer],
    );
    const { actions, alerts, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "openRound" && a.why === "cadence").length).toBe(1);
    const late = actions.filter((a) => a.kind === "openRound" && a.why === "late").length;
    expect(late).toBeGreaterThan(0);
    expect(late).toBeLessThan(18); // three hours of windows were missing
    expect(alerts.map((a) => a.kind)).toContain("lateOpensDeferred");
    // The reserve is intact after the tick, and one more late round would have broken it.
    const [after] = await env.chain.accounts([h.payer.publicKey]);
    expect(BigInt(after!.lamports)).toBeGreaterThanOrEqual(h.config.reserveSol);
    expect(BigInt(after!.lamports) - rent - fee).toBeLessThan(h.config.reserveSol);
  });
});

describe("penalties and scope", async () => {
  const h = await harness({ config: { roundLeadSecs: 1800 } });
  const { env } = h;
  const keeper = h.keeper();
  const tick = async () => {
    const result = await keeper.tick();
    expect(result.failed).toBe(0);
    return result;
  };

  test("roundLeadSecs below max_open_lead bounds how far ahead rounds open", async () => {
    await tick();
    expect(await liveWindows(h)).toEqual(windowsAhead(T0, 1800));
  });

  test("an unrevealed commit is closed after the grace period and penalized", async () => {
    const [silent, a, b] = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
    const w = T0 + CADENCE;
    await verify(h, [silent], w, [57n], { reveal: false });
    await verify(h, [a, b], w, [57n, 57n]);
    const r = (await round(h, w))!;
    env.chain.setTime(Number(r.revealEnd));
    await tick();
    const settled = (await round(h, w))!;
    env.chain.setTime(Number(settled.settledAt) + h.config.commitCloseGraceSecs);
    await tick();
    expect(await commitsOf(h, w)).toEqual([]);
    const v = (await fetchOracleAccount(env.chain, "verifier", silent.verifier))!;
    expect([v.slashes, v.exposure]).toEqual([1n, 0n]);
  });

  test("rounds of a feed it does not serve and did not pay for are left alone", async () => {
    const other = await env.registerFeed({ name: "elsewhere", specHash: new Uint8Array(32).fill(1) });
    const now = await env.chain.now();
    const w = Math.floor(now / CADENCE) * CADENCE + CADENCE;
    await env.openRound(other, w);
    const r = (await fetchOracleAccount(env.chain, "round", oraclePda.round(other, w)))!;
    env.chain.setTime(Number(r.revealEnd));
    const { actions } = await tick();
    expect(actions.filter((a) => "feed" in a && a.feed.equals(other))).toEqual([]);
    expect(outcome((await fetchOracleAccount(env.chain, "round", oraclePda.round(other, w)))!).kind).toBe("pending");
  });

  test("a round stuck settling is alerted on", async () => {
    // A round of the served feed whose reveals the snapshot never shows: finalize cannot be planned.
    const now = await env.chain.now();
    const pending = (await liveWindows(h)).filter((w) => w > now);
    const w = pending[0]!;
    const r = (await round(h, w))!;
    const [v] = [await env.addVerifier()];
    await verify(h, [v], w, [57n]);
    env.chain.setTime(Number(r.revealEnd) + h.config.alerts.stuckSettlingSecs + 1);
    const hiding = overrideChain(env.chain, {
      programAccounts: async (p, f) => {
        const found = await env.chain.programAccounts(p, f);
        // Every commit of this round is invisible.
        return f.some((x) => "memcmp" in x && x.memcmp.bytes === oraclePda.round(h.feed, w).toBase58()) ? [] : found;
      },
    });
    const { actions, alerts } = await h.keeper(hiding).tick();
    expect(actions.filter((a) => a.kind === "finalize" && a.windowStart === BigInt(w))).toEqual([]);
    expect(alerts.filter((a) => a.kind === "stuckRound").length).toBe(1);
  });
});

describe("feeds that stop being served or active", async () => {
  test("its own rounds are still closed after the keeper stops serving the feed, returning the rent", async () => {
    const h = await harness({ config: { roundLeadSecs: 600 } });
    await h.keeper().tick();
    await h.keeper().tick(); // the T0 window, late
    const w = T0 + CADENCE;
    h.config.feeds.length = 0;
    h.config.feeds.push("not-registered");
    const r = (await round(h, w))!;
    h.env.chain.setTime(Number(r.revealEnd));
    await h.keeper().tick(); // finalize (NoQuorum): the keeper paid for it
    const settled = (await round(h, w))!;
    expect(outcome(settled).kind).toBe("failed");
    h.env.chain.setTime(Number(retainedUntil(settled)));
    // Both rounds it paid for (T0's, opened late on the second tick, and w's) are past retention.
    const own = [oraclePda.round(h.feed, T0), oraclePda.round(h.feed, w)];
    const [before, ...rents] = await h.env.chain.accounts([h.payer.publicKey, ...own]);
    const { actions, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    expect(actions.map((a) => a.kind)).toEqual(["closeRound", "closeRound"]);
    expect(await h.env.chain.accounts(own)).toEqual([null, null]);
    const [after] = await h.env.chain.accounts([h.payer.publicKey]);
    expect(after!.lamports - before!.lamports).toBe(rents.reduce((n, r) => n + r!.lamports, 0) - 2 * 5000);
  });

  test("a retired feed gets no new rounds", async () => {
    const h = await harness();
    const { env } = h;
    const destination = await env.fund(env.admin.publicKey, 0n);
    await env.chain.send(
      [await oracleIx.retireFeed({ authority: env.admin.publicKey, mint: env.mint, feed: h.feed, destination })],
      [env.admin],
    );
    const { actions, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    expect(actions.filter((a) => a.kind === "openRound")).toEqual([]);
  });
});

describe("operating hours", () => {
  // A night feed: windows starting in UTC hours 22, 23 and 0 operate, so its operating time wraps past midnight.
  const NIGHT = (1 << 22) | (1 << 23) | (1 << 0);
  const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute) / 1000;
  const every = (from: number, to: number) =>
    Array.from({ length: (to - from) / CADENCE + 1 }, (_, i) => from + i * CADENCE);

  test("rounds open only on operating windows, and the backfill after an outage covers only those, across midnight", async () => {
    const h = await harness({ hours: NIGHT, now: at(4, 21), config: { lateOpensPerTick: 100 } });
    const { env } = h;
    // 21:30: the lead reaches 23:30 (included); 21:40 and 21:50 are outside the hours.
    env.chain.setTime(at(4, 21, 30));
    const first = await h.keeper().tick();
    expect(first.failed).toBe(0);
    expect(await liveWindows(h)).toEqual(every(at(4, 22), at(4, 23, 30)));
    // Away until 02:30: 23:40 to 00:50 started without a round (operating, still creatable); 01:00 to 02:30 started
    // outside the hours, and nothing operates within the lead (until 04:30).
    const now = at(5, 2, 30);
    env.chain.setTime(now);
    const back = await h.keeper().tick();
    expect(back.failed).toBe(0);
    const late = back.actions.flatMap((a) =>
      a.kind === "openRound" && a.why === "late" ? [Number(a.windowStart)] : [],
    );
    expect(late).toEqual(every(at(4, 23, 40), at(5, 0, 50)));
    expect(back.actions.filter((a) => a.kind === "openRound" && a.why !== "late")).toEqual([]);
    for (const w of late) expect(outcome((await round(h, w))!)).toEqual({ kind: "failed", reason: "notOpened" });
    expect(await liveWindows(h)).toEqual(every(at(4, 22), at(5, 0, 50)));
    // Nothing else to open: the off-hours windows are not failures waiting to be backfilled.
    const after = await h.keeper().tick();
    expect(after.actions.filter((a) => a.kind === "openRound")).toEqual([]);
    expect(after.alerts.map((a) => a.kind)).not.toContain("lateOpensDeferred");
    // The next operating window opens once it is within the lead: 22:00, from 20:00.
    env.chain.setTime(at(5, 20));
    const evening = await h.keeper().tick();
    const opened = evening.actions.flatMap((a) => (a.kind === "openRound" ? [[a.why, Number(a.windowStart)]] : []));
    expect(opened).toEqual([["cadence", at(5, 22)]]);
  });
});

export type { Harness };
