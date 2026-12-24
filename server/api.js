// The signed-in part: uploads, editor, exports, user management. Every request here needs a session; users
// only ever see their own uploads and clips, the admin sees everything. Every state-changing request must
// also carry "X-Clips: 1" (a cross-site page can't send that without a CORS preflight we never answer).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { config, publicBase } from './config.js';
import * as store from './store.js';
import * as auth from './auth.js';
import * as uploads from './uploads.js';
import { json, send, sendFile, readBody } from './http.js';
import { stopSignal, probe, prepare, convertPreview, render, plan, thumbnail, PRESETS, LEVELING, LOUDNESS, measureTrack, makeLeveledPreview, makePoster, CUSTOM_MB, gpu, detectGpu, maxOf, hardwareKbps } from './media.js';
import { finishDeviceClip, deviceCan } from './device.js';
import { place } from './queue.js';

let FFMPEG_VERSION = 'unknown';
try { FFMPEG_VERSION = execFileSync(process.env.FFMPEG || 'ffmpeg', ['-version']).toString().split('\n')[0].replace(/ Copyright.*/, ''); } catch { /* unknown */ }
detectGpu().then((g) => console.log(g.available ? `GPU encoding available (${g.device})` : `GPU encoding off: ${g.error}`));

// ---- job queues ----
// Two lanes, one ffmpeg job at a time in each: exports, and what the editor waits for (preparing an upload, converting a preview).
// So opening a new recording never waits for an export that takes minutes. In both, people take turns.
const jobs = new Map();
const lane = () => ({ queue: [], running: null });
const exportLane = lane(), editorLane = lane();
const laneOf = (job) => (job.kind === 'render' ? exportLane : editorLane);
let sideFfmpegRunning = 0;
const sideFfmpegQueue = [];
const posterFailures = new Set();

// Previews and analysis deliberately do not hold up exports, but still need a small shared limit.
function sideFfmpeg(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      sideFfmpegRunning++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        sideFfmpegRunning--;
        sideFfmpegQueue.shift()?.();
      });
    };
    if (sideFfmpegRunning < 2) run(); else sideFfmpegQueue.push(run);
  });
}

function enqueue(job) {
  Object.assign(job, { id: job.id || store.randomId(10), state: 'queued', progress: 0, created: Date.now(), abort: new AbortController() });
  const l = laneOf(job);
  jobs.set(job.id, job); place(l.queue, l.running, job); pump(l);
  return job;
}
// A program that was killed (the server ran short on memory) or hung says nothing about the video: such a job runs once more.
const RETRY_WAIT = 5000;
let closing = false;
// The server is about to end: jobs stay in the files as they are, and the next start goes on with them.
export function closeQueues() { closing = true; }
async function pump(l) {
  if (closing || l.running || !l.queue.length) return;
  const job = l.running = l.queue.shift();
  job.state = 'running'; job.started = Date.now();
  const once = () => stopSignal.run(job.abort.signal, () => job.run((f) => { job.progress = Math.round(f * 1000) / 1000; }));
  try {
    try { await once(); } catch (e) {
      if (!e.interrupted || job.abort.signal.aborted || closing) throw e;
      console.error(`[job ${job.kind} ${job.id}] ${e.message}: trying once more`);
      job.retried = true; job.progress = 0;
      await sleep(RETRY_WAIT, null, { signal: job.abort.signal });
      await once();
    }
    job.state = 'done'; job.progress = 1;
  } catch (e) {
    if (job.abort.signal.aborted) { job.state = 'stopped'; job.onStop?.(); }
    else if (closing) return;
    else {
      console.error(`[job ${job.kind} ${job.id}]`, e.message);
      if (e.interrupted) e = new Error('the encoder was interrupted twice; the server may be too busy, try again later');
      job.state = 'error'; job.error = e.message;
      job.onError?.(e);
    }
  }
  job.finished = Date.now();
  store.forgetUsage();
  for (const [id, j] of jobs) if (j.finished && Date.now() - j.finished > 3600e3) jobs.delete(id);
  l.running = null;
  pump(l);
}
// Stops an export: a waiting one leaves the queue, a running one has its ffmpeg killed (the queue then moves on by itself).
// Returns false when there is nothing left to stop: a clip counts as finished once its files are moved into place.
function stopJob(job) {
  if (job.kind !== 'render' || job.saved || (job.state !== 'queued' && job.state !== 'running')) return false;
  if (job.abort.signal.aborted) return true;
  job.onStopping?.();   // before anything else: a restart from here on must not bring it back
  job.abort.abort(new Error('stopped'));
  if (job.state === 'queued') {
    exportLane.queue.splice(exportLane.queue.indexOf(job), 1);
    job.state = 'stopped'; job.finished = Date.now(); job.onStop?.();
  }
  return true;
}
// error text shown to users: no server paths, no ffmpeg noise
export const userError = (msg) => String(msg || '').replace(/(?:\/[\w.@+-]+)+\/?/g, 'the file').replace(/\s*\|\s*Last message repeated \d+ times/g, '').slice(0, 300);
const jobView = (j) => j && { id: j.id, kind: j.kind, state: j.state, progress: j.progress, error: j.error && userError(j.error),
  clipId: j.clipId, redone: j.redone, device: j.device, timing: j.timing, created: j.created, sourceId: j.sid, position: j.state === 'queued' ? laneOf(j).queue.indexOf(j) + (laneOf(j).running ? 2 : 1) : 0 };
