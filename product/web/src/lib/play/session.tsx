// The player's session: the account the app plays with (its seat, seat.ts), and the trades it sends. A brand-new
// signed-in wallet (no SOL, no mUSDC: just made by the sign-in) is funded on arrival, its welcome stake; anything else
// (a continue for a player who ran out, clearing settled tickets for their rent) waits for START, so watching costs
// the drip nothing and no transaction is sent without a press. One provider at the root;
// screens call usePlayer() (null until the seat is ready) or, where a wallet is required, useReadyPlayer(), and never
// see which kind of account it is.
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Market } from "../api/types";
import type { DataSource } from "../api/source";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { canPlay, PLAYABLE, type Balances, type ExitPlan, type PlayerAccount, type Sent, type Side } from "./account";
import { notify } from "../notice";
import { FundingError } from "./funding";
import { reclaimSettled } from "./reclaim";
import { useSeat } from "./seat";

export type Funding =
  | { state: "idle" }
  /** Clearing settled tickets: their outcome accounts' rent comes back as fee SOL. */
  | { state: "reclaiming"; tickets: number }
  | { state: "funding" }
  | { state: "failed"; error: FundingError };

export type Player = {
  account: PlayerAccount;
  balances: Balances | undefined;
  /** Whether the account can trade now. */
  playable: boolean;
  funding: Funding;
  /** Fund the account if it cannot trade yet; resolves when it can. */
  ensureFunded(): Promise<void>;
  buy(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent>;
  /** Cash a ticket out (PlayerAccount.cashOut). Sent as is, with no funding step (see cashOutM). */
  cashOut(market: Market, plan: ExitPlan, minOutput: bigint): Promise<Sent>;
  collect(market: Market): Promise<Sent | null>;
};

const Ctx = createContext<Player | null>(null);

export function PlayerProvider({ children }: { children: ReactNode }) {
  const seat = useSeat();
  const account = seat.kind === "ready" ? seat.account : null;
  const address = account?.address ?? "";
  const qc = useQueryClient();
  const source = useDataSource();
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
      qc.invalidateQueries({ queryKey: ["holding", address] }),
      qc.invalidateQueries({ queryKey: ["markets"] }),
      qc.invalidateQueries({ queryKey: ["quote"] }),
    ]);
  }, [qc, balancesKey, address]);

  const ensureFunded = useCallback(async () => {
    if (!account) throw new Error("the wallet isn't ready yet");
    try {
      let now = await account.balances();
      if (canPlay(now)) return;
      // Each market's outcome accounts hold ~0.004 SOL of rent, returned only when its ticket is collected: a player
      // whose fee SOL sits in settled tickets (lost ones included: collecting burns them for nothing) gets it back
      // first, before the drip is asked for anything.
      if (now.sol < PLAYABLE.sol) {
        const settled = await settledTickets(qc, source, account.address);
        if (settled.length > 0) {
          setFunding({ state: "reclaiming", tickets: settled.length });
          // A ticket that will not collect is told, and the funding goes on (reclaim.ts).
          const failed = await reclaimSettled(account, settled);
          if (failed.length > 0)
            notify(
              "error",
              `Couldn't clear ${failed.length} old trade${failed.length === 1 ? "" : "s"}`,
              failed[0]!.error,
            );
          await refresh();
          now = await account.balances();
          if (canPlay(now)) {
            qc.setQueryData(balancesKey, now);
            setFunding({ state: "idle" });
            return;
          }
        }
      }
      setFunding({ state: "funding" });
      qc.setQueryData(balancesKey, await account.fund());
      setFunding({ state: "idle" });
    } catch (e) {
      // Anything but the account's own FundingError (a balance read failing, say) may be retried at once.
      const error =
        e instanceof FundingError ? e : new FundingError(e instanceof Error ? e.message : String(e), { kind: "now" });
      setFunding({ state: "failed", error });
      throw error;
    }
  }, [account, qc, source, balancesKey, refresh]);

  // A new wallet's funding state is its own: a sign-out and another player's sign-in never inherit a refusal.
  useEffect(() => setFunding({ state: "idle" }), [address]);
  // The welcome stake, on arrival: only for a wallet holding nothing at all (the one the sign-in just made), asked once
  // per wallet (a refusal shows on the deck's coin slot, and START asks again). The simulation's player starts funded.
  const welcomed = useRef<string | null>(null);
  const brandNew = balances.data !== undefined && balances.data.sol === 0n && balances.data.usdc === 0n;
  useEffect(() => {
    if (!account || account.kind !== "privy" || !brandNew || welcomed.current === account.address) return;
    welcomed.current = account.address;
    ensureFunded().then(
      () => notify("ok", "Play money in", "Free devnet mUSDC to trade with. It has no value."),
      () => {}, // the refusal is in `funding` (failed), which the deck's coin slot shows with its retry
    );
  }, [account, brandNew, ensureFunded]);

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
  // No funding step: canPlay gates a stake (play mUSDC and the SOL a first buy's accounts take), and a seller may hold no
  // mUSDC at all, so it would ask the drip for money the cash-out does not need. It needs only its signature fee
  // (and, for a wallet that closed it elsewhere, the collateral account's rent), from the SOL that paid for the buy;
  // and it returns the ticket's rent besides. A wallet short of the fee is refused by the chain, which says so.
  const cashOutM = useMutation({
    mutationFn: (v: { account: PlayerAccount; market: Market; plan: ExitPlan; minOutput: bigint }) =>
      v.account.cashOut(v.market, v.plan, v.minOutput),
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
    cashOut: (market, plan, minOutput) => cashOutM.mutateAsync({ account, market, plan, minOutput }),
    collect: (market) => collectM.mutateAsync({ account, market }),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The player's tickets on markets that have paid out and still hold outcome tokens (won or lost), freshly read. */
async function settledTickets(qc: QueryClient, source: DataSource, address: string): Promise<Market[]> {
  const [wallet, markets] = await Promise.all([
    qc.fetchQuery({ ...q.wallet(source, address), staleTime: 0 }),
    qc.fetchQuery({ ...q.allMarkets(source), staleTime: 0 }),
  ]);
  return wallet.markets.flatMap((p) => {
    const m = markets.find((x) => x.address === p.market);
    const holds = BigInt(p.yes) > 0n || BigInt(p.no) > 0n;
    return m && m.status !== "unresolved" && holds ? [m] : [];
  });
}

/** The player, or null while the seat is starting (or its wallet failed: useSeat says which). */
export const usePlayer = (): Player | null => useContext(Ctx);

/** The player, where a ready wallet is a precondition (a component only mounted for a player with tickets, say). */
export function useReadyPlayer(): Player {
  const p = useContext(Ctx);
  if (!p) throw new Error("this needs the wallet, which isn't ready yet");
  return p;
}
