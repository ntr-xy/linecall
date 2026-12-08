// Entering arcade initials: checked here with the API's own rules (@parallax/core initials.ts), signed by the
// player's wallet (no confirmation screen: ENTER is the confirmation), published, and shown on every board at once.
import { initialsDenied, initialsMessage, initialsValid } from "@parallax/core";
import { base58 } from "@scure/base";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useDataSource } from "../data/source";
import { nowSecs } from "../game/time";
import { notify } from "../notice";
import { play as sound } from "../sound";
import { useReadyPlayer } from "./session";

export function useClaimInitials(): { claim(initials: string): Promise<boolean>; busy: boolean; error: string | null } {
  const source = useDataSource();
  const player = useReadyPlayer();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    busy,
    error,
    async claim(initials) {
      if (!initialsValid(initials)) return fail("Three letters or digits, A to Z and 0 to 9.");
      if (initialsDenied(initials)) return fail("Those initials aren't allowed. Pick others.");
      setBusy(true);
      setError(null);
      try {
        const body = { wallet: player.account.address, initials, at: nowSecs() };
        const signature = await player.account.signMessage(new TextEncoder().encode(initialsMessage(body)));
        await source.claimInitials({ ...body, signature: base58.encode(signature) });
        await Promise.all(
          [["wallet"], ["leaderboard"], ["trades"]].map((queryKey) => qc.invalidateQueries({ queryKey })),
        );
        sound("coin");
        notify("ok", `${initials} on the board`, "your initials show on the leaderboard and live trades");
        return true;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
  };

  function fail(message: string): false {
    sound("error");
    setError(message);
    return false;
  }
}
