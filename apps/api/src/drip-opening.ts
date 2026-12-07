// The drip, opened once the chain answers. Opening reads the rent of a token account from the chain (drip.ts); with
// the RPC down at boot, the API still starts and serves everything else, and the drip refuses with chainUnavailable
// (503, Retry-After) and tries to open again until it can.
import { Drip, DripRefused } from "./drip";
import type { Logger } from "./log";

export type DripService = Pick<Drip, "request" | "status">;

export class OpeningDrip implements DripService {
  #drip: Drip | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  /** `open` opens the drip; once open it reconciles every `reconcileSecs`. A failed open is tried again after `retryMs`. */
  constructor(
    private readonly open: () => Promise<Drip>,
    private readonly log: Logger,
    private readonly reconcileSecs: number,
    private readonly retryMs = 30_000,
  ) {
    void this.#attempt();
  }

  async #attempt(): Promise<void> {
    this.#retry = null;
    try {
      const drip = await this.open();
      if (this.#closed) return drip.close();
      drip.start(this.reconcileSecs);
      this.#drip = drip;
      this.log.info(`drip open: from ${drip.wallet.toBase58()}, collateral from its pool ${drip.pool.toBase58()}`);
    } catch (e) {
      if (this.#closed) return;
      this.log.warn(
        `drip: could not open (${e instanceof Error ? e.message : String(e)}); trying again in ${this.retryMs / 1000} s`,
      );
      this.#retry = setTimeout(() => void this.#attempt(), this.retryMs);
    }
  }

  #open(): Drip {
    if (this.#drip) return this.#drip;
    throw new DripRefused(
      503,
      "chainUnavailable",
      "the drip is starting: the chain has not answered yet",
      this.retryMs / 1000,
    );
  }

  request(...args: Parameters<Drip["request"]>): ReturnType<Drip["request"]> {
    return this.#open().request(...args);
  }

  status(): ReturnType<Drip["status"]> {
    return this.#open().status();
  }

  close(): void {
    this.#closed = true;
    if (this.#retry) clearTimeout(this.#retry);
    this.#drip?.close();
  }
}
