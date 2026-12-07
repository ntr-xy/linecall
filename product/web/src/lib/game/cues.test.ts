import { describe, expect, test } from "bun:test";
import { stageCue, type StageLook } from "./cues";

const look = (l: Partial<StageLook>): StageLook => ({ address: "R1", mode: "bet", kind: "trading", start: 100, ...l });

describe("stageCue", () => {
  test("bets close: the deck moves past the minute it was offering, without the player", () => {
    expect(stageCue(look({}), look({ address: "R2", start: 1_000 }), 100)).toBe("lock");
  });
  test("the player's ticket takes the stage as its minute starts: go, not lock", () => {
    expect(stageCue(look({}), look({ mode: "journey", kind: "live" }), 100)).toBe("go");
  });
  test("a called minute starts", () => {
    expect(stageCue(look({ mode: "call", kind: "upcoming" }), look({ mode: "called", kind: "live" }), 100)).toBe("go");
  });
  test("nothing while the stage stays put, or when the deck switches before the minute starts", () => {
    expect(stageCue(look({}), look({}), 50)).toBeNull();
    expect(stageCue(look({ mode: "journey", kind: "live" }), look({ mode: "journey", kind: "live" }), 120)).toBeNull();
    // Stepping to the next bet before the minute starts is the player's choice, not a close.
    expect(stageCue(look({}), look({ address: "R2" }), 50)).toBeNull();
  });
  test("a free-call deck moving on is not a bet closing", () => {
    expect(stageCue(look({ mode: "call", kind: "upcoming" }), look({ mode: "call", address: "R2" }), 100)).toBeNull();
  });
});
