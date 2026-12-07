// Draws every brand file in public/ from the one mark geometry (src/lib/brand-mark.ts) and the theme's colours
// (src/styles/theme.css), so no logo file is ever edited by hand. Rerun after changing either, and commit the output.
//
//   bun run brand
//
// Writes public/favicon.svg, public/site.webmanifest and public/brand/: mark.svg, mark-on-dark.svg, icon.svg,
// lockup.svg, lockup-on-dark.svg, icon-192.png, icon-512.png, apple-touch-icon.png, og.png. The lockups carry their
// lettering as an embedded font, so they render the same anywhere an SVG renders. Usage rules: BRAND.md.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { BRAND, TAGLINE } from "../src/lib/brand";
import {
  MARK,
  MARK_VIEWBOX,
  markColors,
  markElements,
  placeMark,
  type MarkTone,
  type MarkWeight,
} from "../src/lib/brand-mark";

const web = fileURLToPath(new URL("..", import.meta.url));
const out = join(web, "public");
const require = createRequire(import.meta.url);

/** The theme's colours as hex, converted from its oklch tokens (OKLab → linear sRGB → sRGB, clipped). */
async function themeHex(): Promise<Record<string, string>> {
  const css = await readFile(join(web, "src/styles/theme.css"), "utf8");
  const hex: Record<string, string> = {};
  for (const m of css.matchAll(/--color-([\w-]+):\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g))
    hex[m[1]!] = oklchHex(Number(m[2]), Number(m[3]), Number(m[4]));
  for (const t of ["shell", "shell-hi", "shell-lo", "ink", "lit", "amber", "marquee", "deck"])
    if (!hex[t]) throw new Error(`theme.css has no oklch --color-${t}`);
  return hex;
}

