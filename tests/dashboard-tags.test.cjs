// Run with jsdom installed: node --test tests/*.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { commentStoreEnv, idleAll } = require('./helpers/comment-store-env.cjs');
const root = path.join(__dirname, '..');
const clone = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setTimeout(resolve, 15)).then(idleAll);

function storage(initial = {}) {
  const state = clone(initial), listeners = [], locks = new Map();
  const raw = {
      async get(keys) {
        const list = typeof keys === 'string' ? [keys] : keys || Object.keys(state);
        return clone(Object.fromEntries(list.filter(key => Object.hasOwn(state, key)).map(key => [key, state[key]])));
      },
      async set(update) {
        const changes = {};
        for (const [key, value] of Object.entries(update)) {
          if (JSON.stringify(state[key]) !== JSON.stringify(value)) {
            changes[key] = { oldValue: state[key], newValue: clone(value) };
            state[key] = clone(value);
          }
        }
        for (const listener of listeners) listener(changes, 'local');
      },
      async remove(keys) {
        const changes = {};
        for (const key of typeof keys === 'string' ? [keys] : keys) {
          if (Object.hasOwn(state, key)) { changes[key] = { oldValue: state[key] }; delete state[key]; }
        }
        if (Object.keys(changes).length) for (const listener of listeners) listener(changes, 'local');
      }
  };
  const env = commentStoreEnv({ state, local: raw });
  return {
    state,
    listeners,
    env,
    local: env.local,
    lock(name, callback) {
      const next = (locks.get(name) || Promise.resolve()).then(callback);
      locks.set(name, next.catch(() => {}));
      return next;
    }
  };
}

async function dashboard(store, options = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8'), {
    url: 'https://extension.test/dashboard.html', runScripts: 'outside-only'
  });
  const w = dom.window;
  w.chrome = {
    ...(options.installType ? { management: { getSelf: async () => ({ installType: options.installType }) } } : {}),
    storage: { local: store.local, onChanged: { addListener: listener => store.listeners.push(listener) } },
    runtime: { getManifest: () => ({ version: '0.11.0' }), sendMessage: message => message.type === 'PREVIEW_LEARNING_CANDIDATES'
      ? w.ABEMALearningPreview.preview(message.moderation, { force: message.force === true }) : w.ABEMAModerationStore.apply(message) }
  };
  Object.defineProperty(w.navigator, 'locks', { value: { request: store.lock } });
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, fillRect() {}, fillText() {} });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.confirm = () => true;
  if (options.boundsRefreshMs) w.ABEMA_STORE_BOUNDS_REFRESH_MS = options.boundsRefreshMs;
  if (options.historyPageSize) w.ABEMA_ALL_HISTORY_PAGE_SIZE = options.historyPageSize;
  store.env.install(w);
  if (!w.crypto?.subtle) Object.defineProperty(w, 'crypto', { value: require('node:crypto').webcrypto });
  const sourceOf = file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    return file === 'learning-model.js' && options.unlockHash ? text.replace("const DEVELOPER_UNLOCK_SHA256 = '';",
      `const DEVELOPER_UNLOCK_SHA256 = '${options.unlockHash}';`) : text;
  };
  for (const file of ['user-tags.js', 'learning-model.js', 'moderation-store.js', 'auto-program-schedules.js', 'comment-tools.js', 'auto-user-tags.js', 'tag-merge.js', 'learning-preview.js', 'dashboard-explorer.js', 'csv-export.js', 'dashboard.js']) w.eval(sourceOf(file));
  await w.ABEMADashboardReady;
  await settle();
  assert.equal(w.document.getElementById('versionInfo').textContent, 'v0.11.0 / 保存形式 7');
  assert.doesNotMatch(w.document.getElementById('transferStatus').textContent, /失敗/);
  const el = id => w.document.getElementById(id);
  const input = value => { el('userTagsInput').value = value; el('userTagsInput').dispatchEvent(new w.Event('input')); };
  return { w, el, input, close: () => w.close() };
}

function fixture(adjust = data => data) {
  const now = Date.now();
  return storage(adjust({
    storageSchemaVersion: 1, installedExtensionVersion: '0.7.0',
    comments: [
      { id: 'a', userId: 'user-a', message: 'test A', createdAtMs: now - 2000 },
      { id: 'b', userId: 'user-b', message: 'test B', createdAtMs: now - 1000 }
    ],
    mutedUsers: ['muted-existing'], moderationSettings: { ngWords: ['existing'] },
    captureEnabled: true, autoProgramSettings: { enabled: false, keyword: '番組' }
  }));
}

const tagMergeFile = tags => ({ text: async () => JSON.stringify({ format: 'abema-comment-analyzer-tag-merge', version: 1, tags }) });

test('a delayed incremental read cannot resurrect comments after a concurrent reset', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    await store.env.testStore.append([{ id: 'late', userId: 'u', message: 'late', createdAtMs: Date.now() }]);
    const getSince = page.w.ABEMACommentStore.getSince;
    let release, captured;
    const snapshotReady = new Promise(resolve => captured = resolve);
    const blocked = new Promise(resolve => release = resolve);
    let first = true;
    page.w.ABEMACommentStore.getSince = async (...args) => {
      const result = await getSince(...args);
      if (first) { first = false; captured(); await blocked; }
      return result;
    };
    const oldRead = page.w.load(false);
    await snapshotReady;
    await store.local.set({ comments: [] });
    // Give the reset-triggered load a turn; the old read is still awaiting its result.
    await settle();
    release();
    await oldRead; await page.w.load(false); await settle();
    assert.equal(page.el('total').textContent, '0');
    assert.deepEqual(await store.env.comments(), []);
  } finally { page.close(); }
});
const withoutTagData = state => Object.fromEntries(Object.entries(clone(state)).filter(([key]) => !['userTags', 'autoTagExclusions'].includes(key)));

test('bulk tag preview writes nothing, confirmed import preserves non-tag data and is idempotent', async () => {
  const store = fixture();
  store.state.userTags = { 'user-a': ['keep'] };
  store.state.autoTagExclusions = { 'user-a': ['new', 'other'] };
  const page = await dashboard(store);
  try {
    const before = clone(store.state);
    const file = tagMergeFile({ 'user-a': ['new', '<script>test</script>'], unknown: ['new'] });
    await page.w.importTagMergeFile(file);
    assert.deepEqual(store.state, before);
    assert.match(page.el('tagMergeSummary').textContent, /2人に3個/);
    assert.equal(page.el('tagMergeCounts').querySelector('script'), null);
    await page.el('confirmTagMerge').onclick(); await settle();
    assert.deepEqual(store.state.userTags, { 'user-a': ['keep', 'new', '<script>test</script>'], unknown: ['new'] });
    assert.deepEqual(store.state.autoTagExclusions, { 'user-a': ['other'] });
    assert.deepEqual(withoutTagData(store.state), withoutTagData(before));
    assert.match(page.el('tagMergeStatus').textContent, /追加完了/);
    assert.equal(page.el('tagMergeConfirmControls').hidden, true);
    await page.w.importTagMergeFile(file);
    assert.equal(page.el('confirmTagMerge').disabled, true);
    assert.match(page.el('tagMergeSummary').textContent, /0人に0個/);
  } finally { page.close(); }
});

test('bulk tags require confirmation again after target changes and preserve unrelated concurrent edits', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['new'] }));
    await store.local.set({ userTags: { 'user-a': ['concurrent'], other: ['kept'] } });
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state.userTags, { 'user-a': ['concurrent'], other: ['kept'] });
    assert.match(page.el('tagMergeStatus').textContent, /もう一度/);
    await store.local.set({ userTags: { ...store.state.userTags, untouched: ['latest'] } });
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state.userTags, { 'user-a': ['concurrent', 'new'], other: ['kept'], untouched: ['latest'] });
  } finally { page.close(); }
});

test('bulk tags show capped users and omitted names before and after saving', async () => {
  const store = fixture();
  store.state.userTags = { 'user-a': Array.from({ length: 11 }, (_, i) => `tag${i}`) };
  const page = await dashboard(store);
  try {
    await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['fits', 'omitted'] }));
    assert.match(page.el('tagMergeSummary').textContent, /1人に1個/);
    assert.match(page.el('tagMergeSkippedList').textContent, /user-a: omitted/);
    assert.equal(page.el('tagMergeSkipped').hidden, false);
    await page.el('confirmTagMerge').onclick();
    assert.equal(store.state.userTags['user-a'].length, 12);
    assert.equal(store.state.userTags['user-a'].at(-1), 'fits');
    assert.match(page.el('tagMergeSkippedList').textContent, /omitted/);
  } finally { page.close(); }
});

test('bulk tags cancel, malformed files and future schema never apply a stale preview', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const before = clone(store.state);
    await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['new'] }));
    page.el('cancelTagMerge').onclick();
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state, before);
    for (const text of ['not JSON', JSON.stringify({ format: 'abema-comment-analyzer-transfer', version: 1, tags: {} }),
      JSON.stringify({ format: 'abema-comment-analyzer-tag-merge', version: 1, tags: { a: [1] } })]) {
      await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['new'] }));
      await page.w.importTagMergeFile({ text: async () => text });
      await page.el('confirmTagMerge').onclick();
      assert.match(page.el('tagMergeStatus').textContent, /失敗/);
      assert.deepEqual(store.state, before);
    }
    await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['new'] }));
    store.state.storageSchemaVersion = 99;
    await page.el('confirmTagMerge').onclick();
    assert.match(page.el('tagMergeStatus').textContent, /新しい保存形式/);
    assert.deepEqual(store.state.userTags, before.userTags);
  } finally { page.close(); }
});

test('failed bulk tag writes remain retryable without changing stored tags', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const before = clone(store.state);
    await page.w.importTagMergeFile(tagMergeFile({ 'user-a': ['new'] }));
    const write = store.local.set;
    let fail = true;
    store.local.set = async update => {
      if (fail && update.userTags) { fail = false; throw new Error('disk full'); }
      return write(update);
    };
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state.userTags, before.userTags);
    assert.equal(page.el('confirmTagMerge').disabled, false);
    assert.match(page.el('tagMergeStatus').textContent, /disk full/);
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state.userTags['user-a'], ['new']);
  } finally { page.close(); }
});

test('only the newest selected bulk tag file can be confirmed', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    let release;
    const first = page.w.importTagMergeFile({ text: () => new Promise(resolve => release = resolve) });
    await page.w.importTagMergeFile(tagMergeFile({ 'user-b': ['latest'] }));
    release(await tagMergeFile({ 'user-a': ['old'] }).text()); await first;
    await page.el('confirmTagMerge').onclick();
    assert.deepEqual(store.state.userTags, { 'user-b': ['latest'] });
  } finally { page.close(); }
});

test('select and revoke one comment, retain it after history expiry, and transfer it', async () => {
  const store=fixture(),page=await dashboard(store);
  const {w,el}=page;
  const initialMuted=clone(store.state.mutedUsers),initialSettings=clone(store.state.moderationSettings);
  try {
    w.selectUser('user-a');
    const button=w.document.querySelector('[data-learncomment]');
    button.focus();await button.onclick();await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,1);
    assert.equal(store.state.learningSelectedSamples.samples[0].message,'test A');
    assert.deepEqual(store.state.mutedUsers,initialMuted);
    assert.deepEqual(store.state.moderationSettings,initialSettings);
    assert.equal(w.document.activeElement.dataset.learncomment,'0');
    assert.equal(w.document.querySelector('[data-learncomment]').textContent,'学習指定を解除');
    let exported;w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));
    await w.exportTransfer();
    assert.equal(exported.schemaVersion,6);assert.equal(exported.data.learningSelectedSamples.samples.length,1);
    await store.local.set({comments:[]});await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,1);
    assert.match(el('learningSelectedList').textContent,/test A/);
    await w.document.querySelector('[data-selected-remove]').onclick();await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,0);
    await w.importTransferFile({text:async()=>JSON.stringify(exported)});await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,1);
    const before=JSON.stringify(store.state);
    exported.data.learningSelectedSamples={version:1,samples:[null]};
    await w.importTransferFile({text:async()=>JSON.stringify(exported)});
    assert.match(el('transferStatus').textContent,/失敗/);
    assert.equal(JSON.stringify(store.state),before);
  } finally {page.close();}
});

test('old backups retain selected examples; concurrent tabs serialize additions and removals', async () => {
  const store=fixture(),a=await dashboard(store),b=await dashboard(store);
  try {
    a.w.selectUser('user-a');b.w.selectUser('user-b');
    await Promise.all([a.w.document.querySelector('[data-learncomment]').onclick(),b.w.document.querySelector('[data-learncomment]').onclick()]);
    await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,2);
    const sample=store.state.learningSelectedSamples.samples[0];
    await Promise.all([a.w.ABEMAModerationStore.apply({type:'SELECT_LEARNING_COMMENT',commentKey:sample.key}),b.w.ABEMAModerationStore.apply({type:'SELECT_LEARNING_COMMENT',commentKey:sample.key})]);
    assert.equal(store.state.learningSelectedSamples.samples.length,2);
    await a.w.importTransferFile({text:async()=>JSON.stringify({format:'abema-comment-analyzer-transfer',schemaVersion:3,data:{mutedUsers:[]}})});await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,2);
    await a.w.ABEMAModerationStore.apply({type:'REMOVE_LEARNING_COMMENT',commentKey:sample.key});await settle();
    assert.equal(store.state.learningSelectedSamples.samples.length,1);
    assert.match(b.el('learningSelectedCount').textContent,/1 \/ 200/);
  } finally {a.close();b.close();}
});

