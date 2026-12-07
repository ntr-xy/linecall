// Shared test harness: a world (oracle in LiteSVM, a feed, verifiers, a round), scripted engines, agents, and
// Chain wrappers that inject faults.

import { allDecoded, commitsOfRound, fetchConfig, fetchOracleAccount, oracleIx, type Chain } from "@parallax/chain";
import { OracleEnv, type TestVerifier } from "@parallax/chain/testing";
import { fromHex, toHex, type Reading } from "@parallax/core";
import type { PublicKey } from "@solana/web3.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentOptions } from "../src/agent";
import type { EngineOutcome, ReadJob, ReadingEngine } from "../src/engine";
import { MachineLock } from "../src/lock";
import type { Logger } from "../src/log";
import { Store } from "../src/store";
import { SPEC, specsDir, VECTOR_WINDOW } from "./fixtures";

export const W = VECTOR_WINDOW;
export const FEED = "tokyo";

export type Script = (job: ReadJob) => Promise<EngineOutcome>;
export const engineOf = (script: Script): ReadingEngine & { jobs: ReadJob[] } => {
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
export const returns =
  (r: Reading): Script =>
  async () => ({ kind: "reading", reading: r });
export const exits =
  (code: number): Script =>
  async () => ({ kind: "no-reading", exitCode: code, detail: "not ready" });

export type Logs = { lines: string[]; logger: Logger };
export function logs(): Logs {
  const lines: string[] = [];
  const at = (level: string) => (m: string) => void lines.push(`${level} ${m}`);
  return { lines, logger: { info: at("INFO"), warn: at("WARN"), error: at("ERROR") } };
}

/** Records every salt handed out. */
export function saltSource() {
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

export class Crash extends Error {}

/** A Chain whose `n`-th send lands and then "crashes" the process before the agent can record it. */
export class CrashAfterSend implements Chain {
  sends = 0;
  constructor(
    readonly inner: Chain,
    readonly n: number,
  ) {}
  accounts: Chain["accounts"] = (a) => this.inner.accounts(a);
  accountHeads: Chain["accountHeads"] = (a, n) => this.inner.accountHeads(a, n);
  programAccounts: Chain["programAccounts"] = (p, f) => this.inner.programAccounts(p, f);
  now: Chain["now"] = () => this.inner.now();
  signatureLanded: Chain["signatureLanded"] = (s) => this.inner.signatureLanded(s);
  send: Chain["send"] = async (ixs, signers, options) => {
    const sig = await this.inner.send(ixs, signers, options);
    if (++this.sends === this.n) throw new Crash("crashed after the transaction landed");
    return sig;
  };
}

export type World = { env: OracleEnv; feed: PublicKey; round: PublicKey; specs: string; dir: string };

export async function world(
  verifierCount: number,
  options: { cadenceSecs?: number; hours?: number; verifier?: Parameters<OracleEnv["addVerifier"]>[0] } = {},
): Promise<World & { verifiers: TestVerifier[] }> {
  const env = await OracleEnv.create({ now: W - 1_200 });
  const cadenceSecs = options.cadenceSecs ?? 600;
  const feed = await env.registerFeed({
    name: FEED,
    specHash: fromHex(SPEC.hash),
    cadenceSecs,
    offsetSecs: W % cadenceSecs,
    ...(options.hours === undefined ? {} : { hours: options.hours }),
  });
  const verifiers: TestVerifier[] = [];
  for (let i = 0; i < verifierCount; i++) verifiers.push(await env.addVerifier(options.verifier));
  const round = await env.openRound(feed, W);
  return { env, feed, round, specs: specsDir(), dir: mkdtempSync(join(tmpdir(), "verifier-agent-")), verifiers };
}

export function agentFor(
  w: World,
  v: TestVerifier,
  o: {
    engine: ReadingEngine;
    chain?: Chain;
    salts?: ReturnType<typeof saltSource>;
    log?: Logs;
    lock?: string;
    agent?: Partial<AgentOptions>;
  },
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
    ...o.agent,
  });
}

/** One pass, letting a read it starts finish. */
export async function pass(...agents: Agent[]) {
  for (const a of agents) {
    await a.tick();
    await a.idle();
  }
}

export const at = (w: World, t: number) => w.env.chain.setTime(t);
export const round = async (w: World) => (await fetchOracleAccount(w.env.chain, "round", w.round))!;

export async function finalize(w: World) {
  const r = await round(w);
  at(w, Number(r.revealEnd));
  const { mint } = await fetchConfig(w.env.chain);
  const revealed = allDecoded(await commitsOfRound(w.env.chain, w.round))
    .filter((c) => c.account.reveal)
    .map((c) => c.address);
  await w.env.chain.send(
    [await oracleIx.finalize({ mint, feed: w.feed, round: w.round, revealedCommits: revealed })],
    [w.env.admin],
  );
}

/** A Chain that passes everything through `inner` unless a hook intercepts it (fault injection). */
export class FaultyChain implements Chain {
  sends: string[] = [];
  /** The deadline each send was given (chain seconds), in order. */
  deadlines: (number | undefined)[] = [];
  constructor(
    readonly inner: Chain,
    readonly hooks: {
      accounts?: (addresses: readonly PublicKey[]) => Promise<Awaited<ReturnType<Chain["accounts"]>>[number][]> | null;
      send?: (call: number, instructions: Parameters<Chain["send"]>[0]) => Promise<never> | null;
      signatureLanded?: (signature: string) => Promise<boolean> | null;
    } = {},
  ) {}
  accounts: Chain["accounts"] = (a) => this.hooks.accounts?.(a) ?? this.inner.accounts(a);
  accountHeads: Chain["accountHeads"] = (a, n) => this.inner.accountHeads(a, n);
  programAccounts: Chain["programAccounts"] = (p, f) => this.inner.programAccounts(p, f);
  now: Chain["now"] = () => this.inner.now();
  signatureLanded: Chain["signatureLanded"] = (s) => this.hooks.signatureLanded?.(s) ?? this.inner.signatureLanded(s);
  send: Chain["send"] = (ixs, signers, options) => {
    this.sends.push(ixs.map((i) => i.programId.toBase58()).join(","));
    this.deadlines.push(options?.deadline);
    return this.hooks.send?.(this.sends.length, ixs) ?? this.inner.send(ixs, signers, options);
  };
}
