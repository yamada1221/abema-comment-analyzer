// Shared IndexedDB for Node tests (fake-indexeddb), standing in for one extension origin.
//
// Comments live in IndexedDB since v0.13.4. Test fixtures still describe their data as
// a plain `state` object, so this helper:
// - moves `state.comments` into the shared database before the first storage call,
// - turns `state.comments` into a read-only mirror of the database (refreshed after
//   every `commentStoreRevision` write; await env.idle() before reading it),
// - routes `local.set({ comments })` from tests into the database (like a restore),
// - and loads comment-store.js into product contexts (vm contexts or jsdom windows).
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');

const STORE_SOURCE = fs.readFileSync(path.join(__dirname, '../../comment-store.js'), 'utf8');
const MEMORY_SOURCE = fs.readFileSync(path.join(__dirname, '../../learning-memory-store.js'), 'utf8');
const REVISION_KEY = 'commentStoreRevision';
const pendingAll = new Set();

function track(promise) {
  pendingAll.add(promise);
  promise.finally(() => pendingAll.delete(promise)).catch(() => {});
  return promise;
}

// Wait for every environment's pending mirror refresh (used by tests' settle()).
async function idleAll() {
  while (pendingAll.size) await Promise.allSettled([...pendingAll]);
}

function commentStoreEnv({ state, local, legacy = false }) {
  const idb = new IDBFactory();
  // A store instance for the test itself. Without chrome.storage it never migrates or
  // notifies; the wrapper below notifies for writes made from tests.
  const testContext = vm.createContext({ indexedDB: idb, IDBKeyRange, console, Date });
  vm.runInContext(STORE_SOURCE, testContext);
  const testStore = testContext.ABEMACommentStore;

  let mirror = [];
  let chain = Promise.resolve();
  // structuredClone brings records into this realm, so deepStrictEqual compares cleanly.
  const refresh = () => track(chain = chain.then(async () => { mirror = structuredClone(await testStore.getAll()); }));

  const seedComments = !legacy && Array.isArray(state.comments) ? state.comments : null;
  if (!legacy) {
    delete state.comments;
    Object.defineProperty(state, 'comments', {
      configurable: true, enumerable: false,
      get: () => mirror,
      set: () => { throw new Error('Use local.set({ comments }) to replace stored comments in tests'); }
    });
  }
  const seeded = seedComments ? testStore.replaceAll(seedComments).then(refresh) : Promise.resolve();

  const wrapped = {
    async get(keys) {
      await seeded;
      if (legacy || keys === undefined || keys === null) return local.get(keys);
      const list = typeof keys === 'string' ? [keys] : keys;
      return local.get(list.filter(key => key !== 'comments'));
    },
    async set(update) {
      await seeded;
      const rest = { ...update };
      if (!legacy && Object.hasOwn(rest, 'comments')) {
        const { lastSeq } = await testStore.replaceAll(Array.isArray(rest.comments) ? rest.comments : []);
        delete rest.comments;
        rest[REVISION_KEY] = { kind: 'reset', seq: lastSeq, at: Date.now() };
      }
      await local.set(rest);
      if (Object.hasOwn(rest, REVISION_KEY)) await refresh();
    },
    async remove(keys) {
      await seeded;
      if (local.remove) return local.remove(keys);
      for (const key of typeof keys === 'string' ? [keys] : keys) delete state[key];
    }
  };

  function install(target) {
    target.indexedDB = idb;
    target.IDBKeyRange = IDBKeyRange;
    for (const source of [STORE_SOURCE, MEMORY_SOURCE]) {
      if (typeof target.eval === 'function' && target.document) target.eval(source);
      else vm.runInContext(source, target);
    }
    return target.ABEMACommentStore;
  }

  return {
    idb, local: wrapped, testStore, install,
    seeded: () => seeded,
    async idle() { await seeded; await chain; await idleAll(); },
    async comments() { await seeded; await chain; return structuredClone(await testStore.getAll()); }
  };
}

module.exports = { commentStoreEnv, idleAll, IDBFactory, IDBKeyRange, STORE_SOURCE };
