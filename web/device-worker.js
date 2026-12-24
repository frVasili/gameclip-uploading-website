// Encodes a clip's picture in the browser (WebCodecs), away from the page so it stays smooth. Reads only the needed
// parts of the recording from the server, and answers with a silent H.264 MP4; the server adds the sound.
// in:  { url, size, start, dur, w, h, fps, srcFps, kbps, maxBytes, fade: { in, out }, enc }  (enc: from findEncoder in device.js)
// out: { progress: 0..1 } ... then { blob, frames, secs, tries, config, filler } or { error, name, stage, tries }. tries: one entry per go,
//      with its times in seconds: nextFrame (waiting for reading and decoding), draw (copying or converting pixels), encoder (waiting for it), finish.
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
// bgr: the pixels are BGRA, as Firefox decodes them.
export function toI420(rgba, w, h, out, bgr = false) {
  const p = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
  const R = bgr ? 16 : 0, B = 16 - R;
  let u = w * h, v = u + (w * h) / 4;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0, a = y * w, b = a + w; x < w; x += 2, a += 2, b += 2) {
      const p0 = p[a], p1 = p[a + 1], p2 = p[b], p3 = p[b + 1];
      const r0 = (p0 >> R) & 255, r1 = (p1 >> R) & 255, r2 = (p2 >> R) & 255, r3 = (p3 >> R) & 255;
      const g0 = (p0 >> 8) & 255, g1 = (p1 >> 8) & 255, g2 = (p2 >> 8) & 255, g3 = (p3 >> 8) & 255;
      const b0 = (p0 >> B) & 255, b1 = (p1 >> B) & 255, b2 = (p2 >> B) & 255, b3 = (p3 >> B) & 255;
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
let told = 0, size = null, current = null, used = null;
const tell = (config) => (used = { ...slower(config, told), ...size });
if (/chrome\//i.test(navigator.userAgent) && typeof VideoEncoder !== 'undefined') globalThis.VideoEncoder = class extends orderedEncoder(VideoEncoder, tell) {   // see h264.js
  configure(config) { super.configure(config); current = this; }
};

// Where the time goes, for the report. Reading runs ahead of the rest, so its time overlaps with waiting for a frame.
const clock = () => performance.now() / 1000;
let stage = 'open', net;   // stage: what was being done when something failed
async function read(url, a, b) {
  const t = clock();
  if (!net.active++) net.since = t;
  try { return await readRange(url, a, b); } catch (e) { e.stage = 'read'; throw e; } finally { net.bytes += b - a; if (!--net.active) net.secs += clock() - net.since; }
}

// One go at the whole clip. way: { mode: bitrate mode, direct: hand the decoder's frames to the encoder untouched where possible }
async function encode(job, kbps, way) {
  const { url, start, dur, w, h, fps, fade } = job, limit = job.maxBytes || Infinity;
  const t = { nextFrame: 0, draw: 0, encoder: 0, finish: 0 }, counts = { framesDirect: 0, framesCopied: 0, framesDrawn: 0 }, formats = new Set(), began = clock();
  let at = began, frames = 0, bytes = 0, decoder = null;
  const lap = (name) => { const now = clock(); t[name] += now - at; at = now; };
  const report = () => { const secs = clock() - began; return { secs, fps: frames / secs, frames, ...t, read: net.secs, readMB: net.bytes / 1e6, ...counts, formats: [...formats], decoder }; };
  net = { bytes: 0, secs: 0, active: 0, since: 0 }; stage = 'open';
  const input = new Input({ formats: ALL_FORMATS, source: new CustomSource({ getSize: () => job.size, read: (a, b) => read(url, a, b), prefetchProfile: 'network', maxCacheSize: 48 * 1024 * 1024 }) });
  // the file goes into Blobs as it grows: browsers can keep those on disk
  const parts = [];
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }),
    target: new StreamTarget(new WritableStream({ write: (c) => { parts.push(new Blob([c.data])); bytes = Math.max(bytes, c.position + c.data.byteLength); } }), { chunked: true, chunkSize: 4 * 1024 * 1024 }) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('no video found');
    const config = await track.getDecoderConfig();
    decoder = { codec: config?.codec, hardware: await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: 'prefer-hardware' }).then((r) => !!r.supported, () => false) };
    if (!(await track.canDecode())) throw Object.assign(new Error(`this browser cannot decode this recording (${config?.codec || 'unknown codec'})`), { final: true });
    const zero = await input.getFirstTimestamp();   // times in the editor and in ffmpeg count from here
    const t0 = zero + start, t1 = t0 + dur;

    // Chromium scales a frame of another size itself, in YUV and on its way to the encoder. That saves going through a canvas (`tell` above gives the encoder the clip's size).
    size = { width: w, height: h };
    const source = new VideoSampleSource({ codec: 'avc', quality: new Quality({ bitrate: kbps * 1000, bitrateMode: way.mode }), keyFrameInterval: 2, fullCodecString: job.enc.codec,
      latencyMode: 'quality', hardwareAcceleration: job.enc.hardware ? 'prefer-hardware' : 'no-preference' });
    output.addVideoTrack(source, { frameRate: fps });
    await output.start();

    let g, yuv, pixels;
    const fadeAt = (t) => Math.min(1, Math.max(0, Math.min(fade.in > 0 ? t / fade.in : 1, fade.out > 0 ? (dur - t) / fade.out : 1)));
    let last = -1;
    const put = async (sample, t, length) => {
      if (t <= last) return;
      last = t;
      formats.add(`${sample.format || 'GPU'} ${sample.codedWidth}x${sample.codedHeight}`);
      const cs = sample.colorSpace, f = fadeAt(t);
      // Three ways, cheapest first: straight from the decoder to the encoder; its pixels copied as they are; through a canvas.
      // (No format = a frame on the GPU: fine, except that Firefox gets the colours wrong whenever it converts by itself.)
      const sw = sample.displayWidth, sh = sample.displayHeight, fmt = sample.format, yuvFrame = fmt === 'I420' || fmt === 'NV12';
      const plain = f === 1 && !sample.rotation && !sample.flip && !cs.fullRange && sw === sample.codedWidth && (!FIREFOX || (sw === w && sh === h));
      const made = { timestamp: t, duration: length };
      let s = sample;
      stage = 'draw';
      if (plain && way.direct && (yuvFrame || (fmt === null && !FIREFOX))) { s.setTimestamp(t); s.setDuration(length); counts.framesDirect++; } else {
        yuv ||= new Uint8Array(w * h * 1.5);
        if (plain && (yuvFrame || (FIREFOX && /^(BGR|RGB)[XA]$/.test(fmt)))) {
          const size = sample.allocationSize();
          if (pixels?.length !== size) pixels = new Uint8Array(size);
          await sample.copyTo(pixels);
          s = yuvFrame ? new VideoSample(pixels, { ...made, format: fmt, codedWidth: sw, codedHeight: sh, colorSpace: cs })
            : new VideoSample(toI420(pixels, w, h, yuv, fmt[0] === 'B'), { ...made, format: 'I420', codedWidth: w, codedHeight: h, colorSpace: BT709 });
          counts.framesCopied++;
        } else {
          if (!g) { g = new OffscreenCanvas(w, h).getContext('2d', { alpha: false, willReadFrequently: true }); g.imageSmoothingQuality = 'high'; }
          sample.draw(g, 0, 0, w, h);
          if (f < 1) { g.globalAlpha = 1 - f; g.fillStyle = '#000'; g.fillRect(0, 0, w, h); g.globalAlpha = 1; }
          s = new VideoSample(toI420(g.getImageData(0, 0, w, h).data, w, h, yuv), { ...made, format: 'I420', codedWidth: w, codedHeight: h, colorSpace: BT709 });
          counts.framesDrawn++;
        }
      }
      lap('draw'); stage = 'encode';
      try { await source.add(s); } finally { if (s !== sample) s.close(); }
      frames++; lap('encoder');
      // over the limit already: no need to finish this one
      if (bytes > limit) throw Object.assign(new Error('too big'), { tooBig: Math.round(bytes / Math.max(0.05, t / dur)) });
      if (frames % 15 === 0) postMessage({ progress: Math.min(1, t / dur) });
    };
    const sink = new VideoSampleSink(track);
    at = clock(); stage = 'decode';
    const next = () => { stage = 'decode'; at = clock(); };
    if (fps < job.srcFps - 0.5) {   // fewer frames than the recording: one per slot
      const n = Math.max(1, Math.round(dur * fps));
      let i = 0;
      for await (const sample of sink.samplesAtTimestamps((function* () { for (let k = 0; k < n; k++) yield t0 + k / fps; })())) {
        lap('nextFrame');
        const k = i++; if (!sample) continue;
        try { await put(sample, k / fps, 1 / fps); } finally { sample.close(); }
        next();
      }
    } else {
      for await (const sample of sink.samples(t0, t1)) {   // starts with the frame on screen at t0
        lap('nextFrame');
        try { await put(sample, Math.max(0, sample.timestamp - t0), sample.duration || 1 / fps); } finally { sample.close(); }
        next();
      }
    }
    if (!frames) throw new Error('no picture came out');
    stage = 'finish'; at = clock();
    await output.finalize(); lap('finish');
    return { blob: new Blob(parts, { type: 'video/mp4' }), frames, times: report() };
  } catch (e) {
    const err = e instanceof Error || e instanceof DOMException ? e : new Error(String(e));
    const failed = Object.assign(new Error(err.message || err.name), { name: err.name, stage: err.stage || stage, final: err.final, tooBig: err.tooBig, times: report() });
    if (output.state !== 'finalized') await output.cancel().catch(() => {});
    throw failed;
  } finally { input.dispose(); }
}

