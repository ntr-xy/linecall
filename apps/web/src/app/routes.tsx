// The app's routes, declared in code: six pages, each loaded on first visit.
import { createRootRouteWithContext, createRoute, lazyRouteComponent, Outlet, redirect } from "@tanstack/react-router";
import { q } from "@/lib/data/queries";
import type { RouterContext } from "./router";
import { LedTicker } from "./shell/LedTicker";

const root = createRootRouteWithContext<RouterContext>()({
  component: () => (
    <div className="min-h-dvh pb-[env(safe-area-inset-bottom)]">
      <Outlet />
      <LedTicker />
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
  component: lazyRouteComponent(() => import("./pages/Cab"), "CabPage"),
});
const round = createRoute({
  getParentRoute: () => root,
  path: "/round/$address",
  component: lazyRouteComponent(() => import("./pages/Round"), "RoundPage"),
});
const scores = createRoute({
  getParentRoute: () => root,
  path: "/scores",
  component: lazyRouteComponent(() => import("./pages/Scores"), "Scores"),
});
const stats = createRoute({
  getParentRoute: () => root,
  path: "/stats",
  component: lazyRouteComponent(() => import("./pages/Stats"), "StatsPage"),
});
const me = createRoute({
  getParentRoute: () => root,
  path: "/me",
  component: lazyRouteComponent(() => import("./pages/Me"), "Me"),
});

export const routeTree = root.addChildren([index, cab, round, scores, stats, me]);
