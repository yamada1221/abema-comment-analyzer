// IndexedDB comment history (comment-store.js), on fake-indexeddb.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { IDBFactory, IDBKeyRange, STORE_SOURCE } = require('./helpers/comment-store-env.cjs');

const DAY = 86400000;
const plain = value => structuredClone(value);

// One extension origin: a shared database and chrome.storage.local, several contexts.
function origin(initial = {}) {
  const idb = new IDBFactory(), state = structuredClone(initial), changes = [], locks = new Map();
  const local = {
    async get(keys) { return structuredClone(Object.fromEntries([].concat(keys).filter(k => k in state).map(k => [k, state[k]]))); },
    async set(update) { Object.assign(state, structuredClone(update)); changes.push(structuredClone(update)); },
    async remove(keys) { for (const key of [].concat(keys)) delete state[key]; }
  };
  const lock = (name, fn) => {
    const next = (locks.get(name) || Promise.resolve()).then(fn);
    locks.set(name, next.catch(() => {}));
    return next;
  };
  const context = (extra = {}) => {
    const ctx = vm.createContext({ indexedDB: idb, IDBKeyRange, console, chrome: { storage: { local } }, navigator: { locks: { request: lock } }, ...extra });
    vm.runInContext(STORE_SOURCE, ctx);
    return ctx.ABEMACommentStore;
  };
  return { state, changes, local, context };
}

const comment = (id, userId, createdAtMs, message = id) => ({ id, userId, message, createdAtMs });

test('a pre-v0.13.4 array moves into IndexedDB once, keeping every comment and bumping the schema', async () => {
  const now = Date.now();
  const legacy = [comment('old', 'u', now - 90 * DAY), comment('a', 'u', now - 1000), comment('b', 'v', now)];
  const o = origin({ comments: legacy, storageSchemaVersion: 6, userTags: { u: ['keep'] } });
  const store = o.context();
  assert.deepEqual(plain(await store.getAll()), legacy);
  assert.equal(o.state.comments, undefined);
  assert.equal(o.state.storageSchemaVersion, 7);
  assert.equal(o.state.lastSchemaMigrationFrom, 6);
  assert.deepEqual(o.state.userTags, { u: ['keep'] });
  assert.equal(o.changes.at(-1).commentStoreRevision.kind, 'reset');
  // Another page of the same origin finds nothing left to move.
  assert.deepEqual((await o.context().migrateFromStorageLocal()).migrated, 0);
  assert.equal((await store.getAll()).length, 3);
});

test('an interrupted migration is repeated without duplicates, and a rollback write is picked up later', async () => {
  const now = Date.now();
  const o = origin({ comments: [comment('a', 'u', now - 2), comment('b', 'u', now - 1)] });
  const remove = o.local.remove;
  o.local.remove = async () => { throw new Error('crashed before removing the old key'); };
  await assert.rejects(o.context().ready(), /crashed/);
  assert.equal(o.state.comments.length, 2, 'old key kept when the move did not finish');
  o.local.remove = remove;
  const store = o.context();
  await store.ready();
  assert.deepEqual(plain(await store.getAll()).map(c => c.id), ['a', 'b']);
  // An older version writes to the old key again (rollback); the next start moves it.
  o.state.comments = [comment('b', 'u', now - 1, 'b again'), comment('c', 'u', now)];
  await o.context().ready();
  const all = plain(await store.getAll());
  assert.deepEqual(all.map(c => c.id), ['a', 'b', 'c']);
  assert.equal(all[1].message, 'b again');
});

test('append keeps history, replaces same-key comments and reports a revision with extra keys', async () => {
  const now = Date.now();
  const o = origin(), store = o.context();
  await store.ready(); // writers call ready() before taking the history lock
  await store.append([comment('x', 'u', now - 400 * DAY), comment('y', 'u', now)], { extra: { lastCommentAt: now } });
  await store.append([{ userId: 'u', message: 'no id', createdAtMs: now - 5 }, comment('y', 'u', now, 'edited')]);
  const all = plain(await store.getAll());
  assert.deepEqual(all.map(c => c.id ?? c.message), ['x', 'no id', 'y']);
  assert.equal(all[2].message, 'edited');
  assert.ok(all.every(c => !('_k' in c) && !('_t' in c) && !('_s' in c)), 'internal fields are not returned');
  assert.equal(o.state.lastCommentAt, now);
  assert.equal(o.state.commentStoreRevision.kind, 'append');
  assert.ok(o.state.commentStoreRevision.seq > 0);
});

