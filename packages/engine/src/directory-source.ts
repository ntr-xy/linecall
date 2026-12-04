// A captured window on disk: `index.json` lists the segments (sq, PDT, duration) of one video, and `<sq>.ts` holds
// each segment's bytes exactly as the feed served them. Readings replayed from a capture are the same Readings the
// live source would have produced from the same bytes. writeCapture() produces the layout (archives, fixtures).
// A capture that lacks the window, or holds bytes that are not its segments, is a local problem (CaptureIncomplete),
// never a statement about the feed.

import type { Spec, TrackingRange } from "@parallax/core";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CaptureIncomplete, SegmentDefect } from "./errors";
import type { SegmentSource } from "./pipeline";
import { validateSegment, type FetchedSegment } from "./segment";
import { selectWindow, type SegmentInfo } from "./window";

const nat = z.int().min(0);
export const CaptureIndex = z.strictObject({
  video: z.string().min(1),
  segments: z.array(z.strictObject({ sq: nat, pdtMs: nat, durMs: z.int().min(1) })),
});
export type CaptureIndex = z.infer<typeof CaptureIndex>;

export class DirectorySource implements SegmentSource {
  readonly description: string;

  private constructor(
    private readonly dir: string,
    private readonly captured: CaptureIndex,
    private readonly rung: Spec["source"]["rung"],
  ) {
    this.description = `capture ${dir}`;
  }

  /** Opens a capture of the spec's source; refuses a capture of any other video. */
  static async open(dir: string, source: Spec["source"]): Promise<DirectorySource> {
    let raw: unknown;
    try {
      raw = await Bun.file(join(dir, "index.json")).json();
    } catch (e) {
      throw new CaptureIncomplete(`${dir}: no readable index.json: ${(e as Error).message}`);
    }
    const parsed = CaptureIndex.safeParse(raw);
    if (!parsed.success) throw new CaptureIncomplete(`${dir}/index.json: ${parsed.error.message}`);
    const captured = parsed.data;
    if (captured.video !== source.video)
      throw new CaptureIncomplete(`${dir} is a capture of ${captured.video}, not ${source.video}`);
    return new DirectorySource(dir, captured, source.rung);
  }

  async plan(range: TrackingRange): Promise<SegmentInfo[]> {
    const sel = selectWindow(this.captured.segments, range);
    if (!sel.ok) throw new CaptureIncomplete(`${this.dir}: ${sel.reason}`);
    return sel.segments;
  }

  async fetch(segment: SegmentInfo): Promise<FetchedSegment> {
    const file = Bun.file(join(this.dir, `${segment.sq}.ts`));
    if (!(await file.exists())) throw new CaptureIncomplete(`sq ${segment.sq}: ${file.name} is not in the capture`);
    const bytes = await file.bytes();
    try {
      return { ...segment, bytes, payloadHash: validateSegment(bytes, segment, this.rung) };
    } catch (e) {
      if (e instanceof SegmentDefect) throw new CaptureIncomplete(`sq ${segment.sq} in ${this.dir}: ${e.message}`);
      throw e;
    }
  }
}

/** Write segments as a capture directory (index.json + <sq>.ts). */
export async function writeCapture(dir: string, video: string, segments: readonly FetchedSegment[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const s of segments) await Bun.write(join(dir, `${s.sq}.ts`), s.bytes);
  const index: CaptureIndex = {
    video,
    segments: segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs })),
  };
  await Bun.write(join(dir, "index.json"), JSON.stringify(CaptureIndex.parse(index), null, 2) + "\n");
}
