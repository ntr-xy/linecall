// A player account on Solana devnet, for any wallet that can sign and send a transaction (Privy's embedded wallet
// today). Balances come from the chain; funding from the API's drip (fee SOL and play mUSDC in one transfer);
// trades are @parallax/chain's player transactions (trade.ts: their composition, measured compute limits, and how
// collecting or cashing out returns the outcome accounts' rent).
import {
  buyTransaction,
  cashOutTransaction,
  COLLATERAL_MINT,
  collectTransaction,
  connectionReader,
  outcomeHolding,
  outcomeTokenAccounts,
  tokenAmount,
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
import { dripAnswer, FundingError, proofFailure, type DripAnswer } from "./funding";
import {
  canPlay,
  TicketChanged,
  type AccountKind,
  type Balances,
  type ExitPlan,
  type Held,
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
  /** The API's drip: POST { wallet } for fee SOL and the play stake of mUSDC, in one transfer. */
  dripUrl: string;
  /**
   * Who is asking the drip: the signed-in player's Privy identity token (sent as `privy-id-token`), refreshed so it
   * names this wallet among the player's accounts. The drip funds only a signed-in player's own embedded wallet, so
   * there is no asking without one: it rejects when no token can be had (SignInUnproven when Privy gave none).
   */
  prove(): Promise<string>;
  /** Signs a message with the wallet's key. */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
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
      if (canPlay(await balances())) return balances();
      let token: string;
      try {
        token = await d.prove();
      } catch (e) {
        throw proofFailure(e);
      }
      const answer = await askDrip(d.dripUrl, d.owner.toBase58(), token);
      if (answer.kind === "refused") throw answer.error;
      // The drip answers once its one transfer confirms (or is in flight): wait for the balances to show it.
      const deadline = Date.now() + (answer.pending ? 60_000 : 15_000);
      for (;;) {
        const now = await balances();
        if (canPlay(now)) return now;
        if (Date.now() > deadline)
          throw new FundingError("The coin went in but hasn't landed in your wallet yet.", { kind: "now" });
        await new Promise((r) => setTimeout(r, 1_500));
      }
    },

    signMessage: d.signMessage,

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

    async cashOut(market: Market, plan: ExitPlan, minOutput: bigint): Promise<Sent> {
      const pmAmmMarket = new PublicKey(market.pmAmmMarket);
      const holding = await outcomeHolding(reader, pmAmmMarket, d.owner);
      // A token account that does not exist holds none of its side.
      const holds: Held = { yes: holding.yes ?? 0n, no: holding.no ?? 0n };
      if (holds.yes !== plan.yes || holds.no !== plan.no) throw new TicketChanged(holds);
      return send(await cashOutTransaction({ signer: d.owner, pmAmmMarket, holding, plan, minOutput }));
    },

    async holdings(pmAmmMarkets: readonly string[]): Promise<Map<string, Held>> {
      const accounts = pmAmmMarkets.flatMap((m) => {
        const t = outcomeTokenAccounts(new PublicKey(m), d.owner);
        return [t.userYes, t.userNo];
      });
      // getMultipleAccounts takes at most 100 keys: a YES and a NO account for each of 50 markets per request.
      const infos: Awaited<ReturnType<typeof reader.accounts>> = [];
      for (let i = 0; i < accounts.length; i += 100) infos.push(...(await reader.accounts(accounts.slice(i, i + 100))));
      const amount = (i: number) => tokenAmount(accounts[i]!, infos[i] ?? null) ?? 0n;
      return new Map(pmAmmMarkets.map((m, i) => [m, { yes: amount(2 * i), no: amount(2 * i + 1) }]));
    },

    async collect(market: Market): Promise<Sent | null> {
      if (market.status === "unresolved") throw new Error("this market has not paid out yet");
      const pmAmmMarket = new PublicKey(market.pmAmmMarket);
      const ixs = await collectTransaction({
        signer: d.owner,
        pmAmmMarket,
        holding: await outcomeHolding(reader, pmAmmMarket, d.owner),
      });
      return ixs === null ? null : send(ixs);
    },
  };
}

/** Asks the drip for this wallet's play money and fee SOL; a network failure is a refusal that may be retried now. */
async function askDrip(url: string, wallet: string, identityToken: string): Promise<DripAnswer> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "privy-id-token": identityToken },
      body: JSON.stringify({ wallet }),
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { kind: "refused", error: new FundingError(`Can't reach the coin box (${why}).`, { kind: "now" }) };
  }
  const text = await res.text();
  let body: { error?: string; code?: string; status?: string } | null = null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    // Not the API's JSON (a proxy's page): dripAnswer reports the status.
  }
  const after = res.headers.get("retry-after");
  return dripAnswer(res.status, body, after === null ? null : Number(after));
}
