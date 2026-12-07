// Stand-in for the keeper's round duties, for end-to-end tests of the verifiers on devnet. Both instructions are
// permissionless; the wallet only pays.
//
//   bun operators/verifier/scripts/devnet-rounds.ts open --feed tokyo-yasukuni [--count 1]
//       opens the feed's next `count` windows that start at least 60 s from now
//   bun operators/verifier/scripts/devnet-rounds.ts finalize --feed tokyo-yasukuni --window <unix seconds>
//       waits for the reveal phase to end, then finalizes the round with every revealed commit
//
// SOLANA_RPC (comma-separated endpoints) and SOLANA_WALLET (default ~/.config/solana/id.json) override the defaults.

import {
  allDecoded,
  commitsOfRound,
  endpointsFromEnv,
  explorerTx,
  fetchConfig,
  fetchOracleAccount,
  isSettled,
  operatingWindowAtOrAfter,
  oracleIx,
  oraclePda,
  outcome,
  RpcChain,
} from "@parallax/chain";
import { toHex } from "@parallax/core";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { feed: { type: "string" }, count: { type: "string", default: "1" }, window: { type: "string" } },
});
const wallet = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(readFileSync(process.env.SOLANA_WALLET ?? join(homedir(), ".config/solana/id.json"), "utf8")),
  ),
);
const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => console.error(l) });
if (!values.feed) throw new Error("--feed is required");
const feedAddress = oraclePda.feed(values.feed);
const feed = await fetchOracleAccount(chain, "feed", feedAddress);
if (!feed) throw new Error(`no feed ${values.feed}`);

switch (positionals[0]) {
  case "open": {
    const now = await chain.now();
    // The feed's next operating windows (the oracle opens rounds only for those) from a minute ahead.
    let w = operatingWindowAtOrAfter(feed, BigInt(now + 60));
    for (let i = 0; w !== null && i < Number(values.count); i++, w = operatingWindowAtOrAfter(feed, w + 1n)) {
      const round = oraclePda.round(feedAddress, w);
      if (await fetchOracleAccount(chain, "round", round)) {
        console.log(`round ${round.toBase58()} (${new Date(Number(w) * 1000).toISOString()}) already open`);
        continue;
      }
      const sig = await chain.send(
        [await oracleIx.openRound({ payer: wallet.publicKey, feed: feedAddress, windowStart: w })],
        [wallet],
      );
      console.log(
        `open_round ${values.feed} window ${w} (${new Date(Number(w) * 1000).toISOString()}) round ${round.toBase58()}: ${explorerTx(sig)}`,
      );
    }
    break;
  }
  case "finalize": {
    if (!values.window) throw new Error("--window is required");
    const roundAddress = oraclePda.round(feedAddress, BigInt(values.window));
    const round = await fetchOracleAccount(chain, "round", roundAddress);
    if (!round) throw new Error(`no round ${roundAddress.toBase58()}`);
    const show = (r: NonNullable<typeof round>) =>
      JSON.stringify(outcome(r), (_, v) =>
        typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? toHex(v) : v,
      );
    if (isSettled(round)) {
      console.log(`round ${roundAddress.toBase58()} is already settled: ${show(round)}`);
      break;
    }
    for (let now = await chain.now(); BigInt(now) < round.revealEnd; now = await chain.now()) {
      console.error(`waiting ${Number(round.revealEnd) - now} s for the reveal phase to end`);
      await Bun.sleep(Math.min(30, Number(round.revealEnd) - now + 2) * 1000);
    }
    // Every commit account must decode: finalize pays the revealed ones, so none may be silently left out.
    const commits = allDecoded(await commitsOfRound(chain, roundAddress));
    for (const c of commits)
      console.log(
        `commit ${c.address.toBase58()} verifier ${c.account.verifier.toBase58()}: ` +
          (c.account.reveal
            ? `revealed value ${c.account.reveal.value} status ${c.account.reveal.status} root ${toHex(c.account.reveal.evidenceRoot)}`
            : "not revealed"),
      );
    const { mint } = await fetchConfig(chain);
    const revealed = commits.filter((c) => c.account.reveal).map((c) => c.address);
    const sig = await chain.send(
      [await oracleIx.finalize({ mint, feed: feedAddress, round: roundAddress, revealedCommits: revealed })],
      [wallet],
    );
    const settled = (await fetchOracleAccount(chain, "round", roundAddress))!;
    console.log(`finalize ${roundAddress.toBase58()}: ${explorerTx(sig)}`);
    console.log(`outcome: ${show(settled)}`);
    break;
  }
  default:
    throw new Error("usage: devnet-rounds.ts open|finalize --feed <name> [--count n] [--window <unix>]");
}
