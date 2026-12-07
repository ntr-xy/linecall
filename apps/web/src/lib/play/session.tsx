// The player's session: the account the app plays with (its seat, seat.ts), funded on the first press (not on page
// load, so a visitor who only watches costs the drip nothing), and the trades it sends. One provider at the root;
// screens call usePlayer() (null until the seat is ready) or, where a wallet is required, useReadyPlayer(), and never
// see which kind of account it is.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Market } from "../api/types";
import { canPlay, type Balances, type PlayerAccount, type Sent, type Side } from "./account";
import { FundingError } from "./funding";
import { useSeat } from "./seat";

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

export function PlayerProvider({ children }: { children: ReactNode }) {
  const seat = useSeat();
  const account = seat.kind === "ready" ? seat.account : null;
  const address = account?.address ?? "";
  const qc = useQueryClient();
  const balancesKey = useMemo(() => ["balances", address] as const, [address]);
  const balances = useQuery({
    queryKey: balancesKey,
    queryFn: () => account!.balances(),
    refetchInterval: 8_000,
    enabled: account !== null,
  });
  const [funding, setFunding] = useState<Funding>({ state: "idle" });

  const refresh = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: balancesKey }),
      qc.invalidateQueries({ queryKey: ["wallet", address] }),
      qc.invalidateQueries({ queryKey: ["markets"] }),
      qc.invalidateQueries({ queryKey: ["quote"] }),
    ]);
  }, [qc, balancesKey, address]);

  const ensureFunded = useCallback(async () => {
    if (!account) throw new Error("the play wallet isn't ready yet");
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
    mutationFn: async (v: {
      account: PlayerAccount;
      market: Market;
      side: Side;
      amount: bigint;
      minOutput: bigint;
    }) => {
      await ensureFunded();
      return v.account.buy(v.market, v.side, v.amount, v.minOutput);
    },
    onSettled: refresh,
  });
  const collectM = useMutation({
    mutationFn: (v: { account: PlayerAccount; market: Market }) => v.account.collect(v.market),
    onSettled: refresh,
  });

  const value: Player | null = account && {
    account,
    balances: balances.data,
    playable: balances.data !== undefined && canPlay(balances.data),
    funding,
    ensureFunded,
    buy: (market, side, amount, minOutput) => buyM.mutateAsync({ account, market, side, amount, minOutput }),
    collect: (market) => collectM.mutateAsync({ account, market }),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The player, or null while the seat is starting (or its wallet failed: useSeat says which). */
export const usePlayer = (): Player | null => useContext(Ctx);

/** The player, where a ready wallet is a precondition (a component only mounted for a player with tickets, say). */
export function useReadyPlayer(): Player {
  const p = useContext(Ctx);
  if (!p) throw new Error("this needs the play wallet, which isn't ready yet");
  return p;
}
