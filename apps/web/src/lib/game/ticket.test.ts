import { describe, expect, test } from "bun:test";
import type { Market } from "../api/types";
import type { Position } from "./feature";
import { ticketOf } from "./ticket";

const pos = (yes: number, no: number, profit = 0): Position =>
  ({ yes: String(yes), no: String(no), profit: String(profit) }) as Position;
const market = (status: Market["status"]): Market => ({ status }) as Market;

describe("ticketOf", () => {
  test("an open ticket is on the side it holds", () => {
    expect(ticketOf(pos(0, 7), market("unresolved"))).toEqual({ side: "no", shares: 7n, state: { kind: "waiting" } });
  });
  test("a won ticket pays its winning shares", () => {
    expect(ticketOf(pos(0, 7), market("no"))).toEqual({ side: "no", shares: 7n, state: { kind: "won", pays: 7n } });
  });
  test("a collected ticket holds nothing and was on the side the market paid", () => {
    expect(ticketOf(pos(0, 0, 3), market("no"))).toEqual({ side: "no", shares: 0n, state: { kind: "collected" } });
  });
  test("a lost ticket cleared for its rent holds nothing and was on the other side", () => {
    expect(ticketOf(pos(0, 0, -5), market("yes"))).toEqual({ side: "no", shares: 0n, state: { kind: "lost" } });
  });
  test("a lost ticket still holds the losing side", () => {
    expect(ticketOf(pos(0, 7, -5), market("yes"))).toEqual({ side: "no", shares: 7n, state: { kind: "lost" } });
  });
  test("an open market with nothing held is closed, with no side", () => {
    expect(ticketOf(pos(0, 0, 1), market("unresolved"))).toEqual({ side: null, shares: 0n, state: { kind: "closed" } });
  });
});
