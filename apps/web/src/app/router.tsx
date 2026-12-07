import type { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import type { DataSource } from "@/lib/api/source";
import { routeTree } from "./routes";

export type RouterContext = { queryClient: QueryClient; source: DataSource };

export const createAppRouter = (context: RouterContext) =>
  createRouter({ routeTree, context, defaultPreload: "intent", scrollRestoration: true });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
