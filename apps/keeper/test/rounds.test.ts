// The keeper's round duties against the oracle's SBF build in LiteSVM: opening on the cadence within the lead,
// finalizing, closing commits and rounds, and the horizons. Every lifecycle runs twice: with one keeper process, and
// with a fresh process (same key and status file) before every tick, which is a restart in every state.

import { fetchOracleAccount, oraclePda, outcome, retainedUntil } from "@parallax/chain";
import { T0 } from "@parallax/chain/testing";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Status } from "../src/status";
import { commitsOf, FEED, harness, liveWindows, round, verify, type Harness } from "./helpers";

const CADENCE = 600;
const LEAD = 7200; // TEST_PARAMS.maxOpenLeadSecs
const windowsAhead = (now: number, lead = LEAD) =>
  Array.from({ length: lead / CADENCE }, (_, i) => Math.floor(now / CADENCE) * CADENCE + (i + 1) * CADENCE);

for (const mode of ["one process", "restarted before every tick"] as const) {
  describe(`round lifecycle (${mode})`, async () => {
    const h = await harness();
    const { env } = h;
    const process = h.keeper();
    const tick = () => (mode === "one process" ? process : h.keeper()).tick();
    const verifiers = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
    const w1 = T0 + CADENCE;

    test("opens every window up to max_open_lead ahead, and nothing on a second tick", async () => {
      await tick();
      expect(await liveWindows(h)).toEqual(windowsAhead(T0));
      const again = await tick();
      expect(again.actions).toEqual([]);
    });

    test("finalizes a round once its reveal phase is over", async () => {
      await verify(h, verifiers, w1, [57n, 58n, 57n]);
      const r = (await round(h, w1))!;
      env.chain.setTime(Number(r.revealEnd) - 1);
      expect((await tick()).actions.filter((a) => a.kind === "finalize")).toEqual([]);
      env.chain.setTime(Number(r.revealEnd));
      await tick();
      expect(outcome((await round(h, w1))!)).toMatchObject({ kind: "final", value: 57n });
      // The windows that passed without verifiers settle too (NoQuorum), and the lead keeps moving.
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
      const fees = 5000 * result.actions.length;
      expect(after!.lamports - before!.lamports).toBe(rent!.lamports * (1 - opened) - fees);
    });

    test("never opens a window that has started, nor one beyond max_open_lead", async () => {
      const now = (await env.chain.now()) + 3 * 3600; // the keeper was away for three hours
      env.chain.setTime(now);
      const result = await tick();
      for (const a of result.actions.filter((a) => a.kind === "openRound"))
        if (a.kind === "openRound") {
          expect(Number(a.windowStart)).toBeGreaterThan(now);
          expect(Number(a.windowStart) - now).toBeLessThanOrEqual(LEAD);
        }
      const live = await liveWindows(h);
      expect(live.filter((w) => w > now)).toEqual(windowsAhead(now));
      // The three hours it missed have no rounds.
      expect(live.filter((w) => w > now - 3 * 3600 + LEAD && w <= now)).toEqual([]);
    });

    test("keeps its counters across restarts", async () => {
      const status = JSON.parse(readFileSync(h.config.statusPath, "utf8")) as Status;
      const counts = status.counts[FEED]!;
      expect(counts.closeCommit).toBe(3);
      expect(counts.closeRound).toBeGreaterThanOrEqual(1);
      // Every round it opened is either still there or closed by it.
      expect(counts.openRound! - counts.closeRound!).toBe((await liveWindows(h)).length);
      expect(status.feeds[0]).toMatchObject({ name: FEED, exists: true, status: "active" });
      expect(status.alerts).toEqual([]);
    });
  });
}

describe("penalties and scope", async () => {
  const h = await harness({ config: { roundLeadSecs: 1800 } });
  const { env } = h;
  const keeper = h.keeper();

  test("roundLeadSecs below max_open_lead bounds how far ahead rounds open", async () => {
    await keeper.tick();
    expect(await liveWindows(h)).toEqual(windowsAhead(T0, 1800));
  });

  test("an unrevealed commit is closed after the grace period and penalized", async () => {
    const [silent, a, b] = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
    const w = T0 + CADENCE;
    await verify(h, [silent], w, [57n], { reveal: false });
    await verify(h, [a, b], w, [57n, 57n]);
    const r = (await round(h, w))!;
    env.chain.setTime(Number(r.revealEnd));
    await keeper.tick();
    const settled = (await round(h, w))!;
    env.chain.setTime(Number(settled.settledAt) + h.config.commitCloseGraceSecs);
    await keeper.tick();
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
    const { actions } = await keeper.tick();
    expect(actions.filter((a) => "feed" in a && a.feed.equals(other))).toEqual([]);
    expect(outcome((await fetchOracleAccount(env.chain, "round", oraclePda.round(other, w)))!).kind).toBe("pending");
  });
});

export type { Harness };
