/* gb-video converter, browser port of gbvideo.py. All processing is local. */
'use strict';
const W = 160, H = 144, TW = 20, TH = 18, BANK = 16384, DMG_HZ = 4194304 / 70224;
const MAX_BANKS = 256, BASE_BANKS = 4;
const AUDIO_HZ = 8192, TICK_HZ = 256, TICK_BYTES = 18, TICKS_PER_CHUNK = 877;   // GB Studio sfx: 32 4-bit samples per 1/256 s
const GREENS = [[224, 248, 208], [136, 192, 112], [52, 104, 86], [8, 24, 32]];
const BAYER4 = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]].map(r => r.map(v => (v + 0.5) / 16 - 0.5));
const $ = id => document.getElementById(id);
let result = null, previewTimer = null;

const status = s => { $('status').textContent = s; };
const tick = () => new Promise(r => setTimeout(r, 0));

/* ---------- decode: <video> seeked per frame, drawn into a 160x144 canvas ---------- */
async function decode(file, start, duration, fps) {
  const video = document.createElement('video');
  video.muted = true; video.preload = 'auto'; video.playsInline = true;
  const url = URL.createObjectURL(file);
  video.src = url;
  await new Promise((res, rej) => {
    video.onloadedmetadata = res;
    video.onerror = () => rej(new Error('This browser cannot decode this file (codec not supported). Try an MP4 (H.264) or WebM.'));
  });
  if (!video.videoWidth) throw new Error('No video track found.');
  const total = isFinite(video.duration) ? video.duration : start + duration;
  const end = Math.min(total, start + duration);
  const n = Math.max(1, Math.floor((end - start) * fps + 1e-6));
  const a = video.videoWidth / video.videoHeight;
  let sx = 0, sy = 0, sw = video.videoWidth, sh = video.videoHeight;   // crop to fill 160x144
  if (a > W / H) { sw = sh * W / H; sx = (video.videoWidth - sw) / 2; } else { sh = sw * H / W; sy = (video.videoHeight - sh) / 2; }
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  const frames = [], rgbs = [];
  for (let i = 0; i < n; i++) {
    const t = start + i / fps;
    await new Promise(res => { video.onseeked = res; video.currentTime = Math.min(t, Math.max(0, total - 0.001)); });
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, g = new Float32Array(W * H);
    const rgb = new Uint8Array(W * H * 3);
    for (let p = 0; p < W * H; p++) { g[p] = (0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2]) / 255; rgb[p * 3] = d[p * 4]; rgb[p * 3 + 1] = d[p * 4 + 1]; rgb[p * 3 + 2] = d[p * 4 + 2]; }
    frames.push(g); rgbs.push(rgb);
    if (i % 5 === 0) { status(`Decoding frame ${i + 1}/${n}...`); await tick(); }
  }
  URL.revokeObjectURL(url);
  frames.rgb = rgbs;
  return frames;
}

/* ---------- audio: decode in the browser, resample to 8192 Hz mono, 4-bit (see AUDIO_FORMAT.md) ---------- */
async function decodeAudio(file, start, seconds) {
  const buf = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(1, 1, AUDIO_HZ);           // decodeAudioData resamples to 8192 Hz
  const ab = await ctx.decodeAudioData(buf);
  const n = Math.round(seconds * AUDIO_HZ), s0 = Math.round(start * AUDIO_HZ), out = new Float32Array(n);
  for (let c = 0; c < ab.numberOfChannels; c++) {
    const d = ab.getChannelData(c);
    for (let i = 0; i < n && s0 + i < d.length; i++) out[i] += d[s0 + i] / ab.numberOfChannels;
  }
  return out;
}

function encodeAudio(pcm, ticks) {
  // remove DC first (1-pole high-pass, ~20 Hz at 8192 Hz) and centre on 8 (1..15), so the stream averages exactly 8,
  // the level the zip's noise-channel filler holds while the wave channel is reloaded each tick (256 Hz buzz fix)
  { const k = Math.exp(-2 * Math.PI * 20 / 8192); let px = 0, py = 0; const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) { py = k * (py + pcm[i] - px); px = pcm[i]; f[i] = py; } pcm = f; }
  // normalise to the 99.9th percentile peak, then 4-bit unsigned, 8 = silence
  const a = Array.from(pcm, Math.abs).sort((x, y) => x - y), peak = Math.max(1e-4, a[Math.floor(a.length * 0.999)] || 0);
  const s = new Uint8Array(ticks * 32).fill(8);
  for (let i = 0; i < s.length && i < pcm.length; i++) s[i] = Math.max(0, Math.min(15, Math.round(8 + 7 * pcm[i] / peak)));
  return s;   // one 4-bit sample per byte
}

/* ---------- levels: one contrast stretch for the whole clip (1st..99th percentile) ---------- */
function levels(frames) {
  const step = Math.max(1, Math.floor(frames.length / 50)), s = [];
  for (let i = 0; i < frames.length; i += step) for (let p = 0; p < W * H; p += 7) s.push(frames[i][p]);
  s.sort((x, y) => x - y);
  const lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
  if (hi - lo < 1e-3) return { lo: 0, hi: 1 };
  for (const f of frames) for (let p = 0; p < f.length; p++) f[p] = Math.min(1, Math.max(0, (f[p] - lo) / (hi - lo)));
  return { lo, hi };
}

