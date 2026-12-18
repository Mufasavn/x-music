import * as db from './db.js';
import { decodeAudio, encodeMp3, buildId3, probeDuration } from './convert.js';
import { Player } from './player.js';
import { fmtTime, toast } from './util.js';

const APP_VERSION = '1.3.2';
const APP_NAME = 'X music';
const SHORTCUT_NAME = 'X music';
const MAX_IMPORT_BYTES = 500 * 1024 * 1024; // file lớn hơn 500 MB: từ chối (tránh treo máy)
const UNSORTED = '__unsorted__';
const ALL = '__all__';
const MAX_CONVERT_BYTES = 30 * 1024 * 1024;

// ---------------- tiện ích ----------------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');

function fmtSize(b) {
  if (!b) return '0 MB';
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

// ---------------- link YouTube ----------------
const YT_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\/[^\s"'<>]+/gi;

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const LIST_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const MAX_LINKS = 50;

// BẢO MẬT: mỗi link được DỰNG LẠI từ mã video/playlist (chỉ chữ, số, - và _).
// Mọi ký tự khác (", ;, $, `, |, khoảng trắng…) bị loại, nên không thể chèn lệnh
// vào a-Shell qua link, dù link gốc bị cố ý làm giả.
export function canonicalLink(raw) {
  let s = String(raw || '').replace(/[.,;:!?)\]}]+$/, ''); // bỏ dấu câu dính ở cuối
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (!YT_HOSTS.has(u.hostname.toLowerCase())) return null;
  const vid = videoIdOf(u.href);
  if (vid) return 'https://www.youtube.com/watch?v=' + vid;
  const list = u.searchParams.get('list');
  if (list && LIST_ID_RE.test(list)) return 'https://www.youtube.com/playlist?list=' + list;
  return null;
}

export function parseLinks(text) {
  const found = String(text || '').match(YT_RE) || [];
  const out = [];
  for (const raw of found) {
    const u = canonicalLink(raw);
    if (u && !out.includes(u)) out.push(u);
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}

export function videoIdOf(url) {
  try {
    const u = new URL(url);
    if (!YT_HOSTS.has(u.hostname.toLowerCase())) return null;
    const host = u.hostname.toLowerCase().replace(/^www\.|^m\.|^music\./, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/')[1];
    else if (u.searchParams.get('v')) id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
      if (m) id = m[1];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch (_) { return null; }
}

export function isPlaylistUrl(url) {
  try {
    const u = new URL(url);
    return LIST_ID_RE.test(u.searchParams.get('list') || '') && !videoIdOf(url);
  } catch (_) { return false; }
}

// Làm sạch chữ đến từ bên ngoài (tên file, YouTube): bỏ ký tự điều khiển, giới hạn độ dài.
export function cleanText(s, max = 200) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max);
}

// Tên file do a-Shell lưu: "Tên bài -- Kênh [VIDEOID].m4a"
export function parseFileName(name) {
  const base = String(name).replace(/\.[^.]+$/, '');
  // " -- " cuối cùng tách tên bài và kênh (tên bài có thể chứa " -- ").
  const m = base.match(/^(.*) -- (.*?) \[([\w-]{11})\]$/) || base.match(/^(.*)() \[([\w-]{11})\]$/);
  if (m) {
    const artist = cleanText(m[2], 100);
    return { title: cleanText(m[1]) || cleanText(base) || 'Không tên', artist: artist === 'NA' ? '' : artist, vid: m[3] };
  }
  return { title: cleanText(base) || 'Không tên', artist: '', vid: null };
}

async function fetchOembed(vid) {
  try {
    const r = await withTimeout(fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + vid)}`), 6000);
    if (!r.ok) return null;
    const j = await r.json();
    return { title: cleanText(j.title), artist: cleanText(j.author_name, 100) };
  } catch (_) { return null; }
}

async function fetchCover(vid) {
  for (const name of ['mqdefault', 'hqdefault']) {
    try {
      const r = await withTimeout(fetch(`https://i.ytimg.com/vi/${vid}/${name}.jpg`), 8000);
      if (r.ok) {
        const b = await r.blob();
        if (b.size > 1000) return new Blob([b], { type: 'image/jpeg' });
      }
    } catch (_) { /* thử ảnh khác */ }
  }
  return null;
}

// ---------------- trạng thái ----------------
const state = {
  songs: [],
  folders: [],
  queue: [],          // link đã gửi sang phím tắt (lưu lại)
  imports: [],        // file đang nhập (tạm thời)
  folder: ALL,
  search: '',
  orders: {},         // thứ tự tự sắp xếp: { folderKey: [song id…] }
  settings: { quality: '320', importFolder: null },
};
const coverUrls = new Map();
function coverUrl(song) {
  if (!song.cover) return '';
  let u = coverUrls.get(song.id);
  if (!u) { u = URL.createObjectURL(song.cover); coverUrls.set(song.id, u); }
  return u;
}
function dropCoverUrl(id) {
  const u = coverUrls.get(id);
  if (u) { URL.revokeObjectURL(u); coverUrls.delete(id); }
}
const PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#2a2a2d"/><path d="M26 18v22.5a7 7 0 1 0 4 6.3V26h12v-8z" fill="#77777c"/></svg>');

function folderName(id) {
  if (!id) return 'Chưa phân loại';
  const f = state.folders.find((x) => x.id === id);
  return f ? f.name : 'Chưa phân loại';
}

async function saveSettings() { await db.put('meta', state.settings, 'settings'); }
async function saveQueue() { await db.put('meta', state.queue, 'queue'); }

