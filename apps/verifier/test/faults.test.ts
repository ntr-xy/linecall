// The agent against lagging endpoints, sends that end at their deadline, refusals that may or may not repeat, a slow
// discovery, and the eligibility and housekeeping rules the other suites do not pin.

import {
  commitsOfRound,
  DeadlineReached,
  fetchConfig,
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  ProgramError,
} from "@parallax/chain";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "../src/agent";
import { fixture } from "./fixtures";
import {
  agentFor,
  at,
  engineOf,
  FaultyChain,
  FEED,
  finalize,
  logs,
  pass,
  returns,
  round,
  W,
  world,
  type World,
} from "./harness";

const state = (a: Agent, r: PublicKey) => a.store.get(r.toBase58())!;
const okEngine = () => engineOf(returns(fixture().ok));

/** Rewrites what `accounts` returns: hide some addresses, or serve a stale Clock sysvar. */
function lagging(w: World, view: { hide?: PublicKey[] | undefined; clockSecs?: number | undefined }) {
  return (a: readonly PublicKey[]) =>
    w.env.chain.accounts(a).then((infos) =>
      infos.map((info, i) => {
        const key = a[i]!;
        if (view.hide?.some((h) => h.equals(key))) return null;
        if (view.clockSecs !== undefined && info && key.equals(SYSVAR_CLOCK_PUBKEY)) {
          const data = Buffer.from(info.data);
          data.writeBigInt64LE(BigInt(view.clockSecs), 32);
          return { ...info, data };
        }
        return info;
      }),
    );
}

