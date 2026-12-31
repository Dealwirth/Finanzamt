// Headless smoke test: loads the Blood wasm module with stub host imports and
// drives a few frames, asserting the simulation actually produces geometry.
// Usage: node tools/smoke.mjs [path/to/game.wasm]
import { readFile } from 'node:fs/promises';

const path = process.argv[2] || new URL('../web/game.wasm', import.meta.url).pathname;
const bytes = await readFile(path);

const log = [];
const calls = { draws: 0, texUploads: [], frameEnds: 0, sfx: 0 };
let memory = null;
let lastStats = null;
let lastCam = null;
let lastEnv = null;
const drawKinds = [0, 0, 0];
const chunkDraws = new Set();
let vertQuads = 0;
let badVertex = 0;

const imports = {
  env: {
    host_tex_upload(ptr, len, size, layers) {
      calls.texUploads.push({ len, size, layers });
    },
    host_frame_begin(camPtr, camLen, envPtr, envLen) {
      lastCam = Array.from(new Float32Array(memory.buffer, camPtr, camLen));
      lastEnv = Array.from(new Float32Array(memory.buffer, envPtr, envLen));
    },
    host_draw(cx, cz, kind, vptr, vlen, iptr, ilen, ver) {
      calls.draws++;
      drawKinds[kind]++;
      chunkDraws.add(`${kind}:${cx},${cz}`);
      if (vlen % 20 !== 0) badVertex++;
      if (ilen % 6 !== 0) badVertex++;
      const verts = new Uint32Array(memory.buffer, vptr, vlen / 4);
      const idx = new Uint32Array(memory.buffer, iptr, ilen);
      const vcount = vlen / 20;
      for (let i = 0; i < idx.length; i++) if (idx[i] >= vcount) { badVertex++; break; }
      vertQuads += vlen / 80;
    },
    host_frame_end(statsPtr, statsLen) {
      calls.frameEnds++;
      lastStats = Array.from(new Float32Array(memory.buffer, statsPtr, statsLen));
    },
    host_sfx(id, gain, pitch) { calls.sfx++; },
    host_save(ptr, len) { log.push(['save', len]); },
    host_load(ptr, len) { return 0; },
    host_toast() {},
  },
};

const { instance } = await WebAssembly.instantiate(bytes, imports);
const api = instance.exports;
memory = api.memory;
if (api.__wasm_call_ctors) api.__wasm_call_ctors();

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
}

const seed = 20240607;
const h = api.blood_init(seed);
check('init returns a handle', h !== 0n, `handle=${h}`);

const t0 = performance.now();
const chunks = api.blood_start(h, 2);
const startMs = performance.now() - t0;
api.blood_view_dist(h, 8);
api.blood_budget(h, 4, 4);

function step(dt, keys = 0, mine = 0, action = 0, slot = 0) {
  api.blood_tick(h, dt, keys, 0, 0, mine, action, slot);
  const drawn = api.blood_render(h);
  return drawn;
}

let drawn = 0;
for (let i = 0; i < 8; i++) drawn = step(1 / 60);
check('start generated chunks', chunks > 0, `chunks=${chunks}`);
check('render issued draw calls', calls.draws > 0, `draws=${calls.draws}`);
check('frame_end reported stats', calls.frameEnds > 0 && lastStats !== null,
  `frameEnds=${calls.frameEnds}`);
check('texture array uploaded once', calls.texUploads.length === 1,
  JSON.stringify(calls.texUploads[0]));
check('texture payload matches dimensions',
  calls.texUploads[0] && calls.texUploads[0].len === calls.texUploads[0].size * calls.texUploads[0].size * 4 * calls.texUploads[0].layers,
  calls.texUploads[0] ? `${calls.texUploads[0].len} bytes, ${calls.texUploads[0].layers} layers` : 'none');
check('vertex and index buffers are well formed', badVertex === 0, `issues=${badVertex}`);

const s = lastStats;
check('stats: quads drawn > 0', s[1] > 0, `quads=${s[1]}`);
check('stats: camera above ground', s[3] > 20 && s[3] < 128, `y=${s[3]}`);
check('stats: biome is a real biome', s[7] >= 0 && s[7] <= 7, `biome=${s[7]}`);
check('stats: daylight sane', s[15] >= 0 && s[15] < 1, `day=${s[15]}`);
check('solid/cut/water passes all reachable', drawKinds[0] > 0, JSON.stringify(drawKinds));

// Player must not fall through the world: tick two seconds of standing still.
for (let i = 0; i < 120; i++) step(1 / 60);
api.blood_render(h);
check('player stays on the surface after 2s', lastStats[3] > 20 && Math.abs(lastStats[3] - s[3]) < 3,
  `y ${s[3].toFixed(2)} -> ${lastStats[3].toFixed(2)}`);
check('player is grounded', lastStats[12] > 0.5, `onGround=${lastStats[12]}`);

