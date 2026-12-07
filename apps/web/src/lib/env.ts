// Build-time configuration (Vite env). Every value has a working local default.
const env = import.meta.env;

/** "mock" runs the simulated rounds in the browser; "api" reads the Parallax API. */
export const DATA_SOURCE: "mock" | "api" = env.VITE_DATA === "api" ? "api" : "mock";
export const API_URL: string = env.VITE_API_URL ?? "http://localhost:8787";
export const APP_URL: string = env.VITE_APP_URL ?? "http://localhost:5174";
export const SITE_URL: string = env.VITE_SITE_URL ?? "http://localhost:5173";
