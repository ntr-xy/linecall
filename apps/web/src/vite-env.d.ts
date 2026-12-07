/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DATA?: "mock" | "api";
  readonly VITE_API_URL?: string;
  readonly VITE_APP_URL?: string;
  readonly VITE_SITE_URL?: string;
  /** The simulated feed's operating hours as the oracle's UTC hour mask (default the live 0x1fff00). */
  readonly VITE_SIM_HOURS_MASK?: string;
}
