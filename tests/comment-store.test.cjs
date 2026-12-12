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
  const context = () => {
    const ctx = vm.createContext({ indexedDB: idb, IDBKeyRange, console, chrome: { storage: { local } }, navigator: { locks: { request: lock } } });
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
