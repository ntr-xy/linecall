// A player's account: what the app needs from a wallet that plays. A Privy wallet and the in-browser simulation
// implement it; screens never know which one they hold.
import type { Market } from "../api/types";
import type { ExitPlan } from "@parallax/chain/directions";
import type { Held, Side } from "../game/ticket";

export type { ExitPlan, Held, Side };
export type Balances = { usdc: bigint; sol: bigint };
export type Sent = { signature: string };

export type AccountKind = "privy" | "simulated";

export interface PlayerAccount {
  readonly kind: AccountKind;
  readonly address: string;
  balances(): Promise<Balances>;
  /**
   * Make a fresh account able to trade (play mUSDC and fee SOL). Resolves with balances that can trade, or rejects
   * with a FundingError (funding.ts) saying what went wrong and when asking again can work; never reports ready on a
   * partial funding.
   */
  fund(): Promise<Balances>;
  /** Sign `message` with the wallet's key, with no confirmation screen: the press that asked is the confirmation. */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /** Buy `side` with `amount` mUSDC (base units); the swap fails rather than pay out less than `minOutput`. */
  buy(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent>;
  /**
   * Cash a ticket out while its market still takes trades, in one transaction, as `plan` says (`planExit`,
   * @parallax/chain/directions): every YES and NO pair redeemed for one mUSDC, and the larger side's excess sold back,
   * or kept when pm-AMM would pay nothing for it (it rides to the payout). The wallet must hold exactly what the plan
   * was made for (else TicketChanged: nothing is sent, and the caller quotes again); the sale fails rather than receive
   * less than `minOutput` (unused with no sale), and the market refuses a sale once trading has closed. With nothing
   * kept, the ticket's outcome accounts close, so their rent comes back.
   */
  cashOut(market: Market, plan: ExitPlan, minOutput: bigint): Promise<Sent>;
  /**
   * Collect a resolved market's ticket: winning shares pay one mUSDC each, losing ones are burned for nothing, and the
   * outcome accounts close (their rent comes back). Null when the wallet holds no outcome accounts for it (already
   * collected): nothing was sent.
   */
  collect(market: Market): Promise<Sent | null>;
  /**
   * What the wallet holds of each pm-AMM market's outcome tokens now (0 where it has no account), by market, read in
   * one batch: the chain's own answer, which the API's index trails (it reads a settled market's history rarely).
   */
  holdings(pmAmmMarkets: readonly string[]): Promise<Map<string, Held>>;
}

/** Below these an account cannot trade: one swap's fee SOL, and a minimum stake. */
export const PLAYABLE = { usdc: 1_000_000n, sol: 5_000_000n } as const;
export const canPlay = (b: Balances): boolean => b.usdc >= PLAYABLE.usdc && b.sol >= PLAYABLE.sol;

/** A cash-out quoted for one holding while the wallet holds another, of either side (a trade the index had not seen). */
export class TicketChanged extends Error {
  override name = "TicketChanged";
  constructor(readonly holds: Held) {
    super("Your position changed since the quote. Quoting again.");
  }
}
