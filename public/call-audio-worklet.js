// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The microphone as speech: whatever rate the device records at (44.1 or 48 kHz, mostly) becomes
 * 16 kHz mono, signed 16 bit, in pieces of 100 ms (see call-audio.js). Runs on the audio thread.
 *
 * A plain "every third sample" would fold everything above 8 kHz back into the voice (an "s"
 * becomes noise), so each output sample is a windowed sinc over its neighbourhood.
 */
const OUT_RATE = 16000;
const CHUNK = 1600;
const PHASES = 64;

class SpeechCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / OUT_RATE;                      // input samples per output sample
    const cutoff = Math.min(1, OUT_RATE / sampleRate) * 0.92; // of the input's Nyquist frequency
    this.half = Math.ceil(12 / cutoff);
    this.taps = this.half * 2;
    this.table = new Float32Array(PHASES * this.taps);
    for (let p = 0; p < PHASES; p++) {
      let sum = 0;
      for (let i = 0; i < this.taps; i++) {
        const x = i - this.half + 1 - p / PHASES;
        const a = Math.PI * x * cutoff;
        const w = Math.abs(x) >= this.half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
        const v = (x === 0 ? 1 : Math.sin(a) / a) * w;
        this.table[p * this.taps + i] = v; sum += v;
      }
      for (let i = 0; i < this.taps; i++) this.table[p * this.taps + i] /= sum;
    }
    this.buf = new Float32Array(this.taps + 4096);
    this.have = 0;   // samples in buf
    this.pos = 0;    // where the next output sample lies, in input samples from buf[0]
    this.out = new Int16Array(CHUNK);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const len = input[0].length;
    for (let i = 0; i < len; i++) {
      let v = 0;
      for (let c = 0; c < input.length; c++) v += input[c][i];
      this.buf[this.have + i] = v / input.length;
    }
    this.have += len;
    while (Math.floor(this.pos) + this.taps < this.have) {
      const at = Math.floor(this.pos);
      const row = Math.min(PHASES - 1, Math.floor((this.pos - at) * PHASES)) * this.taps;
      let v = 0;
      for (let i = 0; i < this.taps; i++) v += this.buf[at + i] * this.table[row + i];
      this.out[this.n++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      if (this.n === CHUNK) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(CHUNK);
        this.n = 0;
      }
      this.pos += this.step;
    }
    const drop = Math.floor(this.pos);
    if (drop > 0) { this.buf.copyWithin(0, drop, this.have); this.have -= drop; this.pos -= drop; }
    return true;
  }
}
registerProcessor('speech-capture', SpeechCapture);