const activeJobsOf = (owner) => [...jobs.values()].filter((j) => j.owner === owner && (j.state === 'queued' || j.state === 'running')).length;

function prepareJob(s) {
  return enqueue({
    kind: 'prepare', sid: s.id, owner: s.owner,
    run: async (progress) => {
      const meta = store.getSource(s.id); if (!meta) return;
      meta.status = 'preparing'; store.saveSource(meta);
      const r = await prepare(path.join(store.sourceDir(s.id), meta.file), store.sourceDir(s.id), meta.info, progress);
      const m = store.getSource(s.id); if (!m) return;
      markTracks(m, r.audio);
      Object.assign(m, { status: 'ready', preview: r.preview });
      if (r.direct) Object.assign(m, { direct: r.direct, directFile: r.directFile });
      store.saveSource(m);
    },
    onError: (e) => { const m = store.getSource(s.id); if (m) { m.status = 'error'; m.error = userError(e.message); store.saveSource(m); } },
  });
}
// Converting the preview only when an editor asks for it (its browser can't play the recording itself), so it
// doesn't keep the GPU/CPU busy or hold up exports for nothing.
function previewJob(s) {
  return enqueue({
    kind: 'preview', sid: s.id, owner: s.owner,
    run: async (progress) => {
      const meta = store.getSource(s.id); if (!meta) return;
      console.log(await convertPreview(path.join(store.sourceDir(s.id), meta.file), store.sourceDir(s.id), meta.info, progress));
      const m = store.getSource(s.id); if (!m) return;
      m.preview = 'ready'; if (m.directFile === 'original.mp4') delete m.directFile;
      store.saveSource(m);
    },
    onError: (e) => { const m = store.getSource(s.id); if (m) { m.preview = 'error'; m.previewError = userError(e.message); store.saveSource(m); } },
  });
}

// Per-track facts from prepare(): silent, or the same sound as an earlier track (shown in the editor)
function markTracks(meta, facts) {
  for (const f of facts) {
    const a = meta.info.audio[f.n]; if (!a) continue;
    a.silent = f.silent; if (f.sameAs !== null) a.sameAs = f.sameAs; else delete a.sameAs;
  }
  meta.tracksChecked = true;
}
// Recordings prepared before tracks were checked: compare their waveforms instead (identical waveforms over
// a whole recording means the same sound in practice).
function checkOldTracks(s) {
  if (s.status !== 'ready' || s.tracksChecked) return;
  try {
    const seen = new Map();
    markTracks(s, s.info.audio.map((a) => {
      const peaks = JSON.parse(fs.readFileSync(path.join(store.sourceDir(s.id), `peaks-${a.n}.json`), 'utf8')).peaks;
      const silent = maxOf(peaks) <= 3, key = peaks.join(',');
      const sameAs = !silent && seen.has(key) ? seen.get(key) : null;
      if (!seen.has(key)) seen.set(key, a.n);
      return { n: a.n, silent, sameAs };
    }));
    store.saveSource(s);
  } catch (e) { console.error(`checking tracks of ${s.id}:`, e.message); }
}

// ---- housekeeping: stale uploads, optional expiry of old recordings ----
function housekeeping() {
  try {
    uploads.sweepUploads();
    if (config.sourceRetentionDays > 0) {
      const cutoff = Date.now() - config.sourceRetentionDays * 86400e3;
      for (const s of store.listSources()) {
        if (s.created < cutoff && ![...jobs.values()].some((j) => j.sid === s.id && j.state !== 'done' && j.state !== 'error' && j.state !== 'stopped')) {
          store.deleteSource(s.id); console.log(`deleted recording ${s.id} (older than ${config.sourceRetentionDays} days; its clips stay)`);
        }
      }
    }
    store.forgetUsage();
  } catch (e) { console.error('housekeeping:', e.message); }
}
setInterval(housekeeping, 3600e3).unref();
setTimeout(housekeeping, 5000).unref();

// Media for signed-in pages goes out in pieces of at most this size (see sendFile's maxRange).
const MEDIA_PIECE = 8 * 1024 * 1024;

