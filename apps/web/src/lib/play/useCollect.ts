// Collecting winning tickets, with their feedback: one place for a ticket's COLLECT, the CRT's payout moment and the
// Me page's COLLECT ALL. Each market is its own transaction, sent one after another; a failure stops the run and says
// how far it got, so nothing is reported collected that was not.
import { useState } from "react";
import type { Market } from "../api/types";
import { fmtUsdc } from "../game/money";
import { notify } from "../notice";
import { play as sound } from "../sound";
import { useReadyPlayer } from "./session";

export type Winning = { market: Market; pays: bigint };

export function useCollect(): { collect(winnings: readonly Winning[]): Promise<void>; busy: boolean } {
  const player = useReadyPlayer();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async collect(winnings) {
      setBusy(true);
      let done = 0;
      let paid = 0n;
      try {
        // A ticket the index still shows unpaid may already be collected on chain (the index trails it): nothing is
        // sent for it, and it is not counted as paid now.
        for (const w of winnings) {
          if ((await player.collect(w.market)) === null) continue;
          done++;
          paid += w.pays;
        }
        if (done === 0) return notify("info", "Already collected", "the tickets update in a moment");
        sound("coin");
        notify("ok", done > 1 ? `Collected ${done} tickets` : "Collected", `${fmtUsdc(paid)} mUSDC added`);
      } catch (e) {
        sound("error");
        const why = e instanceof Error ? e.message : String(e);
        notify(
          "error",
          "Couldn't collect",
          done > 0 ? `${done} of ${winnings.length} collected (${fmtUsdc(paid)} mUSDC); then: ${why}` : why,
        );
      } finally {
        setBusy(false);
      }
    },
  };
}
