// The agent under faults and refusals: Verifier-account eligibility before reading and before committing, terminal
// versus transient send errors, step priority and independence, isolation of discovery, missing reads that are not
// decisions, closing an unrevealed commit, Readings that do not check against the spec, the conflict guard, the
// engine deadline and budget, and a failing engine call.

import {
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  ProgramError,
  RpcUnavailable,
} from "@parallax/chain";
import { evidenceRoot, fromHex, ReadingV2, toHex, type Reading } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { fixture } from "./fixtures";
import { agentFor, at, engineOf, FaultyChain, FEED, finalize, logs, pass, returns, round, W, world } from "./harness";

const state = (a: { store: { get(r: string): { state: string; note: string | null } | null } }, r: PublicKey) =>
  a.store.get(r.toBase58())!;

describe("eligibility from the Verifier account", () => {
  test("an unapproved verifier abstains before reading, with the reason", async () => {
    const w = await world(1, { verifier: { approve: false } });
    const engine = engineOf(returns(fixture().ok));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round)).toMatchObject({ state: "abstained" });
    expect(state(agent, w.round).note).toContain("not approved");
    expect(engine.jobs.length).toBe(0);
  });

  test("a stake below the commit floor abstains before reading", async () => {
    const w = await world(1, { verifier: { stake: 50_000_000n } });
    const engine = engineOf(returns(fixture().ok));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).note).toContain("below the commit floor");
    expect(engine.jobs.length).toBe(0);
  });

  test("re-checked before committing: revoked after reading, the commit is given up, not sent", async () => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    const chain = new FaultyChain(w.env.chain);
    const agent = agentFor(w, v, { engine: engineOf(returns(fixture().ok)), chain });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    await w.env.chain.send(
      [await oracleIx.revokeVerifier({ authority: w.env.admin.publicKey, verifier: v.verifier })],
      [w.env.admin],
    );
    at(w, W + 90);
    await pass(agent);
    expect(state(agent, w.round)).toMatchObject({ state: "missed" });
    expect(state(agent, w.round).note).toContain("revoked");
    expect(chain.sends.length).toBe(0);
  });
});

describe("send errors", () => {
  async function prepared(hooks: ConstructorParameters<typeof FaultyChain>[1]) {
    const w = await world(1);
    const chain = new FaultyChain(w.env.chain, hooks);
    const agent = agentFor(w, w.verifiers[0]!, {
      engine: engineOf(returns(fixture().ok)),
      chain,
      agent: { backoffSecs: 0 },
    });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    return { w, chain, agent };
  }

  test("a program error the oracle would repeat ends the step: given up, never retried", async () => {
    const { w, chain, agent } = await prepared({
      send: () => Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 6016, "roundFull", [])),
    });
    await pass(agent);
    await pass(agent);
    expect(state(agent, w.round)).toMatchObject({ state: "missed" });
    expect(state(agent, w.round).note).toContain("roundFull");
    expect(chain.sends.length).toBe(1);
  });

  test("a transient error backs off and the commit is retried until it lands", async () => {
    const { w, chain, agent } = await prepared({
      send: (n) => (n === 1 ? Promise.reject(new RpcUnavailable("down")) : null),
    });
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
    expect(chain.sends.length).toBe(2);
    // Every commit send is bounded by the end of the commit phase.
    expect(chain.deadlines).toEqual([Number((await round(w)).commitEnd), Number((await round(w)).commitEnd)]);
  });

  test("a commit refused for its phase is not terminal: the next read of the round decides", async () => {
    const { w, agent } = await prepared({
      send: (n) =>
        n === 1 ? Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 6012, "notCommitPhase", [])) : null,
    });
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
  });
});

