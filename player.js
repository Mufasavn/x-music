// Trình phát nhạc: phát ngầm, điều khiển ở màn hình khoá, ngẫu nhiên, lặp lại, hẹn giờ tắt.
import { fmtTime, toast } from './util.js';

const $ = (id) => document.getElementById(id);
const SAVE_KEY = 'dyt-player';
const PLAY = '▶︎', PAUSE = '⏸︎';

// File WAV im lặng rất ngắn: dùng để "mở khoá" âm thanh trên iOS ngay trong lần chạm đầu tiên.
function silentWavUrl() {
  const n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Player {
  constructor(o) {
    this.o = o;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.base = [];      // danh sách gốc (theo thứ tự thư viện)
    this.queue = [];     // thứ tự phát thực tế
    this.pos = -1;
    this.shuffle = false;
    this.repeat = 'off'; // off | all | one
    this.currentId = null;
    this.url = null;
    this.unlocked = false;
    this.loadToken = 0;
    this.seeking = false;
    this.sleepAt = 0;
    this.sleepEnd = false;
    this.lastSave = 0;
    this.artCache = new Map(); // song id -> data: URL ảnh bìa cho màn hình khoá
    this.bindUI();
    this.bindAudio();
    this.bindMediaSession();
    setInterval(() => this.tickSleep(), 1000);
  }

  // ---------- điều khiển ----------
  unlock() {
    // Phải gọi đồng bộ trong sự kiện chạm của người dùng: iOS chỉ cho phát
    // tự động (sau await) khi phần tử audio đã từng được play() trong lần chạm.
    if (this.unlocked) return;
    this.unlocked = true;
    try {
      const restoredSrc = this.audio.src;
      if (!restoredSrc) this.audio.src = silentWavUrl();
      else this.audio.muted = true; // bài khôi phục: phát câm 1 nhịp để mở khoá
      const p = this.audio.play();
      const done = () => {
        // Bài khôi phục chỉ phát để mở khoá: dừng lại (nếu chưa bị bài mới thay thế),
        // rồi mới bỏ tắt tiếng, để không bao giờ nghe thấy bài cũ.
        if (restoredSrc && this.audio.src === restoredSrc) this.audio.pause();
        this.audio.muted = false;
      };
      if (p && p.then) p.then(done, done); else done();
    } catch (_) { this.audio.muted = false; }
  }

  playList(ids, index, shuffle) {
    if (!ids.length) return;
    this.unlock();
    this.base = ids.slice();
    this.shuffle = !!shuffle;
    const start = ids[index] || ids[0];
    this.queue = this.shuffle ? [start, ...shuffled(ids.filter((x) => x !== start))] : ids.slice();
    this.load(this.queue.indexOf(start), true);
  }

  playNext(id) {
    if (!this.currentId) { this.playList([id], 0, false); return; }
    this.queue = this.queue.filter((x, i) => x !== id || i === this.pos);
    if (id === this.currentId) return;
    this.pos = this.queue.indexOf(this.currentId);
    this.queue.splice(this.pos + 1, 0, id);
    if (!this.base.includes(id)) this.base.splice(this.base.indexOf(this.currentId) + 1, 0, id);
    this.save(true);
  }

  async load(pos, autoplay, startTime = 0) {
    if (pos < 0 || pos >= this.queue.length) return;
    const token = ++this.loadToken;
    const id = this.queue[pos];
    const song = this.o.getSong(id);
    let blob = null;
    try { blob = song ? await this.o.getAudio(id) : null; } catch (_) { blob = null; }
    if (token !== this.loadToken) return;
    if (!blob) {
      // Bài bị mất: bỏ khỏi danh sách và thử bài kế.
      this.queue.splice(pos, 1);
      this.base = this.base.filter((x) => x !== id);
      if (pos < this.queue.length) return this.load(pos, autoplay);
      this.stop();
      return;
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.pos = pos;
    this.currentId = id;
    this.pendingSeek = startTime > 0 ? startTime : 0;
    this.audio.src = this.url;
    this.audio.load();
    this.updateMeta();
    this.updateUI();
    this.save(true);
    this.o.onChange();
    if (autoplay) {
      try { await this.audio.play(); }
      catch (err) { if (err && err.name !== 'AbortError') console.warn('play', err); this.updatePlayBtn(); }
    }
  }

  toggle() {
    if (!this.currentId) return;
    if (this.audio.paused) {
      const p = this.audio.play();
      if (p && p.catch) p.catch((e) => console.warn(e));
    } else this.audio.pause();
  }

  next(auto = false) {
    if (!this.queue.length) return;
    if (auto && this.repeat === 'one') {
      this.audio.currentTime = 0;
      this.audio.play().catch(() => {});
      return;
    }
    if (this.pos + 1 < this.queue.length) return this.load(this.pos + 1, true);
    if (this.repeat === 'all' || !auto) {
      if (this.shuffle) this.queue = shuffled(this.base);
      return this.load(0, true);
    }
    // hết danh sách
    this.audio.pause();
    this.audio.currentTime = 0;
    this.updatePlayBtn();
  }

  prev() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 3 || this.pos <= 0) {
      if (this.pos <= 0 && this.repeat === 'all' && this.audio.currentTime <= 3 && this.queue.length > 1) {
        return this.load(this.queue.length - 1, true);
      }
      this.audio.currentTime = 0;
      return;
    }
    this.load(this.pos - 1, true);
  }

  stop() {
    this.loadToken++;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
    this.currentId = null;
    this.pos = -1;
    this.queue = [];
    this.base = [];
    this.updateUI();
    this.save(true);
    this.o.onChange();
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    if (this.currentId) {
      this.queue = this.shuffle
        ? [this.currentId, ...shuffled(this.base.filter((x) => x !== this.currentId))]
        : this.base.slice();
      this.pos = this.queue.indexOf(this.currentId);
    }
    toast(this.shuffle ? 'Bật phát ngẫu nhiên' : 'Tắt phát ngẫu nhiên', 1500);
    this.updateUI();
    this.save(true);
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat];
    toast({ off: 'Tắt lặp lại', all: 'Lặp lại cả danh sách', one: 'Lặp lại 1 bài' }[this.repeat], 1500);
    this.updateUI();
    this.save(true);
  }

  async removeSong(id) {
    const wasCurrent = id === this.currentId;
    const wasPlaying = wasCurrent && !this.audio.paused;
    const idx = this.queue.indexOf(id);
    this.base = this.base.filter((x) => x !== id);
    if (idx === -1) return;
    this.queue.splice(idx, 1);
    if (!wasCurrent) {
      if (idx < this.pos) this.pos--;
      this.save(true);
      return;
    }
    if (!this.queue.length) { this.stop(); return; }
    const nextPos = Math.min(idx, this.queue.length - 1);
    this.audio.pause();
    await this.load(nextPos, wasPlaying);
  }

  // ---------- hẹn giờ tắt ----------
  setSleep(minutes) {
    this.sleepEnd = minutes === 'end';
    this.sleepAt = typeof minutes === 'number' && minutes > 0 ? Date.now() + minutes * 60000 : 0;
    this.tickSleep();
    if (minutes === 0) toast('Đã tắt hẹn giờ');
    else if (this.sleepEnd) toast('Sẽ dừng khi hết bài này');
    else toast(`Sẽ dừng sau ${minutes} phút`);
  }

  tickSleep() {
    const badge = $('sleepBadge');
    const btn = $('btnSleep');
    if (this.sleepAt && Date.now() >= this.sleepAt) {
      this.sleepAt = 0;
      this.audio.pause();
    }
    if (this.sleepAt) {
      badge.textContent = '⏾ ' + fmtTime((this.sleepAt - Date.now()) / 1000);
      badge.classList.remove('hidden');
    } else if (this.sleepEnd) {
      badge.textContent = '⏾ hết bài này';
      badge.classList.remove('hidden');
    } else badge.classList.add('hidden');
    btn.classList.toggle('on', !!(this.sleepAt || this.sleepEnd));
  }

  // ---------- lưu / khôi phục ----------
  save(force) {
    const now = Date.now();
    if (!force && now - this.lastSave < 5000) return;
    this.lastSave = now;
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify({
        base: this.base, queue: this.queue, pos: this.pos, shuffle: this.shuffle,
        repeat: this.repeat, time: this.currentId ? this.audio.currentTime || 0 : 0,
      }));
    } catch (_) { /* bỏ qua */ }
  }

  async restore() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null'); } catch (_) { s = null; }
    if (!s) return this.updateUI();
    this.shuffle = !!s.shuffle;
    this.repeat = ['off', 'all', 'one'].includes(s.repeat) ? s.repeat : 'off';
    const exists = (id) => !!this.o.getSong(id);
    const cur = s.queue && s.queue[s.pos];
    this.base = (s.base || []).filter(exists);
    this.queue = (s.queue || []).filter(exists);
    const pos = cur ? this.queue.indexOf(cur) : -1;
    if (pos >= 0) await this.load(pos, false, s.time || 0);
    else this.updateUI();
  }

  // ---------- giao diện ----------
  bindUI() {
    $('miniPlay').addEventListener('click', () => { this.unlocked = true; this.toggle(); });
    $('btnPlay').addEventListener('click', () => { this.unlocked = true; this.toggle(); });
    $('miniNext').addEventListener('click', () => { this.unlock(); this.next(); });
    $('btnNext').addEventListener('click', () => { this.unlock(); this.next(); });
    $('btnPrev').addEventListener('click', () => { this.unlock(); this.prev(); });
    $('btnShuffle').addEventListener('click', () => this.toggleShuffle());
    $('btnRepeat').addEventListener('click', () => this.cycleRepeat());
    const open = () => { $('player').classList.remove('hidden'); $('player').setAttribute('aria-hidden', 'false'); };
    $('miniOpen').addEventListener('click', open);
    $('miniCover').addEventListener('click', open);
    $('playerClose').addEventListener('click', () => { $('player').classList.add('hidden'); $('player').setAttribute('aria-hidden', 'true'); });
    const seek = $('seek');
    seek.addEventListener('input', () => {
      this.seeking = true;
      seek.style.setProperty('--p', seek.value / 10 + '%');
      const d = this.audio.duration;
      if (Number.isFinite(d)) $('tCur').textContent = fmtTime((seek.value / 1000) * d);
    });
    seek.addEventListener('change', () => {
      const d = this.audio.duration;
      if (Number.isFinite(d)) this.audio.currentTime = (seek.value / 1000) * d;
      this.seeking = false;
    });
    // Nếu thao tác kéo bị ngắt (không có sự kiện change) thì vẫn thoát chế độ tua.
    const endSeek = () => setTimeout(() => { this.seeking = false; this.updateTime(); }, 300);
    ['touchend', 'touchcancel', 'pointerup', 'pointercancel', 'blur'].forEach((ev) => seek.addEventListener(ev, endSeek));
    window.addEventListener('pagehide', () => this.save(true));
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.save(true); });
  }

  bindAudio() {
    const a = this.audio;
    a.addEventListener('play', () => { this.updatePlayBtn(); this.setMsState(); });
    a.addEventListener('pause', () => { this.updatePlayBtn(); this.setMsState(); this.save(true); });
    a.addEventListener('ended', () => {
      if (this.sleepEnd) { this.sleepEnd = false; this.tickSleep(); this.updatePlayBtn(); return; }
      this.next(true);
    });
    a.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek && Number.isFinite(a.duration)) {
        a.currentTime = Math.min(this.pendingSeek, Math.max(0, a.duration - 1));
      }
      this.pendingSeek = 0;
      this.updateTime();
      this.setPosition();
    });
    a.addEventListener('timeupdate', () => { this.updateTime(); this.tickSleep(); this.save(false); });
    a.addEventListener('seeked', () => this.setPosition());
    a.addEventListener('error', () => {
      if (!this.currentId) return;
      console.warn('audio error', a.error);
      toast('Không phát được bài này');
    });
  }

  bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (k, fn) => { try { ms.setActionHandler(k, fn); } catch (_) { /* không hỗ trợ */ } };
    set('play', () => this.audio.play().catch(() => {}));
    set('pause', () => this.audio.pause());
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekto', (d) => { if (Number.isFinite(d.seekTime)) { this.audio.currentTime = d.seekTime; this.setPosition(); } });
  }

  setMsState() {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = this.currentId ? (this.audio.paused ? 'paused' : 'playing') : 'none';
  }

  setPosition() {
    const a = this.audio;
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!Number.isFinite(a.duration) || a.duration <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: a.duration, playbackRate: a.playbackRate || 1, position: Math.min(a.currentTime, a.duration) }); }
    catch (_) { /* bỏ qua */ }
  }

  updateMeta() {
    const s = this.currentId && this.o.getSong(this.currentId);
    if (!s || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    // Màn hình khoá iOS tải ảnh bìa bên ngoài trang, không đọc được blob: URL → dùng data: URL.
    const art = this.artCache.get(s.id);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.title,
      artist: s.artist || '',
      album: this.o.folderName(s.folderId),
      artwork: art ? [{ src: art, sizes: '320x180', type: 'image/jpeg' }] : [],
    });
    if (!art && s.cover) {
      const id = s.id;
      const r = new FileReader();
      r.onload = () => {
        this.artCache.set(id, r.result);
        if (this.currentId === id) this.updateMeta();
      };
      r.readAsDataURL(s.cover);
    }
  }

  refreshMeta() { this.updateMeta(); this.updateUI(); }

  updatePlayBtn() {
    const icon = this.audio.paused ? PLAY : PAUSE;
    $('miniPlay').textContent = icon;
    $('btnPlay').textContent = icon;
  }

  updateTime() {
    const a = this.audio;
    const d = Number.isFinite(a.duration) ? a.duration : 0;
    const t = a.currentTime || 0;
    $('miniBar').style.width = d ? (t / d) * 100 + '%' : '0';
    if (!this.seeking) {
      $('seek').value = d ? Math.round((t / d) * 1000) : 0;
      $('seek').style.setProperty('--p', (d ? (t / d) * 100 : 0) + '%');
      $('tCur').textContent = fmtTime(t);
    }
    $('tDur').textContent = fmtTime(d);
  }

  updateUI() {
    const s = this.currentId && this.o.getSong(this.currentId);
    document.body.classList.toggle('has-mini', !!s);
    $('miniPlayer').classList.toggle('hidden', !s);
    if (!s) {
      $('player').classList.add('hidden');
      return;
    }
    const cover = this.o.coverUrl(s) || this.o.placeholder;
    $('miniCover').src = cover;
    $('playerCover').src = cover;
    $('miniTitle').textContent = s.title;
    $('miniArtist').textContent = s.artist || '';
    $('playerTitle').textContent = s.title;
    $('playerArtist').textContent = s.artist || '';
    $('playerFolder').textContent = '📁 ' + this.o.folderName(s.folderId);
    $('btnShuffle').classList.toggle('on', this.shuffle);
    const rb = $('btnRepeat');
    rb.classList.toggle('on', this.repeat !== 'off');
    rb.classList.toggle('repeat-one', this.repeat === 'one');
    this.updatePlayBtn();
    this.updateTime();
  }
}