test('getSince returns only newer saves, including a re-saved comment', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.append([comment('a', 'u', now - 2), comment('b', 'u', now - 1)]);
  const first = await store.getSince(0);
  assert.deepEqual(plain(first.comments).map(c => c.id), ['a', 'b']);
  await store.append([comment('c', 'u', now), comment('a', 'u', now - 2, 'a again')]);
  const next = await store.getSince(first.lastSeq);
  assert.deepEqual(plain(next.comments).map(c => c.message), ['c', 'a again']);
  assert.equal(next.lastSeq, await store.lastSeq());
  assert.deepEqual(plain((await store.getSince(next.lastSeq)).comments), []);
});

test('getRecent limits automatic analysis to the window and the newest records', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.append([comment('ancient', 'u', now - 31 * DAY), ...Array.from({ length: 10 }, (_, i) => comment(`r${i}`, 'u', now - 10 + i))]);
  assert.deepEqual(plain(await store.getRecent({ now })).map(c => c.id), Array.from({ length: 10 }, (_, i) => `r${i}`));
  assert.deepEqual(plain(await store.getRecent({ now, limit: 3 })).map(c => c.id), ['r7', 'r8', 'r9']);
  assert.equal((await store.getRecent({ now, days: 60 })).length, 11);
  assert.equal((await store.getAll()).length, 11, 'nothing was deleted');
});

test('getByUsers, find and stats read through indexes', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.append([comment('a', 'muted', now), comment('b', 'other', now), comment('c', 12345, now), comment('d', 'muted', now - 1)]);
  assert.deepEqual(plain(await store.getByUsers(['muted', '12345'])).map(c => c.id), ['d', 'a', 'c']);
  assert.deepEqual(plain(await store.getByUsers([])), []);
  assert.equal((await store.find(c => c.message === 'b')).id, 'b');
  assert.equal(await store.find(() => false), null);
  assert.deepEqual(plain(await store.stats()), { count: 4, users: 3 });
});

test('replaceAll and clear reset the history and announce a reset', async () => {
  const now = Date.now();
  const o = origin(), store = o.context();
  await store.append([comment('a', 'u', now)]);
  await store.replaceAll([comment('r', 'v', now)]);
  assert.deepEqual(plain(await store.getAll()).map(c => c.id), ['r']);
  assert.equal(o.state.commentStoreRevision.kind, 'reset');
  await store.clear({ extra: { lastCommentAt: null } });
  assert.deepEqual(plain(await store.getAll()), []);
  assert.equal(o.state.lastCommentAt, null);
  assert.equal(o.state.commentStoreRevision.kind, 'reset');
});

test('a failed asynchronous put aborts the complete migration and preserves its source for retry', async () => {
  const { IDBObjectStore } = require('fake-indexeddb');
  const now = Date.now(), o = origin(), seed = o.context();
  await seed.ready();
  await seed.append([comment('existing', 'u', now, 'original')]);
  const legacy = [comment('new', 'u', now), comment('existing', 'u', now, 'reject-this-write')];
  o.state.comments = legacy;
  const put = IDBObjectStore.prototype.put;
  // Produce a real asynchronous request error, rather than throwing before a request.
  IDBObjectStore.prototype.put = function (record) {
    return record.message === 'reject-this-write' ? this.add(record) : put.call(this, record);
  };
  const migrating = o.context();
  try {
    await assert.rejects(migrating.ready());
    assert.deepEqual(o.state.comments, legacy, 'never remove the migration source after a failed request');
    assert.deepEqual(plain(await seed.getAll()).map(c => c.message), ['original'], 'the whole transaction is rolled back');
  } finally { IDBObjectStore.prototype.put = put; }
  await migrating.ready();
  assert.equal(o.state.comments, undefined);
  assert.deepEqual(plain(await seed.getAll()).map(c => c.message).sort(), ['new', 'reject-this-write']);
});

