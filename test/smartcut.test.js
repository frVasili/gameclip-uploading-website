// Smart cutting: avcC/MP4 box helpers, keyframe/safety checks, and end-to-end cuts of generated H.264 sources.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAvcC, buildAvcC, spsId, ppsIds, readAvcC, replaceAvcC, findCut, smartCut, verifyCut } from '../server/smartcut.js';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;
const SAFE = ['-protocol_whitelist', 'file,pipe', '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,asf'];
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'clips-smartcut-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// nice -n 19: shared machine; tests run one ffmpeg at a time.
function run(bin, args, input = null) {
  return new Promise((resolve, reject) => {
    const child = spawn('nice', ['-n', '19', bin, ...args], { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err.push(d); if (err.length > 40) err.shift(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const stderr = Buffer.concat(err).toString();
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${path.basename(bin)} exited ${code}: ${stderr.trim().split('\n').slice(-4).join(' | ')}`));
    });
    if (input) child.stdin.end(input);
  });
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ueBits = (v) => { const b = (v + 1).toString(2); return '0'.repeat(b.length - 1) + b; };
const bitBytes = (bits) => {
  const padded = bits + '1'.repeat((8 - (bits.length % 8)) % 8);
  const out = Buffer.alloc(padded.length / 8);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 8, i * 8 + 8), 2);
  return out;
};
const spsNal = (id, profile = 100, compat = 0, level = 31) => Buffer.concat([Buffer.from([0x67, profile, compat, level]),
  bitBytes(ueBits(id))]);
const ppsNal = (id, sps) => Buffer.concat([Buffer.from([0x68]), bitBytes(ueBits(id) + ueBits(sps))]);

function handAvcC({ profile = 100, compat = 0, level = 31, lengthSize = 4, sps = [spsNal(0)], pps = [ppsNal(0, 0)],
  ext = profile >= 100 ? Buffer.from([0xfd, 0xf8, 0xf8, 0]) : Buffer.alloc(0) } = {}) {
  const parts = [Buffer.from([1, profile, compat, level, 0xfc | (lengthSize - 1), 0xe0 | sps.length])];
  for (const s of sps) parts.push(u16(s.length), s);
  parts.push(Buffer.from([pps.length]));
  for (const p of pps) parts.push(u16(p.length), p);
  if (ext.length) parts.push(ext);
  return Buffer.concat(parts);
}

function box(type, payload, large = false) {
  const header = large ? 16 : 8;
  const out = Buffer.alloc(header + payload.length);
  if (large) { out.writeUInt32BE(1, 0); out.writeBigUInt64BE(BigInt(out.length), 8); }
  else out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, 'latin1');
  payload.copy(out, header);
  return out;
}

function fakeMp4({ payload, moovLarge = false, mdatLarge = false, avcCLarge = false, moovFirst = false,
  sample = 'avc1', avcCType = 'avcC', samplePayload = null } = {}) {
  const avcC = box(avcCType, payload, avcCLarge);
  const avc1 = box(sample, samplePayload || Buffer.concat([Buffer.alloc(78), avcC]));
  const stsd = box('stsd', Buffer.concat([Buffer.alloc(4), u32(1), avc1]));
  const stbl = box('stbl', stsd), minf = box('minf', stbl), mdia = box('mdia', minf);
  const trak = box('trak', mdia), moov = box('moov', trak, moovLarge);
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1'));
  const mdat = box('mdat', Buffer.alloc(256, 0xab), mdatLarge);
  return moovFirst ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, mdat, moov]);
}

function topSizes(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    let size = buf.readUInt32BE(off), header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); header = 16; }
    if (size < header || off + size > buf.length) throw new Error('bad test file');
    out.push({ type: buf.toString('latin1', off + 4, off + 8), size, header, off });
    off += size;
  }
  return out;
}

test('parseAvcC/buildAvcC: High and non-High records round-trip; malformed and truncated buffers throw', () => {
  const s = spsNal(1), p = ppsNal(1, 1);
  const high = handAvcC({ sps: [spsNal(0), s], pps: [ppsNal(0, 0), p] });
  const parsed = parseAvcC(high);
  assert.equal(parsed.profile, 100); assert.equal(parsed.compat, 0); assert.equal(parsed.level, 31);
  assert.equal(parsed.lengthSize, 4); assert.equal(parsed.sps.length, 2); assert.equal(parsed.pps.length, 2);
  assert.deepEqual(parsed.sps[0], spsNal(0)); assert.deepEqual(parsed.pps[1], p);
  assert.deepEqual(parsed.ext, Buffer.from([0xfd, 0xf8, 0xf8, 0]));
  const rebuilt = buildAvcC(parsed);
  assert.deepEqual(parseAvcC(rebuilt), parsed);
  const positional = buildAvcC(100, 0, 31, 4, [spsNal(0), s], [ppsNal(0, 0), p], Buffer.from([0xfd, 0xf8, 0xf8, 0]));
  assert.deepEqual(positional, rebuilt);
  assert.deepEqual(parseAvcC(buildAvcC({ profile: 100, sps: [s], pps: [ppsNal(1, 1)] })).ext, Buffer.from([0xfd, 0xf8, 0xf8, 0]));

  const base = handAvcC({ profile: 66, compat: 0xc0, level: 30, lengthSize: 2, sps: [spsNal(0, 66, 0xc0, 30)],
    pps: [ppsNal(0, 0)] });
  const pb = parseAvcC(base);
  assert.equal(pb.profile, 66); assert.equal(pb.compat, 0xc0); assert.equal(pb.lengthSize, 2);
  assert.equal(pb.ext.length, 0);
  assert.deepEqual(buildAvcC(pb), base);

  for (let i = 0; i < high.length; i++) assert.throws(() => parseAvcC(high.subarray(0, i)), /malformed avcC/);
  for (let i = 0; i < base.length; i++) assert.throws(() => parseAvcC(base.subarray(0, i)), /malformed avcC/);
  const bad = [
    Buffer.concat([high, Buffer.from([0])]),
    Buffer.from(high).fill(2, 0, 1),
    Buffer.from(high).fill(0, 4, 5),
    Buffer.from([1, 100, 0, 31, 0xff, 0x21, 0, 5, 0x67]),
    Buffer.from([1, 100, 0, 31, 0xff, 0xe1, 0, 5, 0x68, 1, 2, 3, 4, 5, 0]),
    Buffer.from([1, 100, 0, 31, 0xff, 0xe1, 0, 1, 0x67, 1, 0, 1, 0x68, 0xfd, 0xf8]),
    Buffer.from([1, 100, 0, 31, 0xff, 0xe1, 0, 1, 0x67, 1, 0, 1, 0x68, 0xfd, 0xf8, 0xf8, 1, 0, 5, 0x67]),
  ];
  for (const b of bad) assert.throws(() => parseAvcC(b), /malformed avcC/);
  assert.throws(() => parseAvcC('not a buffer'));
  assert.throws(() => buildAvcC({ profile: 100, lengthSize: 0, sps: [s], pps: [p] }));
  assert.throws(() => buildAvcC({ profile: 100, lengthSize: 5, sps: [s], pps: [p] }));
  assert.throws(() => buildAvcC({ profile: 66, sps: [s], pps: [p], ext: Buffer.from([0xfd, 0xf8, 0xf8, 0]) }));
  assert.throws(() => buildAvcC({ profile: 100, sps: Array(32).fill(s), pps: [p] }));
  assert.throws(() => buildAvcC({ profile: 100, sps: [p], pps: [p] }));
});

test('spsId and ppsIds: Exp-Golomb ids, emulation-prevention bytes, malformed NALs', () => {
  for (const id of [0, 1, 2, 7, 15, 31]) assert.equal(spsId(spsNal(id)), id);
  for (const [pid, sid] of [[0, 0], [1, 0], [2, 5], [31, 31], [7, 12]]) {
    assert.deepEqual(ppsIds(ppsNal(pid, sid)), [pid, sid]);
  }
  const epb = Buffer.from([0x67, 0x64, 0x00, 0x1f, 0x80, 0x00, 0x00, 0x03, 0x00]);
  assert.equal(spsId(epb), 0);
  assert.throws(() => spsId(Buffer.alloc(0)));
  assert.throws(() => spsId(ppsNal(0, 0)));
  assert.throws(() => spsId(Buffer.from([0x67, 0x64, 0x00, 0x1f])));
  assert.throws(() => spsId(Buffer.from([0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 0, 0])));
  assert.throws(() => ppsIds(Buffer.alloc(0)));
  assert.throws(() => ppsIds(spsNal(0)));
  assert.throws(() => ppsIds(Buffer.from([0x68])));
  assert.throws(() => ppsIds(Buffer.from([0x68, 0, 0, 0])));
});

test('readAvcC and replaceAvcC: boxes including 64-bit sizes, growth/shrink, malformed files', () => {
  const dir = path.join(root, 'unit-mp4');
  fs.mkdirSync(dir, { recursive: true });
  const oldPayload = buildAvcC({ profile: 100, compat: 0, level: 31, sps: [spsNal(0)], pps: [ppsNal(0, 0)] });
  const newPayload = buildAvcC({ profile: 100, compat: 0, level: 31, sps: [spsNal(1), spsNal(0)],
    pps: [ppsNal(1, 1), ppsNal(0, 0)] });
  for (const opts of [{}, { mdatLarge: true }, { moovLarge: true, avcCLarge: true }, { sample: 'avc3', avcCLarge: true }]) {
    const file = path.join(dir, `in-${Object.keys(opts).join('-') || 'plain'}.mp4`);
    const original = fakeMp4({ payload: oldPayload, ...opts });
    fs.writeFileSync(file, original);
    assert.deepEqual(readAvcC(file), oldPayload);
    replaceAvcC(file, newPayload);
    let data = fs.readFileSync(file);
    assert.deepEqual(readAvcC(file), newPayload);
    assert.equal(data.length, original.length + newPayload.length - oldPayload.length);
    const sizes = topSizes(data);
    assert.equal(sizes.at(-1).type, 'moov');
    assert.equal(sizes.at(-1).off + sizes.at(-1).size, data.length);
    assert.ok(data.subarray(0, sizes.at(-1).off).equals(original.subarray(0, sizes.at(-1).off)), 'mdat untouched');
    replaceAvcC(file, oldPayload);
    data = fs.readFileSync(file);
    assert.equal(data.length, original.length);
    assert.deepEqual(readAvcC(file), oldPayload);
  }
  const file = path.join(dir, 'bad.mp4');
  for (const [name, bytes] of [
    ['empty', Buffer.alloc(0)],
    ['truncated-header', Buffer.from([0, 0, 0, 8, 0x66])],
    ['bad-box-size', Buffer.from([0, 0, 0, 4, 0x66, 0x74, 0x79, 0x70])],
    ['no-moov', box('ftyp', Buffer.from('isom'))],
    ['no-avcC', fakeMp4({ payload: oldPayload, avcCType: 'xxxx' })],
    ['bad-avcC-payload', fakeMp4({ payload: Buffer.from([1, 100]) })],
    ['short-avc1', fakeMp4({ payload: oldPayload, samplePayload: Buffer.alloc(10) })],
  ]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => readAvcC(file), /malformed MP4|malformed avcC/, name);
  }
  const full = fakeMp4({ payload: oldPayload });
  for (const cut of [1, 7, 9, full.length - 1, full.length - 8]) {
    fs.writeFileSync(file, full.subarray(0, cut));
    assert.throws(() => readAvcC(file), /malformed MP4|malformed avcC/);
  }
  fs.writeFileSync(file, fakeMp4({ payload: oldPayload, moovFirst: true }));
  assert.deepEqual(readAvcC(file), oldPayload);
  assert.throws(() => replaceAvcC(file, newPayload), /last box/);
  fs.writeFileSync(file, full);
  assert.throws(() => replaceAvcC(file, Buffer.from([1, 100])), /malformed avcC/);
});

function packetsJson(packets) { return Buffer.from(JSON.stringify({ packets })); }
const pkt = (pts, key = false) => ({ pts_time: pts === null ? 'N/A' : String(pts), flags: key ? 'K__' : '___' });

test('findCut: keyframe selection, copyAll, end limit, open GOP and missing timestamps', async () => {
  assert.equal(FFPROBE, process.env.FFPROBE || 'ffprobe');
  const calls = [];
  const fake = (packets, expect) => {
    const r = async (bin, args) => {
      calls.push({ bin, args });
      assert.equal(bin, FFPROBE);
      const at = args.indexOf('-read_intervals');
      assert.ok(at >= 0);
      const iv = args[at + 1];
      assert.match(iv, /^\d+\.\d{6}%\+15$/);
      if (expect) expect(iv, args);
      return packetsJson(packets);
    };
    return r;
  };
  const mid = [pkt(0, true), pkt(1), pkt(1.5), pkt(1.966667), pkt(2, true), pkt(2.1), pkt(4, true)];
  assert.deepEqual(await findCut('x.mp4', 1, 4.5, 30, fake(mid, (iv) => {
    assert.equal(iv, '0.983333%+15');
  })), { key: 2, copyAll: false });
  assert.deepEqual(await findCut('x.mp4', 2, 4.5, 30, fake(mid)), { key: 2, copyAll: true });
  assert.deepEqual(await findCut('x.mp4', 2 - 1 / 30, 4.5, 30, fake(mid)), { key: 2, copyAll: false });
  const nearKey = [pkt(0, true), pkt(1.966667), pkt(2, true), pkt(4, true)];
  assert.deepEqual(await findCut('x.mp4', 1.99, 4.5, 30, fake(nearKey)), { key: 2, copyAll: true });
  assert.equal(await findCut('x.mp4', 1, 2.9, 30, fake(mid)), null, 'K must be <= end - 1');
  assert.equal(await findCut('x.mp4', 3, 4.5, 30, fake(mid)), null, 'no keyframe in range');
  assert.equal(await findCut('x.mp4', 1, 4.5, 30, fake([pkt(0, true), pkt(1), pkt(2, true), pkt(1.966), pkt(3)])), null,
    'leading picture after K (open GOP)');
  assert.equal(await findCut('x.mp4', 1, 4.5, 30, fake([pkt(0, true), pkt(null), pkt(2, true)])), null,
    'missing timestamp');
  assert.equal(await findCut('x.mp4', 1, 4.5, 30, fake([pkt(0, true), { pts_time: 'abc', flags: '___' }, pkt(2, true)])), null,
    'non-numeric timestamp');
  assert.equal(await findCut('x.mp4', 1, 4.5, 30, fake([])), null);
  assert.ok(calls.length >= 9);
});

// Generated sources: 320x240 bar code, bit 0 has a wider bar so an off-by-one frame is visibly different.
const W = 320, H = 240, GRAY = W * H;
function barsRaw(fps, seconds = 5) {
  const frames = fps * seconds, size = W * H * 3 / 2;
  const out = Buffer.alloc(size * frames, 128);
  for (let n = 0; n < frames; n++) {
    const base = n * size;
    let x = 0;
    for (let bit = 0; bit < 9; bit++) {
      const w = bit === 0 ? 64 : 32;
      const luma = ((n >> bit) & 1) ? 230 : 25;
      for (let y = 0; y < H; y++) out.fill(luma, base + y * W + x, base + y * W + x + w);
      x += w;
    }
  }
  return out;
}

async function decodeBars(file) {
  const raw = await run(FFMPEG, ['-v', 'error', '-i', file, '-map', '0:v:0', '-an', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  assert.equal(raw.length % GRAY, 0, 'whole frames');
  const codes = [];
  for (let f = 0; f < raw.length / GRAY; f++) {
    let code = 0;
    for (let bit = 0; bit < 9; bit++) {
      const x = bit === 0 ? 32 : 48 + 32 * bit;
      if (raw[f * GRAY + 120 * W + x] > 128) code |= 1 << bit;
    }
    codes.push(code);
  }
  return codes;
}

const ptsCache = new Map();
async function sourceFramePts(file) {
  if (!ptsCache.has(file)) {
    const out = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'json', file]);
    const pts = JSON.parse(out.toString()).packets.map((p) => Number(p.pts_time)).sort((a, b) => a - b);
    assert.ok(pts.every(Number.isFinite));
    ptsCache.set(file, pts);
  }
  return ptsCache.get(file);
}

const srcCache = new Map();
function source(name) {
  if (!srcCache.has(name)) srcCache.set(name, makeSource(name));
  return srcCache.get(name);
}

async function makeSource(name) {
  if (name === 'open') {
    const f = path.join(root, 's30open.mp4');
    await run(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=5', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-x264-params',
      'keyint=60:min-keyint=60:scenecut=0:open-gop=1', '-threads', '3', f]);
    return f;
  }
  if (name === 'onekey') {
    const f = path.join(root, 's30one.mp4');
    await run(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=5', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-x264-params',
      'keyint=9999:min-keyint=9999:scenecut=0', '-threads', '3', f]);
    return f;
  }
  const defs = {
    s30: { fps: 30, ext: 'mp4' },
    s30nb: { fps: 30, ext: 'mp4', bframes: false },
    s60: { fps: 60, ext: 'mp4' },
    smkv30: { fps: 30, ext: 'mkv' },
    smkv60: { fps: 60, ext: 'mkv' },
  };
  const d = defs[name];
  const file = path.join(root, `${name}.${d.ext}`);
  const k = 2 * d.fps;
  const xp = [`keyint=${k}`, `min-keyint=${k}`, 'scenecut=0'];
  if (d.bframes === false) xp.push('bframes=0');
  await run(FFMPEG, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', String(d.fps),
    '-i', '-', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-x264-params', xp.join(':'),
    '-threads', '3', file], barsRaw(d.fps));
  return file;
}

function assertBars(codes, srcPts, start, end) {
  const eps = 1e-6;
  const first = srcPts.findIndex((t) => t >= start - eps);
  assert.ok(first >= 0, 'start exists in source');
  assert.ok(codes.length > 0, 'output has frames');
  for (let i = 0; i < codes.length; i++) {
    assert.equal(codes[i], first + i, `frame ${i} is source frame ${first + i}`);
  }
  const lastBefore = srcPts.reduce((best, t, i) => (i >= first && t < end - eps ? i : best), -1);
  assert.ok(lastBefore >= first);
  assert.ok(codes.at(-1) >= lastBefore, 'clip reaches the last source frame before end');
  const past = codes.filter((c) => srcPts[c] >= end - eps).length;
  assert.ok(past <= 3, `at most 3 frames past end (got ${past})`);
}

function assertParams(outFile, srcFile, copyAll) {
  const out = parseAvcC(readAvcC(outFile));
  if (copyAll) {
    assert.equal(out.sps.length, 1); assert.equal(out.pps.length, 1);
    return;
  }
  assert.equal(out.sps.length, 2); assert.equal(out.pps.length, 2);
  assert.equal(out.level, Math.max(...out.sps.map((s) => s[3])), 'the header level covers both parts');
  const ids = out.sps.map(spsId), pids = out.pps.map((p) => ppsIds(p)[0]);
  assert.equal(new Set(ids).size, 2);
  assert.equal(new Set(pids).size, 2);
  if (srcFile.endsWith('.mp4')) {
    const src = parseAvcC(readAvcC(srcFile));
    assert.ok(out.sps.some((s) => s.equals(src.sps[0])), 'source SPS is in the header');
    assert.ok(out.pps.some((p) => p.equals(src.pps[0])), 'source PPS is in the header');
  } else {
    assert.ok(ids.includes(0), 'source SPS id is in the header');
  }
}

async function assertRawPackets(outFile, frameCount) {
  const out = await run(FFPROBE, ['-v', 'error', '-ignore_editlist', '1', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time', '-of', 'json', outFile]);
  const pts = JSON.parse(out.toString()).packets.map((p) => Number(p.pts_time));
  assert.equal(pts.length, frameCount, 'no hidden packets');
  assert.ok(pts.every((t) => Number.isFinite(t) && t >= -1e-6), `no packets before start (min ${Math.min(...pts)})`);
}

async function runCut({ src, start, end, fps, name, copyAll, srcMp4 = true, expectEncoded }) {
  const out = path.join(root, `${name}.mp4`);
  const tmp = path.join(root, `tmp-${name}`);
  const progress = [];
  const cut = await findCut(src, start, end, fps, run);
  assert.ok(cut, `${name}: findCut safe`);
  if (copyAll !== undefined) assert.equal(cut.copyAll, copyAll, `${name}: copyAll`);
  assert.equal(cut.key, 2, `${name}: keyframe`);
  const res = await smartCut({ src, start, end, fps, outFile: out, tmpDir: tmp, threads: 3, run, safe: SAFE,
    onProgress: (p) => progress.push(p) });
  assert.deepEqual(fs.readdirSync(tmp), [], `${name}: temporary files removed`);
  assert.ok(progress.includes(1));
  if (copyAll) assert.equal(res.encodedSecs, 0);
  else assert.ok(res.encodedSecs > 0 && res.copiedSecs > 0);
  assert.ok(Math.abs(res.encodedSecs + res.copiedSecs - (end - start)) < 1e-6);
  if (expectEncoded) assert.ok(Math.abs(res.encodedSecs - expectEncoded) < 1e-6, `encoded ${res.encodedSecs}`);
  await verifyCut({ src, start, fps, dur: end - start, outFile: out, run, safe: SAFE });
  const pts = await sourceFramePts(src);
  const codes = await decodeBars(out);
  assertBars(codes, pts, start, end);
  assertParams(out, src, !!copyAll);
  await assertRawPackets(out, codes.length);
  return { out, res, cut };
}

test('e2e 30 fps with B-frames: mid-GOP, keyframe copy, one frame before keyframe, non-aligned start', {
  skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 180e3,
}, async () => {
  const src = await source('s30');
  const mid = await runCut({ src, start: 1, end: 4.5, fps: 30, name: 's30-mid', copyAll: false, expectEncoded: 1 });
  await runCut({ src, start: 2, end: 4.5, fps: 30, name: 's30-key', copyAll: true });
  await runCut({ src, start: 2 - 1 / 30, end: 4.5, fps: 30, name: 's30-onebefore', copyAll: false, expectEncoded: 1 / 30 });
  await runCut({ src, start: 1.134, end: 4.5, fps: 30, name: 's30-nonaligned', copyAll: false });
  // verifyCut catches a one-frame shift and a wrong duration.
  await assert.rejects(verifyCut({ src, start: 1 + 1 / 30, fps: 30, dur: 3.5, outFile: mid.out, run, safe: SAFE }),
    /differs|frame rate|gap|duplicate/);
  await assert.rejects(verifyCut({ src, start: 1, fps: 30, dur: 2.5, outFile: mid.out, run, safe: SAFE }), /duration/);
});

test('e2e no B-frames source: mid-GOP and keyframe copy', {
  skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 180e3,
}, async () => {
  const src = await source('s30nb');
  const packetInfo = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time',
    '-of', 'json', src]);
  const packets = JSON.parse(packetInfo.toString()).packets;
  assert.ok(packets.every((p) => p.pts_time === p.dts_time), 'source has no B-frame reordering');
  await runCut({ src, start: 1, end: 4.5, fps: 30, name: 's30nb-mid', copyAll: false, expectEncoded: 1 });
  await runCut({ src, start: 2, end: 4.5, fps: 30, name: 's30nb-key', copyAll: true });
});

test('e2e 60 fps with B-frames: mid-GOP and one frame before keyframe', {
  skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 180e3,
}, async () => {
  const src = await source('s60');
  await runCut({ src, start: 1, end: 4.5, fps: 60, name: 's60-mid', copyAll: false, expectEncoded: 1 });
  await runCut({ src, start: 2 - 1 / 60, end: 4.5, fps: 60, name: 's60-onebefore', copyAll: false, expectEncoded: 1 / 60 });
});

test('e2e MKV sources at 30 and 60 fps, including keyframe copy', {
  skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 180e3,
}, async () => {
  const src30 = await source('smkv30');
  assert.equal((await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=time_base',
    '-of', 'csv=p=0', src30])).toString().trim(), '1/1000');
  await runCut({ src: src30, start: 1, end: 4.5, fps: 30, name: 'smkv30-mid', copyAll: false, expectEncoded: 1,
    srcMp4: false });
  await runCut({ src: src30, start: 2, end: 4.5, fps: 30, name: 'smkv30-key', copyAll: true, srcMp4: false });
  const src60 = await source('smkv60');
  await runCut({ src: src60, start: 1, end: 4.5, fps: 60, name: 'smkv60-mid', copyAll: false, expectEncoded: 1,
    srcMp4: false });
});

test('every ffmpeg and ffprobe call that reads the recording has the safe input options', { skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 60e3 }, async () => {
  const src = await source('s30'), out = path.join(root, 'safe.mp4'), bare = [];
  const spy = (bin, args) => { if (args.includes(src) && !args.join(' ').includes(SAFE.join(' '))) bare.push(args.join(' ')); return run(bin, args); };
  await smartCut({ src, start: 1, end: 4.5, fps: 30, outFile: out, tmpDir: root, threads: 1, run: spy, safe: SAFE });
  await verifyCut({ src, start: 1, fps: 30, dur: 3.5, outFile: out, run: spy, safe: SAFE });
  assert.deepEqual(bare, []);
});

test('e2e open-GOP and one-keyframe sources are refused; failures clean up temporary folders', {
  skip: !HAVE_FFMPEG && 'needs ffmpeg', timeout: 180e3,
}, async () => {
  const open = await source('open');
  assert.equal(await findCut(open, 1, 4.5, 30, run), null);
  const tmp1 = path.join(root, 'tmp-open');
  fs.mkdirSync(tmp1, { recursive: true });
  await assert.rejects(smartCut({ src: open, start: 1, end: 4.5, fps: 30, outFile: path.join(root, 'open.mp4'),
    tmpDir: tmp1, threads: 3, run, safe: SAFE }), /not safe/);
  assert.deepEqual(fs.readdirSync(tmp1), []);

  const one = await source('onekey');
  assert.equal(await findCut(one, 1, 4.5, 30, run), null);
  await assert.rejects(smartCut({ src: one, start: 1, end: 4.5, fps: 30, outFile: path.join(root, 'one.mp4'),
    tmpDir: tmp1, threads: 3, run, safe: SAFE }), /not safe/);

  const good = await source('s30');
  assert.equal(await findCut(good, 1, 2.5, 30, run), null, 'keyframe must be <= end - 1');
  const tmp2 = path.join(root, 'tmp-fail');
  fs.mkdirSync(tmp2);
  await assert.rejects(smartCut({ src: good, start: 1, end: 4.5, fps: 30, outFile: path.join(root, 'fail.mp4'),
    tmpDir: tmp2, threads: 3, run, safe: ['-format_whitelist', 'none'] }));
  assert.deepEqual(fs.readdirSync(tmp2), [], 'failed cut cleans its mkdtemp folder');
});
