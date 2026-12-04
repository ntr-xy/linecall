// One keeper: every tick reads a snapshot of the chain, plans (plan.ts) and takes each action in its own transaction.
// A failed action is logged with its decoded error and recorded in the status; it never stops the others, and the next
// tick plans again from the chain, so a transaction that failed, raced another keeper or never landed is simply
// re-decided. The only state kept between ticks is the status file's counters and recent transactions (status.ts),
// which are reporting, and an in-memory record of market opens the programs refused (see `#refused`).

import {
  COLLATERAL_MINT,
  decodePmAmmMarket,
  explorerTx,
  feedTag,
  oracleIx,
  outcomeTokenAccounts,
  pmAmmIx,
  pmAmmPda,
  pmammIx,
  pmammPda,
  ProgramError,
  type Chain,
  type Feed,
} from "@parallax/chain";
import { ascii, sha256 } from "@parallax/core";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import type { KeeperConfig } from "./config";
import type { Logger } from "./log";
import { iso, plan, type Action, type Alert } from "./plan";
import { readSnapshot, type Snapshot } from "./snapshot";
import { StatusBook } from "./status";

/** pm-AMM instructions are heavy (opening and seeding a market takes ~400k CU); fees do not depend on the limit. */
const PM_AMM_CU = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
/** Distinct pm-AMM market ids tried per round before giving up (each squatted id costs a squatter a market's rent). */
const MARKET_ID_ATTEMPTS = 4;
const MARKET_ID_TAG = ascii("parallax/keeper/market-id/v1\n");

/** The pm-AMM market id the keeper uses for a market on `round`, attempt `k`: deterministic, so a retry after an
 *  unknown outcome finds the market it may already have opened instead of opening a second one. */
export function marketId(round: PublicKey, k: number): bigint {
  const h = sha256(MARKET_ID_TAG, round.toBytes(), Uint8Array.of(k));
  return new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
}

export type KeeperOptions = {
  chain: Chain;
  payer: Keypair;
  config: KeeperConfig;
  /** The pause list now (re-read every tick). Throws if unreadable: no new markets then. */
  paused: () => Set<string>;
  status: StatusBook;
  log: Logger;
};

export type TickResult = { snapshot: Snapshot; actions: Action[]; alerts: Alert[]; failed: number };

export class Keeper {
  readonly #o: KeeperOptions;
  /** Market opens the programs refused, keyed by round and the feed's state when refused: retried once it changes. */
  readonly #refusals = new Set<string>();

  constructor(options: KeeperOptions) {
    this.#o = options;
  }