// ---------------- player ----------------
const player = new Player({
  getSong: (id) => state.songs.find((s) => s.id === id),
  getAudio: (id) => db.get('audio', id),
  coverUrl,
  placeholder: PLACEHOLDER,
  folderName,
  onChange: () => renderSongs(),
});

// ---------------- tabs ----------------
const TITLES = { download: APP_NAME, library: 'Thư viện', settings: 'Cài đặt' };
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('pageTitle').textContent = TITLES[name];
  window.scrollTo(0, 0);
  if (name === 'settings') renderStorage();
}
document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------------- sheet (menu dưới đáy) ----------------
function openSheet(html, bind) {
  const sh = $('sheet');
  sh.innerHTML = html;
  sh.classList.remove('hidden');
  $('sheetBackdrop').classList.remove('hidden');
  if (bind) bind(sh);
}
function closeSheet() {
  $('sheet').classList.add('hidden');
  $('sheetBackdrop').classList.add('hidden');
  $('sheet').innerHTML = '';
}
$('sheetBackdrop').addEventListener('click', closeSheet);

function promptSheet(title, value, okText) {
  return new Promise((resolve) => {
    openSheet(`<h3>${esc(title)}</h3>
      <input type="text" id="sheetInput" value="${esc(value || '')}" maxlength="80" autocomplete="off">
      <button class="opt" id="sheetOk" style="text-align:center;font-weight:600">${esc(okText || 'OK')}</button>
      <button class="opt" id="sheetCancel" style="text-align:center">Huỷ</button>`, (sh) => {
      const inp = sh.querySelector('#sheetInput');
      // Gọi focus ngay (đồng bộ) để iOS bật bàn phím khi mở từ một lần chạm.
      inp.focus();
      if (inp.value) inp.select();
      const ok = () => { const v = cleanText(inp.value, 80); closeSheet(); resolve(v || null); };
      sh.querySelector('#sheetOk').onclick = ok;
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
      sh.querySelector('#sheetCancel').onclick = () => { closeSheet(); resolve(null); };
    });
  });
}

function confirmSheet(title, okText) {
  return new Promise((resolve) => {
    openSheet(`<h3>${esc(title)}</h3>
      <button class="opt danger" id="cOk" style="text-align:center;font-weight:600">${esc(okText)}</button>
      <button class="opt" id="cNo" style="text-align:center">Huỷ</button>`, (sh) => {
      sh.querySelector('#cOk').onclick = () => { closeSheet(); resolve(true); };
      sh.querySelector('#cNo').onclick = () => { closeSheet(); resolve(false); };
    });
  });
}

// ================= TẢI VỀ =================
$('btnPaste').addEventListener('click', async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (!t) return toast('Bộ nhớ tạm đang trống');
    const ta = $('linkInput');
    ta.value = ta.value.trim() ? ta.value.trim() + '\n' + t.trim() : t.trim();
  } catch (_) {
    toast('Không đọc được bộ nhớ tạm. Hãy nhấn giữ ô nhập rồi chọn Dán.');
  }
});

$('btnDownload').addEventListener('click', async () => {
  const links = parseLinks($('linkInput').value);
  if (!links.length) return toast('Chưa có link YouTube hợp lệ');
  const send = [];
  let skipped = 0;
  for (const url of links) {
    const vid = videoIdOf(url);
    if (vid && state.songs.some((s) => s.vid === vid)) { skipped++; continue; }
    send.push(url);
    if (!state.queue.some((q) => q.url === url && q.status === 'sent')) {
      state.queue.unshift({ id: uid(), url, vid, playlist: isPlaylistUrl(url), status: 'sent', title: '', at: Date.now() });
    }
  }
  if (!send.length) return toast('Các bài này đã có trong thư viện');
  await saveQueue();
  renderQueue();
  $('linkInput').value = '';
  if (skipped) toast(`Bỏ qua ${skipped} bài đã có trong thư viện`);
  fillQueueTitles();
  // Mở phím tắt "X music" → a-Shell tải nhạc. Các link nối bằng dấu cách (1 dòng lệnh).
  window.location.href = shortcutUrl(send);
});

export function shortcutUrl(links) {
  // Lớp bảo vệ cuối: chỉ gửi link đúng dạng chuẩn, không ký tự lạ.
  const SAFE = /^https:\/\/www\.youtube\.com\/(watch\?v=[A-Za-z0-9_-]{11}|playlist\?list=[A-Za-z0-9_-]{2,64})$/;
  links = links.filter((l) => SAFE.test(l));
  return `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}&input=text&text=${encodeURIComponent(links.join(' '))}`;
}

async function fillQueueTitles() {
  let changed = false;
  for (const q of state.queue) {
    if (q.title || !q.vid) continue;
    const info = await fetchOembed(q.vid);
    if (info) { q.title = info.title; q.artist = info.artist; changed = true; }
  }
  if (changed) { await saveQueue(); renderQueue(); }
}

$('qualitySel').addEventListener('change', async (e) => { state.settings.quality = e.target.value; await saveSettings(); });
$('importFolderSel').addEventListener('change', async (e) => { state.settings.importFolder = e.target.value || null; await saveSettings(); });

