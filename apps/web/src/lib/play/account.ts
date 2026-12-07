// A player's account: what the app needs from a wallet that plays. The burner, a Privy wallet and the in-browser
// simulation implement it; screens never know which one they hold.
import type { Market } from "../api/types";
import type { Side } from "../game/ticket";

export type { Side };
export type Balances = { usdc: bigint; sol: bigint };
export type Sent = { signature: string };

export type AccountKind = "burner" | "privy" | "simulated";

export interface PlayerAccount {
  readonly kind: AccountKind;
  readonly address: string;
  balances(): Promise<Balances>;
  /**
   * Make a fresh account able to trade (play mUSDC and fee SOL). Resolves with balances that can trade, or rejects
   * naming every funding problem; never reports ready on a partial funding.
   */
  fund(): Promise<Balances>;
  /** Buy `side` with `amount` mUSDC (base units); the swap fails rather than pay out less than `minOutput`. */
  buy(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent>;
  /** Redeem winning shares of a resolved market for mUSDC. */
  collect(market: Market): Promise<Sent>;
}

/** Below these an account cannot trade: one swap's fee SOL, and a minimum stake. */
export const PLAYABLE = { usdc: 1_000_000n, sol: 5_000_000n } as const;
export const canPlay = (b: Balances): boolean => b.usdc >= PLAYABLE.usdc && b.sol >= PLAYABLE.sol;
