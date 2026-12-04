// The agent against the oracle's SBF build in LiteSVM, with a scripted engine: full rounds with three verifiers on
// one machine lock, the commitment policy (abstain on failures and engine errors, never commit without a committable
// Reading), spec refusal, and a crash at every step resuming from the chain and the store.

import {
  commitsOfRound,
  fetchConfig,
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  outcome,
  type Chain,
} from "@parallax/chain";
import { OracleEnv, type TestVerifier } from "@parallax/chain/testing";
import { fromHex, toHex, verifySignedReading, type Reading } from "@parallax/core";
import type { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent";
import type { EngineOutcome, ReadJob, ReadingEngine } from "../src/engine";
import { MachineLock } from "../src/lock";
import type { Logger } from "../src/log";
import { Store } from "../src/store";
import { fixture, SPEC, specsDir, VECTOR_WINDOW } from "./fixtures";

const W = VECTOR_WINDOW;
const FEED = "tokyo";

type Script = (job: ReadJob) => Promise<EngineOutcome>;
const engineOf = (script: Script): ReadingEngine & { jobs: ReadJob[] } => {
  const jobs: ReadJob[] = [];
  return {
    jobs,
    read: (job) => {
      jobs.push(job);
      // The engine archives the segments it used.
      mkdirSync(job.saveDir, { recursive: true });
      writeFileSync(join(job.saveDir, "segment.ts"), "x");
      return script(job);
    },
  };
};
const returns =
  (r: Reading): Script =>
  async () => ({ kind: "reading", reading: r });
const exits =
  (code: number): Script =>
  async () => ({ kind: "no-reading", exitCode: code, detail: "not ready" });

type Logs = { lines: string[]; logger: Logger };
function logs(): Logs {
  const lines: string[] = [];
  const at = (level: string) => (m: string) => void lines.push(`${level} ${m}`);
  return { lines, logger: { info: at("INFO"), warn: at("WARN"), error: at("ERROR") } };
}

/** Records every salt handed out. */
function saltSource() {
  const given: string[] = [];
  return {
    given,
    next: () => {
      const s = crypto.getRandomValues(new Uint8Array(32));
      given.push(toHex(s));
      return s;
    },
  };
}

class Crash extends Error {}

/** A Chain whose `n`-th send lands and then "crashes" the process before the agent can record it. */
class CrashAfterSend implements Chain {
  sends = 0;
  constructor(
    readonly inner: Chain,
    readonly n: number,
  ) {}
  accounts: Chain["accounts"] = (a) => this.inner.accounts(a);
  programAccounts: Chain["programAccounts"] = (p, f) => this.inner.programAccounts(p, f);
  now: Chain["now"] = () => this.inner.now();
  send: Chain["send"] = async (ixs, signers) => {
    const sig = await this.inner.send(ixs, signers);
    if (++this.sends === this.n) throw new Crash("crashed after the transaction landed");
    return sig;
  };
}

type World = { env: OracleEnv; feed: PublicKey; round: PublicKey; specs: string; dir: string };

async function world(verifierCount: number): Promise<World & { verifiers: TestVerifier[] }> {
  const env = await OracleEnv.create({ now: W - 1_200 });
  const feed = await env.registerFeed({
    name: FEED,
    specHash: fromHex(SPEC.hash),
    cadenceSecs: 600,
    offsetSecs: W % 600,
  });
  const verifiers: TestVerifier[] = [];
  for (let i = 0; i < verifierCount; i++) verifiers.push(await env.addVerifier());
  const round = await env.openRound(feed, W);
  return { env, feed, round, specs: specsDir(), dir: mkdtempSync(join(tmpdir(), "verifier-agent-")), verifiers };
}

function agentFor(
  w: World,
  v: TestVerifier,
  o: { engine: ReadingEngine; chain?: Chain; salts?: ReturnType<typeof saltSource>; log?: Logs; lock?: string },
) {
  const home = join(w.dir, v.verifier.toBase58());
  mkdirSync(home, { recursive: true });
  return new Agent({
    chain: o.chain ?? w.env.chain,
    store: new Store(join(home, "verifier.sqlite")),
    engine: o.engine,
    lock: new MachineLock(o.lock ?? join(w.dir, "engine.lock"), 5),
    operator: v.authority,
    verifier: v.verifier,
    feeds: [FEED],
    specsDir: w.specs,
    archiveDir: join(home, "archive"),
    log: (o.log ?? logs()).logger,
    retryDelaySecs: 0,
    discoverEverySecs: 0,
    cleanupEverySecs: 0,
    settleCheckSecs: 0,
    ...(o.salts ? { randomSalt: o.salts.next } : {}),
  });
}

/** One pass, letting a read it starts finish. */
async function pass(...agents: Agent[]) {
  for (const a of agents) {
    await a.tick();
    await a.idle();
  }
}

const at = (w: World, t: number) => w.env.chain.setTime(t);
const round = async (w: World) => (await fetchOracleAccount(w.env.chain, "round", w.round))!;

async function finalize(w: World) {
  const r = await round(w);
  at(w, Number(r.revealEnd));
  const { mint } = await fetchConfig(w.env.chain);
  const revealed = (await commitsOfRound(w.env.chain, w.round)).filter((c) => c.commit.reveal).map((c) => c.address);
  await w.env.chain.send(
    [await oracleIx.finalize({ mint, feed: w.feed, round: w.round, revealedCommits: revealed })],
    [w.env.admin],
  );
}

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

    at(w, W + 90);
    await pass(...agents);
    const commits = await commitsOfRound(w.env.chain, w.round);
    expect(commits.length).toBe(3);
    for (const [i, a] of agents.entries()) {
      const row = a.store.get(w.round.toBase58())!;
      expect(row.state).toBe("committed");
      const onChain = commits.find((c) => c.commit.verifier.equals(w.verifiers[i]!.verifier))!;
      expect(toHex(onChain.commit.commitment)).toBe(row.commitment!);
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
    const agent = agentFor(w, v, { engine, log });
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
