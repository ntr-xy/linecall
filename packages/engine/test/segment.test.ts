import { expect, test } from "bun:test";
import { fromHex } from "@parallax/core";
import { join } from "node:path";
import { SegmentDefect, WrongRung } from "../src/errors";
import { validateSegment, validateStream } from "../src/segment";
import { firstSliceType, SpsError, streamFormat } from "../src/sps";
import { withoutIdr } from "./support/nal-edit";

// SPS NAL units from live YouTube segments of the Tokyo feed (itag 270 and 230), with their Annex-B start codes.
const SPS_1080 = "0000000167640028acb403c0113f2e02d40404050000030001000003003c0f1832a0";
const SPS_360 = "00000001674d401eda0280bfe5c05a808080a0000003002000000781e2c5d4";

test("the SPS gives the RFC 6381 codec and the cropped picture size", () => {
  // High profile, 1088 coded lines cropped to 1080, emulation-prevention bytes in the stream.
  expect(streamFormat(fromHex(SPS_1080))).toEqual({ codec: "avc1.640028", width: 1920, height: 1080 });
  expect(streamFormat(fromHex(SPS_360))).toEqual({ codec: "avc1.4d401e", width: 640, height: 360 });
  expect(() => streamFormat(fromHex("0000000168ef3cb0"))).toThrow(SpsError); // a PPS only
  expect(() => streamFormat(fromHex(SPS_360.slice(0, 20)))).toThrow(/ends early/);
});

// A real whole segment: Boston sq 4849211 (720p30 avc1.4d401f), 2 s at 30 fps.
const SEGMENT = await Bun.file(
  join(import.meta.dir, "../../../vectors/mpegts/boston-4849211-itag95-whole.mpegts"),
).bytes();
const RUNG = { width: 1280, height: 720, fps: 30, codec: "avc1.4d401f" };
const INFO = { sq: 4849211, pdtMs: 0, durMs: 2000 };

test("a segment is valid only as a whole segment of the rung", () => {
  expect(validateSegment(SEGMENT, INFO, RUNG).length).toBe(32);
  const defect =
    (bytes: Uint8Array, info = INFO, rung = RUNG) =>
    () =>
      validateSegment(bytes, info, rung);
  expect(defect(new Uint8Array())).toThrow(SegmentDefect); // YouTube's empty 200
  expect(defect(SEGMENT.subarray(0, SEGMENT.length - 100))).toThrow(SegmentDefect);
  expect(defect(SEGMENT, { ...INFO, durMs: 5000 })).toThrow(/60 access units, 5000 ms at 30 fps needs 150/);
  expect(defect(SEGMENT, { ...INFO, durMs: 2001 })).toThrow(/not a whole number of frames/);
  expect(defect(SEGMENT, INFO, { ...RUNG, width: 1920, height: 1080 })).toThrow(/carries 1280x720 avc1\.4d401f/);
  expect(defect(SEGMENT, INFO, { ...RUNG, codec: "avc1.64001f" })).toThrow(SegmentDefect);
});

test("a segment must start with an IDR slice", () => {
  expect(() => validateSegment(withoutIdr(SEGMENT), INFO, RUNG)).toThrow(
    new SegmentDefect("the first coded slice is NAL type 1, not an IDR (5)"),
  );
  // AUD, SPS, PPS, then the slice: the first VCL NAL decides.
  const es = (...types: number[]) => fromHex(types.map((t) => `00000001${(0x20 | t).toString(16)}00`).join(""));
  expect(firstSliceType(es(9, 7, 8, 5, 1))).toBe(5);
  expect(firstSliceType(es(9, 7, 8, 1, 5))).toBe(1);
  expect(firstSliceType(es(9, 7, 8, 6))).toBe(null);
});

test("validateStream: the checks that need no index, owned once and shared by validateSegment", () => {
  const evidence = validateStream(SEGMENT, RUNG);
  expect(evidence.accessUnits).toBe(60);
  expect(evidence.payloadHash).toEqual(validateSegment(SEGMENT, INFO, RUNG));
  expect(() => validateStream(new Uint8Array(), RUNG)).toThrow(SegmentDefect);
  expect(() => validateStream(SEGMENT, { ...RUNG, width: 1920, height: 1080 })).toThrow(WrongRung);
  expect(() => validateStream(withoutIdr(SEGMENT), RUNG)).toThrow(
    new SegmentDefect("the first coded slice is NAL type 1, not an IDR (5)"),
  );
  // The frame count is validateSegment's alone: the same bytes under a 4 s index are refused.
  expect(() => validateSegment(SEGMENT, { ...INFO, durMs: 4000 }, RUNG)).toThrow(/60 access units/);
});
