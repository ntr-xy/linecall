// Publishing the outbox: each signed Reading the agent queued (the one it revealed, or its latest uncommitted failure
// observation) is posted to the API's `POST /v1/rounds/{round}/readings`, which checks it against the chain before
// storing it (product/api/src/readings.ts). Round receipts show these readings: without them a receipt can say only
// that no signed reading was published.
//
// The API's answers decide what happens to an entry:
//   200, 201                 stored (or already stored, the same envelope): posted.
//   409 with Retry-After     too early (the index has not read the chain far enough): retry then.
//   400, 401, 403, 409, 422  refused for good (not a signed reading, wrong operator, never revealed, a different
//                            reading already stored, not of the round): recorded with the reason and never sent again.
//   429                      the API's per-address limit (shared by every verifier on this machine): this entry
//                            waits its Retry-After (else a minute) and the pass ends, sending nothing more.
//   anything else            404 (the index has not seen the round), 413, 5xx, a network failure or timeout:
//                            retried with exponential backoff, at most MAX_ATTEMPTS times in all, then recorded as
//                            never settled and not sent again.
// Entries go newest first, so a fresh reading never waits behind a backlog.
// Publishing runs beside the agent, never inside its pass, so a slow or unreachable API cannot delay a commit.

import type { OutboxEntry, Store } from "./store";

/** Most entries one pass sends: a backlog drains over a few passes instead of one burst. */
const BATCH = 10;
/** One request's time limit. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Backoff after the first failure, and its ceiling. */
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
/** Attempts before an entry the API never settles is given up: about 18 hours of backoff. */
const MAX_ATTEMPTS = 24;
/** The wait after a 429 without Retry-After: the API's readings limit refills per minute. */
const THROTTLED_MS = 60_000;

/** The `log` the agent uses. */
type Log = { info(m: string): void; warn(m: string): void; error(m: string): void };

export type PublisherOptions = {
  store: Store;
  /** The API's base URL, e.g. http://localhost:8787. */
  api: string;
  log: Log;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Unix milliseconds. */
  clock?: () => number;
};

/** What became of one entry in a pass. */
export type Outcome = "posted" | "retry" | "refused" | "throttled";

export class Publisher {
  readonly #o: PublisherOptions;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #clock: () => number;

  constructor(o: PublisherOptions) {
    this.#o = o;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = o.clock ?? Date.now;
    if (!URL.canParse(o.api)) throw new Error(`--api: not a URL: ${o.api}`);
  }

  /** One pass: sends the entries due now, newest first, until the API throttles. Never throws for an entry's failure. */
  async flush(): Promise<Outcome[]> {
    const out: Outcome[] = [];
    for (const entry of this.#o.store.dueOutbox(this.#clock(), BATCH)) {
      const outcome = await this.#post(entry);
      out.push(outcome);
      if (outcome === "throttled") break;
    }
    return out;
  }

  async #post(entry: OutboxEntry): Promise<Outcome> {
    const { store, log } = this.#o;
    const url = new URL(`/v1/rounds/${entry.round}/readings`, this.#o.api).toString();
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: entry.sent,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      return this.#retry(entry, `could not reach the API: ${e instanceof Error ? e.message : String(e)}`);
    }
    const reason = await errorOf(res);
    if (res.status === 200 || res.status === 201) {
      store.outboxPosted(entry, this.#clock());
      log.info(`round ${entry.round}: published our ${entry.kind} reading`);
      return "posted";
    }
    const retryAfter = res.headers.get("retry-after");
    const afterMs = (fallback: number) => {
      const secs = Number(retryAfter);
      return retryAfter !== null && Number.isFinite(secs) && secs > 0 ? secs * 1000 : fallback;
    };
    if (res.status === 409 && retryAfter !== null) {
      store.outboxRetry(entry, this.#clock() + afterMs(FIRST_RETRY_MS));
      return "retry";
    }
    if (res.status === 429) {
      store.outboxRetry(entry, this.#clock() + afterMs(THROTTLED_MS));
      return "throttled";
    }
    if ([400, 401, 403, 409, 422].includes(res.status)) {
      store.outboxRefused(entry, `${res.status}: ${reason}`);
      log.error(`round ${entry.round}: the API refused our ${entry.kind} reading for good (${res.status}: ${reason})`);
      return "refused";
    }
    return this.#retry(entry, `${res.status}: ${reason}`);
  }

  #retry(entry: OutboxEntry, why: string): Outcome {
    if (entry.attempts + 1 >= MAX_ATTEMPTS) {
      this.#o.store.outboxRefused(entry, `never settled after ${MAX_ATTEMPTS} attempts; last: ${why}`);
      this.#o.log.error(`round ${entry.round}: gave up publishing our ${entry.kind} reading (${why})`);
      return "refused";
    }
    const waitMs = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** entry.attempts);
    this.#o.store.outboxRetry(entry, this.#clock() + waitMs);
    this.#o.log.warn(
      `round ${entry.round}: publishing our ${entry.kind} reading failed (${why}); retrying in ${Math.round(waitMs / 1000)} s`,
    );
    return "retry";
  }
}

/** The API's `{ error }` message, or the status text when the body is not one. */
async function errorOf(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
  } catch {
    // not JSON: fall through to the status text
  }
  return res.statusText || "no message";
}
