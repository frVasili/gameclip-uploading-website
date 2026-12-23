// Encodes a clip's picture in the browser (WebCodecs), away from the page so it stays smooth. Reads only the needed
// parts of the recording from the server, and answers with a silent H.264 MP4; the server adds the sound.
// in:  { url, size, start, dur, w, h, fps, srcFps, kbps, maxBytes, fade: { in, out }, enc }  (enc: from findEncoder in device.js)
// out: { progress: 0..1 } ... then { blob, frames, secs, tries, config, filler } or { error }
import { Input, CustomSource, ALL_FORMATS, VideoSampleSink, VideoSampleSource, VideoSample, Output, Mp4OutputFormat, StreamTarget, Quality } from './mediabunny.js';
import { orderedEncoder, slower } from './h264.js';

// The server answers a range with at most 8 MB; a dropped connection is tried again.
async function readRange(url, start, end) {
  const out = new Uint8Array(end - start);
  for (let at = start, failures = 0; at < end;) {
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${at}-${end - 1}` } });
      if (res.status !== 206) throw Object.assign(new Error(`could not read the recording (${res.status})`), { final: res.status < 500 });
      const buf = new Uint8Array(await res.arrayBuffer());
      if (!buf.length || at + buf.length > end) throw new Error('could not read the recording');
      out.set(buf, at - start); at += buf.length; failures = 0;
    } catch (e) {
      if (e.final || ++failures > 5) throw e;
      await new Promise((r) => setTimeout(r, 1000 * failures));
    }
  }
  return out;
}

// RGBA pixels to the YUV (I420, BT.709, limited range) every player expects. Encoders also take a canvas, but each does the
// colours its own way (measured 2026-12: Chromium writes full range, Firefox uses the BT.601 matrix and labels it BT.709).
export function toI420(rgba, w, h, out) {
  const p = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
  let u = w * h, v = u + (w * h) / 4;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0, a = y * w, b = a + w; x < w; x += 2, a += 2, b += 2) {
      const p0 = p[a], p1 = p[a + 1], p2 = p[b], p3 = p[b + 1];
      const r0 = p0 & 255, r1 = p1 & 255, r2 = p2 & 255, r3 = p3 & 255;
      const g0 = (p0 >> 8) & 255, g1 = (p1 >> 8) & 255, g2 = (p2 >> 8) & 255, g3 = (p3 >> 8) & 255;
      const b0 = (p0 >> 16) & 255, b1 = (p1 >> 16) & 255, b2 = (p2 >> 16) & 255, b3 = (p3 >> 16) & 255;
      out[a] = (11966 * r0 + 40254 * g0 + 4064 * b0 + 1081344) >> 16;
      out[a + 1] = (11966 * r1 + 40254 * g1 + 4064 * b1 + 1081344) >> 16;
      out[b] = (11966 * r2 + 40254 * g2 + 4064 * b2 + 1081344) >> 16;
      out[b + 1] = (11966 * r3 + 40254 * g3 + 4064 * b3 + 1081344) >> 16;
      const r = r0 + r1 + r2 + r3, g = g0 + g1 + g2 + g3, bl = b0 + b1 + b2 + b3;
      out[u++] = (-6596 * r - 22189 * g + 28784 * bl + 33685504) >> 18;
      out[v++] = (28784 * r - 26145 * g - 2639 * bl + 33685504) >> 18;
    }
  }
  return out;
}
const BT709 = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };
const FIREFOX = /firefox/i.test(navigator.userAgent);
let told = 0, current = null, used = null;
const tell = (config) => (used = slower(config, told));
if (/chrome\//i.test(navigator.userAgent) && typeof VideoEncoder !== 'undefined') globalThis.VideoEncoder = class extends orderedEncoder(VideoEncoder, tell) {   // see h264.js
  configure(config) { super.configure(config); current = this; }
};

async function encode(job, kbps, bitrateMode) {
  const { url, size, start, dur, w, h, fps, fade } = job;
  const input = new Input({ formats: ALL_FORMATS, source: new CustomSource({ getSize: () => size, read: (a, b) => readRange(url, a, b), prefetchProfile: 'network', maxCacheSize: 48 * 1024 * 1024 }) });
  // the file goes into Blobs as it grows: browsers can keep those on disk
  const parts = [];
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }),
    target: new StreamTarget(new WritableStream({ write: (c) => { parts.push(new Blob([c.data])); } }), { chunked: true, chunkSize: 4 * 1024 * 1024 }) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('no video found');
    if (!(await track.canDecode())) throw new Error('this browser cannot read this kind of video');
    const zero = await input.getFirstTimestamp();   // times in the editor and in ffmpeg count from here
    const t0 = zero + start, t1 = t0 + dur;

    const source = new VideoSampleSource({ codec: 'avc', quality: new Quality({ bitrate: kbps * 1000, bitrateMode }), keyFrameInterval: 2, fullCodecString: job.enc.codec,
      latencyMode: 'quality', hardwareAcceleration: job.enc.hardware ? 'prefer-hardware' : 'no-preference' });
    output.addVideoTrack(source, { frameRate: fps });
    await output.start();

    const canvas = new OffscreenCanvas(w, h), g = canvas.getContext('2d', { alpha: false, willReadFrequently: true }), yuv = new Uint8Array(w * h * 1.5);
    g.imageSmoothingQuality = 'high';
    const fadeAt = (t) => Math.min(1, Math.max(0, Math.min(fade.in > 0 ? t / fade.in : 1, fade.out > 0 ? (dur - t) / fade.out : 1)));
    let frames = 0, last = -1;
    const put = async (sample, t, length) => {
      if (t <= last) return;
      last = t;
      const cs = sample.colorSpace, f = fadeAt(t);
      // straight from the decoder to the encoder when nothing has to change, else through a canvas. (No format = a frame
      // on the GPU: fine, except that Firefox gets the colours wrong whenever it converts by itself.)
      const asIs = f === 1 && !sample.rotation && !sample.flip && sample.displayWidth === w && sample.displayHeight === h && sample.codedWidth === w
        && !cs.fullRange && ((sample.format === null && !FIREFOX) || sample.format === 'I420' || sample.format === 'NV12');
      let s = sample;
      if (asIs) { s.setTimestamp(t); s.setDuration(length); } else {
        sample.draw(g, 0, 0, w, h);
        if (f < 1) { g.globalAlpha = 1 - f; g.fillStyle = '#000'; g.fillRect(0, 0, w, h); g.globalAlpha = 1; }
        s = new VideoSample(toI420(g.getImageData(0, 0, w, h).data, w, h, yuv), { format: 'I420', codedWidth: w, codedHeight: h, timestamp: t, duration: length, colorSpace: BT709 });
      }
      try { await source.add(s); } finally { if (s !== sample) s.close(); }
      frames++;
      if (frames % 15 === 0) postMessage({ progress: Math.min(1, t / dur) });
    };
    const sink = new VideoSampleSink(track);
    if (fps < job.srcFps - 0.5) {   // fewer frames than the recording: one per slot
      const n = Math.max(1, Math.round(dur * fps));
      let i = 0;
      for await (const sample of sink.samplesAtTimestamps((function* () { for (let k = 0; k < n; k++) yield t0 + k / fps; })())) {
        const k = i++; if (!sample) continue;
        try { await put(sample, k / fps, 1 / fps); } finally { sample.close(); }
      }
    } else {
      for await (const sample of sink.samples(t0, t1)) {   // starts with the frame on screen at t0
        try { await put(sample, Math.max(0, sample.timestamp - t0), sample.duration || 1 / fps); } finally { sample.close(); }
      }
    }
    if (!frames) throw new Error('no picture came out');
    await output.finalize();
    return { blob: new Blob(parts, { type: 'video/mp4' }), frames };
  } catch (e) {
    if (output.state !== 'finalized') await output.cancel().catch(() => {});
    throw e;
  } finally { input.dispose(); }
}

onmessage = async ({ data: job }) => {
  const began = performance.now();
  told = job.enc.fps;
  try {
    let r, kbps = job.kbps;
    const tries = [];
    // Encoders can miss their target, so a clip with a size limit gets up to three tries, each aimed lower by what the
    // last one was over. A constant bitrate keeps closer to it than a variable one.
    for (;;) {
      r = await encode(job, kbps, tries.length ? 'constant' : job.enc.mode);
      tries.push({ kbps, bytes: r.blob.size });
      if (!job.maxBytes || r.blob.size <= job.maxBytes) break;
      // (some hardly get smaller however low they aim, e.g. Chromium's software encoder: stop at once then)
      const [was, now] = tries.slice(-2), stuck = now && 1 - now.bytes / was.bytes < (1 - now.kbps / was.kbps) / 2;
      if (stuck || tries.length === 3) throw new Error(`the clip came out too big (${tries.map((t) => `${t.kbps} kbps: ${t.bytes}`).join(', ')}, limit ${job.maxBytes})`);
      kbps = Math.max(100, Math.floor((kbps * 0.94 * job.maxBytes) / r.blob.size));
    }
    if (used) { const { codec, bitrate, bitrateMode, framerate, hardwareAcceleration } = used; r.config = { codec, bitrate, bitrateMode, framerate, hardwareAcceleration }; }
    r.tries = tries; r.filler = current?.convert?.filler;
    postMessage({ ...r, secs: (performance.now() - began) / 1000 });
  } catch (e) { postMessage({ error: String(e?.message || e) }); }
};
