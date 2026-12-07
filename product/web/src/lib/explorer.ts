// Solana Explorer links. The programs run on devnet; every explorer link in the web app is built here.
const BASE = "https://explorer.solana.com";
const CLUSTER = "devnet";

/** A transaction, by its base58 signature. */
export const explorerTx = (signature: string): string => `${BASE}/tx/${signature}?cluster=${CLUSTER}`;

/** An account, by its base58 address. */
export const explorerAddress = (address: string): string => `${BASE}/address/${address}?cluster=${CLUSTER}`;
