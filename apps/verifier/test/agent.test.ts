// The agent against the oracle's SBF build in LiteSVM, with a scripted engine: full rounds with three verifiers on
// one machine lock, the commitment policy (abstain on failures and engine errors, never commit without a committable
// Reading), spec refusal, and a crash at every step resuming from the chain and the store.

import {
  allDecoded,
  commitsOfRound,
  fetchOracleAccount,
  hourOfDay,
  isOperating,
  oracleIx,
  oraclePda,
  outcome,
} from "@parallax/chain";
import type { TestVerifier } from "@parallax/chain/testing";
import { formatSource, parseSource, toHex, verifySignedReading } from "@parallax/core";
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "../src/agent";
import { fixture, SPEC } from "./fixtures";
import {
  agentFor,
  at,
  CrashAfterSend,
  engineOf,
  FaultyChain,
  exits,
  FEED,
  finalize,
  logs,
  pass,
  returns,
  round,
  saltSource,
  W,
  world,
} from "./harness";

describe("three verifiers on one machine", async () => {
  const w = await world(3);
  const engines = w.verifiers.map(() => engineOf(returns(fixture().ok)));
  const agents = w.verifiers.map((v, i) => agentFor(w, v, { engine: engines[i]! }));

  test("discover the round and wait for its window to end", async () => {
    at(w, W - 100);
    await pass(...agents);
    for (const a of agents)
      expect(a.store.active().map((r) => [r.round, r.state])).toEqual([[w.round.toBase58(), "pending"]]);
    at(w, W + 64);
    await pass(...agents);
    expect(engines.every((e) => e.jobs.length === 0)).toBe(true);
  });

  test("read once each, then commit in the commit phase", async () => {
    at(w, W + 70);
    await pass(...agents);
    for (const a of agents) expect(a.store.get(w.round.toBase58())!.state).toBe("prepared");
    expect(engines.map((e) => e.jobs.length)).toEqual([1, 1, 1]);
    expect(engines[0]!.jobs[0]!.startMs).toBe(W * 1000);
    expect(engines[0]!.jobs[0]!.specPath).toEndWith(`${SPEC.hash}.json`);
    // The stream is the round's, read at read time.
    expect(formatSource(engines[0]!.jobs[0]!.source)).toBe(formatSource((await round(w)).source));

    at(w, W + 90);
    await pass(...agents);
    const commits = allDecoded(await commitsOfRound(w.env.chain, w.round));
    expect(commits.length).toBe(3);
    for (const [i, a] of agents.entries()) {
      const row = a.store.get(w.round.toBase58())!;
      expect(row.state).toBe("committed");
      const onChain = commits.find((c) => c.account.verifier.equals(w.verifiers[i]!.verifier))!;
      expect(toHex(onChain.account.commitment)).toBe(row.commitment!);
    }
  });

  test("reveal in the reveal phase and queue the signed Reading", async () => {
    at(w, Number((await round(w)).commitEnd));
    await pass(...agents);
    for (const [i, a] of agents.entries()) {
      expect(a.store.get(w.round.toBase58())!.state).toBe("revealed");
      const [entry] = a.store.outbox();
      expect(entry!.kind).toBe("revealed");
      const env = verifySignedReading(entry!.envelope);
      expect(env.verifier).toBe(w.verifiers[i]!.verifier.toBase58());
    }
  });

  test("after finalize, close their commits", async () => {
    await finalize(w);
    expect(outcome(await round(w))).toMatchObject({
      kind: "final",
      value: BigInt((fixture().ok as { value: number }).value),
    });
    await pass(...agents);
    for (const a of agents) expect(a.store.get(w.round.toBase58())!.state).toBe("settled");
    expect(await commitsOfRound(w.env.chain, w.round)).toEqual([]);
  });

  test("delete the archive once the round account is closed", async () => {
    const r = await round(w);
    const home = join(w.dir, w.verifiers[0]!.verifier.toBase58());
    expect(existsSync(join(home, "archive", w.round.toBase58()))).toBe(true);
    at(w, Number(r.settledAt) + r.roundRetentionSecs);
    await w.env.chain.send([await oracleIx.closeRound({ round: w.round, payer: r.payer })], [w.env.admin]);
    await pass(...agents);
    expect(existsSync(join(home, "archive", w.round.toBase58()))).toBe(false);
    expect(agents[0]!.store.get(w.round.toBase58())!.archived).toBe(false);
  });
});