describe("steps are independent", () => {
  /** Two overlapping rounds (60 s cadence): the first committed, the second read and prepared, both due at W+570. */
  async function overlapping(
    agentOptions: NonNullable<Parameters<typeof agentFor>[2]["agent"]>,
    hooks: ConstructorParameters<typeof FaultyChain>[1] = {},
  ) {
    const w = await world(1, { cadenceSecs: 60 });
    const second = await w.env.openRound(w.feed, W + 60);
    const chain = new FaultyChain(w.env.chain, hooks);
    const engine = engineOf(async (job) => ({ kind: "reading", reading: fixture(job.startMs / 1000).ok }));
    const agent = agentFor(w, w.verifiers[0]!, { engine, chain, agent: agentOptions });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    at(w, W + 130);
    await pass(agent);
    expect([state(agent, w.round).state, state(agent, second).state]).toEqual(["committed", "prepared"]);
    at(w, W + 570);
    return { w, second, chain, agent };
  }

  test("reveals are never held by the in-flight cap; commits wait for a slot", async () => {
    const { w, second } = await overlapping({});
    // The same verifier restarted with no slots for commits and closes.
    const capped = agentFor(w, w.verifiers[0]!, { engine: engineOf(returns(fixture().ok)), agent: { maxInFlight: 0 } });
    await pass(capped);
    expect([state(capped, w.round).state, state(capped, second).state]).toEqual(["revealed", "prepared"]);
  });

  test("a slow send for one round does not hold up another round's reveal", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { w, second, agent, chain } = await overlapping(
      {},
      {
        // The second round's commit waits on the gate (then fails transiently).
        send: (_, ixs) =>
          ixs.some((ix) => ix.keys.some((k) => k.pubkey.equals(oraclePda.round(oraclePda.feed(FEED), W + 60))))
            ? gate.then(() => Promise.reject(new RpcUnavailable("slow")))
            : null,
      },
    );
    await agent.tick();
    await Bun.sleep(50);
    expect(state(agent, w.round).state).toBe("revealed");
    expect(state(agent, second).state).toBe("prepared");
    release();
    await agent.idle();
    expect(chain.sends.length).toBe(3);
  });

  test("a failing discovery does not stop a due reveal", async () => {
    const config = oraclePda.config();
    let failConfig = false;
    const w = await world(1);
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) =>
        failConfig && a.some((x) => x.equals(config)) ? Promise.reject(new Error("config down")) : null,
    });
    const log = logs();
    const agent = agentFor(w, w.verifiers[0]!, { engine: engineOf(returns(fixture().ok)), chain, log });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    failConfig = true;
    at(w, Number((await round(w)).commitEnd));
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
    expect(log.lines.some((l) => l.startsWith("WARN") && l.includes("discovery failed"))).toBe(true);
  });
});

describe("a missing read is not a decision", () => {
  async function committedAtReveal(missing: (round: PublicKey, verifier: PublicKey) => PublicKey) {
    const w = await world(1);
    let hide: PublicKey | null = null;
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) =>
        hide && a.some((x) => x.equals(hide!))
          ? w.env.chain.accounts(a).then((infos) => infos.map((info, i) => (a[i]!.equals(hide!) ? null : info)))
          : null,
    });
    const log = logs();
    const agent = agentFor(w, w.verifiers[0]!, {
      engine: engineOf(returns(fixture().ok)),
      chain,
      log,
      agent: { backoffSecs: 0 },
    });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
    at(w, Number((await round(w)).commitEnd));
    hide = missing(w.round, w.verifiers[0]!.verifier);
    const sendsBefore = chain.sends.length;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
    expect(log.lines.some((l) => l.startsWith("ERROR") && l.includes("reads as missing"))).toBe(true);
    hide = null;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
    // The reveal send is bounded by the end of the reveal phase.
    expect(chain.deadlines.slice(sendsBefore)).toEqual([Number((await round(w)).revealEnd)]);
  }

  test("a round that reads as missing in its reveal phase is retried and alarmed", () =>
    committedAtReveal((round) => round));

  test("our recorded commit reading as missing is retried and alarmed, not given up", () =>
    committedAtReveal((round, verifier) => oraclePda.commit(round, verifier)));
});

test("an unrevealed commit is closed once the round settles, releasing its exposure", async () => {
  const w = await world(3);
  const [x, ...others] = w.verifiers;
  const agents = w.verifiers.map((v) => agentFor(w, v, { engine: engineOf(returns(fixture().ok)) }));
  const [ax, ...rest] = agents;
  at(w, W + 70);
  await pass(...agents);
  at(w, W + 90);
  await pass(...agents);
  at(w, Number((await round(w)).commitEnd));
  await pass(...rest); // x misses its reveal
  void others;
  await finalize(w);
  await pass(ax!);
  expect(state(ax!, w.round).state).toBe("unrevealed");
  await pass(ax!);
  expect(state(ax!, w.round).state).toBe("forfeited");
  const v = (await fetchOracleAccount(w.env.chain, "verifier", x!.verifier))!;
  expect([v.exposure, v.openCommits, v.slashes]).toEqual([0n, 0, 1n]);
});