/* ---------- 4-shade quantize (0 = lightest) ---------- */
function quantize(img, dither, strength) {
  const out = new Uint8Array(W * H);
  if (dither === 'fs') {
    const v = Float32Array.from(img, x => x * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, o = v[i], q = Math.min(3, Math.max(0, Math.floor(o + 0.5))), e = (o - q) * strength;
      out[i] = 3 - q;
      if (x + 1 < W) v[i + 1] += e * 0.4375;
      if (y + 1 < H) { if (x > 0) v[i + W - 1] += e * 0.1875; v[i + W] += e * 0.3125; if (x + 1 < W) v[i + W + 1] += e * 0.0625; }
    }
    return out;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, b = dither === 'ordered' ? BAYER4[y & 3][x & 3] * strength : 0;
    out[i] = 3 - Math.min(3, Math.max(0, Math.floor(img[i] * 3 + 0.5 + b)));
  }
  return out;
}

function toTiles(idx) {
  const t = [];
  for (let ty = 0; ty < TH; ty++) for (let tx = 0; tx < TW; tx++) {
    const a = new Uint8Array(64);
    for (let py = 0; py < 8; py++) for (let px = 0; px < 8; px++) a[py * 8 + px] = idx[(ty * 8 + py) * W + tx * 8 + px];
    t.push(a);
  }
  return t;
}

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

/* ---------- unique tiles <= budget: dedupe, then k-means on a blurred copy, keep a real member tile ---------- */
function reduceTiles(tiles, budget, rand) {
  const key = new Map(), uniq = [], cnt = [], inv = new Int32Array(tiles.length);
  tiles.forEach((t, i) => {
    const k = t.join('');
    let u = key.get(k);
    if (u === undefined) { u = uniq.length; key.set(k, u); uniq.push(t); cnt.push(0); }
    cnt[u]++; inv[i] = u;
  });
  if (uniq.length <= budget) return { uniq, map: inv };
  const D = 80, N = uniq.length, feat = uniq.map(t => {
    const f = new Float32Array(D);
    for (let p = 0; p < 64; p++) f[p] = t[p] * 0.5;
    for (let by = 0; by < 4; by++) for (let bx = 0; bx < 4; bx++) {
      const r = by * 2, c = bx * 2;
      f[64 + by * 4 + bx] = (t[r * 8 + c] + t[r * 8 + c + 1] + t[(r + 1) * 8 + c] + t[(r + 1) * 8 + c + 1]) / 4 * 2;
    }
    return f;
  });
  const dist = (a, b) => { let s = 0; for (let k = 0; k < D; k++) { const d = a[k] - b[k]; s += d * d; } return s; };
  let first = 0; cnt.forEach((c, i) => { if (c > cnt[first]) first = i; });
  const cen = [Float32Array.from(feat[first])];
  const d2 = feat.map(f => dist(f, cen[0]));
  while (cen.length < budget) {
    let sum = 0; for (let i = 0; i < N; i++) sum += d2[i] * cnt[i];
    let pick = Math.floor(rand() * N);
    if (sum > 0) { let r = rand() * sum; for (let i = 0; i < N; i++) { r -= d2[i] * cnt[i]; if (r <= 0) { pick = i; break; } } }
    cen.push(Float32Array.from(feat[pick]));
    for (let i = 0; i < N; i++) d2[i] = Math.min(d2[i], dist(feat[i], cen[cen.length - 1]));
  }
  const assign = new Int32Array(N), best = new Float32Array(N);
  const assignAll = () => { for (let i = 0; i < N; i++) { let bk = 0, bd = Infinity; for (let k = 0; k < budget; k++) { const d = dist(feat[i], cen[k]); if (d < bd) { bd = d; bk = k; } } assign[i] = bk; best[i] = bd; } };
  for (let it = 0; it < 8; it++) {
    assignAll();
    const acc = cen.map(() => new Float32Array(D)), wsum = new Float32Array(budget);
    for (let i = 0; i < N; i++) { const k = assign[i]; wsum[k] += cnt[i]; for (let j = 0; j < D; j++) acc[k][j] += feat[i][j] * cnt[i]; }
    for (let k = 0; k < budget; k++) if (wsum[k] > 0) for (let j = 0; j < D; j++) cen[k][j] = acc[k][j] / wsum[k];
  }
  assignAll();
  const rep = new Map(); // cluster -> member closest to centroid
  for (let i = 0; i < N; i++) { const k = assign[i]; if (!rep.has(k) || best[i] < best[rep.get(k)]) rep.set(k, i); }
  const reps = [], slot = new Map();
  for (const [k, i] of rep) { slot.set(k, reps.length); reps.push(uniq[i]); }
  return { uniq: reps, map: Int32Array.from(inv, u => slot.get(assign[u])) };
}

/* ---------- frame record: [n_lo][n_hi][tiles 2bpp][20x18 map]; odd frames shift tiles >=128 by 64 ---------- */
function encode(uniq, map, odd) {
  const n = uniq.length, nlo = Math.min(n, 128), nhi = n - nlo;
  const out = new Uint8Array(2 + n * 16 + 360);
  out[0] = nlo; out[1] = nhi;
  let o = 2;
  for (const t of uniq) for (let r = 0; r < 8; r++) {
    let lo = 0, hi = 0;
    for (let x = 0; x < 8; x++) { const v = t[r * 8 + x]; lo |= (v & 1) << (7 - x); hi |= ((v >> 1) & 1) << (7 - x); }
    out[o++] = lo; out[o++] = hi;
  }
  for (let i = 0; i < 360; i++) out[o++] = map[i] >= 128 ? map[i] + (odd ? 64 : 0) : map[i];
  return out;
}

function frameImage(uniq, map) {
  const img = new ImageData(W, H);
  for (let t = 0; t < 360; t++) {
    const tile = uniq[map[t]], ty = Math.floor(t / TW), tx = t % TW;
    for (let p = 0; p < 64; p++) {
      const c = GREENS[tile[p]], i = ((ty * 8 + (p >> 3)) * W + tx * 8 + (p & 7)) * 4;
      img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = 255;
    }
  }
  return img;
}

