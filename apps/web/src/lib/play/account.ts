// A player's account: what the app needs from a wallet that plays. A Privy wallet and the in-browser simulation
// implement it; screens never know which one they hold.
import type { Market } from "../api/types";
import type { Side } from "../game/ticket";

export type { Side };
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
   * Sell `amount` shares of `side` (base units) back to the market for mUSDC while it still takes trades (cashing out);
   * the swap fails rather than pay less than `minOutput`, and the market refuses it once trading has closed (the
   * window's start). Selling every share held also closes the ticket's outcome accounts, so their rent comes back.
   */
  sell(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent>;
  /**
   * Collect a resolved market's ticket: winning shares pay one mUSDC each, losing ones are burned for nothing, and the
   * outcome accounts close (their rent comes back). Null when the wallet holds no outcome accounts for it (already
   * collected): nothing was sent.
   */
  collect(market: Market): Promise<Sent | null>;
}

/** Below these an account cannot trade: one swap's fee SOL, and a minimum stake. */
export const PLAYABLE = { usdc: 1_000_000n, sol: 5_000_000n } as const;
export const canPlay = (b: Balances): boolean => b.usdc >= PLAYABLE.usdc && b.sol >= PLAYABLE.sol;