// ---- validation ----
function cleanEdit(info, e) {
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const start = num(e.start, 0, info.duration, 0);
  const end = num(e.end, 0, info.duration, info.duration);
  if (end - start < 0.5) throw new Error('the clip must be at least half a second long');
  const tracks = info.audio.map((a) => {
    const t = (Array.isArray(e.tracks) ? e.tracks : []).find((x) => Number(x?.n) === a.n) || {};
    return { n: a.n, volume: num(t.volume, 0, 4, 1), muted: !!t.muted, level: t.level in LEVELING ? t.level : 'off' };
  });
  return {
    start, end, tracks,
    fadeIn: num(e.fadeIn, 0, 10, 0), fadeOut: num(e.fadeOut, 0, 10, 0), videoFade: !!e.videoFade,
    normalize: e.normalize !== false,
    title: String(e.title ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200),
    thumbTime: num(e.thumbTime, start, end, start),
    preset: e.preset in PRESETS ? e.preset : 'discord',
    customMB: Math.round(num(e.customMB, CUSTOM_MB.min, CUSTOM_MB.max, CUSTOM_MB.def)),
    resolution: ['auto', 'source', '2160', '1440', '1080', '720', '480'].includes(String(e.resolution)) ? String(e.resolution) : 'auto',
    fps: ['source', '60', '30'].includes(String(e.fps)) ? String(e.fps) : 'source',
    gpu: !!e.gpu, device: !!e.device,   // device: the picture is encoded by the visitor's device
  };
}
const cleanTitle = (t) => String(t ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);

// upload: the picture, encoded by the visitor's device (server/device.js); anything wrong with it and the clip is
// encoded here after all.
const deviceFile = (clipId) => path.join(store.TMP, `${clipId}.device.mp4`);
// What makes two exports the same clip: everything but the title, the thumbnail and where it is encoded.
const sameClip = ({ title, thumbTime, gpu: _, device, ...rest }) => JSON.stringify(rest);
const twin = (sid, edit) => [...jobs.values()].find((j) => j.kind === 'render' && j.sid === sid && (j.state === 'queued' || j.state === 'running') && !j.abort.signal.aborted && j.same === sameClip(edit));
// Everything needed to make the clip is kept with the recording until it has ended (job), so a restart goes on with it.
function exportJob(s, edit, upload = null) {
  const clipId = store.randomId(), meta = store.getSource(s.id);
  if (!meta) throw Object.assign(new Error('the recording was deleted'), { status: 404 });
  if (upload) uploads.claimUpload(upload, deviceFile(clipId));
  const x = { clipId, created: Date.now(), state: 'queued', title: edit.title, job: { id: store.randomId(10), edit, starts: 0 } };
  meta.edit = edit;
  meta.exports = [x, ...(meta.exports || [])];
  store.saveSource(meta);
  return queueExport(meta, x);
}
function queueExport(s, { clipId, job: { id, edit, starts } }) {
  let upload = edit.device;
  const setState = (patch) => {
    const m = store.getSource(s.id); if (!m) return;
    const x = (m.exports || []).find((y) => y.clipId === clipId); if (x) { Object.assign(x, patch); if (x.state === 'done' || x.state === 'error') delete x.job; }
    store.saveSource(m);
  };
  const clean = () => { for (const f of [`${clipId}.mp4`, `${clipId}.jpg`, `${clipId}.device.mp4`]) fs.rmSync(path.join(store.TMP, f), { force: true }); };
  const job = {
    id, kind: 'render', sid: s.id, clipId, owner: s.owner, same: sameClip(edit), device: upload,
    run: async (progress) => {
      setState({ state: 'running', job: { id, edit, starts: ++starts } });
      const m = store.getSource(s.id);
      if (!m) throw new Error('the upload was deleted');
      const tmp = path.join(store.TMP, `${clipId}.mp4`), tmpJpg = path.join(store.TMP, `${clipId}.jpg`);
      const src = path.join(store.sourceDir(s.id), m.file);
      let r = null;
      if (upload) {
        try { r = await finishDeviceClip(src, m.info, edit, deviceFile(clipId), tmp, store.TMP, progress); } catch (e) {
          if (job.abort.signal.aborted || (e.interrupted && !job.retried)) throw e;   // stopped, or worth another try as it is
          console.error(`${clipId}: not using the clip the visitor's device made, encoding it here: ${e.message}`);
          edit = { ...edit, device: false }; job.redone = userError(e.message); job.device = upload = false; progress(0);
          setState({ job: { id, edit, starts } });
        }
        fs.rmSync(deviceFile(clipId), { force: true }); upload = false;
      }
      const t0 = Date.now();
      job.timing = r?.timing;
      if (!r) { r = await render(src, m.info, edit, tmp, store.TMP, progress); job.timing = { encode: (Date.now() - t0) / 1000 }; }
      let hasThumb = false;
      try { await thumbnail(tmp, edit.thumbTime - edit.start, tmpJpg); hasThumb = true; } catch (e) { console.error('thumbnail:', e.message); }
      job.abort.signal.throwIfAborted();   // stopped: from here to the end nothing waits, so a clip is saved whole or not at all
      job.saved = true;
      fs.renameSync(tmp, store.clipFile(clipId, 'mp4'));
      if (hasThumb) fs.renameSync(tmpJpg, store.clipFile(clipId, 'jpg'));
      store.saveClip({ id: clipId, owner: m.owner, title: edit.title || m.name.replace(/\.[^.]+$/, ''), created: Date.now(),
        width: r.plan.w, height: r.plan.h, fps: r.plan.fps, duration: r.plan.dur, size: r.bytes, hasThumb, sourceId: s.id,
        preset: r.plan.preset, gpu: r.gpu, ...(r.copied ? { copied: true } : {}), device: !!edit.device, edit });
      setState({ state: 'done', size: r.bytes });
    },
    onError: (e) => {
      clean();
      setState({ state: 'error', error: userError(e.message) });
    },
    onStopping: () => setState({ state: 'stopped' }),
    onStop: () => {
      clean();
      const m = store.getSource(s.id); if (m) { m.exports = (m.exports || []).filter((x) => x.clipId !== clipId); store.saveSource(m); }
    },
  };
  if (upload && !fs.existsSync(deviceFile(clipId))) { edit = { ...edit, device: false }; job.device = upload = false; job.redone = 'the server was restarted'; }
  return enqueue(job);
}

