// Clips whose picture was encoded by the visitor's own device (web/device-worker.js). The browser sends a silent
// H.264 MP4; the server makes the sound as for any other clip and joins the two. Nothing in that file is trusted:
// it has to match the planned size and length, and its picture is compared with the recording, because a broken
// hardware codec writes garbage that still decodes without a single error. Anything off throws, and the caller
// encodes the clip on the server instead.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { config } from './config.js';
import { probe, plan, isHdr, makeAudio, join, killOnStop, FFMPEG, SAFE } from './media.js';

// ---- the picture check ----
const FULL_CHECK = 90;                // seconds: clips up to this long are compared from start to end (jumping around is not faster until then)
const WINDOWS = 30, WINDOW_SECS = 2;  // longer ones in this many places, spread evenly
const STEP = 2;                       // every second frame is compared, or the next one the recording really has (see `skip`)
const LONGEST = 8;                    // a picture that stands still is compared this often
const SLACK = 2;                      // with the frames up to this many before and after (rounded timestamps)
// Measured on real clips: see docs/architecture.md, "Encoding on the visitor's device".
export const LIMITS = { low: 0.7, bad: 2, luma: 4, chroma: 2.5 };

const NEAREST = [...Array(SLACK * 2 + 1)].map((_, i) => (i % 2 ? (i + 1) / 2 : -i / 2));   // 0, 1, -1, 2, -2
const GOOD = 0.95;   // clearly the same picture: no need to look at the neighbours

export function checkWindows(dur) {
  if (dur <= FULL_CHECK) return [[0, dur]];
  const gap = (dur - WINDOW_SECS) / (WINDOWS - 1);
  return [...Array(WINDOWS)].map((_, i) => [i * gap, WINDOW_SECS]);
}

// Small raw frames (yuv420p) of a stretch of a video, one Buffer at a time. skip: leave out the frames no other frame needs (about
// half in most recordings), a third less work; the frame before stands in for them, byte for byte. Only for the recording: a
// damaged frame of the clip has to be seen.
async function* smallFrames(file, start, dur, fps, w, h, skip = false) {
  const size = w * h * 1.5;
  const child = spawn('nice', ['-n', String(config.encodeNice), FFMPEG, '-hide_banner', '-nostdin', '-v', 'error', '-threads', String(config.encodeThreads), ...(skip ? ['-skip_frame', 'noref'] : []),
    '-ss', start.toFixed(3), '-t', dur.toFixed(3), ...SAFE, '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `fps=${fps},scale=${w}:${h}:flags=area,format=yuv420p`, '-f', 'rawvideo', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  killOnStop(child);
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
  const closed = new Promise((resolve) => { child.on('error', () => resolve(-1)); child.on('close', (code, signal) => resolve(signal || code)); });
  try {
    let parts = [], have = 0;
    // read ahead (about 400 frames): a pipe holds three, and then the two decoders keep waiting for each other
    for await (const chunk of child.stdout.pipe(new PassThrough({ highWaterMark: 8 << 20 }))) {
      parts.push(chunk); have += chunk.length;
      if (have < size) continue;
      const buf = Buffer.concat(parts);
      let at = 0;
      for (; at + size <= buf.length; at += size) yield buf.subarray(at, at + size);
      parts = [buf.subarray(at)]; have = buf.length - at;
    }
    const end = await closed;
    if (typeof end === 'string') throw Object.assign(new Error(`the comparison was killed (${end})`), { interrupted: true });
    if (end !== 0) throw new Error(`could not decode it: ${err.trim().split('\n').pop()}`);
  } finally { child.kill('SIGKILL'); }
}

// How alike two small frames are: ssim (brightness, 8x8 blocks, 1 = identical), low (the same for the worst sixteenth of
// the blocks, since damage often covers only a part of the picture), luma and chroma (mean brightness and colour difference, 0-255).
export function likeness(a, b, w, h) {
  const all = [];
  for (let y = 0; y + 8 <= h; y += 8) for (let x = 0; x + 8 <= w; x += 8) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let j = 0; j < 8; j++) for (let i = 0, o = (y + j) * w + x; i < 8; i++, o++) {
      const p = a[o], q = b[o]; sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
    }
    const ma = sa / 64, mb = sb / 64, va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
    all.push(((2 * ma * mb + 6.5) * (2 * cov + 58.5)) / ((ma * ma + mb * mb + 6.5) * (va + vb + 58.5)));
  }
  let luma = 0, chroma = 0;
  for (let o = 0; o < w * h; o++) luma += Math.abs(a[o] - b[o]);
  for (let o = w * h; o < a.length; o++) chroma += Math.abs(a[o] - b[o]);
  all.sort((x, y) => x - y);
  const mean = (l) => l.reduce((x, y) => x + y, 0) / l.length;
  return { ssim: mean(all), low: mean(all.slice(0, Math.ceil(all.length / 16))), luma: luma / (w * h), chroma: chroma / (a.length - w * h) };
}

