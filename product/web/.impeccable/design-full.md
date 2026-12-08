---
name: Linecall
description: A 90s Japanese game-center cabinet in attract mode, where a live street camera is the CRT and every trade is pressed on the control deck.
colors:
  shell: "oklch(0.7 0.19 45)"
  shell-hi: "oklch(0.78 0.16 55)"
  shell-lo: "oklch(0.55 0.18 38)"
  ink: "oklch(0.18 0.02 50)"
  deck: "oklch(0.25 0.014 50)"
  deck-2: "oklch(0.31 0.016 50)"
  deck-line: "oklch(0.4 0.02 55)"
  glass: "oklch(0.15 0.015 260)"
  marquee: "oklch(0.96 0.06 95)"
  paper: "oklch(0.97 0.015 90)"
  paper-line: "oklch(0.6 0.03 70)"
  lit: "oklch(0.93 0.015 80)"
  dim: "oklch(0.72 0.02 70)"
  yes: "oklch(0.58 0.2 262)"
  yes-hi: "oklch(0.76 0.14 262)"
  no: "oklch(0.95 0.02 90)"
  amber: "oklch(0.83 0.17 75)"
  amber-off: "oklch(0.34 0.05 70)"
  led-red: "oklch(0.66 0.23 28)"
  led-green: "oklch(0.82 0.19 140)"
typography:
  display:
    fontFamily: "Big Shoulders Display, Archivo Variable, sans-serif"
    fontSize: "min(16.5cqi, 5.4rem)"
    fontWeight: 900
    lineHeight: 0.9
    letterSpacing: "normal"
  headline:
    fontFamily: "Big Shoulders Display, Archivo Variable, sans-serif"
    fontSize: "clamp(1.5rem, 2.1vw, 1.9rem)"
    fontWeight: 900
    lineHeight: 1
    letterSpacing: "normal"
  title:
    fontFamily: "Big Shoulders Display, Archivo Variable, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 900
    lineHeight: 1.1
    letterSpacing: "0.12em"
  body:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.625
    letterSpacing: "normal"
    fontFeature: "\"tnum\""
  label:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: "0.18em"
  readout:
    fontFamily: "DSEG7, ui-monospace, monospace"
    fontSize: "3rem"
    fontWeight: 700
    lineHeight: 1
  readout-alpha:
    fontFamily: "DSEG14, ui-monospace, monospace"
    fontSize: "13px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.08em"
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.625
rounded:
  chip: "7px"
  glass: "8px"
  control: "10px"
  bezel: "12px"
  marquee: "14px"
  start: "16px"
  panel: "18px"
  cab: "22px"
  deck: "28px"
  base: "40px"
  cap: "9999px"
spacing:
  gutter: "12px"
  gutter-sm: "24px"
  gap: "20px"
  panel: "16px"
  deck-y: "20px"
  deck-x: "40px"
  section: "80px"
