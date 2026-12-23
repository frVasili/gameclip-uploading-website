// Encoding clips on the visitor's own device: is it possible, what did they choose, and doing it.
import { api, ask, fmtDuration, putPiece, sleep, stayAwake } from './common.js';

// ---- the choice, remembered on this device ----
const KEY = 'clips-encode';   // 'device' or 'server'
export const encodeChoice = () => { const v = localStorage.getItem(KEY); return v === 'device' || v === 'server' ? v : null; };
export const setEncodeChoice = (v) => localStorage.setItem(KEY, v);

// H.264 High at the level this size needs
const level = (w, h, fps) => { const mb = Math.ceil(w / 16) * Math.ceil(h / 16), rate = mb * fps;
  return mb <= 3600 && rate <= 108000 ? '1f' : mb <= 8192 && rate <= 245760 ? '28' : mb <= 8704 && rate <= 522240 ? '2a' : mb <= 36864 && rate <= 983040 ? '33' : '34'; };
const CHROMIUM = /chrome\//i.test(globalThis.navigator?.userAgent || '');

// The encoder for a clip of this size: { kind: 'hardware' or 'software', hardware, codec, mode, fps }, or null. `fps` is what the
// encoder is told. Chromium on Linux (VA-API) says its hardware does at most 30 fps, whatever the card can do (a made-up limit,
// media/gpu/vaapi/vaapi_wrapper.cc), so there it is told 30 and device-worker.js lowers the bitrate to match. WebCodecs needs https.
export let tried = [];   // what the last look came to, for the report
export async function findEncoder(w = 1920, h = 1080, fps = 60, kbps = 8000) {
  const list = [], done = (r) => { tried = list; return r; };
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') {
    list.push({ error: 'no WebCodecs in this browser' }); return done(null);
  }
  const codec = `avc1.6400${level(w, h, fps)}`;
  const ways = [[true, fps, 'variable'], [true, fps, 'constant'], ...(CHROMIUM && fps > 30 ? [[true, 30, 'variable'], [true, 30, 'constant']] : []), [false, fps, 'variable']];
  for (const [hardware, told, mode] of ways) {
    const config = { codec, width: w, height: h, bitrate: Math.round((kbps * 1000 * told) / fps), bitrateMode: mode, framerate: told, latencyMode: 'quality',
      hardwareAcceleration: hardware ? 'prefer-hardware' : 'no-preference', avc: { format: CHROMIUM ? 'annexb' : 'avc' } };
    const r = await VideoEncoder.isConfigSupported(config).then((x) => ({ supported: !!x.supported }), (e) => ({ supported: false, error: String(e?.message || e) }));
    list.push({ ...config, ...r });
    if (r.supported) return done({ kind: hardware ? 'hardware' : 'software', hardware, codec, mode, fps: told });
  }
  return done(null);
}
// 'hardware', 'software' (works, but slower and not as good as the server) or null
export const deviceEncoder = async (...size) => (await findEncoder(...size))?.kind ?? null;

// How the last clip on this device went, also after a reload
const LAST = 'clips-last-encode';
export const lastEncode = () => { try { return JSON.parse(localStorage.getItem(LAST)); } catch { return null; } };
export const noteEncode = (o) => { try { localStorage.setItem(LAST, JSON.stringify(o)); } catch { /* storage full or off */ } };
// Everything needed to see why a device does or does not encode (account page: Details; console: clipsDebug())
export const encodeReport = async () => { const found = await findEncoder(); return { browser: navigator.userAgent, choice: encodeChoice(), found, tried, lastEncode: lastEncode() }; };

// The question "where should clips be made?", on every load of a signed-in page until this browser has an answer. Closing it
// is no answer. Not asked where the browser can't encode at all. Resolves with the new choice, or null.
export async function offerChoice(show = ask) {
  if (encodeChoice()) return null;
  const enc = await deviceEncoder();
  if (!enc) return null;
  const fast = enc === 'hardware', better = (v) => ((v === 'device') === fast ? 'primary' : '');
  const v = await show({ title: 'Where should your clips be made?',
    body: `<p><b>This device:</b> ${fast ? 'usually faster, but keep the page open until the clip is done.' : 'will likely be slower here, and you have to keep the page open.'}</p>
      <p><b>The server:</b> ${fast ? 'may take longer, but you can close the page while it works.' : 'recommended. You can close the page while it works.'}</p>
      <p>You can change this later on your account page.</p>`,
    actions: [{ label: 'The server', value: 'server', kind: better('server') }, { label: 'This device', value: 'device', kind: better('device') }] });
  if (!v || encodeChoice()) return null;   // closed, or answered in another tab meanwhile
  setEncodeChoice(v);
  return v;
}

