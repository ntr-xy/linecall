// The player's wallet through Privy. A visitor watches signed out; to play they sign in with their email (Privy's
// modal), which gives them a Solana embedded wallet, and the drip funds that wallet with devnet play money at once
// (session.tsx). No guest accounts: the drip funds only a signed-in player's own wallet, proved by their Privy identity
// token (product/api drip.ts), so a bot minting guests gets nothing. A guest session left from before is treated as
// signed out; signing in upgrades it in place, so its wallet and tickets stay. Transactions are signed and sent with
// no Privy confirmation screen: the deck's START is the confirmation. It renders nothing of the cabinet: it is a leaf
// beside the app, loaded after the first paint, that publishes the seat (seat.ts); Privy's modals render from here.
import { getIdentityToken, PrivyProvider, usePrivy, type User } from "@privy-io/react-auth";
import { useCreateWallet, useSignAndSendTransaction, useSignMessage, useWallets } from "@privy-io/react-auth/solana";
import { base58 } from "@scure/base";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { Connection, PublicKey } from "@solana/web3.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL, PRIVY_CLIENT_ID, SOLANA_RPC_URL, SOLANA_WS_URL } from "../env";
import { devnetAccount } from "../play/devnet";
import { SignInUnproven } from "../play/funding";
import { takeSeat } from "../play/seat";

const CHAIN = "solana:devnet" as const;

export function PrivySeat({ appId }: { appId: string }) {
  return (
    <PrivyProvider
      appId={appId}
      {...(PRIVY_CLIENT_ID ? { clientId: PRIVY_CLIENT_ID } : {})}
      config={{
        loginMethods: ["email"],
        // Privy's sign-in as a slip on the receipt's thermal paper, in the cabinet's words.
        // Privy takes hex colours: these are theme.css's --color-paper and --color-shell-lo, converted.
        appearance: {
          theme: "#f9f5ea",
          accentColor: "#c33c00",
          // The lockup scripts/brand.ts draws (its lettering travels inside the SVG).
          logo: "/brand/lockup.svg",
          walletChainType: "solana-only",
          landingHeader: "Sign in to play",
          loginMessage: "Your email gets you a wallet and free devnet play money. No wallet app, no seed phrase.",
        },
        // The wallet is created headlessly below (createWallet); on-login creation would run Privy's modal flow.
        embeddedWallets: { showWalletUIs: false, solana: { createOnLogin: "off" } },
        solana: {
          rpcs: {
            [CHAIN]: {
              rpc: createSolanaRpc(SOLANA_RPC_URL),
              rpcSubscriptions: createSolanaRpcSubscriptions(SOLANA_WS_URL),
            },
          },
        },
      }}
    >
      <PlayerWallet />
    </PrivyProvider>
  );
}

/** Signed out until the visitor signs in; then a Solana embedded wallet, published as the player's seat. */
function PlayerWallet() {
  const { ready, authenticated, user, login, logout } = usePrivy();
  const { createWallet } = useCreateWallet();
  const { wallets, ready: walletsReady } = useWallets();
  const { signAndSendTransaction } = useSignAndSendTransaction();
  const { signMessage } = useSignMessage();
  // Both belong to one user: a sign-out and another player's sign-in in the same tab starts clean (their own wallet
  // created, no earlier failure carried over).
  const [failure, setFailure] = useState<{ user: string; error: Error } | null>(null);
  const creatingFor = useRef<string | null>(null);

  const embedded = user ? embeddedSolanaAddress(user) : null;
  const wallet = wallets.find((w) => w.address === embedded) ?? null;

  // A signed-in player: a guest session (from before guests were dropped) is not one.
  const signedIn = ready && authenticated && user !== null && !user.isGuest;

  useEffect(() => {
    if (!signedIn || embedded || creatingFor.current === user.id) return;
    const id = user.id;
    creatingFor.current = id;
    createWallet().catch((e: unknown) => setFailure({ user: id, error: asError(e, "could not create your wallet") }));
  }, [signedIn, user, embedded, createWallet]);
  const error = signedIn && failure?.user === user.id ? failure.error : null;

  const connection = useMemo(() => new Connection(SOLANA_RPC_URL, "confirmed"), []);
  const account = useMemo(() => {
    if (!wallet) return null;
    return devnetAccount({
      kind: "privy",
      owner: new PublicKey(wallet.address),
      connection,
      dripUrl: new URL("/v1/drip", API_URL).toString(),
      prove: freshIdentityToken,
      signMessage: async (message) =>
        (await signMessage({ message, wallet, options: { uiOptions: { showWalletUIs: false } } })).signature,
      send: async (tx) => {
        const { signature } = await signAndSendTransaction({
          transaction: tx.serialize(),
          wallet,
          chain: CHAIN,
          options: { uiOptions: { showWalletUIs: false } },
        });
        return base58.encode(signature);
      },
    });
  }, [wallet, connection, signAndSendTransaction, signMessage]);

  const seated = !error && signedIn && account !== null && walletsReady;
  // The player's name, picture and email, compared by value: a new object each render is not a new identity.
  const profile = signedIn ? profileOf(user) : null;
  const name = profile?.name ?? null;
  const avatar = profile?.avatar ?? null;
  const email = signedIn ? (user.email?.address ?? user.google?.email ?? null) : null;
  useEffect(() => {
    if (!ready) return takeSeat({ kind: "starting" });
    if (!signedIn) return takeSeat({ kind: "signedOut", signIn: () => login() });
    if (error) return takeSeat({ kind: "failed", error });
    if (!seated || !account) return takeSeat({ kind: "starting" });
    takeSeat({
      kind: "ready",
      account,
      identity: { kind: "player", name, avatar, email, signOut: () => void logout() },
    });
  }, [ready, error, signedIn, seated, account, name, avatar, email, login, logout]);
  return null;
}

/**
 * The signed-in user's identity token, fresh. getIdentityToken fetches the user record afresh (one /users/me) and
 * stores the token it comes with, so the token names the wallet once Privy's record has it (a refreshUser first would
 * spend a second call on Privy's per-user rate limit for nothing). It answers null when Privy returned no token, which
 * is the app's setting (identity tokens off), never the player's doing: SignInUnproven, not a request without one.
 */
async function freshIdentityToken(): Promise<string> {
  const token = await getIdentityToken();
  if (token === null) throw new SignInUnproven();
  return token;
}

/** The user's Privy-managed Solana wallet (not an external one they linked). */
function embeddedSolanaAddress(user: User): string | null {
  for (const a of user.linkedAccounts)
    if (a.type === "wallet" && a.chainType === "solana" && a.walletClientType === "privy") return a.address;
  return null;
}

/** A signed-in player's name and picture, from the login they used. */
function profileOf(user: User): { name: string | null; avatar: string | null } {
  if (user.twitter)
    return {
      name: user.twitter.username ? `@${user.twitter.username}` : user.twitter.name,
      avatar: user.twitter.profilePictureUrl ?? null,
    };
  if (user.google) return { name: user.google.name ?? user.google.email.split("@")[0]!, avatar: null };
  if (user.email) return { name: user.email.address.split("@")[0]!, avatar: null };
  return { name: null, avatar: null };
}

const asError = (e: unknown, what: string) => new Error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
