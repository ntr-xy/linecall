import { useMemo, useRef, type CSSProperties } from "react";
import { cabTitle } from "@/lib/cabs";
import { recentCounts } from "@/lib/game/history";
import { TopBar } from "../shell/TopBar";
import { CabScreen } from "./CabScreen";
import { Deck } from "./Deck";
import { RoundBoard } from "./RoundBoard";
import { Question, stageLine } from "./Question";
import { RecentCounts } from "./RecentCounts";
import { LivePlays } from "./LivePlays";
import { Leaderboard, Tickets } from "./Tickets";
import { usePlay, type Play } from "./usePlay";
import { useStageCues } from "./useStageCues";
import { useStageReserve } from "./useStageReserve";
import { Loading, RouteFault } from "../shell/States";

export function PlayScreen({ feed }: { feed: string }) {
  const { play, error } = usePlay(feed);
  if (error) return <RouteFault error={error} />;
  if (!play) return <Loading />;
  return <Playing play={play} />;
}

function Playing({ play }: { play: Play }) {
  useStageCues(play);
  const { view, cab } = play;
  const line = stageLine(play);
  const crt = useRef<HTMLDivElement>(null);
  const question = useRef<HTMLDivElement>(null);
  const deck = useRef<HTMLDivElement>(null);
  const parts = useMemo(
    () => ({ crt, question, deck, glass: () => crt.current?.querySelector<HTMLElement>("[data-glass]") ?? null }),
    [],
  );
  const reserve = useStageReserve(parts);
  return (
    <div className="flex min-h-dvh flex-col">
      <TopBar feed={play.feed.name} cab={cabTitle(cab)} />
      <main
        style={reserve === null ? undefined : ({ "--stage-reserve": `${reserve}px` } as CSSProperties)}
        className="grid flex-1 gap-5 px-3 pb-24 pt-5 lg:pb-5 sm:px-6 lg:grid-cols-[300px_minmax(0,1fr)_330px] lg:grid-rows-[1fr_auto]"
      >
        <div className="order-4 lg:order-1">
          <RoundBoard play={play} />
        </div>
        <div className="order-1 flex min-w-0 flex-col gap-3 lg:order-2">
          {/* Sized to the viewport's height on a desktop (useStageReserve), so the question stays above the deck; never
              narrower than 34rem, where the rails still set on one line. Without that floor a short window narrowed the
              CRT, its rails wrapped and grew, the reserve grew with them, and the CRT shrank to a sliver. */}
          <div className="mx-auto grid w-full gap-3 lg:max-w-[max(34rem,calc((100dvh-var(--stage-reserve,560px))*16/9+60px))]">
            <div ref={crt}>
              <CabScreen play={play} />
            </div>
            {/* The question sits under the screen it asks about, aligned to it at every width. */}
            <div ref={question}>
              <Question play={play} />
            </div>
          </div>
        </div>
        <div className="order-3 flex flex-col gap-5 lg:order-3">
          {line !== null && <RecentCounts past={recentCounts(view.board, 12)} line={line} timeZone={cab.timeZone} />}
          <Tickets play={play} />
          <LivePlays play={play} />
          <Leaderboard />
        </div>
        {/* Under the screen on a phone; across the cabinet's foot, always in reach, on a desktop tall enough to hold the
            whole stage above it (shorter windows keep it in the page's flow, so it never covers the question). */}
        <div
          className="order-2 -mx-3 sm:-mx-6 lg:z-10 lg:order-4 lg:col-span-3 lg:-mb-5 lg:self-end lg:[@media(min-height:760px)]:sticky lg:[@media(min-height:760px)]:bottom-0"
          ref={deck}
        >
          <Deck play={play} />
        </div>
      </main>
    </div>
  );
}
