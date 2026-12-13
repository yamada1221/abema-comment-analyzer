const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { waitForStorage } = require('./helpers.cjs');

test('dashboard and worker apply plan changes at the free limit and retain overflow through restart of analysis', async () => {
  const root = path.resolve(process.env.ABEMA_PACKAGE_SMOKE_DIR || path.join(__dirname, '../..'));
  const context = await chromium.launchPersistentContext('', {
    channel:'chromium', headless:true, ignoreDefaultArgs:['--disable-extensions'],
    args:[`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => {
      const now = Date.now();
      await ABEMACommentStore.ready();
      await ABEMACommentStore.append([{id:'target', userId:'target', message:'追加対象', createdAtMs:now}]);
      const samples = Array.from({length:200}, (_, i) =>
        ({commentId:String(i), userId:'source', message:'指定済み', createdAtMs:now, selectedAt:now}));
      await chrome.storage.local.set({learningSelectedSamples:{version:1, samples}});
    });
    const page = await context.newPage();
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/dashboard.html`);
    await page.locator('tr[data-user="target"] td').first().click();
    const button = page.locator('[data-learncomment]').first();
    await page.waitForFunction(() => document.querySelector('[data-learncomment]')?.disabled);
    await worker.evaluate(() => chrome.storage.local.set({entitlement:'paid'}));
    await button.click();
    await waitForStorage(worker, ['learningSelectedSamples'], d => d.learningSelectedSamples.samples.length === 201);
    async function analyze(expected) {
      const result = await page.evaluate(() => chrome.runtime.sendMessage({
        source:'abema-comment-analyzer', type:'RUN_LEARNING_ANALYSIS', moderation:{learningEnabled:true}
      }));
      assert.ok(result.ok);
      await waitForStorage(worker, ['learningStatus'], d => d.learningStatus?.selectedSamples === expected);
    }
    await analyze(201);
    await worker.evaluate(() => chrome.storage.local.remove('entitlement'));
    await page.waitForFunction(() => document.getElementById('learningSelectedCount').textContent.includes('保存 201件'));
    await analyze(200);
    assert.equal(await button.isEnabled(), true, 'an inactive example can still be removed');
    await worker.evaluate(() => chrome.storage.local.set({entitlement:'paid'}));
    await page.waitForFunction(() => document.getElementById('learningSelectedCount').textContent === '201 / 1000件');
    await analyze(201);
  } finally { await context.close(); }
});
