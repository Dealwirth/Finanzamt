// End-to-end browser test: launches headless Chromium, plays the game through
// synthetic input, and asserts on both game state and rendered pixels.
//
//   node tools/uitest.mjs [--url http://localhost:12000] [--shots /tmp/shots]
import { writeFile, mkdir } from 'node:fs/promises';
import { launch, region, stats, encodePNG } from './browser.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const base = opt('url', 'http://localhost:12000');
const shotDir = opt('shots', '/tmp/shots');
await mkdir(shotDir, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });

const page = await launch({ width: 1280, height: 720 });
const consoleErrors = [];
const drainConsole = () => {
  for (const e of page.events.splice(0)) {
    if (e.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(e.params.exceptionDetails.exception?.description || 'exception');
    } else if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') {
      consoleErrors.push(`${e.params.entry.text} ${e.params.entry.url || ''}`);
    } else if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') {
      consoleErrors.push(e.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  }
};

async function open(url, marker) {
  await page.goto(url);
  await page.waitFor(`document.title === ${JSON.stringify(marker)}`, 60000);
  await page.waitFor('window.BC && window.BC.ready === true', 90000);
}

async function saveShot(img, name) {
  const path = `${shotDir}/${name}.png`;
  await writeFile(path, encodePNG(img));
  return path;
}

