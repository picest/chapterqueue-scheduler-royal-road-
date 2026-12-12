// ChapterQueue v4.0 — Hardened IndexedDB body store (works in Side Panel & MV3 SW)
const CQDB = (() => {
  const DB_NAME = "ChapterQueueV4DB";
  const DB_VERSION = 1;
  const STORE = "chapterBodies";

  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      req.onblocked = () => reject(new Error("IndexedDB open blocked by another connection."));
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function putBodiesBatch(items) {
    if (!items || !items.length) return;
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const now = Date.now();
      for (const it of items) {
        store.put({
          id: it.id,
          contentHtml: it.contentHtml,
          contentHash: it.contentHash,
          updatedAt: now
        });
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("IDB write error")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("IDB write aborted")); };
    });
  }

  async function getBody(id) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(id);
      let result = null;
      req.onsuccess = () => { result = req.result || null; };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = () => { db.close(); reject(tx.error || req.error); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("IDB read aborted")); };
    });
  }

  async function deleteBodies(ids) {
    if (!ids || !ids.length) return;
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("IDB delete error")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("IDB delete aborted")); };
    });
  }

  async function clearAll() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("IDB clear error")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("IDB clear aborted")); };
    });
  }

  return { putBodiesBatch, getBody, deleteBodies, clearAll };
})();
