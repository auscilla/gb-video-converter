/* gb-video converter, browser port of gbvideo.py. All processing is local. */
'use strict';
const W = 160, H = 144, TW = 20, TH = 18, BANK = 16384, DMG_HZ = 4194304 / 70224;
const MAX_BANKS = 256, BASE_BANKS = 4;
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
  const frames = [];
  for (let i = 0; i < n; i++) {
    const t = start + i / fps;
    await new Promise(res => { video.onseeked = res; video.currentTime = Math.min(t, Math.max(0, total - 0.001)); });
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, g = new Float32Array(W * H);
    for (let p = 0; p < W * H; p++) g[p] = (0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2]) / 255;
    frames.push(g);
    if (i % 5 === 0) { status(`Decoding frame ${i + 1}/${n}...`); await tick(); }
  }
  URL.revokeObjectURL(url);
  return frames;
}

/* ---------- levels: one contrast stretch for the whole clip (1st..99th percentile) ---------- */
function levels(frames) {
  const step = Math.max(1, Math.floor(frames.length / 50)), s = [];
  for (let i = 0; i < frames.length; i += step) for (let p = 0; p < W * H; p += 7) s.push(frames[i][p]);
  s.sort((x, y) => x - y);
  const lo = s[Math.floor(s.length * 0.01)], hi = s[Math.floor(s.length * 0.99)];
  if (hi - lo < 1e-3) return;
  for (const f of frames) for (let p = 0; p < f.length; p++) f[p] = Math.min(1, Math.max(0, (f[p] - lo) / (hi - lo)));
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
async function buildZip(name, recs, firstPng, opts) {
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
    `#define GBV_RATE_Q16 ${rate}ul  /* ${opts.fps} fps / ${DMG_HZ.toFixed(4)} Hz * 65536 */\n#define GBV_LOOP 1\n#endif\n`);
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
  root.file('plugins/gbvideo/engine/src/gbv_data/gbv_index.c', L.join('\n') + '\n');
  return { blob: await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), chunks: chunks.length };
}

/* ---------- UI ---------- */
$('file').onchange = () => { $('convert').disabled = !$('file').files.length; $('download').disabled = true; status($('file').files.length ? 'Ready. Press Convert.' : 'Pick a video file.'); };

$('convert').onclick = async () => {
  const file = $('file').files[0]; if (!file) return;
  const start = Math.max(0, +$('start').value || 0), duration = Math.max(0.1, +$('duration').value || 10);
  const fps = Math.min(30, Math.max(1, +$('fps').value || 15)), dither = $('dither').value;
  const budget = Math.min(192, Math.max(16, Math.round(+$('budget').value || 192)));
  $('convert').disabled = true; $('download').disabled = true; result = null;
  if (previewTimer) clearInterval(previewTimer);
  $('thumbs').innerHTML = '';
  const t0 = performance.now();
  try {
    const frames = await decode(file, start, duration, fps);
    if (frames.length === 1) frames.push(frames[0]);
    if (frames.length % 2) frames.pop();                  // even count keeps the A/B buffers alternating on loop
    levels(frames);
    const rand = rng(1), recs = [], images = [], ntiles = [];
    let banks = BASE_BANKS + 1, fill = 0, warn = '';
    for (let i = 0; i < frames.length; i++) {
      const { uniq, map } = reduceTiles(toTiles(quantize(frames[i], dither, 0.8)), budget, rand);
      const rec = encode(uniq, map, i & 1);
      if (fill + rec.length > BANK - 512) { banks++; fill = 0; }
      if (banks >= MAX_BANKS) { const keep = i - (i % 2); recs.length = keep; images.length = keep; ntiles.length = keep; warn = ` Cart full (4 MB): kept ${keep} frames.`; break; }
      fill += rec.length; recs.push(rec); images.push(frameImage(uniq, map)); ntiles.push(uniq.length);
      if (i % 3 === 0) { status(`Converting frame ${i + 1}/${frames.length}...`); await tick(); }
    }
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H; cv.getContext('2d').putImageData(images[0], 0, 0);
    const firstPng = await new Promise(r => cv.toBlob(r, 'image/png'));
    let name = file.name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'video';
    status('Building GB Studio project zip...'); await tick();
    const { blob, chunks } = await buildZip(name, recs, firstPng, { fps, budget, dither });
    const bytes = recs.reduce((s, r) => s + r.length, 0), estBanks = BASE_BANKS + chunks + 1;
    const romKb = Math.pow(2, Math.ceil(Math.log2(Math.max(estBanks, 2)))) * 16;
    result = { blob, name, frames: recs.length, maxTiles: Math.max(...ntiles), avgTiles: ntiles.reduce((a, b) => a + b, 0) / ntiles.length, bytes, romKb };
    window.gbvResult = { name, frames: recs.length, fps, seconds: recs.length / fps, maxTiles: result.maxTiles,
      avgTiles: result.avgTiles, videoBytes: bytes, estRomKb: romKb, zipBytes: blob.size, ms: Math.round(performance.now() - t0) };
    status(`Done: ${recs.length} frames (${(recs.length / fps).toFixed(1)} s at ${fps} fps), up to ${result.maxTiles} tiles/frame, ` +
      `estimated ROM ${romKb} KB, zip ${(blob.size / 1024).toFixed(0)} KB.${warn}`);
    $('download').disabled = false;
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
