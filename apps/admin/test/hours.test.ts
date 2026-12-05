import { ALL_HOURS, isOperating } from "@parallax/chain";
import { describe, expect, test } from "bun:test";
import { formatHours, parseHours } from "../src/hours";

const hoursOf = (mask: number) => Array.from({ length: 24 }, (_, h) => h).filter((h) => isOperating(mask, h * 3600));

describe("operating hours as written", () => {
  test("ranges, wrapping past midnight, and masks", () => {
    expect(parseHours("all")).toBe(ALL_HOURS);
    expect(hoursOf(parseHours("22-1"))).toEqual([0, 1, 22, 23]);
    expect(hoursOf(parseHours("9-17"))).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(hoursOf(parseHours("0-2, 12"))).toEqual([0, 1, 2, 12]);
    expect(hoursOf(parseHours("5-5"))).toEqual([5]);
    expect(parseHours("0x3")).toBe(3);
    expect(parseHours("0xffffff")).toBe(ALL_HOURS);
    // A decimal number is an hour, never a mask.
    expect(hoursOf(parseHours("3"))).toEqual([3]);
    expect(hoursOf(parseHours("23"))).toEqual([23]);
  });

  test("anything else is refused", () => {
    for (const bad of ["", "0x0", "24", "5-", "-3", "1-24", "x", "0x1000000", "3.5", "16777215"])
      expect(() => parseHours(bad)).toThrow();
  });

  test("are printed as ranges, one range across midnight", () => {
    expect(formatHours(ALL_HOURS)).toBe("all");
    expect(formatHours(parseHours("22-1"))).toBe("22-1");
    expect(formatHours(parseHours("0-5,18-23"))).toBe("18-5");
    expect(formatHours(parseHours("3,9-17"))).toBe("3,9-17");
    for (const text of ["22-1", "9-17", "0", "23", "1,3,5"])
      expect(parseHours(formatHours(parseHours(text)))).toBe(parseHours(text));
  });
});