test('incremental cursors stay monotonic across contexts and a backward wall-clock change', async () => {
  let clock = Date.now();
  class Clock extends Date { static now() { return clock; } }
  const o = origin(), first = o.context({ Date: Clock });
  await first.ready();
  await first.append([comment('a', 'u', clock), comment('b', 'u', clock)]);
  const cursor = await first.lastSeq();
  const restarted = o.context({ Date: Clock });
  await restarted.ready();
  await restarted.append([comment('c', 'u', clock)]);
  assert.deepEqual(plain((await first.getSince(cursor)).comments).map(c => c.id), ['c']);
  const next = await first.lastSeq();
  clock -= 60000;
  const another = o.context({ Date: Clock });
  await another.ready();
  await another.append([comment('d', 'u', clock)]);
  assert.deepEqual(plain((await first.getSince(next)).comments).map(c => c.id), ['d']);
});

test('failed append and replacement roll back every record and do not announce success', async () => {
  const { IDBObjectStore } = require('fake-indexeddb');
  for (const operation of ['append', 'replaceAll']) {
    const now = Date.now(), o = origin(), store = o.context();
    await store.ready();
    await store.append([comment('original', 'u', now)]);
    const revision = plain(o.state.commentStoreRevision);
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record) {
      return record.message === 'reject' ? this.add(record) : put.call(this, record);
    };
    try {
      await assert.rejects(store[operation]([comment('duplicate', 'u', now), comment('duplicate', 'u', now, 'reject')]));
      assert.deepEqual(plain(await store.getAll()).map(c => c.id), ['original']);
      assert.deepEqual(o.state.commentStoreRevision, revision);
    } finally { IDBObjectStore.prototype.put = put; }
  }
});

test('simultaneous writers in different contexts allocate disjoint persisted cursors', async () => {
  const now = Date.now();
  class Clock extends Date { static now() { return now; } }
  const o = origin(), first = o.context({ Date: Clock }), second = o.context({ Date: Clock });
  await Promise.all([first.ready(), second.ready()]);
  const [a, b] = await Promise.all([first.append([comment('a', 'u', now)]), second.append([comment('b', 'v', now)])]);
  assert.notEqual(a.lastSeq, b.lastSeq);
  const lower = Math.min(a.lastSeq, b.lastSeq);
  const later = await first.getSince(lower);
  assert.equal(later.comments.length, 1);
  assert.equal(later.lastSeq, Math.max(a.lastSeq, b.lastSeq));
});

test('getRange, bounds and forEachPage read windows and pages in time order', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.ready();
  await store.append([comment('old', 'u', now - 60 * DAY), { userId: 'u', message: 'no time' },
    ...Array.from({ length: 7 }, (_, i) => comment(`same${i}`, 'u', now - 1000)), comment('new', 'v', now)]);
  assert.deepEqual(plain(await store.getRange({ from: now - DAY })).map(c => c.id), [...Array.from({ length: 7 }, (_, i) => `same${i}`), 'new']);
  assert.deepEqual(plain(await store.getRange({ from: now - 90 * DAY, to: now - 30 * DAY })).map(c => c.id), ['old']);
  assert.deepEqual(plain(await store.getRange({ from: now, to: now - 1 })), []);
  assert.deepEqual(plain(await store.bounds()), { count: 10, oldest: now - 60 * DAY, newest: now });
  // Pages of 3 with seven equal times still return every record once, oldest first.
  const pages = [];
  await store.forEachPage(page => { pages.push(plain(page).map(c => c.id ?? c.message)); }, { pageSize: 3 });
  assert.deepEqual(pages.flat(), plain(await store.getAll()).map(c => c.id ?? c.message));
  assert.ok(pages.length > 1);
  assert.deepEqual(plain(await origin().context().bounds()), { count: 0, oldest: 0, newest: 0 });
});

