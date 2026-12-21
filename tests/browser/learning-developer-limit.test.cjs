const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { waitForStorage } = require('./helpers.cjs');

test('an unpacked (developer) build uses the 1000 limit, and the old stored switch changes nothing', async () => {
  const root = path.resolve(process.env.ABEMA_PACKAGE_SMOKE_DIR || path.join(__dirname, '../..'));
  const context = await chromium.launchPersistentContext('', {
    channel:'chromium', headless:true, ignoreDefaultArgs:['--disable-extensions'],
    args:[`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    // Loaded with --load-extension, like "Load unpacked": Chrome reports a development install.
    assert.equal(await worker.evaluate(async () => (await chrome.management.getSelf()).installType), 'development');
    assert.equal(await worker.evaluate(() => ABEMACommentLearning.isDeveloperInstall()), true);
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
    await page.waitForFunction(() => document.getElementById('learningSelectedCount').textContent === '200 / 1000件');
    assert.equal(await page.locator('#learningUserLimit').textContent(), '1000');
    await page.locator('tr[data-user="target"] td').first().click();
    const button = page.locator('[data-learncomment]').first();
    assert.equal(await button.isEnabled(), true);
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
    // The development storage switch of v0.13.4 no longer has any effect.
    await worker.evaluate(() => chrome.storage.local.set({entitlement:'free'}));
    await page.reload();
    await page.waitForFunction(() => document.getElementById('learningSelectedCount').textContent === '201 / 1000件');
  } finally { await context.close(); }
});
