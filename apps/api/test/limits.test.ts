// Who the client is: the socket peer, reading X-Forwarded-For only through trusted proxies (by CIDR), IPv6 grouped
// by its /64, IPv4-mapped peers as IPv4. Spoofing attempts (an untrusted peer's X-Forwarded-For, client-written
// entries left of the trusted hops) change nothing; and the readings limit counts by that key through the app.

import { describe, expect, test } from "bun:test";
import { clientAddress, clientKey, inCidr, parseCidr, parseIp, RateLimit, siteKey, siteLike } from "../src/limits";
import { bareApp } from "./harness";

const key = (s: string) => clientKey(parseIp(s)!);

describe("addresses", () => {
  test("IPv4 and IPv6 in their written forms; anything else is not an address", () => {
    expect(parseIp("203.0.113.7")).toEqual({ v: 4, bytes: Uint8Array.from([203, 0, 113, 7]) });
    expect(key("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(key("2001:0db8:0000:0000:ffff:0000:0000:0001")).toBe("2001:db8:0:0::/64");
    expect(key("::")).toBe("0:0:0:0::/64");
    expect(key("1:2:3:4:5:6:7::")).toBe("1:2:3:4::/64");
    expect(key("64:ff9b::192.0.2.33")).toBe("64:ff9b:0:0::/64");
    // A dual-stack socket reports IPv4 peers mapped: they are IPv4.
    expect(key("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(key("::FFFF:cb00:7107")).toBe("203.0.113.7");
    for (const bad of [
      "",
      "203.0.113",
      "203.0.113.256",
      "203.0.113.07",
      "203.0.113.7:8080",
      "[2001:db8::1]",
      "2001:db8::1%en0",
      "2001:db8::1::2",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      ":1:2:3:4:5:6:7",
      "12345::",
      "unknown",
      "2001:db8::1.2.3",
    ])
      expect(parseIp(bad)).toBeNull();
  });

  test("CIDRs match by their prefix bits, one family each", () => {
    const ten = parseCidr("10.0.0.0/8");
    expect(inCidr(parseIp("10.255.1.2")!, ten)).toBe(true);
    expect(inCidr(parseIp("11.0.0.1")!, ten)).toBe(false);
    const odd = parseCidr("192.168.0.0/23");
    expect(inCidr(parseIp("192.168.1.200")!, odd)).toBe(true);
    expect(inCidr(parseIp("192.168.2.1")!, odd)).toBe(false);
    const v6 = parseCidr("fd00::/7");
    expect(inCidr(parseIp("fdff::1")!, v6)).toBe(true);
    expect(inCidr(parseIp("fe00::1")!, v6)).toBe(false);
    expect(inCidr(parseIp("10.0.0.1")!, v6)).toBe(false);
    expect(inCidr(parseIp("::ffff:10.0.0.1")!, ten)).toBe(true);
    const host = parseCidr("127.0.0.1");
    expect(host.bits).toBe(32);
    expect(inCidr(parseIp("127.0.0.2")!, host)).toBe(false);
    expect(inCidr(parseIp("8.8.8.8")!, parseCidr("0.0.0.0/0"))).toBe(true);
    for (const bad of ["10.0.0.0/33", "fd00::/129", "10.0.0.0/x", "10.0.0/8", "10.0.0.0/8/1", "proxy"])
      expect(() => parseCidr(bad)).toThrow();
  });
});

describe("the client behind proxies", () => {
  const proxies = [parseCidr("10.0.0.0/8"), parseCidr("fd00::/8")];

  test("without trusted proxies the peer is the client, whatever X-Forwarded-For says", () => {
    expect(clientAddress("203.0.113.7", "198.51.100.1", [])).toBe("203.0.113.7");
    expect(clientAddress("10.0.0.5", "198.51.100.1", [])).toBe("10.0.0.5");
  });

  test("an untrusted peer's X-Forwarded-For is ignored entirely (spoofing)", () => {
    expect(clientAddress("203.0.113.7", "10.0.0.1", proxies)).toBe("203.0.113.7");
    expect(clientAddress("203.0.113.7", "198.51.100.1, 10.0.0.2", proxies)).toBe("203.0.113.7");
  });

  test("through a trusted proxy the client is the entry it appended; client-written entries are never read", () => {
    expect(clientAddress("10.0.0.5", "198.51.100.1", proxies)).toBe("198.51.100.1");
    // The client sent "X-Forwarded-For: 1.1.1.1, 10.0.0.9"; the proxy appended the client's real address.
    expect(clientAddress("10.0.0.5", "1.1.1.1, 10.0.0.9, 198.51.100.1", proxies)).toBe("198.51.100.1");
    // Several trusted hops, each appending what it received from.
    expect(clientAddress("10.0.0.5", "1.1.1.1, 198.51.100.1, 10.0.0.4", proxies)).toBe("198.51.100.1");
    expect(clientAddress("fd00::5", "2001:db8:aa:bb::77", proxies)).toBe("2001:db8:aa:bb::/64");
    // A mapped trusted peer is the IPv4 proxy it is.
    expect(clientAddress("::ffff:10.0.0.5", "198.51.100.1", proxies)).toBe("198.51.100.1");
  });

  test("a trusted hop passing something that is not an address is itself the client; no peer, no client", () => {
    expect(clientAddress("10.0.0.5", "198.51.100.1, not-an-ip", proxies)).toBe("10.0.0.5");
    expect(clientAddress("10.0.0.5", "198.51.100.1,", proxies)).toBe("10.0.0.5");
    expect(clientAddress("10.0.0.5", undefined, proxies)).toBe("10.0.0.5");
    expect(clientAddress("10.0.0.5", "10.0.0.6", proxies)).toBe("10.0.0.6");
    expect(clientAddress(null, "198.51.100.1", proxies)).toBeNull();
    expect(clientAddress("garbage", "198.51.100.1", proxies)).toBeNull();
  });

  test("an IPv6 client's site is its /48; IPv4 has none", () => {
    expect(siteKey(key("2001:db8:1:2::1"))).toBe("2001:db8:1::/48");
    expect(siteKey(key("2001:db8:1:ffff::1"))).toBe("2001:db8:1::/48");
    expect(siteKey(key("2001:db8:2:2::1"))).toBe("2001:db8:2::/48");
    expect(siteKey(key("::1"))).toBe("0:0:0::/48");
    expect(siteKey(key("203.0.113.7"))).toBeNull();
    expect(siteLike("2001:db8:1::/48")).toBe("2001:db8:1:%");
  });

  test("IPv6 clients are one client per /64", () => {
    expect(clientAddress("2001:db8:1:2::1", undefined, [])).toBe(clientAddress("2001:db8:1:2:ffff::9", undefined, []));
    expect(clientAddress("2001:db8:1:2::1", undefined, [])).not.toBe(clientAddress("2001:db8:1:3::1", undefined, []));
  });
});

test("the readings limit counts per client: an IPv6 /64 shares one, spoofed X-Forwarded-For does not escape it", async () => {
  const { request } = bareApp({ readingsPerMinute: 2, trustedProxies: [parseCidr("10.0.0.0/8")] });
  const post = (ip: string, xff?: string) =>
    request(`/v1/rounds/${"1".repeat(32)}/readings`, {
      method: "POST",
      ip,
      headers: { "content-type": "application/json", ...(xff ? { "x-forwarded-for": xff } : {}) },
      body: "{}",
    }).then((r) => r.status);
  expect(await post("2001:db8:5:6::1")).toBe(400);
  expect(await post("2001:db8:5:6::2")).toBe(400);
  expect(await post("2001:db8:5:6::3")).toBe(429);
  expect(await post("2001:db8:5:7::1")).toBe(400);
  // An untrusted peer cannot claim other addresses.
  expect(await post("203.0.113.9", "198.51.100.1")).toBe(400);
  expect(await post("203.0.113.9", "198.51.100.2")).toBe(400);
  expect(await post("203.0.113.9", "198.51.100.3")).toBe(429);
  // Behind the trusted proxy, each forwarded client has its own.
  expect(await post("10.0.0.1", "198.51.100.1")).toBe(400);
  expect(await post("10.0.0.1", "198.51.100.1")).toBe(400);
  expect(await post("10.0.0.1", "198.51.100.1")).toBe(429);
  expect(await post("10.0.0.1", "203.0.113.200")).toBe(400);
});

describe("RateLimit", () => {
  test("a bucket idle a minute is full again, and is dropped: keys held are those touched within the minute", () => {
    let now = 0;
    const limit = new RateLimit(2, () => now);
    expect([limit.take("a"), limit.take("a"), limit.take("a")]).toEqual([true, true, false]);
    for (let i = 0; i < 50_000; i++) {
      now += 10;
      limit.take(`k${i}`);
    }
    // 500 s of keys, one every 10 ms: only the last minute's are held (no scan of the rest on any take).
    expect(limit.size).toBe(6_000);
    expect(limit.take("a")).toBe(true);
    // A key touched within the minute is kept, and refills at its rate.
    now += 1;
    expect([limit.take("a"), limit.take("a")]).toEqual([true, false]);
    now += 30_000;
    expect(limit.take("a")).toBe(true);
  });
});
