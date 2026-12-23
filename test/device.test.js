// The picture check for clips encoded by the visitor's device (pure logic; no ffmpeg needed)
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync((await import('node:os')).tmpdir() + '/clips-test-');
process.env.ADMIN_PASSWORD ||= 'unit-test-password';
const { likeness, checkWindows, deviceCan, h264Level, LIMITS } = await import('../server/device.js');

const W = 160, H = 90;
const frame = (fn) => { const b = Buffer.alloc(W * H * 1.5, 128); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) b[y * W + x] = fn(x, y); return b; };
const picture = frame((x, y) => 60 + 50 * Math.sin(x / 5) + 40 * Math.cos(y / 4));

test('identical frames are identical, light noise passes, a grey patch and shifted colours do not', () => {
  const same = likeness(picture, picture, W, H);
  assert.ok(same.low > 0.999 && same.luma === 0 && same.chroma === 0);
  const noisy = Buffer.from(picture.map((v, i) => v + (i % 3) - 1));
  assert.ok(likeness(picture, noisy, W, H).low > LIMITS.low);
  const patched = Buffer.from(picture);
  for (let y = 30; y < 60; y++) for (let x = 40; x < 90; x++) patched[y * W + x] = 126;
  assert.ok(likeness(picture, patched, W, H).low < LIMITS.low);
  const tinted = Buffer.from(picture); tinted.fill(133, W * H);
  assert.ok(likeness(picture, tinted, W, H).chroma > LIMITS.chroma);
});
test('short clips are compared whole, long ones in windows from start to end', () => {
  assert.deepEqual(checkWindows(42), [[0, 42]]);
  const w = checkWindows(600);
  assert.equal(w[0][0], 0); assert.ok(Math.abs(w.at(-1)[0] + w.at(-1)[1] - 600) < 1e-6);
});
test('HDR is left to the server, also when an old recording has no stored colour', () => {
  assert.equal(deviceCan({ color: { trc: 'arib-std-b67' }, pixFmt: 'yuv420p10le' }), false);
  assert.equal(deviceCan({ pixFmt: 'yuv420p10le' }), false);
  assert.equal(deviceCan({ pixFmt: 'yuv420p' }), true);
  assert.equal(deviceCan({ color: { trc: 'bt709' }, pixFmt: 'yuv420p' }), true);
});
test('the lowest H.264 level a size and frame rate fit in', () => {
  assert.deepEqual([[1920, 1080, 30], [1920, 1080, 60], [1280, 720, 30], [1280, 720, 60], [608, 1080, 60], [2560, 1440, 60], [3840, 2160, 60]].map((a) => h264Level(...a)), [40, 42, 31, 32, 32, 51, 52]);
});
