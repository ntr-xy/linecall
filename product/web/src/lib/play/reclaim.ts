// Clearing settled tickets for their rent: each market's outcome accounts hold ~0.004 SOL, returned only when its ticket
// is collected (a lost one is burned for nothing). Every ticket is tried; one that will not collect (the index and the
// chain disagree for a moment, say) does not stop the rest, and is reported, never dropped.
import type { Market } from "../api/types";
import type { PlayerAccount } from "./account";

/** Collects each of `settled`; resolves with what failed and why (empty when every one went, or had nothing left). */
export async function reclaimSettled(
  account: Pick<PlayerAccount, "collect">,
  settled: readonly Market[],
): Promise<{ market: Market; error: string }[]> {
  const failed: { market: Market; error: string }[] = [];
  for (const market of settled) {
    try {
      await account.collect(market);
    } catch (e) {
      failed.push({ market, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return failed;
}
