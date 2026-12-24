// Cutting an H.264 recording without encoding it all again: only the part up to the next keyframe is encoded, the rest is copied, and
// the two are joined. No edit list: that would hide footage from before the cut, but leave it in the file. The MP4 header lists the
// decoder settings (SPS/PPS) of both parts, because strict players don't look for them anywhere else.
import fs from 'node:fs';
import path from 'node:path';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
const HIGH_PROFILES = new Set([100, 110, 122, 144]);
const EPS = 1e-6;

function failAvcC(msg) { throw new Error(`malformed avcC: ${msg}`); }
function failMp4(msg) { throw new Error(`malformed MP4: ${msg}`); }

function toBuf(x, what) {
  if (Buffer.isBuffer(x)) return x;
  if (x instanceof Uint8Array) return Buffer.from(x.buffer, x.byteOffset, x.byteLength);
  throw new Error(`${what} must be a Buffer`);
}

// ISO 14496-15 AVCDecoderConfigurationRecord (no length prefixes around the SPS/PPS NALs inside the box).
export function parseAvcC(buf) {
  buf = toBuf(buf, 'avcC');
  let p = 0;
  const need = (n, msg) => { if (n < 0 || p + n > buf.length) failAvcC(msg); };
  need(1, 'missing version'); if (buf[p++] !== 1) failAvcC('unsupported version');
  need(3, 'missing profile');
  const profile = buf[p++], compat = buf[p++], level = buf[p++];
  need(1, 'missing length size');
  if ((buf[p] & 0xfc) !== 0xfc) failAvcC('bad lengthSize reserved bits');
  const lengthSize = (buf[p++] & 3) + 1;
  need(1, 'missing SPS count');
  if ((buf[p] & 0xe0) !== 0xe0) failAvcC('bad SPS count reserved bits');
  const nSps = buf[p++] & 0x1f;
  const readSets = (count, type, name) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      need(2, `truncated ${name} length`);
      const len = buf.readUInt16BE(p); p += 2;
      need(len, `truncated ${name}`);
      if (!len) failAvcC(`empty ${name}`);
      const nal = Buffer.from(buf.subarray(p, p + len)); p += len;
      if ((nal[0] & 0x1f) !== type) failAvcC(`${name} has the wrong NAL type`);
      out.push(nal);
    }
    return out;
  };
  const sps = readSets(nSps, 7, 'SPS');
  need(1, 'missing PPS count');
  const pps = readSets(buf[p++], 8, 'PPS');
  let ext = Buffer.alloc(0);
  if (HIGH_PROFILES.has(profile)) {
    need(4, 'truncated profile extension');
    const at = p;
    if ((buf[p] & 0xfc) !== 0xfc) failAvcC('bad chroma_format reserved bits');
    if ((buf[p + 1] & 0xf8) !== 0xf8 || (buf[p + 2] & 0xf8) !== 0xf8) failAvcC('bad bit depth reserved bits');
    const nExt = buf[p + 3]; p += 4;
    for (let i = 0; i < nExt; i++) {
      need(2, 'truncated extension SPS length');
      const len = buf.readUInt16BE(p); p += 2;
      if (!len) failAvcC('empty extension SPS');
      need(len, 'truncated extension SPS'); p += len;
    }
    ext = Buffer.from(buf.subarray(at, p));
  }
  if (p !== buf.length) failAvcC('trailing bytes');
  return { profile, compat, level, lengthSize, sps, pps, ext };
}

