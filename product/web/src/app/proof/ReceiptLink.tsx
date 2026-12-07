// A link to the receipt of the round a market settled on (it may have rolled past void windows to a later one). The
// round is looked up once by its window; until it is known, or if the API has none, nothing is shown.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { Market } from "@/lib/api/types";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";

export function useReceiptOf(market: Market): string | null {
  const source = useDataSource();
  const feed = market.feedName ?? "";
  const round = useQuery({ ...q.roundAt(source, feed, market.windowStart), enabled: feed !== "" });
  return round.data?.address ?? null;
}

export function ReceiptLink({
  market,
  children,
  className,
}: {
  market: Market;
  children: ReactNode;
  className?: string;
}) {
  const address = useReceiptOf(market);
  if (!address) return null;
  return (
    <Link to="/round/$address" params={{ address }} {...(className !== undefined && { className })}>
      {children}
    </Link>
  );
}
