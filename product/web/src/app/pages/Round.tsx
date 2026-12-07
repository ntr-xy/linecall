import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { cabOf, cabTitle } from "@/lib/cabs";
import { Receipt } from "../proof/Receipt";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading } from "../shell/States";

export function RoundPage() {
  const { address } = useParams({ from: "/round/$address" });
  const source = useDataSource();
  const round = useQuery(q.round(source, address));
  const name = round.data?.feedName ?? null;
  const feed = useQuery({ ...q.feed(source, name ?? ""), enabled: name !== null });
  const markets = useQuery({ ...q.markets(source, name ?? ""), enabled: name !== null });
  const error = round.error ?? feed.error ?? markets.error;
  if (error) return <Fault title="NO SUCH ROUND" error={error} />;
  if (!round.data || !feed.data || !markets.data) return <Loading />;
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={cabTitle(cabOf(feed.data))} />
      <div className="px-3 pt-8 sm:px-6">
        <Link
          to="/cab/$feed"
          params={{ feed: feed.data.name }}
          className="mx-auto mb-5 block w-fit text-sm font-extrabold tracking-[0.12em] underline"
        >
          <ArrowLeft aria-hidden className="mr-1 inline size-4 align-[-2px]" strokeWidth={3} />
          BACK TO THE CAB
        </Link>
        <Receipt round={round.data} feed={feed.data} markets={markets.data} />
      </div>
    </div>
  );
}