describe("a Reading that does not check against the round's spec is never committed", () => {
  const ok = fixture().ok as Extract<Reading, { status: "ok" }>;
  const reroot = (segments: Reading["segments"]) =>
    toHex(evidenceRoot(segments.map((s) => ({ ...s, payloadHash: fromHex(s.payloadHash) }))));
  const cases: [string, Reading][] = [
    ["another spec hash", { ...ok, specHash: "00".repeat(32) }],
    ["another model", { ...ok, engine: { ...ok.engine, modelSha256: "11".repeat(32) } }],
    ["another ORT", { ...ok, engine: { ...ok.engine, ort: "1.30.0" } }],
    ["another stream than the round's", { ...ok, source: { platform: "youtube", id: "DoUOrTJbIu4" } }],
    [
      "segments not covering the tracking range",
      { ...ok, segments: ok.segments.slice(1), evidenceRoot: reroot(ok.segments.slice(1)) },
    ],
  ];
  test.each(cases)("%s", async (_, bad) => {
    ReadingV2.parse(bad); // schema-valid: only the spec check can refuse it
    const w = await world(1);
    const agent = agentFor(w, w.verifiers[0]!, { engine: engineOf(returns(bad)) });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("pending");
    at(w, Number((await round(w)).commitEnd) - 45);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("abstained");
    expect(
      await fetchOracleAccount(w.env.chain, "commit", oraclePda.commit(w.round, w.verifiers[0]!.verifier)),
    ).toBeNull();
  });
});

test("conflict guard: a commit by this verifier that the store did not make is never revealed", async () => {
  const w = await world(1);
  const v = w.verifiers[0]!;
  const chain = new FaultyChain(w.env.chain);
  const log = logs();
  const agent = agentFor(w, v, { engine: engineOf(returns(fixture().ok)), chain, log });
  at(w, W + 70);
  await pass(agent);
  at(w, W + 90);
  // Another process holding the same key commits first.
  await w.env.chain.send(
    [
      await oracleIx.commit({
        operator: v.authority.publicKey,
        verifier: v.verifier,
        round: w.round,
        commitment: new Uint8Array(32).fill(9),
      }),
    ],
    [v.authority],
  );
  await pass(agent);
  expect(state(agent, w.round).state).toBe("conflict");
  at(w, Number((await round(w)).commitEnd));
  await pass(agent);
  expect(chain.sends.length).toBe(0);
  expect(log.lines.some((l) => l.startsWith("ERROR") && l.includes("did not make"))).toBe(true);
});

describe("the engine's deadline", () => {
  test("ends commitMarginSecs before the commit deadline, and each read gets at most its own budget", async () => {
    const w = await world(1);
    const engine = engineOf(async () => ({ kind: "no-reading", exitCode: 75, detail: "not ready" }));
    const agent = agentFor(w, w.verifiers[0]!, { engine, agent: { readBudgetSecs: 10_000 } });
    at(w, W + 70);
    await pass(agent);
    const commitEnd = Number((await round(w)).commitEnd);
    const expected = Date.now() + (commitEnd - 45 - (W + 70)) * 1000;
    expect(Math.abs(engine.jobs[0]!.deadlineMs - expected)).toBeLessThan(1_500);

    const budgeted = agentFor(w, w.verifiers[0]!, { engine, agent: { readBudgetSecs: 10 } });
    await pass(budgeted);
    expect(Math.abs(engine.jobs.at(-1)!.deadlineMs - (Date.now() + 10_000))).toBeLessThan(1_500);
  });

  test("an engine call that throws is recorded and retried, never left unhandled", async () => {
    const w = await world(1);
    let calls = 0;
    const engine = engineOf(async () => {
      if (++calls === 1) throw new Error("spawn failed");
      return { kind: "reading", reading: fixture().ok };
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("pending");
    expect(agent.store.reads()[0]!.detail).toContain("spawn failed");
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
  });
});
