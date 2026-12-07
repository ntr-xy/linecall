// Keeping the drip's pool filled: when the play money in the drip wallet's pool covers fewer than `belowDrips` drips,
// ask the play-money faucet (pm-AMM's devnet faucet, whose mint authority is not ours) to send the drip wallet more. The
// faucet gives a wallet one refill an hour, so this asks at most once an hour, whatever the answer. It decides from the
// balances the drip last read (it never reads the chain itself); a failed ask is logged and the watchdog's poolLow
// condition stays the operator's signal.
import type { DripService } from "./drip-opening";
import type { Logger } from "./log";

export type RefillOptions = {
  /** The faucet: POST {wallet, role: "player"}. */
  faucetUrl: string;
  /** Ask when the pool covers fewer drips than this. */
  belowDrips: number;
  /** Between two asks, at least (default an hour: the faucet's limit per wallet). */
  everySecs?: number;
  /** Local time, unix seconds; and the HTTP client (tests). */
  clock?: () => number;
  fetch?: typeof fetch;
};

export class DripRefill {
  readonly #o: Required<RefillOptions>;
  #lastAsked: number | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly drip: DripService,
    private readonly log: Logger,
    o: RefillOptions,
  ) {
    this.#o = { everySecs: 3_600, clock: () => Math.floor(Date.now() / 1000), fetch, ...o };
  }

  /** Looks once: asks the faucet if the pool is low and the last ask is old enough. Resolves with whether it asked. */
  async check(): Promise<boolean> {
    let status: ReturnType<DripService["status"]>;
    try {
      status = this.drip.status();
    } catch {
      return false; // Not open yet (OpeningDrip): nothing read to decide from.
    }
    const b = status.balances;
    if (b === null || b.dripsLeft.pool >= this.#o.belowDrips) return false;
    const now = this.#o.clock();
    if (this.#lastAsked !== null && now - this.#lastAsked < this.#o.everySecs) return false;
    this.#lastAsked = now;
    try {
      const res = await this.#o.fetch(this.#o.faucetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: status.wallet, role: "player" }),
      });
      const text = (await res.text()).slice(0, 300);
      if (res.ok)
        this.log.info(
          `drip refill: the faucet answered ${res.status} (${text}); pool covered ${b.dripsLeft.pool} drips`,
        );
      else
        this.log.warn(`drip refill: the faucet refused (${res.status} ${text}); pool covers ${b.dripsLeft.pool} drips`);
    } catch (e) {
      this.log.warn(`drip refill: the faucet is unreachable (${e instanceof Error ? e.message : String(e)})`);
    }
    return true;
  }

  start(everySecs: number): void {
    this.#timer = setInterval(() => void this.check(), everySecs * 1000);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }
}
