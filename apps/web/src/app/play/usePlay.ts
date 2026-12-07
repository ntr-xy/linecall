// The play screen's state: the cabinet, plus the player's tickets.
import { useQuery } from "@tanstack/react-query";
import type { Wallet } from "@/lib/api/types";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab, type CabState } from "@/lib/data/useCab";
import { usePlayer } from "@/lib/play/session";

export type Play = CabState & { wallet: Wallet | undefined };

export function usePlay(feedName: string): { play: Play | null; error: Error | null } {
  const source = useDataSource();
  const player = usePlayer();
  const { cab, error } = useCab(feedName);
  const wallet = useQuery(q.wallet(source, player.account.address));
  return { play: cab ? { ...cab, wallet: wallet.data } : null, error: error ?? wallet.error ?? null };
}