test('selected-example recommendation displays source and matching posts without changing settings', async () => {
  const now=Date.now()-1000;
  const c=(id,userId,message)=>({id,userId,message,createdAtMs:now});
  const selectedPost=c('source','source','独自の定型煽りを繰り返す投稿');
  const store=storage({comments:[selectedPost,c('a','target',selectedPost.message),c('b','target',selectedPost.message),c('c','target','普通の実況')],mutedUsers:[],moderationSettings:{learningEnabled:true,learningMinComments:3,learningAutoMute:false}});
  const page=await dashboard(store);
  try {
    page.w.selectUser('source');
    await page.w.document.querySelector('[data-learncomment]').onclick();await settle();
    assert.match(page.el('learningStatus').textContent,/指定したコメント 1件/);
    assert.equal(page.w.document.querySelector('[data-learnmute]').dataset.learnmute,'target');
    assert.match(page.el('learningCandidates').textContent,/一致した投稿 2件/);
    assert.match(page.el('learningCandidates').textContent,/学習元 source/);
    assert.equal(store.state.mutedUsers.length,0);
    assert.equal(store.state.moderationSettings.learningAutoMute,false);
    await page.w.document.querySelector('[data-selected-remove]').onclick();await settle();
    assert.equal(page.w.document.querySelectorAll('[data-learnmute]').length,0);
    assert.match(page.el('learningStatus').textContent,/最低 3 人必要/);
  } finally {page.close();}
});

test('HTML-looking selected comments are escaped in detail and saved-example list', async () => {
  const store=fixture(data=>{data.comments[0].message='<img src=x onerror=alert(1)>';return data;});
  const page=await dashboard(store);
  try {
    page.w.selectUser('user-a');await page.w.document.querySelector('[data-learncomment]').onclick();await settle();
    assert.equal(page.w.document.querySelectorAll('#detailComments img,#learningSelectedList img').length,0);
    assert.match(page.el('learningSelectedList').textContent,/<img src=x onerror=alert\(1\)>/);
  } finally {page.close();}
});

test('upgrade, edit, filter, refresh, export and expiry preserve user data', async () => {
  const store = fixture(), page = await dashboard(store);
  const { w, el, input } = page;
  try {
    assert.equal(store.state.storageSchemaVersion, 7);
    w.selectUser('user-a');
    input(' 要観察、定型文,要観察');
    await w.saveUserTags();
    await settle();
    assert.deepEqual(store.state.userTags['user-a'], ['要観察', '定型文']);
    assert.deepEqual(store.state.mutedUsers, ['muted-existing']);
    assert.equal(store.state.captureEnabled, true);
    assert.deepEqual(store.state.moderationSettings.ngWords, ['existing']);
    assert.equal(w.document.querySelectorAll('[data-user="user-a"] .user-tag').length, 2);
    el('tagFilter').value = 'tag:要観察'; el('tagFilter').onchange();
    assert.equal(w.document.querySelectorAll('#usersBody tr').length, 1);
    input('編集中');
    await store.local.set({ comments: [...store.state.comments, { id: 'c', userId: 'user-b', message: 'new', createdAtMs: Date.now() }] });
    await settle();
    assert.equal(el('userTagsInput').value, '編集中');
    await el('resetUserTags').onclick();
    const downloads = [];
    w.download = (name, text, type) => downloads.push({ name, text: [].concat(text).join(''), type });
    el('exportJson').onclick();
    assert.deepEqual(JSON.parse(downloads.at(-1).text).find(c => c.userId === 'user-a').userTags, ['要観察', '定型文']);
    el('exportCsv').onclick();
    assert.match(downloads.at(-1).text, /^\uFEFFtime,userId,message,pageTitle,userTags/);
    await w.exportTransfer();
    const payload = JSON.parse(downloads.at(-1).text);
    assert.equal(payload.schemaVersion, 6);
    assert.deepEqual(payload.data.userTags, store.state.userTags);
    await store.local.set({ comments: [] });
    await settle();
    assert.equal(w.document.querySelectorAll('#usersBody tr').length, 1);
    assert.equal(el('total').textContent, '0');
    assert.equal(el('unique').textContent, '0');
    assert.deepEqual(store.state.userTags['user-a'], ['要観察', '定型文']);
    assert.match(el('detailComments').textContent, /分析時間内のコメントはありません/);
    el('clearUserTags').onclick();
    assert.ok(store.state.userTags['user-a']);
    await w.saveUserTags(); await settle();
    assert.equal(Object.hasOwn(store.state.userTags, 'user-a'), false);
    assert.equal(w.document.querySelectorAll('#usersBody tr').length, 0);
    await w.importTransferFile({ text: async () => JSON.stringify(payload) }); await settle();
    assert.deepEqual(store.state.userTags['user-a'], ['要観察', '定型文']);
  } finally { page.close(); }
});

test('old transfers keep tags and invalid new transfers do not partially overwrite storage', async () => {
  const store = fixture(); store.state.userTags = { 'user-a': ['keep'] };
  const page = await dashboard(store);
  try {
    await page.w.importTransferFile({ text: async () => JSON.stringify({ format: 'abema-comment-analyzer-transfer', schemaVersion: 1, data: { mutedUsers: ['imported'] } }) });
    assert.deepEqual(store.state.userTags, { 'user-a': ['keep'] });
    assert.deepEqual(store.state.mutedUsers, ['imported']);
    const before = clone(store.state);
    await page.w.importTransferFile({ text: async () => JSON.stringify({ format: 'abema-comment-analyzer-transfer', schemaVersion: 2, data: { mutedUsers: [], userTags: { broken: [42] } } }) });
    assert.match(page.el('transferStatus').textContent, /失敗/);
    assert.deepEqual(store.state, before);
  } finally { page.close(); }
});

test('malformed transfers never overwrite any existing data', async t => {
  const invalid = [
    ['comments object', { comments: {} }],
    ['null comment', { comments: [null] }],
    ['comment message', { comments: [{ userId: 'u', message: {} }] }],
    ['mute list', { mutedUsers: 'u' }],
    ['mute entry', { mutedUsers: [null] }],
    ['automatic mute list', { learningAutoMutedUsers: {} }],
    ['settings object', { moderationSettings: [] }],
    ['NG words', { moderationSettings: { ngWords: 'word' } }],
    ['whitelist', { moderationSettings: { whitelistUsers: {} } }],
    ['enabled flag', { moderationSettings: { enabled: 'false' } }],
    ['numeric threshold', { moderationSettings: { rateCount: {} } }],
    ['negative rate count', { moderationSettings: { rateCount: -1 } }],
    ['zero emoji window', { moderationSettings: { emojiWindowSec: 0 } }],
    ['huge duplicate window', { moderationSettings: { duplicateWindowSec: 999999999 } }],
    ['out-of-range selected match threshold', { moderationSettings: { learningSelectedMatchThreshold: 9 } }],
    ['negative candidate threshold', { moderationSettings: { learningCandidateThreshold: -0.5 } }],
    ['oversized analysis window', { analysisWindowMinutes: 31 * 24 * 60 }],
    ['negative automatic stop polls', { autoProgramSettings: { missingPollsToStop: -5 } }],
    ['noninteger automatic stop polls', { autoProgramSettings: { missingPollsToStop: 2.5 } }],
    ['huge automatic stop polls', { autoProgramSettings: { missingPollsToStop: 999999 } }],
    ['log entry', { autoMuteLog: [null] }],
    ['capture flag', { captureEnabled: 'false' }],
    ['analysis window', { analysisWindowMinutes: {} }],
    ['last capture time', { lastCommentAt: {} }],
    ['program settings', { autoProgramSettings: [] }],
    ['program days', { autoProgramSettings: { days: '1,2' } }],
    ['program URL', { autoProgramSettings: { url: 'https://example.org' } }],
    ['NEWS enabled flag', { autoProgramSettings: { newsEnabled: 'false' } }],
    ['CNNj start time', { autoProgramSettings: { cnnStartTime: '25:00' } }],
    ['memory shape', { learningMemory: { version: 1, samples: {} } }],
    ['memory entry', { learningMemory: { version: 1, samples: [null] } }]
  ];
  for (const [name, data] of invalid) await t.test(name, async () => {
    const store = fixture(), page = await dashboard(store);
    // Exercise the import entry point itself, without unrelated change listeners.
    store.listeners.length = 0;
    const before = clone(store.state);
    try {
      await page.w.importTransferFile({ text: async () => JSON.stringify({
        format: 'abema-comment-analyzer-transfer', schemaVersion: 4,
        data: { userTags: { imported: ['must not persist'] }, ...data }
      }) });
      assert.match(page.el('transferStatus').textContent, /失敗/);
      assert.deepEqual(store.state, before);
    } finally { page.close(); }
  });
});

test('learning-memory imports enforce the archive maximum of 1000 users and 40 samples each', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const saved = clone(store.state);
    const one = { userId: 'trained', message: 'sample',
      createdAtMs: Date.now() };
    const transfer = {
      format: 'abema-comment-analyzer-transfer',
      schemaVersion: 6,
      data: { learningMemory: { version: 1, samples: Array(41).fill(one) } }
    };
    let confirmation = false;
    page.w.confirm = () => { confirmation = true; return true; };
    await page.w.importTransferFile({ text: async () => JSON.stringify(transfer) });
    assert.match(page.el('transferStatus').textContent, /失敗/);
    assert.equal(confirmation, false);
    assert.deepEqual(store.state, saved);

    // The writer's maximum legitimate number of samples remains supported.
    transfer.data.learningMemory.samples = Array.from({length:40000}, (_, i) =>
      ({...one, userId:String(Math.floor(i/40)), createdAtMs:one.createdAtMs - i}));
    assert.doesNotThrow(() => page.w.validateTransferData(transfer.data));
    transfer.data.learningMemory.samples[0].userId = 'extra-user';
    assert.throws(() => page.w.validateTransferData(transfer.data), /learningMemory/);
  } finally { page.close(); }
});

test('transfer preserves inactive selections and memory while the destination controls its own limits', async () => {
  const store = fixture(), page = await dashboard(store);
  const now = Date.now();
  const samples = Array.from({length:201}, (_, i) => ({commentId:'s' + i, userId:'u' + i, message:'sample',
    createdAtMs:now-i, selectedAt:now}));
  const data = { entitlement:'paid', learningSelectedSamples:{version:1, samples},
    mutedUsers:samples.map(c => c.userId), learningMemory:{version:1, samples} };
  try {
    const restore = () => page.w.importTransferFile({text: async () =>
      JSON.stringify({format:'abema-comment-analyzer-transfer', schemaVersion:6, data})});
    await restore();
    assert.equal(store.state.entitlement, undefined);
    assert.equal(page.el('learningUserLimit').textContent, '200');
    assert.match(page.el('learningSelectedCount').textContent, /200 \/ 200件（保存 201件）/);
    assert.equal((await page.w.ABEMALearningMemoryStore.read()).samples.length, 201);
    assert.equal(page.el('learningSelectedList').querySelectorAll('[data-selected-remove]').length, 201);
    page.w.selectUser('user-a');
    assert.ok(page.el('detailComments').querySelector('[data-learncomment]').disabled);
    let backup;
    page.w.download = (_, text) => { backup = JSON.parse([].concat(text).join('')); };
    await page.w.exportTransfer();
    assert.equal(backup.data.learningSelectedSamples.samples.length, 201);
    assert.equal(backup.data.learningMemory.samples.length, 201);
    assert.equal(Object.hasOwn(backup.data,'entitlement'), false);
    // The old development switch no longer raises the limit.
    await store.local.set({entitlement:'paid'}); await settle();
    assert.match(page.el('learningSelectedCount').textContent, /200 \/ 200件（保存 201件）/);
    assert.equal(page.el('learningUserLimit').textContent, '200');
    await page.el('learningSelectedList').querySelector('[data-selected-remove="200"]').onclick();
    assert.equal(store.state.learningSelectedSamples.samples.length, 200);
  } finally { page.close(); }
});

test('only the unpacked developer build shows and uses the 1000 limit', async () => {
  const store = fixture(), now = Date.now();
  const samples = Array.from({length:201}, (_, i) => ({commentId:'s' + i, userId:'u' + i, message:'sample',
    createdAtMs:now-i, selectedAt:now}));
  await store.local.set({learningSelectedSamples:{version:1, samples}});
  for (const installType of ['normal', 'sideload']) {
    const page = await dashboard(store, {installType});
    try {
      assert.equal(page.el('learningUserLimit').textContent, '200');
      assert.match(page.el('learningSelectedCount').textContent, /200 \/ 200件（保存 201件）/);
    } finally { page.close(); }
  }
  const page = await dashboard(store, {installType:'development'});
  try {
    assert.equal(page.el('learningUserLimit').textContent, '1000');
    assert.equal(page.el('learningSelectedCount').textContent, '201 / 1000件');
    page.w.selectUser('user-a');
    assert.equal(page.el('detailComments').querySelector('[data-learncomment]').disabled, false);
  } finally { page.close(); }
});

test('valid boundary settings import without changing unrelated tags and comments', async () => {
  const store=fixture(), page=await dashboard(store);
  try {
    const backup={
      format:'abema-comment-analyzer-transfer',schemaVersion:6,
      data:{
        moderationSettings: {rateCount:2, emojiCount:100,
          emojiWindowSec:86400, learningSelectedMatchThreshold:1},
        analysisWindowMinutes:30*24*60,
        autoProgramSettings:{enabled:false, missingPollsToStop:1}
      }
    };
    const existingComments=clone(store.state.comments);
    await page.w.importTransferFile({text: async()=>JSON.stringify(backup)});
    assert.match(page.el('transferStatus').textContent,/引継ぎ完了/);
    assert.equal(store.state.moderationSettings.rateCount,2);
    assert.equal(store.state.moderationSettings.emojiWindowSec,86400);
    assert.equal(store.state.analysisWindowMinutes,30*24*60);
    assert.equal(store.state.autoProgramSettings.missingPollsToStop,1);
    assert.deepEqual(store.state.comments,existingComments);
  }finally{page.close();}
});

