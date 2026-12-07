// The win card: a won round as a cabinet-styled image (1200×630, the size social cards use), drawn in the browser
// on a canvas in the cabinet's own lettering and colours, read from the theme so the card and the screens never
// drift. Only play money and verified facts go on it: the minute, the verified count, the side, the profit.
import { BRAND } from "../brand";
import { MARK, WEIGHTS } from "../brand-mark";
import type { Side } from "../game/ticket";
import { sideLine } from "../game/ticket";
import { fmtUsdc } from "../game/money";
import { litCells, unlitCells } from "../segment";

export type WinCard = {
  /** "CAB 01 · KABUKICHO, TOKYO" */
  cab: string;
  /** "19:00 JST" */
  minute: string;
  side: Side;
  threshold: string;
  /** The verified count, or null if the market resolved without one (it never pays a win then, but be exact). */
  count: number | null;
  profit: bigint;
  player: string;
  /** Where to play, printed small. */
  url: string;
};

export const CARD = { width: 1200, height: 630 } as const;

/** The fonts the card draws with, loaded before drawing (a canvas does not wait for web fonts). */
const FONTS = ['900 64px "Big Shoulders Display"', '800 22px "Archivo Variable"', '120px "DSEG7"', '40px "DSEG14"'];

export async function renderWinCard(card: WinCard): Promise<Blob> {
  await Promise.all(FONTS.map((f) => document.fonts.load(f)));
  const canvas = document.createElement("canvas");
  canvas.width = CARD.width;
  canvas.height = CARD.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("this browser can't draw the card (no canvas)");
  draw(ctx, card, palette());
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("the card could not be encoded"))), "image/png"),
  );
}

/** What to post with the card. */
export const winText = (card: WinCard): string =>
  `Called it on ${BRAND.name}: ${card.side.toUpperCase()} · ${sideLine(card.side, card.threshold)} on the ${card.minute} minute${card.count !== null ? `, verified count ${card.count}` : ""}. ${fmtUsdc(card.profit, { sign: true })} mUSDC (Solana devnet test money, no cash value).`;

type Palette = Record<
  "shell" | "shellHi" | "shellLo" | "ink" | "marquee" | "amber" | "amberOff" | "green" | "lit" | "dim",
  string
>;

function palette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => {
    const value = css.getPropertyValue(`--color-${name}`).trim();
    if (!value) throw new Error(`the theme has no --color-${name}`);
    return value;
  };
  return {
    shell: v("shell"),
    shellHi: v("shell-hi"),
    shellLo: v("shell-lo"),
    ink: v("ink"),
    marquee: v("marquee"),
    amber: v("amber"),
    amberOff: v("amber-off"),
    green: v("led-green"),
    lit: v("lit"),
    dim: v("dim"),
  };
}

