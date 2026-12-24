// npm test (needs ffmpeg): exports across a restart, an ffmpeg that is killed or hangs, and answers that got lost. Each test has its own server, three at a time.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const opts = { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && 'needs ffmpeg', timeout: 120e3 };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-jobs-'));
const servers = new Set();
after(() => { for (const s of servers) s.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 60e3) { for (const t = Date.now(); Date.now() - t < ms; await sleep(60)) { const r = await fn(); if (r) return r; } throw new Error(`waited too long: ${what}`); }
const video = path.join(root, 'v.mp4');
if (!opts.skip) spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=30:duration=16', '-f', 'lavfi', '-i', 'sine=duration=16', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'aac', video]);
const DATA = opts.skip ? null : fs.readFileSync(video);

async function boot(name, env = {}) {
  const dir = path.join(root, name), port = 20000 + Math.floor(Math.random() * 40000), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', ADMIN_PASSWORD: 'jobs-test-password', UPLOAD_CHUNK_MB: '64', ENCODE_THREADS: '1', MIN_FREE_GB: '0', ACCESS_LOG: 'false', ...env } });
  servers.add(child);
  const c = { dir, port, child, log: '', cookie: '' };
  for (const o of [child.stdout, child.stderr]) o.on('data', (d) => { c.log += d; });
  const ended = new Promise((r) => child.on('exit', r));
  c.end = (signal) => { child.kill(signal); return ended; };
  c.api = async (p, method = 'GET', body = undefined) => {
    const res = await fetch(base + p, { method, headers: { 'X-Clips': '1', Cookie: c.cookie }, body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) c.cookie = sc.split(';')[0];
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json };
  };
  await until('the server', () => fetch(`${base}/healthz`).then((r) => r.ok, () => false));
  await c.api('/api/login', 'POST', { name: 'admin', password: 'jobs-test-password' });
  c.sent = async (data = DATA) => { const u = (await c.api('/api/uploads', 'POST', { name: 'v.mp4', size: data.length })).json; assert.equal((await c.api(`/api/uploads/${u.id}?offset=0`, 'PUT', data)).status, 200); return u.id; };
  c.recording = async () => { const s = (await c.api(`/api/uploads/${await c.sent()}/complete`, 'POST')).json; await until('preparing', async () => (await c.source(s.id)).status === 'ready'); return s.id; };
  c.source = async (sid) => (await c.api(`/api/sources/${sid}`)).json;
  c.make = async (sid, more = {}) => (await c.api(`/api/sources/${sid}/export`, 'POST', { start: 0, end: 16, preset: 'original', ...more })).json;
  c.job = async (id) => (await c.api(`/api/jobs/${id}`)).json;
  c.ended = (id) => until('the export', async () => { const j = await c.job(id); return ['done', 'error', 'stopped'].includes(j.state) && j; });
  c.meta = (sid) => JSON.parse(fs.readFileSync(path.join(dir, 'sources', sid, 'meta.json'), 'utf8'));
  // the ffmpeg processes this server started, as /proc shows them (Linux; elsewhere pgrep)
  c.ffmpegs = () => spawnSync('pgrep', ['-f', `^ffmpeg.*${dir}`]).stdout.toString().split('\n').filter(Boolean).map(Number);
  c.encoding = (id) => until('ffmpeg', async () => (await c.job(id)).progress > 0 && c.ffmpegs().length);
  return c;
}

describe('jobs', { concurrency: 3 }, () => {
for (const signal of ['SIGTERM', 'SIGKILL']) test(`exports go on after a restart (${signal}), under the same job ids; a stopped one does not`, opts, async () => {
  const name = `restart-${signal}`;
  let c = await boot(name);
  const sid = await c.recording();
  const a = await c.make(sid), b = await c.make(sid, { end: 3, title: 'second' }), stopped = await c.make(sid, { end: 4 });
  await c.encoding(a.id);
  assert.equal((await c.api(`/api/jobs/${stopped.id}/stop`, 'POST')).status, 200);
  assert.equal((await c.source(sid)).exports[0].job, undefined, 'the internal record is not shown');
  fs.writeFileSync(path.join(c.dir, 'tmp', 'v-AAAAbbbbCCCC.mp4'), 'left over'); fs.writeFileSync(path.join(c.dir, 'tmp', 'mine.txt'), 'not ours');
  await c.end(signal);
  await until('no ffmpeg left behind', () => signal === 'SIGKILL' ? (c.ffmpegs().forEach((p) => process.kill(p, 'SIGKILL')), true) : !c.ffmpegs().length, 2000);
  c = await boot(name);
  assert.deepEqual((await c.source(sid)).exports.map((x) => x.clipId), [b.clipId, a.clipId]);
  for (const j of [a, b]) assert.equal((await c.ended(j.id)).state, 'done');
  assert.equal((await c.api('/api/clips')).json.length, 2);
  assert.equal((await c.api(`/api/clips/${b.clipId}`)).json.title, 'second');
  assert.ok(c.meta(sid).exports.every((x) => x.state === 'done' && !x.job));
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'tmp')), ['mine.txt'], 'only our own leftovers are removed');
  await c.end('SIGKILL');
});

test('stopping a running export counts at once: a restart in the same moment does not bring it back', opts, async () => {
  let c = await boot('stopped');
  const sid = await c.recording(), a = await c.make(sid);
  await c.encoding(a.id);
  const pids = c.ffmpegs(); for (const p of pids) process.kill(p, 'SIGSTOP');
  const answer = c.api(`/api/jobs/${a.id}/stop`, 'POST');
  assert.equal((await answer).status, 200);
  await c.end('SIGKILL');
  c = await boot('stopped');
  assert.deepEqual((await c.source(sid)).exports, []); assert.deepEqual(c.meta(sid).exports, []);
  await sleep(500);
  assert.deepEqual(c.ffmpegs(), []); assert.equal((await c.api('/api/clips')).json.length, 0);
  await c.end('SIGKILL');
});

