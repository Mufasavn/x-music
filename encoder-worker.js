// Web Worker: mã hoá MP3 bằng lamejs, chạy nền để giao diện không bị đứng.
/* global lamejs */
importScripts('lame.min.js');

let encoder = null;
let parts = [];

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      encoder = new lamejs.Mp3Encoder(2, m.sampleRate, m.kbps);
      parts = [];
      self.postMessage({ type: 'ready' });
    } else if (m.type === 'chunk') {
      const out = encoder.encodeBuffer(m.left, m.right);
      if (out.length) parts.push(new Uint8Array(out.buffer, out.byteOffset, out.length).slice());
      self.postMessage({ type: 'ack' });
    } else if (m.type === 'end') {
      const out = encoder.flush();
      if (out.length) parts.push(new Uint8Array(out.buffer, out.byteOffset, out.length).slice());
      const result = parts;
      parts = [];
      encoder = null;
      self.postMessage({ type: 'done', parts: result });
    }
  } catch (err) {
    parts = [];
    encoder = null;
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }
};
