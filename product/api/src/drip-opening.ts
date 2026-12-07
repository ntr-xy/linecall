// The drip, opened once the chain answers. Opening reads the rent of a token account from the chain (drip.ts); with
// the RPC down at boot, the API still starts and serves everything else, and the drip refuses with chainUnavailable
// (503, Retry-After) and tries to open again until it can. Another process serving the same database's drip
// (DripLocked) is not the chain's doing and no retry mends it: logged at ERROR once, and the drip refuses as
// dripDisabled for as long as this process lives.
import { Drip, DripLocked, DripRefused } from "./drip";
import type { Logger } from "./log";

export type DripService = Pick<Drip, "request" | "status">;

export class OpeningDrip implements DripService {
  #drip: Drip | null = null;
  /** Why the drip will never open in this process (another serves its database), once known. */
  #locked: string | null = null;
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
      if (e instanceof DripLocked) {
        this.#locked = e.message;
        this.log.error(`drip: not serving: ${e.message}; it stays off in this process`);
        return;
      }
      this.log.warn(
        `drip: could not open (${e instanceof Error ? e.message : String(e)}); trying again in ${this.retryMs / 1000} s`,
      );
      this.#retry = setTimeout(() => void this.#attempt(), this.retryMs);
    }
  }

  #open(): Drip {
    if (this.#drip) return this.#drip;
    if (this.#locked !== null)
      throw new DripRefused(503, "dripDisabled", "another process serves this database's drip");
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