export function buildAvcC(rec, compat, level, lengthSize, sps, pps, ext) {
  if (typeof rec === 'number') rec = { profile: rec, compat, level, lengthSize, sps, pps, ext };
  if (!rec || typeof rec !== 'object') throw new Error('buildAvcC needs an avcC record');
  const { profile, compat: c = 0, level: l = 0, lengthSize: ls = 4, sps: sp = [], pps: pp = [] } = rec;
  let ex = rec.ext == null ? Buffer.alloc(0) : toBuf(rec.ext, 'ext');
  for (const [name, val, min, max] of [['profile', profile, 0, 255], ['compat', c, 0, 255], ['level', l, 0, 255],
    ['lengthSize', ls, 1, 4]]) {
    if (!Number.isInteger(val) || val < min || val > max) throw new Error(`buildAvcC: bad ${name}`);
  }
  if (!Array.isArray(sp) || !Array.isArray(pp)) throw new Error('buildAvcC: SPS and PPS must be arrays');
  if (sp.length > 31 || pp.length > 255) throw new Error('buildAvcC: too many parameter sets');
  if (HIGH_PROFILES.has(profile)) {
    if (!ex.length) ex = Buffer.from([0xfd, 0xf8, 0xf8, 0]);   // High 4:2:0 8-bit, no extra SPS
  } else if (ex.length) throw new Error('buildAvcC: extension on a profile without one');
  const parts = [Buffer.from([1, profile, c, l, 0xfc | (ls - 1), 0xe0 | sp.length])];
  const add = (list, name) => {
    for (const raw of list) {
      const nal = toBuf(raw, name);
      if (!nal.length || nal.length > 0xffff) throw new Error(`buildAvcC: bad ${name} length`);
      const h = Buffer.alloc(2); h.writeUInt16BE(nal.length); parts.push(h, nal);
    }
  };
  add(sp, 'SPS');
  parts.push(Buffer.from([pp.length]));
  add(pp, 'PPS');
  if (ex.length) parts.push(ex);
  const out = Buffer.concat(parts);
  parseAvcC(out);   // validates NAL types and the extension layout too
  return out;
}

function unescapeRbsp(nal) {
  const out = Buffer.alloc(nal.length);
  let n = 0;
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out[n++] = 0; out[n++] = 0; i += 2;
    } else out[n++] = nal[i];
  }
  return out.subarray(0, n);
}

class Bits {
  constructor(buf, byteOffset = 0) { this.buf = buf; this.bit = byteOffset * 8; }
  readBit() {
    if (this.bit >= this.buf.length * 8) throw new Error('truncated Exp-Golomb code');
    const b = this.buf[this.bit >> 3] >> (7 - (this.bit & 7)) & 1;
    this.bit++;
    return b;
  }
  ue() {
    let zeros = 0;
    while (this.readBit() === 0) { if (++zeros > 31) throw new Error('invalid Exp-Golomb code'); }
    let rest = 0;
    for (let i = 0; i < zeros; i++) rest = rest * 2 + this.readBit();
    return (2 ** zeros - 1) + rest;
  }
}

function checkNal(nal, type, name) {
  nal = toBuf(nal, name);
  if (!nal.length || (nal[0] & 0x80) || (nal[0] & 0x1f) !== type) throw new Error(`bad ${name} NAL unit`);
  return unescapeRbsp(nal.subarray(1));
}

// seq_parameter_set_id, after profile_idc, constraint flags and level_idc.
export function spsId(nal) {
  const rbsp = checkNal(nal, 7, 'SPS');
  if (rbsp.length < 4) throw new Error('truncated SPS');
  return new Bits(rbsp, 3).ue();
}

// [pic_parameter_set_id, seq_parameter_set_id] (the first two ue(v) fields of a PPS).
export function ppsIds(nal) {
  const rbsp = checkNal(nal, 8, 'PPS');
  const bits = new Bits(rbsp);
  const ppsId = bits.ue();
  const sps = bits.ue();
  return [ppsId, sps];
}

function memBox(buf, off, end) {
  if (end - off < 8) failMp4('truncated box header');
  let size = buf.readUInt32BE(off), header = 8;
  const type = buf.toString('latin1', off + 4, off + 8);
  if (size === 1) {
    if (end - off < 16) failMp4('truncated 64-bit box header');
    const big = buf.readBigUInt64BE(off + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) failMp4('box size too large');
    size = Number(big); header = 16;
  } else if (size === 0) size = end - off;
  if (size < header || size > end - off) failMp4(`bad ${type} box size`);
  return { type, start: off, size, header, end: off + size };
}

function memBoxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off < end) { const b = memBox(buf, off, end); out.push(b); off = b.end; }
  return out;
}

function findAvcCInMoov(moov) {
  const top = memBox(moov, 0, moov.length);
  if (top.type !== 'moov' || top.size !== moov.length) failMp4('expected a complete moov box');
  const path = [top];
  const search = (start, end) => {
    for (const box of memBoxes(moov, start, end)) {
      if (box.type === 'avcC') { path.push(box); return true; }
      if (box.type === 'trak' || box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
        path.push(box);
        if (search(box.start + box.header, box.end)) return true;
        path.pop();
      } else if (box.type === 'stsd') {
        const p = box.start + box.header;
        if (box.end - p < 8) failMp4('truncated stsd');
        const count = moov.readUInt32BE(p + 4);
        if (count > (box.end - p - 8) / 8) failMp4('bad stsd entry count');
        path.push(box);
        let off = p + 8;
        for (let i = 0; i < count; i++) {
          if (off + 8 > box.end) failMp4('truncated stsd entry');
          const entry = memBox(moov, off, box.end);
          if (entry.type === 'avc1' || entry.type === 'avc3') {
            const childStart = entry.start + entry.header + 78;   // SampleEntry + VisualSampleEntry fields
            if (childStart > entry.end) failMp4('truncated sample entry');
            path.push(entry);
            if (search(childStart, entry.end)) return true;
            path.pop();
          }
          off = entry.end;
        }
        if (off !== box.end) failMp4('stsd has trailing bytes');
        path.pop();
      }
    }
    return false;
  };
  if (!search(top.header, top.end) || path.at(-1).type !== 'avcC') failMp4('no avcC box in moov');
  return path;
}

function readExact(fd, buf, pos) {
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, pos + got);
    if (!n) failMp4('truncated file');
    got += n;
  }
}

function topBoxes(fd, fileSize) {
  const out = [];
  let off = 0;
  while (off < fileSize) {
    if (fileSize - off < 8) failMp4('truncated box header');
    const h = Buffer.alloc(8);
    readExact(fd, h, off);
    let size = h.readUInt32BE(0), header = 8;
    const type = h.toString('latin1', 4, 8);
    if (size === 1) {
      if (fileSize - off < 16) failMp4('truncated 64-bit box header');
      const b = Buffer.alloc(8);
      readExact(fd, b, off + 8);
      const big = b.readBigUInt64BE(0);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) failMp4('box size too large');
      size = Number(big); header = 16;
    } else if (size === 0) size = fileSize - off;
    if (size < header || size > fileSize - off) failMp4(`bad ${type} box size`);
    out.push({ type, start: off, size, header, end: off + size });
    off += size;
  }
  return out;
}

// Returns the raw avcC payload (feed it to parseAvcC). Only box headers and moov are read, never mdat.
export function readAvcC(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const moovs = topBoxes(fd, size).filter((b) => b.type === 'moov');
    if (moovs.length !== 1) failMp4('expected exactly one moov box');
    const moovBox = moovs[0];
    if (moovBox.size > 256 * 1024 * 1024) failMp4('moov is unreasonably large');
    const moov = Buffer.alloc(moovBox.size);
    readExact(fd, moov, moovBox.start);
    const path = findAvcCInMoov(moov);
    const avcC = path.at(-1);
    const payload = Buffer.from(moov.subarray(avcC.start + avcC.header, avcC.end));
    parseAvcC(payload);
    return payload;
  } finally {
    fs.closeSync(fd);
  }
}

function setBoxSize(buf, box, size) {
  if (size < box.header) failMp4('replacement box too small');
  if (box.header === 16) {
    buf.writeUInt32BE(1, box.start);
    buf.writeBigUInt64BE(BigInt(size), box.start + 8);
  } else {
    if (size > 0xffffffff) failMp4('box grew past 32-bit size');
    buf.writeUInt32BE(size, box.start);
  }
}

