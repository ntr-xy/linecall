// How a segment LED readout is drawn, wherever it is drawn (the Segment component, the win card's canvas): the unlit
// cells behind each character, and the lit text with spaces as blank cells.

/** The unlit cells behind `value`: "8" for every 7-segment cell, "~" for every 14-segment one; punctuation stays. */
export const unlitCells = (value: string, kind: 7 | 14): string =>
  [...value].map((c) => (/[0-9A-Za-z\- ]/.test(c) ? (kind === 7 ? "8" : "~") : c)).join("");

/** The lit text: a space is "!", a blank cell in DSEG fonts, so it keeps its width. */
export const litCells = (value: string): string => value.replace(/ /g, "!");
