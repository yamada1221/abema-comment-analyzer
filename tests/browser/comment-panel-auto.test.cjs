const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright');
const { abemaFeedFixture } = require('./abema-feed-fixture.cjs');
const { waitForStorage } = require('./helpers.cjs');

const TARGET = 'https://abema.tv/now-on-air/abema-news';

async function extension(captureEnabled) {
  const root = path.resolve(__dirname, '../..');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  context.setDefaultTimeout(15000);
  await context.setOffline(true);
  await context.route('https://abema.tv/**', route => route.fulfill({ contentType: 'text/html', body: abemaFeedFixture() }));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  // A new install writes captureEnabled:false in onInstalled after reading the key.
  // Setting the key before that finishes is overwritten, so wait for the install
  // default first, then set the value and confirm that it stays.
  await waitForStorage(worker, 'captureEnabled', s => typeof s.captureEnabled === 'boolean');
  await worker.evaluate(enabled => chrome.storage.local.set({ captureEnabled: enabled }), captureEnabled);
  await waitForStorage(worker, 'captureEnabled', s => s.captureEnabled === captureEnabled);
  return { context, worker };
}

const clicks = page => page.evaluate(() => window.fixture.commentClicks);

test('recording opens the comment panel on a watch page, once, and not after the viewer closes it', { timeout: 60000 }, async () => {
  const app = await extension(true);
  try {
    const page = await app.context.newPage();
    await page.goto(TARGET);
    await page.locator('.com-tv-CommentArea').waitFor({ state: 'visible' });
    assert.equal(await clicks(page), 1);
    const status = await app.worker.evaluate(() => chrome.storage.local.get('commentPanelOpenStatus'));
    assert.equal(status.commentPanelOpenStatus.status, 'success');
    assert.match(String(status.commentPanelOpenStatus.requestId), /^auto-/);
    // The viewer closes it. Route checks run every second; none may reopen it.
    await page.locator('#commentButton').click();
    await page.locator('.com-tv-FeedProgramDetailContainerView').waitFor({ state: 'visible' });
    await delay(3500);
    assert.equal(await clicks(page), 2);
    assert.equal(await page.locator('.com-tv-CommentArea').isVisible(), false);
    // A reload is a new page and opens it again.
    await page.reload();
    await page.locator('.com-tv-CommentArea').waitFor({ state: 'visible' });
    assert.equal(await clicks(page), 1);
  } finally { await app.context.close(); }
});

test('recording OFF leaves the program details, and turning it ON opens the comment panel', { timeout: 60000 }, async () => {
  const app = await extension(false);
  try {
    const page = await app.context.newPage();
    await page.goto(TARGET);
    await delay(3000);
    assert.equal(await clicks(page), 0);
    assert.equal(await page.locator('.com-tv-CommentArea').isVisible(), false);
    await app.worker.evaluate(() => chrome.storage.local.set({ captureEnabled: true }));
    await page.locator('.com-tv-CommentArea').waitFor({ state: 'visible' });
    assert.equal(await clicks(page), 1);
  } finally { await app.context.close(); }
});
