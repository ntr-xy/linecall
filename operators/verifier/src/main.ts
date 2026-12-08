#!/usr/bin/env bun
// parallax-verifier: one process per verifier key.
//
//   parallax-verifier run      --key <operator.json> [--authority <pubkey>] --feed <name>[,<name>…]
//                              [--data <dir>] [--specs <dir>] [--lock <file>] [--api <url>]
//   parallax-verifier register --key <authority.json> --stake <tokens> [--operator <pubkey>]
//   parallax-verifier stake    --key <authority.json> --amount <tokens>
//   parallax-verifier withdraw --key <authority.json> --amount <tokens>
//   parallax-verifier claim    --key <authority.json>
//   parallax-verifier status   --key <key.json> [--authority <pubkey>] [--data <dir>]
//
// The Verifier account is derived from its authority. The authority owns the stake (register, stake, withdraw,
// claim); the operator signs commits, reveals and closes (run). They are one key unless `register --operator` names
// another: then `run` takes the operator's key and `--authority <the authority's public key>`, and refuses to start
// unless the Verifier account's operator is that key. Token amounts are whole tokens of the config's mint (mock USDC
// on devnet), to and from the authority's associated token account. Approval is separate: the config authority runs
// `parallax-admin approve-verifier <verifier account> --apply`.
//
// `run --api <url>` publishes each signed Reading to that API (publish.ts) so round receipts can show it; without it
// the readings stay in the local outbox.
//
// Key files must be private (no group or other access). The data directory (salts and Readings) is kept 0700 with
// 0600 files.
//
// Environment: SOLANA_RPC (comma-separated endpoints, failover in order; default public devnet), SOLANA_GENESIS (the
// cluster every endpoint must serve; default devnet's), PARALLAX_ENGINE (engine command line; default
// `bun packages/engine/src/cli.ts`).

import {
  DEVNET_GENESIS_HASH,
  endpointsFromEnv,
  explorerTx,
  fetchConfig,
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  RpcChain,
  tokenBalance,
  type Chain,
} from "@parallax/chain";
import { getAssociatedTokenAddressSync, unpackMint } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "./agent";
import { CliEngine, engineCommand } from "./engine";
import { loadKey, privateDir } from "./files";
import { MachineLock } from "./lock";
import { Publisher } from "./publish";
import { lineLogger } from "./log";
import { ACTIVE_STATES, Store } from "./store";

const REPO = resolve(import.meta.dir, "../../..");
const HOME = join(homedir(), ".parallax");

function options(args: string[]) {
  return parseArgs({
    args,
    options: {
      key: { type: "string" },
      authority: { type: "string" },
      feed: { type: "string" },
      data: { type: "string" },
      specs: { type: "string", default: join(REPO, "specs") },
      lock: { type: "string", default: join(HOME, "engine.lock") },
      stake: { type: "string" },
      amount: { type: "string" },
      operator: { type: "string" },
      api: { type: "string" },
    },
  }).values;
}

