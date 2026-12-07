// The indexer's RPC budget (DESIGN.md §2a). The RPC key is shared with the verifiers and the keeper, so the indexer
// spends at most a configured share of it: a request rate (requests wait their turn) and a credit budget per day, in
// the provider's credits (Helius: getProgramAccounts 10, every other call the indexer makes 1). Credits refill
// continuously, up to one day's worth. History (listings and transaction fetches, which anyone can inflate by sending
// transactions that name our addresses) stops while the balance is under the reserve, which is kept for current state
// (the reconcile); when even that is spent, the reconcile stops too. A refused call throws RpcBudgetExhausted: the pass
// ends there, is reported failed (health), and resumes when credits have refilled.

import type { Chain, ChainHistory } from "@parallax/chain";

export class RpcBudgetExhausted extends Error {
  override name = "RpcBudgetExhausted";
}

/** Credits per call (Helius's credit table, 2026: getProgramAccounts 10; standard and historical calls 1). */
export const CREDITS = { getProgramAccounts: 10, other: 1 } as const;

export type RpcBudgetOptions = {
  /** Credits per day (refilled continuously, at most one day's worth banked). */
  creditsPerDay: number;
  /** Requests per second (a burst of at most this many). */
  requestsPerSecond: number;
  /** History calls stop while fewer credits than this are left (default: one hour's refill). */
  reserveCredits?: number;
  /** Local clock, epoch ms (tests). */
  clockMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type Priority = "state" | "history";

export class RpcBudget {
  readonly #perDay: number;
  readonly #rps: number;
  readonly #reserve: number;
  readonly #clock: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #credits: number;
  #creditsAt: number;
  #tokens: number;
  #tokensAt: number;
  #queue: Promise<void> = Promise.resolve();
  /** Credits and requests spent since start (tests, logs). */
  spent = { credits: 0, requests: 0 };

  constructor(o: RpcBudgetOptions) {
    if (!(o.creditsPerDay > 0) || !(o.requestsPerSecond > 0)) throw new Error("an RPC budget must be positive");
    this.#perDay = o.creditsPerDay;
    this.#rps = o.requestsPerSecond;
    this.#reserve = o.reserveCredits ?? o.creditsPerDay / 24;
    this.#clock = o.clockMs ?? Date.now;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#credits = o.creditsPerDay;
    this.#creditsAt = this.#clock();
    this.#tokens = o.requestsPerSecond;
    this.#tokensAt = this.#clock();
  }

  /** Credits left now. */
  get credits(): number {
    const now = this.#clock();
    return Math.min(this.#perDay, this.#credits + ((now - this.#creditsAt) / 86_400_000) * this.#perDay);
  }

  /**
   * Takes `credits` for `requests` requests, waiting for the request rate; throws RpcBudgetExhausted (taking nothing)
   * when the credits are not there for this priority.
   */
  take(credits: number, requests: number, priority: Priority): Promise<void> {
    const turn = this.#queue.then(() => this.#take(credits, requests, priority));
    this.#queue = turn.catch(() => {});
    return turn;
  }

  async #take(credits: number, requests: number, priority: Priority): Promise<void> {
    const left = this.credits;
    const floor = priority === "history" ? this.#reserve : 0;
    if (left - credits < floor)
      throw new RpcBudgetExhausted(
        `the RPC credit budget is spent for now (${Math.floor(left)} left, ${priority} calls keep ${floor}); ` +
          `it refills at ${this.#perDay} a day`,
      );
    this.#credits = left - credits;
    this.#creditsAt = this.#clock();
    for (let i = 0; i < requests; i++) {
      for (;;) {
        const now = this.#clock();
        this.#tokens = Math.min(this.#rps, this.#tokens + ((now - this.#tokensAt) / 1000) * this.#rps);
        this.#tokensAt = now;
        if (this.#tokens >= 1) break;
        await this.#sleep(Math.ceil(((1 - this.#tokens) / this.#rps) * 1000));
      }
      this.#tokens -= 1;
    }
    this.spent.credits += credits;
    this.spent.requests += requests;
  }
}

/** `chain`'s reads, paid from `budget` as current state (the reconcile). */
export function budgetedChain(chain: Chain, budget: RpcBudget): Chain {
  return {
    async accounts(addresses) {
      const requests = Math.ceil(addresses.length / 100);
      await budget.take(requests * CREDITS.other, requests, "state");
      return chain.accounts(addresses);
    },
    async accountHeads(addresses, length) {
      const requests = Math.ceil(addresses.length / 100);
      await budget.take(requests * CREDITS.other, requests, "state");
      return chain.accountHeads(addresses, length);
    },
    async programAccounts(programId, filters) {
      await budget.take(CREDITS.getProgramAccounts, 1, "state");
      return chain.programAccounts(programId, filters);
    },
    async now() {
      await budget.take(CREDITS.other, 1, "state");
      return chain.now();
    },
    send: (...a) => chain.send(...a),
    signatureLanded: (s) => chain.signatureLanded(s),
  };
}

/** `history`'s calls, paid from `budget` as history (they stop at the reserve). */
export function budgetedHistory(history: ChainHistory, budget: RpcBudget): ChainHistory {
  return {
    async signaturesFor(address, page) {
      await budget.take(CREDITS.other, 1, "history");
      return history.signaturesFor(address, page);
    },
    async fetchTransaction(signature) {
      await budget.take(CREDITS.other, 1, "history");
      return history.fetchTransaction(signature);
    },
  };
}
