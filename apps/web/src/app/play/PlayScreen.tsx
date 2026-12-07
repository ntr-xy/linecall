import { cabTitle } from "@/lib/cabs";
import { recentCounts } from "@/lib/game/history";
import { TopBar } from "../shell/TopBar";
import { CabScreen } from "./CabScreen";
import { Deck } from "./Deck";
import { RoundBoard } from "./RoundBoard";
import { Question, stageLine } from "./Question";
import { RecentCounts } from "./RecentCounts";
import { LivePlays } from "./LivePlays";
import { HighScores, Tickets } from "./Tickets";
import { usePlay, type Play } from "./usePlay";
import { useStageCues } from "./useStageCues";
import { Fault, Loading } from "../shell/States";

export function PlayScreen({ feed }: { feed: string }) {
  const { play, error } = usePlay(feed);
  if (error) return <Fault title="CAB OUT OF ORDER" error={error} />;
  if (!play) return <Loading />;
  return <Playing play={play} />;
}

function Playing({ play }: { play: Play }) {
  useStageCues(play);
  const { view, cab } = play;
  const line = stageLine(play);
  return (
    <div className="flex min-h-dvh flex-col">
      <TopBar feed={play.feed.name} cab={cabTitle(cab)} />
      <main className="grid flex-1 gap-5 px-3 pb-5 pt-5 sm:px-6 lg:grid-cols-[300px_minmax(0,1fr)_330px] lg:grid-rows-[1fr_auto]">
        <div className="order-4 lg:order-1">
          <RoundBoard play={play} />
        </div>
        <div className="order-1 flex min-w-0 flex-col gap-3 lg:order-2">
          {/* Sized to the viewport's height on a desktop, so the question stays above the deck. */}
          <div className="mx-auto w-full lg:max-w-[calc((100dvh-560px)*16/9+60px)]">
            <CabScreen play={play} />
          </div>
          <Question play={play} />
        </div>
        <div className="order-3 flex flex-col gap-5 lg:order-3">
          {line !== null && <RecentCounts past={recentCounts(view.board, 12)} line={line} timeZone={cab.timeZone} />}
          <Tickets play={play} />
          <LivePlays play={play} />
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
