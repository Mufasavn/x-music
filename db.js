// IndexedDB: lưu nhạc ngay trên iPhone để nghe offline.
// Stores: songs (thông tin bài), audio (file nhạc, key = song id), folders, meta (cài đặt, hàng chờ).
const DB_NAME = 'download-yt';
const DB_VERSION = 1;
let dbPromise = null;

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('songs')) {
          const s = db.createObjectStore('songs', { keyPath: 'id' });
          s.createIndex('vid', 'vid', { unique: false });
        }
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
        if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onsuccess = () => {
        const db = req.result;
        // Nếu kết nối bị đóng (vd iOS dọn), lần sau mở lại.
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => console.warn('IndexedDB blocked');
    });
  }
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export async function getAll(store) {
  const db = await openDB();
  return reqP(db.transaction(store).objectStore(store).getAll());
}

export async function get(store, key) {
  const db = await openDB();
  return reqP(db.transaction(store).objectStore(store).get(key));
}

export async function put(store, value, key) {
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  if (key === undefined) tx.objectStore(store).put(value);
  else tx.objectStore(store).put(value, key);
  return txDone(tx);
}

export async function del(store, key) {
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  return txDone(tx);
}

export async function findSongByVid(vid) {
  const db = await openDB();
  return reqP(db.transaction('songs').objectStore('songs').index('vid').get(vid));
}

// Lưu bài + file nhạc trong 1 giao dịch để không bao giờ có bài thiếu file.
export async function addSong(song, audioBlob) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('audio').put(audioBlob, song.id);
  tx.objectStore('songs').put(song);
  return txDone(tx);
}

export async function deleteSong(id) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('songs').delete(id);
  tx.objectStore('audio').delete(id);
  return txDone(tx);
}

// Xoá folder: các bài trong folder chuyển về "Chưa phân loại" (không xoá nhạc).
export async function deleteFolder(folderId) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'folders'], 'readwrite');
  const done = txDone(tx);
  // Dùng cursor (callback) để giao dịch không tự đóng giữa chừng.
  tx.objectStore('songs').openCursor().onsuccess = (e) => {
    const cur = e.target.result;
    if (!cur) return;
    if (cur.value.folderId === folderId) cur.update({ ...cur.value, folderId: null });
    cur.continue();
  };
  tx.objectStore('folders').delete(folderId);
  return done;
}
