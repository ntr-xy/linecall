// Profit from recorded trades (DESIGN.md §4). A wallet's ledger on a market of ours sums its attributed pm-AMM flows
// only; transfers, the drip and anything else outside a pm-AMM instruction's own subtree never reach it. Its open
// liquidity position (if any) adds what withdrawing it would release now. The holding is then valued:
//
//   resolved      collateral + the winning side's tokens, one unit each;
//   unresolved    collateral + what exiting now would return: equal YES and NO redeemed one for one, the rest sold
//                 into the pool with pm-AMM's own maths (@parallax/chain's pm-amm-math), after the position's own
//                 withdrawal; a sale the program would refuse is worth 0;
//   either        with a negative token net (tokens disposed of that the ledger never saw acquired), or past the
//                 market's end awaiting resolution: the worse of the two outcomes.

import type { Database } from "bun:sqlite";
import {
  decodeLpPosition,
  decodePmAmmMarket,
  lpResiduals,
  lpWithdrawal,
  PM_AMM_PROGRAM_ID,
  PmAmmMathError,
  quoteSwap,
  type LpPosition,
  type PmAmmMarket,
  type PmAmmSupplies,
} from "@parallax/chain";

/** A wallet's net flows on one market (base units). */
export type Ledger = {
  wallet: string;
  pmAmmMarket: string;
  collateral: bigint;
  yes: bigint;
  no: bigint;
  /** Outcome tokens the wallet acquired, each side summed over its flows that added tokens: the side it played. */
  bought: { yes: bigint; no: bigint };
  /**
   * Outcome tokens it disposed of before any payout (swaps out and pair redemptions, never the payout claim): a ticket
   * cashed out, still known once the market has paid.
   */
  sold: { yes: bigint; no: bigint };
};

/** Every (wallet, market) ledger, summed as bigint from the stored decimal flows. */
export function ledgers(db: Database, wallet?: string): Ledger[] {
  const rows = (
    wallet === undefined
      ? db.query("SELECT trader, pm_amm_market, kind, collateral, yes, no FROM pm_flows").all()
      : db.query("SELECT trader, pm_amm_market, kind, collateral, yes, no FROM pm_flows WHERE trader = ?").all(wallet)
  ) as { trader: string; pm_amm_market: string; kind: string; collateral: string; yes: string; no: string }[];
  const out = new Map<string, Ledger>();
  for (const r of rows) {
    const key = `${r.trader} ${r.pm_amm_market}`;
    let l = out.get(key);
    if (!l) {
      l = {
        wallet: r.trader,
        pmAmmMarket: r.pm_amm_market,
        collateral: 0n,
        yes: 0n,
        no: 0n,
        bought: { yes: 0n, no: 0n },
        sold: { yes: 0n, no: 0n },
      };
      out.set(key, l);
    }
    l.collateral += BigInt(r.collateral);
    const yes = BigInt(r.yes);
    const no = BigInt(r.no);
    l.yes += yes;
    l.no += no;
    if (yes > 0n) l.bought.yes += yes;
    if (no > 0n) l.bought.no += no;
    if (r.kind === "swap" || r.kind === "redeemPair") {
      if (yes < 0n) l.sold.yes -= yes;
      if (no < 0n) l.sold.no -= no;
    }
  }
  return [...out.values()].sort((a, b) =>
    a.wallet === b.wallet ? a.pmAmmMarket.localeCompare(b.pmAmmMarket) : a.wallet.localeCompare(b.wallet),
  );
}

type Holding = { collateral: bigint; yes: bigint; no: bigint };

/** The holding's value if the market resolves `side`: collateral plus that side's tokens, one unit each. */
const valueIf = (h: Holding, side: "yes" | "no") => h.collateral + (side === "yes" ? h.yes : h.no);
const worse = (h: Holding) => (valueIf(h, "yes") < valueIf(h, "no") ? valueIf(h, "yes") : valueIf(h, "no"));

/**
 * Profit of a holding on a market resolved `winner`. A negative token net means the wallet disposed of tokens its
 * ledger never saw it acquire (a transfer in, say): then it is valued at its worse outcome, so gifted tokens can never
 * show a gain.
 */
