// Chooses what the app reads and plays with, then renders it. VITE_DATA=mock runs the in-browser simulation of the
// live deployment (its own chunk); VITE_DATA=api reads the Linecall API and plays with a signed-in player's Privy wallet on devnet.
// The cabinet renders at once: the wallet (its seat, seat.ts) arrives beside it, so a visitor watches the live round
// while Privy loads, and nothing remounts when the wallet is ready.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { lazy, StrictMode, Suspense, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { httpSource } from "@/lib/api/http";
import type { DataSource } from "@/lib/api/source";
import { DataSourceProvider } from "@/lib/data/source";
import { BuildNotConfigured } from "@/lib/build-config";
import { API_URL, PRIVY_APP_ID } from "@/lib/env";
import { takeSeat } from "@/lib/play/seat";
import { PlayerProvider } from "@/lib/play/session";
import { createAppRouter } from "./router";
import { Fault } from "./shell/States";

const PrivySeat = lazy(async () => ({ default: (await import("@/lib/privy/PrivyWorld")).PrivySeat }));

/** The data source, and what seats the player: nothing to render for the simulation (seated here), Privy otherwise. */
type World = { source: DataSource; seat: React.ReactNode };

async function world(): Promise<World> {
  if (__SIMULATION__) {
    const { Simulation } = await import("@/lib/sim/simulation");
    const hours = import.meta.env.VITE_SIM_HOURS_MASK;
    const sim = new Simulation(hours ? { hoursMask: Number(hours) } : {});
    takeSeat({ kind: "ready", account: sim.account(), identity: { kind: "simulated" } });
    return { source: sim, seat: null };
  }
  if (!PRIVY_APP_ID)
    throw new BuildNotConfigured("VITE_PRIVY_APP_ID is not set: add it to product/web/.env.local (see .env.example)");
  return { source: httpSource(API_URL), seat: <PrivySeat appId={PRIVY_APP_ID} /> };
}

export async function boot(el: HTMLElement): Promise<void> {
  const root = createRoot(el);
  let w: World;
  try {
    w = await world();
  } catch (e) {
    // A misconfigured build is shown on the cabinet, not as a blank page.
    root.render(<Fault title="APP NOT CONFIGURED" error={e} />);
    return;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000 } } });
  const router = createAppRouter({ queryClient, source: w.source });
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <DataSourceProvider source={w.source}>
          <PlayerProvider>
            <RouterProvider router={router} />
          </PlayerProvider>
          {/* A leaf beside the app: it publishes the seat and renders only Privy's own modals. */}
          <AfterFirstPage router={router}>
            <Suspense fallback={null}>{w.seat}</Suspense>
          </AfterFirstPage>
        </DataSourceProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

/**
 * Renders its children once the app's first page has resolved and the browser is idle: the wallet's code (Privy, most
 * of a first visit's download) then loads after the cabinet's own, instead of competing with it on a slow network.
 */
function AfterFirstPage({ router, children }: { router: ReturnType<typeof createAppRouter>; children: ReactNode }) {
  const [go, setGo] = useState(false);
  useEffect(() => {
    let idle: number | null = null;
    const later = () => {
      idle = (window.requestIdleCallback ?? ((f: () => void) => window.setTimeout(f, 200)))(() => setGo(true));
    };
    if (router.state.status === "idle" && router.state.resolvedLocation) {
      later();
      return () => {
        if (idle !== null) (window.cancelIdleCallback ?? window.clearTimeout)(idle);
      };
    }
    const stop = router.subscribe("onResolved", () => {
      stop();
      later();
    });
    return () => {
      stop();
      if (idle !== null) (window.cancelIdleCallback ?? window.clearTimeout)(idle);
    };
  }, [router]);
  return go ? children : null;
}
