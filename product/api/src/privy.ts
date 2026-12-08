// A Privy identity token, verified, and what it says: the user's Privy id and the accounts it has linked (its sign-ins
// and wallets). The rules the drip makes of them are the drip's (drip.ts); this module only reads them.
//
// Privy signs a user's identity token (a JWT, ES256) with its app's keys, published as a JWKS at
// https://auth.privy.io/api/v1/apps/<app id>/jwks.json. Its claims: `sub` (the user's id, did:privy:...), `iss`
// ("privy.io"), `aud` (the app id), `iat`, `exp` (about an hour), and `linked_accounts`, a JSON array as a string (a
// light copy of the user's linked accounts, each with its `type`: "email", "google_oauth", "wallet" with `address`,
// `chain_type` and `wallet_client_type` ("privy" for an embedded wallet), and others). Only the fields read here are
// validated; any other field, and any other type of account, is let through as it is.
//
// The keys are fetched once and kept for a day (KEYS_KEPT_MS), and again sooner only when a token names a key id not
// among them (a rotation; at most once every 30 s, jose's cooldown). A fetch that fails makes the request
// IdentityUnavailable, so a Privy outage matters only when it meets that daily refresh or a rotation. The keys are
// injectable, so tests verify against a local key pair with no network.

import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

/** How long fetched keys are used before they are fetched again (jose's default, 10 min, would tie every drip to
 *  Privy's key server staying up). */
export const KEYS_KEPT_MS = 24 * 3_600_000;

/** The `iss` of every Privy identity token. */
export const PRIVY_ISSUER = "privy.io";

/** Where Privy publishes the keys that sign an app's identity tokens. */
export const privyKeysUrl = (appId: string) =>
  new URL(`https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId)}/jwks.json`);

/** What a verified identity token says of its user. */
export type PrivyUser = {
  /** The user's Privy id (`sub`: did:privy:...). */
  id: string;
  /** The type of every linked account ("email", "google_oauth", "wallet", ...), as Privy names them. */
  accounts: string[];
  /** The linked wallets. */
  wallets: { address: string; chainType: string; clientType: string | null }[];
};

/** The token is not a valid identity token of this app: absent, malformed, not Privy's signature, not ours, expired. */
export class IdentityInvalid extends Error {
  override name = "IdentityInvalid";
}

/** The token could not be checked: Privy's keys could not be fetched (or were not a key set). Not the token's fault. */
export class IdentityUnavailable extends Error {
  override name = "IdentityUnavailable";
}

/** jose's refusals that are the token's doing; any other failure is the keys' (their fetch or their contents). */
const TOKEN_FAULTS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

const LinkedAccount = z.looseObject({ type: z.string() });
const LinkedWallet = z.looseObject({
  type: z.literal("wallet"),
  address: z.string(),
  chain_type: z.string(),
  wallet_client_type: z.string().optional(),
});
const Claims = z.looseObject({
  sub: z.string().startsWith("did:privy:"),
  linked_accounts: z.string(),
});

/** Parses `text` as JSON, or undefined (for zod to refuse) when it is not. */
const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const LinkedAccounts = z.array(LinkedAccount);

export class PrivyIdentity {
  readonly #keys: JWTVerifyGetKey;

  /** Verifies the identity tokens of Privy app `appId`, against `keys` (default: the app's published keys). */
  constructor(
    readonly appId: string,
    keys?: JWTVerifyGetKey,
  ) {
    this.#keys = keys ?? createRemoteJWKSet(privyKeysUrl(appId), { cacheMaxAge: KEYS_KEPT_MS });
  }

  /**
   * The user `token` identifies. Throws IdentityInvalid when it is not a valid, current identity token of this app
   * (signature, issuer, audience, expiry, claims), IdentityUnavailable when the keys cannot be had.
   */
  async user(token: string): Promise<PrivyUser> {
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(token, this.#keys, {
        issuer: PRIVY_ISSUER,
        audience: this.appId,
        algorithms: ["ES256"],
        requiredClaims: ["sub", "iat", "exp"],
      }));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (TOKEN_FAULTS.some((fault) => e instanceof fault)) throw new IdentityInvalid(why);
      throw new IdentityUnavailable(`Privy's keys: ${why}`);
    }
    const claims = Claims.safeParse(payload);
    if (!claims.success) throw new IdentityInvalid(`claims: ${claims.error.issues.map((i) => i.message).join("; ")}`);
    const linked = LinkedAccounts.safeParse(jsonOf(claims.data.linked_accounts));
    if (!linked.success) throw new IdentityInvalid("linked_accounts is not a JSON array of accounts");
    const wallets: PrivyUser["wallets"] = [];
    for (const account of linked.data) {
      if (account.type !== "wallet") continue;
      const w = LinkedWallet.safeParse(account);
      if (!w.success) throw new IdentityInvalid("a linked wallet without its address or chain");
      wallets.push({
        address: w.data.address,
        chainType: w.data.chain_type,
        clientType: w.data.wallet_client_type ?? null,
      });
    }
    return { id: claims.data.sub, accounts: linked.data.map((a) => a.type), wallets };
  }
}
