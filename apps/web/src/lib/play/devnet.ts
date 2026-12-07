// A player account on Solana devnet, for any wallet that can sign and send a transaction (Privy's embedded wallet
// today). Balances come from the chain; funding from the play-money faucet (mUSDC) and the API's drip (fee SOL);
// trades are pm-AMM swaps built from @parallax/chain's instructions.
//
// Rent: every market has its own YES and NO mints, so a first trade on a market creates two token accounts. Collecting
// claims the winnings, burns the worthless losing side and closes both accounts, so their rent returns to the player:
// a drip of fee SOL keeps paying for round after round.
import { COLLATERAL_MINT, outcomeTokenAccounts, pmAmmIx, pmammPda } from "@parallax/chain";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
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

/** pm-AMM's swap measured ~530k compute units; leave headroom for the token-account creation in the same transaction. */
const SWAP_COMPUTE_UNITS = 700_000;
const CLAIM_COMPUTE_UNITS = 300_000;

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

  async function balances(): Promise<Balances> {
    const [sol, usdc] = await Promise.all([
      d.connection.getBalance(d.owner, "confirmed"),
      tokenBalance(d.connection, collateralAta),
    ]);
    return { sol: BigInt(sol), usdc };
  }

  async function transaction(ixs: TransactionInstruction[], units: number): Promise<VersionedTransaction> {
    const { blockhash } = await d.connection.getLatestBlockhash("confirmed");
    const message = new TransactionMessage({
      payerKey: d.owner,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs],
    }).compileToV0Message();
    return new VersionedTransaction(message);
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
      const pm = new PublicKey(market.pmAmmMarket);
      const t = outcomeTokenAccounts(pm, d.owner);
      const ixs = [
        // pm-AMM requires the signer's YES and NO accounts to exist; idempotent, so a second trade adds nothing.
        createAssociatedTokenAccountIdempotentInstruction(d.owner, t.userYes, d.owner, t.yesMint),
        createAssociatedTokenAccountIdempotentInstruction(d.owner, t.userNo, d.owner, t.noMint),
        await pmAmmIx.swap({
          signer: d.owner,
          pmAmmMarket: pm,
          direction: side === "yes" ? "usdcToYes" : "usdcToNo",
          amountIn: amount,
          minOutput,
          creator: pmammPda.authority(),
        }),
      ];
      return { signature: await d.send(await transaction(ixs, SWAP_COMPUTE_UNITS)) };
    },

    async collect(market: Market): Promise<Sent> {
      if (market.status === "unresolved") throw new Error("this market has not paid out yet");
      const pm = new PublicKey(market.pmAmmMarket);
      const t = outcomeTokenAccounts(pm, d.owner);
      const losing = market.status === "yes" ? { ata: t.userNo, mint: t.noMint } : { ata: t.userYes, mint: t.yesMint };
      const losingBalance = await tokenBalance(d.connection, losing.ata);
      const ixs = [
        await pmAmmIx.claimWinnings({ signer: d.owner, pmAmmMarket: pm }),
        // The losing side is worth nothing after resolution: burn it so its account can close.
        ...(losingBalance > 0n ? [createBurnInstruction(losing.ata, losing.mint, d.owner, losingBalance)] : []),
        createCloseAccountInstruction(t.userYes, d.owner, d.owner),
        createCloseAccountInstruction(t.userNo, d.owner, d.owner),
      ];
      return { signature: await d.send(await transaction(ixs, CLAIM_COMPUTE_UNITS)) };
    },
  };
}

/** A token account's balance in base units; an account that does not exist holds nothing. */
async function tokenBalance(connection: Connection, ata: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(ata, "confirmed");
  if (info === null) return 0n;
  const { value } = await connection.getTokenAccountBalance(ata, "confirmed");
  return BigInt(value.amount);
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
