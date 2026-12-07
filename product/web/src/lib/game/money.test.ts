import { describe, expect, test } from "bun:test";
import { cents, fmtUsdc, parseUsdc, usdc } from "./money";

describe("money", () => {
  test("formats base units to two decimals, rounding toward zero, with grouping and sign", () => {
    expect(fmtUsdc("16890000")).toBe("16.89");
    expect(fmtUsdc(16_899_999n)).toBe("16.89");
    expect(fmtUsdc(1_240_000_000n)).toBe("1,240.00");
    expect(fmtUsdc(-6_890_000n)).toBe("-6.89");
    expect(fmtUsdc(6_890_000n, { sign: true })).toBe("+6.89");
    expect(fmtUsdc(0n, { sign: true })).toBe("0.00");
  });
  test("parses typed amounts exactly and refuses anything else", () => {
    expect(parseUsdc("10")).toBe(10_000_000n);
    expect(parseUsdc("0.5")).toBe(500_000n);
    expect(parseUsdc(" 12.345678 ")).toBe(12_345_678n);
    expect(parseUsdc("1.2345678")).toBeNull();
    expect(parseUsdc("-1")).toBeNull();
    expect(parseUsdc("abc")).toBeNull();
    expect(parseUsdc("")).toBeNull();
  });
  test("whole amounts and prices", () => {
    expect(usdc(25)).toBe(25_000_000n);
    expect(cents(5849)).toBe("58");
  });
});