describe("a lagging endpoint never decides a round", () => {
  test("a commit that lands at the end of the phase, unseen on one read, is still revealed (P2)", async () => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    const commitPda = oraclePda.commit(w.round, v.verifier);
    const view: { hide?: PublicKey[] | undefined } = {};
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) => (view.hide ? lagging(w, view)(a) : null),
      // The commit lands, but the send reaches its deadline before seeing the confirmation.
      send: (n, ixs) =>
        n === 1
          ? (w.env.chain
              .send(ixs, [v.authority])
              .then((sig) => Promise.reject(new DeadlineReached(sig))) as Promise<never>)
          : null,
    });
    const log = logs();
    const agent = agentFor(w, v, { engine: okEngine(), chain, log, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    const r = await round(w);
    at(w, Number(r.commitEnd) - 1);
    await pass(agent);
    expect(state(agent, w.round)).toMatchObject({ state: "prepared" });
    const sentSig = state(agent, w.round).commitSig;
    expect(sentSig).not.toBeNull();
    at(w, Number(r.commitEnd) + 2);
    view.hide = [commitPda]; // lagging reads in the reveal phase
    await pass(agent);
    await pass(agent);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    // Logged once, not on every pass.
    expect(log.lines.filter((l) => l.includes("is not seen yet")).length).toBe(1);
    view.hide = undefined;
    await pass(agent);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
    // The signature of the send that reached its deadline is the commit's, recorded through to the end.
    expect(state(agent, w.round).commitSig).toBe(sentSig);
    expect((await fetchOracleAccount(w.env.chain, "commit", commitPda))!.reveal).not.toBeNull();
  });

  test("the phase comes from the snapshot's own clock, not local time: a stale snapshot is not past the phase", async () => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    const view: { hide?: PublicKey[] | undefined; clockSecs?: number | undefined } = {};
    const chain = new FaultyChain(w.env.chain, { accounts: (a) => (view.clockSecs ? lagging(w, view)(a) : null) });
    const log = logs();
    const agent = agentFor(w, v, { engine: okEngine(), chain, log, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    const r = await round(w);
    // Local (chain-estimated) time is past the commit phase, but the endpoint's snapshot is still inside it, and its
    // state does not show our commit yet: an alarm and a retry, not a decision.
    at(w, Number(r.commitEnd) + 1);
    view.clockSecs = Number(r.commitEnd) - 5;
    view.hide = [oraclePda.commit(w.round, v.verifier)];
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
    expect(log.lines.some((l) => l.startsWith("ERROR") && l.includes("our recorded commit reads as missing"))).toBe(
      true,
    );
    view.clockSecs = undefined;
    view.hide = undefined;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
  });

  test("a stale snapshot inside the commit phase does not give up a commit, though local time is past the round", async () => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    const view: { clockSecs?: number | undefined } = {};
    const chain = new FaultyChain(w.env.chain, { accounts: (a) => (view.clockSecs ? lagging(w, view)(a) : null) });
    const agent = agentFor(w, v, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    const r = await round(w);
    at(w, Number(r.revealEnd) + 10);
    view.clockSecs = Number(r.commitEnd) - 5;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    view.clockSecs = undefined;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("missed");
  });

  test("a commit sent at the deadline that landed but was closed before it was seen is labelled by its signature", async () => {
    const w = await world(3);
    const [x, ...others] = w.verifiers;
    const commitPda = oraclePda.commit(w.round, x!.verifier);
    let hide = false;
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) => (hide ? lagging(w, { hide: [commitPda] })(a) : null),
      send: (n, ixs) =>
        n === 1
          ? (w.env.chain
              .send(ixs, [x!.authority])
              .then((sig) => Promise.reject(new DeadlineReached(sig))) as Promise<never>)
          : null,
    });
    const ax = agentFor(w, x!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    const rest = others.map((v) => agentFor(w, v, { engine: okEngine() }));
    at(w, W + 70);
    await pass(ax, ...rest);
    at(w, W + 90);
    await pass(ax, ...rest);
    hide = true; // x never sees its commit
    at(w, Number((await round(w)).commitEnd));
    await pass(ax, ...rest);
    await finalize(w);
    // Someone else closes x's unrevealed commit after settlement.
    const { mint } = await fetchConfig(w.env.chain);
    await w.env.chain.send(
      [await oracleIx.closeCommit({ mint, round: w.round, verifier: x!.verifier, payer: x!.authority.publicKey })],
      [w.env.admin],
    );
    await pass(ax);
    expect(state(ax, w.round).state).not.toBe("missed");
    await pass(ax);
    await pass(ax);
    expect(state(ax, w.round).state).toBe("forfeited");
  });

  test("a reveal sent at the deadline that landed, its commit since closed, is labelled revealed", async () => {
    const w = await world(2);
    const [x, y] = w.verifiers as [(typeof w.verifiers)[0], (typeof w.verifiers)[0]];
    const commitPda = oraclePda.commit(w.round, x.verifier);
    let hide = false;
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) => (hide ? lagging(w, { hide: [commitPda] })(a) : null),
      send: (n, ixs) =>
        n === 2
          ? (w.env.chain
              .send(ixs, [x.authority])
              .then((sig) => Promise.reject(new DeadlineReached(sig))) as Promise<never>)
          : null,
    });
    const ax = agentFor(w, x, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    const ay = agentFor(w, y, { engine: okEngine() });
    at(w, W + 70);
    await pass(ax, ay);
    at(w, W + 90);
    await pass(ax, ay);
    at(w, Number((await round(w)).commitEnd));
    hide = true;
    await pass(ay);
    // x's reveal lands, but x does not see it: the reveal-phase read shows no commit.
    hide = false;
    await pass(ax);
    expect(state(ax, w.round).state).toBe("committed");
    expect(state(ax, w.round).revealSig).not.toBeNull();
    hide = true;
    await finalize(w);
    const { mint } = await fetchConfig(w.env.chain);
    await w.env.chain.send(
      [await oracleIx.closeCommit({ mint, round: w.round, verifier: x.verifier, payer: x.authority.publicKey })],
      [w.env.admin],
    );
    hide = false;
    await pass(ax);
    expect(state(ax, w.round).state).toBe("revealed");
  });
});