function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/* ---------- GB Studio project zip (same layout as gbvideo.py) ---------- */
async function buildZip(name, recs, firstPng, opts, audio) {
  const zip = new JSZip(), root = zip.folder(name);
  const files = await (await fetch('template/manifest.json')).json();
  const dec = new TextDecoder(), tpl = {};
  for (const f of files) { const r = await fetch('template/' + f); if (!r.ok) throw new Error('missing template file ' + f); tpl[f] = new Uint8Array(await r.arrayBuffer()); }
  const json = f => JSON.parse(dec.decode(tpl[f]));
  const nframes = recs.length;
  const gp = json('project.gbsproj');
  Object.assign(gp, { name: name, author: 'gb-video', notes: `gb-video (web): ${nframes} frames @ ${opts.fps} fps target, ${opts.budget} tiles/frame, dither ${opts.dither}. Generated by the gb-video web converter.` });
  tpl['project.gbsproj'] = JSON.stringify(gp, null, 2);
  const bgId = uuid(), sceneId = uuid();
  const spriteId = json('assets/sprites/static.png.gbsres').id;
  const st = json('project/settings.gbsres');
  Object.assign(st, { startSceneId: sceneId, startX: 0, startY: 0, colorMode: 'mono', cartType: 'mbc5', sgbEnabled: false,
    romFilename: name, defaultSceneTypeId: 'GBVIDEO', musicDriver: 'huge' });
  st.defaultPlayerSprites = {}; for (const k of ['TOPDOWN', 'PLATFORM', 'ADVENTURE', 'SHMUP', 'POINTNCLICK', 'LOGO', 'GBVIDEO']) st.defaultPlayerSprites[k] = spriteId;
  tpl['project/settings.gbsres'] = JSON.stringify(st, null, 2);
  if (audio) {   // sound on: player + GB Studio sfx player with the gb-video additions (sound off: v1 files unchanged)
    for (const [f, dst] of [['gbvideo.c', 'plugins/gbvideo/engine/src/states/gbvideo.c'], ['sfx_player.c', 'plugins/gbvideo/engine/src/core/sfx_player.c']]) {
      const r = await fetch('template-audio/' + f); if (!r.ok) throw new Error('missing template-audio file ' + f);
      tpl[dst] = new Uint8Array(await r.arrayBuffer()); if (!files.includes(dst)) files.push(dst);
    }
  }
  for (const f of files) root.file(f, tpl[f]);
  root.file('assets/backgrounds/video_first_frame.png', firstPng);
  root.file('assets/backgrounds/video_first_frame.png.gbsres', JSON.stringify({ _resourceType: 'background', id: bgId,
    name: 'video_first_frame', symbol: 'bg_video_first_frame', filename: 'video_first_frame.png', width: TW, height: TH,
    imageWidth: W, imageHeight: H, autoColor: false }, null, 2));
  root.file('project/scenes/video_player/scene.gbsres', JSON.stringify({ _resourceType: 'scene', id: sceneId, _index: 0,
    type: 'GBVIDEO', name: 'video_player', symbol: 'scene_video_player', x: 32, y: 32, width: TW, height: TH,
    backgroundId: bgId, tilesetId: '', colorModeOverride: 'none', paletteIds: [], spritePaletteIds: [], autoFadeSpeed: 1,
    script: [], playerHit1Script: [], playerHit2Script: [], playerHit3Script: [], collisions: '' }, null, 2));
  const rate = Math.round(opts.fps / DMG_HZ * 65536);
  root.file('plugins/gbvideo/engine/include/gbv_data.h', `#ifndef GBV_DATA_H\n#define GBV_DATA_H\n#define GBV_NFRAMES ${nframes}u\n` +
    `#define GBV_RATE_Q16 ${rate}ul  /* ${opts.fps} fps / ${DMG_HZ.toFixed(4)} Hz * 65536 */\n` + (audio ?
    `#define GBV_INV_Q16 ${Math.round(DMG_HZ / opts.fps * 65536)}ul  /* VBlanks per frame * 65536 */\n` +
    `#define GBV_TPF_Q12 ${Math.round(256 / opts.fps * 4096)}ul  /* sound ticks per frame * 4096 */\n#define GBV_TRATE_Q16 ${Math.round(opts.fps * 256)}ul  /* frames per sound tick * 65536 */\n#define GBV_AUDIO 1\n` : '') +
    `#define GBV_LOOP 1\n#endif\n`);
  const chunks = []; let cur = [], size = 0;
  recs.forEach((r, i) => { if (cur.length && size + r.length > BANK - 512) { chunks.push(cur); cur = []; size = 0; } cur.push(i); size += r.length; });
  if (cur.length) chunks.push(cur);
  const owner = [], hex = x => '0x' + x.toString(16).toUpperCase().padStart(2, '0'), pad = (n, w = 4) => String(n).padStart(w, '0');
  chunks.forEach((fr, c) => {
    const L = ['#pragma bank 255', '#include <gbdk/platform.h>', '#include "bankdata.h"', `BANKREF(gbv_c${pad(c)})`];
    for (const i of fr) {
      owner[i] = c; const b = recs[i], rows = [];
      for (let k = 0; k < b.length; k += 32) rows.push(Array.from(b.subarray(k, k + 32), hex).join(','));
      L.push(`const unsigned char gbv_f${pad(i)}[${b.length}] = {\n${rows.join(',\n')}\n};`);
    }
    root.file(`plugins/gbvideo/engine/src/gbv_data/gbv_c${pad(c)}.c`, L.join('\n') + '\n');
  });
  const L = ['#pragma bank 255', '#include <gbdk/platform.h>', '#include "bankdata.h"', 'BANKREF(gbv_index)'];
  chunks.forEach((_, c) => L.push(`BANKREF_EXTERN(gbv_c${pad(c)})`));
  for (let i = 0; i < nframes; i++) L.push(`extern const unsigned char gbv_f${pad(i)}[];`);
  L.push('const far_ptr_t gbv_index[] = {');
  for (let i = 0; i < nframes; i++) L.push(`  { .bank = (UBYTE)&__bank_gbv_c${pad(owner[i])}, .ptr = (void *)gbv_f${pad(i)} },`);
  L.push('};');
  let achunks = 0;
  if (audio) {   // soundtrack in GB Studio's sfx format: per 1/256 s tick [0x01][0x06][16 bytes = 32 4-bit samples]
    const ticks = audio.length / 32; achunks = Math.ceil(ticks / TICKS_PER_CHUNK);
    for (let c = 0; c < achunks; c++) {
      const t0 = c * TICKS_PER_CHUNK, t1 = Math.min(ticks, t0 + TICKS_PER_CHUNK), last = c === achunks - 1;
      const body = [];
      for (let t = t0; t < t1; t++) {
        body.push(1, 6);
        for (let k = 0; k < 16; k++) body.push((audio[t * 32 + k * 2] << 4) | audio[t * 32 + k * 2 + 1]);
      }
      body.push(1); if (last) body.push(7);   // last: terminator; else frame header + 0xFF jump below
      const rows = []; for (let k = 0; k < body.length; k += 32) rows.push(body.slice(k, k + 32).map(hex).join(','));
      const A = ['#pragma bank 255', '#include <gbdk/platform.h>', '#include "bankdata.h"', `BANKREF(gbv_a${pad(c)})`];
      if (last) A.push(`const unsigned char gbv_a${pad(c)}[${body.length}] = {\n${rows.join(',\n')}\n};`);
      else {
        A.push(`BANKREF_EXTERN(gbv_a${pad(c + 1)})`, `extern const unsigned char gbv_a${pad(c + 1)}[];`);
        A.push(`const struct { unsigned char d[${body.length}]; unsigned char op; unsigned char bank; const void *ptr; } gbv_a${pad(c)} = {\n{${rows.join(',\n')}},\n` +
          `0xFF, (unsigned char)&__bank_gbv_a${pad(c + 1)}, (const void *)gbv_a${pad(c + 1)} };`);
      }
      root.file(`plugins/gbvideo/engine/src/gbv_data/gbv_a${pad(c)}.c`, A.join('\n') + '\n');
    }
    L.push('BANKREF(gbv_audio_ref)', 'BANKREF_EXTERN(gbv_a0000)', 'extern const unsigned char gbv_a0000[];',
      'const far_ptr_t gbv_audio_ref = { .bank = (UBYTE)&__bank_gbv_a0000, .ptr = (void *)gbv_a0000 };');
  }
  root.file('plugins/gbvideo/engine/src/gbv_data/gbv_index.c', L.join('\n') + '\n');
  return { blob: await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), chunks: chunks.length + achunks };
}