// After a restart: go on with whatever was waiting or running, in the same order and under the same job ids (open pages keep asking
// for those), and remove what the last run left half done. An export that was stopped stays stopped.
const MAX_STARTS = 5;   // an export that was running every time the server went down may be the reason for it
function goOn() {
  const waiting = [];
  for (const s of store.listSources()) {
    if (s.status === 'preparing' || s.status === 'queued') prepareJob(s);
    else if (s.status === 'ready' && s.preview === 'converting') previewJob(s);
    checkOldTracks(s);
    const was = JSON.stringify(s.exports);
    s.exports = (s.exports || []).filter((x) => x.state !== 'stopped');
    for (const x of s.exports) {
      if (x.state !== 'queued' && x.state !== 'running') continue;
      const clip = store.getClip(x.clipId);
      if (clip) { Object.assign(x, { state: 'done', size: clip.size }); delete x.job; }   // it was finished, only not noted here
      else if (!x.job || x.job.starts >= MAX_STARTS) { Object.assign(x, { state: 'error', error: 'interrupted by a restart' }); delete x.job; }
      else waiting.push([s, x]);
    }
    if (JSON.stringify(s.exports) !== was) store.saveSource(s);
    // files a job was still writing
    for (const f of fs.readdirSync(store.sourceDir(s.id))) if (/^(pcm-\d+\.tmp|preview\.tmp\.mp4|[\w-]+\.(m4a|jpg)\.tmp\.(m4a|jpg)|peaks-[\w-]+\.json\.tmp-\w+)$/.test(f)) fs.rmSync(path.join(store.sourceDir(s.id), f), { force: true });
  }
  const keep = new Set(waiting.map(([, x]) => path.basename(deviceFile(x.clipId))));
  for (const f of fs.readdirSync(store.TMP)) {
    if (!keep.has(f) && /^(([va]-)?\w{12}(\.device)?\.(mp4|jpg|m4a)|x264-\w{12}\.mp4-\d+\.log(\.mbtree)?(\.temp)?|smartcut-\w{6})$/.test(f)) fs.rmSync(path.join(store.TMP, f), { recursive: true, force: true });
  }
  waiting.sort(([, a], [, b]) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || a.created - b.created);
  for (const [s, x] of waiting) queueExport(s, x);
  if (waiting.length) console.log(`going on with ${waiting.length} export(s) from before the restart`);
}
goOn();


// ---- views ----
const clipView = (req, c) => c && { ...c, ownerName: auth.userName(c.owner),
  sourceGone: !c.sourceId || !store.getSource(c.sourceId),   // the recording was deleted: the clip stays, no editing
  url: `${publicBase(req)}/${c.id}`, mp4: `${publicBase(req)}/${c.id}.mp4` };
function sourceView(req, s) {
  if (!s) return null;
  return { ...s, ownerName: auth.userName(s.owner),
    jobs: [...jobs.values()].filter((j) => j.sid === s.id && j.state !== 'done' && j.state !== 'stopped').map(jobView),
    exports: (s.exports || []).filter((x) => x.state !== 'stopped').map(({ job, ...x }) => ({ ...x, clip: x.state === 'done' ? clipView(req, store.getClip(x.clipId)) : null })) };
}
const mine = (user, obj) => obj && (user.admin || obj.owner === user.id);
function usageView(user) {
  const used = store.usageByOwner()[user.id] || 0;
  return { used, quota: user.admin ? null : user.quota };
}

const body = async (req) => { const t = await readBody(req); try { return t ? JSON.parse(t) : {}; } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); } };
const sendErr = (res, e) => json(res, e.status || 400, { error: userError(e.message) }, e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {});

// A fully received upload becomes a recording: probed, moved, queued for preparing. Throws 400 if it isn't a video.
// Asking again (the first answer got lost) gives the same recording.
const completeUpload = (user, u) => once(`complete/${u.id}`, () => makeSource(user, u));
const madeFrom = (user, uploadId) => store.listSources().find((s) => s.uploadId === uploadId && s.owner === user.id);
async function makeSource(user, u) {
  let info;
  try { info = await probe(uploads.partPath(u.id)); } catch (e) {
    uploads.removeUpload(u.id);
    throw Object.assign(new Error(`could not read that video: ${userError(e.message)}`), { status: 400 });
  }
  const sid = store.randomId(16);
  uploads.finishUpload(u, sid);
  const s = { id: sid, uploadId: u.id, owner: user.id, name: u.name, file: `source.${u.ext}`, size: u.size, created: Date.now(), status: 'queued', info, exports: [] };
  store.saveSource(s); store.forgetUsage();
  prepareJob(s);
  return s;
}