$('btnImport').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (!files.length) return;
  // Bỏ qua file ảnh/khác lỡ chọn cùng.
  const tooBig = files.filter((f) => f.size > MAX_IMPORT_BYTES);
  if (tooBig.length) toast(`Bỏ qua ${tooBig.length} file quá lớn (trên 500 MB)`);
  const audioFiles = files.filter((f) => f.size <= MAX_IMPORT_BYTES && f.size > 0 && !/^image\//.test(f.type) && !/\.(jpe?g|png|webp|json|txt|part|ytdl|html?|js|svg)$/i.test(f.name));
  if (!audioFiles.length) return toast('Không có file nhạc trong các file đã chọn');
  for (const f of audioFiles) {
    state.imports.push({ id: uid(), file: f, name: f.name, status: 'wait', progress: 0, msg: 'Đang chờ…' });
  }
  renderQueue();
  runImports();
});

let importing = false;
async function runImports() {
  if (importing) return;
  importing = true;
  let ok = 0;
  try {
    for (;;) {
      const job = state.imports.find((j) => j.status === 'wait');
      if (!job) break;
      job.status = 'busy';
      try {
        const res = await importOne(job);
        job.status = res === 'dup' ? 'dup' : 'ok';
        if (res !== 'dup') ok++;
      } catch (err) {
        console.error(err);
        job.status = 'err';
        const quota = err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || ''));
        job.msg = quota ? 'iPhone hết bộ nhớ trống' : 'Lỗi: ' + ((err && err.message) || err);
      }
      job.file = null; // giải phóng bộ nhớ
      renderQueue();
    }
  } finally {
    importing = false;
  }
  if (ok) {
    // Playlist không có mã video riêng: coi như đã nhập khi có bài mới được thêm.
    if (state.queue.some((q) => q.playlist && q.status === 'sent')) {
      state.queue.forEach((q) => { if (q.playlist && q.status === 'sent') q.status = 'done'; });
      await saveQueue();
    }
    renderQueue();
    toast(`Đã thêm ${ok} bài vào thư viện`);
    renderLibrary();
  }
}

function setJob(job, msg, progress) {
  job.msg = msg;
  if (progress !== undefined) job.progress = progress;
  renderQueueItem(job);
}

async function importOne(job) {
  const file = job.file;
  const meta = parseFileName(file.name);
  if (meta.vid) {
    const exist = await db.findSongByVid(meta.vid);
    if (exist) { job.msg = 'Đã có trong thư viện, bỏ qua'; return 'dup'; }
  }
  setJob(job, 'Đang lấy thông tin bài…', 0.02);
  let cover = null;
  if (meta.vid) {
    const [info, img] = await Promise.all([fetchOembed(meta.vid), fetchCover(meta.vid)]);
    if (info && info.title) { meta.title = info.title; meta.artist = info.artist || meta.artist; }
    cover = img;
  }
  job.title = meta.title;

  const quality = state.settings.quality;
  const isMp3 = /\.mp3$/i.test(file.name) || file.type === 'audio/mpeg';
  let blob, duration = 0, kind;

  // File quá dài (~>30 phút): giải mã toàn bộ sẽ tốn hơn 600 MB RAM, iOS có thể tắt app.
  const tooLong = file.size > MAX_CONVERT_BYTES;
  const keepOriginal = async (msg) => {
    setJob(job, msg, 0.5);
    const type = file.type || (isMp3 ? 'audio/mpeg' : 'audio/mp4');
    blob = new Blob([await file.arrayBuffer()], { type });
    duration = await probeDuration(blob);
    kind = isMp3 ? 'MP3' : 'Gốc';
  };
  let audioBuffer = null;
  if (!(quality === 'orig' || isMp3 || tooLong)) {
    setJob(job, 'Đang đọc âm thanh…', 0.05);
    try {
      audioBuffer = await decodeAudio(await file.arrayBuffer());
    } catch (err) {
      // Không giải mã được để chuyển MP3: thử giữ bản gốc nếu trình phát của iPhone đọc được.
      await keepOriginal('Không chuyển MP3 được, thử giữ bản gốc…');
      if (!duration) throw err;
    }
  }
  if (!audioBuffer && !blob) {
    await keepOriginal(tooLong && !isMp3 && quality !== 'orig' ? 'File dài, giữ bản gốc để tránh hết RAM…' : 'Đang lưu…');
  } else if (audioBuffer) {
    const kbps = quality === '256' ? 256 : 320;
    duration = audioBuffer.duration;
    const parts = await encodeMp3(audioBuffer, kbps, (r) => setJob(job, `Đang chuyển MP3 ${kbps} kbps… ${Math.round(r * 100)}%`, 0.08 + r * 0.88));
    const id3 = await buildId3({ title: meta.title, artist: meta.artist, cover });
    blob = new Blob([id3, ...parts], { type: 'audio/mpeg' });
    kind = kbps + ' kbps';
  }

  setJob(job, 'Đang lưu vào thư viện…', 0.97);
  const folderId = state.settings.importFolder && state.folders.some((f) => f.id === state.settings.importFolder) ? state.settings.importFolder : null;
  const song = {
    id: uid(), vid: meta.vid, title: meta.title, artist: meta.artist, folderId,
    duration, quality: kind, size: blob.size, mime: blob.type, cover, addedAt: Date.now(),
  };
  await db.addSong(song, blob);
  state.songs.push(song);
  // Đánh dấu link trong hàng chờ là xong.
  let qChanged = false;
  for (const q of state.queue) {
    if (meta.vid && q.vid === meta.vid && q.status !== 'done') { q.status = 'done'; qChanged = true; }
  }
  if (qChanged) await saveQueue();
  setJob(job, `Xong · ${kind} · ${fmtSize(blob.size)}`, 1);
  return 'ok';
}

$('btnClearQueue').addEventListener('click', async () => {
  state.imports = state.imports.filter((j) => j.status === 'wait' || j.status === 'busy');
  state.queue = state.queue.filter((q) => q.status !== 'done');
  await saveQueue();
  renderQueue();
});