function draw(ctx: CanvasRenderingContext2D, card: WinCard, c: Palette): void {
  const { width: W, height: H } = CARD;
  // The shell: the cabinet's moulded tangerine with its diagonal pinstripes.
  const shell = ctx.createLinearGradient(0, 0, W, 0);
  shell.addColorStop(0, c.shellLo);
  shell.addColorStop(0.5, c.shellHi);
  shell.addColorStop(1, c.shellLo);
  ctx.fillStyle = shell;
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.globalAlpha = 0.35;
  ctx.strokeStyle = c.shellHi;
  ctx.lineWidth = 6;
  for (let x = -H; x < W; x += 46) {
    ctx.beginPath();
    ctx.moveTo(x, H);
    ctx.lineTo(x + H * 0.6, 0);
    ctx.stroke();
  }
  ctx.restore();

  // The screen: an ink panel with the cabinet's proud shadow.
  const P = { x: 40, y: 36, w: W - 80, h: H - 72, r: 28 };
  ctx.fillStyle = c.shellLo;
  roundRect(ctx, P.x, P.y + 10, P.w, P.h, P.r);
  ctx.fill();
  ctx.fillStyle = c.ink;
  roundRect(ctx, P.x, P.y, P.w, P.h, P.r);
  ctx.fill();

  const left = P.x + 48;
  const right = P.x + P.w - 48;
  // The lockup: the mark, then the marquee lettering, skewed like the marquee's.
  const markH = 52;
  drawMark(ctx, left, P.y + 92 - 46 - (markH - 46) / 2, markH, c);
  const [a, b] = BRAND.wordmark;
  ctx.save();
  ctx.translate(left + (markH * MARK.view.w) / MARK.view.h + 14, P.y + 92);
  // 12°, as <Wordmark> and the lockup files slant it (the face has no italic).
  ctx.transform(1, 0, -Math.tan((12 * Math.PI) / 180), 1, 0, 0);
  ctx.font = '900 64px "Big Shoulders Display"';
  ctx.fillStyle = c.marquee;
  ctx.fillText(a, 0, 0);
  ctx.fillStyle = c.shell;
  ctx.fillText(b, ctx.measureText(a).width, 0);
  ctx.restore();

  ctx.textAlign = "right";
  ctx.font = '800 22px "Archivo Variable"';
  ctx.fillStyle = c.dim;
  track(ctx, 0.12);
  ctx.fillText(card.cab, right, P.y + 64);
  ctx.fillText(`THE ${card.minute} MINUTE`, right, P.y + 96);
  ctx.textAlign = "left";

  ctx.font = '900 100px "Big Shoulders Display"';
  ctx.fillStyle = c.marquee;
  track(ctx, 0.04);
  ctx.fillText("YOU WIN", left, P.y + 214);

  // The profit on segment LEDs, unlit cells behind the lit ones.
  const profit = fmtUsdc(card.profit, { sign: true });
  ctx.font = '120px "DSEG7"';
  track(ctx, 0);
  ctx.fillStyle = c.amberOff;
  ctx.globalAlpha = 0.45;
  ctx.fillText(unlitCells(profit, 7), left, P.y + 360);
  ctx.globalAlpha = 1;
  ctx.fillStyle = c.green;
  ctx.shadowColor = c.green;
  ctx.shadowBlur = 18;
  ctx.fillText(litCells(profit), left, P.y + 360);
  ctx.shadowBlur = 0;
  const profitW = ctx.measureText(profit).width;
  ctx.font = '800 30px "Archivo Variable"';
  ctx.fillStyle = c.lit;
  ctx.fillText("mUSDC", left + profitW + 20, P.y + 360);

  ctx.font = '900 40px "Big Shoulders Display"';
  ctx.fillStyle = c.amber;
  track(ctx, 0.04);
  ctx.fillText(
    `${card.side.toUpperCase()} · ${sideLine(card.side, card.threshold)}${card.count !== null ? ` · VERIFIED COUNT ${card.count}` : ""}`,
    left,
    P.y + 428,
  );

  // The foot: who played, and what it was.
  ctx.font = '40px "DSEG14"';
  ctx.fillStyle = c.amber;
  track(ctx, 0.08);
  // Up to 10 cells: the foot's right half holds the credits.
  ctx.fillText(litCells(card.player.toUpperCase().slice(0, 10)), left, P.y + P.h - 46);
  ctx.textAlign = "right";
  ctx.font = '800 20px "Archivo Variable"';
  ctx.fillStyle = c.dim;
  track(ctx, 0.06);
  ctx.fillText("COUNTED BY STAKED VERIFIERS · SOLANA DEVNET TEST mUSDC, NO CASH VALUE", right, P.y + P.h - 78);
  ctx.fillStyle = c.lit;
  ctx.fillText(card.url.replace(/^https?:\/\//, "").toUpperCase(), right, P.y + P.h - 46);
  ctx.textAlign = "left";
}

/** Letter-spacing in em, where the browser's canvas supports it (else the lettering is set solid). */
function track(ctx: CanvasRenderingContext2D, em: number): void {
  if ("letterSpacing" in ctx) ctx.letterSpacing = `${em}em`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** The mark (lib/brand-mark.ts) on the card's ink: lit rings, the shared lens amber; its visible box at (x, y), h tall. */
function drawMark(ctx: CanvasRenderingContext2D, x: number, y: number, h: number, c: Palette) {
  const s = h / MARK.view.h;
  ctx.save();
  ctx.translate(x - MARK.view.x * s, y - MARK.view.y * s);
  ctx.scale(s, s);
  ctx.fillStyle = c.amber;
  ctx.fill(new Path2D(MARK.lens));
  ctx.strokeStyle = c.lit;
  ctx.lineWidth = WEIGHTS.bold.stroke;
  for (const cx of MARK.rings) {
    ctx.beginPath();
    ctx.arc(cx, MARK.cy, MARK.r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}