/** Whole tokens (decimal string) in base units of the config's mint. */
async function baseUnits(chain: Chain, mint: PublicKey, tokens: string): Promise<bigint> {
  if (!/^\d+(\.\d+)?$/.test(tokens)) throw new Error(`not an amount: ${tokens}`);
  const [info] = await chain.accounts([mint]);
  if (!info) throw new Error(`no mint ${mint.toBase58()}`);
  const { decimals } = unpackMint(mint, { ...info, data: Buffer.from(info.data) });
  const [whole, frac = ""] = tokens.split(".");
  if (frac.length > decimals) throw new Error(`${tokens} has more than ${decimals} decimals`);
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

async function main(argv: string[]): Promise<number> {
  // Everything this process creates (store, archives) is its owner's alone.
  process.umask(0o077);
  const [command, ...rest] = argv;
  const o = options(rest);
  if (!o.key) throw new Error("--key <keypair.json> is required");
  const key = loadKey(o.key);
  const tag = basename(o.key).replace(/\.json$/, "");
  const log = lineLogger(tag);
  const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => log.warn(l) });
  const authority = o.authority ? new PublicKey(o.authority) : key.publicKey;
  const verifier = oraclePda.verifier(authority);
  const dataDir = o.data ?? join(HOME, "verifier", verifier.toBase58());
  /** Commands that move the stake are signed by the authority. */
  const asAuthority = () => {
    if (!authority.equals(key.publicKey))
      throw new Error(`${command} is signed by the verifier's authority: pass its key, not --authority`);
    return key;
  };

  switch (command) {
    case "register": {
      if (!o.stake) throw new Error("register needs --stake <tokens>");
      const signer = asAuthority();
      const { mint } = await fetchConfig(chain);
      const ix = await oracleIx.registerVerifier({
        authority: signer.publicKey,
        mint,
        authorityToken: getAssociatedTokenAddressSync(mint, signer.publicKey),
        operator: o.operator ? new PublicKey(o.operator) : signer.publicKey,
        stake: await baseUnits(chain, mint, o.stake),
      });
      const sig = await chain.send([ix], [signer]);
      console.log(`registered verifier ${verifier.toBase58()}: ${explorerTx(sig)}`);
      console.log(
        `approval: the config authority runs parallax-admin approve-verifier ${verifier.toBase58()} --key <its keypair> --apply`,
      );
      return 0;
    }
    case "stake":
    case "withdraw": {
      if (!o.amount) throw new Error(`${command} needs --amount <tokens>`);
      const signer = asAuthority();
      const { mint, params } = await fetchConfig(chain);
      const args = {
        authority: signer.publicKey,
        mint,
        authorityToken: getAssociatedTokenAddressSync(mint, signer.publicKey),
        amount: await baseUnits(chain, mint, o.amount),
      };
      if (command === "withdraw") {
        const v = await fetchOracleAccount(chain, "verifier", verifier);
        if (!v) throw new Error(`no Verifier account ${verifier.toBase58()}`);
        // What the next commit needs (Verifier::commit_floor): min_stake + exposure + one more round's penalty.
        const floor = params.minStake + v.exposure + params.slashAmount;
        if (v.stake - args.amount < floor)
          log.warn(
            `after this withdrawal the stake (${v.stake - args.amount}) is below the commit floor (${floor}): ` +
              `the verifier will abstain from every round until it is staked again`,
          );
      }
      const ix = command === "stake" ? await oracleIx.addStake(args) : await oracleIx.withdrawStake(args);
      console.log(`${command} ${verifier.toBase58()}: ${explorerTx(await chain.send([ix], [signer]))}`);
      return 0;
    }
    case "claim": {
      const signer = asAuthority();
      const { mint } = await fetchConfig(chain);
      const ix = await oracleIx.claimRewards({
        authority: signer.publicKey,
        mint,
        destination: getAssociatedTokenAddressSync(mint, signer.publicKey),
      });
      console.log(`claim_rewards ${verifier.toBase58()}: ${explorerTx(await chain.send([ix], [signer]))}`);
      return 0;
    }
    case "status": {
      const config = await fetchConfig(chain);
      const v = await fetchOracleAccount(chain, "verifier", verifier);
      const [sol] = await chain.accounts([key.publicKey]);
      const tokens = await tokenBalance(chain, getAssociatedTokenAddressSync(config.mint, authority));
      const out: Record<string, unknown> = {
        verifier: verifier.toBase58(),
        authority: authority.toBase58(),
        key: key.publicKey.toBase58(),
        sol: (sol?.lamports ?? 0) / 1e9,
        authorityTokens: tokens?.toString() ?? null,
        onChain: v && {
          status: v.status,
          operator: v.operator.toBase58(),
          stake: v.stake.toString(),
          exposure: v.exposure.toString(),
          commitFloor: (config.params.minStake + v.exposure + config.params.slashAmount).toString(),
          openCommits: v.openCommits,
          roundsServed: v.roundsServed.toString(),
          agreements: v.agreements.toString(),
          slashes: v.slashes.toString(),
          pendingRewards: v.pendingRewards.toString(),
        },
      };
      const storePath = join(dataDir, "verifier.sqlite");
      if (!existsSync(storePath)) {
        out.local = { data: dataDir, rounds: "no store yet (never run)" };
        console.log(JSON.stringify(out, null, 2));
        return 0;
      }
      const store = new Store(storePath);
      try {
        const rows = store.all();
        const byState: Record<string, number> = {};
        for (const r of rows) byState[r.state] = (byState[r.state] ?? 0) + 1;
        const reads = store.reads().filter((r) => r.exitCode === 0);
        out.local = {
          data: dataDir,
          rounds: byState,
          consecutiveAbstentions: Object.fromEntries(store.consecutiveAbstentions()),
          outbox: (() => {
            const entries = store.outbox();
            return {
              unposted: entries.filter((e) => e.postedAt === null && e.refused === null).length,
              refused: entries.filter((e) => e.refused !== null).length,
            };
          })(),
          readSecs: reads.slice(-20).map((r) => ({ lockWait: r.lockWaitMs / 1000, engine: r.engineMs / 1000 })),
          recent: rows.slice(-10).map((r) => ({
            round: r.round,
            feed: r.feedName,
            window: new Date(r.windowStart * 1000).toISOString(),
            state: r.state,
            value: r.reading?.status === "ok" ? r.reading.value : (r.reading?.status ?? null),
            note: r.note,
          })),
        };
      } finally {
        store.close();
      }
      console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    case "run": {
      if (!o.feed) throw new Error("run needs --feed <name>[,<name>…]");
      await chain.checkCluster(process.env.SOLANA_GENESIS ?? DEVNET_GENESIS_HASH);
      const v = await fetchOracleAccount(chain, "verifier", verifier);
      if (!v) throw new Error(`no Verifier account ${verifier.toBase58()} (authority ${authority.toBase58()})`);
      if (!v.operator.equals(key.publicKey))
        throw new Error(
          `verifier ${verifier.toBase58()} is operated by ${v.operator.toBase58()}, not this key ` +
            `${key.publicKey.toBase58()}`,
        );
      if (v.status !== "approved") log.error(`verifier ${verifier.toBase58()} is ${v.status}: it will abstain`);
      privateDir(dataDir);
      const archiveDir = join(dataDir, "archive");
      privateDir(archiveDir);
      const store = new Store(join(dataDir, "verifier.sqlite"));
      const engine = new CliEngine(engineCommand());
      const agent = new Agent({
        chain,
        store,
        engine,
        lock: new MachineLock(o.lock),
        operator: key,
        verifier,
        feeds: o.feed.split(","),
        specsDir: o.specs,
        archiveDir,
        log,
      });
      log.info(
        `verifier ${verifier.toBase58()} (operator ${key.publicKey.toBase58()}) serving ${o.feed}; ` +
          `data ${dataDir}; engine ${engine.command.join(" ")}; ${store.active().length} rounds to resume ` +
          `(${ACTIVE_STATES.join("/")})`,
      );
      const publisher = o.api ? new Publisher({ store, api: o.api, log }) : null;
      log.info(publisher ? `publishing signed readings to ${o.api}` : "not publishing signed readings (no --api)");
      let stopping = false;
      const stop = () => {
        stopping = true;
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      // Publishing has its own loop: a slow API never holds up the agent's pass (and so never a commit).
      const publishing = (async () => {
        while (publisher && !stopping) {
          try {
            await publisher.flush();
          } catch (e) {
            log.warn(`publishing pass failed: ${e instanceof Error ? e.message : String(e)}`);
          }
          await Bun.sleep(5_000);
        }
      })();
      while (!stopping) {
        try {
          await agent.tick();
        } catch (e) {
          log.warn(`pass failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        await Bun.sleep(2_000);
      }
      log.info("stopping");
      // The agent stops at once; a publishing pass in flight ends on its own, within its requests' time limit.
      await Promise.all([agent.stop(), publishing]);
      store.close();
      return 0;
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}: run | register | stake | withdraw | claim | status`);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(Bun.argv.slice(2));
  } catch (e) {
    process.stderr.write(`parallax-verifier: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
