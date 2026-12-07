// The data source the app reads, provided once at the root, with its change stream wired to the query cache.
import { createContext, useContext, type ReactNode } from "react";
import type { DataSource } from "../api/source";
import { useLiveUpdates } from "./liveUpdates";

const Ctx = createContext<DataSource | null>(null);

export function DataSourceProvider({ source, children }: { source: DataSource; children: ReactNode }) {
  return (
    <Ctx.Provider value={source}>
      <LiveUpdates />
      {children}
    </Ctx.Provider>
  );
}

function LiveUpdates() {
  useLiveUpdates();
  return null;
}

export function useDataSource(): DataSource {
  const s = useContext(Ctx);
  if (!s) throw new Error("useDataSource outside DataSourceProvider");
  return s;
}
