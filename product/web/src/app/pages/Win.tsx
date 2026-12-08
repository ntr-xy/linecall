// A won ticket's card, ready to share: the image drawn in this browser (nothing is uploaded), then the phone's share
// sheet with the image, a download, or a post on X with the words (X takes the image as an attachment).
import { useOwnWallet } from "@/lib/play/ownWallet";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, Download, Share2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cabOf, cabTitle } from "@/lib/cabs";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { APP_URL } from "@/lib/env";
import { ticketOf } from "@/lib/game/ticket";
import { clock } from "@/lib/game/time";
import { boardName } from "@/lib/game/names";
import type { Player } from "@/lib/play/session";
import { renderWinCard, winText, CARD, type WinCard } from "@/lib/share/winCard";
import type { Market } from "@/lib/api/types";
import { useReceiptOf } from "../proof/ReceiptLink";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading, WithPlayer } from "../shell/States";

export function WinPage() {
  return <WithPlayer>{(player) => <WinFor player={player} />}</WithPlayer>;
}

function WinFor({ player }: { player: Player }) {
  const { market: address } = useParams({ from: "/win/$market" });
  const source = useDataSource();
  const wallet = useOwnWallet(player.account);
  const markets = useQuery(q.allMarkets(source));
  const error = wallet.error ?? markets.error;
  if (error) return <Fault title="CARD OFFLINE" error={error} />;
  if (!wallet.data || !markets.data) return <Loading />;
  const market = markets.data.find((m) => m.address === address);
  const position = wallet.data.markets.find((p) => p.market === address);
  const ticket = market && position ? ticketOf(position, market) : null;
  const won =
    ticket && (ticket.state.kind === "won" || ticket.state.kind === "collected") && BigInt(position!.profit) > 0n;
  if (!market || !won || !ticket.side)
    return <Fault title="NO WIN TO SHARE" error="This wallet has no winning trade on that market." />;
  const cab = cabOf({ name: market.feedName ?? "" });
  const card: WinCard = {
    cab: cabTitle(cab),
    minute: `${clock(market.windowStart, cab.timeZone)} ${cab.zoneLabel}`,
    side: ticket.side,
    threshold: market.threshold,
    count: market.resolved?.value != null ? Number(market.resolved.value) : null,
    profit: BigInt(position!.profit),
    // The name the boards show: the wallet's initials, else three letters of its address.
    player: boardName({ wallet: player.account.address, initials: wallet.data.initials }).text,
    url: APP_URL,
  };
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 grid max-w-4xl gap-5 px-3 sm:px-6">
        <Link to="/me" className="block w-fit text-sm font-extrabold tracking-[0.12em] underline underline-offset-4">
          <ArrowLeft aria-hidden className="mr-1 inline size-4 align-[-2px]" strokeWidth={3} />
          YOUR TRADES
        </Link>
        <Card card={card} market={market} />
      </main>
    </div>
  );
}

function Card({ card, market }: { card: WinCard; market: Market }) {
  // The post links to the round's receipt, so a shared win carries its proof; the image prints where to play.
  const receipt = useReceiptOf(market);
  const link = receipt ? `${APP_URL}/round/${receipt}` : card.url;
  const key = JSON.stringify({ ...card, profit: card.profit.toString() });
  const image = useQuery({ queryKey: ["win-card", key], queryFn: () => renderWinCard(card), staleTime: Infinity });
  const url = useObjectUrl(image.data);
  const text = winText(card);
  const file = useMemo(
    () => (image.data ? new File([image.data], "parallax-win.png", { type: "image/png" }) : null),
    [image.data],
  );
  const canShareFile =
    file !== null && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
  const [shareError, setShareError] = useState<string | null>(null);
  const x = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`;
  const button =
    "inline-flex items-center gap-2 rounded-[10px] border-[3px] border-ink px-4 py-2.5 font-display text-lg font-black tracking-[0.06em]";
  return (
    <section aria-label="Your win card" className="grid gap-4">
      <div
        className="overflow-hidden rounded-[18px] border-4 border-ink bg-ink shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-12px_oklch(0.3_0.12_40/0.55)]"
        style={{ aspectRatio: `${CARD.width} / ${CARD.height}` }}
      >
        {image.error ? (
          <p className="p-6 font-semibold text-led-red">Couldn't draw the card: {image.error.message}</p>
        ) : url ? (
          <img src={url} alt={text} className="block size-full" />
        ) : (
          <p className="grid size-full place-items-center font-display text-2xl font-black tracking-[0.1em] text-dim">
            PRINTING YOUR CARD…
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-3">
        {canShareFile && (
          <button
            type="button"
            onClick={() =>
              navigator.share({ files: [file], text, url: link }).catch((e: unknown) => {
                // Closing the share sheet is the player's choice, not a failure.
                if (e instanceof DOMException && e.name === "AbortError") return;
                setShareError(e instanceof Error ? e.message : String(e));
              })
            }
            className={`${button} bg-amber text-ink`}
          >
            <Share2 aria-hidden size={20} strokeWidth={2.75} /> SHARE
          </button>
        )}
        <a href={x} target="_blank" rel="noreferrer" className={`${button} bg-ink text-lit`}>
          POST ON X
        </a>
        {url && (
          <a href={url} download="parallax-win.png" className={`${button} bg-paper text-ink`}>
            <Download aria-hidden size={20} strokeWidth={2.75} /> SAVE IMAGE
          </a>
        )}
      </div>
      {shareError && <p className="text-sm font-semibold text-led-red">Couldn't share: {shareError}</p>}
      <p className="text-[13px] font-semibold text-ink">
        The card is drawn in your browser; nothing is uploaded. To post it on X, save the image and attach it.
      </p>
    </section>
  );
}

/** An object URL for a blob, revoked when it changes or the page leaves. */
function useObjectUrl(blob: Blob | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}
