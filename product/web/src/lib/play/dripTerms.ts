// What the drip gives a player, as the API states it (GET /v1/drip): the stake each send carries and how soon a
// player who ran out may have another. Read rather than written into the copy, so the words follow the API's settings.
import { useQuery } from "@tanstack/react-query";
import { fmtUsdc } from "../game/money";
import { API_URL, DATA_SOURCE } from "../env";

export type DripTerms = { stake: string; refillHours: number };

export function useDripTerms(): DripTerms | null {
  const q = useQuery({
    queryKey: ["drip-terms"],
    enabled: DATA_SOURCE === "api",
    staleTime: 10 * 60_000,
    queryFn: async (): Promise<DripTerms | null> => {
      const res = await fetch(new URL("/v1/drip", API_URL));
      if (!res.ok) return null;
      const body = (await res.json()) as { enabled?: boolean; collateral?: string; continueSecs?: number };
      if (!body.enabled || !body.collateral || !body.continueSecs) return null;
      return { stake: fmtUsdc(BigInt(body.collateral)), refillHours: Math.round(body.continueSecs / 3600) };
    },
  });
  return q.data ?? null;
}

/** The play-money rule in one sentence, with the API's numbers when it has said them. */
export const playMoneyRule = (t: DripTerms | null): string =>
  t
    ? `You get ${t.stake} mUSDC when you sign in, and ${t.stake} more every ${t.refillHours} hours once you run out.`
    : "You get free play money when you sign in, and more once you run out.";