components:
  button-yes:
    backgroundColor: "{colors.yes}"
    textColor: "#ffffff"
    rounded: "{rounded.cap}"
    size: "92px"
    typography: "{typography.title}"
  button-no:
    backgroundColor: "{colors.no}"
    textColor: "{colors.ink}"
    rounded: "{rounded.cap}"
    size: "92px"
    typography: "{typography.title}"
  button-side-not-taken:
    backgroundColor: "transparent"
    textColor: "{colors.lit}"
    rounded: "{rounded.cap}"
    size: "92px"
  button-start:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
    rounded: "{rounded.start}"
    padding: "16px 12px 12px"
  button-start-disabled:
    backgroundColor: "{colors.deck-2}"
    textColor: "{colors.dim}"
    rounded: "{rounded.start}"
  chip-stake:
    backgroundColor: "transparent"
    textColor: "{colors.lit}"
    rounded: "{rounded.chip}"
    padding: "4px 10px"
  chip-stake-active:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
    rounded: "{rounded.chip}"
    padding: "4px 10px"
  rail-chip-live:
    backgroundColor: "{colors.deck-2}"
    textColor: "{colors.led-red}"
    rounded: "{rounded.glass}"
    padding: "4px 10px"
  rail-chip-open:
    backgroundColor: "{colors.led-green}"
    textColor: "{colors.ink}"
    rounded: "{rounded.glass}"
    padding: "4px 10px"
  rail-chip-busy:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
    rounded: "{rounded.glass}"
    padding: "4px 10px"
  panel:
    backgroundColor: "{colors.deck}"
    textColor: "{colors.lit}"
    rounded: "{rounded.panel}"
    padding: "{spacing.panel}"
  crt:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.lit}"
    rounded: "{rounded.cab}"
  receipt:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    padding: "28px 28px 40px"
    width: "480px"
  nav-tab:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "9px"
    padding: "8px 14px"
    typography: "{typography.label}"
  nav-tab-active:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.marquee}"
  led-ticker:
    backgroundColor: "{colors.glass}"
    textColor: "{colors.amber}"
    rounded: "{rounded.glass}"
    padding: "8px 12px"
    typography: "{typography.readout-alpha}"
  wordmark-line:
    textColor: "{colors.ink}"
    typography: "{typography.display}"
  wordmark-call:
    textColor: "{colors.shell-lo}"
    typography: "{typography.display}"
  wordmark-line-dark:
    textColor: "{colors.lit}"
  wordmark-call-dark:
    textColor: "{colors.shell}"
  button-save-progress-marquee:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
    typography: "{typography.label}"
  button-save-progress-marquee-hover:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.marquee}"
  button-save-progress-deck:
    backgroundColor: "transparent"
    textColor: "{colors.amber}"
    rounded: "{rounded.control}"
    padding: "8px 14px"
    typography: "{typography.label}"
  button-save-progress-deck-hover:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
  coin-slot:
    backgroundColor: "oklch(0.2 0.01 50)"
    textColor: "{colors.marquee}"
    rounded: "{rounded.marquee}"
    padding: "16px 20px"
  sim-tag:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
    rounded: "6px"
    padding: "4px 8px"
    typography: "{typography.label}"
  site-footer:
    backgroundColor: "{colors.deck}"
    textColor: "{colors.lit}"
    rounded: "{rounded.base}"
    padding: "48px 56px 40px"
  manual:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "48px 56px"
  step-lamp:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.ink}"
    rounded: "{rounded.cap}"
    size: "40px"
  code-block:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.lit}"
    rounded: "{rounded.bezel}"
    padding: "14px 16px"
    typography: "{typography.mono}"
  link-out:
    textColor: "{colors.shell-lo}"
  led-numbers:
    backgroundColor: "{colors.glass}"
    textColor: "{colors.amber}"
    rounded: "{rounded.bezel}"
    padding: "16px"
---

# Design System: Linecall

## Overview

**Creative North Star: "The Attract-Mode Cabinet"**

Linecall is a 90s Japanese game-center cabinet left running in attract mode. The page is the cabinet. Its moulded tangerine shell carries diagonal mould lines. A backlit cream marquee runs across the top. A black CRT bezel frames the live street camera, the charcoal control deck sits at the foot, and the readouts are amber segment LEDs with their unlit digits showing. A trade is a press on Sanwa-style caps and one amber START. The leaderboard is the high-score table and the proof is a thermal-paper receipt. Every surface is an object you could find on a real cabinet, and nothing is a generic dashboard card.

The density is loud, close and physical. Things sit proud of the shell on thick ink outlines with a moulded drop beneath them, lamps glow, and press-down travel is real. The world refuses the category default for prediction markets (a charcoal dashboard with green and red cards) and the anti-references the product owner named: generic crypto neon on black, online-casino lobby chrome, cyberpunk Tokyo cliché (rain, magenta and cyan neon, glitch), and SaaS card grids.

Two constraints come from product and legal truth, not taste, and outrank every visual decision. Nothing is drawn in front of the embedded YouTube player. YES and NO never depend on colour alone.

