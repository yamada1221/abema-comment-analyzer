const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = readFileSync(path.join(__dirname, '../page-bridge.js'), 'utf8');
const SOURCE = 'abema-comment-analyzer';
const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));

// Comment rows as seen on the live page on 2026-12-28: a row is a
// div.com-tv-CommentBlock (not a list item) with seven elements whose class contains
// "Comment". Its component receives one comment object whose fields are getters, and
// the list component above it receives every comment. New rows go to the bottom.
class PageComment {
  constructor(id, userId, message) {
    this._id = id; this._userId = userId; this._message = message; this._createdAtMs = Date.now(); this._isOwner = false;
  }
  get id() { return this._id; }
  get userId() { return this._userId; }
  get message() { return this._message; }
  get createdAtMs() { return this._createdAtMs; }
  get isOwner() { return this._isOwner; }
}

function launch() {
  const dom = new JSDOM(`<!doctype html><title>ABEMA NEWS</title>
    <aside class="com-tv-FeedSidePanel"><div class="com-tv-CommentArea"><div class="com-a-OnReachTop"><div id="rows"></div></div>
    <div class="com-tv-CommentArea__comment-form com-o-CommentForm"><textarea placeholder="コメントを入力"></textarea></div></div></aside>`, {
    url: 'https://abema.tv/now-on-air/abema-news',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      const realTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => realTimeout(fn, Math.max(1, ms / 10), ...args);
      Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
    }
  });
  const { window } = dom;
  const document = window.document;
  const comments = [];
  const list = { memoizedProps: { fetched: true, comments }, return: null };
  const container = document.getElementById('rows');
  container.__reactFiber$fixture = { memoizedProps: { children: [] }, return: list };
  window.eval(source);

  function build(userId, message) {
    const comment = new PageComment(`c${comments.length}`, userId, message);
    const part = (tag, name, ...children) => {
      const element = document.createElement(tag);
      element.className = `com-tv-CommentBlock${name}`;
      element.append(...children);
      return element;
    };
    const inner = part('div', '__inner', part('p', '__message', message),
      part('div', '__sub', part('button', '__button', part('span', '__icon')), part('time', '__time', '3秒前')));
    const row = part('div', '', inner);
    const component = { memoizedProps: { comment, isActive: false, isNew: true, onClickReport() {} },
      return: { memoizedProps: { commentArray: comments, onToggleForm() {} }, return: container.__reactFiber$fixture } };
    row.__reactFiber$fixture = { memoizedProps: { className: row.className }, return: component };
    inner.__reactFiber$fixture = { memoizedProps: { className: inner.className }, return: row.__reactFiber$fixture };
    return { comment, row };
  }

  return {
    window,
    // Rows that arrive together, such as the past comments shown when the panel opens.
    add(...posts) {
      const built = posts.map(([userId, message]) => {
        const item = build(userId, message);
        comments.push(item.comment);
        return item.row;
      });
      container.append(...built);
      return built;
    },
    addOlder(userId, message) {
      const { comment, row } = build(userId, message);
      comments.unshift(comment);
      container.prepend(row);
      return row;
    },
    mute(...userIds) {
      window.dispatchEvent(new window.MessageEvent('message', {
        source: window, data: { source: SOURCE, direction: 'TO_PAGE', type: 'SET_MUTED_USERS', payload: userIds }
      }));
    },
    close() { window.close(); }
  };
}

const hidden = row => row.style.display === 'none';
const backlog = (count, mutedAt) => Array.from({ length: count }, (_, i) =>
  mutedAt.includes(i) ? ['muted-user', `荒らし${i}`] : [`viewer-${i % 40}`, `感想${i}`]);

test('every past row of a muted user is hidden when the panel opens, not only the newest', async () => {
  const app = launch();
  try {
    app.mute('muted-user');
    const mutedAt = [0, 1, 50, 84, 99];
    const rows = app.add(...backlog(100, mutedAt));
    await wait();
    assert.deepEqual(rows.flatMap((row, i) => hidden(row) ? [i] : []), mutedAt);
    // Scrolling up loads still older comments above the first row.
    const older = app.addOlder('muted-user', '荒らし・過去分');
    const olderViewer = app.addOlder('viewer-1', '感想・過去分');
    await wait();
    assert.equal(hidden(older), true);
    assert.equal(hidden(olderViewer), false);
  } finally { app.close(); }
});

test('muting hides the rows already on screen, and unmuting shows them again', async () => {
  const app = launch();
  try {
    app.mute('someone-else');
    const rows = app.add(...backlog(100, [3, 60, 99]));
    await wait();
    assert.equal(rows.filter(hidden).length, 0);
    app.mute('someone-else', 'muted-user');
    assert.deepEqual(rows.flatMap((row, i) => hidden(row) ? [i] : []), [3, 60, 99]);
    app.mute('someone-else');
    assert.equal(rows.filter(hidden).length, 0);
    app.mute('muted-user');
    assert.equal(rows.filter(hidden).length, 3);
    app.mute();
    assert.equal(rows.filter(hidden).length, 0);
  } finally { app.close(); }
});

test("another person's post with the same words stays visible", async () => {
  const app = launch();
  try {
    app.mute('muted-user');
    const [troll, same, longer, clock] = app.add(['muted-user', '草'], ['viewer-1', '草'], ['viewer-2', '大草原'], ['viewer-3', 'こんばんは']);
    // The time label ("3秒前") is part of a row's text too.
    const [digit] = app.add(['muted-user', '3']);
    await wait();
    assert.equal(hidden(troll), true);
    assert.equal(hidden(digit), true);
    assert.deepEqual([same, longer, clock].map(hidden), [false, false, false]);
  } finally { app.close(); }
});

test('a new comment from a muted user is hidden before the browser can paint it', async () => {
  const app = launch();
  try {
    app.mute('muted-user');
    app.add(...backlog(20, []));
    await wait();
    const [troll, viewer] = app.add(['muted-user', '新着の荒らし'], ['viewer-1', '新着の感想']);
    // Mutation callbacks run as microtasks, before timers and rendering.
    await new Promise(resolve => queueMicrotask(resolve));
    assert.equal(hidden(troll), true);
    assert.equal(hidden(viewer), false);
  } finally { app.close(); }
});
