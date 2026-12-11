const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');
const { waitForStorage } = require('./helpers.cjs');
const root = path.resolve(__dirname, '../..');
const payload = tags => ({ format: 'abema-comment-analyzer-tag-merge', version: 1, tags });
const file = value => ({ name: 'tags.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });

async function extension() {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  return { context, worker, id: new URL(worker.url()).host };
}

test('bulk tag file preview, confirmation, limits and repeat import work in the installed extension', async () => {
  const { context, worker, id } = await extension();
  try {
    const names = Array.from({ length: 11 }, (_, i) => `既存${i}`);
    const initial = { captureEnabled: false, comments: [{ id: 'kept', userId: 'a', message: '通常のコメント', createdAtMs: Date.now() }],
      mutedUsers: ['kept'], moderationSettings: { enabled: false, ngWords: ['unchanged'] },
      autoProgramSettings: { enabled: false }, userTags: { a: ['識別用'], capped: names },
      autoTagExclusions: { a: ['new', 'other'], capped: ['overflow'] } };
    await worker.evaluate(initial => chrome.storage.local.set(initial), initial);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`chrome-extension://${id}/dashboard.html`);
    await page.waitForFunction(() => document.getElementById('total').textContent === '1');
    const keepKeys = ['comments', 'mutedUsers', 'moderationSettings', 'autoProgramSettings', 'captureEnabled'];
    const before = await worker.evaluate(keys => chrome.storage.local.get(keys), keepKeys);
    const input = payload({ a: ['new', '<b>タグ</b>'], capped: ['fits', 'overflow'], unknown: ['new'] });
    await page.locator('#tagMergeFile').setInputFiles(file(input));
    await page.waitForFunction(() => document.getElementById('tagMergeSummary').textContent.includes('3人に4個'));
    assert.equal(await page.locator('#tagMergeCounts b').count(), 0);
    assert.match(await page.locator('#tagMergeSkippedList').textContent(), /capped: overflow/);
    assert.equal((await worker.evaluate(() => chrome.storage.local.get('userTags'))).userTags.a.length, 1);
    for (const [width, height] of [[1440, 1000], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.locator('#tagMerge').scrollIntoViewIfNeeded();
      await page.locator('#tagMergeSkipped').evaluate(el => el.open = true);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow at ${width}`);
      if (process.env.ABEMA_SCREENSHOT_DIR) {
        await fs.mkdir(process.env.ABEMA_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.ABEMA_SCREENSHOT_DIR, `tag-merge-${width}.png`) });
      }
    }
    await page.locator('#confirmTagMerge').click();
    await page.waitForFunction(() => document.getElementById('tagMergeStatus').textContent.includes('追加完了'));
    const saved = await worker.evaluate(() => chrome.storage.local.get(['userTags', 'autoTagExclusions']));
    assert.deepEqual(saved.userTags.a, ['識別用', 'new', '<b>タグ</b>']);
    assert.deepEqual(saved.userTags.capped, [...names, 'fits']);
    assert.deepEqual(saved.userTags.unknown, ['new']);
    assert.deepEqual(saved.autoTagExclusions, { a: ['other'], capped: ['overflow'] });
    assert.deepEqual(await worker.evaluate(keys => chrome.storage.local.get(keys), keepKeys), before);
    assert.equal(await page.locator('#confirmTagMerge').isVisible(), false);
    await page.locator('#tagMergeFile').setInputFiles(file(input));
    await page.waitForFunction(() => document.getElementById('tagMergeSummary').textContent.includes('0人に0個'));
    assert.equal(await page.locator('#confirmTagMerge').isDisabled(), true);
    assert.deepEqual((await worker.evaluate(() => chrome.storage.local.get('userTags'))).userTags, saved.userTags);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('bulk tag cancellation, invalid files and concurrent edits preserve storage in Chrome', async () => {
  const { context, worker, id } = await extension();
  try {
    await worker.evaluate(() => chrome.storage.local.set({ captureEnabled: false, userTags: { a: ['keep'] } }));
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/dashboard.html`);
    await page.locator('#tagMergeFile').setInputFiles(file(payload({ a: ['new'] })));
    await page.locator('#cancelTagMerge').click();
    assert.deepEqual((await worker.evaluate(() => chrome.storage.local.get('userTags'))).userTags, { a: ['keep'] });
    await page.locator('#tagMergeFile').setInputFiles(file({ ...payload({ a: ['new'] }), version: 2 }));
    await page.waitForFunction(() => document.getElementById('tagMergeStatus').textContent.includes('失敗'));
    assert.equal(await page.locator('#confirmTagMerge').isVisible(), false);
    await page.locator('#tagMergeFile').setInputFiles(file(payload({ a: ['new'] })));
    await page.waitForFunction(() => !document.getElementById('tagMergeReport').hidden);
    await worker.evaluate(() => chrome.storage.local.set({ userTags: { a: ['concurrent'], b: ['untouched'] } }));
    await page.locator('#confirmTagMerge').click();
    await page.waitForFunction(() => document.getElementById('tagMergeStatus').textContent.includes('もう一度'));
    assert.deepEqual((await worker.evaluate(() => chrome.storage.local.get('userTags'))).userTags, { a: ['concurrent'], b: ['untouched'] });
    await page.locator('#confirmTagMerge').click();
    await waitForStorage(worker, 'userTags', s => s.userTags?.a?.includes('new'));
    assert.deepEqual((await worker.evaluate(() => chrome.storage.local.get('userTags'))).userTags, { a: ['concurrent', 'new'], b: ['untouched'] });
  } finally { await context.close(); }
});
