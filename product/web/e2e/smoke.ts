// The web app's smoke test: one round played end to end in a real browser against the in-browser simulation of the
// live deployment. A bet on the deck, the minute playing, the verifiers, the payout (and its collect), the Me page, the
// win card and the round's receipt, with no page errors on the way. The page's clock is pinned per step (timers stay real), so
// every run sees the same rounds.
//
//   bun run smoke            run it (exit 1 on the first failed step)
//   bun run smoke --shots D  also save a screenshot of each step in D
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt > 0 ? process.argv[shotsAt + 1] : undefined;
/** A window of the simulation's schedule, every hour open. */
const W = Date.parse("2026-12-07T10:00:00Z");
/** Long enough for the app's 4-s poll of the simulation to see a step's new state. */
const SETTLE_MS = 5_500;

process.env.VITE_DATA = "mock";
process.env.VITE_SIM_HOURS_MASK = String(0xffffff);
const server = await createServer({
  configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
  mode: "app",
  server: { port: 5190, strictPort: true },
  logLevel: "warn",
});
await server.listen();
const base = "http://localhost:5190";
const browser = await chromium.launch();
const errors: string[] = [];
let failed = false;

async function step(name: string, page: Page, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
    console.log(`ok    ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-FAILED.png` }).catch(() => {});
    throw e;
  }
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => errors.push(e.message));
  const at = async (secs: number) => {
    await page.clock.setFixedTime(W + secs * 1_000);
    await page.waitForTimeout(SETTLE_MS);
  };
  const see = (text: string | RegExp) => page.getByText(text).first().waitFor({ timeout: 15_000 });

  await page.clock.setFixedTime(W - 300_000);
  await step("1-bet", page, async () => {
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: /^NO/ }).waitFor({ timeout: 20_000 });
  });
  await step("2-in", page, async () => {
    await page.getByRole("button", { name: /^NO/ }).click();
    await page.getByRole("button", { name: /START/ }).click();
    await see(/NO · 10.00 IN/i);
  });
  await step("3-minute", page, async () => {
    await at(25);
    await see("YOUR MINUTE IS PLAYING · SECONDS LEFT");
  });
  await step("4-verifying", page, async () => {
    await at(400);
    await see("VERIFYING YOUR MINUTE");
  });
  await step("5-payout", page, async () => {
    await at(730);
    await see(/YOU WIN|NOT THIS TIME/);
  });
  const collect = page.getByRole("button", { name: /^COLLECT/ }).first();
  if (await collect.count())
    await step("6-collected", page, async () => {
      await collect.click();
      await see(/Collected/i);
    });
  await step("7-me", page, async () => {
    await page.getByRole("link", { name: "Your tickets and balance" }).click();
    await see(/Past rounds · 1|To collect · 1/);
  });
  await step("8-win-card", page, async () => {
    await page.getByRole("link", { name: "SHARE" }).first().click();
    await page.locator('img[alt^="Called it"]').waitFor({ timeout: 15_000 });
  });
  await step("9-receipt", page, async () => {
    await page.goto(`${base}/`);
    await page.locator('a[href^="/round/"]').first().waitFor({ timeout: 15_000 });
    const href = await page.locator('a[href^="/round/"]').first().getAttribute("href");
    await page.goto(`${base}${href}`);
    await see(/ROUND RECEIPT/);
    await see(/MEDIAN/);
  });
  if (errors.length > 0) throw new Error(`page errors: ${errors.join(" | ")}`);
} catch {
  failed = true;
} finally {
  if (errors.length > 0) console.log(`page errors:\n  ${errors.join("\n  ")}`);
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