// POST /api/drop: the phone shortcut. Authorization: Bearer <upload key>, the raw video as the body (one request,
// so at most what the proxy lets through). Answers plain text, because the shortcut shows it as a notification.
const DROP_TYPES = { 'video/quicktime': 'mov', 'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/x-matroska': 'mkv' };
export async function handleDrop(req, res) {
  const say = (status, text, headers = {}) => send(res, status, `${text}\n`, 'text/plain; charset=utf-8', { 'Cache-Control': 'no-store', ...headers });
  let user;
  try { user = auth.userFromUploadKey(req); } catch (e) { req.resume(); return say(e.status || 401, e.message, e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {}); }
  const size = Number(req.headers['content-length']);
  if (!(size > 0)) { req.resume(); return say(411, 'No video arrived. In the shortcut, set Request Body to File and pick the shared video.'); }
  // a name from the optional X-Name header (URI-encoded), else "Phone video"; the extension from the type
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-name'] || '')).trim(); } catch { /* keep empty */ }
  const typeExt = DROP_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
  if (!uploads.VIDEO_EXT.has((name.split('.').pop() || '').toLowerCase())) name = `${name || 'Phone video'}.${typeExt || 'mov'}`;
  let u;
  try { u = uploads.startUpload(user, { name, size }, { resume: false }); } catch (e) { req.resume(); return say(e.status || 400, `Not uploaded: ${e.message}`); }
  try { u = await uploads.writeWhole(u, req); } catch (e) {
    uploads.removeUpload(u.id);
    if (!res.headersSent && !res.destroyed) say(e.status || 400, `Not uploaded: ${userError(e.message)}`);
    return;
  }
  try { const s = await completeUpload(user, u); return say(201, `Uploaded ${s.name} to ${config.siteName}.`); }
  catch (e) { return say(e.status || 400, `Not uploaded: ${e.message}`); }
}