function makeBox(type, payload, large) {
  const header = large ? 16 : 8;
  const size = header + payload.length;
  if (!large && size > 0xffffffff) failMp4('box too large');
  const out = Buffer.alloc(size);
  if (large) { out.writeUInt32BE(1, 0); out.writeBigUInt64BE(BigInt(size), 8); }
  else out.writeUInt32BE(size, 0);
  out.write(type, 4, 4, 'latin1');
  payload.copy(out, header);
  return out;
}

// Rewrites the first avcC box in place, growing/shrinking every ancestor box. Requires moov to be the last box:
// head.mp4 is written without faststart, so growing moov cannot move the media data.
export function replaceAvcC(file, newAvcCPayload) {
  const payload = toBuf(newAvcCPayload, 'avcC payload');
  parseAvcC(payload);
  const fd = fs.openSync(file, 'r+');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const boxes = topBoxes(fd, fileSize);
    const moovs = boxes.filter((b) => b.type === 'moov');
    if (moovs.length !== 1) failMp4('expected exactly one moov box');
    const moovBox = moovs[0];
    if (moovBox.end !== fileSize || boxes.at(-1) !== moovBox) failMp4('moov must be the last box');
    if (moovBox.size > 256 * 1024 * 1024) failMp4('moov is unreasonably large');
    const moov = Buffer.alloc(moovBox.size);
    readExact(fd, moov, moovBox.start);
    const chain = findAvcCInMoov(moov);
    const avcC = chain.at(-1);
    const delta = payload.length - (avcC.size - avcC.header);
    const newAvcC = makeBox('avcC', payload, avcC.header === 16);
    const out = Buffer.concat([moov.subarray(0, avcC.start), newAvcC, moov.subarray(avcC.end)]);
    for (let i = 0; i < chain.length - 1; i++) setBoxSize(out, chain[i], chain[i].size + delta);
    for (let pos = 0, off = moovBox.start; pos < out.length;) {
      const n = fs.writeSync(fd, out, pos, out.length - pos, off + pos);
      if (!n) throw new Error('short write updating moov');
      pos += n;
    }
    fs.ftruncateSync(fd, moovBox.start + out.length);
  } finally {
    fs.closeSync(fd);
  }
}

