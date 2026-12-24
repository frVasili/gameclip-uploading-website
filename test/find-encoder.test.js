// web/device.js findEncoder: hardware that claims to stop at 30 fps (Chromium on Linux) is still used for 60 fps clips
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0' }, configurable: true });
Object.assign(globalThis, { VideoDecoder: class {}, OffscreenCanvas: class {}, Worker: class {} });
let hw;   // what the hardware takes: config -> bool
let asked;
globalThis.VideoEncoder = { isConfigSupported: async (c) => { asked.push(c); return { supported: c.hardwareAcceleration !== 'prefer-hardware' || hw(c) }; } };
const { findEncoder, encodeReport, noteEncode } = await import('../web/device.js');
const firefox = await (async () => {   // the module looks at the browser once, so another copy for Firefox
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/162.0' }, configurable: true });
  return import('../web/device.js?firefox');
})();
const { orderedEncoder, slower } = await import('../web/h264.js');
// Chromium 159, video_encoder.cc: no frame rate counts as 30, and more than the profile's maximum is refused
const vaapi = (c) => (c.framerate ?? 30) <= 30;
beforeEach(() => { asked = []; store.clear(); });

test('60 fps on hardware capped at 30: told 30, with half the bitrate and the level for 60', async () => {
  hw = vaapi;
  assert.deepEqual(await findEncoder(1920, 1080, 60, 8000), { kind: 'hardware', hardware: true, codec: 'avc1.64002a', mode: 'variable', fps: 30 });
  assert.equal(asked[0].framerate, 60); assert.equal(asked.at(-1).framerate, 30); assert.equal(asked.at(-1).bitrate, 4e6);
});
test('hardware that takes the real frame rate gets it, on the first try', async () => {
  hw = () => true;
  assert.equal((await findEncoder(1920, 1080, 60)).fps, 60); assert.equal(asked.length, 1);
  hw = vaapi; asked = [];
  assert.equal((await findEncoder(1920, 1080, 30)).fps, 30); assert.equal(asked.length, 1); assert.equal(asked[0].bitrate, 8e6);
});
test('constant bitrate where variable is refused, at the real frame rate if possible', async () => {
  hw = (c) => c.bitrateMode === 'constant';
  const a = await findEncoder(); assert.equal(a.mode, 'constant'); assert.equal(a.fps, 60);
  hw = (c) => c.bitrateMode === 'constant' && vaapi(c);
  const b = await findEncoder(); assert.equal(b.mode, 'constant'); assert.equal(b.fps, 30);
});
test('no hardware: software at the real frame rate; other browsers are never told 30', async () => {
  hw = () => false;
  assert.deepEqual(await findEncoder(), { kind: 'software', hardware: false, codec: 'avc1.64002a', mode: 'variable', fps: 60 });
  hw = vaapi; asked = [];
  assert.equal((await firefox.findEncoder()).kind, 'software'); assert.ok(asked.every((c) => c.framerate === 60));
});
test('the report lists what was tried and the last clip', async () => {
  hw = vaapi; noteEncode({ at: 1, stage: "encode" }); noteEncode({ at: 1, error: "x" });
  const r = await encodeReport();
  assert.deepEqual(r.tried.map((t) => [t.framerate, t.bitrateMode, t.supported]), [[60, 'variable', false], [60, 'constant', false], [30, 'variable', true]]);
  assert.equal(r.found.kind, 'hardware'); assert.equal(r.exports[0].error, 'x');
});
test('the encoder itself is checked and set up with the same lowered settings', async () => {
  let set; hw = vaapi;
  const Base = class { static isConfigSupported(c) { return VideoEncoder.isConfigSupported(c); } configure(c) { set = c; } };
  const E = orderedEncoder(Base, (c) => slower(c, 30)), c = { codec: 'avc1.64002a', bitrate: 9e6, framerate: 60, hardwareAcceleration: 'prefer-hardware' };
  assert.equal((await E.isConfigSupported(c)).supported, true);
  new E({ output() {}, error() {} }).configure(c);
  assert.deepEqual(set, { ...c, bitrate: 4.5e6, framerate: 30, avc: { format: 'annexb' } });
  assert.equal(slower(c, 60), c); assert.equal(slower({ ...c, framerate: 24 }, 30).framerate, 24);
});
