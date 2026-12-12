// Only the small revision lives in chrome.storage.local. Its parity selects one
// of two IDB slots. Publishing the pointer together with settings makes a failed
// restore/revoke keep the previous learning snapshot and its associated settings.
(() => {
  const REVISION_KEY = 'learningMemoryRevision';
  const DB_NAME = 'abema-comment-analyzer-learning';
  const STORE = 'snapshots';
  const LOCK = 'abema-learning-memory';
  let connection, needsCleanup = true;

  function open() {
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); connection = undefined; };
          db.onclose = () => { connection = undefined; };
          resolve(db);
        };
      });
      connection.catch(() => { connection = undefined; });
    }
    return connection;
  }

  async function transaction(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error('学習データの保存処理が中断されました。'));
    });
  }

  async function withLock(action) {
    return navigator.locks.request(LOCK, async () => {
      const local = chrome.storage.local;
      const state = await local.get(['learningMemory', REVISION_KEY]);
      let revision = state[REVISION_KEY] ?? 0;
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('学習データのリビジョンが不正です。');
      const store = {
        async read() {
          if (!revision) return undefined;
          const memory = await transaction('readonly', data => data.get(revision % 2));
          if (memory === undefined) throw new Error('保存した学習データを読み込めません。');
          return memory;
        },
        // A transfer can stage the model before replacing comments. The model
        // becomes visible only when the accompanying storage.local keys commit.
        async write(memory, extra = {}, beforePublish) {
          const next = revision + 1;
          needsCleanup = true;
          await transaction('readwrite', data => data.put(memory, next % 2));
          if (beforePublish) await beforePublish();
          await local.set({...extra, [REVISION_KEY]:next});
          revision = next;
        }
      };
      try {
        if (Object.hasOwn(state, 'learningMemory')) {
          // Retain the legacy source until both IDB and the pointer have committed.
          // A crash before remove simply repeats this replacement on the next run.
          await store.write(state.learningMemory);
          await local.remove('learningMemory');
        }
        return await action(store);
      } finally {
        // Drop an abandoned stage or superseded snapshot. Retry after a failed
        // cleanup or interrupted write the next time this context takes the lock.
        if (needsCleanup) {
          try {
            await transaction('readwrite', data => revision ? data.delete((revision + 1) % 2) : data.clear());
            needsCleanup = false;
          } catch (error) { console.warn('[ABEMA] 学習データの旧コピーを整理できませんでした', error); }
        }
      }
    });
  }
  globalThis.ABEMALearningMemoryStore = { REVISION_KEY, withLock, read: () => withLock(store => store.read()) };
})();
