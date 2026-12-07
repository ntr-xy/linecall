// Collecting a winning ticket, with its feedback: one place for the ticket list and the CRT's payout moment.
import { useState } from "react";
import type { Market } from "../api/types";
import { fmtUsdc } from "../game/money";
import { notify } from "../notice";
import { play as sound } from "../sound";
import { usePlayer } from "./session";

export function useCollect(): { collect(market: Market, pays: bigint): Promise<void>; busy: boolean } {
  const player = usePlayer();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async collect(market, pays) {
      setBusy(true);
      try {
        await player.collect(market);
        sound("coin");
        notify("ok", "Collected", `${fmtUsdc(pays)} mUSDC added`);
      } catch (e) {
        sound("error");
        notify("error", "Couldn't collect", e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
  };
}