/* ---------- colour helpers (GBC: 8 palettes x 4 colours, per-tile attribute) ---------- */
const TILEPIX = Array.from({ length: TH * TW }, (_, t) => {
  const ty = Math.floor(t / TW), tx = t % TW, ids = [];
  for (let py = 0; py < 8; py++) for (let px = 0; px < 8; px++) ids.push((ty * 8 + py) * W + tx * 8 + px);
  return ids;
});
const d3 = (a, ai, b, bi) => { const dr = a[ai] - b[bi], dg = a[ai + 1] - b[bi + 1], db = a[ai + 2] - b[bi + 2]; return dr * dr + dg * dg + db * db; };
const lum = (p, i) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
function lumSpread(ids, px) {
  if (!ids.length) return new Float32Array([31, 31, 31, 21, 21, 21, 10, 10, 10, 0, 0, 0]);
  let lo = 1e9, hi = -1e9, loid = ids[0], hiid = ids[0];
  for (const p of ids) { const L = lum(px, p * 3); if (L < lo) { lo = L; loid = p; } if (L > hi) { hi = L; hiid = p; } }
  const a = [px[hiid * 3], px[hiid * 3 + 1], px[hiid * 3 + 2], px[loid * 3], px[loid * 3 + 1], px[loid * 3 + 2]];
  return new Float32Array([a[0], a[1], a[2], (a[0] * 2 + a[3]) / 3, (a[1] * 2 + a[4]) / 3, (a[2] * 2 + a[5]) / 3, (a[0] + a[3] * 2) / 3, (a[1] + a[4] * 2) / 3, (a[2] + a[5] * 2) / 3, a[3], a[4], a[5]]);
}
function kmeans4(px, ids, seed) {
  let pal = Float32Array.from(seed);
  if (!ids.length) return pal;
  for (let it = 0; it < 4; it++) {
    const acc = new Float32Array(12), w = new Float32Array(4);
    for (const p of ids) {
      let bk = 0, bd = Infinity;
      for (let k = 0; k < 4; k++) { const d = d3(px, p * 3, pal, k * 3); if (d < bd) { bd = d; bk = k; } }
      w[bk]++; acc[bk * 3] += px[p * 3]; acc[bk * 3 + 1] += px[p * 3 + 1]; acc[bk * 3 + 2] += px[p * 3 + 2];
    }
    for (let k = 0; k < 4; k++) if (w[k]) { pal[k * 3] = acc[k * 3] / w[k]; pal[k * 3 + 1] = acc[k * 3 + 1] / w[k]; pal[k * 3 + 2] = acc[k * 3 + 2] / w[k]; }
  }
  return pal;
}
function tileCost(px, t, pal) {
  let s = 0;
  for (const p of TILEPIX[t]) { let bd = Infinity; for (let k = 0; k < 4; k++) bd = Math.min(bd, d3(px, p * 3, pal, k * 3)); s += bd; }
  return s;
}

