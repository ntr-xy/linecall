// What H.264 encode a segment carries, read from its sequence parameter set: the RFC 6381 codec string and the
// decoded picture size. A spec's rung pins both, and the detector's crop is only meaningful on that exact picture,
// so every segment is checked against it (segment.ts), whatever source it came from. Also the type of a segment's
// first coded slice: a segment must start with an IDR picture to decode the same whichever window it opens.

export class SpsError extends Error {
  override name = "SpsError";
}

export type StreamFormat = { codec: string; width: number; height: number };

/** Profiles whose SPS carries chroma format and bit depth fields (ITU-T H.264 7.3.2.1.1). */
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** The format of the first SPS in an Annex-B H.264 elementary stream. */
export function streamFormat(es: Uint8Array): StreamFormat {
  const sps = firstNal(es, 7);
  if (!sps) throw new SpsError("no sequence parameter set in the segment");
  const r = new BitReader(unescape(sps.subarray(1)));
  const profile = r.u(8);
  const constraints = r.u(8);
  const level = r.u(8);
  r.ue(); // seq_parameter_set_id
  let chromaFormat = 1;
  if (HIGH_PROFILES.has(profile)) {
    chromaFormat = r.ue();
    if (chromaFormat === 3) r.u(1); // separate_colour_plane_flag
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.u(1); // qpprime_y_zero_transform_bypass_flag
    if (r.u(1)) throw new SpsError("SPS scaling matrices are not supported");
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) r.ue();
  else if (pocType === 1) {
    r.u(1);
    r.se();
    r.se();
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = r.ue() + 1;
  const heightMapUnits = r.ue() + 1;
  const frameMbsOnly = r.u(1);
  if (!frameMbsOnly) r.u(1); // mb_adaptive_frame_field_flag
  r.u(1); // direct_8x8_inference_flag
  let [left, right, top, bottom] = [0, 0, 0, 0];
  if (r.u(1)) [left, right, top, bottom] = [r.ue(), r.ue(), r.ue(), r.ue()];
  const subW = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const subH = chromaFormat === 1 ? 2 : 1;
  const [cropX, cropY] = chromaFormat === 0 ? [1, 2 - frameMbsOnly] : [subW, subH * (2 - frameMbsOnly)];
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return {
    codec: `avc1.${hex(profile)}${hex(constraints)}${hex(level)}`,
    width: widthMbs * 16 - cropX * (left + right),
    height: (2 - frameMbsOnly) * heightMapUnits * 16 - cropY * (top + bottom),
  };
}

/** The nal_unit_type of the first VCL NAL unit (a coded slice: types 1–5; 5 is an IDR slice), or null if none. */
export function firstSliceType(es: Uint8Array): number | null {
  for (const s of nalStarts(es)) {
    const type = s < es.length ? es[s]! & 0x1f : 0;
    if (type >= 1 && type <= 5) return type;
  }
  return null;
}

/** Where each NAL unit's header byte is: just after each 00 00 01 start code. */
function nalStarts(es: Uint8Array): number[] {
  const starts: number[] = [];
  for (let i = 0; i + 2 < es.length; i++)
    if (es[i] === 0 && es[i + 1] === 0 && es[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  return starts;
}

/** The first NAL unit of `type` (header byte included), up to the next start code. */
function firstNal(es: Uint8Array, type: number): Uint8Array | null {
  const starts = nalStarts(es);
  for (const [k, s] of starts.entries()) {
    if (s < es.length && (es[s]! & 0x1f) === type) {
      let end = starts[k + 1] === undefined ? es.length : starts[k + 1]! - 3;
      while (end > s && es[end - 1] === 0) end--; // trailing zeros belong to the next start code
      return es.subarray(s, end);
    }
  }
  return null;
}

/** Remove emulation-prevention bytes (00 00 03 -> 00 00). */
function unescape(b: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const x of b) {
    if (zeros >= 2 && x === 3) {
      zeros = 0;
      continue;
    }
    out.push(x);
    zeros = x === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

class BitReader {
  private bit = 0;
  constructor(private readonly b: Uint8Array) {}

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.b[this.bit >> 3];
      if (byte === undefined) throw new SpsError("SPS ends early");
      v = v * 2 + ((byte >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return v;
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) if (++zeros > 31) throw new SpsError("bad Exp-Golomb code in SPS");
    return 2 ** zeros - 1 + this.u(zeros);
  }

  se(): number {
    const k = this.ue();
    return k % 2 ? (k + 1) / 2 : -k / 2;
  }
}