test('a paged read is one snapshot: a clear started meanwhile does not mix in', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.ready();
  await store.append(Array.from({ length: 10 }, (_, i) => comment(`c${i}`, 'u', now + i)));
  let cleared, ids = [];
  await store.forEachPage(page => {
    ids.push(...plain(page).map(c => c.id));
    if (!cleared) cleared = store.clear();
  }, { pageSize: 3 });
  await cleared;
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, i) => `c${i}`));
  assert.deepEqual(plain(await store.getAll()), []);
});

test('paging reads each record once, even through a long run of equal times', async () => {
  const { IDBIndex } = require('fake-indexeddb');
  const now = Date.now();
  const store = origin().context();
  await store.ready();
  await store.append([comment('before', 'u', now - 1), ...Array.from({ length: 2000 }, (_, i) => comment(`same${String(i).padStart(4, '0')}`, 'u', now)), comment('after', 'u', now + 1)]);
  const getAll = IDBIndex.prototype.getAll;
  let fetched = 0;
  IDBIndex.prototype.getAll = function (...args) {
    const request = getAll.apply(this, args);
    request.addEventListener('success', () => { fetched += request.result.length; });
    return request;
  };
  const pages = [];
  try {
    await store.forEachPage(page => { pages.push(plain(page).map(c => c.id)); }, { pageSize: 100 });
  } finally { IDBIndex.prototype.getAll = getAll; }
  const ids = pages.flat();
  assert.equal(ids.length, 2002);
  assert.equal(new Set(ids).size, 2002);
  assert.deepEqual(ids, plain(await store.getAll()).map(c => c.id));
  assert.ok(pages.every(page => page.length <= 100));
  assert.ok(fetched <= 2002, `getAll fetched ${fetched} records for 2002`);
});

// #49 review 3: the dashboard reads the whole history page by page in separate
// transactions, so a save made meanwhile is not held until the read ends.
test('forEachSavedPage reads up to a seq in save order, lets saves through between pages, and leaves later saves to getSince', async () => {
  const now = Date.now();
  const store = origin().context();
  await store.ready();
  // Equal times across page boundaries and a late arrival (older time, saved last).
  await store.append([...Array.from({ length: 5 }, (_, i) => comment(`same${i}`, 'u', now)), comment('a', 'u', now + 1), comment('late', 'u', now - 5000)]);
  const start = await store.lastSeq();
  const ids = [];
  let saved = false, pagesAfterSave = 0, write;
  const used = await store.forEachSavedPage(async page => {
    if (saved) pagesAfterSave++;
    ids.push(...plain(page).map(c => c.id));
    if (!write) write = Promise.all([
      store.append([comment('live', 'v', now + 2)]),
      store.append([{ ...comment('same4', 'u', now), message: 'resaved' }]), // not read yet
      store.append([{ ...comment('same0', 'u', now), message: 'resaved too' }]) // already read
    ]).then(() => { saved = true; });
  }, { pageSize: 2, toSeq: start });
  await write;
  assert.equal(used, start);
  assert.ok(pagesAfterSave > 0, 'the saves waited until the read ended');
  // same4 was re-saved before its page: it now has a later seq and is not read here.
  assert.deepEqual(ids, ['same0', 'same1', 'same2', 'same3', 'a', 'late']);
  const since = await store.getSince(start);
  assert.deepEqual(plain(since.comments).map(c => [c.id, c.message]), [['live', 'live'], ['same4', 'resaved'], ['same0', 'resaved too']]);
  // Merging by key gives every stored comment once.
  const merged = new Map();
  for (const c of [...ids.map(id => ({ id })), ...plain(since.comments)]) merged.set(c.id, c);
  assert.deepEqual([...merged.keys()].sort(), plain(await store.getAll()).map(c => c.id).sort());
  // Without toSeq it reads everything saved so far; an empty store reads nothing.
  const all = [];
  await store.forEachSavedPage(page => { all.push(...plain(page).map(c => c.id)); }, { pageSize: 3 });
  assert.equal(all.length, 8);
  let calls = 0;
  assert.equal(await origin().context().forEachSavedPage(() => { calls++; }), 0);
  assert.equal(calls, 0);
});
