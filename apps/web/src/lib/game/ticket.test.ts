import { describe, expect, test } from "bun:test";
import type { Market } from "../api/types";
import type { Position } from "./feature";
import { cashOutOf, ticketOf } from "./ticket";

const pos = (yes: number, no: number, profit = 0, bought = { yes: yes, no: no }, sold = { yes: 0, no: 0 }): Position =>
  ({
    yes: String(yes),
    no: String(no),
    profit: String(profit),
    bought: { yes: String(bought.yes), no: String(bought.no) },
    sold: { yes: String(sold.yes), no: String(sold.no) },
  }) as Position;
const market = (status: Market["status"]): Market => ({ status }) as Market;

describe("ticketOf", () => {
  test("an open ticket is on the side it holds", () => {
    expect(ticketOf(pos(0, 7), market("unresolved"))).toEqual({ side: "no", shares: 7n, state: { kind: "waiting" } });
  });
  test("a won ticket pays its winning shares", () => {
    expect(ticketOf(pos(0, 7), market("no"))).toEqual({ side: "no", shares: 7n, state: { kind: "won", pays: 7n } });
  });
  test("a collected ticket holds nothing and was on the side the market paid", () => {
    expect(ticketOf(pos(0, 0, 3, { yes: 0, no: 7 }), market("no"))).toEqual({
      side: "no",
      shares: 0n,
      state: { kind: "collected" },
    });
    // A win bought near 100¢ can show no profit after fees: still a collected win.
    expect(ticketOf(pos(0, 0, -1, { yes: 0, no: 7 }), market("no")).state).toEqual({ kind: "collected" });
  });
  test("a lost ticket cleared for its rent holds nothing and was on the other side", () => {
    expect(ticketOf(pos(0, 0, -5, { yes: 0, no: 7 }), market("yes"))).toEqual({
      side: "no",
      shares: 0n,
      state: { kind: "lost" },
    });
  });
  test("a lost ticket still holds the losing side", () => {
    expect(ticketOf(pos(0, 7, -5), market("yes"))).toEqual({ side: "no", shares: 7n, state: { kind: "lost" } });
  });
  test("a ticket sold back before the market paid out is cashed out: on no side, still saying the one it played", () => {
    expect(ticketOf(pos(0, 0, 1, { yes: 0, no: 7 }), market("unresolved"))).toEqual({
      side: null,
      shares: 0n,
      state: { kind: "cashedOut", played: "no" },
    });
  });
  test("cashing out sells every share of the side a waiting ticket is on, and nothing else", () => {
    expect(cashOutOf(ticketOf(pos(0, 7), market("unresolved")))).toEqual({ side: "no", amount: 7n });
    expect(cashOutOf(ticketOf(pos(0, 0, 1, { yes: 0, no: 7 }), market("unresolved")))).toBeNull();
    expect(cashOutOf(ticketOf(pos(0, 7), market("no")))).toBeNull();
  });
  test("a ticket cashed out stays cashed out once its market pays, whichever side won", () => {
    const sold = pos(0, 0, 2, { yes: 0, no: 7 }, { yes: 0, no: 7 });
    for (const status of ["yes", "no"] as const)
      expect(ticketOf(sold, market(status))).toEqual({
        side: null,
        shares: 0n,
        state: { kind: "cashedOut", played: "no" },
      });
  });
});
