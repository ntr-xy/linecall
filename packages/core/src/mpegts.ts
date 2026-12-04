// MPEG-TS video payload: the bytes a segment's evidence hash is taken over.
//
// Definition: the concatenation, in packet order, of the PES payload bytes (PES headers removed) of the segment's
// single H.264 elementary stream (PMT stream_type 0x1b). Container framing, PSI tables, audio, adaptation fields and
// PES timestamps are excluded, so a muxed rendition and a video-only rendition of the same encode give the same bytes.
//
// The demuxer is deliberately strict: anything it cannot account for byte-for-byte is an error, never skipped.
// Locked by vectors/mpegts.json; a Rust mirror must reproduce it before the Rust engine port ships.

export class MpegTsError extends Error {
  override name = "MpegTsError";
}

const PACKET_LEN = 188;
const SYNC = 0x47;
const PAT_PID = 0x0000;
const STREAM_TYPE_H264 = 0x1b;

type Packet = {
  index: number;
  pid: number;
  pusi: boolean;
  cc: number;
  discontinuity: boolean;
  payload: Uint8Array | null; // null when the packet has an adaptation field only
  raw: Uint8Array;
};

/** The video elementary-stream bytes of one MPEG-TS segment. */
export function videoPayload(ts: Uint8Array): Uint8Array {
  const pkts = [...packets(ts)];
  const videoPid = findVideoPid(pkts);
  return concat(videoPes(pkts.filter((p) => p.pid === videoPid)));
}

function* packets(ts: Uint8Array): Generator<Packet> {
  if (ts.length === 0 || ts.length % PACKET_LEN !== 0)
    throw new MpegTsError(`length ${ts.length} is not a positive multiple of ${PACKET_LEN}`);
  for (let index = 0, off = 0; off < ts.length; index++, off += PACKET_LEN) {
    const raw = ts.subarray(off, off + PACKET_LEN);
    const fail = (why: string) => new MpegTsError(`packet ${index}: ${why}`);
    if (raw[0] !== SYNC) throw fail("bad sync byte");
    if (raw[1]! & 0x80) throw fail("transport error indicator set");
    const pid = ((raw[1]! & 0x1f) << 8) | raw[2]!;
    if (raw[3]! >> 6 !== 0) throw fail("scrambled");
    const afc = (raw[3]! >> 4) & 0x3;
    if (afc === 0) throw fail("reserved adaptation_field_control");
    let at = 4;
    let discontinuity = false;
    if (afc & 0x2) {
      const len = raw[4]!;
      if (5 + len > PACKET_LEN) throw fail("adaptation field overruns packet");
      if (len > 0) discontinuity = (raw[5]! & 0x80) !== 0;
      at = 5 + len;
    }
    yield {
      index,
      pid,
      pusi: (raw[1]! & 0x40) !== 0,
      cc: raw[3]! & 0x0f,
      discontinuity,
      payload: afc & 0x1 ? raw.subarray(at) : null,
      raw,
    };
  }
}

/** The PID of the one H.264 stream, from the PAT and PMT. Every repetition of either table must agree. */
function findVideoPid(pkts: Packet[]): number {
  const pmtPid = agree(
    pkts.filter((p) => p.pid === PAT_PID && p.pusi).map((p) => programMapPid(section(p, 0x00))),
    "PAT",
  );
  return agree(
    pkts.filter((p) => p.pid === pmtPid && p.pusi).map((p) => h264Pid(section(p, 0x02))),
    "PMT",
  );
}

function agree(values: number[], table: string): number {
  if (values.length === 0) throw new MpegTsError(`no ${table}`);
  if (values.some((v) => v !== values[0])) throw new MpegTsError(`${table} repetitions disagree`);
  return values[0]!;
}

/** One complete PSI section starting in this packet, CRC-checked. Sections spanning packets are not supported. */
function section(p: Packet, tableId: number): Uint8Array {
  const fail = (why: string) => new MpegTsError(`packet ${p.index}: PSI ${why}`);
  const payload = p.payload;
  if (!payload || payload.length < 1) throw fail("missing payload");
  const start = 1 + payload[0]!; // pointer_field
  if (start + 3 > payload.length) throw fail("header overruns packet");
  const s = payload.subarray(start);
  if (s[0] !== tableId) throw fail(`table_id ${s[0]} != ${tableId}`);
  if (!(s[1]! & 0x80)) throw fail("section_syntax_indicator not set");
  const total = 3 + (((s[1]! & 0x0f) << 8) | s[2]!);
  if (total > s.length) throw fail("section spans packets");
  if (total < 12) throw fail("section too short");
  const sec = s.subarray(0, total);
  if (crc32mpeg2(sec) !== 0) throw fail("CRC mismatch");
  if (sec[6] !== 0 || sec[7] !== 0) throw fail("multi-section tables are not supported");
  return sec;
}

