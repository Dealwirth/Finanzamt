// Minimal Chrome DevTools Protocol driver: launches headless Chromium, exposes
// navigate/evaluate/screenshot/input helpers, and a PNG decoder for pixel
// assertions. Used by tools/uitest.mjs.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const CHROME = process.env.CHROME_BIN || '/usr/lib/chromium/chromium';

export async function launch({ width = 1280, height = 720, port = 0 } = {}) {
  port = port || 9400 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), 'bc-chrome-'));
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage',
    '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
    '--hide-scrollbars', '--mute-audio', '--no-first-run', '--disable-extensions',
    `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
  }
  if (!wsUrl) throw new Error('chromium did not expose a debugging target');

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });

  const api = {
    events,
    send,
    async goto(url) {
      await send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, 300));
    },
    async evaluate(expr) {
      const r = await send('Runtime.evaluate', {
        expression: expr, awaitPromise: true, returnByValue: true,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || 'evaluate failed');
      }
      return r.result.value;
    },
    async waitFor(expr, timeoutMs = 60000, pollMs = 120) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        try { if (await api.evaluate(expr)) return true; } catch { /* keep waiting */ }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      throw new Error(`timed out waiting for: ${expr}`);
    },
    async screenshot() {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      return decodePNG(Buffer.from(r.data, 'base64'));
    },
    async key(type, code, key, winVirtualKeyCode, text) {
      await send('Input.dispatchKeyEvent', {
        type, code, key, windowsVirtualKeyCode: winVirtualKeyCode, nativeVirtualKeyCode: winVirtualKeyCode,
        ...(text ? { text } : {}),
      });
    },
    async mouse(type, x, y, button = 'left') {
      await send('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    },
    async move(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
    },
    async close() {
      try { ws.close(); } catch { /* ignore */ }
      proc.kill('SIGKILL');
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
  return api;
}

/// Decode a PNG (8-bit RGB/RGBA, no interlace) into {w, h, rgba}.
export function decodePNG(buf) {
  let pos = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported png: depth ${bitDepth} type ${colorType}`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      out[(y * w + x) * 4] = cur[x * channels];
      out[(y * w + x) * 4 + 1] = cur[x * channels + 1];
      out[(y * w + x) * 4 + 2] = cur[x * channels + 2];
      out[(y * w + x) * 4 + 3] = channels === 4 ? cur[x * channels + 3] : 255;
    }
    prev = cur;
  }
  return { w, h, rgba: out };
}

/// Average colour of a rectangle in a decoded screenshot.
export function region(img, x0, y0, x1, y1) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = Math.max(0, y0 | 0); y < Math.min(img.h, y1 | 0); y++) {
    for (let x = Math.max(0, x0 | 0); x < Math.min(img.w, x1 | 0); x++) {
      const o = (y * img.w + x) * 4;
      r += img.rgba[o]; g += img.rgba[o + 1]; b += img.rgba[o + 2]; n++;
    }
  }
  return n ? { r: r / n, g: g / n, b: b / n } : { r: 0, g: 0, b: 0 };
}

/// Count distinct colours and report luminance stats for an image region.
export function stats(img, x0 = 0, y0 = 0, x1 = img.w, y1 = img.h) {
  const seen = new Set();
  let sum = 0, n = 0, min = 255, max = 0;
  for (let y = Math.max(0, y0 | 0); y < Math.min(img.h, y1 | 0); y += 2) {
    for (let x = Math.max(0, x0 | 0); x < Math.min(img.w, x1 | 0); x += 2) {
      const o = (y * img.w + x) * 4;
      const l = (img.rgba[o] * 0.299 + img.rgba[o + 1] * 0.587 + img.rgba[o + 2] * 0.114);
      seen.add((img.rgba[o] >> 3 << 10) | (img.rgba[o + 1] >> 3 << 5) | (img.rgba[o + 2] >> 3));
      sum += l; n++;
      if (l < min) min = l;
      if (l > max) max = l;
    }
  }
  return { colors: seen.size, mean: sum / n, min, max };
}

/// Re-encode an RGBA buffer as a PNG (used to save screenshots for review).
export function encodePNG(img) {
  const { w, h, rgba } = img;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy ? rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4)
      : raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  }
  const chunks = [];
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcTable = encodePNG._crc || (encodePNG._crc = (() => {
      const t = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
      }
      return t;
    })());
    let crc = -1;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ -1) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunks.push(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  chunks.push(chunk('IHDR', ihdr));
  chunks.push(chunk('IDAT', deflateSync(raw, { level: 6 })));
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