**Key Characteristics:**
- Drenched tangerine shell (`shell` family) as the page itself, with charcoal deck and ink-black CRT objects sitting on it.
- Three typographic voices: marquee lettering (Big Shoulders Display 900), deck print (Archivo), machine readouts (DSEG7/DSEG14).
- Amber is the lit signal: LEDs, the counting-line marks, focus, and the one START.
- Depth comes from moulding: a thick ink outline, a solid drop in the shell's shade, and a warm soft blur.
- The CRT glass holds the camera's own player and nothing else.

## Colors

The palette is a lit plastic cabinet: one drenched warm hue for the body, near-black warm neutrals for the hardware, cream for lit plastic and paper, and a few lamp colours with fixed meanings.

### Primary
- **Cabinet Tangerine** (`shell`): the page background everywhere (body and `.shell-bg`). It is lit by `shell-hi` at the centre and shaded by `shell-lo` at the edges, with 6px diagonal mould lines every 52px at 115°.
- **Moulded Shadow Orange** (`shell-lo`): the solid drop under every object that sits on the shell, and the second half of the wordmark ("CALL").
- **Shell Highlight** (`shell-hi`): the centre of the shell's horizontal light falloff only.

### Secondary
- **Sanwa Cobalt** (`yes`, with `yes-hi` as the cap's specular highlight): the YES cap, YES text on tickets, and YES bars on charts. Nothing else is cobalt. It is the only cool colour on the cabinet.
- **Cream Cap** (`no`): the NO cap. NO is cream plastic and is never red.

### Tertiary
- **Segment Amber** (`amber`): lit LED digits (with a 10px glow), counting-line pointers and bracket, the START button, the active stake chip, COLLECT, the focus ring and the text selection.
- **Unlit Segment** (`amber-off`, at 45% opacity): the dark "8"s behind every lit digit.
- **Lamp Red** (`led-red`): the LIVE lamp, void rounds, errors and losses on the high-score table.
- **Lamp Green** (`led-green`): MARKET OPEN, the current step on the stage lamps, OK notices and profit.

### Neutral
- **Cabinet Ink** (`ink`): outlines (3–4px), the CRT bezel, the mobile tab bar, the proof section, and text on light surfaces.
- **Deck Charcoal** (`deck`, `deck-2`): deck panels and the control deck, which runs as a gradient from `deck-2` into `deck` over its top 30%. `deck-2` also backs plain and live rail chips.
- **Deck Seam** (`deck-line`): hairline borders on the deck (stake chips, the segment-display bezel) and scrollbars.
- **CRT Glass** (`glass`): behind the player, the segment displays, the LED ticker and the landing high-score board. It is the one blue-tinted neutral.
- **Backlit Marquee** (`marquee`): the top strip (a radial glow from near-white to `marquee`), headings on the deck, and status words on the CRT rail. On the landing site the strip is lit acrylic (`.marquee-glass`): the same cream at about 90% opacity with an 18px backdrop blur, a top-edge sheen and a bottom edge light, sticky from 1024px up, so what scrolls under it blurs through the plastic. It always carries PLAY, a lit cabinet button (ink, red lamp turning amber on hover) that opens the app in a new tab, as every link from the site into the app does.
- **Thermal Paper** (`paper`, rules in `paper-line`): receipts, tickets and the How to Play board.
- **Deck Print** (`lit`, `dim`): primary and secondary text on dark surfaces.

### Named Rules
**The Lamp Meaning Rule.** Each lamp colour keeps one meaning on every screen: amber means lit or actionable now, green means open, current or profit, and red means live, void, error or loss. Green and red never stand for YES and NO.

**The Cobalt-and-Cream Rule.** YES is cobalt and NO is cream, both with ink outlines. The side not taken drops to a transparent cap with a dashed `lit` outline. Both caps also always carry their word (YES/NO, OVER/UNDER) and a plain-language line ("Over 44", "44 or less").

## Typography

**Display Font:** Big Shoulders Display 800/900 (with Archivo Variable)
**Body Font:** Archivo Variable (with ui-sans-serif, system-ui)
**Readout Fonts:** DSEG7 Classic Bold for numbers and clocks, DSEG14 Classic Bold for letters (with ui-monospace)
**Mono:** ui-monospace stack, only for hashes, signatures and the rerun command on the receipt

**Character:** Condensed marquee lettering shouts the headings, sturdy Archivo prints the deck's small text, and the segment fonts are the machine talking. Numbers are tabular everywhere (`font-variant-numeric: tabular-nums` on body).

### Hierarchy
- **Display** (900, min(16.5cqi, 5.4rem), 0.9, uppercase): the landing headline only, sized to its own column in container units so the call always sets as three lines. Its lit second line is `marquee` with a 3px ink stroke and a 5px ink offset. Section heads on the landing step down to clamp(3rem, 6vw, 5rem) or 3rem; the docs title is clamp(3rem, 5vw, 4.25rem) and its section heads clamp(2.25rem, 4vw, 2.75rem).
- **Headline** (900, clamp(1.5rem, 2.1vw, 1.9rem), 1, uppercase): the round's question under the CRT ("Over 44 cars in the 19:00 minute?").
- **Title** (900, 20–30px, 0.06–0.14em tracking, uppercase): panel headings in `marquee` (ROUND BOARD, LEADERBOARD), CRT status words, cap labels, START, the receipt result bar.
- **Body** (600–700, 13–15px, leading 1.5–1.625): deck explanations, quote lines and receipt rows. Longer copy runs at 16–18px, capped at 34–52ch on the landing and 70ch in the fine print.
- **Label** (800, 10–11px, 0.12–0.18em, uppercase): the names of readouts and controls (STAKE · MUSDC, SECONDS LEFT, WINDOW · JST, KEY Y), usually in `dim`.
- **Readout** (DSEG7, 28–60px): countdowns, prices, stakes, counts and the window clock. DSEG14 sets the LED ticker, high-score initials and LOADING.

### Named Rules
**The Three Voices Rule.** Marquee lettering is for what the cabinet announces, Archivo for what it explains, and DSEG for what the machine displays. A sentence is never set in DSEG7. DSEG14 carries sentences only on the LED ticker.

**The Unlit Segment Rule.** Every segment readout draws its unlit cells behind the lit ones ("8" for DSEG7, "~" for DSEG14), in `amber-off` at 45% on dark or `ink` at 15% on a lit surface. Its accessible name is the plain value ("53 cents a share", "4 minutes 12 seconds"), never the glyphs.

**The Unit Rule.** A price always carries its ¢ unit beside the segments, so a share price never reads as a car count next to the line.

## Layout

The cabinet's anatomy is the grid. The marquee runs across the top, inset 12px (24px from `sm`) with a 14px radius and a 4px ink frame. On the landing the marquee is inset 120px at `lg`. The control deck runs across the foot.

- **App play screen (≥1024px):** three columns, `300px | minmax(0,1fr) | 330px`, with a 20px gap. The round board is on the left. The centre holds the CRT, then the question and the stage lamps. Tickets and the leaderboard are on the right. The deck spans all three columns, is sticky at the bottom, and loses its bottom border and bottom radius so it reads as the cabinet's foot. The CRT's width follows the viewport's height (`max-width: calc((100dvh - 560px) * 16/9 + 60px)`) so the question and stage lamps stay above the deck.
- **App below 1024px:** one column in the order CRT, question, deck, tickets, leaderboard, round board. The deck comes right after the screen. Navigation moves to a fixed ink tab bar at the thumb (four columns, safe-area padded).
- **Landing (≥1024px):** `1fr | minmax(0, min(720px, 48vw)) | 1fr`, with the pitch on the left, the CRT in the centre and the leaderboard plus the last round on the right. The deck with PRESS START is flush with the bottom of the first viewport (`min-height: calc(100dvh - 7.5rem)`). Below the fold come How to Play on the shell and the proof on ink, with 80px vertical padding and containers of 64–72rem, then the cabinet's base (the footer) on the deck.
- **Docs (≥1024px):** `250px | minmax(0,1fr)` in a 72rem container: a sticky title and section index on the shell beside the paper manual. Below 1024px the index becomes a horizontal row of outlined ink chips above the manual. Manual copy runs at 17px, capped at 68ch.
- **Landing on a phone:** CRT, deck, pitch, scores. PRESS START stays above the fold.
- **Rhythm:** 4px base (Tailwind). Gutters are 12px and 24px, column gaps 20px, panel padding 16px, deck padding 20px by 20–48px, and gaps between readout rows 8–24px.
- **Breakpoints:** `sm` 640, `md` 768, `lg` 1024 (the desktop cabinet appears and the tab bar goes away), `2xl` 1536 (the cab chip appears in the marquee).

### Named Rules
**The Deck-In-Reach Rule.** The deck (side, stake, exact quote, START) is always within reach. It is sticky at the foot on desktop and comes directly after the screen on a phone. Nothing scrolls it out of the first screenful.

## Elevation & Depth

Depth is moulded plastic. Objects sit proud of the shell with a thick ink outline, a solid drop in `shell-lo` (or near-black under caps), and a warm, soft, orange-tinted blur below. Lit things add a glow. Nothing floats on a neutral grey shadow. The full shadow values live in `.impeccable/design.json`.

### Shadow Vocabulary
- **Proud panel** (`0 6px 0 -1px shell-lo, 0 14px 28px -8px oklch(0.3 0.12 40 / 0.55)`): deck panels, the landing high-score board and the fault panel.
- **CRT body** (`inset 0 0 0 3px oklch(0.32 0.02 50), 0 10px 0 shell-lo, 0 22px 40px -12px oklch(0.3 0.12 40 / 0.6)`): the CRT. The receipt and How to Play board use the same 10px drop.
- **Cap plinth** (`0 7px 0 oklch(0.12 0.01 50)`): arcade caps and START. This is the button's travel. On press the button translates 5px down and the plinth shortens.
- **Lit cap** (a 7px translucent ring plus a 36px glow in the cap's own colour, over the plinth): the chosen side.
- **LED glow** (text-shadow `0 0 10px` at 70% of the lamp colour): lit segments, the line bracket and pointers, the seal lamps.
- **Marquee halo** (`0 0 0 4–6px oklch(0.25 0.02 50), 0 0 40–60px` cream glow): the marquee only.

### Named Rules
**The Moulded Not Flat Rule.** A surface on the shell always has an ink outline plus an offset drop plus a soft blur. A flat borderless card has no place on the cabinet.

**The Dim-Not-Dark Rule.** Blinking lamps dim to 35% opacity and never vanish (`blink`, 1.1s, stepped). A lamp that goes out reads as a broken sign.

## Shapes

The cabinet has rounded, moulded corners at sizes that scale with the object. Stake chips are 7px. The CRT glass and rail chips are 8px. Marquee controls are 10px. The marquee is 14px, START 16px, panels 18px, the CRT body 22px (`--radius-cab`), and the deck 28px (its top rises to 34px on the app and 40px on the landing on desktop, and the landing's footer base shares the 40px top). Bezels set into a surface (the segment display, the docs' code block and LED numbers strip) are 12px. Caps, lamps and seal dots are full circles. Outlines are heavy: 4px ink on the marquee, deck, caps and START, and 3px on panels and stage lamps. Dashes mean "not this one": the side not taken, and the tear lines on receipts and tickets. The receipt's bottom edge is a zig-zag tear (a conic-gradient mask, 16px teeth).

## Components

### Mark and wordmark
The mark is two rings (the lenses that watch the same street) with the lens they share lit `amber`: the one count they agree on. One geometry in `src/lib/brand-mark.ts` draws it everywhere (`<Mark>`, `<Wordmark>`, the win card, and every file in `public/brand/`, generated by `bun run brand`). Rings are `ink` on the shell, marquee and paper, `lit` on the deck and glass; the lens is always `amber`. Ring weight follows size (`full` 7 from 64px with a centre dot, `bold` 9 in the marquee, `heavy` 12 in favicons). The wordmark is the mark (at 0.8em) then LINECALL in slanted marquee lettering, LINE in the ground's ink and CALL in `shell-lo` (`shell` on dark). In sentences the name is "Linecall". Usage: BRAND.md.

### SAVE PROGRESS
A secondary action, never cobalt (cobalt is YES): an outlined `ink` button on the marquee (2px border, 10px corners, 12px Archivo 800 at 0.1em) that fills `ink` with `marquee` text on hover, and an outlined `amber` one on the deck that fills `amber` with ink text on hover.

### Arcade caps (YES / NO)
The cabinet's signature input. Round Sanwa-style caps (92px on the play deck, 64px on the free-play deck, 64–96px on the landing) have a 4px ink border and a radial specular gradient. The cap carries its word, and a line beside it gives the plain condition and the live price.
- **States:** before a choice both caps are solid. Once a side is chosen it lights (ring and glow) and the other drops to a dashed, transparent outline. `aria-pressed` reflects the choice. Keys Y and N choose, and Enter presses START.
- **Press:** 5px down-travel, 150ms `ease-out-quart`. Disabled caps fade to 40% opacity and have no travel.

### START
The one primary action on the deck. It is a full-width amber slab with a radial highlight, a 4px ink border, the plinth and a 30px amber glow. The label is 30px marquee lettering. The second line always says exactly what pressing does ("BUY YES · 10.00") or what is missing ("PICK YES OR NO", "NOT ENOUGH MUSDC"). Disabled, it becomes a `deck-2` slab with `dim` text and no glow. Busy, it pulses and says SENDING or COIN…. On the landing the same role is the PRESS START coin slot: an inset `deck-line` frame with a red-lit slot that turns amber on hover.

### CRT
The ink bezel around the live feed.
- **Top rail:** rail chips (LIVE, ASLEEP, MARKET OPEN, THE MINUTE IS PLAYING) and the window clock in segments.
- **Glass:** a 16:9 `glass` area with an 8px radius, holding the embedded player alone.
- **Counting line:** a lit amber rail on the bezel at the line's height on both sides, running from the cabinet's edge to an arrowhead at the glass, so the eye joins the two across the picture; they pulse while the minute is counted. An amber bracket under the glass spans the line's width, captioned under it in two lines: where the line is, by a landmark in the picture from the cab's `lineAt` (THE LINE · ACROSS THE ROAD AT THE YELLOW X MARKS), then the rule (an up-down arrow, ANY CAR, BUS OR TRUCK CROSSING IT, EITHER WAY, COUNTS). Counts are always "vehicles" (cars, buses and trucks: the spec's detector classes), never "cars". All placed in the spec's frame coordinates; nothing touches the glass (YouTube's terms). While the cab is asleep it runs attract mode: a light travels the bracket end to end and back (2.8 s, alternating) and the rails breathe (3.2 s, dimming to 45%, never dark); reduced motion keeps both still.
- **Bottom rail:** a segment display (`glass`, 2px `deck-line` border, 12px radius) showing the round in focus. That can be seconds left plus the player's own tap counter, seal lamps (N/M SEALED or OPENED), the verified count with OVER/UNDER, the void state in red, or a countdown to wake. Asleep, it is labelled with the first round in the cab's time (FIRST ROUND 17:00 JST), and where nothing else on the screen says it, the visitor's own time after it (· 3:00 AM YOUR TIME, in their locale, left out when their zone shows the cab's time); never "the cab opens", and never "trading opens", since markets open up to two hours before their minute. On the landing it shows the countdown beside the cab's own time (NOW IN TOKYO · JST, smaller segments, right-aligned; it wraps under the countdown on phones).

### Panels
Moulded deck panels (`.deck-panel`): `deck` fill, 3px ink border, 18px radius, proud-panel shadow and 16px padding, headed in uppercase `marquee` lettering at 20px with 0.12em tracking. An optional amber underlined "ALL" link sits at the right.

### Stage lamps
Four joined cells (1 OPEN, 2 LOCK, 3 COUNT, 4 SETTLE) inside a 3px ink frame on `deck`. The current cell is `led-green` with `aria-current="step"`, past cells are `lit` and future cells `dim`. Position and number carry the state as well as colour.

### Stake input and chips
The stake is typed straight into a 38px amber DSEG7 field, with no box. Quick-stake chips (1, 5, 10, 25, MAX) have a 2px `deck-line` outline and 7px corners. The active chip fills amber with ink text.

### Navigation
- **Names:** the pages carry real product names: TRADE (the cab), LEADERBOARD, PROOF (the verifiers' books), PORTFOLIO (the balance pill and /me). The arcade voice lives in states and the deck (INSERT COIN, CONTINUE?), never in page names. The standing ticker line says SOLANA DEVNET.
- **Cab switcher:** the cab chip on the marquee is a pull-down of the floor: every feed on-chain (red lamp when live) and every camera that failed certification, dark, with the reason and NOT CERTIFIED.
- **Desktop marquee tabs:** 13px uppercase Archivo 800, 0.12em tracking, ink on cream. The active tab inverts to an ink pill with `marquee` text. Beside them are the LED ticker (DSEG14, amber, or red for errors and green for success, on `glass`), the sound toggle (a 40px outlined key) and the credit pill (ink: the player tag in amber marquee lettering, then the mUSDC balance).
- **Mobile tab bar:** a fixed ink bar with four columns (TRADE, RANKS, PROOF, PORTFOLIO), each a 20px line icon over an 11px label. The active tab turns amber and gets a 3px amber inset bar along its top.

### Receipt and tickets
Thermal paper. The receipt is at most 480px wide on `paper`, with dashed `paper-line` rules, label/value rows (bold label, mono value), verifier medallions (V1–V3), the ink result bar (MEDIAN · OVER WINS with a segment value), a crossings strip with one tick per second, the rerun command in a tinted mono block, and a torn bottom edge. A ticket is a small paper slip with the side in marquee lettering (YES in cobalt, NO in ink), a dashed stub on the right, and its state in words (PAYS IF YES, COLLECT, PAID, MISSED).

### How-to strip
The play screen's how-to steps through the round one panel at a time (only on NEXT). The step's title is `marquee` lettering at 20–24px, and its stage lamp ("1 OPEN", "2 LOCK") sits on the same baseline as 11px amber Archivo 800 at 0.16em, numbered like the stage lamps.

### Site marquee and the cabinet's base
The landing and the docs share one lit marquee (the wordmark at 44–56px, uppercase Archivo 800 nav that underlines on hover, and an ink PLAY key with `marquee` lettering where no deck carries PRESS START) and one footer. The footer is the cabinet's base: a `deck-2` into `deck` gradient over its top 120px, a 4px ink frame open at the bottom, and a 40px rounded top. It holds the lit wordmark, the subtitle, the PRESS START coin slot, three link columns headed in `marquee` lettering (Play, Docs, Source; links `lit`, amber with an amber underline on hover, outbound links with an arrow and "opens in a new tab"), and a dashed `deck-line` rule above the one line about money.

### Coin slot
PRESS START off the play deck: an inset `deck-line` frame (3px, 14px corners) on a near-black fill, a slot lamp lit `led-red` that turns `amber` on hover along with the frame, and PRESS START in `marquee` lettering. It is the landing deck's and the footer's way into the app.

### Service manual (docs)
The docs are a paper manual on the shell: one `paper` sheet with a 4px ink frame, 18px corners and the CRT's 10px `shell-lo` drop, its sections divided by dashed `paper-line` rules.
- **Steps:** an ordered list numbered on 40px `amber` lamps with a 3px ink ring and marquee numerals, titled in marquee lettering at 20px.
- **Bullets:** disc markers in `shell-lo`, each item led by a bold phrase.
- **Code:** a command printed on `ink` in a 3px ink frame with 12px corners: a `dim` caption bar over a `deck-line` rule with an amber Copy button (Copied, or "Select and copy" on failure), then 13px mono `lit` text.
- **Outbound links:** `shell-lo`, extra-bold, with a 2px underline at 40% that firms on hover and an up-right arrow; addresses and routes in 15px mono.
- **LED numbers:** the live totals as a strip of `glass` cells set into the paper (3px ink frame, 1px ink seams, 12px corners), each a `lit` label over a DSEG7 value.

### Simulation tag
Wherever the site shows simulated figures, an `amber` chip with ink text says SIMULATION · DEMO DATA (10px Archivo 800, 0.18em, 6px corners). It is drawn only when the data is simulated and never decorates live data. The app's marquee carries the same fact as an outlined ink SIMULATION chip beside the ticker.

### Trust list
What a player still trusts the operators for is one list, printed by the app's Proof page and the docs. It takes its colours from where it sits (`shell-lo` markers on the manual's paper).

### Wordmark
The mark, then "LINECALL" in Big Shoulders Display 900 slanted 12° (a skew: the face has no italic), "LINE" in the ground's ink and "CALL" in `shell-lo` (`lit` and `shell` on dark). See "Mark and wordmark" above and BRAND.md.

## Do's and Don'ts

### Do:
- **Do** keep the CRT glass clear. The embedded YouTube player is the only thing on it. Every readout goes on the top rail, the bottom rail or the bezel, and the counting line is marked by bezel pointers and the bracket under the glass. This is YouTube's Required Minimum Functionality: "You must not display overlays, frames, or other visual elements in front of any part of a YouTube embedded player, including player controls."
- **Do** give YES and NO a word, a position and a form as well as a colour: the cap label, the plain condition line, the dashed outline for the side not taken, and `aria-pressed`.
- **Do** pair every sound cue with a visible one (ticker notice, lamp or readout). Sound is on by default with a remembered mute and is never the only signal.
- **Do** respect `prefers-reduced-motion`. The global rule collapses animation and transition durations, and looping effects (ticker scroll, blink) also opt out with `motion-reduce:animate-none`.
- **Do** draw the unlit segments behind every DSEG readout and give it a plain-language accessible name.
- **Do** make every state a cabinet state (ASLEEP with a wake countdown, VOID in red with where the market rolls, FREE CALL when no market is open, LOADING in segments), never a bare error page.
- **Do** name the money for what it is (devnet mUSDC, SOLANA DEVNET, SIMULATION · DEMO DATA; never "free play" or "play money" in the interface) and show fees and payouts exactly.
- **Do** use the 3px amber focus ring with a 3px offset (`:focus-visible`) on every interactive element.

### Don't:
- **Don't** draw anything in front of any part of the embedded player: no badges, countdowns, line overlays, scanlines, frames or gradients on the glass.
- **Don't** tell YES and NO apart by colour alone, and never colour them green and red.
- **Don't** use generic crypto neon on black, online-casino lobby chrome, cyberpunk Tokyo cliché (rain, magenta/cyan neon, glitch) or SaaS dashboard card grids.
- **Don't** place a flat, borderless or grey-shadowed card on the shell. Every object is moulded (ink outline, offset drop, warm blur).
- **Don't** let a lamp blink to zero, and don't make the ticker scroll unless the text overflows (more than 34 characters).
- **Don't** add a second amber slab to the deck beside START. Other amber keys (COLLECT on a ticket, retry on the fault panel) stay small (3px ink border, 8px corners, 16–18px lettering) and never take START's size, glow or place.
- **Don't** show a price without its ¢ unit, or a count in the price style.
