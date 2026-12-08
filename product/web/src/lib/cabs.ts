// How each feed presents as a cabinet: the protocol knows a feed's name and source, not its place or time zone.
// Feeds missing here still play, shown by name in UTC.
//
// The floor (`lineup`) is every feed on-chain plus every camera the frozen calibration left out: the spec lock's
// `unshipped` list (packages/engine/calibration/specs.lock.json, rebuilt and verified by verifyLock) names the cameras
// whose view check failed, so they never got a spec and never reached the chain. The floor shows them dark, so a
// missing cab is explained rather than hidden.
import specsLock from "@parallax/engine/specs.lock.json";
import type { Feed } from "./api/types";

/**
 * `lineAt`: where the counting line lies in the picture, by a landmark a viewer can find (the spec places it in frame
 * coordinates; nothing may be drawn on the player to show it), or null when none is written for the camera.
 */
export type Cab = {
  number: string;
  place: string;
  city: string;
  timeZone: string;
  zoneLabel: string;
  lineAt: string | null;
};

const CABS: Record<string, Omit<Cab, "number"> & { number: number }> = {
  // The line (spec 4937f0cc…: y 76%, x 25–80%) runs across the road through the two yellow X road markings, just above
  // the near crosswalk.
  "tokyo-yasukuni": {
    number: 1,
    place: "Kabukicho",
    city: "Tokyo",
    timeZone: "Asia/Tokyo",
    zoneLabel: "JST",
    lineAt: "across the road at the yellow X marks",
  },
  "jackson-town-square": {
    number: 2,
    place: "Town Square",
    city: "Jackson",
    timeZone: "America/Denver",
    zoneLabel: "MST",
    lineAt: null,
  },
};

export function cabOf(feed: Pick<Feed, "name">): Cab {
  const c = CABS[feed.name];
  if (c) return { ...c, number: c.number.toString().padStart(2, "0") };
  return { number: "--", place: feed.name, city: "", timeZone: "UTC", zoneLabel: "UTC", lineAt: null };
}

export const cabTitle = (c: Cab): string => `CAB ${c.number} · ${c.place}${c.city ? `, ${c.city}` : ""}`.toUpperCase();

/** A cab's place on the floor: its catalogue number; a feed with no catalogue entry after every numbered cab. */
const floorOrder = (feed: string): number => CABS[feed]?.number ?? Number.POSITIVE_INFINITY;

/** One slot on the floor: a feed on-chain (with the oracle's status), or a camera the calibration left out. */
export type CabSlot =
  { kind: "feed"; feed: string; cab: Cab; status: Feed["status"] } | { kind: "notCertified"; feed: string; cab: Cab };

/** Cameras the frozen calibration gave no view, by feed name. */
export type Unshipped = readonly { name: string }[];

/**
 * Every cab on the floor: the oracle's feeds and each unshipped camera not on-chain, in cab-number order (feeds with no
 * catalogue entry last, by name).
 * `unshipped` defaults to the frozen lock's.
 */
export function lineup(
  feeds: readonly Pick<Feed, "name" | "status">[],
  unshipped: Unshipped = specsLock.unshipped,
): CabSlot[] {
  const onChain = new Set(feeds.map((f) => f.name));
  return [
    ...feeds.map((f): CabSlot => ({ kind: "feed", feed: f.name, cab: cabOf(f), status: f.status })),
    ...unshipped
      .filter((u) => !onChain.has(u.name))
      .map((u): CabSlot => ({ kind: "notCertified", feed: u.name, cab: cabOf(u) })),
  ].sort((a, b) => floorOrder(a.feed) - floorOrder(b.feed) || a.feed.localeCompare(b.feed));
}
