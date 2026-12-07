import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { httpSource } from "@/lib/api/http";
import type { DataSource } from "@/lib/api/source";
import { DataSourceProvider } from "@/lib/data/source";
import { API_URL } from "@/lib/env";

async function source(): Promise<DataSource> {
  if (!__SIMULATION__) return httpSource(API_URL);
  const { Simulation } = await import("@/lib/sim/simulation");
  const hours = import.meta.env.VITE_SIM_HOURS_MASK;
  return new Simulation(hours ? { hoursMask: Number(hours) } : {});
}

/** Renders one of the landing site's pages (the landing, the docs) over live data: no wallet, no signing. */
export async function boot(el: HTMLElement, page: ReactNode): Promise<void> {
  const s = await source();
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000 } } });
  createRoot(el).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <DataSourceProvider source={s}>{page}</DataSourceProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
