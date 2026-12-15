const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');

async function extension() {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  await worker.evaluate(() => ABEMACommentStore.ready());
  return { context, worker, id: new URL(worker.url()).host };
}

test('real IndexedDB rejects a failed migration, retains the source, and retries without partial data', async () => {
  const { context, worker } = await extension();
  try {
    const result = await worker.evaluate(async () => {
      const now = Date.now(), c = (id, message = id) => ({ id, message, userId: 'u', createdAtMs: now });
      await ABEMACommentStore.append([c('existing', 'original')]);
      const legacy = [c('new'), c('existing', 'reject')];
      await chrome.storage.local.set({ comments: legacy });
      const put = IDBObjectStore.prototype.put;
      let rejected = false;
      IDBObjectStore.prototype.put = function (record) { return record.message === 'reject' ? this.add(record) : put.call(this, record); };
      try { await ABEMACommentStore.migrateFromStorageLocal(); }
      catch (_) { rejected = true; }
      finally { IDBObjectStore.prototype.put = put; }
      const source = (await chrome.storage.local.get('comments')).comments;
      const afterFailure = await ABEMACommentStore.getAll();
      await ABEMACommentStore.migrateFromStorageLocal();
      return { rejected, source, afterFailure, afterRetry: await ABEMACommentStore.getAll(), legacy };
    });
    assert.equal(result.rejected, true);
    assert.deepEqual(result.source, result.legacy);
    assert.deepEqual(result.afterFailure.map(c => c.message), ['original']);
    assert.deepEqual(result.afterRetry.map(c => c.message).sort(), ['new', 'reject']);
  } finally { await context.close(); }
});

test('real IndexedDB incremental reads include writes from another page after a wall-clock rollback', async () => {
  const { context, worker, id } = await extension();
  try {
    const a = await context.newPage(), b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto(`chrome-extension://${id}/guide.html`);
      await page.addScriptTag({ url: `chrome-extension://${id}/comment-store.js` });
      await page.evaluate(() => ABEMACommentStore.ready());
    }
    const now = Date.now();
    const cursor = await a.evaluate(async now => {
      Date.now = () => now;
      await ABEMACommentStore.append([{ id: 'a', userId: 'u', message: 'a', createdAtMs: now }, { id: 'b', userId: 'u', message: 'b', createdAtMs: now }]);
      return ABEMACommentStore.lastSeq();
    }, now);
    await b.evaluate(async now => {
      Date.now = () => now - 60000;
      await ABEMACommentStore.append([{ id: 'c', userId: 'u', message: 'c', createdAtMs: now }]);
    }, now);
    const next = await a.evaluate(seq => ABEMACommentStore.getSince(seq), cursor);
    assert.deepEqual(next.comments.map(c => c.id), ['c']);
    assert.ok(next.lastSeq > cursor);
    assert.equal((await worker.evaluate(() => ABEMACommentStore.stats())).count, 3);
  } finally { await context.close(); }
});

test('a real dashboard discards a pre-clear incremental snapshot that finishes after deletion', async () => {
  const { context, worker, id } = await extension();
  try {
    await worker.evaluate(() => ABEMACommentStore.append([{ id: 'old', userId: 'u', message: 'old', createdAtMs: Date.now() }]));
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/dashboard.html`);
    await page.evaluate(() => ABEMADashboardReady);
    await worker.evaluate(() => ABEMACommentStore.append([{ id: 'late', userId: 'u', message: 'late', createdAtMs: Date.now() }]));
    const total = await page.evaluate(async () => {
      const getSince = ABEMACommentStore.getSince;
      let captured, release, first = true;
      const snapshotReady = new Promise(resolve => captured = resolve);
      const held = new Promise(resolve => release = resolve);
      ABEMACommentStore.getSince = async (...args) => {
        const snapshot = await getSince(...args);
        if (first) { first = false; captured(); await held; }
        return snapshot;
      };
      const old = load(false);
      await snapshotReady;
      await ABEMACommentStore.clear();
      // Permit the reset notification to arrive while the earlier read is blocked.
      await new Promise(resolve => setTimeout(resolve, 100));
      release();
      await old; await load(false);
      return document.getElementById('total').textContent;
    });
    assert.equal(total, '0');
  } finally { await context.close(); }
});

test('a real dashboard shows comments older than 30 days with "保存分すべて" (#48)', async () => {
  const { context, worker, id } = await extension();
  try {
    await worker.evaluate(() => {
      const now = Date.now(), day = 86400000;
      return ABEMACommentStore.append([
        { id: 'ancient', userId: 'user-old', message: '100日前', createdAtMs: now - 100 * day },
        { id: 'month', userId: 'user-a', message: '31日前', createdAtMs: now - 31 * day },
        { id: 'recent', userId: 'user-b', message: '最近', createdAtMs: now }
      ]);
    });
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/dashboard.html`);
    await page.evaluate(() => ABEMADashboardReady);
    await page.click('#showAllHistory');
    await page.waitForFunction(() => document.getElementById('total').textContent === '3');
    assert.match(await page.textContent('#usersBody'), /user-old/);
    assert.match(await page.textContent('#timelineTitle'), /保存分すべて（約100日）/);
    assert.equal(await page.inputValue('#windowValue'), '');
  } finally { await context.close(); }
});