export function resolvedProfit(h: Holding, winner: "yes" | "no"): bigint {
  return h.yes >= 0n && h.no >= 0n ? valueIf(h, winner) : worse(h);
}

/** A market of ours as the valuation reads it. */
export type MarketState = { market: PmAmmMarket; supplies: PmAmmSupplies };

export type Valuation = {
  /** Resolved (realized) or not. */
  resolved: boolean;
  /** Tokens the open liquidity position would release now (withdrawn whole, or its residuals once resolved). */
  lp: { yes: bigint; no: bigint } | null;
  profit: bigint;
};

const orNull = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch (e) {
    if (e instanceof PmAmmMathError) return null;
    throw e;
  }
};

/** The ledger's profit on its market at chain time `now` (rules above). */
export function valueLedger(l: Ledger, state: MarketState, position: LpPosition | null, now: bigint): Valuation {
  let { market, supplies } = state;
  let lp: Valuation["lp"] = null;
  if (position !== null) {
    const release = market.resolved
      ? orNull(() => lpResiduals(market, position, now))
      : position.shares > 0n
        ? orNull(() => lpWithdrawal(market, position, position.shares, now))
        : orNull(() => lpResiduals(market, position, now));
    if (release !== null) {
      lp = { yes: release.yes, no: release.no };
      market = release.market;
      supplies = {
        ...supplies,
        yesSupply: supplies.yesSupply + release.yes,
        noSupply: supplies.noSupply + release.no,
      };
    }
  }
  const h: Holding = { collateral: l.collateral, yes: l.yes + (lp?.yes ?? 0n), no: l.no + (lp?.no ?? 0n) };
  if (market.resolved) {
    const winner = market.winningSide === 1 ? "yes" : market.winningSide === 2 ? "no" : null;
    // A resolved market without a winning side is not one pm-AMM leaves: value it at the worse outcome.
    return { resolved: true, lp, profit: winner === null ? worse(h) : resolvedProfit(h, winner) };
  }
  if (h.yes < 0n || h.no < 0n || now >= market.endTs) return { resolved: false, lp, profit: worse(h) };
  // Exit now: redeem pairs one for one, sell the rest.
  const pairs = h.yes < h.no ? h.yes : h.no;
  const [side, rest] = h.yes > h.no ? (["yesToUsdc", h.yes - pairs] as const) : (["noToUsdc", h.no - pairs] as const);
  const afterRedeem: PmAmmSupplies = {
    yesSupply: supplies.yesSupply - pairs,
    noSupply: supplies.noSupply - pairs,
    vault: supplies.vault - pairs,
  };
  const sold = rest > 0n ? (orNull(() => quoteSwap(market, afterRedeem, now, side, rest).received) ?? 0n) : 0n;
  return { resolved: false, lp, profit: h.collateral + pairs + sold };
}

/** Our markets' pm-AMM state as stored by the last reconcile. */
export function marketStates(db: Database): Map<string, MarketState> {
  const rows = db.query("SELECT address, data, yes_supply, no_supply, vault FROM pm_amm_market_accounts").all() as {
    address: string;
    data: Uint8Array;
    yes_supply: string;
    no_supply: string;
    vault: string;
  }[];
  return new Map(
    rows.map((r) => [
      r.address,
      {
        market: decodePmAmmMarket({ owner: PM_AMM_PROGRAM_ID, data: r.data }),
        supplies: { yesSupply: BigInt(r.yes_supply), noSupply: BigInt(r.no_supply), vault: BigInt(r.vault) },
      },
    ]),
  );
}

/** Liquidity positions by `${owner} ${pmAmmMarket}`. */
export function positions(db: Database): Map<string, LpPosition> {
  const rows = db.query("SELECT pm_amm_market, owner, data FROM lp_position_accounts").all() as {
    pm_amm_market: string;
    owner: string;
    data: Uint8Array;
  }[];
  return new Map(
    rows.map((r) => [`${r.owner} ${r.pm_amm_market}`, decodeLpPosition({ owner: PM_AMM_PROGRAM_ID, data: r.data })]),
  );
}