function colorFrame(rgb, lv, prev, dither, strength) {
  const den = Math.max(1e-6, lv.hi - lv.lo);
  const px = new Float32Array(W * H * 3), sc = 31 / 255 / den, off = lv.lo * 255;
  for (let i = 0; i < px.length; i++) px[i] = Math.min(31, Math.max(0, (rgb[i] - off) * sc));
  let pals = prev ? prev.map(p => Float32Array.from(p)) : null;
  if (!pals) {   // seed: 8 groups of tiles by mean colour (k-means++ like, deterministic)
    const means = TILEPIX.map(ps => { const m = [0, 0, 0]; for (const p of ps) { m[0] += px[p * 3]; m[1] += px[p * 3 + 1]; m[2] += px[p * 3 + 2]; } return m.map(v => v / 64); });
    const seeds = [0]; const dmin = means.map(m => d3(m, 0, means[0], 0));
    while (seeds.length < 8) { let b = 0; for (let t = 1; t < 360; t++) if (dmin[t] > dmin[b]) b = t; seeds.push(b); for (let t = 0; t < 360; t++) dmin[t] = Math.min(dmin[t], d3(means[t], 0, means[b], 0)); }
    const grp = means.map(m => { let bk = 0, bd = Infinity; seeds.forEach((sd, k) => { const d = d3(m, 0, means[sd], 0); if (d < bd) { bd = d; bk = k; } }); return bk; });
    pals = seeds.map((_, k) => { const ids = []; grp.forEach((g, t) => { if (g === k) ids.push(...TILEPIX[t]); }); return kmeans4(px, ids, lumSpread(ids, px)); });
  }
  const assign = new Uint8Array(360), cost = new Float64Array(360);
  for (let it = 0; it < 3; it++) {
    for (let t = 0; t < 360; t++) { let bk = 0, bd = Infinity; for (let k = 0; k < 8; k++) { const c = tileCost(px, t, pals[k]); if (c < bd) { bd = c; bk = k; } } assign[t] = bk; cost[t] = bd; }
    if (it === 2) break;
    for (let k = 0; k < 8; k++) {
      const ids = []; for (let t = 0; t < 360; t++) if (assign[t] === k) ids.push(...TILEPIX[t]);
      if (!ids.length) { let w = 0; for (let t = 1; t < 360; t++) if (cost[t] > cost[w]) w = t; cost[w] = 0; pals[k] = kmeans4(px, TILEPIX[w], lumSpread(TILEPIX[w], px)); }
      else pals[k] = kmeans4(px, ids, pals[k]);
    }
  }
  // snap to RGB555, colour 0 = lightest (rough grey picture on a DMG if a CGB-compatible ROM is used)
  const q = pals.map(p => { const cs = [0, 1, 2, 3].map(k => [0, 1, 2].map(j => Math.round(Math.min(31, Math.max(0, p[k * 3 + j]))))); cs.sort((a, b) => lum(b, 0) - lum(a, 0)); return Float32Array.from(cs.flat()); });
  const idx = new Uint8Array(W * H), err = dither === 'fs' ? Float32Array.from(px) : px;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, pal = q[assign[(y >> 3) * TW + (x >> 3)]], v = [err[i * 3], err[i * 3 + 1], err[i * 3 + 2]];
    if (dither === 'ordered') { const step = Math.max(1, (lum(pal, 0) - lum(pal, 9)) / 3), b = BAYER4[y & 3][x & 3] * strength * step; v[0] += b; v[1] += b; v[2] += b; }
    let bk = 0, bd = Infinity; for (let k = 0; k < 4; k++) { const d = d3(v, 0, pal, k * 3); if (d < bd) { bd = d; bk = k; } }
    idx[i] = bk;
    if (dither === 'fs') {
      for (let j = 0; j < 3; j++) {
        const e = (v[j] - pal[bk * 3 + j]) * strength;
        if (x + 1 < W) err[(i + 1) * 3 + j] += e * 0.4375;
        if (y + 1 < H) { if (x > 0) err[(i + W - 1) * 3 + j] += e * 0.1875; err[(i + W) * 3 + j] += e * 0.3125; if (x + 1 < W) err[(i + W + 1) * 3 + j] += e * 0.0625; }
      }
    }
  }
  const pbytes = new Uint8Array(64);
  q.forEach((p, k) => { for (let c = 0; c < 4; c++) { const v = p[c * 3] | (p[c * 3 + 1] << 5) | (p[c * 3 + 2] << 10); pbytes[k * 8 + c * 2] = v & 255; pbytes[k * 8 + c * 2 + 1] = v >> 8; } });
  return { idx, attr: assign, pbytes, pals };
}

/* ---------- audio hook (matches AUDIO_FORMAT.md / AUDIO_HOOK.md) ---------- */
/* Kris's encodeAudio() output is one 4-bit sample per byte, length ticks*32, ticks = round(nframes/fps*256).
 * packAudioForRom packs that into the standalone ROM stream: 16 bytes/tick, 1024 ticks per 16 KB bank.
 * With the audio checkbox off, result.audio is null: the ROM sets flag bit 0 = 0 and allocates no audio banks.
 * When audio is present, the budget is 4096 packed bytes per second (16 * 256 Hz), not a per-frame pad. */
function packAudioForRom(samples) {
  if (!samples || !samples.length) return null;
  if (samples.length % 32) throw new Error('audio length must be a multiple of 32 samples (one 256 Hz tick)');
  const ticks = samples.length / 32;
  const packed = new Uint8Array(ticks * 16);
  for (let t = 0; t < ticks; t++)
    for (let k = 0; k < 16; k++)
      packed[t * 16 + k] = (samples[t * 32 + 2 * k] << 4) | samples[t * 32 + 2 * k + 1];
  return { packed, ticks };
}

