/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DATA?: "mock" | "api";
  readonly VITE_API_URL?: string;
  readonly VITE_APP_URL?: string;
  readonly VITE_SITE_URL?: string;
  readonly VITE_PRIVY_APP_ID?: string;
  readonly VITE_PRIVY_CLIENT_ID?: string;
  readonly VITE_SOLANA_RPC_URL?: string;
  readonly VITE_SOLANA_WS_URL?: string;
  readonly VITE_FAUCET_URL?: string;
  /** The simulated feed's operating hours as the oracle's UTC hour mask (default the live 0x1fff00). */
  readonly VITE_SIM_HOURS_MASK?: string;
}

/** True in a simulation build (VITE_DATA is not "api"); replaced at build time so the other branch is removed. */
declare const __SIMULATION__: boolean;
