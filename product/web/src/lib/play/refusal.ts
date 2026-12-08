// Why the network refused a transaction before it ran, in words a player reads. Privy's wallet sends through
// @solana/kit with preflight on and no resend: a refusal there (JSON-RPC -32002, the sending node simulated it and it
// failed) means nothing was sent and nothing was spent. kit's SolanaError for it keeps the simulation's logs in its
// context and its transaction error as its `cause` (another SolanaError: a program's custom code, a blockhash the node
// did not know, ...). A production build's message is only "Solana error #-32002; Decode this error by ...".
import {
  isSolanaError,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
} from "@solana/kit";

/** pm-AMM's error codes a trade can meet (programs/idls/pm_amm.json). */
const PM_AMM = { MarketExpired: 6002, InsufficientLiquidity: 6004, InsufficientOutput: 6005, SlippageExceeded: 6007 };

/** The preflight refusal `e` is or wraps (Privy may wrap it), if any. */
function preflightOf(e: unknown) {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 4; depth++, x = x.cause)
    if (isSolanaError(x, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) return x;
  return null;
}

/**
 * A preflight refusal's reason in plain words, or null if `e` is none: then it says nothing about whether the
 * transaction was sent. AlreadyProcessed is a refusal of a transaction that did land, so it is not one here either.
 */
export function preflightRefusal(e: unknown): string | null {
  const refusal = preflightOf(e);
  if (!refusal) return null;
  const cause = refusal.cause;
  if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED)) return null;
  const code = isSolanaError(cause, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) ? cause.context.code : null;
  const logs = (refusal.context.logs ?? []).join("\n");
  const why = isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)
    ? "The network hadn't caught up yet."
    : isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE) ||
        isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT) ||
        // The fee payer has no account at all: a wallet with no SOL.
        isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND)
      ? "Not enough SOL in your wallet for the network fee."
      : code === PM_AMM.SlippageExceeded || code === PM_AMM.InsufficientOutput
        ? "The price moved before it went in."
        : code === PM_AMM.MarketExpired
          ? "Trading on this round has closed."
          : code === PM_AMM.InsufficientLiquidity
            ? "The market can't take that size right now."
            : /insufficient funds/i.test(logs)
              ? "Not enough mUSDC in your wallet."
              : "The network refused it.";
  const closed = code === PM_AMM.MarketExpired;
  return `${why} Nothing was sent or spent.${closed ? "" : " Try again."}`;
}