test('old auto-start settings retain the custom program while new daily presets can be disabled and transferred', async () => {
  const oldSettings = { enabled: false, keyword: '保存済みの番組',
    url: 'https://abema.tv/now-on-air/abema-news', days: [1, 3], startTime: '22:00', endTime: '23:00' };
  const store = storage({ autoProgramSettings: oldSettings });
  const page = await dashboard(store);
  try {
    assert.equal(page.el('autoProgramEnabled').checked, false);
    assert.equal(page.el('autoProgramKeyword').value, oldSettings.keyword);
    assert.equal(page.el('autoProgramStart').value, '22:00');
    assert.equal(page.el('autoProgramNewsEnabled').checked, true);
    assert.equal(page.el('autoProgramNewsStart').value, '00:01');
    assert.equal(page.el('autoProgramNewsEnd').value, '01:20');
    assert.equal(page.el('autoProgramCnnEnabled').checked, true);
    assert.equal(page.el('autoProgramCnnStart').value, '16:00');
    assert.equal(page.el('autoProgramCnnEnd').value, '16:20');
    page.w.chrome.runtime.sendMessage = async () => ({ ok: true });
    page.el('autoProgramNewsEnabled').checked = false;
    page.el('autoProgramCnnStart').value = '16:02';
    await page.el('saveAutoProgram').onclick();
    await settle();
    assert.equal(store.state.autoProgramSettings.newsEnabled, false);
    assert.equal(store.state.autoProgramSettings.cnnStartTime, '16:02');
    assert.deepEqual(store.state.autoProgramSettings.days, [1, 3]);
    assert.equal(store.state.autoProgramSettings.keyword, oldSettings.keyword);
    let exported;
    page.w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await page.w.exportTransfer();
    assert.deepEqual(exported.data.autoProgramSettings, store.state.autoProgramSettings);
    const saved = clone(store.state.autoProgramSettings);
    await store.local.set({ autoProgramSettings: { ...saved, newsEnabled: true } });
    await page.w.importTransferFile({ text: async () => JSON.stringify(exported) });
    assert.deepEqual(store.state.autoProgramSettings, saved);
  } finally { page.close(); }
});

test('complete backups round-trip settings while malformed envelopes leave storage unchanged', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    await page.el('saveModeration').onclick();
    await page.el('saveAutoProgram').onclick();
    await store.local.set({ lastCommentAt: null, learningMemory: null,
      learningAutoMutedUsers: [], analysisWindowMinutes: 1440 });
    let payload;
    page.w.download = (_name, text) => { payload = JSON.parse([].concat(text).join('')); };
    await page.w.exportTransfer();
    await page.w.importTransferFile({ text: async () => JSON.stringify(payload) });
    assert.match(page.el('transferStatus').textContent, /引継ぎ完了/);
    for (const key of ['comments', 'mutedUsers', 'moderationSettings', 'autoProgramSettings',
      'captureEnabled', 'lastCommentAt', 'analysisWindowMinutes']) {
      assert.deepEqual(store.state[key], payload.data[key], key);
    }
    const before = clone(store.state);
    for (const patch of [{ data: [] }, { data: null }, { schemaVersion: 'broken' },
      { schemaVersion: -1 }, { schemaVersion: 4.5 }, { schemaVersion: 7 }]) {
      await page.w.importTransferFile({ text: async () => JSON.stringify({ ...payload, ...patch }) });
      assert.match(page.el('transferStatus').textContent, /失敗/);
      assert.deepEqual(store.state, before);
    }
  } finally { page.close(); }
});

test('two dashboards retain edits to different users and detect same-user conflicts', async () => {
  const store = fixture(), a = await dashboard(store), b = await dashboard(store);
  try {
    a.w.selectUser('user-a'); a.input('A');
    b.w.selectUser('user-b'); b.input('B');
    await Promise.all([a.w.saveUserTags(), b.w.saveUserTags()]); await settle();
    assert.deepEqual(store.state.userTags, { 'user-a': ['A'], 'user-b': ['B'] });
    b.w.selectUser('user-a');
    a.input('first'); b.input('second');
    await a.w.saveUserTags(); await settle();
    assert.equal(b.el('userTagsInput').value, 'second');
    await b.w.saveUserTags();
    assert.match(b.el('tagStatus').textContent, /別の画面/);
    assert.deepEqual(store.state.userTags['user-a'], ['first']);
    await b.el('resetUserTags').onclick();
    assert.equal(b.el('userTagsInput').value, 'first');
  } finally { a.close(); b.close(); }
});

test('arbitrary IDs, HTML-looking tags, presets and validation are safe in the UI', async () => {
  const store = fixture(), page = await dashboard(store);
  const { w, el, input } = page;
  try {
    el('tagUserId').value = '__proto__';
    el('openTagUser').dispatchEvent(new w.Event('submit', { cancelable: true }));
    input('<img src=x onerror=alert(1)>');
    await w.saveUserTags(); await settle();
    el('tagFilter').value = 'tagged'; el('tagFilter').onchange();
    assert.equal(w.document.querySelectorAll('#usersBody img').length, 0);
    assert.match(el('usersBody').textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal(Object.getPrototypeOf(store.state.userTags), Object.prototype);
    input('x'.repeat(33)); await w.saveUserTags();
    assert.match(el('tagStatus').textContent, /32文字/);
    assert.deepEqual(store.state.userTags.__proto__, ['<img src=x onerror=alert(1)>']);
    input('');
    w.document.querySelector('[data-tag-preset="要観察"]').click();
    w.document.querySelector('[data-tag-preset="要観察"]').click();
    assert.equal(el('userTagsInput').value, '要観察');
    await w.saveUserTags(); await settle();
    el('userSearch').value = '要観察'; el('userSearch').oninput();
    assert.equal(w.document.querySelectorAll('#usersBody tr').length, 1);
  } finally { page.close(); }
});

test('learning memory survives transfer and old backups; imports remove ineligible samples', async () => {
  const store=fixture();
  store.state.learningMemory={version:1,samples:[{userId:'muted-existing',message:'test',createdAtMs:Date.now()}]};
  const page=await dashboard(store);
  try {
    let payload;
    page.w.download=(_name,text)=>{payload=JSON.parse([].concat(text).join(''));};
    await page.w.exportTransfer();
    assert.equal(payload.data.learningMemory.samples.length,1);
    await store.local.set({learningMemory:{version:1,samples:[]}});
    await page.w.importTransferFile({text:async()=>JSON.stringify(payload)});
    assert.equal((await page.w.ABEMALearningMemoryStore.read()).samples.length,1);
    await page.w.importTransferFile({text:async()=>JSON.stringify({format:'abema-comment-analyzer-transfer',schemaVersion:2,data:{userTags:{}}})});
    assert.equal((await page.w.ABEMALearningMemoryStore.read()).samples.length,1);
    payload.data.mutedUsers=[];
    await page.w.importTransferFile({text:async()=>JSON.stringify(payload)});
    assert.equal((await page.w.ABEMALearningMemoryStore.read()).samples.length,0);
  } finally {page.close();}
});

test('cancel filtered automatic mutes, preserve unrelated users, reject stale re-mutes and transfer the correction', async()=>{
  const store=fixture(), time=Date.parse('2026-09-25T15:29:00Z');
  store.state.mutedUsers=['target','other'];
  store.state.learningAutoMutedUsers=['target'];
  store.state.moderationSettings={enabled:true,learningEnabled:true,learningAutoMute:true,whitelistUsers:[]};
  store.state.autoMuteLog=[
    {userId:'target',reason:'高頻度投稿 8件/120秒',mutedAt:time,message:'sample'},
    {userId:'target',reason:'高頻度投稿 8件/120秒',mutedAt:time-60000,message:'sample'},
    {userId:'other',reason:'NGワード',mutedAt:time,message:'sample'}];
  store.state.learningMemory={version:1,samples:[{userId:'target',message:'sample',createdAtMs:Date.now()}]};
  const page=await dashboard(store);
  try {
    page.el('muteLogReason').value='高頻度投稿';page.el('muteLogReason').onchange();
    page.el('muteLogDate').value='2026-09-26';page.el('muteLogDate').onchange();
    assert.equal(page.w.document.querySelectorAll('[data-revoke-mute]').length,2);
    page.el('selectMuteLog').onclick();
    assert.equal(page.el('revokeSelectedMutes').disabled,false);
    page.w.confirm=()=>false;await page.el('revokeSelectedMutes').onclick();
    assert.equal(store.state.mutedUsers.length,2);
    page.w.confirm=()=>true;await page.el('revokeSelectedMutes').onclick();await settle();
    assert.deepEqual(store.state.mutedUsers,['other']);
    assert.deepEqual(store.state.learningAutoMutedUsers,[]);
    assert.deepEqual(store.state.moderationSettings.whitelistUsers,['target']);
    assert.equal((await page.w.ABEMALearningMemoryStore.read()).samples.length,0);
    assert.equal(store.state.autoMuteLog.filter(x=>x.revokedAt).length,2);
    assert.match(page.el('revokeMuteStatus').textContent,/1人/);
    const stale=await page.w.ABEMAModerationStore.apply({type:'APPLY_AUTO_MUTE',entries:[{userId:'target',reason:'高頻度投稿'}, {userId:'target',learned:true,reason:'学習型ミュート'}]});
    assert.equal(stale.count,0);
    const repeat=await page.w.ABEMAModerationStore.apply({type:'REVOKE_AUTO_MUTE',userIds:['target']});
    assert.equal(repeat.count,0);
    let payload;page.w.download=(_name,text)=>payload=JSON.parse([].concat(text).join(''));await page.w.exportTransfer();
    assert.equal(payload.data.autoMuteLog.filter(x=>x.revokedAt).length,2);
    assert.deepEqual(payload.data.moderationSettings.whitelistUsers,['target']);
  } finally {page.close();}
});

test('concurrent automatic mute and cancellation never undo the exclusion',async()=>{
  const store=fixture();store.state.moderationSettings={enabled:true};
  store.state.mutedUsers=['target'];store.state.autoMuteLog=[{userId:'target',reason:'高頻度投稿',mutedAt:Date.now()}];
  const page=await dashboard(store);
  try {
    await Promise.all([
      page.w.ABEMAModerationStore.apply({type:'REVOKE_AUTO_MUTE',userIds:['target']}),
      page.w.ABEMAModerationStore.apply({type:'APPLY_AUTO_MUTE',entries:[{userId:'target',reason:'高頻度投稿'},{userId:'new-user',reason:'NGワード'}]})
    ]);
    assert.deepEqual(store.state.mutedUsers,['new-user']);
    assert.deepEqual(store.state.moderationSettings.whitelistUsers,['target']);
  }finally{page.close();}
});

test('browse earlier days and a fixed JST time without incoming comments moving the range', async()=>{
  const oldest=Date.parse('2026-09-20T15:30:00Z'), latest=Date.parse('2026-09-28T15:30:00Z');
  const store=fixture(data=>({...data,comments:[{id:'old',userId:'user-a',message:'earlier day',createdAtMs:oldest},{id:'latest',userId:'user-a',message:'latest day',createdAtMs:latest}]}));
  const page=await dashboard(store);
  try {
    assert.equal(page.el('total').textContent,'1');
    await page.el('showAllHistory').onclick();
    assert.equal(page.el('total').textContent,'2');
    // Everything is on screen: the period field shows "すべて" instead of a length.
    assert.equal(page.el('windowValue').value,'');
    assert.equal(page.el('windowValue').placeholder,'すべて');
    page.el('historyAnchor').value='2026-09-21T01:00';
    page.el('windowValue').value='1';page.el('windowUnit').value='60';
    await page.el('applyWindow').onclick();
    assert.equal(page.el('total').textContent,'1');
    page.w.selectUser('user-a');
    assert.match(page.el('detailComments').textContent,/2026\/9\/21/);
    assert.match(page.el('detailComments').textContent,/earlier day/);
    await store.local.set({comments:[...store.state.comments,{id:'incoming',userId:'new',message:'later',createdAtMs:latest+60000}]});await settle();
    assert.equal(page.el('total').textContent,'1');
    assert.match(page.el('detailComments').textContent,/earlier day/);
    let exported;page.w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));
    page.el('exportJson').onclick();assert.equal(exported[0].id,'old');
  } finally {page.close();}
});

