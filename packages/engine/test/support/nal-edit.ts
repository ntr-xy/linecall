// Segment bytes with one NAL unit header rewritten in place: the TS and PES structure stay intact.

/** The header byte offsets of the coded slices (NAL types 1–5) found in a segment's bytes. */
function sliceHeaders(segment: Uint8Array): number[] {
  const at: number[] = [];
  for (let i = 0; i + 3 < segment.length; i++)
    if (segment[i] === 0 && segment[i + 1] === 0 && segment[i + 2] === 1) {
      const type = segment[i + 3]! & 0x1f;
      if (type >= 1 && type <= 5) at.push(i + 3);
    }
  return at;
}

function relabel(segment: Uint8Array, header: number | undefined, type: number): Uint8Array {
  if (header === undefined) throw new Error("no such slice header in the segment's bytes");
  const b = segment.slice();
  b[header] = (b[header]! & 0xe0) | type;
  return b;
}

/** The IDR slice relabelled as a non-IDR slice (type 5 -> 1). */
export const withoutIdr = (segment: Uint8Array) =>
  relabel(
    segment,
    sliceHeaders(segment).find((h) => (segment[h]! & 0x1f) === 5),
    1,
  );

/** The k-th coded slice relabelled as filler data (type 12): its access unit holds no picture, and ffmpeg says nothing. */
export const withoutPicture = (segment: Uint8Array, k: number) => relabel(segment, sliceHeaders(segment)[k], 12);
