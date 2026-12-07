// Build-time configuration (Vite env). Every value has a working local default.
const env = import.meta.env;

/** "mock" runs the simulated rounds in the browser; "api" reads the Parallax API. */
export const DATA_SOURCE: "mock" | "api" = env.VITE_DATA === "api" ? "api" : "mock";
export const API_URL: string = env.VITE_API_URL ?? "http://localhost:8787";
export const APP_URL: string = env.VITE_APP_URL ?? "http://localhost:5174";
export const SITE_URL: string = env.VITE_SITE_URL ?? "http://localhost:5173";

/** Privy (wallets). The app ID is public by design; there is no secret on the client. */
export const PRIVY_APP_ID: string | undefined = env.VITE_PRIVY_APP_ID || undefined;
export const PRIVY_CLIENT_ID: string | undefined = env.VITE_PRIVY_CLIENT_ID || undefined;
export const SOLANA_RPC_URL: string = env.VITE_SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
export const SOLANA_WS_URL: string = env.VITE_SOLANA_WS_URL ?? "wss://api.devnet.solana.com";
/** Play-money mUSDC (the pm-AMM devnet faucet the S6 spike used). */
export const FAUCET_URL: string = env.VITE_FAUCET_URL ?? "https://pm-amm-devnet.vercel.app/api/faucet";
