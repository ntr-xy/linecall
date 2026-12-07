// The player's wallet through Privy: on the first visit a guest account and its Solana embedded wallet are created
// silently (no login, no modal). "Save progress" is Privy's login, which upgrades the guest in place; the wallet and
// its tickets stay the same. Transactions are signed and sent with no Privy confirmation screen: the deck's START is
// the confirmation. It renders nothing of the cabinet: it is a leaf beside the app, loaded after the first paint, that
// publishes the seat (seat.ts) once the wallet exists; Privy's own modals (the login) render from here.
import { PrivyProvider, useGuestAccounts, usePrivy, type User } from "@privy-io/react-auth";
import { useCreateWallet, useSignAndSendTransaction, useSignMessage, useWallets } from "@privy-io/react-auth/solana";
import { base58 } from "@scure/base";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { Connection, PublicKey } from "@solana/web3.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL, PRIVY_CLIENT_ID, SOLANA_RPC_URL, SOLANA_WS_URL } from "../env";
import { devnetAccount } from "../play/devnet";
import { takeSeat } from "../play/seat";

const CHAIN = "solana:devnet" as const;

export function PrivySeat({ appId }: { appId: string }) {
  return (
    <PrivyProvider
      appId={appId}
      {...(PRIVY_CLIENT_ID ? { clientId: PRIVY_CLIENT_ID } : {})}
      config={{
        loginMethods: ["email"],
        // Privy's login (SAVE PROGRESS) as a save slip on the receipt's thermal paper, in the cabinet's words.
        // Privy takes hex colours: these are theme.css's --color-paper and --color-shell-lo, converted.
        appearance: {
          theme: "#f9f5ea",
          accentColor: "#c33c00",
          // The lockup scripts/brand.ts draws (its lettering travels inside the SVG).
          logo: "/brand/lockup.svg",
          walletChainType: "solana-only",
          landingHeader: "Save your progress",
          loginMessage: "Same wallet, same tickets, on any device.",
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
      <GuestWallet />
    </PrivyProvider>
  );
}

/** Ensures a (guest) user with a Solana embedded wallet, then publishes it as the player's seat. */
function GuestWallet() {
  const { ready, authenticated, user, login } = usePrivy();
  const { createGuestAccount } = useGuestAccounts();
  const { createWallet } = useCreateWallet();
  const { wallets, ready: walletsReady } = useWallets();
  const { signAndSendTransaction } = useSignAndSendTransaction();
  const { signMessage } = useSignMessage();
  const [error, setError] = useState<Error | null>(null);
  const started = useRef({ guest: false, wallet: false });

  const embedded = user ? embeddedSolanaAddress(user) : null;
  const wallet = wallets.find((w) => w.address === embedded) ?? null;

  useEffect(() => {
    if (!ready || authenticated || started.current.guest) return;
    started.current.guest = true;
    createGuestAccount().catch((e: unknown) => setError(asError(e, "could not start a guest session")));
  }, [ready, authenticated, createGuestAccount]);

  useEffect(() => {
    if (!ready || !authenticated || !user || embedded || started.current.wallet) return;
    started.current.wallet = true;
    createWallet().catch((e: unknown) => setError(asError(e, "could not create your wallet")));
  }, [ready, authenticated, user, embedded, createWallet]);

  const connection = useMemo(() => new Connection(SOLANA_RPC_URL, "confirmed"), []);
  const account = useMemo(() => {
    if (!wallet) return null;
    return devnetAccount({
      kind: "privy",
      owner: new PublicKey(wallet.address),
      connection,
      dripUrl: new URL("/v1/drip", API_URL).toString(),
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

  const seated = !error && account !== null && walletsReady && user !== null;
  const guest = user?.isGuest ?? true;
  // A saved player's name and picture, compared by value: a new object each render is not a new identity.
  const profile = user && !user.isGuest ? profileOf(user) : null;
  const name = profile?.name ?? null;
  const avatar = profile?.avatar ?? null;
  useEffect(() => {
    if (error) return takeSeat({ kind: "failed", error });
    if (!seated || !account) return takeSeat({ kind: "starting" });
    takeSeat({
      kind: "ready",
      account,
      identity: guest ? { kind: "guest", save: () => login() } : { kind: "saved", name, avatar },
    });
  }, [error, seated, account, guest, name, avatar, login]);
  return null;
}

/** The user's Privy-managed Solana wallet (not an external one they linked). */
function embeddedSolanaAddress(user: User): string | null {
  for (const a of user.linkedAccounts)
    if (a.type === "wallet" && a.chainType === "solana" && a.walletClientType === "privy") return a.address;
  return null;
}

/** A saved player's name and picture, from the login they used. */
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
