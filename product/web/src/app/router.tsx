import type { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import type { DataSource } from "@/lib/api/source";
import { routeTree } from "./routes";
import { Missing, RouteFault } from "./shell/States";

export type RouterContext = { queryClient: QueryClient; source: DataSource };

export const createAppRouter = (context: RouterContext) =>
  createRouter({
    routeTree,
    context,
    defaultPreload: "intent",
    scrollRestoration: true,
    // A route that fails shows the cabinet's fault screen, or the 404 screen when the API does not know what the URL
    // names (a mistyped round or market); a path no route matches shows the 404 screen too.
    defaultErrorComponent: ({ error }) => <RouteFault error={error} />,
    defaultNotFoundComponent: () => <Missing />,
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