/* ---------- direct ROM: vendored player (bank 0) + clip data, header fixed here ---------- */
function audioBanksNeeded(ticks) { return ticks ? Math.ceil(ticks / 1024) : 0; }

function trimToRomCap(recs, ticks) {
  // 4 MB = 256 banks of 16 KB. Bank 0 = player, bank 1 = header/index, then frames, then audio.
  const roomFor = n => {
    let banks = 2, fill = 16384;
    for (let i = 0; i < n; i++) {
      if (fill + recs[i].length > BANK) { banks++; fill = 0; }
      fill += recs[i].length;
    }
    return banks + audioBanksNeeded(ticks) <= MAX_BANKS;
  };
  let n = recs.length;
  if (roomFor(n)) return { recs, warn: '' };
  while (n > 0 && !roomFor(n)) n -= (n % 2 === 0 ? 2 : 1);
  return { recs: recs.slice(0, n), warn: ` WARNING: cart full (4 MB): trimmed to ${n} frames.` };
}

async function buildRom(recs, fps, audioSamples, color, title) {
  const packed = packAudioForRom(audioSamples);
  const ticks = packed ? packed.ticks : 0;
  const fitted = trimToRomCap(recs, ticks);
  recs = fitted.recs;
  if (!recs.length) throw new Error('clip does not fit in a 4 MB cart');
  const player = new Uint8Array(await (await fetch('rom/player.bin')).arrayBuffer());
  if (player.length !== BANK) throw new Error('rom/player.bin missing or wrong size');
  const banks = [player], hdr = new Uint8Array(BANK).fill(255);
  if (32 + recs.length * 4 > BANK) throw new Error('too many frames for one ROM index (max 4088)');
  banks.push(hdr);
  let cur = null, fill = BANK; const index = [];
  for (const r of recs) {
    if (fill + r.length > BANK) { cur = new Uint8Array(BANK).fill(255); banks.push(cur); fill = 0; }
    cur.set(r, fill); index.push([banks.length - 1, 0x4000 + fill]); fill += r.length;
  }
  let abank = 0;
  if (packed) {
    abank = banks.length;
    for (let t = 0; t < ticks; t++) {
      if (t % 1024 === 0) banks.push(new Uint8Array(BANK).fill(255));
      banks[banks.length - 1].set(packed.packed.subarray(t * 16, t * 16 + 16), (t % 1024) * 16);
    }
  }
  if (banks.length > MAX_BANKS) throw new Error(`clip needs ${banks.length} banks; the 4 MB cap is ${MAX_BANKS}. Use a shorter clip or fewer tiles.`);
  const dv = new DataView(hdr.buffer);
  hdr.set([71, 66, 86, 49], 0); dv.setUint16(4, recs.length, true);
  dv.setUint32(6, Math.round(fps / DMG_HZ * 65536), true); dv.setUint32(10, Math.round(DMG_HZ / fps * 65536), true);
  hdr[14] = (packed ? 1 : 0) | (color ? 2 : 0); hdr[15] = 0;
  dv.setUint16(16, abank, true); dv.setUint16(18, 0x4000, true); dv.setUint32(20, ticks, true);
  for (let i = 24; i < 32; i++) hdr[i] = 0;   // reserved for later audio/player fields
  index.forEach(([b, p], i) => { dv.setUint16(32 + i * 4, b, true); dv.setUint16(34 + i * 4, p, true); });
  let nb = 2; while (nb < banks.length) nb *= 2;
  const rom = new Uint8Array(nb * BANK).fill(255);
  banks.forEach((b, i) => rom.set(b, i * BANK));
  const t = title.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').slice(0, 11);
  for (let i = 0; i < 11; i++) rom[0x134 + i] = i < t.length ? t.charCodeAt(i) : 0;
  for (let i = 0x13F; i < 0x143; i++) rom[i] = 0;
  rom[0x143] = color ? 0xC0 : 0x80;          // .gbc: CGB-only (0xC0). .gb: CGB-compatible (0x80), plays on every model.
  rom[0x144] = 0x30; rom[0x145] = 0x30; rom[0x146] = 0; rom[0x147] = 0x19;   // MBC5
  let sizeByte = 0, n = nb / 2; while (n > 1) { n >>= 1; sizeByte++; }
  rom[0x148] = sizeByte; rom[0x149] = 0; rom[0x14A] = 1; rom[0x14B] = 0x33; rom[0x14C] = 0;
  let x = 0; for (let i = 0x134; i <= 0x14C; i++) x = (x - rom[i] - 1) & 255;
  rom[0x14D] = x;
  let g = 0; for (let i = 0; i < rom.length; i++) if (i !== 0x14E && i !== 0x14F) g = (g + rom[i]) & 0xFFFF;
  rom[0x14E] = g >> 8; rom[0x14F] = g & 255;
  return { rom, recs, warn: fitted.warn, ticks, banks: banks.length, paddedBanks: nb };
}

async function colorRecs(res, nframes) {
  const recs = []; let prev = null;
  const n = nframes || res.rgb.length;
  for (let i = 0; i < n; i++) {
    const f = colorFrame(res.rgb[i], res.lv, prev, res.dither, 0.8); prev = f.pals;
    const tiles = toTiles(f.idx), { uniq, map } = reduceTiles(tiles, res.budget, rng(1 + i));
    const base = encode(uniq, map, i & 1), rec = new Uint8Array(base.length + 360 + 64);
    rec.set(base, 0); rec.set(f.attr, base.length); rec.set(f.pbytes, base.length + 360);
    recs.push(rec);
    if (i % 3 === 0) { status(`Building colour ROM: frame ${i + 1}/${n}...`); await tick(); }
  }
  return recs;
}

