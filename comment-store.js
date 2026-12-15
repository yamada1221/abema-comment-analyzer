// Comment history in IndexedDB (#27).
//
// Until v0.13.3 every save read the whole `comments` array from chrome.storage.local,
// de-duplicated, sorted, pruned to 30 days / 100,000 records and wrote it back. Every
// write also broadcast the full old and new arrays to every extension page and content
// script through storage.onChanged. Under busy programs the service worker was
// restarted mid-save ("Receiving end does not exist" / "message channel closed").
//
// Here each save only puts the new records. Records are keyed like the old
// de-duplication, so a repeated comment replaces its earlier copy. Nothing is pruned
// automatically. Readers are told about changes through a tiny `commentStoreRevision`
// key in chrome.storage.local instead of the comments themselves.
//
// Pages and the service worker share this database (same extension origin). Content
// scripts run in the page's origin and must not use it; they go through messages.
(function (root) {
  'use strict';

  const DB_NAME = 'abema-comment-analyzer';
  const DB_VERSION = 1;
  const STORE = 'comments';
  const REVISION_KEY = 'commentStoreRevision';
  const HISTORY_LOCK = 'abema-comment-history';
  // v7: comments moved from chrome.storage.local to IndexedDB.
  const STORAGE_SCHEMA_VERSION = 7;
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Automatic analysis (auto tags, learned mutes) keeps the working set it had while
  // history was pruned, so its cost does not grow with the stored history.
  const ANALYSIS_DAYS = 30;
  const ANALYSIS_LIMIT = 100000;

  function keyOf(comment) {
    return String(comment.id || `${comment.userId}:${comment.createdAtMs || comment.observedAt}:${comment.message}`);
  }

  function timeOf(comment) {
    const time = Number(comment.createdAtMs || comment.observedAt || 0);
    return Number.isFinite(time) ? time : 0;
  }

  function toRecord(comment, seq) {
    return { ...comment, _k: keyOf(comment), _t: timeOf(comment), _s: seq };
  }

  function fromRecord(record) {
    const { _k, _t, _s, ...comment } = record;
    return comment;
  }

  let dbPromise = null;
  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, { keyPath: '_k' });
            store.createIndex('time', '_t');
            store.createIndex('seq', '_s');
            store.createIndex('user', 'userId');
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  // run(store, done) issues requests synchronously from IndexedDB callbacks and calls
  // done(value) with the result; the promise settles when the transaction completes.
  async function transaction(mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction was aborted'));
      // Do not cancel request errors: the default abort rolls back every write.
      // Otherwise a partially failed migration could commit and delete its source.
      const fail = error => {
        try { tx.abort(); } catch (_) {}
        reject(error);
      };
      try {
        run(tx.objectStore(STORE), value => { result = value; }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  function hasChromeStorage() {
    return Boolean(root.chrome?.storage?.local);
  }

  async function notify(kind, seq, extra) {
    if (!hasChromeStorage()) return;
    await chrome.storage.local.set({ ...(extra || {}), [REVISION_KEY]: { kind, seq: seq || 0, at: Date.now() } });
  }

  function putAll(store, comments, done, fail, { replace = false } = {}) {
    // Read and advance the persisted cursor in the same write transaction. This
    // serializes writers across pages/workers and is independent of the wall clock.
    store.index('seq').openKeyCursor(null, 'prev').onsuccess = event => {
      try {
        let seq = event.target.result?.key || 0;
        if (replace) store.clear();
        for (const comment of comments) store.put(toRecord(comment, ++seq));
        done(replace && !comments.length ? 0 : seq);
      } catch (error) { fail(error); }
    };
  }

  // Writers. Callers that need ordering with restore/clear hold HISTORY_LOCK and must
  // have awaited ready() before taking it (ready() takes the same lock).
  async function append(comments, { extra } = {}) {
    const list = Array.isArray(comments) ? comments : [];
    const seq = await transaction('readwrite', (store, done, fail) => putAll(store, list, done, fail));
    await notify('append', seq, extra);
    return { count: list.length, lastSeq: seq };
  }

  async function replaceAll(comments, { extra } = {}) {
    const list = Array.isArray(comments) ? comments : [];
    const seq = await transaction('readwrite', (store, done, fail) => putAll(store, list, done, fail, { replace: true }));
    await notify('reset', seq, extra);
    return { count: list.length, lastSeq: seq };
  }

  async function clear({ extra } = {}) {
    await transaction('readwrite', store => { store.clear(); });
    await notify('reset', 0, extra);
  }

  // One-time, re-runnable move of the old chrome.storage.local array. Records are put
  // before the old key is removed, so an interrupted run is simply repeated. A rollback
  // to an older version writes to the old key again; the next start moves that too.
  async function migrateFromStorageLocal() {
    if (!hasChromeStorage()) return { migrated: 0 };
    const run = async () => {
      const data = await chrome.storage.local.get(['comments', 'storageSchemaVersion']);
      const legacy = Array.isArray(data.comments) ? data.comments.filter(c => c && typeof c === 'object') : null;
      const update = {};
      if (!(Number(data.storageSchemaVersion) >= STORAGE_SCHEMA_VERSION)) {
        update.storageSchemaVersion = STORAGE_SCHEMA_VERSION;
        update.lastSchemaMigrationAt = Date.now();
        update.lastSchemaMigrationFrom = Number(data.storageSchemaVersion) || 0;
      }
      let seq = 0;
      if (legacy && legacy.length) {
        seq = await transaction('readwrite', (store, done, fail) => putAll(store, legacy, done, fail));
      }
      if (data.comments !== undefined) await chrome.storage.local.remove('comments');
      if (data.comments !== undefined || Object.keys(update).length) {
        await notify('reset', seq, update);
      }
      return { migrated: legacy ? legacy.length : 0 };
    };
    return root.navigator?.locks ? navigator.locks.request(HISTORY_LOCK, run) : run();
  }

  let readyPromise = null;
  function ready() {
    if (!readyPromise) {
      readyPromise = migrateFromStorageLocal();
      readyPromise.catch(() => { readyPromise = null; });
    }
    return readyPromise;
  }

  // Readers.
  async function getAll() {
    await ready();
    return transaction('readonly', (store, done) => {
      store.index('time').getAll().onsuccess = event => done(event.target.result.map(fromRecord));
    });
  }

  // Newest `limit` comments of the last `days` days, oldest first.
  async function getRecent({ days = ANALYSIS_DAYS, limit = ANALYSIS_LIMIT, now = Date.now() } = {}) {
    await ready();
    const range = IDBKeyRange.lowerBound(now - days * DAY_MS);
    return transaction('readonly', (store, done) => {
      const index = store.index('time');
      index.count(range).onsuccess = countEvent => {
        const total = countEvent.target.result;
        const finish = records => done(records.slice(-limit).map(fromRecord));
        if (total <= limit) { index.getAll(range).onsuccess = event => finish(event.target.result); return; }
        let skipped = false;
        index.openCursor(range).onsuccess = event => {
          const cursor = event.target.result;
          if (!cursor) { finish([]); return; }
          if (!skipped) { skipped = true; cursor.advance(total - limit); return; }
          index.getAll(IDBKeyRange.lowerBound(cursor.key)).onsuccess = e => finish(e.target.result);
        };
      };
    });
  }

  // Records saved after `seq`, for pages that keep their own copy up to date.
  async function getSince(seq = 0) {
    await ready();
    return transaction('readonly', (store, done) => {
      store.index('seq').getAll(IDBKeyRange.lowerBound(Number(seq) || 0, true)).onsuccess = event => {
        const records = event.target.result;
        done({ comments: records.map(fromRecord), lastSeq: records.length ? records[records.length - 1]._s : Number(seq) || 0 });
      };
    });
  }

  async function lastSeq() {
    await ready();
    return transaction('readonly', (store, done) => {
      store.index('seq').openCursor(null, 'prev').onsuccess = event => done(event.target.result?.value._s || 0);
    });
  }

  async function getByUsers(userIds) {
    await ready();
    const keys = new Set();
    for (const id of userIds || []) {
      const text = String(id);
      keys.add(text);
      if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) keys.add(Number(text));
    }
    return transaction('readonly', (store, done) => {
      const index = store.index('user'), out = [];
      let pending = keys.size;
      if (!pending) { done([]); return; }
      for (const key of keys) {
        index.getAll(IDBKeyRange.only(key)).onsuccess = event => {
          out.push(...event.target.result);
          if (--pending === 0) done(out.sort((a, b) => a._t - b._t).map(fromRecord));
        };
      }
    });
  }

  async function find(predicate) {
    await ready();
    return transaction('readonly', (store, done) => {
      store.openCursor().onsuccess = event => {
        const cursor = event.target.result;
        if (!cursor) { done(null); return; }
        const comment = fromRecord(cursor.value);
        if (predicate(comment)) { done(comment); return; }
        cursor.continue();
      };
    });
  }

  function timeRange(from, to) {
    const lower = Number.isFinite(from) ? from : null, upper = Number.isFinite(to) ? to : null;
    if (lower !== null && upper !== null) return lower <= upper ? IDBKeyRange.bound(lower, upper) : null;
    if (lower !== null) return IDBKeyRange.lowerBound(lower);
    if (upper !== null) return IDBKeyRange.upperBound(upper);
    return undefined;
  }

  // Comments whose time is within [from, to], oldest first (#34). The dashboard reads
  // only the windows it shows instead of the whole, never-pruned history.
  async function getRange({ from = -Infinity, to = Infinity } = {}) {
    await ready();
    const range = timeRange(Number(from), Number(to));
    if (range === null) return [];
    return transaction('readonly', (store, done) => {
      store.index('time').getAll(range).onsuccess = event => done(event.target.result.map(fromRecord));
    });
  }

  // Total count and the oldest/newest comment time (ignoring records without a time).
  async function bounds() {
    await ready();
    return transaction('readonly', (store, done) => {
      const index = store.index('time'), result = { count: 0, oldest: 0, newest: 0 };
      store.count().onsuccess = countEvent => {
        result.count = countEvent.target.result;
        index.openKeyCursor(IDBKeyRange.lowerBound(0, true)).onsuccess = first => {
          result.oldest = first.target.result?.key || 0;
          index.openKeyCursor(IDBKeyRange.lowerBound(0, true), 'prev').onsuccess = last => {
            result.newest = last.target.result?.key || 0;
            done(result);
          };
        };
      };
    });
  }

  // Reads the whole history in time order, page by page, inside one readonly
  // transaction (the transfer export; the dashboard uses forEachSavedPage): a restore or clear cannot mix into the result, and a caller such as
  // the transfer export never holds every record object at once. The callback must be
  // synchronous (the transaction closes at the first await). Each record is read once:
  // pages continue after the last time read, and when a page ends inside a run of equal
  // times, the rest of that run is walked with a cursor from the last primary key.
  async function forEachPage(callback, { pageSize = 5000 } = {}) {
    await ready();
    return transaction('readonly', (store, done, fail) => {
      const index = store.index('time');
      const guard = fn => (...args) => { try { fn(...args); } catch (error) { fail(error); } };
      const emit = records => { if (records.length) callback(records.map(fromRecord)); };
      const readPage = afterTime => {
        const range = afterTime === null ? undefined : IDBKeyRange.lowerBound(afterTime, true);
        index.getAll(range, pageSize).onsuccess = guard(event => {
          const records = event.target.result;
          emit(records);
          if (records.length < pageSize) { done(); return; }
          const last = records[records.length - 1];
          drainEqualTime(last._t, last._k);
        });
      };
      const drainEqualTime = (time, afterKey) => {
        let batch = [];
        index.openCursor(IDBKeyRange.only(time)).onsuccess = guard(event => {
          const cursor = event.target.result;
          if (!cursor) { emit(batch); readPage(time); return; }
          if (cursor.primaryKey < afterKey) { cursor.continuePrimaryKey(time, afterKey); return; }
          if (cursor.primaryKey === afterKey) { cursor.continue(); return; }
          batch.push(cursor.value);
          if (batch.length >= pageSize) { emit(batch); batch = []; }
          cursor.continue();
        });
      };
      readPage(null);
    });
  }

  // Reads, in save order, every record saved up to `toSeq` (default: the newest now),
  // page by page, each page in its own readonly transaction (#49 review). A save waits
  // at most for one page instead of the whole read, so live capture and "stop discards
  // what is not sent yet" behave as usual while the dashboard reads a large history.
  // The result is not one snapshot: a record re-saved meanwhile gets a seq after
  // `toSeq` and is left out here, so the caller reads it with getSince(toSeq); a reset
  // meanwhile is told through the revision key. The callback may be async and is awaited
  // before the next page. Resolves to the `toSeq` used.
  async function forEachSavedPage(callback, { pageSize = 5000, toSeq = null } = {}) {
    await ready();
    const last = toSeq === null || toSeq === undefined ? await lastSeq() : Number(toSeq) || 0;
    for (let after = 0; after < last;) {
      const from = after;
      const records = await transaction('readonly', (store, done) => {
        store.index('seq').getAll(IDBKeyRange.bound(from, last, true, false), pageSize).onsuccess = event => done(event.target.result);
      });
      if (!records.length) break;
      after = records[records.length - 1]._s;
      await callback(records.map(fromRecord));
      if (records.length < pageSize) break;
    }
    return last;
  }

  async function stats() {
    await ready();
    return transaction('readonly', (store, done) => {
      store.count().onsuccess = countEvent => {
        let users = 0;
        store.index('user').openKeyCursor(null, 'nextunique').onsuccess = event => {
          const cursor = event.target.result;
          if (!cursor) { done({ count: countEvent.target.result, users }); return; }
          users++;
          cursor.continue();
        };
      };
    });
  }

  root.ABEMACommentStore = {
    DB_NAME, REVISION_KEY, HISTORY_LOCK, STORAGE_SCHEMA_VERSION, ANALYSIS_DAYS, ANALYSIS_LIMIT,
    keyOf, timeOf, ready, migrateFromStorageLocal,
    append, replaceAll, clear,
    getAll, getRange, getRecent, getSince, lastSeq, bounds, forEachPage, forEachSavedPage, getByUsers, find, stats
  };
})(globalThis);