function importItemHtml(j) {
  const cls = { ok: 'ok', dup: 'ok', err: 'err', busy: 'busy', wait: '' }[j.status];
  return `<li data-imp="${j.id}">
    <span style="font-size:22px">${j.status === 'ok' || j.status === 'dup' ? '✅' : j.status === 'err' ? '⚠️' : '🎵'}</span>
    <div class="q-text">
      <div class="q-title">${esc(j.title || j.name)}</div>
      <div class="q-status ${cls}">${esc(j.msg)}</div>
      ${j.status === 'busy' ? `<div class="pbar"><div style="width:${Math.round(j.progress * 100)}%"></div></div>` : ''}
    </div>
  </li>`;
}

function renderQueueItem(job) {
  const li = document.querySelector(`[data-imp="${job.id}"]`);
  if (!li) return renderQueue();
  li.outerHTML = importItemHtml(job);
}

function renderQueue() {
  const items = [];
  for (const j of state.imports) items.push(importItemHtml(j));
  for (const q of state.queue) {
    const thumb = q.vid ? `https://i.ytimg.com/vi/${q.vid}/default.jpg` : PLACEHOLDER;
    const status = q.status === 'done'
      ? '<div class="q-status ok">Đã nhập vào thư viện</div>'
      : `<div class="q-status busy">${q.playlist ? 'Playlist · ' : ''}Đã gửi sang a-Shell · chờ nhập</div>`;
    items.push(`<li>
      <img class="cover sm" src="${esc(thumb)}" alt="" data-fallback="1">
      <div class="q-text"><div class="q-title">${esc(q.title || (q.playlist ? 'Playlist: ' : '') + q.url)}</div>${status}</div>
      <button class="q-x" data-qdel="${q.id}" aria-label="Xoá">✕</button>
    </li>`);
  }
  $('queueList').innerHTML = items.join('');
  $('queueEmpty').classList.toggle('hidden', items.length > 0);
}
// Ảnh bìa lỗi -> ảnh thay thế (không dùng onerror nội tuyến, để bật được CSP chặt).
document.addEventListener('error', (e) => {
  const t = e.target;
  if (t && t.tagName === 'IMG' && t.dataset.fallback && t.src !== PLACEHOLDER) t.src = PLACEHOLDER;
}, true);

$('queueList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-qdel]');
  if (!b) return;
  state.queue = state.queue.filter((q) => q.id !== b.dataset.qdel);
  await saveQueue();
  renderQueue();
});

