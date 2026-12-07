import { expect, test } from "bun:test";
import { spokenCountdown } from "./time";

test("countdowns are spoken in words", () => {
  expect(spokenCountdown(252)).toBe("4 minutes 12 seconds");
  expect(spokenCountdown(60)).toBe("1 minute");
  expect(spokenCountdown(3_840)).toBe("1 hour 4 minutes");
  expect(spokenCountdown(1)).toBe("1 second");
  expect(spokenCountdown(-5)).toBe("0 seconds");
});
