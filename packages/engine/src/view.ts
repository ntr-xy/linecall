// View checks: does the window show the scene the spec's geometry was drawn on?
//
// `none` is a spec whose reference view is not yet calibrated: every window passes. The `sobel_orientation_v1` kind
// (a lighting-invariant gradient-orientation signature over a static-scenery mask, architecture §3.3) implements the
// same ViewCheck interface; it decodes what it needs through the Decoder it is handed.

import type { ViewCheck, ViewOutcome } from "./pipeline";

export class NoViewCheck implements ViewCheck {
  async check(): Promise<ViewOutcome> {
    return { matches: true, view: { kind: "none" } };
  }
}
