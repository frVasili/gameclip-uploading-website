// npm test: a damaged account file, a changed admin password, and a shutdown in the middle of an upload
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-safety-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.DATA_DIR = path.join(dir, 'unit');
process.env.ADMIN_PASSWORD = 'unit-test-password';
const FILE = path.join(process.env.DATA_DIR, 'auth.json');
let n = 0;
const start = () => import(`../server/auth.js?start=${++n}`);   // a new module instance = a restart
const req = (cookie = '') => ({ headers: { cookie }, socket: { remoteAddress: '127.0.0.1' } });
async function signIn(auth, name, password) {
  let cookie = '';
  const r = await auth.login(req(), { setHeader: (_, v) => { cookie = v.split(';')[0]; } }, name, password);
  assert.equal(r.ok, true);
  return cookie;
}

test('a damaged auth.json never loses the accounts: the copy is used and the damaged file kept', async () => {
  let auth = await start();
  await auth.createUser({ name: 'Alex', password: 'alex-password' });
  fs.writeFileSync(FILE, fs.readFileSync(FILE).subarray(0, 60));
  auth = await start();
  assert.deepEqual(auth.listUsers().map((u) => u.name), ['Alex']);
  await signIn(auth, 'alex', 'alex-password');
  assert.equal(JSON.parse(fs.readFileSync(FILE, 'utf8')).users.length, 1);
  assert.equal(fs.readdirSync(process.env.DATA_DIR).filter((f) => f.startsWith('auth.json.damaged-')).length, 1);
  assert.equal(fs.statSync(`${FILE}.bak`).mode & 0o777, 0o600);
});

test('without a usable copy the server refuses to start instead of forgetting everyone', async () => {
  const good = fs.readFileSync(FILE);
  fs.rmSync(`${FILE}.bak`); fs.writeFileSync(FILE, '');
  await assert.rejects(start(), /auth\.json/);
  assert.equal(fs.readFileSync(FILE, 'utf8'), '', 'left as it was');
  fs.writeFileSync(FILE, good);
});

test('changing the admin password signs the admin out everywhere, and nobody else', async () => {
  let auth = await start();
  const admin = await signIn(auth, 'Admin', 'unit-test-password'), alex = await signIn(auth, 'Alex', 'alex-password');
  auth = await start();
  assert.equal(auth.currentUser(req(admin)).id, 'admin', 'the same password: still signed in');
  const db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.ok(!JSON.stringify(db).includes('unit-test-password'));
  db.adminHash = db.users[0].hash;   // as if the last start had another password
  fs.writeFileSync(FILE, JSON.stringify(db));
  auth = await start();
  assert.equal(auth.currentUser(req(admin)), null);
  assert.equal(auth.currentUser(req(alex)).name, 'Alex');
});

test('a shutdown lets a piece that is arriving finish, refuses new ones, then exits', async () => {
  const data = path.join(dir, 'e2e'), port = 20000 + Math.floor(Math.random() * 20000), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server/index.js'], { stdio: 'ignore',
    env: { ...process.env, DATA_DIR: data, PORT: String(port), HOST: '127.0.0.1', UPLOAD_CHUNK_MB: '1', MIN_FREE_GB: '0' } });
  const exited = new Promise((r) => server.on('exit', r));
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 100)); }
    const headers = { 'X-Clips': '1', 'Content-Type': 'application/json' };
    const l = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ name: 'admin', password: 'unit-test-password' }) });
    headers.Cookie = l.headers.get('set-cookie').split(';')[0];
    const u = await (await fetch(`${base}/api/uploads`, { method: 'POST', headers, body: JSON.stringify({ name: 'a.mp4', size: 1000 }) })).json();
    const put = http.request(`${base}/api/uploads/${u.id}?offset=0`, { method: 'PUT', headers: { ...headers, 'Content-Length': 1000 } });
    const answer = new Promise((r, j) => { put.on('response', (x) => { x.resume(); r(x); }); put.on('error', j); });
    put.write(Buffer.alloc(400));
    await new Promise((r) => setTimeout(r, 300));
    server.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await assert.rejects(fetch(`${base}/healthz`, { headers: { Connection: 'close' } }), 'no new connections');
    put.end(Buffer.alloc(600));
    const res = await answer;
    assert.equal(res.statusCode, 200); assert.equal(res.headers.connection, 'close');
    assert.equal(await exited, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'uploads', `${u.id}.json`), 'utf8')).received, 1000);
  } finally { server.kill('SIGKILL'); }
});
