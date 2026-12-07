import { expect, test } from "bun:test";
import type { Market } from "../api/types";
import { reclaimSettled } from "./reclaim";

const market = (address: string) => ({ address }) as Market;

test("every settled ticket is tried; a failing one is reported and does not stop the rest", async () => {
  const tried: string[] = [];
  const failed = await reclaimSettled(
    {
      collect: async (m) => {
        tried.push(m.address);
        if (m.address === "B") throw new Error("index and chain disagree");
        return m.address === "C" ? null : { signature: `sig-${m.address}` };
      },
    },
    [market("A"), market("B"), market("C")],
  );
  expect(tried).toEqual(["A", "B", "C"]);
  expect(failed.map((f) => [f.market.address, f.error])).toEqual([["B", "index and chain disagree"]]);
});
