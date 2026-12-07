// How each feed presents as a cabinet: the protocol knows a feed's name and source, not its place or time zone.
// Feeds missing here still play, shown by name in UTC.
import type { Feed } from "./api/types";

export type Cab = { number: string; place: string; city: string; timeZone: string; zoneLabel: string };

const CABS: Record<string, Omit<Cab, "number"> & { number: number }> = {
  "tokyo-yasukuni": { number: 1, place: "Kabukicho", city: "Tokyo", timeZone: "Asia/Tokyo", zoneLabel: "JST" },
};

export function cabOf(feed: Pick<Feed, "name">): Cab {
  const c = CABS[feed.name];
  if (c) return { ...c, number: c.number.toString().padStart(2, "0") };
  return { number: "--", place: feed.name, city: "", timeZone: "UTC", zoneLabel: "UTC" };
}

export const cabTitle = (c: Cab): string => `CAB ${c.number} · ${c.place}${c.city ? `, ${c.city}` : ""}`.toUpperCase();