async function downloadRom(color) {
  if (!result) return;
  const ext = color ? 'gbc' : 'gb';
  $('dlgb').disabled = true; $('dlgbc').disabled = true;
  try {
    if (!result.roms[ext]) {
      const t0 = performance.now();
      const recs = color ? await colorRecs(result, result.recs.length) : result.recs;
      const built = await buildRom(recs, result.fps, result.audio, color, result.name);
      result.roms[ext] = built.rom;
      window.gbvRom = Object.assign(window.gbvRom || {}, {
        [ext]: { bytes: built.rom.length, dataBytes: built.recs.reduce((s, r) => s + r.length, 0),
          frames: built.recs.length, banks: built.banks, paddedBanks: built.paddedBanks,
          ticks: built.ticks, warn: built.warn, cgbFlag: color ? 0xC0 : 0x80,
          ms: Math.round(performance.now() - t0) }
      });
      if (built.warn) { /* keep going; status below includes it */ }
    }
    const rom = result.roms[ext], st = window.gbvRom && window.gbvRom[ext];
    const warn = (st && st.warn) || '';
    status(`${ext.toUpperCase()} ROM ready: ${(rom.length / 1024).toFixed(0)} KB (MBC5, CGB flag 0x${(color ? 0xC0 : 0x80).toString(16).toUpperCase()}${result.audio ? ', with audio' : ''}).${warn}`);
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rom], { type: 'application/octet-stream' })); a.download = `${result.name}.${ext}`;
    document.body.appendChild(a); a.click(); a.remove();
  } catch (e) { status('Error: ' + e.message); }
  $('dlgb').disabled = false; $('dlgbc').disabled = false;
}


/* ---------- duration autofill / 62 s cap (self-contained; hook-ins are in the UI handlers below) ---------- */
const DURATION_CAP = 62;
let videoLength = null;   // seconds from the hidden <video> metadata, or null

function floorTenth(s) { return Math.floor(s * 10 + 1e-9) / 10; }
function fmtSec(s) { const t = Math.round(s * 10) / 10; return Number.isInteger(t) ? String(t) : t.toFixed(1); }
function writeNum(id, v) {
  const t = floorTenth(v);
  const s = Number.isInteger(t) ? String(t) : t.toFixed(1);
  if ($(id).value !== s) $(id).value = s;
}

function setDurationNotice(show) {
  const el = $('durNotice');
  if (!el) return;
  if (show && videoLength != null) {
    el.hidden = false;
    el.textContent = `This video is ${fmtSec(videoLength)} s long; the duration has been capped at 62 s.`;
  } else {
    el.hidden = true;
    el.textContent = '';
  }
}

function applyDurationClamp(resetDuration) {
  if (videoLength == null || !isFinite(videoLength) || videoLength <= 0) { setDurationNotice(false); return; }
  const len = videoLength;
  let start = Math.max(0, +$('start').value || 0);
  let typedDur = +$('duration').value;
  if (!isFinite(typedDur)) typedDur = 10;
  const typedOverCap = typedDur > DURATION_CAP;
  if (start >= len) start = len > 0.1 ? floorTenth(len - 0.1) : 0;
  const remaining = Math.max(0, len - start);
  let allowed = Math.min(DURATION_CAP, remaining);
  if (allowed >= 0.1) allowed = floorTenth(allowed);
  else if (allowed <= 0) allowed = 0.1;
  let duration = resetDuration ? allowed : typedDur;
  if (duration > allowed) duration = allowed;
  if (duration < 0.1 && remaining >= 0.1) duration = 0.1;
  writeNum('start', start);
  writeNum('duration', duration);
  setDurationNotice(remaining > DURATION_CAP || (typedOverCap && duration === DURATION_CAP));
  window.gbvDuration = { length: videoLength, start: +$('start').value, duration: +$('duration').value, cap: DURATION_CAP, notice: $('durNotice').hidden ? '' : $('durNotice').textContent };
}

async function readVideoLength(file) {
  const video = document.createElement('video');
  video.muted = true; video.preload = 'metadata'; video.playsInline = true; video.hidden = true;
  document.body.appendChild(video);
  const url = URL.createObjectURL(file);
  video.src = url;
  try {
    await new Promise((res, rej) => {
      video.onloadedmetadata = res;
      video.onerror = () => rej(new Error('Could not read the video length.'));
    });
    const d = video.duration;
    return (isFinite(d) && d > 0) ? d : null;
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute('src');
    video.load();
    video.remove();
  }
}

async function onVideoFileChosen(file) {
  videoLength = null;
  setDurationNotice(false);
  if (!file) return;
  try { videoLength = await readVideoLength(file); }
  catch (e) { videoLength = null; return; }
  applyDurationClamp(true);
}

function onStartOrDurationInput() {
  if (videoLength == null) return;
  applyDurationClamp(false);
}

/* ---------- UI ---------- */
$('file').onchange = async () => {
  const has = !!$('file').files.length;
  $('convert').disabled = !has; $('download').disabled = true; $('dlgb').disabled = true; $('dlgbc').disabled = true;
  if (!has) { videoLength = null; setDurationNotice(false); status('Pick a video file.'); return; }
  status('Ready. Press Convert.');
  await onVideoFileChosen($('file').files[0]);
};
$('start').addEventListener('input', onStartOrDurationInput);
$('start').addEventListener('change', onStartOrDurationInput);
$('duration').addEventListener('input', onStartOrDurationInput);
$('duration').addEventListener('change', onStartOrDurationInput);