try {
  // ---------------------------------------------------------------- boot
  await open(`${base}/index.html?seed=1234&dist=4&startradius=1&debug=1&nopause=1&play=1&autoq=0&ratio=1&pitch=-0.5`,
    'BloodCraft — a voxel world in Blood');
  await page.waitFor('BC.probe().chunks > 4', 60000);
  check('page boots and reports ready', true);
  drainConsole();
  const noErrors = consoleErrors.filter((e) => !/favicon|Autoplay|AudioContext/i.test(e));
  check('no console errors during boot', noErrors.length === 0, noErrors.slice(0, 2).join(' | '));

  const p0 = await page.evaluate('BC.probe()');
  check('chunks streamed in', p0.chunks > 4, `chunks=${p0.chunks}`);
  check('geometry submitted', p0.quads > 1000, `quads=${p0.quads}`);
  check('player spawned above ground', p0.y > 20, `y=${p0.y.toFixed(1)}`);
  check('hotbar is populated', p0.hotbar.filter((v) => v > 0).length === 9,
    `slots=${p0.hotbar.join(',')}`);

  // ------------------------------------------------------------- visuals
  const day = await page.screenshot();
  const daySky = region(day, day.w * 0.3, 10, day.w * 0.7, 60);
  check('sky renders blue', daySky.b > daySky.r + 20, `rgb(${daySky.r | 0},${daySky.g | 0},${daySky.b | 0})`);
  const below = await page.evaluate(
    'BC.probe().blockAt(Math.floor(BC.probe().x), Math.floor(BC.probe().y) - 1, Math.floor(BC.probe().z))');
  check('the world is solid under the player', below > 0, `block=${below}`);
  const dayStats = stats(day);
  check('frame is rich in colour', dayStats.colors > 400, `colors=${dayStats.colors}`);
  check('frame is not washed out', dayStats.max - dayStats.min > 80,
    `range=${dayStats.min.toFixed(0)}..${dayStats.max.toFixed(0)}`);
  await saveShot(day, '01-day');

  // --------------------------------------------------------------- input
  let bestWalk = 0, pWalk = p0;
  for (const [code, key, vk] of [['KeyW', 'w', 87], ['KeyS', 's', 83], ['KeyA', 'a', 65], ['KeyD', 'd', 68]]) {
    await page.key('keyDown', code, key, vk, key);
    await new Promise((r) => setTimeout(r, 600));
    await page.key('keyUp', code, key, vk);
    const p = await page.evaluate('BC.probe()');
    const moved = Math.hypot(p.x - p0.x, p.z - p0.z);
    if (moved > bestWalk) { bestWalk = moved; pWalk = p; }
  }
  check('walking moves the player in at least one direction', bestWalk > 0.5,
    `moved=${bestWalk.toFixed(2)}`);
  check('walking keeps the player grounded', pWalk.y > 20, `y=${pWalk.y.toFixed(1)}`);

  await page.mouse('mousePressed', 640, 360);
  await page.mouse('mouseReleased', 640, 360);
  await new Promise((r) => setTimeout(r, 150));
  const pAfterClick = await page.evaluate('BC.probe()');
  check('clicking the canvas enters play mode', pAfterClick.playing !== false, 'pointer lock requested');

  // Dig the block in front of the camera and verify the world changed.
  const target = pAfterClick.target;
  let dug = null;
  if (target.has) {
    const before = await page.evaluate(`BC.probe().blockAt(${target.x},${target.y},${target.z})`);
    await page.mouse('mousePressed', 640, 360);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 60));
      const cur = await page.evaluate(`BC.probe().blockAt(${target.x},${target.y},${target.z})`);
      if (cur === 0) { dug = { before, after: cur }; break; }
    }
    await page.mouse('mouseReleased', 640, 360);
    check('mining a block removes it', dug !== null,
      dug ? `${before} -> 0` : `still ${target.x},${target.y},${target.z}`);
  } else {
    check('crosshair finds a block to mine', false, 'no target under the crosshair');
  }

  // --------------------------------------------------------------- night
  await page.evaluate('BC.raw().blood_set_time(BC.handle(), 0.02)');
  await new Promise((r) => setTimeout(r, 400));
  const night = await page.screenshot();
  const nightSky = region(night, night.w * 0.3, 10, night.w * 0.7, 80);
  check('night sky is darker than day sky', nightSky.b < daySky.b - 25,
    `night b=${nightSky.b | 0} day b=${daySky.b | 0}`);
  await saveShot(night, '02-night');

  // -------------------------------------------------------------- sunset
  await page.evaluate('BC.raw().blood_set_time(BC.handle(), 0.74)');
  await new Promise((r) => setTimeout(r, 400));
  const dusk = await page.screenshot();
  const duskSky = region(dusk, dusk.w * 0.3, 10, dusk.w * 0.7, 80);
  const dayWarmth = daySky.r / Math.max(1, daySky.b);
  const duskWarmth = duskSky.r / Math.max(1, duskSky.b);
  check('sunset warms the sky', duskWarmth > dayWarmth * 1.6,
    `r/b ${dayWarmth.toFixed(2)} -> ${duskWarmth.toFixed(2)}`);
  await saveShot(dusk, '03-sunset');

  // -------------------------------------------------------------- flight
  await page.evaluate('BC.raw().blood_set_time(BC.handle(), 0.45)');
  await page.key('keyDown', 'KeyF', 'f', 70, 'f');
  await page.key('keyUp', 'KeyF', 'f', 70);
  await page.key('keyDown', 'Space', ' ', 32, ' ');
  await new Promise((r) => setTimeout(r, 900));
  await page.key('keyUp', 'Space', ' ', 32);
  const pFly = await page.evaluate('BC.probe()');
  check('flight lifts the player', pFly.y > pWalk.y + 2, `y ${pWalk.y.toFixed(1)} -> ${pFly.y.toFixed(1)}`);
  await saveShot(await page.screenshot(), '04-flight');

  // -------------------------------------------------------------- perf
  await new Promise((r) => setTimeout(r, 1500));
  const perf = await page.evaluate(`(async () => {
    const t0 = performance.now(); let frames = 0;
    await new Promise((done) => {
      const tick = () => { frames++; performance.now() - t0 < 1500 ? requestAnimationFrame(tick) : done(); };
      requestAnimationFrame(tick);
    });
    const p = BC.probe();
    return { fps: frames / ((performance.now() - t0) / 1000), frameMs: p.frameMs, quads: p.quads, chunks: p.chunks };
  })()`);
  check('renders continuously on a software rasteriser',
    perf.fps > 4, `${perf.fps.toFixed(1)} fps, ${perf.quads} quads, ${perf.chunks} chunks`);
  check('wasm keeps its per-frame budget', perf.frameMs < 45, `${perf.frameMs.toFixed(1)} ms/frame`);

  // ------------------------------------------------------------ showcase
  await open(`${base}/showcase.html?seed=7&time=0.5&nopause=1&autoq=0&ratio=1&yaw=0&pitch=-0.25`,
    'BloodCraft — block showcase');
  await new Promise((r) => setTimeout(r, 1500));
  const arena = await page.evaluate(`({
    torch: BC.probe().blockAt(4, 66, 13),
    water: BC.probe().blockAt(20, 64, 4),
    log: BC.probe().blockAt(30, 68, 13),
    floor: BC.probe().blockAt(10, 64, 10),
  })`);
  check('showcase arena is built in wasm',
    arena.torch === 27 && arena.water === 10 && arena.log === 8 && arena.floor === 1,
    JSON.stringify(arena));
  const show = await page.screenshot();
  const centre = region(show, show.w * 0.2, show.h * 0.45, show.w * 0.8, show.h * 0.7);
  check('showcase renders blocks', stats(show).colors > 300, `colors=${stats(show).colors}`);
  check('showcase floor is stone grey', Math.abs(centre.r - centre.b) < 60 && centre.r > 40,
    `rgb(${centre.r | 0},${centre.g | 0},${centre.b | 0})`);
  await saveShot(show, '05-showcase');

} catch (err) {
  check('test run completed without throwing', false, err.message);
} finally {
  await page.close();
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.detail ? '  (' + r.detail + ')' : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed · screenshots in ${shotDir}`);
process.exit(failed.length ? 1 : 0);
