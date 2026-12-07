// Arcade initials: three characters a player picks after a win, like an arcade's high-score table, and signs with its
// wallet so only the wallet's owner can name it. The message, the rules and the check live here so the web app (which
// asks the wallet to sign) and the API (which verifies and stores) cannot drift.

import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import denylist from "./initials-denylist.json";

/** Three characters, A–Z or 0–9. */
export const INITIALS_PATTERN = /^[A-Z0-9]{3}$/;

/** How far a claim's `at` may be from the verifier's clock, either way (seconds). */
export const INITIALS_MAX_SKEW_SECS = 300;

const DENIED: ReadonlySet<string> = new Set(denylist.denied);

/** A wallet's signed claim to its initials. */
export type InitialsClaim = {
  /** The wallet's base58 address (an ed25519 public key), which signs. */
  wallet: string;
  initials: string;
  /** When it was signed, unix seconds: a newer claim replaces an older one. */
  at: number;
  /** base58 ed25519 signature by `wallet` over `initialsMessage`. */
  signature: string;
};

/** The exact text a wallet signs (as UTF-8 bytes) to claim its initials. */
export function initialsMessage(c: Pick<InitialsClaim, "wallet" | "initials" | "at">): string {
  return `Parallax initials\nwallet: ${c.wallet}\ninitials: ${c.initials}\nat: ${c.at}`;
}

/** Three of A–Z and 0–9. */
export const initialsValid = (initials: string): boolean => INITIALS_PATTERN.test(initials);

/** On the denylist (initials-denylist.json). */
export const initialsDenied = (initials: string): boolean => DENIED.has(initials);

/** Whether `signature` is `wallet`'s over the claim's message; false for anything malformed. */
export function initialsSigned(c: InitialsClaim): boolean {
  let key: Uint8Array;
  let signature: Uint8Array;
  try {
    key = base58.decode(c.wallet);
    signature = base58.decode(c.signature);
  } catch {
    return false;
  }
  if (key.length !== 32 || signature.length !== 64) return false;
  try {
    // Strict (RFC 8032) verification, as Solana's runtime checks signatures: ZIP-215's lenient rules accept a forged
    // signature for the small-order "public keys", which would let anyone name those addresses.
    return ed25519.verify(signature, new TextEncoder().encode(initialsMessage(c)), key, { zip215: false });
  } catch {
    return false;
  }
}
