// Chromium's hardware encoder on AMD under Linux writes key frames as picture, SPS, PPS instead of SPS, PPS, picture
// (Chromium issue 574768145). Asked for MP4-style output ("avc"), Chromium then fails on its own first frame, because the
// parameter sets it needs come later. So in Chromium we ask for the raw stream ("annexb") and do that step here, in any order:
// the parameter sets go into the MP4's header (avcC) and out of the frames.

// The NAL units of an Annex B stream, without start codes
export function nalUnits(b) {
  const out = [];
  let from = -1;
  const push = (end) => { while (end > from && b[end - 1] === 0) end--; if (from >= 0 && end > from) out.push(b.subarray(from, end)); };
  for (let i = b.indexOf(1, 2); i >= 0; i = b.indexOf(1, i + 1)) if (b[i - 1] === 0 && b[i - 2] === 0) { push(i - 2); from = i + 1; }
  push(b.length);
  return out;
}
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const PARTS = { 7: 'sps', 8: 'pps' };

// Turns encoded frames into MP4 samples: convert(bytes) -> { data, description? } (description, the avcC, with the first)
export function toMp4() {
  let sets = null;
  const convert = (bytes) => {
    const units = nalUnits(bytes), found = { sps: [], pps: [] }, frame = [];
    for (const u of units) {
      const type = u[0] & 31, kind = PARTS[type];
      if (!kind) { if (type === 12) convert.filler += u.length + 4; else if (type !== 9) frame.push(u); }   // 9: a mark between frames, not used in MP4. 12: padding to reach a bitrate
      else if (!found[kind].some((x) => same(x, u))) found[kind].push(u.slice());
    }
    if (!frame.length) throw new Error('the encoder sent a frame without a picture');
    const out = {};
    if (!sets) {
      if (!found.sps.length || !found.pps.length) throw new Error('the encoder sent no SPS/PPS with its first frame');
      sets = found;
      const s = sets.sps[0], list = (l) => l.flatMap((u) => [u.length >> 8, u.length & 255, ...u]);
      out.description = new Uint8Array([1, s[1], s[2], s[3], 0xff, 0xe0 | sets.sps.length, ...list(sets.sps), sets.pps.length, ...list(sets.pps),
        ...(s[1] >= 100 ? [0xfd, 0xf8, 0xf8, 0] : [])]);   // High: 4:2:0, 8 bit
    } else for (const kind of ['sps', 'pps']) if (found[kind].some((u) => !sets[kind].some((x) => same(x, u)))) throw new Error('the encoder changed its settings midway');
    out.data = new Uint8Array(frame.reduce((n, u) => n + 4 + u.length, 0));
    const view = new DataView(out.data.buffer);
    let at = 0;
    for (const u of frame) { view.setUint32(at, u.length); out.data.set(u, at + 4); at += 4 + u.length; }
    return out;
  };
  convert.filler = 0;   // bytes of padding left out
  return convert;
}

// An encoder told 30 fps that gets 60 spends its bits per frame as if there were 30 a second: twice the bitrate. So it is asked for
// half. Only the encoder's settings change, not the frames' times.
export const slower = (config, fps) => (fps && config.framerate > fps ? { ...config, framerate: fps, bitrate: Math.round((config.bitrate * fps) / config.framerate) } : config);

// A VideoEncoder that does this for H.264, with settings changed by `adjust` (config -> config), and otherwise behaves like the browser's own
export const orderedEncoder = (Base, adjust = (c) => c) => class extends Base {
  static isConfigSupported(config) { return super.isConfigSupported(adjust(config)); }
  constructor({ output, error }) {
    let convert = null, failed = false;
    super({ error, output: (chunk, meta) => {
      if (!convert || failed) { if (!failed) output(chunk, meta); return; }
      try {
        const raw = new Uint8Array(chunk.byteLength); chunk.copyTo(raw);
        const { data, description } = convert(raw);
        const m = description ? { ...meta, decoderConfig: { ...meta?.decoderConfig, description } } : meta;
        output(new EncodedVideoChunk({ type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration ?? undefined, data }), m);
      } catch (e) { failed = true; error(e); }
    } });
    this.setConvert = (c) => { convert = c; };
  }
  configure(config) {
    const h264 = config.codec.startsWith('avc1');
    config = adjust(config);
    this.convert = h264 ? toMp4() : null; this.setConvert(this.convert);
    super.configure(h264 ? { ...config, avc: { format: 'annexb' } } : config);
  }
};