test('comment search isolates matching posts, escapes markup, and paginates without losing results', async () => {
  const store=fixture(),page=await dashboard(store);
  try {
    const now=Date.now();
    await store.local.set({comments:[...Array.from({length:205},(_,i)=>({id:String(i),userId:'same',message:i%2?'ordinary':`XX ${i}`,createdAtMs:now-i})),
      {id:'markup',userId:'same',message:'XX <img src=x onerror=alert(1)>',createdAtMs:now}]});await settle();
    assert.equal(page.el('commentResults').querySelectorAll('article').length,100);
    page.el('commentQuery').value='xx';page.el('commentQuery').oninput();await new Promise(resolve=>setTimeout(resolve,200));
    assert.match(page.el('commentStatus').textContent,/104件一致/);
    assert.doesNotMatch(page.el('commentResults').textContent,/ordinary/);
    assert.equal(page.el('commentResults').querySelector('img'),null);
    assert.ok(page.el('commentResults').querySelector('mark'));
    page.el('commentNext').onclick();assert.equal(page.el('commentResults').querySelectorAll('article').length,4);
    let exported;page.w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));
    page.el('exportCommentResults').onclick();assert.equal(exported.length,104);
    assert.ok(exported.every(c=>c.message.toLowerCase().includes('xx')));
  } finally {page.close();}
});
test('automatic user tags integrate with existing tags, search, exports and transfer',async()=>{
  const store=fixture();store.state.userTags={'user-a':['identity']};
  const page=await dashboard(store);
  try {
    page.el('autoTagRules').value='指定語: test A';page.el('autoTagRules').oninput();
    await page.el('saveAutoTags').onclick();await settle();
    assert.deepEqual(store.state.userTags,{'user-a':['identity','指定語']});
    page.el('tagFilter').value='tag:指定語';page.el('tagFilter').onchange();
    assert.equal(page.el('usersBody').querySelectorAll('tr').length,1);
    page.w.selectUser('user-a');assert.equal(page.el('userTagsInput').value,'identity, 指定語');
    assert.doesNotMatch(page.w.document.body.textContent,/疑問表現|自動ラベル/);
    page.el('commentTagFilter').value='指定語';page.el('commentTagFilter').onchange();
    assert.equal(page.el('commentResults').querySelectorAll('article').length,1);
    assert.match(page.el('commentResults').textContent,/test A/);
    let exported;page.w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));await page.w.exportTransfer();
    assert.equal(exported.data.autoTagSettings.rules[0].tag,'指定語');
    await page.w.importTransferFile({text:async()=>JSON.stringify({format:'abema-comment-analyzer-transfer',schemaVersion:4,data:{mutedUsers:[]}})});
    assert.equal(store.state.autoTagSettings.rules[0].tag,'指定語');
    const before=JSON.stringify(store.state);exported.data.autoTagSettings.rules=[{tag:'x',keywords:[null]}];
    await page.w.importTransferFile({text:async()=>JSON.stringify(exported)});
    assert.match(page.el('transferStatus').textContent,/失敗/);assert.equal(JSON.stringify(store.state),before);
  }finally{page.close();}
});
test('legacy rules migrate and removing an automatic tag survives capture, reload and transfer',async()=>{
  const store=fixture();
  store.state.userTags={'user-a':['identity']};
  store.state.autoLabelSettings={enabled:true,rules:[{label:'指定語',keywords:['test A']}]};
  const page=await dashboard(store);
  try {
    assert.deepEqual(store.state.userTags['user-a'],['identity','指定語']);
    assert.deepEqual(store.state.autoTagSettings.rules,[{tag:'指定語',keywords:['test A']}]);
    page.w.selectUser('user-a');page.input('identity');await page.w.saveUserTags();await settle();
    assert.deepEqual(store.state.autoTagExclusions,{'user-a':['指定語']});
    await store.local.set({comments:[...store.state.comments,{id:'new',userId:'user-a',message:'test A?',createdAtMs:Date.now()}]});
    await settle();await page.w.ABEMAAutoUserTags.refresh();
    assert.deepEqual(store.state.userTags['user-a'],['identity']);
    let payload;page.w.download=(_name,text)=>payload=JSON.parse([].concat(text).join(''));await page.w.exportTransfer();
    assert.deepEqual(payload.data.autoTagExclusions,{'user-a':['指定語']});
    await page.w.importTransferFile({text:async()=>JSON.stringify(payload)});
    assert.deepEqual(store.state.userTags['user-a'],['identity']);
    const reopened=await dashboard(store);
    try {assert.deepEqual(store.state.userTags['user-a'],['identity']);}finally{reopened.close();}
    const before=JSON.stringify(store.state);payload.data.autoTagExclusions={'user-a':[42]};
    await page.w.importTransferFile({text:async()=>JSON.stringify(payload)});
    assert.match(page.el('transferStatus').textContent,/失敗/);assert.equal(JSON.stringify(store.state),before);
    page.input('identity, 指定語');await page.w.saveUserTags();await settle();
    assert.deepEqual(store.state.autoTagExclusions,{});
  }finally{page.close();}
});

test('tag filters combine with comment-level search and include tags in search export',async()=>{
  const store=fixture(data=>({...data,autoTagSettings:{rules:[{tag:'指定語',keywords:['test A']}]},
    comments:[...data.comments,{id:'other',userId:'user-a',message:'unrelated',createdAtMs:Date.now()}]}));
  const page=await dashboard(store);
  try {
    page.el('commentTagFilter').value='指定語';page.el('commentTagFilter').onchange();
    assert.equal(page.el('commentResults').querySelectorAll('article').length,2);
    page.el('commentQuery').value='test A';page.el('commentTarget').onchange();
    assert.equal(page.el('commentResults').querySelectorAll('article').length,1);
    assert.doesNotMatch(page.el('commentResults').textContent,/unrelated/);
    let exported;page.w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));page.el('exportCommentResults').onclick();
    assert.equal(exported.length,1);assert.deepEqual(exported[0].userTags,['指定語']);
    assert.equal('autoLabels' in exported[0],false);
    page.el('autoTagsEnabled').checked=false;await page.el('saveAutoTags').onclick();
    await store.local.set({comments:[{id:'late',userId:'new',message:'test A',createdAtMs:Date.now()}]});await settle();
    assert.deepEqual(store.state.userTags,{'user-a':['指定語']});
  }finally{page.close();}
});

test('replay freezes current results while capture continues, and filter edits clear it',async()=>{
  const store=fixture(),page=await dashboard(store);
  try {
    page.el('loadReplay').onclick();assert.match(page.el('replayStatus').textContent,/1 \/ 2件/);
    await store.local.set({comments:[...store.state.comments,{id:'new',userId:'user-a',message:'new arrival',createdAtMs:Date.now()}]});await settle();
    page.el('replayNext').onclick();assert.match(page.el('replayStatus').textContent,/2 \/ 2件/);
    assert.doesNotMatch(page.el('replayComments').textContent,/new arrival/);
    page.el('replayRestart').onclick();assert.match(page.el('replayStatus').textContent,/1 \/ 2件/);
    page.el('commentTarget').value='user';page.el('commentTarget').onchange();
    assert.equal(page.el('replayPlay').disabled,true);assert.equal(page.el('replayComments').textContent,'');
  }finally{page.close();}
});
test('emoji settings default off and round-trip with exclusions and existing settings',async()=>{
  const store=fixture(),page=await dashboard(store);
  try {
    assert.equal(page.el('emojiEnabled').checked,false);
    page.el('emojiEnabled').checked=true;page.el('emojiCount').value='4';page.el('emojiWindowSec').value='180';
    await page.el('saveModeration').onclick();
    assert.equal(store.state.moderationSettings.emojiEnabled,true);
    assert.equal(store.state.moderationSettings.emojiCount,4);
    assert.equal(store.state.moderationSettings.emojiWindowSec,180);
    assert.deepEqual(store.state.moderationSettings.ngWords,['existing']);
    let exported;page.w.download=(_name,text)=>exported=JSON.parse([].concat(text).join(''));await page.w.exportTransfer();
    await page.w.importTransferFile({text:async()=>JSON.stringify(exported)});
    assert.equal(store.state.moderationSettings.emojiCount,4);
  }finally{page.close();}
});

test('changing emoji thresholds invalidates queued mute decisions before storage is changed',async()=>{
  const store=fixture(),page=await dashboard(store);
  try {
    await store.local.set({moderationSettings:{enabled:true,emojiEnabled:true,emojiCount:5,emojiWindowSec:120}});
    const command={type:'APPLY_AUTO_MUTE',entries:[{userId:'target',rule:'emoji',reason:'絵文字のみ 3件/120秒',
      evidence:{count:3,windowSec:120}}]};
    const before=JSON.stringify(store.state.mutedUsers);
    assert.equal((await page.w.ABEMAModerationStore.apply(command)).count,0);
    assert.equal(JSON.stringify(store.state.mutedUsers),before);
    await store.local.set({moderationSettings:{enabled:true,emojiEnabled:true,emojiCount:3,emojiWindowSec:60}});
    assert.equal((await page.w.ABEMAModerationStore.apply(command)).count,0);
  }finally{page.close();}
});


test('backup restore asks before re-enabling recording or automatic programs', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const before = clone(store.state);
    const messages = [];
    const backup = {
      format: 'abema-comment-analyzer-transfer',
      schemaVersion: 6,
      extensionVersion: '0.13.1',
      data: {
        comments: [{ id: 'backup', userId: 'imported', message: 'new', createdAtMs: Date.now() }],
        captureEnabled: true,
        autoProgramSettings: { enabled: true, primaryEnabled: true }
      }
    };
    page.w.confirm = message => { messages.push(message); return false; };
    await page.w.importTransferFile({ text: async () => JSON.stringify(backup) });
    assert.deepEqual(store.state, before, 'cancel must not overwrite any user data');
    assert.match(page.el('transferStatus').textContent, /キャンセル/);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /コメント記録がON/);
    assert.match(messages[0], /自動起動・記録設定がON/);

    page.w.confirm = message => { messages.push(message); return true; };
    await page.w.importTransferFile({ text: async () => JSON.stringify(backup) });
    assert.equal(store.state.captureEnabled, true);
    assert.equal(store.state.autoProgramSettings.enabled, true);
    assert.equal(store.state.comments[0].id, 'backup');
    assert.equal(messages.length, 2);
  } finally { page.close(); }
});

test('oversized backup is rejected without even reading its contents', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const before = clone(store.state);
    let read = false;
    await page.w.importTransferFile({
      size: 256 * 1024 * 1024 + 1,
      text: async () => { read = true; throw new Error('should not be read'); }
    });
    assert.equal(read, false);
    assert.deepEqual(store.state, before);
    assert.match(page.el('transferStatus').textContent, /256MB/);
  } finally { page.close(); }
});


test('backup import keeps every comment: no 100,000 cap, but invalid comments are still rejected first', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    // History is no longer pruned (v0.13.4), so a backup may hold more than 100,000.
    const comment = { userId: 'sample', message: 'stored comment', createdAtMs: Date.now() };
    assert.doesNotThrow(() => page.w.validateTransferData({ comments: Array(100001).fill(comment) }));
    const before = clone(store.state);
    const payload = {
      format: 'abema-comment-analyzer-transfer', schemaVersion: 6, extensionVersion: '0.13.1',
      data: { comments: [...Array(100001).fill(comment), { userId: 'bad', message: 1 }], mutedUsers: ['should-not-import'] }
    };
    let prompted = false;
    page.w.confirm = () => { prompted = true; return true; };
    await page.w.importTransferFile({ text: async () => JSON.stringify(payload) });
    assert.equal(prompted, false, 'invalid backup must never request consent for a write');
    assert.match(page.el('transferStatus').textContent, /引継ぎに失敗/);
    assert.deepEqual(store.state, before);
    assert.equal((await store.env.comments()).length, 2);
  } finally { page.close(); }
});


test('transfer rechecks destination schema after confirmation and preserves newer data', async () => {
  const store = fixture(), page = await dashboard(store);
  store.listeners.length = 0;
  let before;
  try {
    page.w.confirm = () => {
      // Simulate a newer extension page upgrading the destination during import.
      store.state.storageSchemaVersion = 8;
      before = clone(store.state);
      return true;
    };
    await page.w.importTransferFile({ text: async () => JSON.stringify({
      format: 'abema-comment-analyzer-transfer', schemaVersion: 6,
      data: { comments: [], mutedUsers: [], captureEnabled: true, userTags: {} }
    }) });
    assert.match(page.el('transferStatus').textContent, /新しい保存形式.*上書きできません/);
    assert.deepEqual(store.state, before);
    assert.deepEqual((await store.env.comments()).map(c => c.id), ['a', 'b']);
    assert.equal(page.el('transferFile').value, '');
  } finally { page.close(); }
});


test('invalid comment metadata is rejected before confirmation or storage changes', async () => {
  const store = fixture(), page = await dashboard(store);
  store.listeners.length = 0;
  let confirmations = 0;
  page.w.confirm = () => { confirmations++; return true; };
  const before = clone(store.state);
  try {
    for (const metadata of [
      { pageUrl: 123 }, { pageUrl: ['https://abema.tv/'] }, { pageTitle: {} },
      { id: {} }, { commentId: [] }, { timestampReliable: 'false' }, { isOwner: 'false' }
    ]) {
      await page.w.importTransferFile({ text: async () => JSON.stringify({
        format: 'abema-comment-analyzer-transfer', schemaVersion: 6,
        data: { mutedUsers: [], userTags: {}, comments: [{
          userId: 'imported', message: 'bad metadata', createdAtMs: Date.now(), ...metadata
        }] }
      }) });
      assert.match(page.el('transferStatus').textContent, /引継ぎに失敗/, JSON.stringify(metadata));
      assert.deepEqual(store.state, before, JSON.stringify(metadata));
    }
    assert.equal(confirmations, 0);
  } finally { page.close(); }
});

test('valid comment metadata and legacy minimal comments round-trip without being dropped', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const now = Date.now();
    const comments = [
      { userId: 'legacy', message: 'minimal', createdAtMs: now - 1 },
      { id: 42, commentId: 'chat-id', userId: 123, message: '<b>literal text</b>',
        createdAtMs: now, observedAt: now, pageUrl: 'https://abema.tv/now-on-air/abema-news',
        pageTitle: '番組タイトル', timestampReliable: false, isOwner: false }
    ];
    await page.w.importTransferFile({ text: async () => JSON.stringify({
      format: 'abema-comment-analyzer-transfer', schemaVersion: 6, data: { comments }
    }) });
    assert.match(page.el('transferStatus').textContent, /引継ぎ完了/);
    assert.equal(page.el('total').textContent, '2');
    assert.equal(page.el('commentChannel').options[1].value, comments[1].pageUrl);
    let exported;
    page.w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await page.w.exportTransfer();
    assert.deepEqual(exported.data.comments, comments);
    assert.doesNotMatch(page.el('commentResults').innerHTML, /<b>literal text<\/b>/);
  } finally { page.close(); }
});

test('moderation settings saved from oversized inputs remain restorable from their own backup', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    for (const key of ['rateCount', 'rateWindowSec', 'duplicateCount', 'duplicateWindowSec',
      'learningMinComments', 'learningMinMutedUsers']) page.el(key).value = '999999';
    await page.el('saveModeration').onclick();
    let backup;
    page.w.download = (_name, text) => { backup = JSON.parse([].concat(text).join('')); };
    await page.w.exportTransfer();
    await page.w.importTransferFile({ text: async () => JSON.stringify(backup) });
    assert.match(page.el('transferStatus').textContent, /引継ぎ完了/);
    for (const key of ['rateCount', 'duplicateCount', 'learningMinComments', 'learningMinMutedUsers']) {
      assert.equal(store.state.moderationSettings[key], 100000);
      assert.equal(page.el(key).value, '100000');
    }
    for (const key of ['rateWindowSec', 'duplicateWindowSec']) {
      assert.equal(store.state.moderationSettings[key], 86400);
      assert.equal(page.el(key).value, '86400');
    }
  } finally { page.close(); }
});