// The picture fade of the edit (0 = black, 1 = none) at a time of the clip, and a small frame faded by it.
const fadeAt = (edit, dur, t) => (!edit.videoFade ? 1
  : Math.max(0, Math.min(1, edit.fadeIn > 0 ? t / edit.fadeIn : 1, edit.fadeOut > 0 ? (dur - t) / edit.fadeOut : 1)));
function faded(buf, f, w, h) {
  if (f === 1) return buf;
  const out = Buffer.alloc(buf.length);
  for (let o = 0; o < buf.length; o++) { const zero = o < w * h ? 16 : 128; out[o] = Math.round(zero + (buf[o] - zero) * f); }
  return out;
}

// Compares a clip (from 0) with its recording (from edit.start). Each compared frame may match any clip frame up
// to SLACK away. Returns { compared, bad, missing, worst, mean }.
export async function comparePicture(src, clip, edit, p) {
  const w = 160, h = Math.max(16, Math.round((160 * p.h) / p.w / 2) * 2);
  const r = { compared: 0, bad: 0, missing: 0, worst: 1, mean: 0, luma: 0, chroma: 0 };
  const windows = checkWindows(p.dur), part = windows.length > 1;
  for (const [at, len] of windows) {
    // the clip side of a window is a little longer, so its last frames also have neighbours to match
    const mine = smallFrames(clip, at, len + (part ? 0.2 : 0), p.fps, w, h), theirs = smallFrames(src, edit.start + at, len, p.fps, w, h, true);
    const near = new Map();   // recent clip frames by number
    let got = 0, ended = false, i = 0, last = -LONGEST, before = null;
    try {
      for await (const frame of theirs) {
        const k = i++;
        const repeat = before && before.equals(frame);
        before = frame;
        if (part && k < SLACK) continue;
        if (k - last < (repeat ? LONGEST : STEP)) continue;
        last = k;
        while (!ended && got <= k + SLACK) { const f = await mine.next(); if (f.done) ended = true; else near.set(got++, f.value); }
        const want = faded(frame, fadeAt(edit, p.dur, at + k / p.fps), w, h);
        let best = null;
        for (const d of NEAREST) {
          const f = near.get(k + d); if (!f) continue;
          const l = likeness(want, f, w, h); if (!best || l.low > best.low) best = l;
          if (best.low >= GOOD) break;
        }
        for (const j of near.keys()) if (j < k + 1 - SLACK) near.delete(j);
        if (!best) { r.missing++; continue; }
        r.compared++; r.mean += best.ssim; r.luma += best.luma; r.chroma += best.chroma;
        if (best.low < r.worst) r.worst = best.low;
        if (best.low < LIMITS.low) r.bad++;
      }
    } finally { await mine.return(); await theirs.return(); }
  }
  r.mean /= r.compared || 1; r.luma /= r.compared || 1; r.chroma /= r.compared || 1;
  return r;
}