// ---- router: returns true if it handled the request ----
export async function handleApi(req, res, url, user) {
  const p = url.pathname, m = req.method;
  let r;

  if (p === '/api/status' && m === 'GET') {
    const out = { user: { ...user, ...usageView(user) }, queue: exportLane.queue.length + (exportLane.running ? 1 : 0), siteName: config.siteName,
      presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { label: v.label, cap: v.cap, ...(v.custom ? { custom: true, ...CUSTOM_MB } : {}) }])),
      leveling: Object.keys(LEVELING), loudnessTarget: LOUDNESS.I, gpu: { available: gpu.available, default: gpu.available && config.gpuDefault },
      chunkSize: config.chunkBytes, maxUpload: config.maxUploadBytes, publicBase: publicBase(req) };
    if (user.admin) Object.assign(out, { diskFree: store.diskFree(), ffmpeg: FFMPEG_VERSION, gpu: { ...gpu, default: gpu.available && config.gpuDefault }, running: jobView(exportLane.running),
      retentionDays: config.sourceRetentionDays });
    return json(res, 200, out);
  }

  // ---- your own account: rename yourself ----
  if (p === '/api/me' && m === 'PATCH') {
    try { const b = await body(req); auth.rename(user.id, b.name); return json(res, 200, { user: auth.getUser(user.id) }); }
    catch (e) { return sendErr(res, e); }
  }

  if (p === '/api/me/password' && m === 'POST') {
    try { const b = await body(req); await auth.changePassword(req, user, b.current, b.password); return json(res, 200, { ok: true }); }
    catch (e) { return sendErr(res, e); }
  }

  // ---- invite links (admin only) ----
  if (p === '/api/invites' || p.startsWith('/api/invites/')) {
    if (!user.admin) return json(res, 403, { error: 'admin only' });
    if (p === '/api/invites' && m === 'GET') return json(res, 200, { invites: auth.listInvites(), defaultQuotaGB: config.defaultQuotaBytes / 1e9 });
    if (p === '/api/invites' && m === 'POST') {
      try { const r2 = auth.createInvite(await body(req)); return json(res, 201, { invite: r2.invite, url: `${publicBase(req)}/invite#${r2.token}` }); }
      catch (e) { return sendErr(res, e); }
    }
    const im = /^\/api\/invites\/([A-Za-z0-9]{10})$/.exec(p);
    if (im && m === 'DELETE') return auth.revokeInvite(im[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such invite' });
  }

  // ---- uploads (chunked) ----
  if (p === '/api/uploads' && m === 'POST') {
    try { const u = uploads.startUpload(user, await body(req)); return json(res, 201, { id: u.id, chunkSize: u.chunk, received: u.received, size: u.size, pieces: u.pieces }); }
    catch (e) { return sendErr(res, e); }
  }
  if ((r = /^\/api\/uploads\/([A-Za-z0-9]{20})(\/complete)?$/.exec(p))) {
    const u = uploads.getUpload(r[1]);
    const made = !u && r[2] && m === 'POST' && madeFrom(user, r[1]);
    if (made) return json(res, 201, sourceView(req, made));
    if (!u || u.owner !== user.id) return json(res, 404, { error: 'no such upload' });
    if (!r[2] && m === 'GET') return json(res, 200, { id: u.id, name: u.name, size: u.size, received: u.received, chunkSize: u.chunk, pieces: u.pieces });
    if (!r[2] && m === 'DELETE') { uploads.removeUpload(u.id); return json(res, 200, { ok: true }); }
    if (!r[2] && m === 'PUT') {
      try { const v = await uploads.writeChunk(u, req, Number(url.searchParams.get('offset'))); return json(res, 200, { received: v.received, pieces: v.pieces }); }
      catch (e) { req.resume(); return sendErr(res, e); }
    }
    if (r[2] && m === 'POST') {
      if (u.received !== u.size) return json(res, 409, { error: `only ${u.received} of ${u.size} bytes arrived` });
      try { return json(res, 201, sourceView(req, await completeUpload(user, u))); } catch (e) { return sendErr(res, e); }
    }
  }

  // ---- upload key for the phone shortcut (POST /api/drop, handled in handleDrop) ----
  if (p === '/api/me/upload-key') {
    if (m === 'GET') return json(res, 200, { key: auth.uploadKeyInfo(user.id), url: `${publicBase(req)}/api/drop` });
    if (m === 'POST') return json(res, 201, { ...auth.createUploadKey(user.id), url: `${publicBase(req)}/api/drop` });
    if (m === 'DELETE') { auth.deleteUploadKey(user.id); return json(res, 200, { ok: true }); }
  }

  // ---- library ----
  if (p === '/api/sources' && m === 'GET') {
    const owner = url.searchParams.get('owner');
    return json(res, 200, store.listSources().filter((s) => mine(user, s) && (!owner || s.owner === owner)).map((s) => sourceView(req, s)));
  }
  if (p === '/api/clips' && m === 'GET') {
    const owner = url.searchParams.get('owner');
    return json(res, 200, store.listClips().filter((c) => mine(user, c) && (!owner || c.owner === owner)).map((c) => clipView(req, c)));
  }
  if ((r = /^\/api\/jobs\/([A-Za-z0-9]{10})$/.exec(p)) && m === 'GET') {
    const j = jobs.get(r[1]);
    return j && (user.admin || j.owner === user.id) ? json(res, 200, jobView(j)) : json(res, 404, { error: 'no such job' });
  }
  if ((r = /^\/api\/jobs\/([A-Za-z0-9]{10})\/stop$/.exec(p)) && m === 'POST') {
    const j = jobs.get(r[1]);
    if (!mine(user, j)) return json(res, 404, { error: 'no such job' });
    return stopJob(j) ? json(res, 200, { ok: true }) : json(res, 409, { error: j.kind === 'render' ? 'that export has already ended' : 'only exports can be stopped' });
  }
  if ((r = /^\/api\/clips\/([A-Za-z0-9]{12})(\.mp4|\.jpg)?$/.exec(p))) {
    const c = store.getClip(r[1]);
    if (!mine(user, c)) return json(res, 404, { error: 'no such clip' });
    if (r[2] && m === 'GET') return sendFile(req, res, store.clipFile(c.id, r[2].slice(1)), { 'Cache-Control': 'private, max-age=3600' }, { maxRange: MEDIA_PIECE });
    if (r[2]) return json(res, 405, { error: 'method not allowed' });
    if (m === 'GET') return json(res, 200, clipView(req, c));
    if (m === 'PATCH') {
      const b = await body(req), now = store.getClip(c.id);
      if (!now) return json(res, 404, { error: 'no such clip' });
      if (typeof b.title === 'string') now.title = cleanTitle(b.title);
      store.saveClip(now); return json(res, 200, clipView(req, now));
    }
    if (m === 'DELETE') {
      store.deleteClip(c.id); store.forgetUsage();
      const s = c.sourceId && store.getSource(c.sourceId);
      if (s) { s.exports = (s.exports || []).filter((x) => x.clipId !== c.id); store.saveSource(s); }
      return json(res, 200, { ok: true });
    }
  }

  if ((r = /^\/api\/sources\/([A-Za-z0-9]{16})(?:\/(.*))?$/.exec(p))) {
    const s = store.getSource(r[1]);
    if (!mine(user, s)) return json(res, 404, { error: 'no such upload' });
    const sub = r[2] || '';
    const srcFile = path.join(store.sourceDir(s.id), s.file);
    if (sub === '' && m === 'GET') return json(res, 200, sourceView(req, s));
    if (sub === '' && m === 'PATCH') {
      const b = await body(req), now = store.getSource(s.id);   // as it is now: an export may have finished while the body arrived
      if (!now) return json(res, 404, { error: 'no such upload' });
      try { if (b.edit) now.edit = cleanEdit(now.info, b.edit); } catch (e) { return sendErr(res, e); }
      if (typeof b.name === 'string' && b.name.trim()) now.name = cleanTitle(b.name);
      store.saveSource(now); return json(res, 200, sourceView(req, now));
    }
    if (sub === '' && m === 'DELETE') {
      if ([...jobs.values()].some((j) => j.sid === s.id && j.state === 'running')) return json(res, 409, { error: 'a job for this upload is running' });
      for (const { queue } of [exportLane, editorLane]) for (let i = queue.length - 1; i >= 0; i--) if (queue[i].sid === s.id) { jobs.delete(queue[i].id); fs.rmSync(path.join(store.TMP, `${queue[i].clipId}.device.mp4`), { force: true }); queue.splice(i, 1); }
      store.deleteSource(s.id); store.forgetUsage();
      return json(res, 200, { ok: true });
    }
    const xm = /^exports\/([A-Za-z0-9]{12})$/.exec(sub);
    if (xm && m === 'DELETE') {
      const x = (s.exports || []).find((y) => y.clipId === xm[1]);
      if (!x) return json(res, 404, { error: 'no such export' });
      if (x.state === 'queued' || x.state === 'running') return json(res, 409, { error: 'that export is still running' });
      if (x.state === 'done') store.deleteClip(x.clipId);
      s.exports = s.exports.filter((y) => y.clipId !== xm[1]); store.saveSource(s);
      return json(res, 200, { ok: true });
    }
    if (sub === 'leveled' && m === 'POST') {
      const b = await body(req), a = s.info.audio[Number(b.n)];
      if (!a || !(b.level in LEVELING)) return json(res, 400, { error: 'bad track or leveling' });
      const name = `audio-${a.n}-${b.level}.m4a`, out = path.join(store.sourceDir(s.id), name);
      try { await once(`${s.id}/${name}`, () => (fs.existsSync(out) ? null : sideFfmpeg(() => makeLeveledPreview(srcFile, a.stream ?? a.n, b.level, out)))); }
      catch (e) { return json(res, 500, { error: userError(e.message) }); }
      return json(res, 200, { url: `/api/sources/${s.id}/${name}`, peaks: `/api/sources/${s.id}/peaks-${a.n}-${b.level}.json` });
    }
    if (sub === 'loudness' && m === 'POST') {
      const b = await body(req);
      const want = (Array.isArray(b.tracks) ? b.tracks : []).filter((t) => s.info.audio[Number(t?.n)]);
      const cache = s.loudness || {};
      try {
        const out = [];
        for (const t of want) {
          const level = t.level in LEVELING ? t.level : 'off', key = `${Number(t.n)}:${level}`;
          if (!(key in cache)) {
            const v = await once(`${s.id}/loud/${key}`, () => sideFfmpeg(() => measureTrack(srcFile, s.info.audio[Number(t.n)].stream ?? Number(t.n), level)));
            cache[key] = Number.isFinite(v) ? v : null;
          }
          out.push({ n: Number(t.n), level, lufs: cache[key] });
        }
        const fresh = store.getSource(s.id); if (fresh) { fresh.loudness = { ...(fresh.loudness || {}), ...cache }; store.saveSource(fresh); }
        return json(res, 200, out);
      } catch (e) { return json(res, 500, { error: userError(e.message) }); }
    }
    if (sub === 'preview' && m === 'POST') {
      if (s.status !== 'ready') return json(res, 409, { error: 'this upload is still being prepared' });
      if (s.preview === 'needed' || s.preview === 'error') {
        s.preview = 'converting'; delete s.previewError; store.saveSource(s);
        previewJob(s);
      }
      return json(res, 200, sourceView(req, s));
    }
    if (sub === 'poster.jpg' && m === 'GET') {
      if (s.status !== 'ready' || posterFailures.has(s.id)) return json(res, 404, { error: 'no poster available' });
      const out = path.join(store.sourceDir(s.id), 'poster.jpg');
      try {
        await once(`${s.id}/poster`, () => (fs.existsSync(out) ? null : sideFfmpeg(() => makePoster(srcFile, Math.min(s.info.duration * 0.1, 5), out, s.info))));
      } catch (e) {
        posterFailures.add(s.id); fs.rmSync(out, { force: true });
        return json(res, 404, { error: 'no poster available' });
      }
      return sendFile(req, res, out, { 'Cache-Control': 'private, max-age=86400' });
    }
    if (sub === 'plan' && m === 'POST') {
      // deviceKbps: what a device should aim for (null: this recording has to be encoded on the server)
      // twin: an export of the very same clip that hasn't finished yet
      try { const edit = cleanEdit(s.info, await body(req)), pl = plan(s.info, edit); return json(res, 200, { ...pl, deviceKbps: deviceCan(s.info) ? hardwareKbps(pl) : null, twin: jobView(twin(s.id, edit)) || null }); } catch (e) { return sendErr(res, e); }
    }
    if (sub === 'export' && m === 'POST') {
      if (s.status !== 'ready') return json(res, 409, { error: 'this upload is still being prepared' });
      if (!user.admin && (store.usageByOwner(true)[user.id] || 0) >= user.quota) return json(res, 413, { error: 'you are at your storage limit; delete old recordings or clips, or ask the admin for more space' });
      const free = store.diskFree();
      if (free !== null && free < config.minFreeBytes) return json(res, 507, { error: 'not enough disk space on the server' });
      if (!user.admin && activeJobsOf(user.id) >= config.maxJobsPerUser) return json(res, 429, { error: `you already have ${config.maxJobsPerUser} exports waiting; wait for one to finish` });
      let edit, upload = null;
      try {
        const b = await body(req);
        if (b.upload !== undefined) {   // the picture, already encoded by the visitor's device
          upload = store.UPLOAD_ID.test(String(b.upload)) ? uploads.getUpload(String(b.upload)) : null;
          if (!upload || upload.owner !== user.id) return json(res, 404, { error: 'no such upload' });
          if (upload.received !== upload.size) return json(res, 409, { error: `only ${upload.received} of ${upload.size} bytes arrived` });
        }
        edit = cleanEdit(s.info, { ...b, device: !!upload }); plan(s.info, edit);
        const other = !b.again && twin(s.id, edit);
        if (other) return json(res, 409, { error: 'this clip is already being made', twin: jobView(other) });
        if (b.deviceError) console.warn(`the visitor's device could not make a clip of ${s.id}: ${String(b.deviceError).replace(/[\u0000-\u001f]/g, ' ').slice(0, 300)}`);
      } catch (e) { return sendErr(res, e); }
      try { return json(res, 202, jobView(exportJob(s, edit, upload))); } catch (e) { return sendErr(res, e); }
    }
    // the recording as uploaded, in pieces: read by a browser that encodes the clip itself
    if (sub === 'recording' && m === 'GET') return sendFile(req, res, srcFile, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' }, { maxRange: MEDIA_PIECE });
    if (m === 'GET') {
      const f = /^(preview\.mp4|audio-\d+(?:-(?:light|strong))?\.m4a|peaks-\d+(?:-(?:light|strong))?\.json)$/.exec(sub);
      if (f) return sendFile(req, res, path.join(store.sourceDir(s.id), f[1]), { 'Cache-Control': 'private, max-age=86400' }, { maxRange: MEDIA_PIECE });
      // the recording itself, for browsers that can play it while the preview is converted
      if (sub === 'original.mp4' && s.directFile && s.preview !== 'ready') return sendFile(req, res, path.join(store.sourceDir(s.id), s.directFile), { 'Content-Type': 'video/mp4', 'Cache-Control': 'private, max-age=86400' }, { maxRange: MEDIA_PIECE });
    }
  }

  // ---- user management (admin only) ----
  if (p === '/api/users' || p.startsWith('/api/users/')) {
    if (!user.admin) return json(res, 403, { error: 'admin only' });
    const usage = store.usageByOwner(true);
    const counts = {};
    for (const s of store.listSources()) (counts[s.owner] ||= { uploads: 0, clips: 0 }).uploads++;
    for (const c of store.listClips()) (counts[c.owner] ||= { uploads: 0, clips: 0 }).clips++;
    const view = (u) => ({ ...u, used: usage[u.id] || 0, ...(counts[u.id] || { uploads: 0, clips: 0 }) });
    if (p === '/api/users' && m === 'GET') {
      return json(res, 200, { admin: { id: 'admin', name: auth.userName('admin'), used: usage.admin || 0, ...(counts.admin || { uploads: 0, clips: 0 }) },
        users: auth.listUsers().map(view), defaultQuotaGB: config.defaultQuotaBytes / 1e9 });
    }
    if (p === '/api/users' && m === 'POST') {
      try { const r2 = await auth.createUser(await body(req)); return json(res, 201, { user: view(r2.user), password: r2.password }); }
      catch (e) { return sendErr(res, e); }
    }
    const um = /^\/api\/users\/([A-Za-z0-9]{10})$/.exec(p);
    if (um && m === 'PATCH') {
      try { const r2 = await auth.updateUser(um[1], await body(req)); return json(res, 200, { user: view(r2.user), password: r2.password }); }
      catch (e) { return sendErr(res, e); }
    }
    if (um && m === 'DELETE') {
      const alsoData = url.searchParams.get('data') === 'delete';
      if (!auth.deleteUser(um[1])) return json(res, 404, { error: 'no such user' });
      if (alsoData) {
        for (const s of store.listSources()) if (s.owner === um[1]) store.deleteSource(s.id);
        for (const c of store.listClips()) if (c.owner === um[1]) store.deleteClip(c.id);
      } else {   // keep their clips online, owned by the admin from now on
        for (const s of store.listSources()) if (s.owner === um[1]) store.saveSource({ ...s, owner: 'admin' });
        for (const c of store.listClips()) if (c.owner === um[1]) store.saveClip({ ...c, owner: 'admin' });
      }
      store.forgetUsage();
      return json(res, 200, { ok: true });
    }
  }
  return json(res, 404, { error: 'not found' });
}

// runs fn once per key at a time; concurrent callers share the promise
const inflight = new Map();
function once(key, fn) {
  if (!inflight.has(key)) inflight.set(key, Promise.resolve().then(fn).finally(() => inflight.delete(key)));
  return inflight.get(key);
}