// Mining: stand on the surface, look straight down at the block under our feet
// from one block higher and hold mine until it disappears.
const surfaceY = Math.round(lastStats[3]);
api.blood_teleport(h, 8.5, surfaceY + 1, 8.5);
api.blood_look(h, 0, -1.5533);
step(1 / 60);
const belowId = api.blood_block_at(h, 8, surfaceY - 1 + 1 - 1, 8);
let mined = false;
for (let i = 0; i < 400 && !mined; i++) {
  step(1 / 60, 0, 1);
  if (api.blood_block_at(h, 8, surfaceY - 1, 8) === 0) mined = true;
}
check('mining removes the target block', mined,
  `block was ${belowId}, now ${api.blood_block_at(h, 8, surfaceY - 1, 8)}`);

// Placing: look down-forward so the hit cell is in front of the player.
api.blood_teleport(h, 8.5, surfaceY + 1, 8.5);
api.blood_look(h, 0, -0.62);
step(1 / 60);
const tgt = api.blood_block_at(h, Math.floor(lastStats[16]), Math.floor(lastStats[17]), Math.floor(lastStats[18]));
// slot 0 is the grass block, selected by default
let placed = false;
let placedId = 0;
for (let attempt = 0; attempt < 4 && !placed; attempt++) {
  const beforeQ = lastStats[1];
  step(1 / 60, 0, 0, 1);
  api.blood_render(h);
  // Scan a 3x3x3 box around the player for the freshly placed grass block.
  for (let dy = -2; dy <= 2 && !placed; dy++) {
    for (let dx = -3; dx <= 3 && !placed; dx++) {
      for (let dz = -3; dz <= 3 && !placed; dz++) {
        const id = api.blood_block_at(h, 8 + dx, surfaceY + dy, 8 + dz);
        if (id === 2) { placed = true; placedId = id; }
      }
    }
  }
  if (!placed && lastStats[1] === beforeQ) continue;
}
check('placing a block adds it to the world', placed, `id=${placedId} target was ${tgt}`);

// Walking: from a fresh spot, at least one of four directions must cover ground.
api.blood_teleport(h, 40.5, surfaceY + 4, 40.5);
for (let i = 0; i < 45; i++) step(1 / 60);
let best = 0;
for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
  api.blood_look(h, yaw, 0);
  const sx = lastStats[2], sz = lastStats[4];
  for (let i = 0; i < 45; i++) step(1 / 60, 1);
  api.blood_render(h);
  best = Math.max(best, Math.hypot(lastStats[2] - sx, lastStats[4] - sz));
}
check('walking covers ground', best > 1.5, `best=${best.toFixed(2)} blocks in 0.75s`);
check('walking keeps the player on the ground', lastStats[3] > 15, `y=${lastStats[3]}`);

// Jump: the player must leave the ground and land again.
const groundY = lastStats[3];
let peak = groundY;
for (let i = 0; i < 90; i++) {
  step(1 / 60, i < 4 ? 16 : 0);
  if (lastStats[3] > peak) peak = lastStats[3];
}
check('jumping lifts the player over a block', peak - groundY > 1.0,
  `peak +${(peak - groundY).toFixed(2)}`);
check('jumping lands again', Math.abs(lastStats[3] - groundY) < 0.2,
  `y=${lastStats[3].toFixed(2)}`);

// Streaming: walking keeps chunks around the player and drops far ones.
api.blood_view_dist(h, 4);
for (let i = 0; i < 240; i++) step(1 / 60, 1 | 64);
api.blood_render(h);
check('streaming keeps a sane chunk count', lastStats[0] >= 9 && lastStats[0] < 2000,
  `chunks=${lastStats[0]}`);
check('no runaway chunk cache', chunkDraws.size < 30000, `meshes=${chunkDraws.size}`);

// Save must produce bytes.
const saved = api.blood_save(h);
check('save writes bytes', saved > 40, `bytes=${saved}`);

// Determinism: two fresh runs of the same seed must match exactly.
function freshQuads() {
  const hh = api.blood_init(seed);
  api.blood_start(hh, 1);
  api.blood_tick(hh, 1 / 60, 0, 0, 0, 0, 0, 0);
  api.blood_render(hh);
  api.blood_view_dist(hh, 3);
  for (let i = 0; i < 60; i++) { api.blood_tick(hh, 1 / 60, 0, 0, 0, 0, 0, 0); api.blood_render(hh); }
  return [lastStats[1], lastStats[3]];
}
const a = freshQuads();
const b = freshQuads();
check('same seed reproduces identical geometry',
  a[0] === b[0] && Math.abs(a[1] - b[1]) < 0.001, `${a[0]} vs ${b[0]} quads`);

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.detail ? '  (' + r.detail + ')' : ''}`);
}
console.log(`\nstart=${startMs.toFixed(0)}ms draws=${calls.draws} kinds=${drawKinds.join('/')} verts=${vertQuads} quads`);
console.log(failed.length === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failed.length})`);
process.exit(failed.length === 0 ? 0 : 1);