// ================= THƯ VIỆN =================
function renderFolderSelects() {
  const opts = ['<option value="">Chưa phân loại</option>']
    .concat(state.folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`));
  const sel = $('importFolderSel');
  sel.innerHTML = opts.join('');
  sel.value = state.settings.importFolder && state.folders.some((f) => f.id === state.settings.importFolder) ? state.settings.importFolder : '';
}

function renderFolderBar() {
  const count = (fid) => state.songs.filter((s) => (fid === ALL ? true : fid === UNSORTED ? !s.folderId || !state.folders.some((f) => f.id === s.folderId) : s.folderId === fid)).length;
  const chip = (id, name, extra = '') =>
    `<button class="chip ${state.folder === id ? 'active' : ''} ${extra}" data-folder="${esc(id)}">${esc(name)}<span class="cnt">${count(id)}</span></button>`;
  const html = [chip(ALL, 'Tất cả'), chip(UNSORTED, 'Chưa phân loại')]
    .concat(state.folders.map((f) => chip(f.id, f.name)))
    .concat('<button class="chip add" id="btnAddFolder">＋ Folder</button>');
  $('folderBar').innerHTML = html.join('');
}

function visibleSongs() {
  const q = norm(state.search.trim());
  return state.songs
    .filter((s) => {
      if (state.folder === UNSORTED) { if (s.folderId && state.folders.some((f) => f.id === s.folderId)) return false; }
      else if (state.folder !== ALL && s.folderId !== state.folder) return false;
      if (q && !norm(s.title + ' ' + s.artist).includes(q)) return false;
      return true;
    })
    .sort(songComparator());
}

// ---- thứ tự sắp xếp (lưu riêng cho từng folder) ----
const sortMode = () => (state.settings.sorts && state.settings.sorts[state.folder]) || 'new';
const collator = new Intl.Collator('vi', { sensitivity: 'base', numeric: true });
function songComparator() {
  const mode = sortMode();
  if (mode === 'old') return (a, b) => a.addedAt - b.addedAt;
  if (mode === 'az') return (a, b) => collator.compare(a.title, b.title);
  if (mode === 'custom') {
    // Bài chưa có trong thứ tự tự sắp (vd mới nhập) nằm cuối, theo thời gian thêm.
    const order = state.orders[state.folder] || [];
    const idx = new Map(order.map((id, i) => [id, i]));
    return (a, b) => {
      const ia = idx.has(a.id) ? idx.get(a.id) : Infinity;
      const ib = idx.has(b.id) ? idx.get(b.id) : Infinity;
      return ia !== ib ? ia - ib : a.addedAt - b.addedAt;
    };
  }
  return (a, b) => b.addedAt - a.addedAt;
}
const isReorderable = () => sortMode() === 'custom' && !state.search.trim();

async function saveOrders() { await db.put('meta', state.orders, 'orders'); }

$('sortSel').addEventListener('change', async (e) => {
  const mode = e.target.value;
  // Thứ tự đang thấy (tính TRƯỚC khi đổi chế độ, bỏ qua ô tìm kiếm).
  const search = state.search;
  state.search = '';
  const shownIds = visibleSongs().map((s) => s.id);
  state.search = search;
  state.settings.sorts = { ...(state.settings.sorts || {}), [state.folder]: mode };
  // Chuyển sang "Tự sắp xếp" lần đầu: bắt đầu từ đúng thứ tự đang thấy.
  if (mode === 'custom' && !(state.orders[state.folder] || []).length) {
    state.orders[state.folder] = shownIds;
    await saveOrders();
  }
  await saveSettings();
  renderSongs();
  if (mode === 'custom') toast('Kéo biểu tượng ≡ để đổi thứ tự bài');
});

function renderSongs() {
  if (ro.li) return; // đang kéo đổi thứ tự: không vẽ lại danh sách giữa chừng
  const list = visibleSongs();
  const cur = player.currentId;
  const reorder = isReorderable();
  $('sortSel').value = sortMode();
  $('libHint').textContent = reorder
    ? 'Kéo biểu tượng ≡ để đổi thứ tự. Nhấn giữ bài rồi kéo lên folder để chuyển folder.'
    : sortMode() === 'custom' ? 'Xoá ô tìm kiếm để kéo đổi thứ tự.'
      : 'Mẹo: nhấn giữ một bài rồi kéo thả vào folder ở trên để chuyển folder.';
  $('songList').innerHTML = list.map((s, i) => `
    <li data-song="${esc(s.id)}" class="${s.id === cur ? 'playing' : ''}">
      ${reorder ? `<span class="s-num">${i + 1}</span>` : ''}
      <img class="cover md" src="${esc(coverUrl(s) || PLACEHOLDER)}" alt="">
      <div class="s-text">
        <div class="s-title">${s.id === cur ? '♪ ' : ''}${esc(s.title)}</div>
        <div class="s-sub">${esc([s.artist, fmtTime(s.duration), s.quality, state.folder === ALL ? folderName(s.folderId) : ''].filter(Boolean).join(' · '))}</div>
      </div>
      <button class="more" data-more="${esc(s.id)}" aria-label="Tuỳ chọn">⋯</button>
      ${reorder ? '<button class="handle" aria-label="Kéo để đổi thứ tự">≡</button>' : ''}
    </li>`).join('');
  const empty = $('libEmpty');
  empty.classList.toggle('hidden', list.length > 0);
  empty.textContent = state.songs.length ? 'Không có bài nào ở đây.' : 'Chưa có bài nào. Vào tab "Tải về" để thêm nhạc.';
  $('btnPlayAll').disabled = $('btnShuffleAll').disabled = list.length === 0;
}

function renderLibrary() {
  renderFolderBar();
  renderFolderSelects();
  renderSongs();
}

$('searchInput').addEventListener('input', (e) => { state.search = e.target.value; renderSongs(); });

// chọn folder / thêm folder / nhấn giữ folder để sửa
let chipPressTimer = null, chipLongPressed = false;
// iOS gửi thêm sự kiện chuột giả lập ngay sau mỗi lần chạm: bỏ qua chúng.
let lastTouchAt = 0;
document.addEventListener('touchstart', () => { lastTouchAt = Date.now(); }, { passive: true, capture: true });
document.addEventListener('touchend', () => { lastTouchAt = Date.now(); }, { passive: true, capture: true });
const isEmulatedMouse = () => Date.now() - lastTouchAt < 1000;
$('folderBar').addEventListener('click', async (e) => {
  if (chipLongPressed) { chipLongPressed = false; return; }
  if (e.target.closest('#btnAddFolder')) {
    const name = await promptSheet('Tên folder mới (vd: Nhạc trẻ, Bolero, Lofi…)', '', 'Tạo folder');
    if (!name) return;
    const f = { id: uid(), name, at: Date.now() };
    await db.put('folders', f);
    state.folders.push(f);
    state.folder = f.id;
    renderLibrary();
    toast(`Đã tạo folder "${name}"`);
    return;
  }
  const c = e.target.closest('[data-folder]');
  if (!c) return;
  state.folder = c.dataset.folder;
  renderFolderBar();
  renderSongs();
});
function chipPressStart(e) {
  if (e.type === 'mousedown' && isEmulatedMouse()) return;
  const c = e.target.closest('[data-folder]');
  chipLongPressed = false; // luôn reset, kể cả khi lần nhấn giữ trước không sinh click
  if (!c || c.dataset.folder === ALL || c.dataset.folder === UNSORTED) return;
  clearTimeout(chipPressTimer);
  chipPressTimer = setTimeout(() => { chipLongPressed = true; folderMenu(c.dataset.folder); }, 550);
}
function chipPressEnd(e) {
  if (e && e.type === 'mouseup' && isEmulatedMouse()) return;
  clearTimeout(chipPressTimer);
}
$('folderBar').addEventListener('touchstart', chipPressStart, { passive: true });
$('folderBar').addEventListener('touchend', chipPressEnd);
$('folderBar').addEventListener('touchmove', chipPressEnd, { passive: true });
$('folderBar').addEventListener('mousedown', chipPressStart);
$('folderBar').addEventListener('mouseup', chipPressEnd);
$('folderBar').addEventListener('contextmenu', (e) => e.preventDefault());

function folderMenu(fid) {
  const f = state.folders.find((x) => x.id === fid);
  if (!f) return;
  openSheet(`<h3>Folder: ${esc(f.name)}</h3>
    <button class="opt" id="fRename">✏️ Đổi tên folder</button>
    <button class="opt danger" id="fDelete">🗑 Xoá folder (giữ lại nhạc)</button>
    <button class="opt" id="fCancel" style="text-align:center">Huỷ</button>`, (sh) => {
    sh.querySelector('#fCancel').onclick = closeSheet;
    sh.querySelector('#fRename').onclick = async () => {
      closeSheet();
      const name = await promptSheet('Đổi tên folder', f.name, 'Lưu');
      if (!name) return;
      f.name = name;
      await db.put('folders', f);
      renderLibrary();
    };
    sh.querySelector('#fDelete').onclick = async () => {
      closeSheet();
      if (!(await confirmSheet(`Xoá folder "${f.name}"? Nhạc trong folder sẽ chuyển về "Chưa phân loại".`, 'Xoá folder'))) return;
      await db.deleteFolder(f.id);
      state.folders = state.folders.filter((x) => x.id !== f.id);
      state.songs.forEach((s) => { if (s.folderId === f.id) s.folderId = null; });
      if (state.folder === f.id) state.folder = ALL;
      if (state.settings.importFolder === f.id) state.settings.importFolder = null;
      // Dọn thứ tự sắp xếp của folder đã xoá.
      if (state.settings.sorts) delete state.settings.sorts[f.id];
      delete state.orders[f.id];
      await saveSettings();
      await saveOrders();
      renderLibrary();
    };
  });
}

async function moveSong(song, folderId) {
  if ((song.folderId || null) === (folderId || null)) return;
  song.folderId = folderId || null;
  await db.put('songs', song);
  renderLibrary();
  toast(`Đã chuyển "${song.title}" vào ${folderName(song.folderId)}`);
}

function songMenu(id) {
  const s = state.songs.find((x) => x.id === id);
  if (!s) return;
  openSheet(`<h3>${esc(s.title)}</h3>
    <button class="opt" id="mPlay">▶︎ Phát</button>
    <button class="opt" id="mNext">⤵︎ Phát tiếp theo</button>
    <button class="opt" id="mMove">📁 Chuyển folder</button>
    <button class="opt" id="mRename">✏️ Đổi tên bài</button>
    <button class="opt danger" id="mDelete">🗑 Xoá bài</button>
    <button class="opt" id="mCancel" style="text-align:center">Huỷ</button>`, (sh) => {
    sh.querySelector('#mCancel').onclick = closeSheet;
    sh.querySelector('#mPlay').onclick = () => { closeSheet(); playFromList(id); };
    sh.querySelector('#mNext').onclick = () => { closeSheet(); player.playNext(id); toast('Sẽ phát sau bài hiện tại'); };
    sh.querySelector('#mMove').onclick = () => {
      const opts = [{ id: null, name: 'Chưa phân loại' }].concat(state.folders);
      openSheet(`<h3>Chuyển "${esc(s.title)}" vào…</h3>` +
        opts.map((f, i) => `<button class="opt ${(s.folderId || null) === f.id ? 'sel' : ''}" data-i="${i}">📁 ${esc(f.name)}</button>`).join('') +
        '<button class="opt" id="mvNew">＋ Folder mới…</button><button class="opt" id="mvCancel" style="text-align:center">Huỷ</button>', (sh2) => {
        sh2.querySelectorAll('[data-i]').forEach((b) => { b.onclick = () => { closeSheet(); moveSong(s, opts[+b.dataset.i].id); }; });
        sh2.querySelector('#mvCancel').onclick = closeSheet;
        sh2.querySelector('#mvNew').onclick = async () => {
          closeSheet();
          const name = await promptSheet('Tên folder mới', '', 'Tạo và chuyển');
          if (!name) return;
          const f = { id: uid(), name, at: Date.now() };
          await db.put('folders', f);
          state.folders.push(f);
          moveSong(s, f.id);
        };
      });
    };
    sh.querySelector('#mRename').onclick = async () => {
      closeSheet();
      const name = await promptSheet('Đổi tên bài', s.title, 'Lưu');
      if (!name) return;
      s.title = name;
      await db.put('songs', s);
      renderSongs();
      player.refreshMeta();
    };
    sh.querySelector('#mDelete').onclick = async () => {
      closeSheet();
      if (!(await confirmSheet(`Xoá "${s.title}" khỏi iPhone? Không khôi phục được.`, 'Xoá bài'))) return;
      await player.removeSong(s.id);
      await db.deleteSong(s.id);
      state.songs = state.songs.filter((x) => x.id !== s.id);
      dropCoverUrl(s.id);
      renderLibrary();
      toast('Đã xoá');
    };
  });
}

function playFromList(id, shuffle = false) {
  const list = visibleSongs().map((s) => s.id);
  const idx = Math.max(0, list.indexOf(id));
  player.playList(list, idx, shuffle);
}

$('btnPlayAll').addEventListener('click', () => {
  const list = visibleSongs().map((s) => s.id);
  if (list.length) player.playList(list, 0, false);
});
$('btnShuffleAll').addEventListener('click', () => {
  const list = visibleSongs().map((s) => s.id);
  if (list.length) player.playList(list, Math.floor(Math.random() * list.length), true);
});

// ---- chạm, nhấn giữ, kéo thả bài vào folder ----
const drag = { timer: null, active: false, song: null, ghost: null, x0: 0, y0: 0, hover: null, li: null, suppressClick: false };

function chipAt(x, y) {
  const el = document.elementFromPoint(x, y);
  const c = el && el.closest('[data-folder]');
  return c && c.dataset.folder !== ALL ? c : null;
}
function dragStart(li, x, y) {
  drag.li = li;
  drag.song = state.songs.find((s) => s.id === li.dataset.song);
  drag.x0 = x; drag.y0 = y;
  drag.liTop = li.getBoundingClientRect().top;
  drag.active = false;
  clearTimeout(drag.timer);
  drag.timer = setTimeout(() => {
    drag.timer = null;
    if (!drag.song) return;
    // Nếu trang vừa cuộn trong lúc giữ (vị trí bài đã đổi) thì không bắt đầu kéo.
    if (Math.abs(li.getBoundingClientRect().top - drag.liTop) > 2) return;
    drag.active = true;
    li.classList.add('pressing');
    if (navigator.vibrate) navigator.vibrate(15);
    const g = document.createElement('div');
    g.className = 'drag-ghost';
    g.textContent = '🎵 ' + drag.song.title;
    document.body.appendChild(g);
    drag.ghost = g;
    dragMove(x, y);
  }, 450);
}
function dragMove(x, y, e) {
  if (drag.active) {
    if (e && e.cancelable) e.preventDefault();
    drag.ghost.style.left = x + 'px';
    drag.ghost.style.top = y + 'px';
    const c = chipAt(x, y);
    if (c !== drag.hover) {
      if (drag.hover) drag.hover.classList.remove('drop-hover');
      if (c) c.classList.add('drop-hover');
      drag.hover = c;
    }
  } else if (drag.timer && (Math.abs(x - drag.x0) > 6 || Math.abs(y - drag.y0) > 6)) {
    // Ngưỡng 6px: nhỏ hơn ngưỡng bắt đầu cuộn của iOS (~10px), nên khi ngón tay rung nhẹ
    // mà trang bắt đầu cuộn thì việc kéo đã bị huỷ trước, không bao giờ vừa cuộn vừa kéo.
    clearTimeout(drag.timer);
    drag.timer = null;
  }
}
function dragEnd(x, y, e) {
  clearTimeout(drag.timer);
  drag.timer = null;
  if (!drag.active) return;
  if (e && e.cancelable) e.preventDefault();
  drag.suppressClick = true;
  setTimeout(() => { drag.suppressClick = false; }, 400);
  const song = drag.song;
  const target = drag.hover;
  const moved = Math.abs(x - drag.x0) > 10 || Math.abs(y - drag.y0) > 10;
  if (drag.hover) drag.hover.classList.remove('drop-hover');
  if (drag.ghost) drag.ghost.remove();
  if (drag.li) drag.li.classList.remove('pressing');
  Object.assign(drag, { active: false, ghost: null, hover: null, li: null, song: null });
  if (target && song) {
    const fid = target.dataset.folder;
    moveSong(song, fid === UNSORTED ? null : fid);
  } else if (song && !moved) {
    songMenu(song.id); // nhấn giữ không kéo = mở menu
  }
}
const songList = $('songList');
songList.addEventListener('touchstart', (e) => {
  const li = e.target.closest('li[data-song]');
  if (!li || e.target.closest('.more, .handle') || e.touches.length > 1) return;
  dragStart(li, e.touches[0].clientX, e.touches[0].clientY);
}, { passive: true });
// touchmove phải gắn vào document, không passive, để chặn cuộn khi đang kéo.
document.addEventListener('touchmove', (e) => {
  if (!drag.timer && !drag.active) return;
  dragMove(e.touches[0].clientX, e.touches[0].clientY, e);
}, { passive: false });
document.addEventListener('touchend', (e) => {
  if (!drag.timer && !drag.active) return;
  const t = e.changedTouches[0];
  dragEnd(t.clientX, t.clientY, e);
}, { passive: false });
document.addEventListener('touchcancel', () => {
  clearTimeout(drag.timer); drag.timer = null;
  if (drag.active) {
    if (drag.hover) drag.hover.classList.remove('drop-hover');
    if (drag.ghost) drag.ghost.remove();
    if (drag.li) drag.li.classList.remove('pressing');
    Object.assign(drag, { active: false, ghost: null, hover: null, li: null, song: null });
  }
});
// chuột (để dùng thử trên máy tính)
songList.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || isEmulatedMouse()) return;
  const li = e.target.closest('li[data-song]');
  if (!li || e.target.closest('.more, .handle')) return;
  dragStart(li, e.clientX, e.clientY);
});
document.addEventListener('mousemove', (e) => { if (!isEmulatedMouse() && (drag.timer || drag.active)) dragMove(e.clientX, e.clientY, e); });
document.addEventListener('mouseup', (e) => { if (!isEmulatedMouse() && (drag.timer || drag.active)) dragEnd(e.clientX, e.clientY, e); });
songList.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- kéo biểu tượng ≡ để đổi thứ tự bài (chế độ "Tự sắp xếp") ----
const ro = { li: null, startY: 0, lastY: 0, scrollTimer: null };
function reorderStart(li, y) {
  ro.li = li;
  ro.lastY = y;
  li.classList.add('reordering');
  if (navigator.vibrate) navigator.vibrate(10);
  // Tự cuộn khi kéo sát mép trên/dưới màn hình.
  ro.scrollTimer = setInterval(() => {
    const top = 140, bottom = window.innerHeight - 170;
    if (ro.lastY < top) { window.scrollBy(0, -10); reorderMove(ro.lastY); }
    else if (ro.lastY > bottom) { window.scrollBy(0, 10); reorderMove(ro.lastY); }
  }, 30);
}
function reorderMove(y) {
  if (!ro.li) return;
  ro.lastY = y;
  // Đổi chỗ với bài bên cạnh khi ngón tay vượt qua giữa bài đó.
  const prev = ro.li.previousElementSibling;
  const next = ro.li.nextElementSibling;
  if (prev) {
    const r = prev.getBoundingClientRect();
    if (y < r.top + r.height / 2) { songList.insertBefore(ro.li, prev); renumber(); return; }
  }
  if (next) {
    const r = next.getBoundingClientRect();
    if (y > r.top + r.height / 2) { songList.insertBefore(next, ro.li); renumber(); }
  }
}
function renumber() {
  songList.querySelectorAll('li[data-song] .s-num').forEach((n, i) => { n.textContent = i + 1; });
}
async function reorderEnd() {
  if (!ro.li) return;
  clearInterval(ro.scrollTimer);
  ro.li.classList.remove('reordering');
  ro.li = null;
  drag.suppressClick = true;
  setTimeout(() => { drag.suppressClick = false; }, 400);
  const ids = [...songList.querySelectorAll('li[data-song]')].map((l) => l.dataset.song);
  const old = state.orders[state.folder] || [];
  // Giữ lại id của bài không hiện ở đây (phòng trường hợp), đặt sau cùng.
  state.orders[state.folder] = ids.concat(old.filter((id) => !ids.includes(id) && state.songs.some((s) => s.id === id)));
  await saveOrders();
  renderSongs();
}
songList.addEventListener('touchstart', (e) => {
  const h = e.target.closest('.handle');
  if (!h || e.touches.length > 1) return;
  e.preventDefault();
  reorderStart(h.closest('li[data-song]'), e.touches[0].clientY);
}, { passive: false });
document.addEventListener('touchmove', (e) => {
  if (!ro.li) return;
  if (e.cancelable) e.preventDefault();
  reorderMove(e.touches[0].clientY);
}, { passive: false });
document.addEventListener('touchend', () => { if (ro.li) reorderEnd(); });
document.addEventListener('touchcancel', () => { if (ro.li) reorderEnd(); });
songList.addEventListener('mousedown', (e) => {
  const h = e.target.closest('.handle');
  if (!h || e.button !== 0 || isEmulatedMouse()) return;
  e.preventDefault();
  reorderStart(h.closest('li[data-song]'), e.clientY);
});
document.addEventListener('mousemove', (e) => { if (ro.li && !isEmulatedMouse()) reorderMove(e.clientY); });
document.addEventListener('mouseup', () => { if (ro.li && !isEmulatedMouse()) reorderEnd(); });

songList.addEventListener('click', (e) => {
  if (drag.suppressClick || e.target.closest('.handle')) return;
  const more = e.target.closest('[data-more]');
  if (more) return songMenu(more.dataset.more);
  const li = e.target.closest('li[data-song]');
  if (li) playFromList(li.dataset.song);
});

// ---- hẹn giờ tắt ----
$('btnSleep').addEventListener('click', () => {
  const opts = [[0, 'Tắt hẹn giờ'], [15, '15 phút'], [30, '30 phút'], [45, '45 phút'], [60, '1 giờ'], [90, '1 giờ 30 phút'], ['end', 'Hết bài này']];
  openSheet('<h3>Hẹn giờ dừng phát nhạc</h3>' +
    opts.map(([v, t], i) => `<button class="opt" data-sl="${i}">⏾ ${t}</button>`).join('') +
    '<button class="opt" id="slCancel" style="text-align:center">Huỷ</button>', (sh) => {
    sh.querySelectorAll('[data-sl]').forEach((b) => { b.onclick = () => { closeSheet(); player.setSleep(opts[+b.dataset.sl][0]); }; });
    sh.querySelector('#slCancel').onclick = closeSheet;
  });
});

// ================= CÀI ĐẶT =================
async function renderStorage() {
  const used = state.songs.reduce((a, s) => a + (s.size || 0), 0);
  let txt = `${state.songs.length} bài · nhạc chiếm ${fmtSize(used)}`;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota) txt += ` · còn trống khoảng ${fmtSize(Math.max(0, est.quota - est.usage))}`;
    }
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      txt += p ? ' · ✅ lưu cố định' : '';
    }
  } catch (_) { /* bỏ qua */ }
  $('storageInfo').textContent = txt;
}

// ================= KHỞI ĐỘNG =================
async function init() {
  // Chống bị nhúng vào trang khác (clickjacking): app chỉ chạy khi mở trực tiếp.
  if (window.top !== window.self) {
    document.body.textContent = 'X music chỉ chạy khi mở trực tiếp.';
    return;
  }
  $('versionInfo').textContent = `${APP_NAME} v${APP_VERSION}`;
  try {
    const [songs, folders, settings, queue, orders] = await Promise.all([
      db.getAll('songs'), db.getAll('folders'), db.get('meta', 'settings'), db.get('meta', 'queue'), db.get('meta', 'orders'),
    ]);
    if (orders && typeof orders === 'object') state.orders = orders;
    state.songs = songs || [];
    state.folders = (folders || []).sort((a, b) => (a.at || 0) - (b.at || 0));
    if (settings) Object.assign(state.settings, settings);
    state.queue = Array.isArray(queue) ? queue : [];
  } catch (err) {
    console.error(err);
    toast('Không mở được bộ nhớ của app: ' + (err.message || err), 6000);
  }
  $('qualitySel').value = state.settings.quality;
  renderLibrary();
  renderQueue();
  showTab(state.songs.length ? 'library' : 'download');
  await player.restore();
  // Xin iOS giữ dữ liệu cố định (không tự dọn).
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  fillQueueTitles();
}

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
init();

// Cho phép kiểm thử tự động.
window.__dyt = { state, parseLinks, videoIdOf, parseFileName, isPlaylistUrl, shortcutUrl, player, renderLibrary };