test('restored commentId metadata keeps learning selection identifiable and reversible', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    for (const metadata of [{ commentId: 'legacy-chat' }, { commentId: 'chat', id: 'storage-id' }]) {
      const comment = { userId: 'imported', message: '問題のある投稿を学習元に指定',
        createdAtMs: Date.now() - 1000, ...metadata };
      await page.w.importTransferFile({ text: async () => JSON.stringify({
        format: 'abema-comment-analyzer-transfer', schemaVersion: 6,
        data: { comments: [comment], learningSelectedSamples: { version: 1, samples: [] } }
      }) });
      assert.match(page.el('transferStatus').textContent, /引継ぎ完了/);
      page.w.selectUser('imported');
      await page.w.document.querySelector('[data-learncomment]').onclick();
      await settle();
      assert.equal(page.w.document.querySelector('[data-learncomment]').textContent, '学習指定を解除');
      assert.equal(store.state.learningSelectedSamples.samples[0].commentId, metadata.commentId);
      await page.w.document.querySelector('[data-learncomment]').onclick();
      await settle();
      assert.equal(store.state.learningSelectedSamples.samples.length, 0);
      assert.equal(page.w.document.querySelector('[data-learncomment]').textContent, 'このコメントを学習');
    }
  } finally { page.close(); }
});

test('backup imports notify automatic sessions of explicit and absent recording preferences', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    for (const data of [{ captureEnabled: false }, { captureEnabled: true }, { userTags: {} }]) {
      await page.w.importTransferFile({ text: async () => JSON.stringify({
        format: 'abema-comment-analyzer-transfer', schemaVersion: 6, data
      }) });
      assert.match(page.el('transferStatus').textContent, /引継ぎ完了/);
      assert.equal(store.state.lastTransferCapturePreference.enabled, data.captureEnabled ?? null);
      assert.equal(store.state.lastTransferCapturePreference.importedAt, store.state.lastTransferImportAt);
    }
  } finally { page.close(); }
});

test('after a save the dashboard reads only the new records; restore or clear reloads everything', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const { w, el } = page;
    let fullReads = 0, sinceReads = 0;
    // Full reads go through getRange (windows only, #34); getAll is never used here.
    const getAll = w.ABEMACommentStore.getAll, getRange = w.ABEMACommentStore.getRange, getSince = w.ABEMACommentStore.getSince;
    w.ABEMACommentStore.getAll = () => { throw new Error('the dashboard must not read the whole history'); };
    w.ABEMACommentStore.getRange = (...args) => { fullReads++; return getRange(...args); };
    w.ABEMACommentStore.getSince = (...args) => { sinceReads++; return getSince(...args); };
    // A capture in the service worker: append + an 'append' revision.
    await w.ABEMACommentStore.append([{ id: 'c', userId: 'user-c', message: 'new arrival', createdAtMs: Date.now() }]);
    await new Promise(resolve => setTimeout(resolve, 2100)); await settle();
    assert.equal(el('total').textContent, '3');
    assert.equal(fullReads, 0);
    assert.ok(sinceReads >= 1);
    // A same-key re-save replaces the dashboard's copy instead of duplicating it.
    await w.ABEMACommentStore.append([{ id: 'c', userId: 'user-c', message: 'edited arrival', createdAtMs: Date.now() }]);
    await new Promise(resolve => setTimeout(resolve, 2100)); await settle();
    assert.equal(el('total').textContent, '3');
    // Clearing the history is a reset: reloaded at once, without waiting for the timer.
    await store.local.set({ comments: [] }); await settle();
    assert.equal(el('total').textContent, '0');
    assert.equal(fullReads, 1, 'one merged window: the last 30 days');
    w.ABEMACommentStore.getAll = getAll;
  } finally { page.close(); }
});

test('the dashboard reads only the period it shows and reloads when the anchor or window moves', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, comments: [
    { id: 'ancient', userId: 'user-a', message: '60日前', createdAtMs: now - 60 * day },
    { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now - 1000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    // Record what each reload reads; the dashboard must never read the whole history.
    let read = [];
    const getRange = w.ABEMACommentStore.getRange, getAll = w.ABEMACommentStore.getAll;
    w.ABEMACommentStore.getRange = async (...args) => { const out = await getRange(...args); read.push(...out.map(c => c.id)); return out; };
    w.ABEMACommentStore.getAll = () => { throw new Error('the dashboard must not read the whole history'); };
    el('windowValue').value = '30'; el('windowUnit').value = '1440';
    await el('applyWindow').onclick(); await settle();
    assert.deepEqual(read, ['recent'], 'history older than the windows is not read');
    // The summary still describes the whole stored history.
    assert.match(el('availableSpan').textContent, /\/ 2件 \//);
    // Browsing an earlier anchor reads only that period (learned-mute candidates come
    // from the service worker, so the last 30 days are not read as well).
    read = [];
    el('historyAnchor').value = new Date(now - 60 * day + 9 * 3600000 + 60000).toISOString().slice(0, 16);
    await el('applyWindow').onclick(); await settle();
    assert.deepEqual(read, ['ancient']);
    assert.equal(el('total').textContent, '1');
    assert.match(el('detailComments').textContent + el('usersBody').textContent, /user-a/);
    // A transfer export still contains every comment, in time order, read in pages.
    w.ABEMACommentStore.getAll = getAll;
    let exported;
    w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await w.exportTransfer();
    assert.deepEqual(exported.data.comments.map(c => c.id), ['ancient', 'recent']);
    assert.match(el('transferStatus').textContent, /コメント 2件/);
  } finally { page.close(); }
});

test('the stored-count summary settles after the last save, without another save', async () => {
  const store = fixture(data => ({ ...data, comments: [] }));
  const page = await dashboard(store, { boundsRefreshMs: 300 });
  try {
    const { w, el } = page;
    assert.equal(el('availableSpan').textContent, '保存データなし');
    await new Promise(resolve => setTimeout(resolve, 350));
    // One save just after the summary was counted, then nothing else.
    await w.ABEMACommentStore.append([{ id: 'only', userId: 'user-a', message: '1件', createdAtMs: Date.now() }]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.match(el('availableSpan').textContent, /\/ 1件 \//);
    assert.equal(el('total').textContent, '1');
  } finally { page.close(); }
});

test('re-saving the newest comment with an earlier time reloads the window it moved to', async () => {
  const day = 86400000, now = Date.now(), earlier = now - 120 * day;
  const store = fixture(data => ({ ...data, comments: [
    { id: 'earlier', userId: 'user-a', message: '120日前', createdAtMs: earlier },
    { id: 'new', userId: 'user-b', message: '最新', createdAtMs: now }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('total').textContent, '1');
    await w.ABEMACommentStore.append([{ id: 'new', userId: 'user-b', message: '修正', createdAtMs: earlier + 1000 }]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    // The newest comment is now 120 days ago; the latest 60 minutes before it hold both.
    assert.equal(el('total').textContent, '2');
    assert.match(el('availableSpan').textContent, /\/ 2件 \//);
  } finally { page.close(); }
});

test('a one-hour view reads one hour; widening the window reads more', async () => {
  const now = Date.now();
  const comments = [
    { id: 'hours-ago', userId: 'user-a', message: '3時間前', createdAtMs: now - 3 * 3600000 },
    { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now - 1000 }
  ];
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('total').textContent, '1');
    let read = [];
    const getRange = w.ABEMACommentStore.getRange;
    w.ABEMACommentStore.getRange = async (...args) => { const out = await getRange(...args); read.push(...out.map(c => c.id)); return out; };
    // A restore reloads the period on screen: one hour, so one comment is read.
    await store.local.set({ comments }); await settle(); await settle();
    assert.deepEqual(read, ['recent']);
    read = [];
    el('windowValue').value = '1'; el('windowUnit').value = '1440';
    await el('applyWindow').onclick(); await settle();
    assert.deepEqual(read.sort(), ['hours-ago', 'recent']);
    assert.equal(el('total').textContent, '2');
  } finally { page.close(); }
});

test('period exports are built from parts: one JSON object or CSV row per part', async () => {
  const now = Date.now();
  const store = fixture(data => ({ ...data, comments: [
    { id: 'p1', userId: 'user-a', message: 'ドル記号 $& と $1 とカンマ,改行\nを含む', createdAtMs: now - 2000 },
    { id: 'p2', userId: 'user-b', message: '=SUM(1)', createdAtMs: now - 1000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    const downloads = [];
    w.download = (name, content, type) => downloads.push({ name, content, type });
    el('exportJson').onclick();
    el('exportCsv').onclick();
    await w.exportTransfer();
    const [json, csv, transfer] = downloads;
    assert.ok(Array.isArray(json.content) && Array.isArray(csv.content) && Array.isArray(transfer.content));
    const rows = JSON.parse(json.content.join(''));
    assert.deepEqual(rows.map(c => c.id), ['p1', 'p2']);
    assert.equal(rows[0].message, 'ドル記号 $& と $1 とカンマ,改行\nを含む');
    assert.equal(json.content.length, 4, '[ + one part per comment + ]');
    assert.equal(csv.content.length, 3, 'header + one part per row');
    assert.equal(csv.content.join(''), w.ABEMACsvExport.document(rows.map(c => [
      new Date(c.createdAtMs).toISOString(), c.userId, c.message, c.pageTitle, JSON.stringify(c.userTags)])));
    assert.match(csv.content[2], /"'=SUM\(1\)"/);
    const backup = JSON.parse(transfer.content.join(''));
    assert.deepEqual(backup.data.comments.map(c => c.message), [rows[0].message, '=SUM(1)']);
    assert.equal(backup.schemaVersion, 6);
  } finally { page.close(); }
});

test('invalidating an in-flight preview makes the next identical request read again', async () => {
  const page = await dashboard(fixture(data => ({...data, moderationSettings:{learningEnabled:false}})));
  try {
    const {w} = page, settings = {learningEnabled:true};
    let reads = 0;
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    w.ABEMACommentStore.getRecent = async () => {
      if (++reads === 1) {
        started.resolve();
        await resume.promise;
      }
      return [];
    };
    const first = w.ABEMALearningPreview.preview(settings);
    await started.promise;
    w.ABEMALearningPreview.invalidate();
    const second = w.ABEMALearningPreview.preview(settings, {force:true});
    const third = w.ABEMALearningPreview.preview(settings);
    resume.resolve();
    await Promise.all([first, second, third]);
    await w.ABEMALearningPreview.preview(settings);
    assert.equal(reads, 2);
  } finally { page.close(); }
});

test('late preview results cannot replace newer settings or re-enable a disabled preview', async () => {
  const page = await dashboard(fixture(data => ({...data, moderationSettings:{learningEnabled:false}})));
  try {
    const {w, el} = page, pending = [];
    w.chrome.runtime.sendMessage = () => {
      const request = Promise.withResolvers();
      pending.push(request);
      return request.promise;
    };
    const settings = {learningEnabled:true};
    w.renderLearningCandidates(settings);
    await Promise.resolve();
    w.renderLearningCandidates({...settings, learningMinMutedUsers:7});
    await Promise.resolve();
    assert.equal(pending.length, 2);
    pending[1].resolve({ok:true, ready:false, reason:'new preview'});
    await settle();
    pending[0].resolve({ok:true, ready:false, reason:'obsolete preview'});
    await settle();
    assert.equal(el('learningStatus').textContent, 'new preview');

    w.renderLearningCandidates(settings, true);
    await Promise.resolve();
    w.renderLearningCandidates({learningEnabled:false});
    pending[2].reject(new Error('late rejection'));
    await settle();
    assert.match(el('learningStatus').textContent, /無効/);
    assert.equal(el('learningCandidates').textContent, '');
  } finally { page.close(); }
});

test('the dashboard never reads the learning memory snapshot itself; candidates come from the worker', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true } }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    let snapshotReads = 0, previews = 0;
    const withLock = w.ABEMALearningMemoryStore.withLock;
    w.ABEMALearningMemoryStore.withLock = (...args) => { snapshotReads++; return withLock(...args); };
    w.chrome.runtime.sendMessage = async message => {
      if (message.type === 'PREVIEW_LEARNING_CANDIDATES') {
        previews++;
        return { ok: true, ready: true, mode: 'muted-users', trainingUsers: 3, normalUsers: 5, candidateCount: 1,
          candidates: [{ userId: 'user-b', score: 0.5, commentCount: 2, patterns: [] }] };
      }
      return { ok: true };
    };
    // A change to the examples asks for fresh candidates (and reloads the page data).
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    await w.load(false); await settle();
    assert.equal(snapshotReads, 0);
    assert.ok(previews >= 1);
    assert.match(el('learningStatus').textContent, /候補 1人/);
  } finally { page.close(); }
});

test('refreshes after new comments keep the window being edited and a text selection', async () => {
  const now = Date.now();
  const store = fixture(data => ({ ...data, comments: [{ id: 'a1', userId: 'user-a', message: 'コピーしたい本文', createdAtMs: now - 2000 }] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('total').textContent, '1');
    // The user starts typing "2" hours but has not pressed apply yet.
    el('windowValue').value = '2'; el('windowUnit').value = '60';
    // The user selects comment text to copy.
    const range = w.document.createRange();
    range.selectNodeContents(w.document.querySelector('main'));
    w.document.getSelection().removeAllRanges(); w.document.getSelection().addRange(range);
    await w.ABEMACommentStore.append([{ id: 'a2', userId: 'user-b', message: '新着', createdAtMs: now - 1000 }]);
    // Another page changes tags (a full reload without forms), too.
    await store.local.set({ userTags: { 'user-b': ['新着'] } });
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.equal(el('windowValue').value, '2', 'the edited value is kept');
    assert.equal(el('windowUnit').value, '60');
    assert.equal(el('total').textContent, '1', 'no redraw while text is selected');
    // Once the selection is gone, the held redraw happens.
    w.document.getSelection().removeAllRanges();
    w.document.dispatchEvent(new w.Event('selectionchange')); await settle();
    assert.equal(el('total').textContent, '2');
    // Applying the edited window saves it and keeps the controls on it.
    await el('applyWindow').onclick(); await settle();
    assert.equal(store.state.analysisWindowMinutes, 120);
    await w.load(false); await settle();
    assert.equal(el('windowValue').value, '2');
  } finally { page.close(); }
});

test('new comments alone refresh learned-mute candidates once the interval has passed', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true } }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    let answer = { ok: true, ready: true, mode: 'muted-users', trainingUsers: 3, normalUsers: 5, candidateCount: 0, candidates: [] };
    let previews = 0;
    w.chrome.runtime.sendMessage = async message => {
      if (message.type === 'PREVIEW_LEARNING_CANDIDATES') { previews++; return answer; }
      return { ok: true };
    };
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    assert.match(el('learningStatus').textContent, /候補 0人/);
    // The service worker now finds a candidate among new comments.
    answer = { ...answer, candidateCount: 1, candidates: [{ userId: 'new-user', score: 0.6, commentCount: 3, patterns: [] }] };
    const realNow = Date.now, start = realNow();
    w.Date.now = () => start + 11000; // the 10-second interval has passed
    try {
      await w.ABEMACommentStore.append([{ id: 'n1', userId: 'new-user', message: '一致する投稿', createdAtMs: realNow() }]);
      await new Promise(resolve => setTimeout(resolve, 2500)); await settle(); await settle();
    } finally { w.Date.now = realNow; }
    assert.match(el('learningStatus').textContent, /候補 1人/);
    assert.match(el('learningCandidates').textContent, /new-user/);
  } finally { page.close(); }
});

test('a window applied in another dashboard updates this one, controls and chart', async () => {
  const now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: [
    { id: 'h', userId: 'user-a', message: '90分前', createdAtMs: now - 90 * 60000 },
    { id: 'r', userId: 'user-b', message: '最近', createdAtMs: now - 1000 }
  ] }));
  const first = await dashboard(store), second = await dashboard(store);
  try {
    assert.equal(second.el('total').textContent, '1');
    first.el('windowValue').value = '2'; first.el('windowUnit').value = '60';
    await first.el('applyWindow').onclick(); await settle(); await settle();
    assert.equal(store.state.analysisWindowMinutes, 120);
    assert.equal(second.el('windowValue').value, '2');
    assert.equal(second.el('windowUnit').value, '60');
    assert.equal(second.el('total').textContent, '2');
    assert.match(second.el('timelineTitle').textContent, /2時間/);
  } finally { first.close(); second.close(); }
});

