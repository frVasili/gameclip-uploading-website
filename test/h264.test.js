// web/h264.js: encoder output with the parameter sets in the wrong place (Chromium with an AMD card on Linux) becomes a good MP4
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { nalUnits, toMp4, orderedEncoder } from '../web/h264.js';
import { Output, Mp4OutputFormat, BufferTarget, EncodedVideoPacketSource, EncodedPacket } from '../web/mediabunny.js';

const SPS = [0x67, 100, 0, 42, 9, 9], PPS = [0x68, 1, 2], IDR = [0x65, 0x88, 5, 0, 0, 3, 1, 7], P = [0x41, 0x9a, 6];
const annexB = (...units) => Uint8Array.from(units.flatMap((u, i) => [...(i % 2 ? [] : [0]), 0, 0, 1, ...u]));
const sizes = (...units) => units.flatMap((u) => [0, 0, 0, u.length, ...u]);

test('SPS and PPS go to the header and out of the frames, before or after the picture', () => {
  assert.deepEqual(nalUnits(annexB(IDR, SPS, PPS)).map((u) => [...u]), [IDR, SPS, PPS]);
  let first;
  for (const order of [[SPS, PPS, IDR], [IDR, SPS, PPS], [[9, 0x10], SPS, IDR, PPS]]) {
    const convert = toMp4(), r = convert(annexB(...order));
    first ||= r;
    assert.deepEqual(r, first); assert.deepEqual([...r.data], sizes(IDR));
    assert.deepEqual([...r.description], [1, 100, 0, 42, 0xff, 0xe1, 0, 6, ...SPS, 1, 0, 3, ...PPS, 0xfd, 0xf8, 0xf8, 0]);
    assert.deepEqual(convert(annexB(P)), { data: Uint8Array.from(sizes(P)) });
    assert.deepEqual(convert(annexB(IDR, SPS, PPS)), { data: Uint8Array.from(sizes(IDR)) });
    assert.throws(() => convert(annexB(IDR, [...SPS, 1], PPS)), /changed its settings/);
  }
  assert.throws(() => toMp4()(annexB(IDR)), /no SPS/);
});
test('padding that only fills up a bitrate is left out', () => {
  const convert = toMp4();
  assert.deepEqual([...convert(annexB(SPS, PPS, IDR, [12, 255, 255, 128])).data], sizes(IDR)); assert.equal(convert.filler, 8);
});
test('the wrapped encoder asks for the raw stream and passes on MP4 frames, or an error', () => {
  let config, inner; const got = [], errors = [];
  globalThis.EncodedVideoChunk = class { constructor(o) { Object.assign(this, o); } };
  const chunk = (bytes) => ({ type: 'key', timestamp: 5, duration: 7, byteLength: bytes.length, copyTo: (b) => b.set(bytes) });
  const E = orderedEncoder(class { constructor(o) { inner = o; } configure(c) { config = c; } });
  const e = new E({ output: (c, m) => got.push([c, m]), error: (x) => errors.push(x) });
  e.configure({ codec: 'avc1.64002a', width: 2 });
  assert.deepEqual(config, { codec: 'avc1.64002a', width: 2, avc: { format: 'annexb' } });
  inner.output(chunk(annexB(IDR, SPS, PPS)), { decoderConfig: { codec: 'avc1.64002a' } });
  assert.deepEqual([...got[0][0].data], sizes(IDR)); assert.equal(got[0][0].timestamp, 5);
  assert.equal(got[0][1].decoderConfig.codec, 'avc1.64002a'); assert.equal(got[0][1].decoderConfig.description[0], 1);
  inner.output(chunk(annexB(IDR, [...SPS, 1])), {}); inner.output(chunk(annexB(IDR)), {});
  assert.equal(got.length, 1); assert.equal(errors.length, 1);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('a real stream reordered like that plays exactly like the original', { skip: !hasFfmpeg && 'ffmpeg not found' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-h264-'));
  const ff = (...a) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', ...a], { maxBuffer: 1e9 }); assert.equal(r.status, 0, String(r.stderr)); assert.equal(String(r.stderr), ''); return r.stdout; };
  try {
    // aud=1: a mark before every frame, to split at
    const raw = ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-threads', '1', '-x264-params', 'aud=1:keyint=15:bframes=0:sliced-threads=0:repeat-headers=1', '-f', 'h264', '-');
    const frames = [];
    for (const u of nalUnits(raw)) { if ((u[0] & 31) === 9) frames.push([]); else frames.at(-1).push(u); }
    assert.equal(frames.length, 60);
    const isSet = (u) => [7, 8].includes(u[0] & 31), convert = toMp4();
    const out = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target: new BufferTarget() }), src = new EncodedVideoPacketSource('avc');
    out.addVideoTrack(src); await out.start();
    let moved = 0;
    for (const [i, f] of frames.entries()) {
      const key = f.some((u) => (u[0] & 31) === 5), wrong = [...f.filter((u) => !isSet(u)), ...f.filter(isSet)];
      if (key) { moved++; assert.ok(isSet(wrong.at(-1)) && !isSet(wrong[0])); }
      const { data, description } = convert(annexB(...wrong));
      await src.add(new EncodedPacket(data, key ? 'key' : 'delta', i / 30, 1 / 30), description && { decoderConfig: { codec: 'avc1.64000d', codedWidth: 320, codedHeight: 180, description } });
    }
    await out.finalize();
    assert.equal(moved, 4);
    const mp4 = path.join(dir, 'a.mp4'), h264 = path.join(dir, 'a.h264');
    fs.writeFileSync(mp4, Buffer.from(out.target.buffer)); fs.writeFileSync(h264, raw);
    const pictures = (f) => ff('-i', f, '-fps_mode', 'passthrough', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-');
    const a = pictures(mp4), b = pictures(h264);
    assert.equal(a.length, 320 * 180 * 1.5 * 60); assert.ok(a.equals(b));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
