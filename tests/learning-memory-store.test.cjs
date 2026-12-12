const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {commentStoreEnv} = require('./helpers/comment-store-env.cjs');
const {IDBObjectStore} = require('fake-indexeddb');

function origin(initial = {}) {
  const state = structuredClone(initial), writes = [];
  const local = {
    async get(keys) { return Object.fromEntries(keys.filter(k => Object.hasOwn(state, k)).map(k => [k, structuredClone(state[k])])); },
    async set(values) { writes.push(structuredClone(values)); Object.assign(state, structuredClone(values)); },
    async remove(key) { delete state[key]; }
  };
  const env = commentStoreEnv({state, local, legacy:true});
  let queued = Promise.resolve();
  const locks = { request(name, run) {
    assert.equal(name, 'abema-learning-memory');
    const next = queued.then(run);
    queued = next.catch(() => {});
    return next;
  }};
  function context() {
    const ctx = vm.createContext({chrome:{storage:{local}}, navigator:{locks}, console});
    env.install(ctx);
    return ctx.ABEMALearningMemoryStore;
  }
  return {context, local, state, writes};
}
const model = id => ({version:1, samples:[{userId:id, message:id, createdAtMs:1}]});

test('migration retries after an aborted IDB put, failed publication or interrupted source removal', async () => {
  for (const failure of ['idb','pointer','remove']) {
    const o = origin({learningMemory:model('legacy')});
    const {put} = IDBObjectStore.prototype, {set, remove} = o.local;
    if (failure === 'idb') IDBObjectStore.prototype.put = function(...args) {
      const request = put.apply(this, args);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    };
    if (failure === 'pointer') o.local.set = async () => { throw Error('interrupted'); };
    if (failure === 'remove') o.local.remove = async () => { throw Error('interrupted'); };
    try { await assert.rejects(o.context().read()); }
    finally { IDBObjectStore.prototype.put = put; o.local.set = set; o.local.remove = remove; }
    assert.deepEqual(o.state.learningMemory, model('legacy'));
    assert.deepEqual(structuredClone(await o.context().read()), model('legacy'));
    assert.equal(Object.hasOwn(o.state, 'learningMemory'), false);
    assert.ok(o.writes.every(change => Object.keys(change).join(',') === 'learningMemoryRevision'));
  }
});

test('a failed publication leaves the previously visible model and companion settings intact', async () => {
  const o = origin({learningMemory:model('old'), mutedUsers:['old']});
  const a = o.context(), b = o.context();
  await a.read();
  const previous = structuredClone(o.state), set = o.local.set;
  o.local.set = async () => { throw Error('storage full'); };
  await assert.rejects(a.withLock(store => store.write(model('new'), {mutedUsers:['new']})), /storage full/);
  o.local.set = set;
  assert.deepEqual(o.state, previous);
  assert.deepEqual(structuredClone(await b.read()), model('old'));
  await a.withLock(store => store.write(model('new'), {mutedUsers:['new']}));
  assert.deepEqual(structuredClone(await b.read()), model('new'));
  assert.deepEqual(o.state.mutedUsers, ['new']);
});

test('concurrent contexts serialize model updates and preserve a null legacy value', async () => {
  const o = origin({learningMemory:null}), a = o.context(), b = o.context();
  assert.equal(await a.read(), null);
  const add = (context, id) => context.withLock(async store => {
    const previous = await store.read();
    await store.write({version:1, samples:[...(previous?.samples || []), ...model(id).samples]});
  });
  await Promise.all([add(a,'one'),add(b,'two')]);
  assert.deepEqual(structuredClone((await a.read()).samples.map(s => s.userId)), ['one','two']);
  assert.equal(o.state.learningMemoryRevision, 3);
});