describe("which refusals end a step", () => {
  async function atCommit(reject: (n: number) => Promise<never> | null, backoffSecs = 0) {
    const w = await world(1);
    const chain = new FaultyChain(w.env.chain, { send: (n) => reject(n) });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    return { w, chain, agent };
  }

  test.each([
    ["verifierInactive (stake may be topped up)", new ProgramError(ORACLE_PROGRAM_ID, 0, 6017, "verifierInactive", [])],
    ["an Anchor framework error", new ProgramError(ORACLE_PROGRAM_ID, 0, 3012, "accountNotInitialized", [])],
    ["an unnamed oracle code", new ProgramError(ORACLE_PROGRAM_ID, 0, 9999, undefined, [])],
    ["a failure no log attributes (P4)", new ProgramError(null, 0, 0, undefined, [])],
    [
      "the system program's 'already in use'",
      new ProgramError(new PublicKey("11111111111111111111111111111111"), 0, 0, undefined, []),
    ],
  ])("at commit, %s is retried", async (_, error) => {
    const { w, agent } = await atCommit((n) => (n === 1 ? Promise.reject(error) : null));
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
  });

  test("at reveal, a lagging simulator's accountNotInitialized is retried, not given up (P3)", async () => {
    const w = await world(1);
    const chain = new FaultyChain(w.env.chain, {
      send: (n) =>
        n === 2 ? Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 3012, "accountNotInitialized", [])) : null,
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    at(w, Number((await round(w)).commitEnd));
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
  });

  test.each(["notRevealPhase", "alreadyRevealed", "notCommitPhase"])(
    "at reveal, %s (a lagging node's simulation) is retried, not given up",
    async (name) => {
      const w = await world(1);
      const chain = new FaultyChain(w.env.chain, {
        send: (n) => (n === 2 ? Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 6013, name, [])) : null),
      });
      const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
      at(w, W + 70);
      await pass(agent);
      at(w, W + 90);
      await pass(agent);
      at(w, Number((await round(w)).commitEnd));
      await pass(agent);
      expect(state(agent, w.round).state).toBe("committed");
      await pass(agent);
      expect(state(agent, w.round).state).toBe("revealed");
    },
  );

  test("a recorded reveal signature never overrides a commit that shows no reveal", async () => {
    const w = await world(1);
    const fake = Keypair.generate().publicKey.toBase58() + "1111111111111111111111111111111111111111";
    const chain = new FaultyChain(w.env.chain, {
      // The reveal "reaches its deadline" without landing, and the lookup (wrongly) answers that it landed.
      send: (n) => (n === 2 ? Promise.reject(new DeadlineReached(fake)) : null),
      signatureLanded: () => Promise.resolve(true),
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    at(w, Number((await round(w)).commitEnd));
    await pass(agent);
    expect(state(agent, w.round).revealSig).toBe(fake);
    await finalize(w);
    await pass(agent);
    // Our commit is still there and shows no reveal: that is authoritative.
    expect(state(agent, w.round).state).not.toBe("revealed");
  });

  test.each(["commitmentMismatch", "statusNotCommittable", "valueWithoutOk", "unknownStatus", "notOperator"])(
    "at reveal, %s ends the step",
    async (name) => {
      const w = await world(1);
      const chain = new FaultyChain(w.env.chain, {
        send: (n) => (n === 2 ? Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 6000, name, [])) : null),
      });
      const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
      at(w, W + 70);
      await pass(agent);
      at(w, W + 90);
      await pass(agent);
      at(w, Number((await round(w)).commitEnd));
      await pass(agent);
      await pass(agent);
      expect(state(agent, w.round)).toMatchObject({ state: "unrevealed" });
      expect(chain.sends.length).toBe(2);
    },
  );

  test("a refusal's name ends the step only when the logs attribute it to the oracle", async () => {
    const { w, agent } = await atCommit((n) =>
      n === 1 ? Promise.reject(new ProgramError(null, 0, 6009, "notOperator", [])) : null,
    );
    await pass(agent);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed");
  });

  test.each(["notOperator", "verifierNotApproved", "roundFull"])("at commit, %s ends the step", async (name) => {
    const { w, chain, agent } = await atCommit(() =>
      Promise.reject(new ProgramError(ORACLE_PROGRAM_ID, 0, 6000, name, [])),
    );
    await pass(agent);
    await pass(agent);
    expect(state(agent, w.round)).toMatchObject({ state: "missed" });
    expect(chain.sends.length).toBe(1);
  });

  test("a retried step waits out its backoff", async () => {
    const { w, chain, agent } = await atCommit(
      (n) => (n === 1 ? Promise.reject(new ProgramError(null, 0, 0, undefined, [])) : null),
      1_000,
    );
    await pass(agent);
    await pass(agent);
    expect(chain.sends.length).toBe(1);
    expect(state(agent, w.round).state).toBe("prepared");
  });
});

