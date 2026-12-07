// Title screen + solo arena check in Edge (dev server on :8080)
//   node scripts/solo-check.mjs [outDir]
import { chromium } from 'playwright';

const URL = process.env.TANKKIT_URL ?? 'http://localhost:8080/';
const outDir = process.argv[2] ?? '.';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? 'msedge' });
const errors = [];
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
page.on('pageerror', (error) => errors.push(error.message));

await page.goto(URL);
await sleep(4000);
await page.screenshot({ path: `${outDir}/title.png` });
const fps = await page.evaluate(async () => {
  let n = 0;
  const t0 = performance.now();
  await new Promise((resolve) => {
    const step = (t) => (++n, t - t0 < 1000 ? requestAnimationFrame(step) : resolve());
    requestAnimationFrame(step);
  });
  return n;
});
console.log('title fps', fps);

await page.getByRole('button', { name: /Play Solo/ }).click();
await page.waitForFunction(() => window.__arena?.player.getPose() != null, null, { timeout: 15000 });
await sleep(1500);
const pose = () => page.evaluate(() => {
  const p = window.__arena.player.getPose();
  return { x: Math.round(p.x), y: Math.round(p.y) };
});
const enemyX = () => page.evaluate(() => window.__arenaSoloEnemies?.() ?? window.__arena.view.getEnemies().map((e) => Math.round(e.x)).join(','));
const start = await pose();
await page.mouse.move(900, 200);
await page.keyboard.down('d');
await page.mouse.down();
await sleep(1000);
await page.mouse.up();
await page.keyboard.up('d');
const moved = await pose();
console.log('solo moved', Math.round(Math.hypot(moved.x - start.x, moved.y - start.y)), 'px');
await sleep(3000);
await page.screenshot({ path: `${outDir}/solo.png` });

// Hub open: the battle waits
await page.keyboard.press('q');
await sleep(500);
const e1 = await enemyX();
await sleep(1500);
const e2 = await enemyX();
console.log('hub open, enemies frozen:', e1 === e2, e1);
await page.screenshot({ path: `${outDir}/solo-hub.png` });
// Esc closes the Hub, the next Esc opens the pause menu
await page.keyboard.press('Escape');
await sleep(500);
await page.keyboard.press('Escape');
await sleep(400);
await page.screenshot({ path: `${outDir}/solo-pause.png` });
const paused = await page.evaluate(() => !document.querySelector('.tk-arena-pause')?.hidden);
console.log('pause menu shown:', paused);
await page.getByRole('button', { name: /Quit to title/ }).click();
await sleep(1500);
console.log('back on title:', await page.getByRole('button', { name: /Play Solo/ }).isVisible());

const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
phone.on('pageerror', (error) => errors.push(`phone: ${error.message}`));
await phone.goto(URL);
await sleep(3500);
await phone.screenshot({ path: `${outDir}/title-phone.png` });

console.log(errors.length ? `ERRORS:\n${errors.join('\n')}` : 'no page errors');
await browser.close();
