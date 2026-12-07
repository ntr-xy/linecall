import { describe, expect, test } from "bun:test";
import { ApiError, ApiUnreachable } from "./api/source";
import { BuildNotConfigured } from "./build-config";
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
      plain: "Not found: the link may be wrong or out of date.",
      detail: "no round 9x",
    });
    expect(faultCopy(new ApiError(503, "indexer cold")).plain).toStartWith("The Parallax API is having trouble");
    expect(faultCopy(new ApiError(400, "bad wallet")).plain).toBe("The Parallax API refused this request.");
  });

  test("a request that got no response is a connection failure; any other TypeError is not", () => {
    expect(faultCopy(new ApiUnreachable("http://api", new TypeError("Failed to fetch")))).toEqual({
      plain: "Can't reach the Parallax API. Check your connection, then try again.",
      detail: "http://api: Failed to fetch",
    });
    expect(faultCopy(new TypeError("x is undefined")).plain).toBe("Something on this screen failed.");
  });

  test("a missing build setting says so, not that trying again helps", () => {
    expect(faultCopy(new BuildNotConfigured("VITE_PRIVY_APP_ID is not set"))).toEqual({
      plain: "This build of the app is missing a setting, so it can't start.",
      detail: "VITE_PRIVY_APP_ID is not set",
    });
  });

  test("anything else is said without a guess at the cause, with its message as the detail", () => {
    expect(faultCopy(new Error("boom"))).toEqual({ plain: "Something on this screen failed.", detail: "boom" });
  });
});
