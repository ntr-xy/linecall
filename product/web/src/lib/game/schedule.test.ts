import { describe, expect, test } from "bun:test";
import { gridAtOrAfter, inHours, nextOperating, operates, type Schedule } from "./schedule";

// The live Tokyo feed: windows every 900 s, operating 08:00-20:59 UTC (mask 0x1fff00).
const tokyo: Schedule = { cadenceSecs: 900, offsetSecs: 0, hours: { mask: 0x1fff00 } };
const at = (iso: string) => Date.parse(iso) / 1000;

describe("schedule", () => {
  test("a window operates iff its UTC start hour is in the mask", () => {
    expect(operates(tokyo, at("2026-12-07T08:00:00Z"))).toBe(true);
    expect(operates(tokyo, at("2026-12-07T20:45:00Z"))).toBe(true);
    expect(operates(tokyo, at("2026-12-07T21:00:00Z"))).toBe(false);
    expect(operates(tokyo, at("2026-12-07T07:45:00Z"))).toBe(false);
  });
  test("the grid rounds up to the next window start", () => {
    expect(gridAtOrAfter(tokyo, at("2026-12-07T08:00:00Z"))).toBe(at("2026-12-07T08:00:00Z"));
    expect(gridAtOrAfter(tokyo, at("2026-12-07T08:00:01Z"))).toBe(at("2026-12-07T08:15:00Z"));
  });
  test("the next operating window skips the closed hours", () => {
    expect(nextOperating(tokyo, at("2026-12-07T21:10:00Z"))).toBe(at("2026-12-08T08:00:00Z"));
    expect(nextOperating(tokyo, at("2026-12-07T10:01:00Z"))).toBe(at("2026-12-07T10:15:00Z"));
    expect(nextOperating({ ...tokyo, hours: { mask: 0 } }, 0)).toBeNull();
  });
  test("in hours", () => {
    expect(inHours(tokyo, at("2026-12-07T12:30:00Z"))).toBe(true);
    expect(inHours(tokyo, at("2026-12-07T03:00:00Z"))).toBe(false);
  });
});