describe("closing", () => {
  test("a commit is not closed while its round is unsettled", async () => {
    const w = await world(1);
    const chain = new FaultyChain(w.env.chain);
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    at(w, Number((await round(w)).commitEnd));
    await pass(agent);
    expect(state(agent, w.round).state).toBe("revealed");
    at(w, Number((await round(w)).revealEnd) + 30);
    await pass(agent);
    expect(chain.sends.length).toBe(2); // commit and reveal only: the round is not finalized
    expect(state(agent, w.round).state).toBe("revealed");
  });

  test("with one slot, a due commit goes before a due close", async () => {
    const w = await world(2);
    const later = await w.env.openRound(w.feed, W + 600);
    const engine = () => engineOf(async (job) => ({ kind: "reading", reading: fixture(job.startMs / 1000).ok }));
    const [x, y] = w.verifiers.map((v, i) =>
      agentFor(w, v, { engine: engine(), agent: i === 0 ? { maxInFlight: 1 } : {} }),
    );
    at(w, W + 70);
    await pass(x!, y!);
    at(w, W + 90);
    await pass(x!, y!);
    at(w, Number((await round(w)).commitEnd));
    await pass(x!, y!);
    at(w, W + 665);
    await pass(x!);
    expect(state(x!, later).state).toBe("prepared");
    await finalize(w); // the first round settles at its reveal end (W + 690)
    at(w, W + 700);
    await pass(x!);
    expect([state(x!, later).state, state(x!, w.round).state]).toEqual(["committed", "revealed"]);
    await pass(x!);
    expect(state(x!, w.round).state).toBe("settled");
  });
});

describe("eligibility details", () => {
  test("stake exactly at the commit floor commits; the floor counts the exposure of open commits", async () => {
    const w = await world(1, { cadenceSecs: 60, verifier: { stake: 55_000_000n } });
    const second = await w.env.openRound(w.feed, W + 60);
    const engine = engineOf(async (job) => ({ kind: "reading", reading: fixture(job.startMs / 1000).ok }));
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("committed"); // stake 55 = min 50 + exposure 0 + penalty 5
    at(w, W + 130);
    await pass(agent);
    expect(state(agent, second)).toMatchObject({ state: "abstained" }); // 55 < 50 + 5 + 5
    expect(state(agent, second).note).toContain("below the commit floor");
  });

  test("a verifier operated by another key abstains", async () => {
    const w = await world(1, { verifier: { operator: Keypair.generate().publicKey } });
    const engine = okEngine();
    const agent = agentFor(w, w.verifiers[0]!, { engine });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).note).toContain("operator is");
    expect(engine.jobs.length).toBe(0);
  });

  test("a Verifier account that reads as missing is a read fault: retried, not a decision", async () => {
    const w = await world(1);
    const v = w.verifiers[0]!;
    let hide = true;
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) => (hide ? lagging(w, { hide: [v.verifier] })(a) : null),
    });
    const agent = agentFor(w, v, { engine: okEngine(), chain });
    at(w, W + 70);
    await pass(agent);
    expect(state(agent, w.round).state).toBe("pending");
    hide = false;
    await pass(agent);
    expect(state(agent, w.round).state).toBe("prepared");
  });
});

