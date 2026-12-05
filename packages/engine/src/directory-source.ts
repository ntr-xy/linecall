// A captured window on disk: `index.json` names the stream (its source locator) and lists its segments (sq, PDT,
// duration), and `<sq>.ts` holds
// each segment's bytes exactly as the feed served them. Readings replayed from a capture are the same Readings the
// live source would have produced from the same bytes. writeCapture() produces the layout (archives, fixtures).
// A capture that lacks the window, or holds bytes that are not its segments, is a local problem (CaptureIncomplete),
// never a statement about the feed.

import { formatSource, SourceLocatorJson, type SourceLocator, type Spec, type TrackingRange } from "@parallax/core";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CaptureIncomplete, SegmentDefect } from "./errors";
import type { SegmentSource } from "./pipeline";
import { validateSegment, type FetchedSegment } from "./segment";
import { selectWindow, type SegmentInfo } from "./window";

const nat = z.int().min(0);
export const CaptureIndex = z.strictObject({
  source: SourceLocatorJson,
  segments: z.array(z.strictObject({ sq: nat, pdtMs: nat, durMs: z.int().min(1) })),
});
export type CaptureIndex = z.output<typeof CaptureIndex>;

export class DirectorySource implements SegmentSource {
  readonly description: string;

  private constructor(
    private readonly dir: string,
    private readonly captured: CaptureIndex,
    private readonly rung: Spec["source"]["rung"],
  ) {
    this.description = `capture ${dir}`;
  }

  get locator(): SourceLocator {
    return this.captured.source;
  }

  /** Opens a capture of `locator`'s stream, read in `rung`; refuses a capture of any other stream. */
  static async open(dir: string, locator: SourceLocator, rung: Spec["source"]["rung"]): Promise<DirectorySource> {
    let raw: unknown;
    try {
      raw = await Bun.file(join(dir, "index.json")).json();
    } catch (e) {
      throw new CaptureIncomplete(`${dir}: no readable index.json: ${(e as Error).message}`);
    }
    const parsed = CaptureIndex.safeParse(raw);
    if (!parsed.success) throw new CaptureIncomplete(`${dir}/index.json: ${parsed.error.message}`);
    const captured = parsed.data;
    if (formatSource(captured.source) !== formatSource(locator))
      throw new CaptureIncomplete(
        `${dir} is a capture of ${formatSource(captured.source)}, not ${formatSource(locator)}`,
      );
    return new DirectorySource(dir, captured, rung);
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

/** Write segments of `locator`'s stream as a capture directory (index.json + <sq>.ts). */
export async function writeCapture(
  dir: string,
  locator: SourceLocator,
  segments: readonly FetchedSegment[],
): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const s of segments) await Bun.write(join(dir, `${s.sq}.ts`), s.bytes);
  const index: CaptureIndex = {
    source: { platform: locator.platform, id: locator.id },
    segments: segments.map(({ sq, pdtMs, durMs }) => ({ sq, pdtMs, durMs })),
  };
  await Bun.write(join(dir, "index.json"), JSON.stringify(CaptureIndex.parse(index), null, 2) + "\n");
}
