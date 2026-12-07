import { describe, expect, test } from "bun:test";
import { ApiError } from "./api/source";
import { faultCopy } from "./fault";

describe("faultCopy", () => {
  test("a plain sentence is shown as it is, with nothing to detail", () => {
    expect(faultCopy("This wallet has no winning ticket on that market.")).toEqual({
      plain: "This wallet has no winning ticket on that market.",
      detail: null,
    });
  });

  test("an API answer is told by its status, keeping the API's own message as the detail", () => {
    expect(faultCopy(new ApiError(404, "no round 9x"))).toEqual({
      plain: "That isn't on the chain: the link may be wrong or out of date.",
      detail: "no round 9x",
    });
    expect(faultCopy(new ApiError(503, "indexer cold")).plain).toStartWith("The Parallax API is having trouble");
    expect(faultCopy(new ApiError(400, "bad wallet")).plain).toBe("The Parallax API refused this request.");
  });

  test("a fetch that never reached the API is a connection failure", () => {
    expect(faultCopy(new TypeError("Failed to fetch"))).toEqual({
      plain: "Can't reach the Parallax API. Check your connection, then try again.",
      detail: "Failed to fetch",
    });
  });

  test("anything else is said plainly, with its message as the detail", () => {
    expect(faultCopy(new Error("VITE_API_URL is not set"))).toEqual({
      plain: "Something broke on this screen. Trying again usually clears it.",
      detail: "VITE_API_URL is not set",
    });
  });
});
