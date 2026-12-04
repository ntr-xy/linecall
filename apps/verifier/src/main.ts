#!/usr/bin/env bun
// parallax-verifier: one process per verifier key.
//
//   parallax-verifier run      --key <keypair.json> --feed <name>[,<name>…] [--data <dir>] [--specs <dir>] [--lock <file>]
//   parallax-verifier register --key <keypair.json> --stake <tokens> [--operator <pubkey>]
//   parallax-verifier stake    --key <keypair.json> --amount <tokens>
//   parallax-verifier status   --key <keypair.json> [--data <dir>]
//
// The key is the verifier's authority (the Verifier account is derived from it) and, unless `register --operator`
// names another key, its operator, which signs commits and reveals. Token amounts are in whole tokens of the
// config's mint (mock USDC on devnet). Approval is separate: the config authority runs
// `bun programs/oracle/scripts/devnet-setup.ts approve <verifier>`.
//
// Environment: SOLANA_RPC (comma-separated endpoints, failover in order; default public devnet), PARALLAX_ENGINE
// (engine command line; default `bun packages/engine/src/cli.ts`).

import {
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
import { Keypair, PublicKey } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "./agent";
import { CliEngine, engineCommand } from "./engine";
import { MachineLock } from "./lock";
import { lineLogger } from "./log";
import { ACTIVE_STATES, Store } from "./store";

const REPO = resolve(import.meta.dir, "../../..");
const HOME = join(homedir(), ".parallax");

const loadKey = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));

function options(args: string[]) {
  return parseArgs({
    args,
    options: {
      key: { type: "string" },
      feed: { type: "string" },
      data: { type: "string" },
      specs: { type: "string", default: join(REPO, "specs") },
      lock: { type: "string", default: join(HOME, "engine.lock") },
      stake: { type: "string" },
      amount: { type: "string" },
      operator: { type: "string" },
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
  const [command, ...rest] = argv;
  const o = options(rest);
  if (!o.key) throw new Error("--key <keypair.json> is required");
  const key = loadKey(o.key);
  const tag = basename(o.key).replace(/\.json$/, "");
  const log = lineLogger(tag);
  const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => log.warn(l) });
  const verifier = oraclePda.verifier(key.publicKey);
  const dataDir = o.data ?? join(HOME, "verifier", verifier.toBase58());

  switch (command) {
    case "register": {
      if (!o.stake) throw new Error("register needs --stake <tokens>");
      const { mint } = await fetchConfig(chain);
      const ix = await oracleIx.registerVerifier({
        authority: key.publicKey,
        mint,
        authorityToken: getAssociatedTokenAddressSync(mint, key.publicKey),
        operator: o.operator ? new PublicKey(o.operator) : key.publicKey,
        stake: await baseUnits(chain, mint, o.stake),
      });
      const sig = await chain.send([ix], [key]);
      console.log(`registered verifier ${verifier.toBase58()}: ${explorerTx(sig)}`);
      console.log(`approve with: bun programs/oracle/scripts/devnet-setup.ts approve ${verifier.toBase58()}`);
      return 0;
    }
    case "stake": {
      if (!o.amount) throw new Error("stake needs --amount <tokens>");
      const { mint } = await fetchConfig(chain);
      const ix = await oracleIx.addStake({
        authority: key.publicKey,
        mint,
        authorityToken: getAssociatedTokenAddressSync(mint, key.publicKey),
        amount: await baseUnits(chain, mint, o.amount),
      });
      console.log(`add_stake ${verifier.toBase58()}: ${explorerTx(await chain.send([ix], [key]))}`);
      return 0;
    }
    case "status": {
      const config = await fetchConfig(chain);
      const v = await fetchOracleAccount(chain, "verifier", verifier);
      const [sol] = await chain.accounts([key.publicKey]);
      const tokens = await tokenBalance(chain, getAssociatedTokenAddressSync(config.mint, key.publicKey));
      const out: Record<string, unknown> = {
        verifier: verifier.toBase58(),
        key: key.publicKey.toBase58(),
        sol: (sol?.lamports ?? 0) / 1e9,
        tokens: tokens?.toString() ?? null,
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
      let store: Store | undefined;
      try {
        if (!existsSync(storePath)) {
          out.local = { data: dataDir, rounds: "no store yet (never run)" };
          console.log(JSON.stringify(out, null, 2));
          return 0;
        }
        store = new Store(storePath);
        const rows = store.all();
        const byState: Record<string, number> = {};
        for (const r of rows) byState[r.state] = (byState[r.state] ?? 0) + 1;
        const reads = store.reads().filter((r) => r.exitCode === 0);
        out.local = {
          data: dataDir,
          rounds: byState,
          consecutiveAbstentions: Object.fromEntries(store.consecutiveAbstentions()),
          outbox: store.outbox().filter((e) => e.postedAt === null).length,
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
        store?.close();
      }
      console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    case "run": {
      if (!o.feed) throw new Error("run needs --feed <name>[,<name>…]");
      const archiveDir = join(dataDir, "archive");
      mkdirSync(archiveDir, { recursive: true });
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
      let stopping = false;
      const stop = () => {
        stopping = true;
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      while (!stopping) {
        try {
          await agent.tick();
        } catch (e) {
          log.warn(`pass failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        await Bun.sleep(2_000);
      }
      log.info("stopping");
      await agent.stop();
      store.close();
      return 0;
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}: run | register | stake | status`);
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
