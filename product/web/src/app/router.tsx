import type { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import type { DataSource } from "@/lib/api/source";
import { routeTree } from "./routes";
import { Fault } from "./shell/States";

export type RouterContext = { queryClient: QueryClient; source: DataSource };

export const createAppRouter = (context: RouterContext) =>
  createRouter({
    routeTree,
    context,
    defaultPreload: "intent",
    scrollRestoration: true,
    // Any route that fails (the API unreachable, a missing round) shows the cabinet's fault screen.
    defaultErrorComponent: ({ error }) => <Fault title="CAB OUT OF ORDER" error={error} />,
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
