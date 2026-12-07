// Two-player live class check: a teacher hosts, a student joins over the
// real PeerJS cloud, both play at full frame rate in headless Chromium.
// Needs the dev server: npx vite --port 8080
//   node scripts/live-two-player.mjs [outDir]
import { chromium } from 'playwright';

const URL = process.env.TANKKIT_URL ?? 'http://localhost:8080/';
const outDir = process.argv[2] ?? '.';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? 'msedge', args: ['--autoplay-policy=no-user-gesture-required'] });
const viewport = { width: 1280, height: 720 };
const hostCtx = await browser.newContext({ viewport });
const studentCtx = await browser.newContext({ viewport });
const host = await hostCtx.newPage();
const student = await studentCtx.newPage();
const errors = [];
for (const [name, page] of [['host', host], ['student', student]]) {
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('console', (msg) => msg.type() === 'error' && errors.push(`${name} console: ${msg.text()}`));
}

// Teacher: Teacher Studio (?admin=1) → 🚀 Host Live Game → Create game
await host.goto(`${URL}?admin=1`);
await host.getByRole('button', { name: /Host Live Game/ }).click();
await host.getByRole('button', { name: /Create game/ }).click();
await host.waitForFunction(() => /\b\d{6}\b/.test(document.body.innerText), null, { timeout: 20000 });
const code = (await host.evaluate(() => document.body.innerText.match(/\b(\d{6})\b/)[1]));
console.log('room code', code);

// Student joins with the link
await student.goto(`${URL}?room=${code}`);
await student.getByPlaceholder('Nickname').fill('Ava');
await student.getByRole('button', { name: /Join/ }).click();
await host.waitForFunction(() => /PLAYERS \(1\)/i.test(document.body.innerText), null, { timeout: 20000 });
console.log('student in lobby');

await host.getByRole('button', { name: /Start game/ }).click();
await student.waitForFunction(() => window.__arena?.player.getPose() != null, null, { timeout: 20000 });
await sleep(1500);

const state = async () => ({
  student: await student.evaluate(() => {
    const a = window.__arena;
    const pose = a.player.getPose();
    return { pose: pose && { x: Math.round(pose.x), y: Math.round(pose.y), alive: pose.alive }, enemies: a.view.getEnemies().length, mapVersion: a.view.map?.version };
  }),
  host: await host.evaluate(() => {
    const h = window.__arenaHost;
    const ids = [...h.players?.keys?.() ?? []];
    const studentId = ids.find((id) => id !== 'host-local');
    const pose = h.getPlayerPose(studentId);
    return { studentOnHost: pose && { x: Math.round(pose.x), y: Math.round(pose.y), alive: pose.alive }, enemies: h.enemies.length, mapVersion: h.map.version };
  }),
});

// Frame rate on both
const fps = (page) =>
  page.evaluate(async () => {
    let n = 0;
    const t0 = performance.now();
    await new Promise((resolve) => {
      const step = (t) => (++n, t - t0 < 1000 ? requestAnimationFrame(step) : resolve());
      requestAnimationFrame(step);
    });
    return n;
  });
console.log('fps host/student', await fps(host), await fps(student));

const before = await state();
console.log('before', JSON.stringify(before));

// Student drives right for 1.2 s while aiming up and firing
await student.mouse.move(640, 200);
await student.keyboard.down('d');
await student.mouse.down();
await sleep(1200);
await student.mouse.up();
await student.keyboard.up('d');
await sleep(400);
const after = await state();
console.log('after', JSON.stringify(after));

const moved = Math.hypot(after.student.pose.x - before.student.pose.x, after.student.pose.y - before.student.pose.y);
const gap = Math.hypot(after.student.pose.x - after.host.studentOnHost.x, after.student.pose.y - after.host.studentOnHost.y);
console.log(`student moved ${moved.toFixed(0)}px; host vs student gap ${gap.toFixed(1)}px`);

// Snapshot cadence on the student
const cadence = await student.evaluate(async () => {
  const times = [];
  const off = window.__arena.view;
  const original = off.pushSnapshot.bind(off);
  off.pushSnapshot = (snap) => (times.push(performance.now()), original(snap));
  await new Promise((resolve) => setTimeout(resolve, 2000));
  off.pushSnapshot = original;
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  return { count: times.length, maxGap: Math.round(Math.max(...gaps)), avgGap: Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) };
});
console.log('snapshots in 2 s', JSON.stringify(cadence));

await host.screenshot({ path: `${outDir}/host.png` });
await student.screenshot({ path: `${outDir}/student.png` });

// Phone-size student check
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const phonePage = await phone.newPage();
phonePage.on('pageerror', (error) => errors.push(`phone: ${error.message}`));
await phonePage.goto(`${URL}?room=${code}&touch=1`);
await phonePage.getByPlaceholder('Nickname').fill('Ben');
await phonePage.getByRole('button', { name: /Join/ }).click();
await phonePage.waitForFunction(() => window.__arena?.player.getPose() != null, null, { timeout: 20000 });
await sleep(1500);
await phonePage.screenshot({ path: `${outDir}/phone.png` });

// Touch: floating joystick on the left drives, a tap on the right fires
const touch = await phonePage.evaluate(async () => {
  const surface = document.querySelector('.tk-arena');
  const fire = (type, x, y, id) =>
    (type === 'pointerdown' ? surface : window).dispatchEvent(
      new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: id === 1 }),
    );
  const a = window.__arena;
  const start = { ...a.player.getPose() };
  const shells = () => Number((document.body.innerText.match(/●\s*(\d+)/) ?? [])[1]);
  fire('pointerdown', 80, 650, 1);
  for (let i = 0; i <= 10; i += 1) fire('pointermove', 80 + i * 5, 650 - i * 3, 1);
  await new Promise((r) => setTimeout(r, 900));
  fire('pointerup', 130, 620, 1);
  const end = { ...a.player.getPose() };
  const before = a.player['economy'].getShells();
  fire('pointerdown', 300, 400, 2);
  await new Promise((r) => setTimeout(r, 60));
  fire('pointerup', 300, 400, 2);
  await new Promise((r) => setTimeout(r, 100));
  const after = a.player['economy'].getShells();
  return { moved: Math.round(Math.hypot(end.x - start.x, end.y - start.y)), shellsBefore: before, shellsAfter: after };
});
console.log('phone touch', JSON.stringify(touch));
await phonePage.screenshot({ path: `${outDir}/phone-touch.png` });

// Soak: 20 s of play, checking host and devices agree on HP / knockouts
const samples = [];
for (let i = 0; i < 10; i += 1) {
  await sleep(2000);
  const hostView = await host.evaluate(() => {
    const h = window.__arenaHost;
    return { enemies: h.enemies.length, base: h.getBase().hp, left: h.enemiesLeft(), players: [...h.players.values()].map((p) => [p.nickname, p.hp, p.alive, p.life]) };
  });
  const studentView = await student.evaluate(() => {
    const row = window.__arena.view.latest().tanks.find((t) => t[15] === 'Ava');
    return { hp: row[6], alive: row[8], life: row[9] };
  });
  samples.push({ t: (i + 1) * 2, ...hostView, ava: studentView });
}
samples.forEach((sample) => console.log(JSON.stringify(sample)));
await student.screenshot({ path: `${outDir}/student-late.png` });
await host.screenshot({ path: `${outDir}/host-late.png` });


console.log(errors.length ? `ERRORS:\n${errors.join('\n')}` : 'no page errors');
await browser.close();
