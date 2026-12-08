// The player's own wallet as screens show it: the API's index of it, with every position the index shows won and not
// yet collected read from the chain instead. Collecting is the one change to a settled market a player waits to see,
// and the index reads a settled market's history rarely (PARALLAX_SETTLED_POLL_SECS), so after a collect it would
// offer COLLECT again for hours, refresh after refresh. The chain says at once: claim_winnings burns both sides and
// closes the accounts. Only won positions are read (a lost one shows the same whether cleared or not), all in one
// batch, and only while the index shows any.
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { Market, Wallet } from "../api/types";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import type { Held, PlayerAccount } from "./account";

/** The pm-AMM markets of the positions the index shows won and still holding winning tokens (sorted: a stable key). */
export function unpaidWins(wallet: Wallet, markets: readonly Market[]): string[] {
  const status = new Map(markets.map((m) => [m.address, m.status]));
  return wallet.markets
    .filter((p) => {
      const s = p.market === null ? undefined : status.get(p.market);
      return p.resolved && ((s === "yes" && BigInt(p.yes) > 0n) || (s === "no" && BigInt(p.no) > 0n));
    })
    .map((p) => p.pmAmmMarket)
    .sort();
}

/**
 * The wallet with each position in `chain` (by pm-AMM market) holding what the chain says. Callers read only
 * unpaidWins' markets; a position not read keeps the index's holding.
 */
export function withHoldings(wallet: Wallet, chain: ReadonlyMap<string, Held>): Wallet {
  const markets = wallet.markets.map((p) => {
    const h = chain.get(p.pmAmmMarket);
    return h ? { ...p, yes: String(h.yes), no: String(h.no) } : p;
  });
  return { ...wallet, markets };
}

/** The player's wallet (react-query's result for it), its won positions' holdings as the chain has them. */
export function useOwnWallet(
  account: PlayerAccount | null,
): Pick<UseQueryResult<Wallet>, "error" | "isPending"> & { data: Wallet | undefined } {
  const source = useDataSource();
  const address = account?.address ?? "";
  const wallet = useQuery({ ...q.wallet(source, address), enabled: account !== null });
  const markets = useQuery({ ...q.allMarkets(source), enabled: account !== null });
  const unpaid = wallet.data && markets.data ? unpaidWins(wallet.data, markets.data) : [];
  const chain = useQuery({
    queryKey: ["holding", address, unpaid.join(",")],
    queryFn: () => account!.holdings(unpaid),
    enabled: account !== null && unpaid.length > 0,
    staleTime: 30_000,
    retry: 1,
  });
  // A read not in yet, or failed, leaves the index's holdings: never shown collected without the chain saying so.
  const data = wallet.data && (chain.data ? withHoldings(wallet.data, chain.data) : wallet.data);
  return { data, error: wallet.error, isPending: wallet.isPending };
}