$('convert').onclick = async () => {
  const file = $('file').files[0]; if (!file) return;
  if (videoLength != null) applyDurationClamp(false);
  const start = Math.max(0, +$('start').value || 0), duration = Math.max(0.1, +$('duration').value || 10);
  const fps = Math.min(30, Math.max(1, +$('fps').value || 15)), dither = $('dither').value;
  const budget = Math.min(192, Math.max(16, Math.round(+$('budget').value || 192)));
  const wantAudio = $('audio').checked;
  $('cost').textContent = '';
  $('convert').disabled = true; $('download').disabled = true; $('dlgb').disabled = true; $('dlgbc').disabled = true; result = null;
  if (previewTimer) clearInterval(previewTimer);
  $('thumbs').innerHTML = '';
  const t0 = performance.now();
  try {
    const frames = await decode(file, start, duration, fps);
    if (frames.length === 1) { frames.push(frames[0]); frames.rgb.push(frames.rgb[0]); }
    if (frames.length % 2) { frames.pop(); frames.rgb.pop(); } // even count keeps the A/B buffers alternating on loop
    const lv = levels(frames);
    let pcm = null, audioNote = '';
    if (wantAudio) {
      status('Decoding audio...'); await tick();
      try { pcm = await decodeAudio(file, start, frames.length / fps); }
      catch (e) { audioNote = ' No audio: this browser could not decode an audio track in this file.'; }
    }
    const audioBanks = nfr => pcm ? Math.ceil(Math.round(nfr / fps * TICK_HZ) / TICKS_PER_CHUNK) : 0;
    const rand = rng(1), recs = [], images = [], ntiles = [];
    let banks = BASE_BANKS + 1, fill = 0, warn = '';
    for (let i = 0; i < frames.length; i++) {
      const { uniq, map } = reduceTiles(toTiles(quantize(frames[i], dither, 0.8)), budget, rand);
      const rec = encode(uniq, map, i & 1);
      if (fill + rec.length > BANK - 512) { banks++; fill = 0; }
      if (pcm ? banks + audioBanks(i + 1) >= MAX_BANKS : banks >= MAX_BANKS) { const keep = i - (i % 2); recs.length = keep; images.length = keep; ntiles.length = keep; warn = pcm ? ` WARNING: cart full (4 MB incl. audio): trimmed to ${keep} frames (${(keep / fps).toFixed(1)} s).` : ` Cart full (4 MB): kept ${keep} frames.`; break; }
      fill += rec.length; recs.push(rec); images.push(frameImage(uniq, map)); ntiles.push(uniq.length);
      if (i % 3 === 0) { status(`Converting frame ${i + 1}/${frames.length}...`); await tick(); }
    }
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H; cv.getContext('2d').putImageData(images[0], 0, 0);
    const firstPng = await new Promise(r => cv.toBlob(r, 'image/png'));
    let name = file.name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'video';
    status('Building GB Studio project zip...'); await tick();
    const ticks = Math.round(recs.length / fps * TICK_HZ), audio = pcm ? encodeAudio(pcm, ticks) : null;
    const { blob, chunks } = await buildZip(name, recs, firstPng, { fps, budget, dither }, audio);
    const bytes = recs.reduce((s, r) => s + r.length, 0), estBanks = BASE_BANKS + chunks + 1;
    const abytes = audio ? ticks * TICK_BYTES : 0, perSec = (bytes + abytes) / (recs.length / fps);
    const perBank = Math.max(1, Math.floor((BANK - 512) / (bytes / recs.length)));      // whole frames per 16 KB bank
    const fitSec = (MAX_BANKS - BASE_BANKS - 1) / (fps / perBank + (audio ? TICK_HZ / TICKS_PER_CHUNK : 0));
    const romKb = Math.pow(2, Math.ceil(Math.log2(Math.max(estBanks, 2)))) * 16;
    result = { blob, name, recs, fps, dither, budget, lv, rgb: frames.rgb.slice(0, recs.length), audio, roms: {}, frames: recs.length, maxTiles: Math.max(...ntiles), avgTiles: ntiles.reduce((a, b) => a + b, 0) / ntiles.length, bytes, romKb };
    window.gbvResult = { audio: !!audio, audioBytes: abytes, audioTicks: audio ? ticks : 0, fitSeconds4MB: Math.round(fitSec), name, frames: recs.length, fps, seconds: recs.length / fps, maxTiles: result.maxTiles,
      avgTiles: result.avgTiles, videoBytes: bytes, estRomKb: romKb, zipBytes: blob.size, ms: Math.round(performance.now() - t0) };
    status(`Done: ${recs.length} frames (${(recs.length / fps).toFixed(1)} s at ${fps} fps), up to ${result.maxTiles} tiles/frame, ` +
      `estimated ROM ${romKb} KB, zip ${(blob.size / 1024).toFixed(0)} KB.${warn}${audioNote}`);
    $('cost').textContent = `Size: video ${(bytes / 1024).toFixed(0)} KB + audio ${(abytes / 1024).toFixed(0)} KB = ${((bytes + abytes) / 1024).toFixed(0)} KB ` +
      `(${(perSec / 1024).toFixed(1)} KB per second; about ${Math.round(fitSec)} s fit in a 4 MB cart with these settings).`;
    $('download').disabled = false; $('dlgb').disabled = false; $('dlgbc').disabled = false;
    const pctx = $('preview').getContext('2d'); let k = 0;
    previewTimer = setInterval(() => { pctx.putImageData(images[k], 0, 0); k = (k + 1) % images.length; }, 1000 / fps);
    for (let i = 0; i < images.length; i += Math.max(1, Math.floor(images.length / 12))) {
      const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d').putImageData(images[i], 0, 0); c.title = 'frame ' + i;
      $('thumbs').appendChild(c);
    }
  } catch (e) {
    status('Error: ' + e.message);
  }
  $('convert').disabled = false;
};

$('download').onclick = () => {
  if (!result) return;
  const a = document.createElement('a'); a.href = URL.createObjectURL(result.blob); a.download = result.name + '.zip';
  document.body.appendChild(a); a.click(); a.remove();
};
$('dlgb').onclick = () => downloadRom(false);
$('dlgbc').onclick = () => downloadRom(true);
