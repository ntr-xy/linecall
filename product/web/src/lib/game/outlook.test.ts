import { expect, test } from "bun:test";
import type { Eligibility } from "../api/types";
import { outlookOf } from "./outlook";

const e = (eligible: boolean, refusal: string | null) => ({ eligible, refusal }) as Eligibility;

test("a market is coming when the oracle would take one; otherwise the refusal is said in words", () => {
  expect(outlookOf(e(true, null)).coming).toBe(true);
  expect(outlookOf(e(false, "ineligibleHourHistory")).why).toMatch(/three counted minutes/);
  expect(outlookOf(e(false, "somethingNew")).why).toBe("No market on this round.");
});
