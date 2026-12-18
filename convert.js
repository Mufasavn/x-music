// Chuyển file âm thanh (m4a/webm/mp4/mp3…) thành MP3 256/320 kbps ngay trên máy.
const SAMPLE_RATE = 44100;
const CHUNK = 1152 * 200; // ~5 giây âm thanh mỗi lần gửi cho worker

let worker = null;
function getWorker() {
  if (!worker) worker = new Worker('encoder-worker.js');
  return worker;
}

// Gửi 1 tin nhắn và chờ worker trả lời đúng loại mong đợi.
function ask(w, msg, transfer) {
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => {
      if (e.data.type === 'error') reject(new Error(e.data.message));
      else resolve(e.data);
    };
    w.onerror = (e) => { reject(new Error(e.message || 'Lỗi bộ mã hoá MP3')); };
    w.postMessage(msg, transfer || []);
  });
}

function floatTo16(src, start, end) {
  const out = new Int16Array(end - start);
  for (let i = start, j = 0; i < end; i++, j++) {
    let s = src[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    out[j] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export async function decodeAudio(arrayBuffer) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(2, 1, SAMPLE_RATE);
  return new Promise((resolve, reject) => {
    // Dạng callback để chạy được cả trên Safari cũ.
    const p = ctx.decodeAudioData(arrayBuffer, resolve, (err) =>
      reject(new Error('Không đọc được âm thanh trong file này' + (err && err.message ? ` (${err.message})` : ''))));
    if (p && p.catch) p.catch(() => {});
  });
}

/**
 * @param {AudioBuffer} audioBuffer
 * @param {number} kbps 256 | 320
 * @param {(ratio:number)=>void} onProgress
 * @returns {Promise<Uint8Array[]>} các phần dữ liệu MP3 (chưa có thẻ ID3)
 */
export async function encodeMp3(audioBuffer, kbps, onProgress) {
  const w = getWorker();
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
  const total = left.length;
  try {
    await ask(w, { type: 'init', sampleRate: audioBuffer.sampleRate, kbps });
    for (let i = 0; i < total; i += CHUNK) {
      const end = Math.min(i + CHUNK, total);
      const l = floatTo16(left, i, end);
      const r = right === left ? l.slice() : floatTo16(right, i, end);
      await ask(w, { type: 'chunk', left: l, right: r }, [l.buffer, r.buffer]);
      onProgress && onProgress(end / total);
    }
    const res = await ask(w, { type: 'end' });
    return res.parts;
  } catch (err) {
    // Worker có thể ở trạng thái lỗi: tạo lại cho lần sau.
    try { w.terminate(); } catch (_) { /* bỏ qua */ }
    worker = null;
    throw err;
  }
}

// ---------- Thẻ ID3v2.3 (tên bài, ca sĩ, ảnh bìa) ----------
function utf16Text(str) {
  // encoding 1 = UTF-16 có BOM: hiển thị đúng tiếng Việt.
  const bytes = [1, 0xff, 0xfe];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    bytes.push(c & 0xff, c >> 8);
  }
  return new Uint8Array(bytes);
}

function frame(id, body) {
  const out = new Uint8Array(10 + body.length);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  const n = body.length;
  out[4] = (n >>> 24) & 0xff; out[5] = (n >>> 16) & 0xff; out[6] = (n >>> 8) & 0xff; out[7] = n & 0xff;
  out.set(body, 10);
  return out;
}

export async function buildId3({ title, artist, cover }) {
  const frames = [];
  if (title) frames.push(frame('TIT2', utf16Text(title)));
  if (artist) frames.push(frame('TPE1', utf16Text(artist)));
  if (cover) {
    const img = new Uint8Array(await cover.arrayBuffer());
    const mime = cover.type || 'image/jpeg';
    const head = [0];
    for (const ch of mime) head.push(ch.charCodeAt(0));
    head.push(0, 3, 0); // kết thúc mime, loại ảnh 3 = bìa trước, mô tả rỗng
    const body = new Uint8Array(head.length + img.length);
    body.set(head, 0);
    body.set(img, head.length);
    frames.push(frame('APIC', body));
  }
  const size = frames.reduce((a, f) => a + f.length, 0);
  const tag = new Uint8Array(10 + size);
  tag.set([0x49, 0x44, 0x33, 3, 0, 0], 0); // "ID3" v2.3.0, không cờ
  // kích thước dạng synchsafe (7 bit mỗi byte)
  tag[6] = (size >>> 21) & 0x7f; tag[7] = (size >>> 14) & 0x7f; tag[8] = (size >>> 7) & 0x7f; tag[9] = size & 0x7f;
  let off = 10;
  for (const f of frames) { tag.set(f, off); off += f.length; }
  return tag;
}

// Đo thời lượng file không cần giải mã toàn bộ (dùng cho chế độ "Gốc").
export function probeDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    let finished = false;
    const finish = (d) => {
      if (finished) return;
      finished = true;
      URL.revokeObjectURL(url);
      a.removeAttribute('src');
      resolve(Number.isFinite(d) ? d : 0);
    };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(a.duration);
    a.onerror = () => finish(0);
    setTimeout(() => finish(0), 8000);
    a.src = url;
  });
}
