// The "where should your clips be made?" popup (web/device.js), with a stand-in for the browser and the dialog
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

let store, encoder;   // encoder: 'hardware', 'software' or null (cannot encode)
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
Object.assign(globalThis, { VideoDecoder: class {}, OffscreenCanvas: class {}, Worker: class {} });
globalThis.VideoEncoder = { isConfigSupported: async (c) => ({ supported: encoder === 'hardware' || (encoder === 'software' && c.hardwareAcceleration !== 'prefer-hardware') }) };
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0' }, configurable: true });
const { offerChoice, encodeChoice, setEncodeChoice } = await import('../web/device.js');

// one page load where the person answers `answer` (null: closes the box); returns the box shown, or null
async function load(answer) { let box = null; await offerChoice(async (o) => { box = o; return answer; }); return box; }
const primary = (box) => box.actions.find((a) => a.kind === 'primary').value;
beforeEach(() => { store = new Map(); encoder = 'hardware'; });

test('asked on the first load, and again after closing it without an answer', async () => {
  assert.ok(await load(null)); assert.equal(encodeChoice(), null);
  assert.ok(await load(null)); assert.equal(encodeChoice(), null);
});
for (const pick of ['device', 'server']) test(`not asked again after choosing ${pick}`, async () => {
  assert.ok(await load(pick)); assert.equal(encodeChoice(), pick);
  assert.equal(await load(null), null); assert.equal(encodeChoice(), pick);
});
test('a choice changed later stays, without asking', async () => {
  await load('device'); setEncodeChoice('server');
  assert.equal(await load('device'), null); assert.equal(encodeChoice(), 'server');
});
test('an answer given in another tab while the box is open wins', async () => {
  await offerChoice(async () => { setEncodeChoice('server'); return 'device'; });
  assert.equal(encodeChoice(), 'server');
});
test('recommends the device with a hardware encoder, the server without one', async () => {
  assert.equal(primary(await load(null)), 'device');
  encoder = 'software';
  const box = await load(null);
  assert.equal(primary(box), 'server'); assert.match(box.body, /slower/); assert.match(box.body, /recommended/);
});
test('not asked where the browser cannot encode', async () => {
  encoder = null; assert.equal(await load('device'), null);
  const VE = globalThis.VideoEncoder; delete globalThis.VideoEncoder;
  assert.equal(await load('device'), null); globalThis.VideoEncoder = VE;
});
test('asked on the signed-in pages only', () => {
  const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  for (const f of ['library', 'editor', 'admin']) assert.match(src(`web/${f}.js`), /offerChoice\(\)/);
  for (const f of ['web/invite.js', 'web/common.js', 'server/pages.js']) assert.doesNotMatch(src(f), /offerChoice|device\.js/);
});
