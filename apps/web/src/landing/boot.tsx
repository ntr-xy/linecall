import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { httpSource } from "@/lib/api/http";
import type { DataSource } from "@/lib/api/source";
import { DataSourceProvider } from "@/lib/data/source";
import { API_URL, DATA_SOURCE } from "@/lib/env";
import { Landing } from "./Landing";

async function source(): Promise<DataSource> {
  if (DATA_SOURCE === "api") return httpSource(API_URL);
  const { Simulation } = await import("@/lib/sim/simulation");
  const hours = import.meta.env.VITE_SIM_HOURS_MASK;
  return new Simulation(hours ? { hoursMask: Number(hours) } : {});
}

export async function boot(el: HTMLElement): Promise<void> {
  const s = await source();
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000 } } });
  createRoot(el).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <DataSourceProvider source={s}>
          <Landing />
        </DataSourceProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
