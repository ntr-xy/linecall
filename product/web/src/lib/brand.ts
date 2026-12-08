// The product's visible brand, in one place so a rename is one edit. In sentences the name is "Linecall"; the marquee
// sets it in capitals, LINE in ink and CALL in the shell's deep orange (BRAND.wordmark). Usage: product/web/BRAND.md.
export const BRAND = {
  name: "Linecall",
  /** The marquee wordmark, split where the second half takes the shell colour. */
  wordmark: ["LINE", "CALL"] as const,
  /** What it is, in one line: the subtitle under the name. */
  subtitle: "Prediction markets on live street cameras",
  /** The call to play, as the hero sets it: two lines, the second lit. */
  tagline: ["Over the line or under.", "Make the call."] as const,
  /** The source: programs, engine, verifier and this site. Its README holds the setup and the rerun instructions. */
  repo: "https://github.com/ntr-xy/linecall",
  /** Where a player, a judge or a camera owner writes to us. */
  contact: "hello@linecall.trade",
} as const;

/** The tagline as one line of text (titles, share text, meta descriptions). */
export const TAGLINE = BRAND.tagline.join(" ");
