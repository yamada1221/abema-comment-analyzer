const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

test('a 1000-user learning model is migrated and its next worker update broadcasts only a revision', async () => {
  const root = path.resolve(process.env.ABEMA_PACKAGE_SMOKE_DIR || path.join(__dirname, '../..'));
  const context = await chromium.launchPersistentContext('', {
    channel:'chromium', headless:true, ignoreDefaultArgs:['--disable-extensions'],
    args:[`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const migrated = await worker.evaluate(async () => {
      const now = Date.now(), users = Array.from({length:1000}, (_, i) => 'user' + i);
      await chrome.storage.local.set({mutedUsers:users, entitlement:'paid'});
      await refreshLearningMemory();
      const samples = users.flatMap(userId => Array.from({length:40}, (_, i) =>
        ({userId, message:'検証用の学習サンプル', createdAtMs:now-i})));
      await chrome.storage.local.set({learningMemory:{version:1,samples}});
      const read = await ABEMALearningMemoryStore.read();
      return {count:read.samples.length, bytes:new Blob([JSON.stringify(read)]).size,
        hasLegacy:Object.hasOwn(await chrome.storage.local.get('learningMemory'),'learningMemory')};
    });
    assert.equal(migrated.count, 40000);
    assert.ok(migrated.bytes > 3000000);
    assert.equal(migrated.hasLegacy, false);
    const observer = await context.newPage();
    await observer.goto(`chrome-extension://${new URL(worker.url()).host}/guide.html`);
    // The history is empty, so the preview can learn only from the migrated IDB model.
    const preview = () => observer.evaluate(() => chrome.runtime.sendMessage({
      source: 'abema-comment-analyzer',
      type: 'PREVIEW_LEARNING_CANDIDATES', moderation: {learningEnabled: true}
    }));
    assert.equal((await preview()).trainingUsers, 1000);
    await observer.evaluate(() => {
      globalThis.modelChange = new Promise(resolve => chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.learningMemoryRevision) resolve(changes);
      }));
    });
    // Removing one muted user exercises the real background rebuild and commit.
    await worker.evaluate(async () => {
      const {mutedUsers} = await chrome.storage.local.get('mutedUsers');
      await chrome.storage.local.set({mutedUsers:mutedUsers.slice(1)});
      await refreshLearningMemory();
    });
    const changed = await observer.evaluate(() => modelChange);
    assert.deepEqual(Object.keys(changed), ['learningMemoryRevision']);
    assert.ok(Buffer.byteLength(JSON.stringify(changed)) < 128);
    assert.equal(changed.learningMemoryRevision.newValue, changed.learningMemoryRevision.oldValue + 1);
    assert.equal(await worker.evaluate(async () => (await ABEMALearningMemoryStore.read()).samples.length), 39960);
    assert.equal((await preview()).trainingUsers, 999);
  } finally { await context.close(); }
});