// ---- doing it ----
const STALL = 45;   // seconds without progress (while the page runs) before giving up

function runWorker(job, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./device-worker.js', import.meta.url), { type: 'module' });
    let quiet = 0;
    const done = (fn, v) => { clearInterval(timer); signal.removeEventListener('abort', stop); w.terminate(); fn(v); };
    const stop = () => done(reject, new Error('stopped'));
    // counted in ticks, not on the clock: a phone that froze the page in the background gets its time back
    const timer = setInterval(() => { if (++quiet > STALL) done(reject, new Error('the encoder stopped responding')); }, 1000);
    signal.addEventListener('abort', stop);
    w.onerror = (e) => done(reject, new Error(e.message || 'the encoder did not start'));
    w.onmessage = ({ data: d }) => {
      quiet = 0;
      if (d.error) done(reject, new Error(d.error)); else if (d.blob) done(resolve, d); else onProgress(d.progress);
    };
    w.postMessage(job);
  });
}

async function uploadPicture(blob, onProgress, signal) {
  const up = await api('/api/uploads', { method: 'POST', body: { name: `device-${crypto.randomUUID()}.mp4`, size: blob.size } });
  const xhrs = new Set(), todo = [...Array(Math.ceil(blob.size / up.chunkSize)).keys()], sent = new Map();
  let failed = null;
  const stop = () => { failed ||= new Error('stopped'); for (const x of xhrs) x.abort(); };
  signal.addEventListener('abort', stop);
  const worker = async () => {
    for (let failures = 0; todo.length && !failed;) {
      const k = todo.shift(), at = k * up.chunkSize;
      try {
        await putPiece(`/api/uploads/${up.id}?offset=${at}`, blob.slice(at, at + up.chunkSize), (n) => { sent.set(k, n); onProgress([...sent.values()].reduce((a, b) => a + b, 0) / blob.size); }, xhrs);
        failures = 0;
      } catch (e) {
        if (failed) return;
        if ((e.status && e.status < 500 && e.status !== 429) || ++failures > 5) { failed = e; for (const x of xhrs) x.abort(); return; }
        todo.unshift(k); sent.delete(k); await sleep(2000 * failures);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  signal.removeEventListener('abort', stop);
  if (failed) { api(`/api/uploads/${up.id}`, { method: 'DELETE' }).catch(() => {}); throw failed; }
  return up.id;
}

// Encodes and uploads the picture of a clip. Resolves with the upload id for POST …/export, or throws (the caller then
// lets the server encode). onProgress(text, 0..1).
export async function encodeOnDevice(source, edit, onProgress, signal) {
  const base = `/api/sources/${source.id}`, info = source.info;
  const p = await api(`${base}/plan`, { method: 'POST', body: { ...edit, device: true } });
  if (!p.deviceKbps) throw new Error('this recording is HDR');
  const enc = await findEncoder(p.w, p.h, p.fps, p.deviceKbps);
  const note = { at: new Date().toISOString(), size: `${p.w}x${p.h}`, fps: p.fps, secs: p.dur, kbps: p.deviceKbps, encoder: enc };
  const failed = (e) => { noteEncode({ ...note, error: e.message }); throw e; };
  if (!enc) failed(new Error('this browser cannot encode a clip of this size'));
  const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
  const awake = () => stayAwake(true);
  addEventListener('beforeunload', warn); document.addEventListener('visibilitychange', awake); awake();
  try {
    const began = performance.now();
    const r = await runWorker({ url: new URL(`${base}/recording`, location.href).href, size: source.size, start: edit.start, dur: p.dur, w: p.w, h: p.h, fps: p.fps, srcFps: info.fps || 30,
      kbps: p.deviceKbps, maxBytes: p.cap ? Math.floor(p.cap * 0.98 - p.audioKbps * 125 * p.dur) : 0,
      enc,
      fade: edit.videoFade ? { in: edit.fadeIn, out: edit.fadeOut } : { in: 0, out: 0 } }, (f) => {
      const secs = (performance.now() - began) / 1000;
      onProgress(`encoding on this device ${Math.round(f * 100)}%${secs > 4 && f > 0.03 ? ` · ${fmtDuration((secs / f) * (1 - f))} left` : ''}`, f * 0.85);
    }, signal);
    noteEncode({ ...note, took: r.secs, frames: r.frames, bytes: r.blob.size, gotKbps: Math.round(r.blob.size / 125 / p.dur), config: r.config, filler: r.filler, tries: r.tries });
    return await uploadPicture(r.blob, (f) => onProgress(`sending ${Math.round(f * 100)}%`, 0.85 + f * 0.1), signal);
  } catch (e) { return failed(e); } finally { removeEventListener('beforeunload', warn); document.removeEventListener('visibilitychange', awake); stayAwake(false); }
}
