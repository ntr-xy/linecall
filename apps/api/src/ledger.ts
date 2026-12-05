// Each wallet's ledger per market of ours, from its recorded pm-AMM flows only (DESIGN.md §4), and the profit of a
// ledger on a resolved market. Transfers, the drip and anything else outside a pm-AMM instruction's own subtree never
// reach a ledger. Valuing unresolved markets needs pm-AMM's maths (the leaderboard slice).

import type { Database } from "bun:sqlite";

/** A wallet's net flows on one market (base units). */
export type Ledger = { wallet: string; pmAmmMarket: string; collateral: bigint; yes: bigint; no: bigint };

/** Every (wallet, market) ledger, summed as bigint from the stored decimal flows. */
export function ledgers(db: Database): Ledger[] {
  const rows = db
    .query("SELECT trader, pm_amm_market, collateral, yes, no FROM pm_flows ORDER BY trader, pm_amm_market")
    .all() as { trader: string; pm_amm_market: string; collateral: string; yes: string; no: string }[];
  const out = new Map<string, Ledger>();
  for (const r of rows) {
    const key = `${r.trader} ${r.pm_amm_market}`;
    let l = out.get(key);
    if (!l) {
      l = { wallet: r.trader, pmAmmMarket: r.pm_amm_market, collateral: 0n, yes: 0n, no: 0n };
      out.set(key, l);
    }
    l.collateral += BigInt(r.collateral);
    l.yes += BigInt(r.yes);
    l.no += BigInt(r.no);
  }
  return [...out.values()];
}

/** The ledger's value if the market resolves `side`: collateral plus that side's tokens, one unit each. */
const valueIf = (l: Ledger, side: "yes" | "no") => l.collateral + (side === "yes" ? l.yes : l.no);

/**
 * Profit of a ledger on a market resolved `winner`. A negative token net means the wallet disposed of tokens its
 * ledger never saw it acquire (a transfer in, say): then the ledger is valued at its worse outcome, so gifted tokens
 * can never show a gain.
 */
export function resolvedProfit(l: Ledger, winner: "yes" | "no"): bigint {
  if (l.yes >= 0n && l.no >= 0n) return valueIf(l, winner);
  const [a, b] = [valueIf(l, "yes"), valueIf(l, "no")];
  return a < b ? a : b;
}
