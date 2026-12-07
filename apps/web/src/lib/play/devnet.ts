// A player account on Solana devnet, for any wallet that can sign and send a transaction (Privy's embedded wallet
// today). Balances come from the chain; funding from the play-money faucet (mUSDC) and the API's drip (fee SOL);
// trades are @parallax/chain's player transactions (trade.ts: their composition, measured compute limits, and how
// collecting returns the outcome accounts' rent).
import {
  buyTransaction,
  COLLATERAL_MINT,
  collectTransaction,
  connectionReader,
  outcomeHolding,
  tokenBalance,
} from "@parallax/chain";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { Market } from "../api/types";
import {
  canPlay,
  PLAYABLE,
  type AccountKind,
  type Balances,
  type PlayerAccount,
  type Sent,
  type Side,
} from "./account";

/** Signs and sends one transaction, resolving with its signature once it is confirmed. */
export type SendTransaction = (tx: VersionedTransaction) => Promise<string>;

export type DevnetDeps = {
  kind: AccountKind;
  owner: PublicKey;
  connection: Connection;
  send: SendTransaction;
  /** POST { wallet, role: "player" } for play mUSDC. */
  faucetUrl: string;
  /** The API's drip: POST { wallet } for fee SOL. */
  dripUrl: string;
};

export function devnetAccount(d: DevnetDeps): PlayerAccount {
  const collateralAta = getAssociatedTokenAddressSync(COLLATERAL_MINT, d.owner);
  const reader = connectionReader(d.connection);

  async function balances(): Promise<Balances> {
    const [sol, usdc] = await Promise.all([
      d.connection.getBalance(d.owner, "confirmed"),
      tokenBalance(reader, collateralAta),
    ]);
    // A wallet without a collateral account holds none.
    return { sol: BigInt(sol), usdc: usdc ?? 0n };
  }

  /** Signs and sends the instructions (their compute limit included) as one transaction paid by the player. */
  async function send(instructions: TransactionInstruction[]): Promise<Sent> {
    const { blockhash } = await d.connection.getLatestBlockhash("confirmed");
    const message = new TransactionMessage({ payerKey: d.owner, recentBlockhash: blockhash, instructions });
    return { signature: await d.send(new VersionedTransaction(message.compileToV0Message())) };
  }

  return {
    kind: d.kind,
    address: d.owner.toBase58(),
    balances,

    async fund() {
      const before = await balances();
      const problems = (
        await Promise.all([
          before.usdc >= PLAYABLE.usdc
            ? null
            : post(d.faucetUrl, { wallet: d.owner.toBase58(), role: "player" }, "play mUSDC"),
          before.sol >= PLAYABLE.sol ? null : post(d.dripUrl, { wallet: d.owner.toBase58() }, "fee SOL"),
        ])
      ).filter((p): p is string => p !== null);
      const after = await balances();
      if (!canPlay(after)) throw new Error(problems.join("; ") || "the wallet is still unfunded");
      return after;
    },

    async buy(market: Market, side: Side, amount: bigint, minOutput: bigint): Promise<Sent> {
      return send(
        await buyTransaction({
          signer: d.owner,
          pmAmmMarket: new PublicKey(market.pmAmmMarket),
          side,
          amountIn: amount,
          minOutput,
        }),
      );
    },

    async collect(market: Market): Promise<Sent> {
      if (market.status === "unresolved") throw new Error("this market has not paid out yet");
      const pmAmmMarket = new PublicKey(market.pmAmmMarket);
      const ixs = await collectTransaction({
        signer: d.owner,
        pmAmmMarket,
        holding: await outcomeHolding(reader, pmAmmMarket, d.owner),
      });
      if (ixs === null) throw new Error("nothing to collect on this market");
      return send(ixs);
    },
  };
}

/** POST JSON; null on success, else what went wrong (named after what was being funded). */
async function post(url: string, body: unknown, what: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return `${what}: unreachable (${e instanceof Error ? e.message : String(e)})`;
  }
  if (res.ok) return null;
  const text = await res.text();
  let error = text;
  try {
    error = (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    // Not JSON (a proxy page): report the text as received.
  }
  return `${what}: ${error || res.status}`;
}
