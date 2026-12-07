// The app's routes, declared in code: seven pages, each loaded on first visit.
import { createRootRouteWithContext, createRoute, lazyRouteComponent, Outlet, redirect } from "@tanstack/react-router";
import { q } from "@/lib/data/queries";
import { CallScorer } from "@/lib/play/useCallScorer";
import type { RouterContext } from "./router";

const root = createRootRouteWithContext<RouterContext>()({
  component: () => (
    <div className="min-h-dvh pb-[calc(4.5rem+env(safe-area-inset-bottom))] lg:pb-0">
      <CallScorer />
      <Outlet />
    </div>
  ),
});

/** The cabinet floor: with one live cab, straight to it. */
const index = createRoute({
  getParentRoute: () => root,
  path: "/",
  loader: async ({ context }) => {
    const feeds = await context.queryClient.ensureQueryData(q.feeds(context.source));
    const live = feeds.find((f) => f.status === "active");
    if (!live) throw new Error("no live feed");
    throw redirect({ to: "/cab/$feed", params: { feed: live.name }, replace: true });
  },
});

const cab = createRoute({
  getParentRoute: () => root,
  path: "/cab/$feed",
  /** `side`: the side the player chose before arriving (the landing page's YES / NO), preselected on the deck. */
  validateSearch: (s: Record<string, unknown>): { side?: "yes" | "no" } =>
    s.side === "yes" || s.side === "no" ? { side: s.side } : {},
  component: lazyRouteComponent(() => import("./pages/Cab"), "CabPage"),
});
const round = createRoute({
  getParentRoute: () => root,
  path: "/round/$address",
  component: lazyRouteComponent(() => import("./pages/Round"), "RoundPage"),
});
const leaderboard = createRoute({
  getParentRoute: () => root,
  path: "/leaderboard",
  component: lazyRouteComponent(() => import("./pages/Leaderboard"), "LeaderboardPage"),
});
const proof = createRoute({
  getParentRoute: () => root,
  path: "/proof",
  component: lazyRouteComponent(() => import("./pages/Proof"), "ProofPage"),
});
const me = createRoute({
  getParentRoute: () => root,
  path: "/me",
  component: lazyRouteComponent(() => import("./pages/Me"), "Me"),
});

const win = createRoute({
  getParentRoute: () => root,
  path: "/win/$market",
  component: lazyRouteComponent(() => import("./pages/Win"), "WinPage"),
});

export const routeTree = root.addChildren([index, cab, round, leaderboard, proof, me, win]);
