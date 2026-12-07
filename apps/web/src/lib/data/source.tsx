// The data source the app reads, provided once at the root.
import { createContext, useContext, type ReactNode } from "react";
import type { DataSource } from "../api/source";

const Ctx = createContext<DataSource | null>(null);

export function DataSourceProvider({ source, children }: { source: DataSource; children: ReactNode }) {
  return <Ctx.Provider value={source}>{children}</Ctx.Provider>;
}

export function useDataSource(): DataSource {
  const s = useContext(Ctx);
  if (!s) throw new Error("useDataSource outside DataSourceProvider");
  return s;
}
