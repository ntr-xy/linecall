import { describe, expect, test } from "bun:test";
import { rerunCommand } from "./rerun";

describe("rerunCommand", () => {
  test("is the README's command for the round's spec, window start (UTC, whole seconds) and source", () => {
    const cmd = rerunCommand({
      specHash: "ab".repeat(32),
      windowStart: 1_796_461_200,
      source: { platform: "youtube", id: "ErHJBXTmm2Q", locator: "youtube:ErHJBXTmm2Q" },
    });
    expect(cmd).toBe(
      `bun run parallax read --spec specs/${"ab".repeat(32)}.json \\\n` +
        "  --start 2026-12-05T09:00:00Z --source youtube:ErHJBXTmm2Q",
    );
  });
});
