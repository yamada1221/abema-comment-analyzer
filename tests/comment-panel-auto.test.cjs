const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { abemaFeedFixture } = require('./browser/abema-feed-fixture.cjs');

const source = fs.readFileSync(path.join(__dirname, '../page-bridge.js'), 'utf8');
const SOURCE = 'abema-comment-analyzer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function page(url = 'https://abema.tv/now-on-air/abema-news') {
  const dom = new JSDOM(abemaFeedFixture(), {
    url, runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      const timeout = window.setTimeout.bind(window);
      const interval = window.setInterval.bind(window);
      window.setTimeout = (callback, ms, ...args) => timeout(callback, ms / 10, ...args);
      window.setInterval = (callback, ms, ...args) => interval(callback, ms / 10, ...args);
      window.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 280, width: 400, height: 180 });
      Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
      window.document.elementFromPoint = () => window.document.body;
    }
  });
  const { window } = dom;
  window.eval(source);
  const statuses = [];
  window.addEventListener('message', event => {
    if (event.data?.type === 'COMMENT_PANEL_STATUS') statuses.push(event.data.payload);
  });
  const post = (type, payload) => window.dispatchEvent(new window.MessageEvent('message', { source: window, data: {
    source: SOURCE, direction: 'TO_PAGE', type, payload
  } }));
  return {
    window, statuses, post,
    capture(enabled) { post('SET_CAPTURE_ENABLED', { enabled }); },
    clicks() { return window.fixture.commentClicks; },
    open() { return window.commentAreaOpen(); },
    async settled() {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const last = statuses.at(-1);
        if (last && ['success', 'error'].includes(last.status)) return last;
        await sleep(10);
      }
      assert.fail(`No final panel status: ${JSON.stringify(statuses)}`);
    },
    close() { window.close(); }
  };
}

test('recording on a live page opens the comment panel that now starts as program details', async () => {
  const app = page();
  try {
    assert.equal(app.open(), false);
    app.capture(true);
    const status = await app.settled();
    assert.equal(status.status, 'success');
    assert.match(String(status.requestId), /^auto-/);
    assert.equal(app.clicks(), 1);
    assert.equal(app.open(), true);
    // Repeated settings messages (storage reloads) do not press the button again.
    app.capture(true);
    await sleep(400);
    assert.equal(app.clicks(), 1);
    assert.equal(app.open(), true);
  } finally { app.close(); }
});

test('a panel the viewer closed stays closed on the same route', async () => {
  const app = page();
  try {
    app.capture(true);
    assert.equal((await app.settled()).status, 'success');
    app.window.document.getElementById('commentButton').click();
    await sleep(100);
    assert.equal(app.open(), false);
    app.statuses.length = 0;
    // Several route checks (100 ms each here) and another settings message.
    await sleep(600);
    app.capture(true);
    await sleep(300);
    assert.equal(app.clicks(), 2);
    assert.equal(app.open(), false);
    assert.deepEqual(app.statuses, []);
  } finally { app.close(); }
});

test('an SPA route change to another live channel opens the panel once more', async () => {
  const app = page();
  try {
    app.capture(true);
    assert.equal((await app.settled()).status, 'success');
    app.window.document.getElementById('commentButton').click();
    await sleep(100);
    assert.equal(app.open(), false);
    app.statuses.length = 0;
    app.window.history.pushState({}, '', '/now-on-air/abema-special');
    assert.equal((await app.settled()).status, 'success');
    assert.equal(app.clicks(), 3);
    assert.equal(app.open(), true);
  } finally { app.close(); }
});

test('recording OFF never opens the panel, and turning it ON on the page does', async () => {
  const app = page();
  try {
    app.capture(false);
    await sleep(600);
    assert.equal(app.clicks(), 0);
    assert.equal(app.open(), false);
    assert.deepEqual(app.statuses, []);
    app.capture(true);
    assert.equal((await app.settled()).status, 'success');
    assert.equal(app.clicks(), 1);
    assert.equal(app.open(), true);
    // Turning recording OFF and ON again is a new opt-in on the same route.
    app.window.document.getElementById('commentButton').click();
    await sleep(100);
    app.capture(false);
    await sleep(300);
    assert.equal(app.clicks(), 2);
    app.statuses.length = 0;
    app.capture(true);
    assert.equal((await app.settled()).status, 'success');
    assert.equal(app.clicks(), 3);
    assert.equal(app.open(), true);
  } finally { app.close(); }
});

test('pages outside /now-on-air/ are left alone while recording', async () => {
  const app = page('https://abema.tv/video/title/123');
  try {
    app.capture(true);
    await sleep(600);
    assert.equal(app.clicks(), 0);
    assert.deepEqual(app.statuses, []);
  } finally { app.close(); }
});

test('an automatic open and an overlapping manual request press the button only once', async () => {
  const app = page();
  try {
    app.capture(true);
    app.post('OPEN_COMMENT_PANEL', { requestId: 1 });
    app.post('OPEN_COMMENT_PANEL', { requestId: 2 });
    assert.equal((await app.settled()).status, 'success');
    await sleep(300);
    assert.equal(app.clicks(), 1);
    assert.equal(app.open(), true);
  } finally { app.close(); }
});