describe("commitment policy: abstain rather than commit without a committable Reading", () => {
  test.each([
    ["feed_down", returns(fixture().feedDown), true],
    ["missing_segments", returns(fixture().missing), true],
    ["engine exit 75", exits(75), false],
    ["engine exit 78", exits(78), false],
  ] as const)("%s until the deadline: abstain, never commit", async (_, script, observed) => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    const engine = engineOf(script);
    const log = logs();
    // Discovery once, so every further read is a retry launched by a pass.
    const agent = agentFor(w, v, { engine, log, agent: { discoverEverySecs: 1_000_000 } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 200);
    await pass(agent);
    expect(engine.jobs.length).toBe(2);
    expect(agent.store.get(w.round.toBase58())!.state).toBe("pending");
    const r = await round(w);
    at(w, Number(r.commitEnd) - 45);
    await pass(agent);
    expect(agent.store.get(w.round.toBase58())!.state).toBe("abstained");
    expect(engine.jobs.length).toBe(2);
    expect(await fetchOracleAccount(w.env.chain, "commit", oraclePda.commit(w.round, v.verifier))).toBeNull();
    expect(log.lines.filter((l) => l.startsWith("ERROR")).join("\n")).toContain("1 consecutive abstention on tokyo");
    // A failure Reading is published as a signed, uncommitted observation.
    const outbox = agent.store.outbox();
    expect(outbox.map((e) => e.kind)).toEqual(observed ? ["observation"] : []);
    if (observed) verifySignedReading(outbox[0]!.envelope);
  });

  test("a failure first and an ok Reading later commits the ok one", async () => {
    const w = await world(1);
    const results = [fixture().feedDown, fixture().ok];
    const engine = engineOf(async () => ({ kind: "reading", reading: results.shift()! }));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    await pass(agent);
    const row = agent.store.get(w.round.toBase58())!;
    expect(row.state).toBe("prepared");
    expect(row.reading!.status).toBe("ok");
  });

  test("a spec whose bytes do not hash to the round's spec hash is refused without reading", async () => {
    const w = await world(1);
    writeFileSync(join(w.specs, `${SPEC.hash}.json`), SPEC.bytes.slice(0, -1));
    const engine = engineOf(returns(fixture().ok));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    const row = agent.store.get(w.round.toBase58())!;
    expect(row.state).toBe("abstained");
    expect(row.note).toContain("refusing the spec");
    expect(engine.jobs.length).toBe(0);
  });

  test("a Reading for another window is not committed", async () => {
    const w = await world(1);
    const engine = engineOf(returns(fixture(W + 600).ok));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    expect(agent.store.get(w.round.toBase58())!.state).toBe("pending");
    expect(agent.store.reads()[0]!.detail).toContain("does not check");
  });
});

describe("a crash at any step resumes from the chain and the store", () => {
  /**
   * Runs the round with verifier X (crashing as `crash` says) and a helper verifier Y for quorum; after the crash, X
   * restarts as a new process (new Agent, store reopened from its file).
   */
  async function scenario(crash: "reading" | "prepared" | { afterSend: number }) {
    const w = await world(2);
    const [x, y] = w.verifiers as [TestVerifier, TestVerifier];
    const salts = saltSource();
    const helper = agentFor(w, y, { engine: engineOf(returns(fixture().ok)), lock: join(w.dir, "y.lock") });
    const okEngine = engineOf(returns(fixture().ok));

    let first: Agent;
    let crashing: CrashAfterSend | null = null;
    if (crash === "reading") {
      // The process dies mid-read: the engine never returns, and the dead process's lock goes with it.
      first = agentFor(w, x, { engine: engineOf(() => new Promise(() => {})), salts, lock: join(w.dir, "dead.lock") });
    } else if (crash === "prepared") first = agentFor(w, x, { engine: okEngine, salts });
    else {
      crashing = new CrashAfterSend(w.env.chain, crash.afterSend);
      first = agentFor(w, x, { engine: okEngine, salts, chain: crashing });
    }
    const restarted = () => agentFor(w, x, { engine: okEngine, salts });

    let agent = first;
    const steps: (() => Promise<void>)[] = [
      async () => at(w, W + 70),
      async () => at(w, W + 90),
      async () => at(w, Number((await round(w)).commitEnd)),
      async () => finalize(w),
    ];
    let saltAfterPrepare: string | null = null;
    for (const [i, step] of steps.entries()) {
      await step();
      if (crash === "reading" && i === 0) {
        await agent.tick(); // starts the read that never ends
        agent = restarted();
      }
      await pass(agent, helper);
      saltAfterPrepare ??= agent.store.get(w.round.toBase58())!.salt;
      if (crash === "prepared" && i === 0) agent = restarted();
      if (crashing && crashing.sends >= crashing.n && agent === first) {
        // The process restarts within the same phase (a supervisor restarts it in seconds).
        agent = restarted();
        await pass(agent);
      }
    }
    await pass(agent);
    return { w, x, agent, salts, saltAfterPrepare };
  }

  test.each([
    ["mid-read (no Reading stored)", "reading" as const],
    ["after storing the Reading, before committing", "prepared" as const],
    ["after the commit landed, before recording it", { afterSend: 1 }],
    ["after the reveal landed, before recording it", { afterSend: 2 }],
    ["after closing the commit, before recording it", { afterSend: 3 }],
  ])("%s", async (_, crash) => {
    const { w, x, agent, salts, saltAfterPrepare } = await scenario(crash);
    const row = agent.store.get(w.round.toBase58())!;
    expect(row.state).toBe("settled");
    // One salt for the round, generated once, and the one the reveal opened.
    expect(salts.given).toEqual([row.salt!]);
    expect(row.salt).toBe(saltAfterPrepare);
    expect(agent.store.outbox().filter((e) => e.kind === "revealed").length).toBe(1);
    const r = await round(w);
    expect(outcome(r).kind).toBe("final");
    expect(r.revealCount).toBe(2);
    expect(await fetchOracleAccount(w.env.chain, "commit", oraclePda.commit(w.round, x.verifier))).toBeNull();
  });
});

