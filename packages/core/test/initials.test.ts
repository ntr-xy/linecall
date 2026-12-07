// Arcade initials: the exact message a wallet signs, the signature check, and the rules on the characters.

import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { expect, test } from "bun:test";
import denylist from "../src/initials-denylist.json";
import { initialsDenied, initialsMessage, initialsSigned, initialsValid, type InitialsClaim } from "../src";

const secret = ed25519.utils.randomSecretKey();
const wallet = base58.encode(ed25519.getPublicKey(secret));
const sign = (c: Omit<InitialsClaim, "signature">, key = secret): InitialsClaim => ({
  ...c,
  signature: base58.encode(ed25519.sign(new TextEncoder().encode(initialsMessage(c)), key)),
});

test("the message is exactly the documented text", () => {
  expect(initialsMessage({ wallet: "W1", initials: "AB7", at: 1_800_000_000 })).toBe(
    "Parallax initials\nwallet: W1\ninitials: AB7\nat: 1800000000",
  );
});

test("a claim is signed only by its wallet, over its own initials and time", () => {
  const claim = sign({ wallet, initials: "ACE", at: 1_800_000_000 });
  expect(initialsSigned(claim)).toBe(true);
  expect(initialsSigned({ ...claim, initials: "ACF" })).toBe(false);
  expect(initialsSigned({ ...claim, at: 1_800_000_001 })).toBe(false);
  const other = ed25519.utils.randomSecretKey();
  expect(initialsSigned(sign({ wallet, initials: "ACE", at: 1_800_000_000 }, other))).toBe(false);
  for (const malformed of [{ signature: "0OIl" }, { signature: "abc" }, { wallet: "1" + wallet }, { wallet: "x" }])
    expect(initialsSigned({ ...claim, ...malformed })).toBe(false);
});

test("three of A-Z and 0-9; the denylist is of such initials and refuses them", () => {
  for (const ok of ["AAA", "A1Z", "007"]) expect(initialsValid(ok)).toBe(true);
  for (const bad of ["aaa", "AB", "ABCD", "A-B", "ÄBC", " AB", "AB\n"]) expect(initialsValid(bad)).toBe(false);
  expect(denylist.denied.length).toBeGreaterThan(10);
  for (const d of denylist.denied) {
    expect(initialsValid(d)).toBe(true);
    expect(initialsDenied(d)).toBe(true);
  }
  expect(initialsDenied("ACE")).toBe(false);
});

test("a small-order public key cannot be named by a forged signature (strict verification)", () => {
  // The identity point as the "wallet", and R = identity, S = 0: valid for any message under ZIP-215's rules.
  const identity = new Uint8Array(32);
  identity[0] = 1;
  const forged = new Uint8Array(64);
  forged[0] = 1;
  const claim = { wallet: base58.encode(identity), initials: "ACE", at: 1_800_000_000 };
  expect(ed25519.verify(forged, new TextEncoder().encode(initialsMessage(claim)), identity)).toBe(true);
  expect(initialsSigned({ ...claim, signature: base58.encode(forged) })).toBe(false);
});