// Gives a B-frame-free head the same initial presentation delay as the stream-copied tail. Without this, the concat
// muxer's edit list and DTS start do not match and the last frames get wrong sample durations / avg frame rate.
function addCompositionDelay(file, delayTicks) {
  if (!Number.isInteger(delayTicks) || delayTicks < 0 || delayTicks > 0x7fffffff) {
    throw new Error('bad composition delay');
  }
  if (!delayTicks) return;
  const fd = fs.openSync(file, 'r+');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const boxes = topBoxes(fd, fileSize);
    const moovs = boxes.filter((b) => b.type === 'moov');
    if (moovs.length !== 1) failMp4('expected exactly one moov box');
    const moovBox = moovs[0];
    if (moovBox.end !== fileSize || boxes.at(-1) !== moovBox) failMp4('moov must be the last box');
    const moov = Buffer.alloc(moovBox.size);
    readExact(fd, moov, moovBox.start);
    const chain = findAvcCInMoov(moov);
    const stbl = chain.find((b) => b.type === 'stbl');
    if (!stbl) failMp4('no stbl box');
    const path = chain.slice(0, chain.indexOf(stbl) + 1);
    const children = memBoxes(moov, stbl.start + stbl.header, stbl.end);
    const stts = children.find((b) => b.type === 'stts');
    if (!stts) failMp4('no stts box');
    if (children.some((b) => b.type === 'ctts')) throw new Error('head already has B-frame composition offsets');
    const sp = stts.start + stts.header;
    if (stts.end - sp < 8) failMp4('truncated stts');
    const sttsCount = moov.readUInt32BE(sp + 4);
    if (stts.end - sp !== 8 + sttsCount * 8) failMp4('bad stts size');
    let samples = 0;
    for (let i = 0; i < sttsCount; i++) samples += moov.readUInt32BE(sp + 8 + i * 8);
    if (!(samples > 0)) failMp4('stts has no samples');
    const trak = path.find((b) => b.type === 'trak');
    const edts = trak && memBoxes(moov, trak.start + trak.header, trak.end).find((b) => b.type === 'edts');
    const elst = edts && memBoxes(moov, edts.start + edts.header, edts.end).find((b) => b.type === 'elst');
    if (!elst) failMp4('head has no edit list');
    const ep = elst.start + elst.header;
    if (elst.end - ep < 8) failMp4('truncated elst');
    const ver = moov[ep], n = moov.readUInt32BE(ep + 4);
    const entrySize = ver === 1 ? 20 : 12;
    if (ep + 8 + n * entrySize > elst.end || n < 1) failMp4('bad elst size');
    let patched = false;
    for (let i = 0; i < n && !patched; i++) {
      const at = ep + 8 + i * entrySize;
      if (ver === 1) {
        const mt = moov.readBigInt64BE(at + 8);
        if (mt === -1n) continue;
        const next = mt + BigInt(delayTicks);
        if (next > 0x7fffffffffffffffn) failMp4('elst overflow');
        moov.writeBigInt64BE(next, at + 8);
        patched = true;
      } else {
        const mt = moov.readInt32BE(at + 4);
        if (mt === -1) continue;
        if (mt + delayTicks > 0x7fffffff) failMp4('elst overflow');
        moov.writeInt32BE(mt + delayTicks, at + 4);
        patched = true;
      }
    }
    if (!patched) failMp4('elst has no media segment');
    const ctts = Buffer.alloc(24);
    ctts.writeUInt32BE(24, 0); ctts.write('ctts', 4, 4, 'latin1');
    ctts.writeUInt32BE(0, 8); ctts.writeUInt32BE(1, 12);
    ctts.writeUInt32BE(samples, 16); ctts.writeUInt32BE(delayTicks, 20);
    const out = Buffer.concat([moov.subarray(0, stts.end), ctts, moov.subarray(stts.end)]);
    for (const box of path) setBoxSize(out, box, box.size + ctts.length);
    for (let pos = 0; pos < out.length;) {
      const k = fs.writeSync(fd, out, pos, out.length - pos, moovBox.start + pos);
      if (!k) throw new Error('short write updating moov');
      pos += k;
    }
    fs.ftruncateSync(fd, moovBox.start + out.length);
  } finally {
    fs.closeSync(fd);
  }
}

const fmt = (t) => (Math.floor(t * 1e6) / 1e6).toFixed(6);
const parsePacketPts = (p) => {
  if (p.pts_time === undefined || p.pts_time === null || p.pts_time === 'N/A') return null;
  const v = Number(p.pts_time);
  return Number.isFinite(v) ? v : null;
};
const json = (buf) => JSON.parse(buf.toString('utf8'));

// Finds the next keyframe after start without walking the whole file. Refuses open-GOP copies and missing timestamps.
export async function findCut(src, start, end, fps, run, safe = []) {
  if (!(fps > 0)) return null;
  const half = 0.5 / fps;
  const from = Math.max(0, start - half);
  const out = await run(FFPROBE, ['-v', 'error', ...safe, '-select_streams', 'v:0', '-read_intervals', `${from.toFixed(6)}%+15`,
    '-show_entries', 'packet=pts_time,flags', '-of', 'json', src]);
  const raw = json(out).packets || [];
  const packets = [];
  for (const p of raw) {
    const pts = parsePacketPts(p);
    if (pts === null) return null;
    packets.push({ pts, key: /K/.test(p.flags || '') });
  }
  if (!packets.length) return null;
  const kIdx = packets.findIndex((p) => p.key && p.pts >= start - half - EPS && p.pts <= end - 1 + EPS);
  if (kIdx < 0) return null;
  let key = packets[kIdx].pts;
  for (let i = kIdx + 1; i < packets.length; i++) if (packets[i].pts < key - EPS) return null;   // leading pictures
  const between = packets.some((p) => p.pts >= start - EPS && p.pts < key - EPS);
  const copyAll = Math.abs(key - start) <= half + EPS || !between;
  return { key, copyAll };
}

