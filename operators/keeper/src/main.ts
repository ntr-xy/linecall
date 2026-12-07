#!/usr/bin/env bun
// parallax-keeper: opens and cranks oracle rounds, and runs pm-AMM markets once the adapter is deployed.
//
//   parallax-keeper run  --config <keeper.json> --key <keypair.json>    tick forever (SIGINT/SIGTERM: stop after the tick)
//   parallax-keeper tick --config <keeper.json> --key <keypair.json>    one tick, then exit (non-zero if an action failed)
//
// The key pays every transaction and the rent of the rounds and markets it opens (returned when rounds close). Keep it
// outside every checkout. Environment: SOLANA_RPC (comma-separated endpoints, failover in order; default public
// devnet).

import { endpointsFromEnv, RpcChain } from "@parallax/chain";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig, readPauseList } from "./config";
import { Keeper } from "./keeper";
import { lineLogger } from "./log";
import { StatusBook } from "./status";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { config: { type: "string" }, key: { type: "string" } },
});
const [command] = positionals;
if ((command !== "run" && command !== "tick") || !values.config || !values.key) {
  process.stderr.write("usage: parallax-keeper run|tick --config <keeper.json> --key <keypair.json>\n");
  process.exit(2);
}

const log = lineLogger();
const config = loadConfig(values.config);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(values.key, "utf8"))));
const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => log.warn(l) });
const keeper = new Keeper({
  chain,
  payer,
  config,
  paused: () => readPauseList(config.pauseListPath),
  status: new StatusBook(config.statusPath, payer.publicKey),
  log,
});
log.info(`keeper ${payer.publicKey.toBase58()} serving ${config.feeds.join(", ")}`);

if (command === "tick") {
  const { failed } = await keeper.tick();
  process.exit(failed > 0 ? 1 : 0);
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    log.info(`${signal}: stopping after this tick`);
    stopping = true;
  });

while (!stopping) {
  const started = Date.now();
  try {
    await keeper.tick();
  } catch (e) {
    // A tick that could not read the chain (every endpoint down, a decode error) is retried next tick; it is logged
    // at error level, and the status file's updatedAt stops advancing, which is what health checks watch.
    log.error(`tick failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  }
  const wait = config.tickSecs * 1000 - (Date.now() - started);
  if (wait > 0 && !stopping) await new Promise((r) => setTimeout(r, wait));
}
log.info("stopped");