const round = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)));
onmessage = async ({ data: job }) => {
  const began = performance.now(), tries = [];
  told = job.enc.fps;
  // Hardware encoders are picky in ways that only show when they run. So one that fails early gets the clip again with the
  // frames copied to plain memory first, then with a constant bitrate, before the server has to make it.
  const ways = [{ direct: true, mode: job.enc.mode }, { direct: false, mode: job.enc.mode }, ...(job.enc.mode === 'constant' ? [] : [{ direct: false, mode: 'constant' }])];
  const fail = (e) => postMessage({ error: e.message, name: e.name, stage: e.stage, ...round({ tries }) });
  let kbps = job.kbps, sized = [];
  for (;;) {
    let r, bytes;
    const way = ways[0];
    try { r = await encode(job, kbps, way); bytes = r.blob.size; } catch (e) {
      tries.push({ kbps, ...way, ...(e.tooBig ? { bytes: e.tooBig, cutShort: true } : { stage: e.stage, error: `${e.name}: ${e.message}` }), ...e.times });
      if (!e.tooBig) {
        const early = e.times.frames < 900 && e.times.secs < 30;
        if (e.final || !early || ways.length < 2 || !['encode', 'draw', 'finish'].includes(e.stage)) return fail(e);
        ways.shift(); continue;
      }
      bytes = e.tooBig;
    }
    if (r) tries.push({ kbps, ...way, bytes, ...r.times });
    if (r && (!job.maxBytes || bytes <= job.maxBytes)) {
      if (used) { const { codec, width, height, bitrate, bitrateMode, framerate, hardwareAcceleration } = used; r.config = { codec, width, height, bitrate, bitrateMode, framerate, hardwareAcceleration }; }
      return postMessage({ blob: r.blob, frames: r.frames, config: r.config, filler: current?.convert?.filler, secs: (performance.now() - began) / 1000, ...round({ tries }) });
    }
    // Encoders can miss their target, so a clip with a size limit gets up to three tries, each aimed lower by what the
    // last one was over. A constant bitrate keeps closer to it than a variable one.
    // (some hardly get smaller however low they aim, e.g. Chromium's software encoder: stop at once then)
    sized.push({ kbps, bytes });
    const [was, now] = sized.slice(-2), stuck = now && 1 - now.bytes / was.bytes < (1 - now.kbps / was.kbps) / 2;
    if (stuck || sized.length === 3) return fail(Object.assign(new Error(`the clip came out too big (${sized.map((t) => `${t.kbps} kbps: ${t.bytes}`).join(', ')}, limit ${job.maxBytes})`), { stage: 'size' }));
    kbps = Math.max(100, Math.floor((kbps * 0.94 * job.maxBytes) / bytes));
    ways[0] = { ...way, mode: 'constant' };
  }
};
