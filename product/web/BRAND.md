# Linecall brand

Prediction markets on live street cameras. **Over the line or under. Make the call.**

Everything here is generated or read from code, so it cannot drift: the name and copy from `src/lib/brand.ts`, the mark
from `src/lib/brand-mark.ts`, the colours from `src/styles/theme.css`. After changing any of them, run `bun run brand`
and commit `public/`.

## Name

| Where | How |
| --- | --- |
| In a sentence | Linecall |
| Marquee, logo, social card | LINE·CALL in capitals: LINE in ink, CALL in the shell's deep orange (`shell-lo`); on dark, LINE `lit` and CALL `shell` |
| Never | LineCall, Line Call, LINECALL in one colour, lowercase "linecall" outside a URL |

The repo, packages, programs and CLI keep their technical name `parallax` (`bun run parallax read …`).

## Words

- Subtitle: Prediction markets on live street cameras
- Tagline: Over the line or under. Make the call. (the hero sets it on two lines, the second lit)

## The mark

Two rings, the lenses watching the same street, and the lens they share lit amber: the one count they agree on.

| File | Use |
| --- | --- |
| `public/brand/mark.svg` | on the shell, the marquee, paper (ink rings) |
| `public/brand/mark-on-dark.svg` | on the deck, glass, ink (lit rings) |
| `public/brand/lockup.svg`, `lockup-on-dark.svg` | mark + wordmark; the lettering is embedded, so it renders anywhere |
| `public/brand/icon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` | app icons: the mark on a shell tile |
| `public/favicon.svg` | browser tab (heavier rings for 16–32 px) |
| `public/brand/og.png` | 1200×630 social card |
| `public/site.webmanifest` | install name, colours and icons |

Rules: the lens is always amber. Leave clear space of half the mark's height around it. Never recolour the rings
outside ink / lit, outline it, rotate it, or set it on a photo.

In code: `<Mark>` and `<Wordmark tone="ink" | "lit">` (`src/ui/`). They size with the font size you give them.

## Colours

The cabinet's palette (`src/styles/theme.css`); hex for tools that can't read oklch.

| Token | Hex | Role |
| --- | --- | --- |
| shell | `#fa6e1d` | the cabinet's tangerine; page ground, overscroll, theme colour |
| shell-hi / shell-lo | `#ff9845` / `#c33c00` | the shell's light and deep edges; CALL in the wordmark |
| ink | `#190f0a` | lettering, borders, the mark's rings |
| deck | `#27201c` | the control deck and the footer |
| glass | `#080b12` | CRT glass, LED panels |
| marquee | `#fef2c5` | the backlit marquee |
| paper | `#f9f5ea` | receipts, the docs manual, Privy's login |
| amber | `#ffb51c` | lit / actionable now; the mark's lens; START |
| yes | `#3271ee` | YES only. Never a generic button colour |
| no | `#f4eee0` | NO only |
| led-green / led-red | `#7ae163` / `#ff3f36` | open, profit / live, void, loss |

## Type

Big Shoulders Display (900, 800) for what the cabinet announces; Archivo for what it explains; DSEG7/DSEG14 for what
the machine displays.