// Throws an Error saying what is wrong with a clip a device made, or returns the comparison.
export async function checkDeviceVideo(src, info, edit, p, file) {
  const v = await probe(file);
  if (!/(^|,)mp4(,|$)/.test(v.container) || v.vcodec !== 'h264' || v.pixFmt !== 'yuv420p') throw new Error(`not an H.264 MP4 (${v.vcodec}, ${v.pixFmt})`);
  if (!/^(Constrained Baseline|Baseline|Main|High)$/.test(v.vprofile)) throw new Error(`H.264 profile ${v.vprofile}`);
  if (v.width !== p.w || v.height !== p.h || v.rotation) throw new Error(`${v.width}x${v.height} instead of ${p.w}x${p.h}`);
  if (Math.abs(v.duration - p.dur) > Math.max(0.25, 4 / p.fps)) throw new Error(`${v.duration.toFixed(2)} s long instead of ${p.dur.toFixed(2)} s`);
  const size = fs.statSync(file).size;
  if (p.cap && size + p.audioKbps * 125 * p.dur > p.cap * 0.99) throw new Error('over the size limit');
  if (!p.cap && size > p.mode.maxrate * 125 * p.dur * 1.5 + 1e6) throw new Error('far bigger than planned');
  const c = await comparePicture(src, file, edit, p);
  const total = c.compared + c.missing;
  if (!total || c.missing > Math.max(2, total * 0.01)) throw new Error(`${c.missing} of ${total} compared frames are missing`);
  if (c.bad > LIMITS.bad) throw new Error(`the picture is damaged: ${c.bad} of ${total} compared frames differ from the recording (worst ${c.worst.toFixed(2)})`);
  if (c.luma > LIMITS.luma || c.chroma > LIMITS.chroma) throw new Error(`the colours are off (${c.luma.toFixed(1)}, ${c.chroma.toFixed(1)})`);
  return { ...c, level: v.vlevel };
}

// What the picture says about itself, put right: an encoder told 30 fps (see findEncoder in web/device.js) writes that and a level
// for it into the stream. Players go by the MP4's times, but hardware ones may trust the level.
const LEVELS = [[1620, 40500, 30], [3600, 108000, 31], [5120, 216000, 32], [8192, 245760, 40], [8704, 522240, 42], [22080, 589824, 50], [36864, 983040, 51], [Infinity, Infinity, 52]];
export const h264Level = (w, h, fps) => { const mb = Math.ceil(w / 16) * Math.ceil(h / 16); return LEVELS.find((l) => mb <= l[0] && mb * fps <= l[1])[2]; };
const honest = (p, level) => ['-bsf:v', `h264_metadata=tick_rate=${p.fps * 2}:level=${Math.max(level, h264Level(p.w, p.h, p.fps))}`];

// What a device can't do right: HDR has to be tone mapped, and browsers each do that their own way. (Recordings probed
// before colour was stored: 10-bit might be HDR.)
export const deviceCan = (info) => !isHdr(info) && (!!info.color || !/1[02]/.test(info.pixFmt || ''));

// The device's picture plus our sound. Returns the same as media.js render().
export async function finishDeviceClip(src, info, edit, file, outFile, tmpDir, onProgress = () => {}) {
  if (!deviceCan(info)) throw new Error('HDR recordings are converted on the server');
  const p = plan(info, edit), t0 = Date.now(), timing = {};
  const timed = (name, promise) => { const t = Date.now(); return promise.finally(() => { timing[name] = (Date.now() - t) / 1000; }); };
  const tmpA = path.join(tmpDir, `a-${path.basename(outFile, '.mp4')}.m4a`);
  try {
    // both run to the end even if one fails, so no ffmpeg is left writing into files cleaned up below
    const [check, sound] = await Promise.allSettled([timed('check', checkDeviceVideo(src, info, edit, p, file)), timed('sound', makeAudio(src, info, edit, p, tmpA))]);
    for (const r of [check, sound]) if (r.status === 'rejected') throw r.reason;
    onProgress(0.9);
    await timed('join', join(file, tmpA, edit, p, outFile, honest(p, check.value.level))
      .catch((e) => { console.warn('stream details left as they were:', e.message); return join(file, tmpA, edit, p, outFile); }));
    const bytes = fs.statSync(outFile).size;
    if (p.cap && bytes > p.cap) throw new Error('over the size limit');
    onProgress(1);
    const c = check.value;
    console.log(`finished ${path.basename(outFile)}: ${p.dur.toFixed(1)} s at ${p.w}x${p.h} encoded by the visitor's device, checked in ${((Date.now() - t0) / 1000).toFixed(1)} s (${c.compared} frames, mean ${c.mean.toFixed(3)}, worst ${c.worst.toFixed(3)}, brightness ${c.luma.toFixed(1)}, colour ${c.chroma.toFixed(1)})`);
    return { bytes, plan: p, gpu: false, timing };
  } finally { fs.rmSync(tmpA, { force: true }); }
}
