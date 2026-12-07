import { describe, expect, test } from "bun:test";
import { lineup } from "./cabs";

describe("lineup", () => {
  test("lists the frozen lock's unshipped cameras after the feeds on-chain, in cab order", () => {
    const slots = lineup([{ name: "tokyo-yasukuni", status: "active" }]);
    expect(slots.map((s) => [s.kind, s.feed, s.cab.number])).toEqual([
      ["feed", "tokyo-yasukuni", "01"],
      ["notCertified", "jackson-town-square", "02"],
    ]);
  });

  test("a camera that reaches the chain is listed once, as its feed", () => {
    const slots = lineup(
      [
        { name: "tokyo-yasukuni", status: "active" },
        { name: "jackson-town-square", status: "active" },
      ],
      [{ name: "jackson-town-square" }],
    );
    expect(slots.map((s) => s.kind)).toEqual(["feed", "feed"]);
  });

  test("orders by cab number whatever order the feeds come in; a feed with no cab entry goes last", () => {
    const slots = lineup(
      [
        { name: "zz-unlisted", status: "active" },
        { name: "jackson-town-square", status: "active" },
        { name: "tokyo-yasukuni", status: "active" },
      ],
      [],
    );
    expect(slots.map((s) => s.feed)).toEqual(["tokyo-yasukuni", "jackson-town-square", "zz-unlisted"]);
  });
});