async function sourceInfo(src, run, safe, fallbackFps) {
  const out = await run(FFPROBE, ['-v', 'error', ...safe, '-select_streams', 'v:0', '-show_entries',
    'format=format_name:stream=time_base,avg_frame_rate,r_frame_rate', '-of', 'json', src]);
  const parsed = json(out);
  const s = parsed.streams?.[0] || {};
  const matroska = /matroska|webm/.test(String(parsed.format?.format_name || ''));
  let timescale = 15360;
  const tb = /^(\d+)\/(\d+)$/.exec(String(s.time_base || ''));
  if (tb && Number(tb[1]) > 0) {
    const t = Number(tb[2]) / Number(tb[1]);
    if (Number.isInteger(t) && t > 0 && t <= 0x7fffffff) timescale = t;
  }
  const rate = (r) => {
    const m = /^(\d+)\/(\d+)$/.exec(String(r || ''));
    const v = m && Number(m[2]) ? Number(m[1]) / Number(m[2]) : 0;
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  return { timescale, rate: rate(s.avg_frame_rate) || rate(s.r_frame_rate) || fallbackFps, matroska };
}

// Chooses a decode-order prefix of the tail that ends on a complete B-frame block: the last presented frame is
// within 3 frames past end and no later reference frame is copied without the B frames that precede it in time.
async function tailFrames(src, key, end, run, safe, rate) {
  const from = Math.max(0, end - 1);
  const out = await run(FFPROBE, ['-v', 'error', ...safe, '-select_streams', 'v:0', '-read_intervals',
    `${from.toFixed(6)}%+3`, '-show_entries', 'packet=pts_time', '-of', 'json', src]);
  const pkts = (json(out).packets || []).map((p) => parsePacketPts(p));
  if (!pkts.length || pkts.some((v) => v === null)) throw new Error('cannot read source timestamps near the clip end');
  const sorted = [...new Set(pkts)].sort((a, b) => a - b);
  let lastBefore = -1;
  for (let i = 0; i < sorted.length; i++) if (sorted[i] < end - EPS) lastBefore = i;
  if (lastBefore < 0) throw new Error('no source frames before the clip end');
  const safeEnd = (limit) => {
    let lastLE = -1, firstGT = -1;
    for (let i = 0; i < pkts.length; i++) {
      if (pkts[i] <= limit + EPS) lastLE = i;
      else if (firstGT < 0) firstGT = i;
    }
    return firstGT < 0 || lastLE < firstGT;
  };
  for (let k = 0; k <= 3 && lastBefore + k < sorted.length; k++) {
    const last = sorted[lastBefore + k];
    if (!safeEnd(last)) continue;
    const n = Math.round((last - key) * rate) + 1;
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('could not work out the tail frame count');
    return n;
  }
  throw new Error('cannot cut the clip end within 3 frames of the requested end');
}

function freeSpsId(rec) {
  const used = new Set();
  for (const s of rec.sps) used.add(spsId(s));
  for (const p of rec.pps) for (const id of ppsIds(p)) used.add(id);
  for (let id = 0; id <= 31; id++) if (!used.has(id)) return id;
  throw new Error('source uses all H.264 parameter set ids');
}

const ffBase = ['-hide_banner', '-nostdin', '-y', '-v', 'error'];

export async function smartCut({ src, start, end, fps, outFile, tmpDir, threads = 3, run, safe = [], onProgress }) {
  if (!(end > start) || !(fps > 0)) throw new Error('bad cut range');
  safe = Array.isArray(safe) ? safe : [];
  const cut = await findCut(src, start, end, fps, run, safe);
  if (!cut) throw new Error('smart cut is not safe for this range');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpDir, 'smartcut-'));
  try {
    const info = await sourceInfo(src, run, safe, fps);
    const key = cut.key;
    const tailFramesCount = await tailFrames(src, key, end, run, safe, info.rate);
    // Matroska: seeking exactly to a keyframe timestamp with stream copy lands on the previous keyframe when B-frames
    // are present, and it has no stored DTS so the mp4 muxer invents bad timing. Seek a little past K, keep the real
    // timestamps with -copyts, and offset the range back to zero.
    const seekTo = info.matroska ? key + 0.2 : key;
    const mkvIn = info.matroska ? ['-copyts'] : [];
    const mkvOut = info.matroska ? ['-output_ts_offset', key ? `-${fmt(key)}` : fmt(key)] : [];
    if (cut.copyAll) {
      onProgress?.(0);
      await run(FFMPEG, [...ffBase, ...safe, ...mkvIn, '-ss', fmt(seekTo), '-i', src, '-frames:v', String(tailFramesCount),
        '-map', '0:v:0', '-an', '-sn', '-dn', '-c:v', 'copy', '-video_track_timescale', String(info.timescale),
        ...mkvOut, '-movflags', '+faststart', outFile]);
      onProgress?.(1);
      return { encodedSecs: 0, copiedSecs: end - start };
    }
    const head = path.join(dir, 'head.mp4'), tail = path.join(dir, 'tail.mp4'), list = path.join(dir, 'list.txt');
    onProgress?.(0);
    await run(FFMPEG, [...ffBase, ...safe, ...mkvIn, '-ss', fmt(seekTo), '-i', src, '-frames:v', String(tailFramesCount),
      '-map', '0:v:0', '-an', '-sn', '-dn', '-c:v', 'copy', '-video_track_timescale', String(info.timescale),
      ...mkvOut, tail]);
    const srcRec = parseAvcC(readAvcC(tail));
    if (!srcRec.sps.length || !srcRec.pps.length) throw new Error('source has no H.264 parameter sets');
    const delayOut = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1',
      '-show_entries', 'packet=pts,dts', '-of', 'json', tail]);
    const first = (json(delayOut).packets || [])[0];
    const delayTicks = first && Number.isInteger(first.pts) && Number.isInteger(first.dts)
      ? Math.max(0, first.pts - first.dts) : 0;
    const id = freeSpsId(srcRec);
    const headDur = key - start - 0.5 / fps;
    if (!(headDur > 0)) throw new Error('cannot encode a non-positive head');
    await run(FFMPEG, [...ffBase, ...safe, '-ss', fmt(start), '-i', src, '-t', fmt(headDur), '-map', '0:v:0',
      '-an', '-sn', '-dn', '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16',
      '-profile:v', 'high', '-threads', String(threads), '-x264-params', `sps-id=${id}:bframes=0`,
      '-video_track_timescale', String(info.timescale), head]);
    const headRec = parseAvcC(readAvcC(head));
    if (headRec.sps.length !== 1 || spsId(headRec.sps[0]) !== id || ppsIds(headRec.pps[0] || Buffer.alloc(0))[0] !== id) {
      throw new Error(`x264 did not use the requested parameter set id ${id}`);
    }
    if (headRec.lengthSize !== srcRec.lengthSize) throw new Error('source and head use different NAL length sizes');
    const merged = buildAvcC({ ...headRec, level: Math.max(headRec.level, srcRec.level), sps: [...headRec.sps, ...srcRec.sps], pps: [...headRec.pps, ...srcRec.pps] });
    replaceAvcC(head, merged);
    addCompositionDelay(head, delayTicks);
    fs.writeFileSync(list, "file 'head.mp4'\nfile 'tail.mp4'\n");
    await run(FFMPEG, [...ffBase, '-f', 'concat', '-safe', '0', '-i', list, '-map', '0:v:0', '-an', '-sn', '-dn',
      '-c', 'copy', '-video_track_timescale', String(info.timescale), '-movflags', '+faststart', outFile]);
    onProgress?.(1);
    return { encodedSecs: key - start, copiedSecs: end - key };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rateOf = (s) => {
  const m = /^(\d+)\/(\d+)$/.exec(String(s || ''));
  return m && Number(m[2]) ? Number(m[1]) / Number(m[2]) : 0;
};

