// Chooses what the app reads and plays with, then renders it. VITE_DATA=mock runs the in-browser simulation of the
// live deployment (its own chunk); VITE_DATA=api reads the Parallax API and plays with a Privy guest wallet on devnet.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { httpSource } from "@/lib/api/http";
import type { DataSource } from "@/lib/api/source";
import { DataSourceProvider } from "@/lib/data/source";
import { API_URL, DATA_SOURCE, PRIVY_APP_ID } from "@/lib/env";
import { IdentityProvider } from "@/lib/play/identity";
import { PlayerProvider } from "@/lib/play/session";
import { createAppRouter } from "./router";
import { Fault, Loading } from "./shell/States";

/** The data source, and the component that provides the player's account and identity around the app. */
type World = { source: DataSource; Player: (p: { children: ReactNode }) => ReactNode };

async function world(): Promise<World> {
  if (DATA_SOURCE === "mock") {
    const { Simulation } = await import("@/lib/sim/simulation");
    const hours = import.meta.env.VITE_SIM_HOURS_MASK;
    const sim = new Simulation(hours ? { hoursMask: Number(hours) } : {});
    const account = sim.account();
    return {
      source: sim,
      Player: ({ children }) => (
        <IdentityProvider identity={{ kind: "simulated" }}>
          <PlayerProvider account={account}>{children}</PlayerProvider>
        </IdentityProvider>
      ),
    };
  }
  if (!PRIVY_APP_ID) throw new Error("VITE_PRIVY_APP_ID is not set: add it to apps/web/.env.local (see .env.example)");
  const appId = PRIVY_APP_ID;
  const { PrivyWorld } = await import("@/lib/privy/PrivyWorld");
  return {
    source: httpSource(API_URL),
    Player: ({ children }) => (
      <PrivyWorld
        appId={appId}
        fallback={(error) => (error ? <Fault title="WALLET OFFLINE" error={error} /> : <Loading />)}
      >
        {children}
      </PrivyWorld>
    ),
  };
}

export async function boot(el: HTMLElement): Promise<void> {
  const root = createRoot(el);
  let w: World;
  try {
    w = await world();
  } catch (e) {
    // A misconfigured build is shown on the cabinet, not as a blank page.
    root.render(<Fault title="CAB NOT CONFIGURED" error={e instanceof Error ? e : new Error(String(e))} />);
    return;
  }
  const { source, Player } = w;
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000 } } });
  const router = createAppRouter({ queryClient, source });
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <DataSourceProvider source={source}>
          <Player>
            <RouterProvider router={router} />
          </Player>
        </DataSourceProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