  #refusalKey(round: PublicKey, feed: Feed): string {
    return `${round.toBase58()}:${JSON.stringify(feed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;
  }

  async tick(): Promise<TickResult> {
    const { chain, payer, config, status, log } = this.#o;
    const started = Date.now();
    const snapshot = await readSnapshot(chain, config.feeds, payer.publicKey);
    let paused: Set<string>;
    let pauseError: string | null = null;
    try {
      paused = this.#o.paused();
    } catch (e) {
      // Fail closed: an unreadable pause list pauses every feed.
      pauseError = `pause list unreadable, no new markets: ${message(e)}`;
      paused = new Set(config.feeds);
    }
    const { actions, alerts } = plan(snapshot, {
      config,
      keeper: payer.publicKey,
      paused,
      refused: (round, feed) => this.#refusals.has(this.#refusalKey(round, feed)),
    });
    if (pauseError) alerts.push({ kind: "pauseList", message: pauseError });

    let failed = 0;
    for (const action of actions) {
      const what = describe(action, snapshot);
      try {
        const signature = await this.#take(action, snapshot);
        if (signature === null) continue;
        log.info(`${what}: ${explorerTx(signature)}`);
        status.record(action, snapshot, { signature });
      } catch (e) {
        failed++;
        if (action.kind === "openMarket" && e instanceof ProgramError) {
          const feed = snapshot.feeds.get(action.feed.toBase58())!;
          this.#refusals.add(this.#refusalKey(action.round, feed));
        }
        log.warn(`${what} failed: ${message(e)}`);
        status.record(action, snapshot, { error: message(e) });
      }
    }
    for (const a of alerts) log.error(`alert ${a.kind}: ${a.message}`);
    status.tick(snapshot, { alerts, actions: actions.length, failed, durationMs: Date.now() - started, paused });
    return { snapshot, actions, alerts, failed };
  }

  /** Sends one action's transaction; returns its signature, or null when there turned out to be nothing to send. */
  async #take(action: Action, s: Snapshot): Promise<string | null> {
    const { chain, payer } = this.#o;
    const me = payer.publicKey;
    const send = (ixs: TransactionInstruction[]) => chain.send(ixs, [payer]);
    switch (action.kind) {
      case "openRound":
        return send([await oracleIx.openRound({ payer: me, feed: action.feed, windowStart: action.windowStart })]);
      case "finalize":
        return send([
          await oracleIx.finalize({
            mint: s.config.mint,
            feed: action.feed,
            round: action.round,
            revealedCommits: action.revealedCommits,
          }),
        ]);
      case "closeCommit":
        return send([
          await oracleIx.closeCommit({
            mint: s.config.mint,
            round: action.round,
            verifier: action.verifier,
            payer: action.payer,
          }),
        ]);
      case "closeRound":
        return send([await oracleIx.closeRound({ round: action.round, payer: action.payer })]);
      case "withdraw": {
        const pm = action.market.market.pmAmmMarket;
        return send([
          PM_AMM_CU,
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.withdrawLiquidity({ signer: me, pmAmmMarket: pm, shares: action.shares }),
        ]);
      }
      case "claimResiduals": {
        const pm = action.market.market.pmAmmMarket;
        return send([
          PM_AMM_CU,
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.claimLpResiduals({ signer: me, pmAmmMarket: pm }),
        ]);
      }
      case "resolve": {
        const { address, market } = action.market;
        return send([
          PM_AMM_CU,
          await pmammIx.resolve({
            market: address,
            pmAmmMarket: market.pmAmmMarket,
            feed: market.feed,
            windowStart: market.windowStart,
          }),
        ]);
      }
      case "redeem": {
        const pm = action.market.market.pmAmmMarket;
        return send([
          PM_AMM_CU,
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.claimWinnings({ signer: me, pmAmmMarket: pm }),
        ]);
      }
      case "sweepFees":
        return send([
          await pmammIx.sweepFees({
            feeAccount: getAssociatedTokenAddressSync(COLLATERAL_MINT, pmammPda.authority(), true),
          }),
        ]);
      case "openMarket": {
        const id = await this.#freeMarketId(action.round);
        if (id === null) return null;
        return send([
          PM_AMM_CU,
          await pmammIx.openMarket({
            payer: me,
            feed: action.feed,
            round: action.round,
            marketId: id,
            threshold: action.threshold,
          }),
          await pmAmmIx.depositLiquidity({
            signer: me,
            pmAmmMarket: pmAmmPda.market(id),
            amount: this.#o.config.markets.seedUsdc,
          }),
        ]);
      }
    }
  }

  /** Idempotent creation of the keeper's YES and NO token accounts of a market. */
  #outcomeAccounts(pmAmmMarket: PublicKey): TransactionInstruction[] {
    const me = this.#o.payer.publicKey;
    const t = outcomeTokenAccounts(pmAmmMarket, me);
    return [
      createAssociatedTokenAccountIdempotentInstruction(me, t.userYes, me, t.yesMint),
      createAssociatedTokenAccountIdempotentInstruction(me, t.userNo, me, t.noMint),
    ];
  }

  /**
   * The first of the round's market ids whose pm-AMM market does not exist yet. Null if one of them already is an
   * adapter market (the keeper's own earlier open, not yet visible as an adapter Market in the snapshot); throws if all
   * are taken by others.
   */
  async #freeMarketId(round: PublicKey): Promise<bigint | null> {
    const ids = Array.from({ length: MARKET_ID_ATTEMPTS }, (_, k) => marketId(round, k));
    const infos = await this.#o.chain.accounts(ids.map((id) => pmAmmPda.market(id)));
    for (const [k, info] of infos.entries()) {
      if (!info) return ids[k]!;
      if (decodePmAmmMarket(info).authority.equals(pmammPda.authority())) {
        this.#o.log.warn(`round ${round.toBase58()}: market id ${ids[k]} is already an adapter market; waiting`);
        return null;
      }
    }
    throw new Error(`round ${round.toBase58()}: all ${MARKET_ID_ATTEMPTS} market ids are taken by other markets`);
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function feedName(s: Snapshot, feed: PublicKey): string {
  const f = s.feeds.get(feed.toBase58());
  return f ? f.name : feed.toBase58();
}

/** One line for logs. */
export function describe(a: Action, s: Snapshot): string {
  switch (a.kind) {
    case "openRound":
      return `open round ${feedName(s, a.feed)} ${iso(a.windowStart)}${a.why === "followed" ? " (followed by a market)" : ""}`;
    case "finalize":
      return `finalize ${feedName(s, a.feed)} ${iso(a.windowStart)} (${a.revealedCommits.length} reveals)`;
    case "closeCommit":
      return `close commit of ${a.verifier.toBase58()} on round ${a.round.toBase58()}`;
    case "closeRound":
      return `close round ${feedName(s, a.feed)} ${iso(a.windowStart)}`;
    case "withdraw":
      return `withdraw liquidity from market ${a.market.address.toBase58()}`;
    case "claimResiduals":
      return `claim residuals of market ${a.market.address.toBase58()}`;
    case "resolve":
      return `resolve market ${a.market.address.toBase58()} from ${iso(a.market.market.windowStart)}`;
    case "redeem":
      return `redeem outcome tokens of market ${a.market.address.toBase58()}`;
    case "sweepFees":
      return `sweep ${(Number(a.amount) / 1e6).toFixed(6)} mUSDC of creator fees to the reward vault`;
    case "openMarket": {
      const f = s.feeds.get(a.feed.toBase58());
      return `open market ${f ? feedTag(f) : a.feed.toBase58()} >${a.threshold} at ${iso(a.windowStart)}`;
    }
  }
}