export async function verifyCut({ src, start, fps, dur, outFile, run, safe = [] }) {
  safe = Array.isArray(safe) ? safe : [];
  if (!(fps > 0) || !(dur > 0)) throw new Error('bad verify arguments');
  const cut = await findCut(src, start, start + dur, fps, run, safe);
  if (!cut) throw new Error('findCut found no safe cut for this range');
  const head = cut.copyAll ? 0 : cut.key - start;
  const probeOut = await run(FFPROBE, ['-v', 'error', ...safe, '-select_streams', 'v:0', '-show_entries',
    'format=duration:stream=avg_frame_rate,duration,codec_type:packet=pts_time', '-of', 'json', outFile]);
  const pj = json(probeOut);
  const v = (pj.streams || []).find((s) => s.codec_type === 'video') || (pj.streams || [])[0];
  if (!v) throw new Error('output has no video stream');
  const actualDur = Number(v.duration) > 0 ? Number(v.duration) : Number(pj.format?.duration);
  if (!(actualDur > 0)) throw new Error('no output duration');
  if (Math.abs(actualDur - dur) > 4 / fps + EPS) throw new Error(`duration ${actualDur.toFixed(3)} differs from ${dur.toFixed(3)}`);
  const avg = rateOf(v.avg_frame_rate);
  if (!(avg > 0) || Math.abs(avg - fps) > Math.max(0.5, fps * 0.01)) {
    throw new Error(`frame rate ${v.avg_frame_rate} does not match ${fps}`);
  }
  const times = [];
  for (const p of pj.packets || []) {
    const t = parsePacketPts(p);
    if (t === null) throw new Error('output packet without timestamp');
    times.push(t);
  }
  if (!times.length) throw new Error('output has no packets');
  times.sort((a, b) => a - b);
  if (Math.abs(times[0]) > 1e-3) throw new Error(`first packet starts at ${times[0]}`);
  const dt = 1 / fps, tol = 1e-4;
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d < 0.5 * dt - tol) throw new Error(`duplicate or too-close packet times near ${times[i].toFixed(3)}`);
    if (d > 1.5 * dt + tol) throw new Error(`gap of ${d.toFixed(3)} s near ${times[i].toFixed(3)}`);
  }
  const decode = async (label, input, after) => {
    try {
      await run(FFMPEG, ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-xerror', ...safe, ...input, ...after,
        '-map', '0:v:0', '-an', '-sn', '-dn', '-f', 'null', '-']);
    } catch (e) {
      throw new Error(`decoder errors in ${label}: ${e.message}`);
    }
  };
  await decode(`first ${(head + 3).toFixed(2)} s`, ['-i', outFile], ['-t', fmt(head + 3)]);
  await decode('last 3 s', ['-ss', fmt(Math.max(0, actualDur - 3)), '-i', outFile], ['-t', '3']);

  // Every frame around the join against the recording. A start between two frames makes ffmpeg show the first one twice or not,
  // depending on where it falls (every export does that), so one of the two has to fit from start to end.
  const span = head + 2, grid = Math.round(fps);
  const expected = Math.max(1, Math.floor(Math.min(span, actualDur) * fps) - 2);
  const worst = async (line) => {
    const out = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', ...safe, '-i', outFile, ...safe,
      '-ss', fmt(start), '-i', src, '-t', fmt(span), '-lavfi',
      `[0:v:0]settb=1/${grid},setpts=N[a];[1:v:0]${line}settb=1/${grid},setpts=N[b];[a][b]ssim=stats_file=-`,
      '-an', '-sn', '-dn', '-f', 'null', '-']);
    const scores = [...out.toString('utf8').matchAll(/^n:\s*\d+.*?\bAll:\s*([0-9.]+)/gm)].map((m) => Number(m[1]));
    if (scores.length < expected) throw new Error(`only ${scores.length} of ${expected} frames could be compared`);
    return scores.reduce((a, b) => Math.min(a, b));
  };
  const once = await worst('');
  if (once >= 0.9) return;
  const twice = await worst(`fps=${grid}:start_time=0,`);
  if (twice < 0.9) throw new Error(`the picture differs from the recording (SSIM ${Math.max(once, twice).toFixed(3)})`);
}
