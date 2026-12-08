// Privy identity tokens for tests: a local ES256 key pair stands in for the Privy app's published keys, so tokens are
// signed and verified as Privy's are (privy.ts), with no network.

import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { PRIVY_ISSUER, PrivyIdentity } from "../src/privy";

export const APP_ID = "test-privy-app";

const signing = await generateKeyPair("ES256");
const KID = "test-key";
/** The keys the app verifies with: this test key pair's public half, as Privy publishes its keys. */
/** The app's signing key and its key id, for tests that build a token by hand. */
export const signingKey = signing.privateKey;
export { KID };

export const KEYS = createLocalJWKSet({
  keys: [{ ...(await exportJWK(signing.publicKey)), kid: KID, alg: "ES256", use: "sig" }],
});
export const identity = new PrivyIdentity(APP_ID, KEYS);

export type Linked = Record<string, unknown>;

/** An email sign-in, as Privy lists it among linked accounts. */
export const EMAIL: Linked = { type: "email", address: "player@example.com", verified_at: 1_700_000_000 };
/** A Google sign-in. */
export const GOOGLE: Linked = { type: "google_oauth", subject: "1234", email: "player@example.com", name: null };

/** `address` as the user's embedded Solana wallet (Privy-made), as Privy lists it. */
export const embedded = (address: string): Linked => ({
  type: "wallet",
  address,
  chain_type: "solana",
  wallet_client_type: "privy",
  connector_type: "embedded",
  imported: false,
  delegated: false,
  wallet_index: 0,
});

/** The player id the default token for `wallet` names: one player per wallet, so the drip's other rules apply alone. */
export const playerOf = (wallet: string) => `did:privy:player-${wallet}`;

/**
 * An identity token for the player who has `wallet` as its embedded Solana wallet and signed in by email (default), or
 * as `o` says otherwise: another player, other linked accounts, another audience or issuer, an expiry `expiresIn`
 * seconds from now (negative: already expired), signed by another key.
 */
export async function idToken(
  wallet: string,
  o: {
    player?: string;
    linked?: Linked[];
    audience?: string;
    issuer?: string;
    expiresIn?: number;
    key?: CryptoKey;
    claims?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = o.expiresIn ?? 3_600;
  return new SignJWT({ linked_accounts: JSON.stringify(o.linked ?? [EMAIL, embedded(wallet)]), ...o.claims })
    .setProtectedHeader({ alg: "ES256", kid: KID, typ: "JWT" })
    .setSubject(o.player ?? playerOf(wallet))
    .setIssuer(o.issuer ?? PRIVY_ISSUER)
    .setAudience(o.audience ?? APP_ID)
    .setIssuedAt(Math.min(now, now + expiresIn - 60))
    .setExpirationTime(now + expiresIn)
    .sign(o.key ?? signing.privateKey);
}
