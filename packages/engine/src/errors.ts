// How a read can end other than with an ok Reading. Feed failures become Reading statuses (engine.ts); the rest are
// not readings at all and end the CLI with a distinct exit code (cli.ts).

/** The feed cannot be reached or read at all (stream offline, no matching rendition, no PDT): `feed_down`. */
export class FeedUnavailable extends Error {
  override name = "FeedUnavailable";
}

/** A listed segment could not be obtained as valid bytes, after the source's retries: `missing_segments`. */
export class SegmentUnavailable extends Error {
  override name = "SegmentUnavailable";
}

/** A body that is not one whole, well-formed segment (segment.ts). Sources retry these. */
export class SegmentDefect extends Error {
  override name = "SegmentDefect";
}

/** The window has not finished yet at the source's live edge. Not a reading: run again later. */
export class WindowNotReady extends Error {
  override name = "WindowNotReady";
  constructor(
    message: string,
    /** Epoch ms after which a retry can succeed. */
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

/** This machine cannot run the spec as pinned (ffmpeg, ORT or model mismatch, unsupported kind). Not a reading. */
export class EngineRefusal extends Error {
  override name = "EngineRefusal";
}
