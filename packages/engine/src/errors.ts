// How a read can end other than with an ok Reading: a closed set.
//
// Only positive evidence about the feed becomes a failed Reading, because a verifier commits to it:
//   FeedDown        -> feed_down         the feed's own timestamps place an outage over the window: the broadcast
//                                        had not started by the window's end or had ended before its start, the
//                                        stream ended (ENDLIST) before the window ended, or consecutive segments
//                                        leave a hole in time that overlaps the window.
//   FootageMissing  -> missing_segments  the feed positively no longer has footage the window needs: it is below the
//                                        DVR head of every client's fresh playlist, or no client serves it in the
//                                        spec's rung.
// A present-tense status (private, removed, not live now) says nothing about a past window on its own.
// Everything else says nothing about the feed and must not be committed to; the CLI exits without a Reading
// (cli.ts maps each class to an exit code): this machine could not reach YouTube or read a local capture, the
// window has not finished, the feed contradicts itself, or this engine cannot run the spec.

/** Reading status feed_down. */
export class FeedDown extends Error {
  override name = "FeedDown";
}

/** Reading status missing_segments. */
export class FootageMissing extends Error {
  override name = "FootageMissing";
}

/**
 * This machine could not get an answer about the feed: tool missing or failing, unrecognised yt-dlp errors, bot
 * checks, rate limits, network and DNS failures, timeouts, or a body that stayed defective after every retry.
 */
export class SourceUnreachable extends Error {
  override name = "SourceUnreachable";
}

/** The window has not finished yet at the live edge. */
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

/** This machine did not finish the read by its deadline (deadline.ts; decoding under load). Retryable; not a reading. */
export class ReadTimedOut extends Error {
  override name = "ReadTimedOut";
}

/** The feed contradicts itself: two clients place the same sq at different times. */
export class FeedInconsistent extends Error {
  override name = "FeedInconsistent";
}

/** A local capture directory lacks what the window needs or holds bytes that are not its segments. */
export class CaptureIncomplete extends Error {
  override name = "CaptureIncomplete";
}

/** This machine cannot run the spec as pinned (ffmpeg, ORT, model or view blob mismatch, unsupported kind). */
export class EngineRefusal extends Error {
  override name = "EngineRefusal";
}

/** A body that is not one whole, well-formed segment (segment.ts). Sources retry these. */
export class SegmentDefect extends Error {
  override name = "SegmentDefect";
}

/** A well-formed segment of another encode than the spec's rung. Retrying the same client cannot help. */
export class WrongRung extends SegmentDefect {
  override name = "WrongRung";
}
