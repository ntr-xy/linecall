// One keeper: every tick reads a snapshot of the chain, plans (plan.ts) and takes each action in its own transaction.
// A failed action is logged with its decoded error and recorded in the status; it never stops the others, and the next
// tick plans again from the chain, so a transaction that failed, raced another keeper or never landed is simply
// re-decided. The only state kept between ticks is the status file's counters and recent transactions (status.ts),
// which are reporting, and an in-memory record of market opens the programs refused (see `#refusals`).

import {
  COLLATERAL_MINT,
  decodePmamm,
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
  type SendOptions,
} from "@parallax/chain";
import { ascii, sha256 } from "@parallax/core";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ComputeBudgetProgram, type Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { KeeperConfig } from "./config";
import type { Logger } from "./log";
import { iso, plan, type Action, type Alert } from "./plan";
import { adapterFeeAccount, readSnapshot, type Snapshot } from "./snapshot";
import type { StatusBook } from "./status";

/**
 * Solana's per-transaction compute-unit maximum: the limit of every transaction the keeper sends to pm-AMM. A market is
 * opened and seeded in one atomic transaction, so it never exists unseeded; upstream pm_amm's deposit alone needs more
 * than the default 200k, so the pair needs more than OPEN_MARKET_COMPUTE_UNITS (@parallax/chain), which is measured for
 * `open_market` sent alone (`openMarketTransaction`) and does not cover the deposit. pm-AMM's liquidity instructions
 * (withdraw, residuals, redemption) run the same fixed-point maths. The keeper pays no priority fee, so the limit costs
 * nothing: the base fee does not depend on it.
 */
export const TRANSACTION_MAX_COMPUTE_UNITS = 1_400_000;
const pmAmmComputeLimit = () => ComputeBudgetProgram.setComputeUnitLimit({ units: TRANSACTION_MAX_COMPUTE_UNITS });
/** Distinct pm-AMM market ids tried per round before giving up (each squatted id costs a squatter a market's rent). */
export const MARKET_ID_ATTEMPTS = 4;
const MARKET_ID_KEY_TAG = ascii("parallax/keeper/market-id-key/v1\n");

/**
 * The pm-AMM market ids the keeper uses for a market on `round`: HMAC-SHA256 under a key derived from the keeper's
 * secret key, so nobody else can compute them ahead of time to squat them, and deterministic, so a retry after an
 * unknown outcome finds the market it may already have opened instead of opening a second one.
 */
export function marketIds(keeper: Keypair, round: PublicKey): bigint[] {
  const key = sha256(MARKET_ID_KEY_TAG, keeper.secretKey.slice(0, 32));
  return Array.from({ length: MARKET_ID_ATTEMPTS }, (_, k) => {
    const h = hmac(nobleSha256, key, Uint8Array.of(...round.toBytes(), k));
    return new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
  });
}

export type KeeperOptions = {
  chain: Chain;
  payer: Keypair;
  config: KeeperConfig;
  /** The pause list now (re-read every tick). Throws if missing or unreadable: every feed is paused then. */
  paused: () => Set<string>;
  status: StatusBook;
  log: Logger;
};

export type TickResult = { snapshot: Snapshot; actions: Action[]; alerts: Alert[]; failed: number };

/**
 * What a market's eligibility depends on in its feed (not, say, `roundsOpened`, which every open round bumps): its
 * status, vetting, spec, cadence, operating hours (the pooled dispersion is over the operating hours) and stats epoch
 * with the statistics recorded in it. A refusal under one of these says nothing about another.
 */
export function eligibilityState(feed: Feed): string {
  const { status, rewarded, specVersion, cadenceSecs, hours, statsEpoch, cleanRounds, failures, histogram } = feed;
  return JSON.stringify(
    { status, rewarded, specVersion, cadenceSecs, hours, statsEpoch, cleanRounds, failures, histogram },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
  );
}

export class Keeper {
  readonly #o: KeeperOptions;
  /** Market opens the programs refused, keyed by round and the feed's eligibility state: retried once it changes. */
  readonly #refusals = new Set<string>();

  constructor(options: KeeperOptions) {
    this.#o = options;
  }

