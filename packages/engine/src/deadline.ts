// One deadline per read: every stage of a read (planning, fetching, the view check's decodes, the detection decode
// and each detector pass) runs within the read's deadline, and a read that reaches it ends with ReadTimedOut (exit 75:
// this machine was too slow; never a footage status). Stages that start processes take their time limit from it;
// the engine also races every stage against it, so a stage that ignores it cannot stall the read.

import { ReadTimedOut } from "./errors";

/** The bound on one whole read: fetch, view check, decode and detection under load. */
export const READ_BUDGET_MS = 30 * 60_000;

export class Deadline {
  /** `atMs`: epoch ms. */
  constructor(readonly atMs: number) {}

  /** A deadline `ms` from now. */
  static after(ms: number): Deadline {
    return new Deadline(Date.now() + ms);
  }

  /** Milliseconds left; ReadTimedOut if none are. */
  remainingMs(what: string): number {
    const left = this.atMs - Date.now();
    if (left <= 0) throw this.expired(what);
    return left;
  }

  /** `work`'s outcome, or ReadTimedOut if the deadline comes first. */
  async race<T>(work: Promise<T>, what: string): Promise<T> {
    const left = this.remainingMs(what);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(this.expired(what)), left);
    });
    try {
      return await Promise.race([work, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** `items`, each one raced against the deadline. */
  async *each<T>(items: AsyncIterable<T>, what: string): AsyncGenerator<T> {
    const it = items[Symbol.asyncIterator]();
    let finished = false;
    try {
      for (;;) {
        const r = await this.race(it.next(), what);
        if (r.done) {
          finished = true;
          return;
        }
        yield r.value;
      }
    } finally {
      // Stopped early (expiry, or the consumer): let the producer clean up (the decoder kills its ffmpeg).
      if (!finished) void it.return?.();
    }
  }

  private expired(what: string): ReadTimedOut {
    return new ReadTimedOut(`${what} did not finish by the read's deadline (${new Date(this.atMs).toISOString()})`);
  }
}
