import { describe, expect, test } from "bun:test";
import { firstRound, spokenCountdown, yourTime } from "./time";

test("countdowns are spoken in words", () => {
  expect(spokenCountdown(252)).toBe("4 minutes 12 seconds");
  expect(spokenCountdown(60)).toBe("1 minute");
  expect(spokenCountdown(3_840)).toBe("1 hour 4 minutes");
  expect(spokenCountdown(1)).toBe("1 second");
  expect(spokenCountdown(-5)).toBe("0 seconds");
});

describe("the visitor's own clock", () => {
  // 2026-12-08T08:00:00Z: 17:00 in Tokyo, 03:00 in New York, 08:00 in London.
  const at = Date.UTC(2026, 11, 8, 8, 0, 0) / 1000;
  const tokyo = { timeZone: "Asia/Tokyo", zoneLabel: "JST" };

  test("is said in the visitor's locale and zone, and not at all where it matches the cab's", () => {
    expect(yourTime(at, "Asia/Tokyo", "America/New_York", "en-US")).toMatch(/^3:00\sAM$/); // Intl's narrow no-break space
    expect(yourTime(at, "Asia/Tokyo", "Europe/London", "en-GB")).toBe("8:00");
    expect(yourTime(at, "Asia/Tokyo", "Asia/Tokyo", "en-US")).toBeNull();
  });

  test("an asleep cab names its first round in its own time, then the visitor's", () => {
    expect(firstRound(at, tokyo, { visitorZone: "Asia/Tokyo" })).toBe("FIRST ROUND 17:00 JST");
    expect(firstRound(at, tokyo, { yours: false, visitorZone: "Europe/London" })).toBe("FIRST ROUND 17:00 JST");
    expect(firstRound(at, tokyo, { visitorZone: "Europe/London" })).toMatch(
      /^FIRST ROUND 17:00 JST · 8:00(\sAM)? YOUR TIME$/,
    );
  });
});