function programMapPid(pat: Uint8Array): number {
  const pids: number[] = [];
  for (let at = 8; at < pat.length - 4; at += 4) {
    const program = (pat[at]! << 8) | pat[at + 1]!;
    if (program !== 0) pids.push(((pat[at + 2]! & 0x1f) << 8) | pat[at + 3]!);
  }
  if (pids.length !== 1) throw new MpegTsError(`PAT lists ${pids.length} programs, need exactly 1`);
  return pids[0]!;
}

function h264Pid(pmt: Uint8Array): number {
  const end = pmt.length - 4;
  let at = 12 + (((pmt[10]! & 0x0f) << 8) | pmt[11]!);
  const pids: number[] = [];
  while (at < end) {
    if (at + 5 > end) throw new MpegTsError("PMT stream entry overruns section");
    if (pmt[at] === STREAM_TYPE_H264) pids.push(((pmt[at + 1]! & 0x1f) << 8) | pmt[at + 2]!);
    at += 5 + (((pmt[at + 3]! & 0x0f) << 8) | pmt[at + 4]!);
  }
  if (at !== end) throw new MpegTsError("PMT stream loop does not end at the CRC");
  if (pids.length !== 1) throw new MpegTsError(`PMT lists ${pids.length} H.264 streams, need exactly 1`);
  return pids[0]!;
}

/** PES payload chunks of one PID, in order, with continuity and declared lengths checked. */
function videoPes(pkts: Packet[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let lastCc: number | undefined;
  let last: Packet | undefined;
  let open: { declared: number | null; got: number; index: number } | undefined;

  const close = () => {
    if (open && open.declared !== null && open.got !== open.declared)
      throw new MpegTsError(
        `PES starting at packet ${open.index}: ${open.got} payload bytes, header declares ${open.declared}`,
      );
  };

  for (const p of pkts) {
    const fail = (why: string) => new MpegTsError(`packet ${p.index}: ${why}`);
    if (lastCc !== undefined && !p.discontinuity) {
      if (p.payload === null) {
        if (p.cc !== lastCc) throw fail(`continuity counter ${p.cc} on a payload-less packet, expected ${lastCc}`);
      } else if (p.cc === lastCc) {
        // A repeated packet is legal exactly once and must be identical; it carries no new bytes.
        if (!last || !equal(last.raw, p.raw)) throw fail("repeated continuity counter on a different packet");
        continue;
      } else if (p.cc !== ((lastCc + 1) & 0x0f)) {
        throw fail(`continuity counter ${p.cc}, expected ${(lastCc + 1) & 0x0f}: packets lost`);
      }
    }
    lastCc = p.cc;
    last = p;
    if (p.payload === null) continue;

    if (p.pusi) {
      close();
      const h = p.payload;
      if (h.length < 9 || h[0] !== 0 || h[1] !== 0 || h[2] !== 1) throw fail("PES start code missing");
      if (h[3]! < 0xe0 || h[3]! > 0xef) throw fail(`PES stream_id 0x${h[3]!.toString(16)} is not video`);
      if ((h[6]! & 0xc0) !== 0x80) throw fail("PES optional header marker bits wrong");
      const headerLen = h[8]!;
      if (9 + headerLen > h.length) throw fail("PES header spans packets");
      const pesLen = (h[4]! << 8) | h[5]!;
      if (pesLen !== 0 && pesLen < 3 + headerLen) throw fail("PES length shorter than its header");
      const body = h.subarray(9 + headerLen);
      open = { declared: pesLen === 0 ? null : pesLen - 3 - headerLen, got: body.length, index: p.index };
      chunks.push(body);
    } else {
      if (!open) throw fail("video payload before the first PES start");
      open.got += p.payload.length;
      chunks.push(p.payload);
    }
  }
  close();
  if (!open) throw new MpegTsError("no video PES");
  return chunks;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((at, c) => (out.set(c, at), at + c.length), 0);
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32/MPEG-2 (poly 0x04c11db7, init 0xffffffff, no reflection). Over a section including its CRC, it is 0. */
function crc32mpeg2(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ x) & 0xff]!) >>> 0;
  return c;
}