describe("discovery", () => {
  test("a slow discovery does not hold up a reveal that falls due meanwhile (P1)", async () => {
    const w = await world(1);
    const config = oraclePda.config();
    let release = () => {};
    let slow = false;
    const gate = new Promise<void>((r) => (release = r));
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) =>
        slow && a.length === 1 && a[0]!.equals(config) ? gate.then(() => w.env.chain.accounts(a)) : null,
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { backoffSecs: 0 } });
    at(w, W + 70);
    await pass(agent);
    at(w, W + 90);
    await pass(agent);
    slow = true;
    at(w, Number((await round(w)).commitEnd) + 1);
    await agent.tick(); // discovery starts and hangs
    await Bun.sleep(50);
    await agent.tick();
    await Bun.sleep(50);
    expect(state(agent, w.round).state).toBe("revealed");
    release();
    await agent.idle();
  });

  test("one feed failing does not stop the others", async () => {
    const w = await world(1);
    const boom = oraclePda.feed("boom");
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) => (a.some((x) => x.equals(boom)) ? Promise.reject(new Error("boom")) : null),
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain, agent: { feeds: ["boom", FEED] } });
    at(w, W - 100);
    await pass(agent);
    expect(agent.store.get(w.round.toBase58())?.state).toBe("pending");
  });

  test("a round whose commit deadline is within the margin is not taken on", async () => {
    const w = await world(1);
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine() });
    at(w, Number((await round(w)).commitEnd) - 30);
    await pass(agent);
    expect(agent.store.get(w.round.toBase58())).toBeNull();
  });
});

describe("archive cleanup", () => {
  async function settled() {
    const w = await world(2);
    const agents = w.verifiers.map((v) => agentFor(w, v, { engine: okEngine() }));
    at(w, W + 70);
    await pass(...agents);
    at(w, W + 90);
    await pass(...agents);
    at(w, Number((await round(w)).commitEnd));
    await pass(...agents);
    await finalize(w);
    await pass(...agents);
    expect(agents.map((a) => state(a, w.round).state)).toEqual(["settled", "settled"]);
    const archive = join(w.dir, w.verifiers[0]!.verifier.toBase58(), "archive", w.round.toBase58());
    expect(existsSync(archive)).toBe(true);
    return { w, archive };
  }

  test("an archive is kept while its round account exists, even past the retention horizon", async () => {
    const { w, archive } = await settled();
    const r = await round(w);
    at(w, Number(r.settledAt) + 2 * r.roundRetentionSecs);
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine() });
    await pass(agent);
    expect(existsSync(archive)).toBe(true);
  });

  test("cleanup runs in the background, and never twice at once", async () => {
    const { w, archive } = await settled();
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let cleanupReads = 0;
    const chain = new FaultyChain(w.env.chain, {
      accounts: (a) =>
        a.length === 1 && a[0]!.equals(w.round) ? (cleanupReads++, gate.then(() => w.env.chain.accounts(a))) : null,
    });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain });
    const r = await round(w);
    at(w, Number(r.windowStart) + r.roundRetentionSecs + 60);
    const within = (p: Promise<void>) =>
      Promise.race([p.then(() => "returned"), Bun.sleep(1_000).then(() => "blocked")]);
    expect(await within(agent.tick())).toBe("returned");
    expect(await within(agent.tick())).toBe("returned");
    expect(cleanupReads).toBe(1);
    release();
    await agent.idle();
    expect(existsSync(archive)).toBe(true); // the round account still exists
  });

  test("a round account reading as missing before the retention horizon does not delete the archive", async () => {
    const { w, archive } = await settled();
    const chain = new FaultyChain(w.env.chain, { accounts: lagging(w, { hide: [w.round] }) });
    const agent = agentFor(w, w.verifiers[0]!, { engine: okEngine(), chain });
    at(w, W + 3_600);
    await pass(agent);
    expect(existsSync(archive)).toBe(true);
  });
});

void commitsOfRound;
