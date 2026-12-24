// Waveforms for the editor: 100 peaks per second, 0-255, from 8 kHz mono 16-bit PCM, and a hash of that sound. Read as a stream,
// because a long recording in one buffer held up every other request for seconds.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const PER = 80;
const YIELD_BYTES = 1 << 20;
const peakOf = (max) => Math.round(Math.sqrt(max / 32768) * 255);   // the root keeps quiet audio visible

export class PeakMeter {
  #hash = crypto.createHash('sha256');
  #peaks = [];
  #carry = -1;   // low byte of a sample split across pushes
  #max = 0;
  #count = 0;
  #result = null;

  push(buf) {
    if (this.#result) throw new Error('PeakMeter already finished');
    if (!buf.length) return this;
    this.#hash.update(buf);
    const peaks = this.#peaks;
    let max = this.#max, count = this.#count, i = 0;
    const len = buf.length;
    if (this.#carry >= 0) {
      const v = ((this.#carry | (buf[0] << 8)) << 16) >> 16;
      this.#carry = -1;
      const a = v < 0 ? -v : v;
      if (a > max) max = a;
      if (++count === PER) { peaks.push(peakOf(max)); max = 0; count = 0; }
      i = 1;
    }
    for (; i + 1 < len; i += 2) {
      const v = ((buf[i] | (buf[i + 1] << 8)) << 16) >> 16;
      const a = v < 0 ? -v : v;
      if (a > max) max = a;
      if (++count === PER) { peaks.push(peakOf(max)); max = 0; count = 0; }
    }
    if (i < len) this.#carry = buf[i];
    this.#max = max;
    this.#count = count;
    return this;
  }

  finish() {
    if (!this.#result) {
      if (this.#count) this.#peaks.push(peakOf(this.#max));
      this.#result = { peaks: this.#peaks, hash: this.#hash.digest('hex') };
    }
    return this.#result;
  }
}

export async function peaksFrom(readable) {
  const meter = new PeakMeter();
  let since = 0;
  for await (const chunk of readable) {
    let i = 0;
    while (i < chunk.length) {
      const n = Math.min(chunk.length - i, YIELD_BYTES - since);
      meter.push(i === 0 && n === chunk.length ? chunk : chunk.subarray(i, i + n));
      i += n;
      since += n;
      if (since === YIELD_BYTES) {
        since = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
  return meter.finish();
}

export async function writePeaksFile(file, peaks) {
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ rate: 100, peaks }));
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
