// Chooses what the app reads and plays with, then renders it. VITE_DATA=mock runs the in-browser simulation of the
// live deployment (its own chunk); VITE_DATA=api reads the Parallax API and plays with a Privy wallet.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { DataSource } from "@/lib/api/source";
import { DataSourceProvider } from "@/lib/data/source";
import { DATA_SOURCE } from "@/lib/env";
import type { PlayerAccount } from "@/lib/play/account";
import { PlayerProvider } from "@/lib/play/session";
import { createAppRouter } from "./router";

async function world(): Promise<{ source: DataSource; account: PlayerAccount }> {
  if (DATA_SOURCE === "mock") {
    const { Simulation } = await import("@/lib/sim/simulation");
    const hours = import.meta.env.VITE_SIM_HOURS_MASK;
    const sim = new Simulation(hours ? { hoursMask: Number(hours) } : {});
    return { source: sim, account: sim.account() };
  }
  // The live path needs the Privy wallet (app ID pending) and the swap builder (ops, Monday).
  throw new Error("VITE_DATA=api is not wired yet: it needs the Privy app ID and @parallax/chain's swap builder");
}

export async function boot(el: HTMLElement): Promise<void> {
  const { source, account } = await world();
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000 } } });
  const router = createAppRouter({ queryClient, source });
  createRoot(el).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <DataSourceProvider source={source}>
          <PlayerProvider account={account}>
            <RouterProvider router={router} />
          </PlayerProvider>
        </DataSourceProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
