// Capture a set of reference screenshots for visual review:
//   node tools/shots.mjs [--url http://localhost:12000] [--out /tmp/shots]
import { writeFile, mkdir } from 'node:fs/promises';
import { launch, encodePNG } from './browser.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const base = opt('url', 'http://localhost:12000');
const out = opt('out', '/tmp/shots');
const size = opt('size', '1600x900').split('x').map(Number);
await mkdir(out, { recursive: true });

const page = await launch({ width: size[0], height: size[1] });
const shot = async (name) => {
  const img = await page.screenshot();
  await writeFile(`${out}/${name}.png`, encodePNG(img));
  console.log(`${out}/${name}.png`);
};

const views = [
  { name: '10-game-day', url: `index.html?seed=1234&dist=5&debug=1&nopause=1&play=1&autoq=0&ratio=1&time=0.42` },
  { name: '11-game-noon', url: `index.html?seed=1234&dist=5&debug=1&nopause=1&play=1&autoq=0&ratio=1&time=0.5&pitch=-0.45` },
  { name: '12-game-sunset', url: `index.html?seed=1234&dist=5&debug=1&nopause=1&play=1&autoq=0&ratio=1&time=0.73&pitch=0.08` },
  { name: '13-game-night', url: `index.html?seed=1234&dist=5&debug=1&nopause=1&play=1&autoq=0&ratio=1&time=0.94&pitch=0.1` },
  { name: '14-showcase', url: `showcase.html?seed=7&time=0.5&nopause=1&autoq=0&ratio=1&yaw=0&pitch=-0.25` },
  { name: '15-showcase-close', url: `showcase.html?seed=7&time=0.5&nopause=1&autoq=0&ratio=1&yaw=0&pitch=-0.1` },
];

try {
  for (const v of views) {
    await page.goto(`${base}/${v.url}`);
    await page.waitFor('window.BC && window.BC.ready === true', 90000);
    await new Promise((r) => setTimeout(r, v.name.includes('showcase') ? 1200 : 2500));
    await shot(v.name);
  }
} finally {
  await page.close();
}