test('an export that was running at every restart gives up after five; one from an older version fails as before', opts, async () => {
  let c = await boot('loop');
  const sid = await c.recording(), a = await c.make(sid);
  await c.encoding(a.id); await c.end('SIGTERM');
  const file = path.join(c.dir, 'sources', sid, 'meta.json'), m = c.meta(sid);
  m.exports[0].job.starts = 5; m.exports.push({ clipId: 'AAAAbbbbCCCC', created: 1, state: 'queued', title: '' });
  fs.writeFileSync(file, JSON.stringify(m));
  c = await boot('loop');
  assert.deepEqual((await c.source(sid)).exports.map((x) => [x.state, x.error]), Array(2).fill(['error', 'interrupted by a restart']));
  await c.end('SIGKILL');
});

test('a killed ffmpeg is tried once more; killed twice it fails with a plain reason; a stopped one is not retried', opts, async () => {
  const c = await boot('killed'), sid = await c.recording();
  const kill = async (id) => { await c.encoding(id); for (const p of c.ffmpegs()) try { process.kill(p, 'SIGKILL'); } catch { /* ended */ } };
  const a = await c.make(sid); await kill(a.id);
  assert.equal((await c.ended(a.id)).state, 'done'); assert.match(c.log, /trying once more/);
  const b = await c.make(sid); await kill(b.id);
  await until('waiting to try again', async () => (await c.job(b.id)).progress === 0); await kill(b.id);
  const j = await c.ended(b.id); assert.equal(j.state, 'error'); assert.match(j.error, /interrupted twice/); assert.doesNotMatch(j.error, /ffmpeg|SIG/);
  const d = await c.make(sid); await kill(d.id);
  await until('waiting to try again', async () => (await c.job(d.id)).progress === 0);
  assert.equal((await c.api(`/api/jobs/${d.id}/stop`, 'POST')).status, 200);
  assert.equal((await c.ended(d.id)).state, 'stopped'); await sleep(300); assert.deepEqual(c.ffmpegs(), []);
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'tmp')), []);
  await c.end('SIGKILL');
});

test('an ffmpeg that hangs is killed and tried once more', { ...opts, skip: opts.skip || (process.platform !== 'linux' && 'needs /proc') }, async () => {
  const c = await boot('hung', { JOB_STALL_SECONDS: '2' }), sid = await c.recording();
  const a = await c.make(sid);
  await c.encoding(a.id);
  for (const p of c.ffmpegs()) process.kill(p, 'SIGSTOP');
  assert.equal((await c.ended(a.id)).state, 'done'); assert.match(c.log, /hung: trying once more/);
  await c.end('SIGKILL');
});

test('LOSSLESS_CUT: a trimmed clip is copied, with the sound, and nothing from before the cut is left in it', opts, async () => {
  const c = await boot('copy', { LOSSLESS_CUT: 'true' }), sid = await c.recording();
  const a = await c.make(sid, { start: 3.1, end: 14 }), b = await c.make(sid, { start: 3.1, end: 14, resolution: '480' });
  assert.equal((await c.ended(a.id)).state, 'done'); assert.equal((await c.ended(b.id)).state, 'done');
  const clip = async (j) => (await c.api(`/api/clips/${j.clipId}`)).json;
  assert.equal((await clip(a)).copied, true); assert.equal((await clip(b)).copied, undefined, 'a smaller picture has to be encoded');
  const pr = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-ignore_editlist', '1', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets,duration', '-of', 'json', path.join(c.dir, 'clips', `${a.clipId}.mp4`)]).stdout).streams;
  const v = pr.find((x) => x.codec_type === 'video'), s = pr.find((x) => x.codec_type === 'audio');
  assert.ok(Number(v.nb_read_packets) <= 10.9 * 30 + 4, `${v.nb_read_packets} frames`); assert.ok(Math.abs(s.duration - v.duration) < 0.15);
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'tmp')), []);
  await c.end('SIGKILL');
});

test('finishing an upload twice, at once or later, gives the same recording', opts, async () => {
  const c = await boot('twice'), id = await c.sent();
  const done = () => c.api(`/api/uploads/${id}/complete`, 'POST');
  const all = [...await Promise.all([done(), done()]), await done()];
  assert.deepEqual(all.map((r) => r.status), [201, 201, 201]);
  assert.equal(new Set(all.map((r) => r.json.id)).size, 1);
  assert.equal(fs.readdirSync(path.join(c.dir, 'sources')).length, 1);
  await c.end('SIGKILL');
});

test('a slow rename does not undo what happened meanwhile', opts, async () => {
  const c = await boot('slow'), sid = await c.recording(), a = await c.make(sid, { end: 2 });
  const body = JSON.stringify({ name: 'renamed' });
  const req = http.request({ port: c.port, host: '127.0.0.1', path: `/api/sources/${sid}`, method: 'PATCH', headers: { 'X-Clips': '1', Cookie: c.cookie, 'Content-Length': body.length } });
  const answered = new Promise((r) => req.on('response', (x) => { x.resume(); x.on('end', r); }));
  req.write(body.slice(0, 5));
  await c.ended(a.id);
  req.end(body.slice(5)); await answered;
  const s = await c.source(sid); assert.equal(s.name, 'renamed'); assert.equal(s.exports[0].state, 'done');
  await c.end('SIGKILL');
});
});