describe("the stream is the round's, read at read time", () => {
  test("a round whose source moves between discovery and read is read, and checked, with the new source", async () => {
    const w = await world(1);
    const rotated = parseSource("youtube:DoUOrTJbIu4");
    // The engine reads whatever stream it is told to.
    const engine = engineOf(async (job) => ({ kind: "reading", reading: { ...fixture().ok, source: job.source } }));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W - 100);
    await pass(agent);
    expect(agent.store.get(w.round.toBase58())!.state).toBe("pending");
    // The stream rotates before the window: the feed's source operator moves it, and the round is synced to it.
    await w.env.chain.send(
      [
        await oracleIx.setFeedSource({ operator: w.env.admin.publicKey, feed: w.feed, source: rotated }),
        await oracleIx.syncRoundSource({ feed: w.feed, windowStart: BigInt(W) }),
      ],
      [w.env.admin],
    );
    expect(formatSource((await round(w)).source)).toBe("youtube:DoUOrTJbIu4");
    at(w, W + 70);
    await pass(agent);
    expect(engine.jobs.map((j) => formatSource(j.source))).toEqual(["youtube:DoUOrTJbIu4"]);
    const row = agent.store.get(w.round.toBase58())!;
    expect(row.state).toBe("prepared");
    expect(row.reading!.source).toEqual(rotated);
    expect(agent.store.reads(w.round.toBase58()).map((r) => [r.source, r.status])).toEqual([
      ["youtube:DoUOrTJbIu4", "ok"],
    ]);
  });
});

describe("operating hours", () => {
  test("discovery looks only at operating windows: none outside the feed's hours is waited for or read", async () => {
    // The feed operates in W's UTC hour (23:00Z) only, every 25 min: discovery at W + 100 spans W and W + 25 min
    // (00:02Z, outside the hours).
    const hours = 1 << hourOfDay(W);
    const w = await world(1, { hours, cadenceSecs: 1500 });
    const asked: string[] = [];
    const chain = new FaultyChain(w.env.chain, {
      accounts: (addresses) => {
        asked.push(...addresses.map((a) => a.toBase58()));
        return null;
      },
    });
    const engine = engineOf(returns(fixture().ok));
    const agent = agentFor(w, w.verifiers[0]!, { engine, chain });
    at(w, W + 100);
    await pass(agent);
    const feed = (await fetchOracleAccount(w.env.chain, "feed", w.feed))!;
    const cadence = BigInt(feed.cadenceSecs);
    // Every window of the feed's cadence from discovery's horizon to one cadence ahead, and which of them operate.
    const all: bigint[] = [];
    for (let t = BigInt(W) - 20n * cadence; t <= BigInt(W) + cadence; t += cadence) all.push(t);
    const pda = (t: bigint) => oraclePda.round(w.feed, t).toBase58();
    const operating = all.filter((t) => isOperating(hours, t));
    expect(operating).toContain(BigInt(W));
    expect(isOperating(hours, BigInt(W) + cadence)).toBe(false);
    expect(all.some((t) => !isOperating(hours, t) && asked.includes(pda(t)))).toBe(false);
    expect(asked).toContain(pda(BigInt(W)));
    expect(agent.store.active().map((r) => r.round)).toEqual([w.round.toBase58()]);
  });
});
