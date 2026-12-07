// The player's session: the account the app plays with, funded on the first press (not on page load, so a visitor
// who only watches costs the drip nothing), and the trades it sends. One provider at the root; screens call
// usePlayer() and never see which kind of account it is.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Market } from "../api/types";
import { canPlay, type Balances, type PlayerAccount, type Sent, type Side } from "./account";
import { FundingError } from "./funding";

export type Funding = { state: "idle" } | { state: "funding" } | { state: "failed"; error: FundingError };

export type Player = {
  account: PlayerAccount;
  balances: Balances | undefined;
  /** Whether the account can trade now. */
  playable: boolean;
  funding: Funding;
  /** Fund the account if it cannot trade yet; resolves when it can. */
  ensureFunded(): Promise<void>;
  buy(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent>;
  collect(market: Market): Promise<Sent>;
};

const Ctx = createContext<Player | null>(null);

export function PlayerProvider({ account, children }: { account: PlayerAccount; children: ReactNode }) {
  const qc = useQueryClient();
  const balancesKey = useMemo(() => ["balances", account.address] as const, [account.address]);
  const balances = useQuery({ queryKey: balancesKey, queryFn: () => account.balances(), refetchInterval: 8_000 });
  const [funding, setFunding] = useState<Funding>({ state: "idle" });

  const refresh = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: balancesKey }),
      qc.invalidateQueries({ queryKey: ["wallet", account.address] }),
      qc.invalidateQueries({ queryKey: ["markets"] }),
      qc.invalidateQueries({ queryKey: ["quote"] }),
    ]);
  }, [qc, balancesKey, account.address]);

  const ensureFunded = useCallback(async () => {
    const now = await account.balances();
    if (canPlay(now)) return;
    setFunding({ state: "funding" });
    try {
      qc.setQueryData(balancesKey, await account.fund());
      setFunding({ state: "idle" });
    } catch (e) {
      // Anything but the account's own FundingError (a balance read failing, say) may be retried at once.
      const error =
        e instanceof FundingError ? e : new FundingError(e instanceof Error ? e.message : String(e), { kind: "now" });
      setFunding({ state: "failed", error });
      throw error;
    }
  }, [account, qc, balancesKey]);

  const buyM = useMutation({
    mutationFn: async (v: { market: Market; side: Side; amount: bigint; minOutput: bigint }) => {
      await ensureFunded();
      return account.buy(v.market, v.side, v.amount, v.minOutput);
    },
    onSettled: refresh,
  });
  const collectM = useMutation({ mutationFn: (m: Market) => account.collect(m), onSettled: refresh });

  const value: Player = {
    account,
    balances: balances.data,
    playable: balances.data !== undefined && canPlay(balances.data),
    funding,
    ensureFunded,
    buy: (market, side, amount, minOutput) => buyM.mutateAsync({ market, side, amount, minOutput }),
    collect: (market) => collectM.mutateAsync(market),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePlayer(): Player {
  const p = useContext(Ctx);
  if (!p) throw new Error("usePlayer outside PlayerProvider");
  return p;
}
