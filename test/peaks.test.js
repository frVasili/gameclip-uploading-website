// node --test test/peaks.test.js  (pure logic; no ffmpeg needed): streamed waveform peaks, hash, atomic peaks file
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { PeakMeter, peaksFrom, writePeaksFile } from '../server/peaks.js';

// Copy of the old writePeaks maths, into an aligned buffer so odd input byteOffsets still work.
function refPeaks(chunks) {
  const joined = Buffer.concat(chunks);
  const pcm = Buffer.alloc(joined.length);
  joined.copy(pcm);
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const per = 80, peaks = new Array(Math.ceil(samples.length / per));
  for (let i = 0; i < peaks.length; i++) {
    let max = 0;
    for (let j = i * per, e = Math.min(samples.length, j + per); j < e; j++) {
      const v = Math.abs(samples[j]);
      if (v > max) max = v;
    }
    peaks[i] = Math.round(Math.sqrt(max / 32768) * 255);   // sqrt so quiet audio is still visible
  }
  return peaks;
}

const sha256 = (chunks) => {
  const h = crypto.createHash('sha256');
  for (const c of chunks) h.update(c);
  return h.digest('hex');
};

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
}

function randomBytes(rand, n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = rand() & 255;
  return b;
}

function oddChunk(bytes) {
  const holder = Buffer.alloc(bytes.length + 1);
  bytes.copy(holder, 1);
  return holder.subarray(1);
}

test('PeakMeter matches the old writePeaks maths over random odd chunking', () => {
  for (let seed = 1; seed <= 48; seed++) {
    const rand = rng(seed);
    const total = seed % 6 === 0 ? 0 : seed % 9 === 0 ? 1 + (rand() % 500) : 1 + (rand() % 24000);
    const data = randomBytes(rand, total);
    const chunks = [];
    for (let at = 0; at < data.length;) {
      if (rand() % 7 === 0) chunks.push(Buffer.alloc(0));
      const len = seed % 9 === 0 ? 1 : 1 + (rand() % 700);   // 1-byte chunks make groups span many pushes
      const end = Math.min(data.length, at + len);
      let c = data.subarray(at, end);
      if (seed % 2 === 0) c = oddChunk(c);
      chunks.push(c);
      at = end;
    }
    const meter = new PeakMeter();
    for (const c of chunks) meter.push(c);
    const got = meter.finish();
    assert.ok(Array.isArray(got.peaks));
    assert.deepEqual(got.peaks, refPeaks(chunks), `peaks seed ${seed}`);
    assert.equal(got.hash, sha256(chunks), `hash seed ${seed}`);
  }
});

test('PeakMeter: empty input, one byte, -32768 samples', () => {
  const empty = new PeakMeter().finish();
  assert.deepEqual(empty, { peaks: [], hash: crypto.createHash('sha256').digest('hex') });

  const one = new PeakMeter();
  one.push(Buffer.from([0x7f]));
  const r1 = one.finish();
  assert.deepEqual(r1.peaks, []);
  assert.equal(r1.hash, sha256([Buffer.from([0x7f])]));

  const loud = Buffer.alloc(80 * 2);
  for (let i = 0; i < 80; i++) loud.writeInt16LE(-32768, i * 2);
  const m = new PeakMeter();
  for (let i = 0; i < loud.length; i += 3) m.push(loud.subarray(i, Math.min(loud.length, i + 3)));
  assert.deepEqual(m.finish().peaks, [255]);

  const single = new PeakMeter();
  single.push(Buffer.from([0x00, 0x80]));   // one -32768 sample, partial group
  assert.deepEqual(single.finish().peaks, [255]);
});

test('PeakMeter and peaksFrom handle odd byteOffset buffers', async () => {
  const data = Buffer.from(Array.from({ length: 401 }, (_, i) => (i * 53 + 7) & 255));
  const holder = Buffer.alloc(data.length + 1);
  data.copy(holder, 1);
  const odd = holder.subarray(1);
  assert.equal(odd.byteOffset % 2, 1);
  const m = new PeakMeter();
  for (let i = 0; i < odd.length; i += 7) m.push(odd.subarray(i, i + 7));
  const got = m.finish();
  assert.deepEqual(got.peaks, refPeaks([data]));
  assert.equal(got.hash, sha256([data]));

  const viaStream = await peaksFrom(Readable.from([odd.subarray(0, 13), odd.subarray(13)]));
  assert.deepEqual(viaStream, { peaks: refPeaks([data]), hash: sha256([data]) });
});

test('peaksFrom rejects on stream errors', async () => {
  let n = 0;
  const bad = new Readable({
    read() {
      if (n++ < 5) this.push(Buffer.alloc(32768, n));
      else this.destroy(new Error('read failed'));
    },
  });
  await assert.rejects(peaksFrom(bad), /read failed/);
});

test('writePeaksFile writes the same JSON by rename and leaves no temporary file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-peaks-'));
  try {
    const file = path.join(dir, 'peaks-0.json'), peaks = [0, 1, 12, 255];
    await writePeaksFile(file, peaks);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ rate: 100, peaks }));
    assert.deepEqual(fs.readdirSync(dir), ['peaks-0.json']);
    await writePeaksFile(file, [42]);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ rate: 100, peaks: [42] }));
    assert.deepEqual(fs.readdirSync(dir), ['peaks-0.json']);
    const blocked = path.join(dir, 'blocked');
    fs.mkdirSync(blocked);
    await assert.rejects(writePeaksFile(blocked, [1]));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked', 'peaks-0.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('peaksFrom feeds 40 MB without blocking the event loop for 100 ms', async () => {
  const CHUNK = 64 * 1024, TOTAL = 40 * 1024 * 1024;
  const chunk = Buffer.alloc(CHUNK, 0x33);
  const stream = () => {
    let sent = 0;
    return new Readable({
      read() {
        if (sent < TOTAL) { this.push(chunk); sent += CHUNK; }
        else this.push(null);
      },
    });
  };
  const runOnce = async () => {
    const readable = stream();
    let last = performance.now(), worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      if (now - last > worst) worst = now - last;
      last = now;
    }, 5);
    try {
      const r = await peaksFrom(readable);
      const now = performance.now();
      if (now - last > worst) worst = now - last;
      assert.equal(r.peaks.length, TOTAL / 2 / 80);
      assert.equal(r.hash.length, 64);
    } finally {
      clearInterval(timer);
    }
    return worst;
  };
  let best = Infinity;
  for (let attempt = 0; attempt < 3; attempt++) {
    const worst = await runOnce();
    if (worst < best) best = worst;
    if (best < 100) break;
  }
  assert.ok(best < 100, `event loop blocked for ${best.toFixed(1)} ms`);
});