  async tick(): Promise<TickResult> {
    const { chain, payer, config, status, log } = this.#o;
    const started = Date.now();
    const snapshot = await readSnapshot(chain, {
      feedNames: config.feeds,
      keeper: payer.publicKey,
    });
    const extra: Alert[] = [...status.takeAlerts()];
    let paused: Set<string>;
    try {
      paused = this.#o.paused();
      const unknown = [...paused].filter((n) => !config.feeds.includes(n));
      if (unknown.length > 0)
        extra.push({
          kind: "pauseList",
          message: `pause list names feeds this keeper does not serve: ${unknown.join(", ")}`,
        });
    } catch (e) {
      paused = new Set(config.feeds);
      extra.push({ kind: "pauseList", message: `pause list unreadable, every feed paused: ${message(e)}` });
    }
    const refusalKey = (round: PublicKey, feed: Feed) => `${round.toBase58()}:${eligibilityState(feed)}`;
    const { actions, alerts } = plan(snapshot, {
      config,
      keeper: payer.publicKey,
      paused,
      refused: (round, feed) => this.#refusals.has(refusalKey(round, feed)),
    });
    alerts.push(
      ...extra,
      ...status.observeSources(snapshot, {
        max: config.alerts.sourceChangesMax,
        windowSecs: config.alerts.sourceChangesWindowSecs,
      }),
    );

    let failed = 0;
    for (const action of actions) {
      const what = describe(action, snapshot);
      try {
        const signature = await this.#take(action, snapshot, alerts);
        if (signature === null) continue;
        log.info(`${what}: ${explorerTx(signature)}`);
        status.record(action, snapshot, { signature });
      } catch (e) {
        failed++;
        if (action.kind === "openMarket" && e instanceof ProgramError) {
          const feed = snapshot.feeds.get(action.feed.toBase58())!;
          this.#refusals.add(refusalKey(action.round, feed));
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
  async #take(action: Action, s: Snapshot, alerts: Alert[]): Promise<string | null> {
    const { chain, payer } = this.#o;
    const me = payer.publicKey;
    const send = (ixs: TransactionInstruction[], options?: SendOptions) => chain.send(ixs, [payer], options);
    switch (action.kind) {
      case "syncRoundSource": {
        const ixs = await Promise.all(
          action.windowStarts.map((windowStart) => oracleIx.syncRoundSource({ feed: action.feed, windowStart })),
        );
        // A round can be synced only before its window starts: the earliest one bounds the transaction.
        return send(ixs, { deadline: Number(action.windowStarts[0]!) });
      }
      case "openRound": {
        const ix = await oracleIx.openRound({ payer: me, feed: action.feed, windowStart: action.windowStart });
        return send([ix], action.deadline === null ? undefined : { deadline: Number(action.deadline) });
      }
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
        const pm = action.holding.pmAmmMarketAddress;
        return send([
          pmAmmComputeLimit(),
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.withdrawLiquidity({ signer: me, pmAmmMarket: pm, shares: action.shares }),
        ]);
      }
      case "claimResiduals": {
        const pm = action.holding.pmAmmMarketAddress;
        return send([
          pmAmmComputeLimit(),
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.claimLpResiduals({ signer: me, pmAmmMarket: pm }),
        ]);
      }
      case "redeemPair": {
        const pm = action.holding.pmAmmMarketAddress;
        return send([
          pmAmmComputeLimit(),
          await pmAmmIx.redeemPair({ signer: me, pmAmmMarket: pm, amount: action.amount }),
        ]);
      }
      case "redeem": {
        const pm = action.holding.pmAmmMarketAddress;
        return send([
          pmAmmComputeLimit(),
          ...this.#outcomeAccounts(pm),
          await pmAmmIx.claimWinnings({ signer: me, pmAmmMarket: pm }),
        ]);
      }
      case "closeTokenAccounts": {
        const t = outcomeTokenAccounts(action.holding.pmAmmMarketAddress, me);
        return send(
          action.accounts.map((side) => createCloseAccountInstruction(side === "yes" ? t.userYes : t.userNo, me, me)),
        );
      }
      case "resolve": {
        const { address, market } = action.market;
        return send([
          pmAmmComputeLimit(),
          await pmammIx.resolve({
            market: address,
            pmAmmMarket: market.pmAmmMarket,
            feed: market.feed,
            windowStart: market.windowStart,
          }),
        ]);
      }
      case "sweepFees":
        return send([await pmammIx.sweepFees({ feeAccount: adapterFeeAccount() })]);
      case "openMarket": {
        const id = await this.#freeMarketId(action, alerts);
        if (id === null) return null;
        return send(
          [
            pmAmmComputeLimit(),
            // pm-AMM refuses a swap while the creator-fee account is missing; its own SDK and app create it first,
            // but a client that does not is refused. Created here so every market of ours is tradeable by any client.
            // Idempotent, so only a deployment's first market pays its rent.
            createAssociatedTokenAccountIdempotentInstruction(
              me,
              adapterFeeAccount(),
              pmammPda.authority(),
              COLLATERAL_MINT,
            ),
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
          ],
          // Trading ends at the window start; pm-AMM wants it more than 300 s away when the market opens.
          { deadline: Number(action.windowStart) - 300 },
        );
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
   * The first of the round's market ids whose pm-AMM market does not exist yet. Null, with an alert, if one of them is
   * already an adapter market on this round (the keeper's own earlier open, not yet visible in the snapshot); ids taken
   * by anything else are skipped (alerted), and throws once all are taken.
   */
  async #freeMarketId(action: Action & { kind: "openMarket" }, alerts: Alert[]): Promise<bigint | null> {
    const ids = marketIds(this.#o.payer, action.round);
    const pms = ids.map((id) => pmAmmPda.market(id));
    const infos = await this.#o.chain.accounts([...pms, ...pms.map((pm) => pmammPda.market(pm))]);
    for (const [k, id] of ids.entries()) {
      const pm = infos[k];
      if (!pm) return id;
      const adapter = infos[ids.length + k];
      const ours =
        adapter &&
        decodePmAmmMarket(pm).authority.equals(pmammPda.authority()) &&
        (() => {
          const m = decodePmamm("market", adapter);
          return m.feed.equals(action.feed) && m.windowStart === action.windowStart;
        })();
      if (ours) {
        alerts.push({
          kind: "marketId",
          message: `round ${action.round.toBase58()}: a market is already open on it (id ${id}) but not yet visible; waiting`,
        });
        return null;
      }
      alerts.push({
        kind: "marketId",
        message: `round ${action.round.toBase58()}: market id ${id} is taken by another pm-AMM market; trying the next`,
      });
    }
    throw new Error(
      `round ${action.round.toBase58()}: all ${MARKET_ID_ATTEMPTS} market ids are taken by other markets`,
    );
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
    case "syncRoundSource":
      return `sync the source of ${a.windowStarts.length} round(s) of ${feedName(s, a.feed)} from ${iso(a.windowStarts[0]!)}`;
    case "openRound":
      return `open round ${feedName(s, a.feed)} ${iso(a.windowStart)}${a.why === "cadence" ? "" : ` (${a.why === "late" ? "late: NotOpened" : "followed by a market"})`}`;
    case "finalize":
      return `finalize ${feedName(s, a.feed)} ${iso(a.windowStart)} (${a.revealedCommits.length} reveals)`;
    case "closeCommit":
      return `close commit of ${a.verifier.toBase58()} on round ${a.round.toBase58()}`;
    case "closeRound":
      return `close round ${feedName(s, a.feed)} ${iso(a.windowStart)}`;
    case "withdraw":
      return `withdraw liquidity from pm-AMM market ${a.holding.pmAmmMarketAddress.toBase58()}`;
    case "claimResiduals":
      return `claim residuals of pm-AMM market ${a.holding.pmAmmMarketAddress.toBase58()}`;
    case "redeemPair":
      return `redeem ${a.amount} YES+NO pairs of pm-AMM market ${a.holding.pmAmmMarketAddress.toBase58()}`;
    case "closeTokenAccounts":
      return `close the empty ${a.accounts.join(" and ")} token account(s) of pm-AMM market ${a.holding.pmAmmMarketAddress.toBase58()}`;
    case "redeem":
      return `redeem outcome tokens of pm-AMM market ${a.holding.pmAmmMarketAddress.toBase58()}`;
    case "resolve":
      return `resolve market ${a.market.address.toBase58()} from ${iso(a.market.market.windowStart)}`;
    case "sweepFees":
      return `sweep ${(Number(a.amount) / 1e6).toFixed(6)} mUSDC of creator fees to the reward vault`;
    case "openMarket": {
      const f = s.feeds.get(a.feed.toBase58());
      return `open market ${f ? feedTag(f) : a.feed.toBase58()} >${a.threshold} at ${iso(a.windowStart)}`;
    }
  }
}