function selectText(w, node) {
  const range = w.document.createRange(); range.selectNodeContents(node);
  w.document.getSelection().removeAllRanges(); w.document.getSelection().addRange(range);
}
function clearSelection(w) {
  w.document.getSelection().removeAllRanges();
  w.document.dispatchEvent(new w.Event('selectionchange'));
}
const evidenceAnswer = { ok: true, ready: true, mode: 'selected-comments', selectedSamples: 1, normalUsers: 5, candidateCount: 1,
  candidates: [{ userId: 'cand', score: 0.7, commentCount: 2, patterns: [], matchedCommentCount: 1,
    evidence: [{ message: 'コピーしたい本文', createdAtMs: Date.now(), sourceUserId: 'src', sourceMessage: '学習元', score: 0.7 }] }] };

test('a tag update from another page keeps a selection in the learned-mute candidates', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true } }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    w.chrome.runtime.sendMessage = async message => message.type === 'PREVIEW_LEARNING_CANDIDATES' ? evidenceAnswer : { ok: true };
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    const details = el('learningCandidates').querySelector('.learning-evidence');
    details.open = true;
    selectText(w, details.querySelector('.msg'));
    await store.local.set({ userTags: { 'user-a': ['別画面'] } }); await settle(); await settle();
    assert.equal(el('learningCandidates').querySelector('.learning-evidence'), details, 'the candidate box was redrawn');
    assert.equal(details.open, true);
    assert.equal(String(w.document.getSelection()), 'コピーしたい本文');
    clearSelection(w); await settle();
    assert.match(el('learningCandidates').textContent, /cand/);
    assert.notEqual(el('learningCandidates').querySelector('.learning-evidence'), details, 'the held redraw ran');
  } finally { page.close(); }
});

test('turning learning off while a candidate answer waits for a selection shows the current state', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true } }));
  const page = await dashboard(store);
  const errors = [];
  try {
    const { w, el } = page;
    w.addEventListener('error', event => errors.push(event.error || event.message));
    let answer = { ...evidenceAnswer, candidateCount: 0, candidates: [] };
    w.chrome.runtime.sendMessage = async message => message.type === 'PREVIEW_LEARNING_CANDIDATES' ? answer : { ok: true };
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    assert.match(el('learningStatus').textContent, /候補 0人/);
    selectText(w, w.document.querySelector('main'));
    answer = evidenceAnswer;
    const realNow = Date.now, start = realNow();
    w.Date.now = () => start + 11000;
    try {
      await w.ABEMACommentStore.append([{ id: 'n1', userId: 'cand', message: '新着', createdAtMs: realNow() }]);
      await new Promise(resolve => setTimeout(resolve, 2500)); await settle(); await settle();
    } finally { w.Date.now = realNow; }
    assert.match(el('learningStatus').textContent, /候補 0人/, 'the new answer waits for the selection');
    await store.local.set({ moderationSettings: { learningEnabled: false } }); await settle(); await settle();
    clearSelection(w); await settle();
    assert.deepEqual(errors, []);
    assert.equal(el('learningCandidates').innerHTML, '');
    assert.match(el('learningStatus').textContent, /学習型ミュートは無効です/);
  } finally { page.close(); }
});

test('learning turned off in another page keeps a selection in the comment results here', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true } }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    w.chrome.runtime.sendMessage = async message => message.type === 'PREVIEW_LEARNING_CANDIDATES' ? evidenceAnswer : { ok: true };
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    assert.match(el('learningStatus').textContent, /候補 1人/);
    const message = w.document.querySelector('#commentResults article .msg');
    assert.ok(message, 'a comment is listed');
    const text = message.textContent;
    selectText(w, message);
    // Another analysis page saves the setting.
    await store.local.set({ moderationSettings: { learningEnabled: false } }); await settle(); await settle();
    assert.equal(w.document.querySelector('#commentResults article .msg'), message, 'the comment results were redrawn');
    assert.equal(String(w.document.getSelection()), text);
    clearSelection(w); await settle();
    assert.equal(el('learningCandidates').innerHTML, '');
    assert.match(el('learningStatus').textContent, /学習型ミュートは無効です/);
    assert.notEqual(w.document.querySelector('#commentResults article .msg'), message, 'the held redraw ran');
  } finally { page.close(); }
});

test('a held candidate answer is drawn when a redraw elsewhere drops the selection', async () => {
  const store = fixture(data => ({ ...data, moderationSettings: { learningEnabled: true },
    autoMuteLog: [{ userId: 'logged', reason: '選択する理由', at: Date.now() }] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    let answer = { ...evidenceAnswer, candidateCount: 0, candidates: [] };
    w.chrome.runtime.sendMessage = async message => message.type === 'PREVIEW_LEARNING_CANDIDATES' ? answer : { ok: true };
    await store.local.set({ learningSelectedSamples: { version: 1, samples: [] } }); await settle(); await settle();
    assert.match(el('learningStatus').textContent, /候補 0人/);
    selectText(w, el('autoMuteLog').querySelector('.mute-log-item'));
    answer = evidenceAnswer;
    const realNow = Date.now, start = realNow();
    w.Date.now = () => start + 11000;
    try {
      await w.ABEMACommentStore.append([{ id: 'n1', userId: 'cand', message: '新着', createdAtMs: realNow() }]);
      await new Promise(resolve => setTimeout(resolve, 2500)); await settle(); await settle();
    } finally { w.Date.now = realNow; }
    assert.match(el('learningStatus').textContent, /候補 0人/, 'held while selecting');
    // A tag change redraws the auto-mute log, which drops the selection; no selectionchange follows.
    await store.local.set({ userTags: { 'user-a': ['別画面'] } }); await settle(); await settle();
    assert.equal(String(w.document.getSelection()), '');
    assert.match(el('learningStatus').textContent, /候補 1人/);
    assert.match(el('commentResults').textContent, /新着/);
  } finally { page.close(); }
});

test('the refresh button redraws at once even with text selected', async () => {
  const store = fixture(), page = await dashboard(store);
  try {
    const { w, el } = page;
    const message = w.document.querySelector('#commentResults article .msg');
    selectText(w, message);
    el('refresh').click(); await settle(); await settle();
    assert.notEqual(w.document.querySelector('#commentResults article .msg'), message);
  } finally { page.close(); }
});

test('an empty program name is shown, saved, transferred and checked as empty', async () => {
  const store = storage({ autoProgramSettings: { enabled: true } });
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('autoProgramKeyword').value, '');
    const sent = [];
    w.chrome.runtime.sendMessage = async message => { sent.push(message.type); return { ok: true }; };
    await el('saveAutoProgram').onclick(); await settle();
    assert.equal(store.state.autoProgramSettings.keyword, '');
    await page.w.load(); await settle();
    assert.equal(el('autoProgramKeyword').value, '');
    let exported;
    w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await w.exportTransfer();
    assert.equal(exported.data.autoProgramSettings.keyword, '');
    await store.local.set({ autoProgramSettings: { ...store.state.autoProgramSettings, keyword: '別の番組' } });
    await w.importTransferFile({ text: async () => JSON.stringify(exported) });
    assert.equal(store.state.autoProgramSettings.keyword, '');
    sent.length = 0;
    await el('inspectAutoProgram').onclick();
    assert.deepEqual(sent, []);
    assert.match(el('autoProgramStatus').textContent, /番組名を入力/);
  } finally { page.close(); }
});

test('the program-name slot needs a day only when it has a name', async () => {
  const store = storage({ autoProgramSettings: { enabled: true, primaryEnabled: true, keyword: '' } });
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    w.chrome.runtime.sendMessage = async () => ({ ok: true });
    w.document.querySelectorAll('.autoProgramDay').forEach(cb => { cb.checked = false; });
    await el('saveAutoProgram').onclick(); await settle();
    assert.equal(el('autoProgramSaved').textContent.includes('監視曜日'), false);
    assert.deepEqual(store.state.autoProgramSettings.days, []);
    assert.equal(store.state.autoProgramSettings.primaryEnabled, true);
    el('autoProgramKeyword').value = '別の番組';
    await el('saveAutoProgram').onclick(); await settle();
    assert.match(el('autoProgramSaved').textContent, /監視曜日を1つ以上/);
    assert.equal(store.state.autoProgramSettings.keyword, '');
  } finally { page.close(); }
});

test('a transfer file keeps the newest comments that fit the import limit and says how many were left out', async () => {
  const now = Date.now();
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, userId: `u${i % 5}`, message: `コメント${i}`.padEnd(30, 'あ'), createdAtMs: now - (40 - i) * 1000 }));
  const store = fixture(data => ({ ...data, comments: many }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    let parts;
    w.download = (_name, content) => { parts = [].concat(content); };
    await w.exportTransfer();
    const full = Buffer.byteLength(parts.join(''));
    const limit = full - 1000; // about ten comments too many
    w.ABEMA_TRANSFER_MAX_BYTES = limit;
    await w.exportTransfer();
    const text = parts.join('');
    assert.ok(Buffer.byteLength(text) <= limit, `${Buffer.byteLength(text)} > ${limit}`);
    const exported = JSON.parse(text);
    const ids = exported.data.comments.map(c => c.id);
    assert.ok(ids.length > 0 && ids.length < 40, String(ids.length));
    assert.equal(ids.at(-1), 'c39', 'the newest comment is kept');
    assert.ok(!ids.includes('c0'), 'the oldest are left out');
    assert.deepEqual(ids, many.slice(40 - ids.length).map(c => c.id));
    const omitted = 40 - ids.length;
    assert.match(el('transferStatus').textContent, new RegExp(`古いコメント ${omitted}件は含めていません`));
    assert.equal((await w.ABEMACommentStore.getAll()).length, 40, 'nothing is deleted');
    // The smaller file reads back in another installation with the same limit.
    const other = await dashboard(fixture(data => ({ ...data, comments: [] })));
    try {
      other.w.ABEMA_TRANSFER_MAX_BYTES = limit;
      await other.w.importTransferFile({ size: Buffer.byteLength(text), text: async () => text });
      assert.doesNotMatch(other.el('transferStatus').textContent, /失敗|読み込めません/);
      assert.equal(other.w.ABEMACommentStore && (await other.w.ABEMACommentStore.getAll()).length, ids.length);
    } finally { other.close(); }
    // A file over the limit is refused before reading.
    await w.importTransferFile({ size: limit + 1, text: async () => text });
    assert.match(el('transferStatus').textContent, /MBを超える引継ぎファイルは読み込めません/);
  } finally { page.close(); }
});

test('a transfer file that fits the limit to the byte leaves no comment out', async () => {
  // N comments are joined by N-1 commas, so a file exactly at the limit must keep them all,
  // and one byte over must drop exactly the oldest one (#47 review).
  const now = Date.now();
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, userId: `u${i % 3}`, message: `日本語のコメント${i}`, createdAtMs: now - (12 - i) * 1000 }));
  const page = await dashboard(fixture(data => ({ ...data, comments: many })));
  try {
    const { w, el } = page;
    let parts;
    w.download = (_name, content) => { parts = [].concat(content); };
    const exportAt = async limit => {
      w.ABEMA_TRANSFER_MAX_BYTES = limit;
      await w.exportTransfer();
      const text = parts.join('');
      assert.ok(Buffer.byteLength(text) <= limit, `${Buffer.byteLength(text)} > ${limit}`);
      const ids = JSON.parse(text).data.comments.map(c => c.id);
      assert.deepEqual(ids, many.slice(12 - ids.length).map(c => c.id), 'the newest are kept');
      return { omitted: 12 - ids.length, bytes: Buffer.byteLength(text), status: el('transferStatus').textContent };
    };
    w.ABEMA_TRANSFER_MAX_BYTES = 256 * 1024 * 1024;
    await w.exportTransfer();
    const full = parts.join('');
    const fullBytes = Buffer.byteLength(full);
    const stored = JSON.parse(full).data.comments;
    assert.equal(stored.length, 12);
    // Size of the file that keeps all but the oldest `k`: each dropped comment takes its comma with it.
    const sizeWithout = k => fullBytes - stored.slice(0, k).reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c)) + 1, 0);
    for (const k of [0, 3]) {
      const fit = sizeWithout(k);
      const over = await exportAt(fit - 1); // the file is one byte over the limit
      const exact = await exportAt(fit);
      const under = await exportAt(fit + 1); // the file is one byte under the limit
      assert.deepEqual([under.omitted, exact.omitted, over.omitted], [k, k, k + 1], `dropping ${k}`);
      assert.equal(exact.bytes, fit);
      if (k === 0) assert.doesNotMatch(exact.status, /含めていません/);
      else assert.match(exact.status, new RegExp(`古いコメント ${k}件は含めていません`));
      assert.match(over.status, new RegExp(`古いコメント ${k + 1}件は含めていません`));
    }
  } finally { page.close(); }
});

