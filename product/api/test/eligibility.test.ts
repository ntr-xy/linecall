// The eligibility endpoint (the oracle's rule mirrored in @parallax/chain) against the adapter itself: a market opens
// exactly when the API says it may, at the price it says, and is refused with the error it names.

import { openMarketTransaction, ProgramError, transactionEvents } from "@parallax/chain";
import { expect, test } from "bun:test";
import { indexed } from "./harness";
import { FEED_NAME, window, world } from "./world";

test("a market opens exactly when, and at the price, the API says", async () => {
  const w = await world();
  const ws = window(9);
  const round = await w.round(ws);
  const ix = indexed(w);
  await ix.indexer.sync();
  let id = 100n;
  const seen = new Set<string>();
  for (const threshold of [0n, 20n, 38n, 45n, 52n, 60n, 90n, 4_294_967_295n]) {
    const e = (await ix.request(`/v1/feeds/${FEED_NAME}/eligibility?threshold=${threshold}&windowStart=${ws}`)).body;
    const ixs = await openMarketTransaction({
      payer: w.admin.publicKey,
      feed: w.feed,
      round,
      marketId: id++,
      threshold,
    });
    const outcome = await w.chain.send(ixs, [w.admin]).then(
      (sig) => ({ ok: true as const, sig }),
      (err) => ({ ok: false as const, err }),
    );
    seen.add(String(e.eligible));
    if (outcome.ok) {
      expect([threshold, e.eligible]).toEqual([threshold, true]);
      const got = transactionEvents(w.chain.transaction(outcome.sig));
      const opened = got.status === "ok" ? got.events.find((x) => x.name === "marketOpened") : undefined;
      expect((opened?.data as { initialPriceBps: number }).initialPriceBps).toBe(e.openingPriceBps);
    } else {
      expect(outcome.err).toBeInstanceOf(ProgramError);
      expect([threshold, e.refusal]).toEqual([threshold, (outcome.err as ProgramError).errorName]);
    }
  }
  expect(seen).toEqual(new Set(["true", "false"]));
}, 120_000);
