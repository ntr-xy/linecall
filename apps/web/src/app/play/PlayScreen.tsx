import { cabTitle } from "@/lib/cabs";
import { clock } from "@/lib/game/time";
import { TopBar } from "../shell/TopBar";
import { CabScreen } from "./CabScreen";
import { Deck } from "./Deck";
import { RoundBoard } from "./RoundBoard";
import { StageLamps } from "./StageRail";
import { HighScores, Tickets } from "./Tickets";
import { usePlay } from "./usePlay";
import { Fault, Loading } from "../shell/States";

export function PlayScreen({ feed }: { feed: string }) {
  const { play, error } = usePlay(feed);
  if (error) return <Fault title="CAB OUT OF ORDER" error={error} />;
  if (!play) return <Loading />;
  const { view, cab } = play;
  const trade = view.trade;
  return (
    <div className="flex min-h-dvh flex-col">
      <TopBar feed={play.feed.name} cab={cabTitle(cab)} />
      <main className="grid flex-1 gap-5 px-3 pb-5 pt-5 sm:px-6 lg:grid-cols-[300px_minmax(0,1fr)_330px] lg:grid-rows-[1fr_auto]">
        <div className="order-4 lg:order-1">
          <RoundBoard play={play} />
        </div>
        <div className="order-1 flex min-w-0 flex-col gap-3 lg:order-2">
          {/* Sized to the viewport's height on a desktop, so the question and stage rail stay above the deck. */}
          <div className="mx-auto w-full lg:max-w-[calc((100dvh-560px)*16/9+60px)]">
            <CabScreen play={play} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1.5">
            <h1 className="min-w-0 basis-full font-display sm:basis-auto sm:flex-1 lg:basis-0 text-[clamp(1.5rem,2.1vw,1.9rem)] font-black uppercase leading-none">
              {trade
                ? `Over ${trade.market.threshold} cars in the ${clock(trade.round.windowStart, cab.timeZone)} minute?`
                : view.open || view.nextWindow === null
                  ? `${cab.place}${cab.city ? `, ${cab.city}` : ""}`
                  : `Opens ${clock(view.nextWindow, cab.timeZone)} ${cab.zoneLabel}`}
            </h1>
            <div className="flex shrink-0 items-center gap-3">
              {trade && <span className="whitespace-nowrap text-sm font-bold">{trade.market.trades} plays</span>}
              <StageLamps play={play} />
            </div>
          </div>
        </div>
        <div className="order-3 flex flex-col gap-5 lg:order-3">
          <Tickets play={play} />
          <HighScores />
        </div>
        {/* Under the screen on a phone; across the cabinet's foot, always in reach, on a desktop. */}
        <div className="order-2 -mx-3 sm:-mx-6 lg:sticky lg:bottom-0 lg:z-10 lg:order-4 lg:col-span-3 lg:-mb-5 lg:self-end">
          <Deck play={play} />
        </div>
      </main>
    </div>
  );
}