// #48: "保存分すべて" shows the whole saved history, not only the 30 days before the
// newest comment, now that comments are never deleted automatically.
test('"保存分すべて" shows comments older than 30 days, page by page, and returns to a period on 適用', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: [
    { id: 'ancient', userId: 'user-old', message: '90日前のコメント', createdAtMs: now - 90 * day },
    { id: 'month', userId: 'user-a', message: '40日前', createdAtMs: now - 40 * day },
    { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now - 1000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('total').textContent, '1');
    const getAll = w.ABEMACommentStore.getAll;
    w.ABEMACommentStore.getAll = () => { throw new Error('the dashboard must read the history in pages'); };
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '3');
    assert.match(el('usersBody').textContent, /user-old/);
    assert.match(el('timelineTitle').textContent, /保存分すべて（約90日）/);
    assert.equal(el('showAllHistory').getAttribute('aria-pressed'), 'true');
    assert.match(el('historyRangeStatus').textContent, /すべてのコメント/);
    // The stored period is left as it was.
    assert.equal(store.state.analysisWindowMinutes, 60);
    // Comment search covers the whole history too.
    el('commentQuery').value = '90日前'; el('commentQuery').oninput();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.match(el('commentStatus').textContent, /1件一致 \/ 分析範囲内 3件/);
    // The period export holds every comment, oldest first.
    let exported; w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    el('exportJson').onclick();
    assert.deepEqual(exported.map(c => c.id), ['ancient', 'month', 'recent']);
    // Reading everything takes seconds with a large history, so a new page opens with
    // the stored period again.
    w.ABEMACommentStore.getAll = getAll;
    const reopened = await dashboard(store);
    try {
      assert.equal(reopened.el('total').textContent, '1');
      assert.equal(reopened.el('windowValue').value, '1');
    } finally { reopened.close(); }
    // 適用 with the field left empty goes back to the last period (60 minutes).
    await el('applyWindow').onclick(); await settle();
    assert.equal(el('total').textContent, '1');
    assert.equal(el('windowValue').value, '1'); assert.equal(el('windowUnit').value, '60');
    assert.equal(el('showAllHistory').getAttribute('aria-pressed'), 'false');
    assert.equal(el('historyRangeStatus').textContent, '');
    assert.equal(store.state.analysisWindowMinutes, 60);
  } finally { page.close(); }
});

test('applying a period while the whole history is being read stops that read', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 50 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (49 - i) * day })) }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    const forEachPage = w.ABEMACommentStore.forEachSavedPage;
    let pages = 0;
    // Read one comment per page so the read can be overtaken.
    w.ABEMACommentStore.forEachSavedPage = (callback, options) => forEachPage(list => { pages++; callback(list); }, { ...options, pageSize: 1 });
    const all = el('showAllHistory').onclick();
    await new Promise(resolve => setTimeout(resolve, 0));
    el('windowValue').value = '2'; el('windowUnit').value = '1440';
    await Promise.all([all, el('applyWindow').onclick()]); await settle();
    assert.ok(pages < 50, `the whole history was read (${pages} pages)`);
    assert.equal(el('total').textContent, '3');
    assert.equal(el('windowValue').value, '2');
    assert.equal(el('historyRangeStatus').textContent, '');
  } finally { page.close(); }
});

test('with the whole history on screen, new comments are read alone and appended without reading everything again', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, comments: [
    { id: 'ancient', userId: 'user-old', message: '60日前', createdAtMs: now - 60 * day },
    { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now - 5000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '2');
    let fullReads = 0, since = 0;
    for (const name of ['getAll', 'getRange', 'forEachPage', 'forEachSavedPage']) {
      const original = w.ABEMACommentStore[name];
      w.ABEMACommentStore[name] = (...args) => { fullReads++; return original(...args); };
    }
    const getSince = w.ABEMACommentStore.getSince;
    w.ABEMACommentStore.getSince = (...args) => { since++; return getSince(...args); };
    await w.ABEMACommentStore.append([{ id: 'live', userId: 'user-c', message: '新着', createdAtMs: now }]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.equal(el('total').textContent, '3');
    // A comment saved late with an earlier time still lands in time order.
    await w.ABEMACommentStore.append([{ id: 'late', userId: 'user-d', message: '遅延', createdAtMs: now - 30 * day - 1 }]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.equal(el('total').textContent, '4');
    assert.equal(fullReads, 0, 'automatic refreshes do not read the whole history again');
    assert.ok(since >= 2);
    let exported; w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    el('exportJson').onclick();
    assert.deepEqual(exported.map(c => c.id), ['ancient', 'late', 'recent', 'live']);
  } finally { page.close(); }
});

// #49 review 3: the whole history used to be read in one readonly transaction, so every
// save waited until the read ended (live capture lost comments when stopped meanwhile).
// The dashboard reads pages of 2 here (historyPageSize). The hook only watches: any
// getAll asking for 2 or more than 1000 records (the page size before this fix) is a page
// of the whole-history read, and `onPage` runs after it with the ids read so far.
function hookHistoryPages(onPage) {
  const { IDBIndex } = require('fake-indexeddb');
  const getAll = IDBIndex.prototype.getAll;
  const seen = [];
  let pages = 0;
  IDBIndex.prototype.getAll = function (range, count) {
    const request = getAll.call(this, range, count);
    if (count === 2 || count > 1000) request.addEventListener('success', () => { seen.push(...request.result.map(r => r.id)); onPage(++pages, seen); });
    return request;
  };
  return () => { IDBIndex.prototype.getAll = getAll; };
}
async function waitFor(check, message, ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
const byTimeAndId = list => list.map(c => ({ id: c.id, message: c.message, createdAtMs: c.createdAtMs }))
  .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || String(a.id).localeCompare(String(b.id)));

test('a save made while the whole history is read completes between its pages', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 20 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (60 - i) * day })) }));
  const page = await dashboard(store, { historyPageSize: 2 });
  let saved = null, pagesAfterSave = 0, pagesTotal = 0;
  const restore = hookHistoryPages(pages => {
    pagesTotal = pages;
    if (saved === true) pagesAfterSave++;
    if (pages === 1) { saved = false; page.w.ABEMACommentStore.append([{ id: 'live', userId: 'user-live', message: '受信', createdAtMs: now }]).then(() => { saved = true; }); }
  });
  try {
    const { el } = page;
    await el('showAllHistory').onclick(); await settle();
    assert.ok(pagesAfterSave > 0, `the save waited until the whole history was read (${pagesTotal} pages)`);
    assert.ok(pagesTotal >= 5, `the read was not paged (${pagesTotal})`);
    await waitFor(() => el('total').textContent === '21', `the saved comment is not shown (${el('total').textContent})`);
  } finally { restore(); page.close(); }
});

test('the whole history read in pages has no duplicates or gaps with saves, re-saves, equal times and late comments', async () => {
  const day = 86400000, now = Date.now(), same = now - 10 * day;
  // Seven comments share one time, so pages of 2 split the run; "late" and "late-old"
  // were saved after newer comments (late arrivals).
  const initial = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (50 - i) * day })),
    ...Array.from({ length: 7 }, (_, i) => ({ id: `same${i}`, userId: 'user-same', message: `同時刻${i}`, createdAtMs: same })),
    { id: 'late', userId: 'user-late', message: '遅着', createdAtMs: now - 55 * day },
    { id: 'recent', userId: 'user-r', message: '最近', createdAtMs: now - 1000 },
    { id: 'late-old', userId: 'user-late', message: '遅着2', createdAtMs: same }
  ];
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: initial }));
  const page = await dashboard(store, { historyPageSize: 2 });
  let writes = null;
  const restore = hookHistoryPages((pages, seen) => {
    if (pages !== 2) return;
    // One re-saved comment was already read, one was not.
    const read = seen[0], unread = initial.map(c => c.id).find(id => !seen.includes(id));
    const api = page.w.ABEMACommentStore;
    writes = Promise.all([
      api.append([{ id: 'live', userId: 'user-live', message: '新着', createdAtMs: now }]),
      api.append([{ id: 'late-live', userId: 'user-live', message: '読み込み中の遅着', createdAtMs: same }]),
      api.append([{ ...initial.find(c => c.id === read), message: '更新済み(読んだ後)' }]),
      api.append([{ ...initial.find(c => c.id === unread), message: '更新済み(読む前)', createdAtMs: now - 70 * day }])
    ]);
  });
  try {
    const { w, el } = page;
    let exported;
    w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await el('showAllHistory').onclick();
    assert.ok(writes, 'no write was made during the read'); await writes; await settle();
    const expected = byTimeAndId(await store.env.comments());
    assert.equal(expected.length, 18);
    await waitFor(() => el('total').textContent === '18', `shown ${el('total').textContent}, stored 18`);
    el('exportJson').onclick();
    assert.equal(new Set(exported.map(c => c.id)).size, exported.length, 'a comment is shown twice');
    assert.deepEqual(byTimeAndId(exported), expected);
    assert.deepEqual(exported.map(c => c.createdAtMs), [...exported.map(c => c.createdAtMs)].sort((a, b) => a - b));
  } finally { restore(); page.close(); }
});

// #49 re-review 2: comments re-saved during the read (no new IDs) must be in the first
// draw and its exports, not only after the next automatic refresh. The saves here notify
// nothing, so no automatic refresh can fill the gap.
test('the first draw of the whole history already holds comments re-saved during the read', async () => {
  const day = 86400000, now = Date.now();
  const initial = Array.from({ length: 11 }, (_, i) => ({ id: `c${i}`, userId: `user-${i}`, message: `元${i}`, createdAtMs: now - (40 - i) * day }));
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: initial }));
  const page = await dashboard(store, { historyPageSize: 2 });
  let writes = null, pending = null;
  const restore = hookHistoryPages((pages, seen) => {
    if (pages !== 1) return;
    const read = seen[1], unread = initial.map(c => c.id).find(id => !seen.includes(id) && id !== 'c10');
    pending = [read, unread];
    writes = Promise.all([
      store.env.testStore.append([{ ...initial.find(c => c.id === read), message: '更新(読んだ後)' }]),
      store.env.testStore.append([{ ...initial.find(c => c.id === unread), message: '更新(読む前)', createdAtMs: now - 50 * day }])
    ]);
  });
  try {
    const { w, el } = page;
    let exported = null;
    w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await el('showAllHistory').onclick();
    assert.ok(writes, 'no write was made during the read'); await writes;
    assert.equal(el('exportJson').disabled, false);
    el('exportJson').onclick();
    const stored = await store.env.comments();
    assert.equal(stored.length, 11);
    assert.equal(el('total').textContent, '11');
    assert.equal(new Set(exported.map(c => c.id)).size, exported.length, 'a comment is shown twice');
    assert.deepEqual(byTimeAndId(exported), byTimeAndId(stored));
    for (const id of pending) assert.match(exported.find(c => c.id === id).message, /^更新/);
  } finally { restore(); page.close(); }
});

test('if reading what was saved during the whole-history read fails, the exports stay off and the page says so', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 6 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (20 - i) * day })) }));
  const page = await dashboard(store, { historyPageSize: 2 });
  try {
    const { w, el } = page;
    let downloads = 0;
    w.download = () => { downloads++; };
    const getSince = w.ABEMACommentStore.getSince;
    w.ABEMACommentStore.getSince = async () => { throw new Error('差分の読み取りエラー'); };
    await el('showAllHistory').onclick();
    w.ABEMACommentStore.getSince = getSince;
    assert.equal(el('exportJson').disabled, true);
    el('exportJson').onclick();
    assert.equal(downloads, 0);
    assert.match(el('historyRangeStatus').textContent, /読み込めませんでした: 差分の読み取りエラー/);
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '6');
    assert.equal(el('exportJson').disabled, false);
  } finally { page.close(); }
});

