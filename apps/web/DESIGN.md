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

<!-- impeccable:design-map -->
Name: Linecall
Colors: primary: shell oklch(0.7 0.19 45); secondary: yes oklch(0.58 0.2 262); tertiary: amber oklch(0.83 0.17 75); neutral: ink oklch(0.18 0.02 50); primary: shell-hi oklch(0.78 0.16 55) (+15 more in the sidecar)
Fonts: Big Shoulders Display (display, headline, title); Archivo Variable (body, label); DSEG7 (readout); DSEG14 (readout-alpha); ui-monospace (mono)
Spacing: gutter 12px, gutter-sm 24px, gap 20px, panel 16px, deck-y 20px, deck-x 40px, section 80px
Radius: chip 7px, glass 8px, control 10px, bezel 12px, marquee 14px, start 16px, panel 18px, cab 22px, deck 28px, base 40px, cap 9999px
North Star: "The Attract-Mode Cabinet"
Rules:
- The Lamp Meaning Rule. Each lamp colour keeps one meaning on every screen: amber means lit or actionable now, green means open, current or profit, and red means live, void, error or loss.
- The Cobalt-and-Cream Rule. YES is cobalt and NO is cream, both with ink outlines.
- The Three Voices Rule. Marquee lettering is for what the cabinet announces, Archivo for what it explains, and DSEG for what the machine displays.
- (+5 more)
Elevation:
- Proud panel: 0 6px 0 -1px shell-lo, 0 14px 28px -8px oklch(0.3 0.12 40 / 0.55)
- CRT body: inset 0 0 0 3px oklch(0.32 0.02 50), 0 10px 0 shell-lo, 0 22px 40px -12px oklch(0.3 0.12 40 / 0.6)
- Cap plinth: 0 7px 0 oklch(0.12 0.01 50)
- Marquee halo: 0 0 0 4–6px oklch(0.25 0.02 50), 0 0 40–60px
- (+2 more)
Don't:
- Don't draw anything in front of any part of the embedded player: no badges, countdowns, line overlays, scanlines, frames or gradients on the glass.
- Don't tell YES and NO apart by colour alone, and never colour them green and red.
- Don't use generic crypto neon on black, online-casino lobby chrome, cyberpunk Tokyo cliché (rain, magenta/cyan neon, glitch) or SaaS dashboard card grids.
- Don't place a flat, borderless or grey-shadowed card on the shell.
- Don't let a lamp blink to zero, and don't make the ticker scroll unless the text overflows (more than 34 characters).
- Don't add a second amber slab to the deck beside START.
- Don't show a price without its ¢ unit, or a count in the price style.
Map: .impeccable/design.json
Map: src/lib/brand-mark.ts
Map: public/brand/
Full: .impeccable/design-full.md (read a section when you need its detail)