function oklchHex(L: number, C: number, H: number): string {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return `#${rgb
    .map((x) => {
      const c = Math.min(1, Math.max(0, x));
      const g = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
      return Math.round(g * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;
}

const font = async (pkg: string, file: string) =>
  (await readFile(join(dirname(require.resolve(`${pkg}/package.json`)), "files", file))).toString("base64");

const svg = (w: number, h: number, body: string, label: string, viewBox = `0 0 ${w} ${h}`) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${w}" height="${h}" role="img" aria-label="${label}">${body}</svg>\n`;

async function main() {
  const hex = await themeHex();
  const colors = (tone: MarkTone) => {
    const c = markColors(tone);
    return { ring: hex[c.ring]!, lens: hex[c.lens]!, dot: hex[c.dot]! };
  };
  const mark = (tone: MarkTone, weight: MarkWeight) => markElements(weight, colors(tone));
  /** The app icon: the mark on a tile of the shell, rounded like the cabinet's corners unless the OS rounds it. */
  const tile = (weight: MarkWeight, rounded: boolean) =>
    svg(
      MARK.box,
      MARK.box,
      `<rect width="100" height="100"${rounded ? ' rx="22"' : ""} fill="${hex.shell}"/>` +
        // The mark 80 wide, centred on the tile.
        placeMark(10, 50 - (40 * MARK.view.h) / MARK.view.w, (80 * MARK.view.h) / MARK.view.w, mark("ink", weight)),
      BRAND.name,
    );

  await mkdir(join(out, "brand"), { recursive: true });
  const files: Record<string, string> = {
    "favicon.svg": tile("heavy", true),
    "brand/icon.svg": tile("bold", true),
    "brand/mark.svg": svg(MARK.view.w * 2, MARK.view.h * 2, mark("ink", "full"), `${BRAND.name} mark`, MARK_VIEWBOX),
    "brand/mark-on-dark.svg": svg(
      MARK.view.w * 2,
      MARK.view.h * 2,
      mark("lit", "full"),
      `${BRAND.name} mark`,
      MARK_VIEWBOX,
    ),
  };

  const display = await font("@fontsource/big-shoulders-display", "big-shoulders-display-latin-900-normal.woff2");
  const display800 = await font("@fontsource/big-shoulders-display", "big-shoulders-display-latin-800-normal.woff2");
  const sans = await font("@fontsource-variable/archivo", "archivo-latin-wght-normal.woff2");
  const faces = `@font-face{font-family:"Big Shoulders Display";font-weight:900;src:url(data:font/woff2;base64,${display}) format("woff2")}`;
  const allFaces = `${faces}@font-face{font-family:"Big Shoulders Display";font-weight:800;src:url(data:font/woff2;base64,${display800}) format("woff2")}@font-face{font-family:"Archivo Variable";font-weight:100 900;src:url(data:font/woff2;base64,${sans}) format("woff2")}`;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<style>${allFaces}</style><p style="font:900 100px 'Big Shoulders Display'">${BRAND.wordmark.join("")}</p>`,
    );
    await page.evaluate(() => document.fonts.ready);
    // The lettering's measurements at 100 px, for laying the lockup out without guessing.
    const [a, b] = BRAND.wordmark;
    const m = await page.evaluate(
      ([a, b]) => {
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.font = "900 100px 'Big Shoulders Display'";
        const all = ctx.measureText(a + b);
        return { a: ctx.measureText(a).width, b: ctx.measureText(b).width, cap: all.actualBoundingBoxAscent };
      },
      [a!, b!] as const,
    );

    /** Mark, then the name, as the marquee sets it: slanted, the second half in the shell's deep orange. */
    const lockup = (tone: MarkTone) => {
      const pad = 12;
      // The mark's visible box a little taller than the capitals, centred on them (as <Wordmark> sets it).
      const size = m.cap * 1.12;
      const markW = (size * MARK.view.w) / MARK.view.h;
      const gap = 18;
      const slant = Math.tan((12 * Math.PI) / 180);
      const baseline = pad + size / 2 + m.cap / 2;
      const x = pad + markW + gap;
      const w = Math.ceil(x + m.a + m.b + m.cap * slant + pad);
      const h = Math.ceil(size + pad * 2);
      const [first, second] = tone === "ink" ? [hex.ink, hex["shell-lo"]] : [hex.lit, hex.shell];
      return svg(
        w,
        h,
        `<style>${faces}</style>${placeMark(pad, pad, size, mark(tone, "bold"))}` +
          `<g transform="translate(${x} ${baseline}) skewX(-12)"><text font-family="Big Shoulders Display" font-weight="900" font-size="100"><tspan fill="${first}">${a}</tspan><tspan fill="${second}">${b}</tspan></text></g>`,
        BRAND.name,
      );
    };
    files["brand/lockup.svg"] = lockup("ink");
    files["brand/lockup-on-dark.svg"] = lockup("lit");

    for (const [name, body] of Object.entries(files)) await writeFile(join(out, name), body);

    const png = async (name: string, w: number, h: number, html: string) => {
      await page.setViewportSize({ width: w, height: h });
      await page.setContent(`<style>${allFaces}*{margin:0;box-sizing:border-box}</style>${html}`);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(out, name), omitBackground: false });
    };
    const square = (n: number) =>
      `<div style="width:${n}px;height:${n}px">${tile("full", false).replace("<svg ", `<svg style="display:block;width:${n}px;height:${n}px" `)}</div>`;
    await png("brand/icon-192.png", 192, 192, square(192));
    await png("brand/icon-512.png", 512, 512, square(512));
    await png("brand/apple-touch-icon.png", 180, 180, square(180));

    // The social card: the marquee lit on the shell, the name and what it is, then the call to play.
    const [l1, l2] = BRAND.tagline;
    const shell = `repeating-linear-gradient(115deg,transparent 0 46px,${hex["shell-hi"]}66 46px 52px),linear-gradient(90deg,${hex["shell-lo"]},${hex.shell} 14%,${hex["shell-hi"]} 50%,${hex.shell} 86%,${hex["shell-lo"]})`;
    await png(
      "brand/og.png",
      1200,
      630,
      `<div style="position:relative;width:1200px;height:630px;background:${shell};display:flex;flex-direction:column;justify-content:center;gap:44px;padding:0 90px;color:${hex.ink}">
        ${(["YES", "NO"] as const)
          .map((cap, i) => {
            const face =
              cap === "YES"
                ? `radial-gradient(circle at 35% 30%,${hex["yes-hi"]},${hex.yes} 55%,#1d47b0);color:#fff`
                : `radial-gradient(circle at 35% 30%,#fff,${hex.no} 55%,#cbbfa5);color:${hex.ink}`;
            // The deck's two caps stacked in the right-hand column, YES over NO: the call, in the cabinet's own buttons.
            return `<div style="position:absolute;right:96px;top:${i ? 336 : 112}px;width:172px;height:172px;border-radius:50%;border:8px solid ${hex.ink};box-shadow:0 12px 0 ${hex.ink};background:${face};display:grid;place-items:center;font:900 68px 'Big Shoulders Display'">${cap}</div>`;
          })
          .join("")}
        <div style="align-self:flex-start;background:${hex.marquee};border:8px solid ${hex.ink};border-radius:24px;padding:34px 46px 30px;box-shadow:0 0 0 8px ${hex.deck},0 0 70px ${hex.marquee}cc">
          <img src="data:image/svg+xml;base64,${Buffer.from(lockup("ink")).toString("base64")}" style="display:block;height:150px">
          <p style="font:600 34px 'Archivo Variable';margin-top:16px">${BRAND.subtitle}</p>
        </div>
        <p style="font:800 76px/0.95 'Big Shoulders Display';text-transform:uppercase">${l1}<br><span style="color:${hex.marquee};-webkit-text-stroke:3px ${hex.ink};paint-order:stroke fill;text-shadow:5px 5px 0 ${hex.ink}">${l2}</span></p>
      </div>`,
    );
  } finally {
    await browser.close();
  }

  const manifest = {
    name: BRAND.name,
    short_name: BRAND.name,
    description: `${BRAND.subtitle}. ${TAGLINE}`,
    theme_color: hex.shell,
    background_color: hex.shell,
    display: "standalone",
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/brand/icon.svg", sizes: "any", type: "image/svg+xml" },
    ],
  };
  await writeFile(join(out, "site.webmanifest"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`brand: wrote ${Object.keys(files).length + 4} images and site.webmanifest to ${out}`);
}

await main();
