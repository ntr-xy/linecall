// The landing site's 404 page (404.html, which Cloudflare serves for any path the site does not have): the site's
// marquee and footer around the shared NO SIGNAL panel, with the way back to the front page and into the app.
import { useCab } from "@/lib/data/useCab";
import { NotFound } from "@/ui/NotFound";
import { SiteFooter, SiteMarquee, useLiveFeed } from "./Site";

export function NotFoundPage() {
  const { live, play } = useLiveFeed();
  const { cab } = useCab(live?.name);
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteMarquee page="notFound" play={play} cab={cab} />
      <main className="grid flex-1 place-content-center px-3 py-16 sm:px-8">
        <NotFound
          primary={{ label: "BACK TO LINECALL", href: "/" }}
          secondary={{ label: "Start trading", href: play, newTab: true }}
        />
      </main>
      <SiteFooter page="notFound" play={play} />
    </div>
  );
}
