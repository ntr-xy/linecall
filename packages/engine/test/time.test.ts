import { expect, test } from "bun:test";
import { parseMediaPlaylist, PlaylistError } from "../src/hls";
import { parseRfc3339Ms, TimeError } from "../src/time";

test("RFC 3339 with an offset, to exact integer ms", () => {
  const utc = 1796337834433; // 2026-12-03T22:43:54.433Z
  expect(parseRfc3339Ms("2026-12-03T22:43:54.433Z")).toBe(utc);
  expect(parseRfc3339Ms("2026-12-03T22:43:54.433+00:00")).toBe(utc); // YouTube's spelling
  expect(parseRfc3339Ms("2026-12-04T07:43:54.433+09:00")).toBe(utc); // JST
  expect(parseRfc3339Ms("2026-12-03T17:13:54.433-05:30")).toBe(utc);
  expect(parseRfc3339Ms("2026-12-03t22:43:54.433z")).toBe(utc);
  expect(parseRfc3339Ms("2026-12-03T22:43:54.4Z")).toBe(utc - 33);
  expect(parseRfc3339Ms("2026-12-03T22:43:54Z")).toBe(utc - 433);
  expect(parseRfc3339Ms("2026-12-03T22:43:54.433000Z")).toBe(utc); // trailing zeros below 1 ms are exact
  expect(parseRfc3339Ms("1970-01-01T00:00:00Z")).toBe(0);
  expect(parseRfc3339Ms("2024-02-29T12:00:00Z")).toBe(Date.UTC(2024, 1, 29, 12));
  expect(parseRfc3339Ms("2000-03-01T00:00:00Z")).toBe(Date.UTC(2000, 2, 1));
  expect(parseRfc3339Ms("2100-03-01T00:00:00Z")).toBe(Date.UTC(2100, 2, 1));
});

test("a time without an offset is refused as such", () => {
  expect(() => parseRfc3339Ms("2026-12-03T22:43:54.433")).toThrow(/with an offset/);
});

test("anything else is refused, never guessed", () => {
  for (const bad of [
    "2026-12-03T22:43:54.433", // no offset: would be read in the local zone
    "2026-12-03T22:43:54.4331Z", // finer than 1 ms
    "2026-12-03 22:43:54Z",
    "2026-12-03T22:43Z",
    "2026-12-03T22:43:54+0900",
    "2026-13-03T22:43:54Z",
    "2026-02-29T22:43:54Z", // not a leap year
    "2026-12-03T24:00:00Z",
    "2026-12-03T23:59:60Z", // leap seconds are not representable in epoch ms
    "2026-12-03T22:43:54+24:00",
    "Thu, 03 Dec 2026 22:43:54 GMT",
  ])
    expect(() => parseRfc3339Ms(bad), bad).toThrow(TimeError);
});

test("a playlist PDT without an offset is refused", () => {
  const pl = [
    "#EXTM3U",
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXT-X-PROGRAM-DATE-TIME:2026-12-03T22:43:54.433",
    "#EXTINF:5.0,",
    "a",
  ].join("\n");
  expect(() => parseMediaPlaylist(pl, "https://example.invalid/", 30)).toThrow(PlaylistError);
});