test('a restore while the whole history is read in pages shows only the restored comments', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 12 }, (_, i) => (
    { id: `old${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (40 - i) * day })) }));
  const page = await dashboard(store, { historyPageSize: 2 });
  const restored = Array.from({ length: 5 }, (_, i) => ({ id: `new${i}`, userId: `user-n${i}`, message: `復元${i}`, createdAtMs: now - (30 - i) * day }));
  let reset = null;
  const restore = hookHistoryPages(pages => { if (pages === 2 && !reset) reset = store.local.set({ comments: restored }); });
  try {
    const { w, el } = page;
    let exported;
    w.download = (_name, text) => { exported = JSON.parse([].concat(text).join('')); };
    await el('showAllHistory').onclick();
    assert.ok(reset, 'no restore was made during the read'); await reset; await settle();
    await waitFor(() => el('total').textContent === '5' && !el('exportJson').disabled, `shown ${el('total').textContent} after the restore`);
    el('exportJson').onclick();
    assert.deepEqual(byTimeAndId(exported), byTimeAndId(restored));
  } finally { restore(); page.close(); }
});

// #49 review 1: while the whole history is being read, the period exports must not write
// a list the screen does not show (they used to write [] mid-read).
test('the period JSON and CSV are off while the whole history is read, and follow the screen afterwards', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 6 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (5 - i) * day })) }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    assert.equal(el('total').textContent, '1');
    let downloads = 0, exported;
    w.download = (_name, content) => { downloads++; exported = [].concat(content).join(''); };
    // Hold the read after its first page.
    const forEachPage = w.ABEMACommentStore.forEachSavedPage;
    let release, firstPage;
    const held = new Promise(resolve => { release = resolve; });
    const reached = new Promise(resolve => { firstPage = resolve; });
    w.ABEMACommentStore.forEachSavedPage = async (callback, options) => {
      const pages = [];
      await forEachPage(list => pages.push(list), { ...options, pageSize: 2 });
      callback(pages[0]); firstPage(); await held;
      for (const list of pages.slice(1)) callback(list);
    };
    const all = el('showAllHistory').onclick();
    await reached;
    assert.equal(el('exportJson').disabled, true);
    assert.equal(el('exportCsv').disabled, true);
    el('exportJson').onclick(); el('exportCsv').onclick();
    assert.equal(downloads, 0, 'nothing is written mid-read');
    release(); await all; await settle();
    assert.equal(el('total').textContent, '6');
    assert.equal(el('exportJson').disabled, false);
    el('exportJson').onclick();
    assert.equal(JSON.parse(exported).length, 6);
    el('exportCsv').onclick();
    assert.equal(downloads, 2);
  } finally { page.close(); }
});

test('applying a period during the read, or a failed read, leaves the exports matching the screen', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 6 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (5 - i) * day })) }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    let exported;
    w.download = (_name, content) => { exported = JSON.parse([].concat(content).join('')); };
    const forEachPage = w.ABEMACommentStore.forEachSavedPage;
    let release, firstPage;
    let held = new Promise(resolve => { release = resolve; });
    let reached = new Promise(resolve => { firstPage = resolve; });
    w.ABEMACommentStore.forEachSavedPage = async (callback, options) => {
      const pages = [];
      await forEachPage(list => pages.push(list), { ...options, pageSize: 2 });
      callback(pages[0]); firstPage(); await held;
      for (const list of pages.slice(1)) callback(list);
    };
    const all = el('showAllHistory').onclick();
    await reached;
    el('windowValue').value = '2'; el('windowUnit').value = '1440';
    const apply = el('applyWindow').onclick();
    assert.equal(el('exportJson').disabled, true, 'still off until the period is drawn');
    release(); await Promise.all([all, apply]); await settle();
    assert.equal(el('total').textContent, '3');
    assert.equal(el('exportJson').disabled, false);
    el('exportJson').onclick();
    assert.deepEqual(exported.map(c => c.id), ['c3', 'c4', 'c5']);
    // A failed read draws what is left (nothing), says so, and keeps the exports off.
    w.ABEMACommentStore.forEachSavedPage = async () => { throw new Error('読み取りエラー'); };
    exported = null;
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '0');
    assert.match(el('historyRangeStatus').textContent, /読み込めませんでした: 読み取りエラー/);
    assert.equal(el('exportJson').disabled, true);
    el('exportJson').onclick();
    assert.equal(exported, null);
    // Trying again works.
    w.ABEMACommentStore.forEachSavedPage = forEachPage;
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '6');
    assert.equal(el('exportJson').disabled, false);
  } finally { page.close(); }
});

// #49 review 2: a transfer file may hold comments with no time. The whole history shows
// them as 時刻不明; periods and the timeline leave them out.
test('"保存分すべて" shows, searches and exports comments without a time, as 時刻不明', async () => {
  const now = Date.now(), day = 86400000;
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: [
    { id: 'a', userId: 'user-a', message: 'one', createdAtMs: now - 2 * day },
    { id: 'b', userId: 'user-a', message: 'two', createdAtMs: now - day },
    { id: 'c', userId: 'user-b', message: 'three', createdAtMs: now - 1000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    w.ABEMA_TRANSFER_MAX_BYTES = 1024 * 1024;
    const file = JSON.stringify({ format: 'abema-comment-analyzer-transfer', schemaVersion: 6, extensionVersion: '0.13.4', data: {
      comments: [...await w.ABEMACommentStore.getAll(), { id: 'x', userId: 'test', message: 'unknown' }] } });
    await w.importTransferFile({ size: file.length, text: async () => file }); await settle();
    assert.match(el('availableSpan').textContent, /\/ 4件 \//);
    await el('showAllHistory').onclick(); await settle();
    assert.equal(el('total').textContent, '4');
    assert.match(el('usersBody').textContent, /test/);
    assert.match(el('timelineTitle').textContent, /時刻不明の1件は推移に含めていません/);
    el('commentQuery').value = 'unknown'; el('commentQuery').oninput();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.match(el('commentStatus').textContent, /1件一致 \/ 分析範囲内 4件/);
    assert.match(el('commentResults').textContent, /時刻不明/);
    assert.doesNotMatch(el('commentResults').textContent, /1970/);
    assert.equal(el('loadReplay').disabled, true, 'a replay needs times');
    w.selectUser('test');
    assert.match(el('detailComments').textContent, /時刻不明/);
    assert.doesNotMatch(el('detailComments').textContent, /1970/);
    let name, exported;
    w.download = (n, content) => { name = n; exported = [].concat(content).join(''); };
    el('exportJson').onclick();
    assert.deepEqual(JSON.parse(exported).map(c => c.id).sort(), ['a', 'b', 'c', 'x']);
    el('exportCsv').onclick();
    assert.equal(name, 'abema-comments.csv');
    assert.match(exported, /^"","test","unknown",/m);
    assert.doesNotMatch(exported, /1970/);
    // A comment without a time saved while everything is on screen is added too.
    await w.ABEMACommentStore.append([{ id: 'y', userId: 'test', message: 'later unknown' }]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.equal(el('total').textContent, '5');
    // A period leaves them out.
    el('windowValue').value = '3'; el('windowUnit').value = '1440';
    await el('applyWindow').onclick(); await settle();
    assert.equal(el('total').textContent, '3');
    assert.doesNotMatch(el('timelineTitle').textContent, /時刻不明/);
  } finally { page.close(); }
});

// #49 review 3: what is typed while the history is read stays, and the progress text
// ends also when a restore makes the dashboard read everything again.
test('the period typed during the read stays, and a re-read after a restore clears the progress text', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, analysisWindowMinutes: 60, comments: Array.from({ length: 3 }, (_, i) => (
    { id: `c${i}`, userId: `user-${i}`, message: `${i}`, createdAtMs: now - (2 - i) * day })) }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    const forEachPage = w.ABEMACommentStore.forEachSavedPage;
    let release, firstPage;
    const held = new Promise(resolve => { release = resolve; });
    const reached = new Promise(resolve => { firstPage = resolve; });
    w.ABEMACommentStore.forEachSavedPage = async (callback, options) => {
      const pages = [];
      await forEachPage(list => pages.push(list), { ...options, pageSize: 1 });
      callback(pages[0]); firstPage(); await held;
      for (const list of pages.slice(1)) callback(list);
    };
    const all = el('showAllHistory').onclick();
    await reached;
    assert.equal(el('windowValue').value, '', 'entering the mode empties the fields');
    el('windowValue').value = '7'; el('windowUnit').value = '1440';
    el('historyAnchor').value = '2026-12-01T12:00';
    release(); await all; await settle();
    assert.equal(el('total').textContent, '3');
    assert.equal(el('windowValue').value, '7');
    assert.equal(el('historyAnchor').value, '2026-12-01T12:00');
    assert.doesNotMatch(el('historyRangeStatus').textContent, /読み込んでいます/);
    w.ABEMACommentStore.forEachSavedPage = forEachPage;
    // A restore while everything is on screen reads it all again.
    w.ABEMA_TRANSFER_MAX_BYTES = 1024 * 1024;
    const file = JSON.stringify({ format: 'abema-comment-analyzer-transfer', schemaVersion: 6, extensionVersion: '0.13.4', data: {
      comments: [...await w.ABEMACommentStore.getAll(), { id: 'old', userId: 'user-x', message: 'x', createdAtMs: now - 50 * day }] } });
    await w.importTransferFile({ size: file.length, text: async () => file });
    for (let i = 0; i < 5; i++) await settle();
    assert.equal(el('total').textContent, '4');
    assert.match(el('historyRangeStatus').textContent, /すべてのコメント.*を表示しています/);
    assert.doesNotMatch(el('historyRangeStatus').textContent, /読み込んでいます/);
    assert.equal(el('exportJson').disabled, false);
  } finally { page.close(); }
});

// #49 review 5: the timeline is counted with binary searches on the time-ordered list;
// it must give the bars the pass over every comment gave.
test('the timeline bars from binary searches match a pass over every comment', async () => {
  const page = await dashboard(fixture());
  try {
    const { w } = page;
    const naive = (list, anchor, binMs, n) => {
      const bins = Array(n).fill(0); let untimed = 0;
      for (const c of list) { const t = w.commentTime(c); if (!(t > 0)) { untimed++; continue; }
        const idx = n - 1 - Math.min(n - 1, Math.floor((anchor - t) / binMs)); if (idx >= 0 && idx < n) bins[idx]++; }
      return { bins, untimed };
    };
    let seed = 7; const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 50; round++) {
      const binMs = round % 3 ? 60000 : 1000 / 3, anchor = 1_800_000_000_000;
      const list = Array.from({ length: 200 }, () => {
        const r = random();
        if (r < 0.05) return { userId: 'u', message: '' };
        // Many on the bar edges, some after the anchor; times are whole milliseconds.
        const age = r < 0.4 ? Math.round(random() * 14) * binMs : (random() * 14 - 1) * binMs;
        return { userId: 'u', message: '', createdAtMs: Math.round(anchor - age) };
      }).sort((a, b) => (w.commentTime(a) || 0) - (w.commentTime(b) || 0));
      assert.deepEqual(JSON.parse(JSON.stringify(w.timelineBins(list, anchor, binMs, 12))), naive(list, anchor, binMs, 12), `round ${round}`);
    }
  } finally { page.close(); }
});

test('with the whole history on screen, new comments update the counts, users and search results in place', async () => {
  const day = 86400000, now = Date.now();
  const store = fixture(data => ({ ...data, comments: [
    { id: 'ancient', userId: 'user-old', message: '古い 検索語', createdAtMs: now - 60 * day },
    { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now - 5000 }
  ] }));
  const page = await dashboard(store);
  try {
    const { w, el } = page;
    await el('showAllHistory').onclick(); await settle();
    el('commentQuery').value = '検索語'; el('commentQuery').oninput();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.match(el('commentStatus').textContent, /1件一致 \/ 分析範囲内 2件/);
    w.selectUser('user-old');
    // New comments are only filtered themselves.
    const filterRows = w.ABEMACommentTools.filterRows;
    const filtered = [];
    w.ABEMACommentTools.filterRows = (rows, options) => { filtered.push(rows.length); return filterRows(rows, options); };
    await w.ABEMACommentStore.append([
      { id: 'live1', userId: 'user-old', message: '新着 検索語', createdAtMs: now },
      { id: 'live2', userId: 'user-c', message: '新着', createdAtMs: now + 1 }
    ]);
    await new Promise(resolve => setTimeout(resolve, 2500)); await settle();
    assert.equal(el('total').textContent, '4');
    assert.equal(el('unique').textContent, '3');
    assert.deepEqual(filtered, [2], 'only the new comments were filtered');
    assert.match(el('commentStatus').textContent, /2件一致 \/ 分析範囲内 4件/);
    // Newest first, as a full search would order them.
    assert.deepEqual([...el('commentResults').querySelectorAll('.msg')].map(m => m.textContent), ['新着 検索語', '古い 検索語']);
    assert.match(el('detailMeta').textContent, /^2件/);
    assert.match(el('usersBody').textContent, /user-c/);
    // Changing the search filters everything again.
    el('commentOrder').value = 'oldest'; el('commentOrder').onchange();
    assert.deepEqual(filtered, [2, 4]);
    assert.deepEqual([...el('commentResults').querySelectorAll('.msg')].map(m => m.textContent), ['古い 検索語', '新着 検索語']);
    // A mute change rebuilds the rows.
    await w.toggleMute('user-old'); await settle();
    el('hideMutedComments').checked = true; el('hideMutedComments').onchange();
    assert.match(el('commentStatus').textContent, /0件一致 \/ 分析範囲内 4件/);
  } finally { page.close(); }
});

test('the developer passphrase on the dashboard raises a store install to 1000 and can be undone', async () => {
  const { unlockHash } = require('../scripts/developer_unlock_hash.cjs');
  const passphrase = 'ダッシュボード用の長い合言葉 2026';
  const store = fixture();
  const disabled = await dashboard(store, { installType: 'normal' });
  try {
    assert.equal(disabled.el('developerUnlock').disabled, true);
    // A build without a passphrase hash does not show the developer settings at all.
    assert.equal(disabled.el('developerLimitSettings').hidden, true);
  } finally { disabled.close(); }
  const page = await dashboard(store, { installType: 'normal', unlockHash: unlockHash(passphrase) });
  const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 20)); assert.ok(check()); };
  try {
    assert.equal(page.el('learningUserLimit').textContent, '200');
    assert.equal(page.el('developerLimitSettings').hidden, false);
    assert.equal(page.el('developerUnlock').disabled, false);
    assert.equal(page.el('developerLock').disabled, true);
    page.el('developerPassphrase').value = 'ちがう長い合言葉 wrong wrong';
    await page.el('developerUnlock').onclick();
    assert.equal(page.el('developerLimitMessage').textContent, '合言葉が違います。');
    assert.equal(page.el('developerPassphrase').value, '');
    page.el('developerPassphrase').value = passphrase;
    await page.el('developerUnlock').onclick(); await settle();
    assert.equal(page.el('developerLimitMessage').textContent, '上限を1000にしました。');
    assert.equal(page.el('developerPassphrase').value, '');
    assert.equal(JSON.stringify(store.state).includes(passphrase), false);
    await until(() => page.el('learningUserLimit').textContent === '1000');
    assert.equal(page.el('developerLimitState').textContent, '合言葉で上限を1000にしています。');
    assert.equal(page.el('developerLock').disabled, false);
    await page.el('developerLock').onclick(); await settle();
    await until(() => page.el('learningUserLimit').textContent === '200');
    assert.equal(Object.hasOwn(store.state, 'developerUnlock'), false);
  } finally { page.close(); }
});
