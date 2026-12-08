// Privy identity tokens: verified against keys fetched as Privy publishes them (a local key server here), what a token
// says of its user (unknown accounts and fields let through), and which failures are the token's (IdentityInvalid) and
// which the keys' (IdentityUnavailable).

import { expect, test } from "bun:test";
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { IdentityInvalid, IdentityUnavailable, PRIVY_ISSUER, PrivyIdentity, privyKeysUrl } from "../src/privy";
import { APP_ID, EMAIL, embedded, identity, idToken, KEYS, KID, signingKey } from "./identity";

/** A key server answering every request with `answer`, for the time of `use`. */
async function keyServer<T>(answer: () => Response, use: (url: URL) => Promise<T>): Promise<T> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  try {
    return await use(new URL(`http://127.0.0.1:${server.port}/jwks.json`));
  } finally {
    server.stop(true);
  }
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => "verified",
    (e) => (e as Error).name,
  );

test("an app's keys are where Privy publishes them", () => {
  expect(privyKeysUrl("cm0abc").href).toBe("https://auth.privy.io/api/v1/apps/cm0abc/jwks.json");
});

test("a token is verified against the app's keys as fetched, once for many tokens", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "test-key", alg: "ES256", use: "sig" }] };
  let fetched = 0;
  const w = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
  await keyServer(
    () => (fetched++, Response.json(jwks)),
    async (url) => {
      const remote = new PrivyIdentity(APP_ID, createRemoteJWKSet(url));
      for (let i = 0; i < 3; i++)
        expect(await remote.user(await idToken(w, { player: "did:privy:p", key: privateKey }))).toEqual({
          id: "did:privy:p",
          accounts: ["email", "wallet"],
          wallets: [{ address: w, chainType: "solana", clientType: "privy" }],
        });
    },
  );
  expect(fetched).toBe(1);
});

test("keys that cannot be had are IdentityUnavailable, not the token's fault", async () => {
  const token = await idToken("W");
  for (const answer of [() => new Response("down", { status: 502 }), () => new Response("<html>")])
    expect(
      await keyServer(answer, (url) => failure(new PrivyIdentity(APP_ID, createRemoteJWKSet(url)).user(token))),
    ).toBe(IdentityUnavailable.name);
  const unreachable = await keyServer(
    () => new Response(),
    async (url) => url,
  );
  expect(await failure(new PrivyIdentity(APP_ID, createRemoteJWKSet(unreachable)).user(token))).toBe(
    IdentityUnavailable.name,
  );
});

test("a token signed by a key the app does not publish is IdentityInvalid", async () => {
  const stranger = await generateKeyPair("ES256");
  expect(await failure(identity.user(await idToken("W", { key: stranger.privateKey })))).toBe(IdentityInvalid.name);
  // Under another app's id, our app's own tokens are not its tokens.
  expect(await failure(new PrivyIdentity("another-app", KEYS).user(await idToken("W")))).toBe(IdentityInvalid.name);
});

test("accounts of any type and fields not read are let through; the wallets' are read as given", async () => {
  const linked = [
    { type: "phone", number: "+1 555 0100", verified_at: 1 },
    EMAIL,
    { ...embedded("A"), some_future_field: { nested: true } },
    { type: "wallet", address: "0xabc", chain_type: "ethereum", wallet_client_type: "metamask" },
    { type: "wallet", address: "B", chain_type: "solana" },
    { type: "smart_wallet", address: "0xdef" },
  ];
  expect(await identity.user(await idToken("A", { player: "did:privy:x", linked, claims: { extra: 1 } }))).toEqual({
    id: "did:privy:x",
    accounts: ["phone", "email", "wallet", "wallet", "wallet", "smart_wallet"],
    wallets: [
      { address: "A", chainType: "solana", clientType: "privy" },
      { address: "0xabc", chainType: "ethereum", clientType: "metamask" },
      { address: "B", chainType: "solana", clientType: null },
    ],
  });
});

test("a token with no expiry, or signed under a key id the app does not publish, is IdentityInvalid", async () => {
  // Signed by the app's own key, but never expiring: refused (requiredClaims), or it would be good forever.
  const forever = await new SignJWT({ linked_accounts: JSON.stringify([EMAIL]) })
    .setProtectedHeader({ alg: "ES256", kid: KID, typ: "JWT" })
    .setSubject("did:privy:forever")
    .setIssuer(PRIVY_ISSUER)
    .setAudience(APP_ID)
    .setIssuedAt()
    .sign(signingKey);
  expect(await failure(identity.user(forever))).toBe(IdentityInvalid.name);
  // A key id not among the app's keys is the token's fault (the remote key set has already re-fetched to look for
  // it); the web asks again on a refusal it may retry, so a rotation seen within jose's 30 s cooldown recovers.
  const unknownKid = await new SignJWT({ linked_accounts: JSON.stringify([EMAIL]) })
    .setProtectedHeader({ alg: "ES256", kid: "not-a-published-kid", typ: "JWT" })
    .setSubject("did:privy:someone")
    .setIssuer(PRIVY_ISSUER)
    .setAudience(APP_ID)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(signingKey);
  expect(await failure(identity.user(unknownKid))).toBe(IdentityInvalid.name);
});
