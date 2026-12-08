// The play screen's state: the cabinet, the player's tickets, and the one round on stage for this player.
import { useOwnWallet } from "@/lib/play/ownWallet";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { RoundDetail, Wallet } from "@/lib/api/types";
import { featured, type Featured } from "@/lib/game/feature";
import { stageOf, type Stage } from "@/lib/game/stage";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab, type CabState } from "@/lib/data/useCab";
import { useMyRounds } from "@/lib/play/calls";
import { usePlayer } from "@/lib/play/session";

export type Play = CabState & {
  wallet: Wallet | undefined;
  /** The round on stage, and what it is doing (with its commits and reveals counted). */
  stage: { featured: Featured; stage: Stage | null; detail: RoundDetail | undefined };
  /** Step from a running journey to the next bet, and back. */
  preferBet: boolean;
  setPreferBet(v: boolean): void;
};

export function usePlay(feedName: string): { play: Play | null; error: Error | null } {
  const source = useDataSource();
  const player = usePlayer();
  const { cab, error } = useCab(feedName);
  // Until the wallet is seated the round plays with no tickets of the player's.
  const wallet = useOwnWallet(player?.account ?? null);
  const calls = useMyRounds();
  const [preferBet, setPreferBet] = useState(false);
  const f: Featured | null = cab
    ? featured({ view: cab.view, positions: wallet.data?.markets ?? [], calls, now: cab.now, preferBet })
    : null;
  const row = f && f.mode !== "closed" ? f.row : null;
  const detail = useQuery({ ...q.round(source, row?.round.address ?? ""), enabled: row !== null });
  if (!cab || !f) return { play: null, error: error ?? wallet.error ?? null };
  const d = row && detail.data?.address === row.round.address ? detail.data : undefined;
  const stage = row
    ? stageOf({
        round: d ?? row.round,
        market: row.market,
        windowSecs: cab.windowSecs,
        quorum: cab.feed.quorum,
        now: cab.now,
      })
    : null;
  return {
    play: { ...cab, wallet: wallet.data, stage: { featured: f, stage, detail: d }, preferBet, setPreferBet },
    error: error ?? wallet.error ?? null,
  };
}
