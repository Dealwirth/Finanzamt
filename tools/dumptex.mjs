// Dump the generated texture array as a labelled PNG grid for eyeballing.
import { readFile, writeFile } from 'node:fs/promises';
import { encodeRGBA, scaleUP } from './png.js';

const bytes = await readFile(new URL('../web/game.wasm', import.meta.url).pathname);
let memory = null;
const imports = { env: new Proxy({}, { get: () => () => 0 }) };
const { instance } = await WebAssembly.instantiate(bytes, imports);
const api = instance.exports;
memory = api.memory;
api.__wasm_call_ctors();

const total = api.blood_texture_bytes();
const size = api.blood_texture_size();
const layers = api.blood_texture_layers();
const ptr = api.blood_alloc(total, 4);
api.blood_textures(ptr, total);
const src = new Uint8Array(memory.buffer, ptr, total);

const cols = 8;
const rows = Math.ceil(layers / cols);
const scale = 4;
const pad = 2;
const cell = size * scale + pad;
const W = cols * cell + pad;
const H = rows * cell + pad;
const out = new Uint8Array(W * H * 4);
for (let i = 0; i < out.length; i += 4) { out[i] = 24; out[i+1] = 28; out[i+2] = 34; out[i+3] = 255; }
for (let l = 0; l < layers; l++) {
  const cx = pad + (l % cols) * cell;
  const cy = pad + Math.floor(l / cols) * cell;
  for (let y = 0; y < size * scale; y++) {
    for (let x = 0; x < size * scale; x++) {
      const so = (l * size * size + (Math.floor(y / scale) * size + Math.floor(x / scale))) * 4;
      const a = src[so + 3] / 255;
      const o = ((cy + y) * W + (cx + x)) * 4;
      out[o] = src[so] * a + 40 * (1 - a);
      out[o + 1] = src[so + 1] * a + 46 * (1 - a);
      out[o + 2] = src[so + 2] * a + 54 * (1 - a);
      out[o + 3] = 255;
    }
  }
}
await writeFile('/tmp/atlas.png', encodeRGBA(W, H, out));
console.log(`atlas ${W}x${H} from ${size}px x ${layers} layers -> /tmp/atlas.png`);
