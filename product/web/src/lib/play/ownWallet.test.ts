import { describe, expect, test } from "bun:test";
import type { Market, Wallet } from "../api/types";
import { unpaidWins, withHoldings } from "./ownWallet";

const position = (pm: string, resolved: boolean, yes: bigint, no: bigint) =>
  ({ market: `M-${pm}`, pmAmmMarket: pm, resolved, yes: String(yes), no: String(no) }) as Wallet["markets"][number];
const wallet = (...markets: Wallet["markets"]) => ({ markets }) as Wallet;
const market = (pm: string, status: Market["status"]) => ({ address: `M-${pm}`, status }) as Market;

describe("the player's wallet, its collects as the chain has them", () => {
  test("only won positions still holding their winning side are read from the chain", () => {
    const w = wallet(
      position("won", true, 0n, 5n),
      position("lost", true, 7n, 0n),
      position("live", false, 3n, 0n),
      position("paid", true, 0n, 0n),
    );
    const ms = [market("won", "no"), market("lost", "no"), market("live", "unresolved"), market("paid", "yes")];
    expect(unpaidWins(w, ms)).toEqual(["won"]);
  });

  test("a won position the chain shows emptied is collected, whatever the index still says", () => {
    const w = withHoldings(wallet(position("A", true, 0n, 13_780_668n)), new Map([["A", { yes: 0n, no: 0n }]]));
    expect([w.markets[0]!.yes, w.markets[0]!.no]).toEqual(["0", "0"]);
  });

  test("a position not read keeps the index's holding", () => {
    const w = withHoldings(wallet(position("A", true, 0n, 5n)), new Map());
    expect([w.markets[0]!.yes, w.markets[0]!.no]).toEqual(["0", "5"]);
  });
});
