process.env.TZ = 'Asia/Tokyo';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { commentStoreEnv } = require('./helpers/comment-store-env.cjs');

const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
const TARGET = 'https://abema.tv/now-on-air/abema-news';
const SOURCE = 'abema-comment-analyzer';
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness({ capture = true, initialTabs = [], settings = {}, readState, legacyComments, schedules } = {}) {
  const data = {
    autoProgramSettings: {
      enabled: true, keyword: '報道ステーション', url: TARGET,
      days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '02:00',
      closeOwnedTab: true, openActive: false, ...settings
    },
    ...(capture === null ? {} : { captureEnabled: capture }),
    // Pre-v0.13.4 storage: comments as an array in chrome.storage.local.
    ...(legacyComments ? { comments: structuredClone(legacyComments) } : {})
  };
  data.autoProgramSettings = { newsEnabled: false, cnnEnabled: false, ...data.autoProgramSettings };
  let now = new Date(2026, 9, 6, 0, 30).getTime();
  let nextId = 100;
  const tabs = new Map(initialTabs.map(tab => [tab.id, structuredClone(tab)]));
  const created = [], removed = [], updated = [], panelRequests = [];
  const changed = [], messages = [], alarms = [], installed = [];
  const event = listeners => ({ addListener: callback => listeners.push(callback) });
  const local = {
    async get(keys) {
      const selected = typeof keys === 'string' ? [keys] : keys || Object.keys(data);
      return structuredClone(Object.fromEntries(selected.filter(key => key in data).map(key => [key, data[key]])));
    },
    async set(values) {
      const changes = {};
      for (const [key, value] of Object.entries(structuredClone(values))) {
        if (JSON.stringify(data[key]) !== JSON.stringify(value)) changes[key] = { oldValue: data[key], newValue: value };
        data[key] = value;
      }
      if (Object.keys(changes).length) changed.forEach(callback => callback(changes, 'local'));
    },
    async remove(keys) {
      for (const key of typeof keys === 'string' ? [keys] : keys) delete data[key];
    }
  };
  const env = commentStoreEnv({ state: data, local, legacy: !!legacyComments });
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  // Each boot is a fresh service worker over the same storage and tabs, as after an update.
  const boot = schedulesText => {
  changed.length = 0; messages.length = 0; alarms.length = 0; installed.length = 0;
  const context = vm.createContext({
    console, URL, Date: Clock, setTimeout, clearTimeout,
    importScripts() {},
    ABEMACommentLearning: { updateMemory: memory => memory },
    navigator: { locks: { request: async (_name, operation) => operation() } },
    chrome: {
      storage: { local: env.local, onChanged: event(changed) },
      alarms: { get: async () => undefined, clear: async () => {}, create: async () => {}, onAlarm: event(alarms) },
      runtime: { onInstalled: event(installed), onStartup: event([]), onMessage: event(messages) },
      tabs: {
        async query() { return structuredClone([...tabs.values()].filter(tab => (tab.pendingUrl || tab.url || '').startsWith('https://abema.tv/'))); },
        async get(id) { if (!tabs.has(id)) throw new Error('No tab'); return structuredClone(tabs.get(id)); },
        async create(options) {
          const tab = { id: nextId++, url: options.url, active: options.active };
          tabs.set(tab.id, tab); created.push(tab.id); return structuredClone(tab);
        },
        async update(id, options) { updated.push(id); Object.assign(tabs.get(id), options); return structuredClone(tabs.get(id)); },
        async remove(id) { removed.push(id); tabs.delete(id); },
        async sendMessage(id, message) {
          if (message.type === 'OPEN_COMMENT_PANEL_REQUEST') { panelRequests.push(id); return { ok: true }; }
          const state = { ok: true, matched: true, keyword: message.keyword, url: tabs.get(id)?.url };
          return readState ? readState(state, id) : state;
        }
      }
    }
  });
  env.install(context);
  vm.runInContext(schedulesText || fs.readFileSync(path.join(__dirname, '../auto-program-schedules.js'), 'utf8'), context);
  for (const file of ['user-tags.js', 'comment-tools.js', 'auto-user-tags.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  vm.runInContext(source, context, { filename: 'background.js' });
  return context;
  };
  let context = boot(schedules);
  const send = message => new Promise((resolve, reject) => {
    const listener = messages[0];
    try {
      if (!listener({ source: SOURCE, ...message }, {}, resolve)) reject(new Error('No asynchronous response'));
    } catch (error) { reject(error); }
  });
  return {
    data, tabs, created, removed, updated, panelRequests, local,
    // Restart the service worker with another version of the schedule rules.
    update: text => { context = boot(text); },
    storeReady: () => context.ABEMACommentStore.ready(),
    storedComments: () => env.comments(),
    install: details => installed.forEach(callback => callback(details)),
    tick: options => context.tickAutoProgram(options),
    stop: () => send({ type: 'AUTO_PROGRAM_STOP_NOW' }),
    setCapture: enabled => send({ type: 'SET_CAPTURE_ENABLED', enabled }),
    saveSettings: () => send({ type: 'AUTO_PROGRAM_SETTINGS_SAVED' }),
    setTime: value => { now = value.getTime(); },
    async settle() { await nextTurn(); await context.tickAutoProgram(); }
  };
}

test('simultaneous polls open one tab and preserve the original capture setting', async () => {
  const h = harness();
  await Promise.all([h.tick(), h.tick(), h.tick()]);
  assert.equal(h.created.length, 1);
  assert.equal(h.data.autoProgramSession.ownedTab, true);
  assert.equal(h.data.autoProgramSession.previousCaptureEnabled, true);
  await h.stop();
  assert.equal(h.data.captureEnabled, true);
  assert.equal(h.tabs.size, 0);
});

test('a pending page response cannot resurrect a manually stopped session', async () => {
  const waiting = deferred(), response = deferred();
  const h = harness({ capture: false, readState: async state => { waiting.resolve(); await response.promise; return state; } });
  const tick = h.tick();
  await waiting.promise;
  const stop = h.stop();
  await nextTurn();
  response.resolve();
  await Promise.all([tick, stop]);
  await h.tick();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.created.length, 1);
  assert.equal(h.tabs.size, 0);
  assert.equal(h.panelRequests.length, 0);
});

test('disabling automation during detection leaves it stopped after the response arrives', async () => {
  const waiting = deferred(), response = deferred();
  const h = harness({ capture: null, readState: async state => { waiting.resolve(); await response.promise; return state; } });
  const tick = h.tick();
  await waiting.promise;
  await h.local.set({ autoProgramSettings: { ...h.data.autoProgramSettings, enabled: false } });
  await nextTurn();
  response.resolve();
  await tick;
  await h.settle();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal('captureEnabled' in h.data, false);
  assert.equal(h.tabs.size, 0);
  assert.equal(h.panelRequests.length, 0);
});

test('manual stop before the first poll blocks that monitoring window', async () => {
  const h = harness();
  await h.stop();
  await h.tick();
  assert.equal(h.created.length, 0);
  assert.equal(h.data.captureEnabled, true);
});

test('a manually opened target tab remains open when recording stops', async () => {
  const h = harness({ initialTabs: [{ id: 12, url: TARGET }], capture: false });
  await h.tick();
  assert.equal(h.data.autoProgramSession.ownedTab, false);
  await h.stop();
  assert.equal(h.tabs.has(12), true);
  assert.equal(h.removed.length, 0);
  assert.equal(h.data.captureEnabled, false);
});

test('stop restores a missing capture preference rather than saving a new default', async () => {
  const h = harness({ capture: null });
  await h.tick();
  await h.stop();
  assert.equal('captureEnabled' in h.data, false);
});

test('missing program title keeps recording until the configured end time', async () => {
  let matched = true;
  const h = harness({ capture: false, readState: state => ({ ...state, matched }) });
  await h.tick();
  matched = false;
  await h.tick(); await h.tick(); await h.tick();
  assert.equal(h.data.autoProgramSession.active, true);
  assert.equal(h.data.captureEnabled, true);
  assert.equal(h.tabs.size, 1);
  h.setTime(new Date(2026, 9, 6, 2, 0));
  await h.tick();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
});

test('a reused automatic tab is not closed after the user navigates elsewhere', async () => {
  const h = harness();
  await h.tick();
  const id = h.data.autoProgramSession.tabId;
  h.tabs.get(id).pendingUrl = 'https://example.org/reading';
  await h.stop();
  assert.equal(h.tabs.has(id), true);
  assert.equal(h.removed.length, 0);
});

test('new monitoring windows retain capture restoration and automatic-tab ownership', async () => {
  const h = harness({ capture: false });
  await h.tick();
  const oldTab = h.data.autoProgramSession.tabId;
  h.setTime(new Date(2026, 9, 7, 0, 30)); // Browser slept through the preceding end time.
  await h.tick();
  assert.equal(h.data.autoProgramSession.previousCaptureEnabled, false);
  assert.equal(h.data.autoProgramSession.ownedTab, true);
  assert.equal(h.tabs.has(oldTab), false);
  await h.stop();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
});

test('a response arriving after the monitoring end cannot start recording', async () => {
  const waiting = deferred(), response = deferred();
  const h = harness({ capture: false, readState: async state => { waiting.resolve(); await response.promise; return state; } });
  const tick = h.tick();
  await waiting.promise;
  h.setTime(new Date(2026, 9, 6, 2, 0));
  response.resolve();
  await tick;
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.panelRequests.length, 0);
});

test('saving new settings after a pending stop can start a fresh session', async () => {
  const waiting = deferred(), response = deferred();
  let first = true;
  const h = harness({ capture: false, readState: async state => {
    if (first) { first = false; waiting.resolve(); await response.promise; }
    return state;
  } });
  const tick = h.tick();
  await waiting.promise;
  const stop = h.stop();
  await h.local.set({ autoProgramSettings: { ...h.data.autoProgramSettings, keyword: '新しい番組' } });
  response.resolve();
  await Promise.all([tick, stop]);
  await h.settle();
  assert.equal(h.data.autoProgramSession.keyword, '新しい番組');
  assert.equal(h.data.autoProgramSession.active, true);
  assert.equal(h.data.autoProgramSession.previousCaptureEnabled, false);
  assert.equal(h.tabs.size, 1);
});

test('changing the target URL does not carry over an active program detection', async () => {
  let matched = true;
  const h = harness({ capture: false, readState: state => ({ ...state, matched }) });
  await h.tick();
  const oldTab = h.data.autoProgramSession.tabId;
  matched = false;
  await h.local.set({ autoProgramSettings: { ...h.data.autoProgramSettings, url: 'https://abema.tv/now-on-air/anime-live' } });
  await h.settle();
  assert.equal(h.tabs.has(oldTab), false);
  assert.equal(h.data.autoProgramSession.active, false);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.data.autoProgramSession.previousCaptureEnabled, false);
});

test('navigating away preserves that tab and reconnects without redirecting it', async () => {
  const h = harness();
  await h.tick();
  const oldTab = h.data.autoProgramSession.tabId;
  h.tabs.get(oldTab).url = 'https://example.org/reading';
  await h.tick();
  assert.equal(h.tabs.get(oldTab).url, 'https://example.org/reading');
  assert.equal(h.updated.length, 0);
  assert.notEqual(h.data.autoProgramSession.tabId, oldTab);
  await h.stop();
  assert.equal(h.tabs.has(oldTab), true);
  assert.equal(h.tabs.size, 1);
});

test('reconnecting during active recording opens comments even when the title is temporarily missing', async () => {
  let matched = true;
  const h = harness({ capture: false, readState: state => ({ ...state, matched }) });
  await h.tick();
  const originalTab = h.data.autoProgramSession.tabId;
  h.tabs.delete(originalTab);
  matched = false;
  await h.tick();
  const replacementTab = h.data.autoProgramSession.tabId;
  assert.notEqual(replacementTab, originalTab);
  assert.equal(h.data.autoProgramSession.active, true);
  assert.equal(h.data.captureEnabled, true);
  assert.ok(h.panelRequests.includes(replacementTab), 'the replacement page must receive a panel-open request');
  await h.stop();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
});

test('an unmatched program does not open comments before its first successful detection', async () => {
  const h = harness({ capture: false, readState: state => ({ ...state, matched: false }) });
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.panelRequests.length, 0);
});

test('overnight monitoring stays in one window across midnight', async () => {
  const h = harness({ capture: false, settings: { days: [2], startTime: '23:00', endTime: '01:00' } });
  h.setTime(new Date(2026, 9, 6, 23, 30));
  await h.tick();
  const tabId = h.data.autoProgramSession.tabId;
  h.setTime(new Date(2026, 9, 7, 0, 30));
  await h.tick();
  assert.equal(h.data.autoProgramSession.windowKey, '2026-10-06');
  assert.equal(h.data.autoProgramSession.tabId, tabId);
  assert.equal(h.created.length, 1);
  h.setTime(new Date(2026, 9, 7, 1, 0));
  await h.tick();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.data.captureEnabled, false);
});

test('a failed queued operation does not block subsequent monitoring', async () => {
  const h = harness();
  await h.storeReady();
  const get = h.local.get;
  let fail = true;
  h.local.get = async keys => {
    if (fail) { fail = false; throw new Error('temporary storage failure'); }
    return get(keys);
  };
  await assert.rejects(h.tick(), /temporary storage failure/);
  await h.tick();
  assert.equal(h.data.autoProgramSession.active, true);
  await h.stop();
  assert.equal(h.data.captureEnabled, true);
});

test('explicitly saving identical settings restarts a manually stopped window', async () => {
  const h = harness({ capture: false });
  await h.tick();
  await h.stop();
  await h.tick();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal((await h.saveSettings()).ok, true);
  assert.equal(h.data.autoProgramSession.active, true);
  assert.equal(h.created.length, 2);
  assert.equal(h.tabs.size, 1);
});

test('the 報道ステーション slot (Tue-Sat) and daily CNNj start without title matching and stop at their own Japan-time end', async () => {
  const oldZone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const h = harness({ capture: false, settings: { primaryEnabled: false },
      readState: state => ({ ...state, matched: false }) });
    // Simulate upgrading an existing settings object: missing preset fields use the new defaults.
    delete h.data.autoProgramSettings.newsEnabled;
    delete h.data.autoProgramSettings.cnnEnabled;
    // Sunday and Monday 00:01 JST follow no weekday broadcast, so the slot stays closed.
    h.setTime(new Date('2026-10-10T15:01:00Z')); // Sunday 00:01 JST
    await h.tick(); assert.equal(h.created.length, 0);
    h.setTime(new Date('2026-10-11T15:01:00Z')); // Monday 00:01 JST
    await h.tick(); assert.equal(h.created.length, 0);
    h.setTime(new Date('2026-10-12T15:00:00Z')); // Tuesday 00:00 JST
    await h.tick(); assert.equal(h.created.length, 0);
    h.setTime(new Date('2026-10-12T15:01:00Z'));
    await h.tick();
    assert.equal(h.data.autoProgramSession.active, true);
    assert.equal(h.data.autoProgramSession.windowKey, 'news:2026-10-13');
    assert.equal(h.data.autoProgramStatus.detection.timed, true);
    assert.match(h.data.autoProgramStatus.message, /報道ステーション/);
    assert.equal(h.panelRequests.length, 1);
    h.setTime(new Date('2026-10-12T16:19:59Z'));
    await h.tick(); assert.equal(h.data.captureEnabled, true);
    h.setTime(new Date('2026-10-12T16:20:00Z'));
    await h.tick(); assert.equal(h.data.captureEnabled, false); assert.equal(h.tabs.size, 0);
    h.setTime(new Date('2026-10-13T06:59:59Z'));
    await h.tick(); assert.equal(h.created.length, 1);
    h.setTime(new Date('2026-10-13T07:00:00Z'));
    await h.tick();
    assert.equal(h.data.autoProgramSession.windowKey, 'cnn:2026-10-13');
    assert.equal(h.data.captureEnabled, true);
    assert.match(h.data.autoProgramStatus.message, /CNNj/);
    h.setTime(new Date('2026-10-13T07:19:59Z'));
    await h.tick(); assert.equal(h.data.captureEnabled, true);
    h.setTime(new Date('2026-10-13T07:20:00Z'));
    await h.tick(); assert.equal(h.data.captureEnabled, false); assert.equal(h.tabs.size, 0);
    assert.equal(h.created.length, 2);
  } finally { process.env.TZ = oldZone; }
});

test('overlapping NEWS and the existing program keep one tab until the final end', async () => {
  const h = harness({ capture: false, settings: { newsEnabled: true } });
  h.setTime(new Date(2026, 9, 6, 0, 0));
  await h.tick();
  const tabId = h.data.autoProgramSession.tabId;
  h.setTime(new Date(2026, 9, 6, 0, 1));
  await h.tick();
  assert.equal(h.data.autoProgramSession.tabId, tabId);
  assert.ok(h.data.autoProgramSession.windowKeys.includes('news:2026-10-06'));
  h.setTime(new Date(2026, 9, 6, 1, 20));
  await h.tick();
  assert.equal(h.data.captureEnabled, true);
  assert.equal(h.created.length, 1);
  assert.equal(h.removed.length, 0);
  h.setTime(new Date(2026, 9, 6, 2, 0));
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.deepEqual(h.removed, [tabId]);
});

test('manual stop blocks all overlapping windows but allows the later CNNj window', async () => {
  const h = harness({ capture: false, settings: { newsEnabled: true, cnnEnabled: true } });
  h.setTime(new Date(2026, 9, 6, 0, 0));
  await h.tick();
  // A new overlapping window starts before the next poll. Stop must include it too.
  h.setTime(new Date(2026, 9, 6, 0, 1));
  await h.stop(); await h.tick();
  assert.equal(h.created.length, 1);
  h.setTime(new Date(2026, 9, 6, 1, 20));
  await h.tick(); assert.equal(h.data.captureEnabled, false); assert.equal(h.tabs.size, 0);
  h.setTime(new Date(2026, 9, 6, 16, 0));
  await h.tick();
  assert.equal(h.created.length, 2);
  assert.equal(h.data.autoProgramSession.windowKey, 'cnn:2026-10-06');
});

test('a late time-window response cannot start an unmatched remaining program', async () => {
  const waiting = deferred(), response = deferred();
  const h = harness({ capture: false, settings: { newsEnabled: true }, readState: async state => {
    waiting.resolve(); await response.promise; return { ...state, matched: false };
  } });
  h.setTime(new Date(2026, 9, 6, 1, 19));
  const tick = h.tick(); await waiting.promise;
  h.setTime(new Date(2026, 9, 6, 1, 20));
  response.resolve(); await tick;
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.panelRequests.length, 0);
  assert.equal(h.data.autoProgramStatus.status, 'waiting-program');
});

test('disabled automation remains disabled after the new presets are added', async () => {
  const h = harness({ settings: { enabled: false } });
  delete h.data.autoProgramSettings.newsEnabled;
  delete h.data.autoProgramSettings.cnnEnabled;
  await h.tick();
  h.setTime(new Date(2026, 9, 6, 16, 0)); await h.tick();
  assert.equal(h.created.length, 0);
  assert.equal(h.data.autoProgramStatus.status, 'disabled');
});

test('a fixed-time NEWS window takes priority over a different custom channel', async () => {
  const custom = 'https://abema.tv/now-on-air/anime-live';
  const h = harness({ capture: false, settings: { newsEnabled: true, url: custom } });
  h.setTime(new Date(2026, 9, 6, 0, 0)); await h.tick();
  assert.equal(h.data.autoProgramSession.targetUrl, custom);
  h.setTime(new Date(2026, 9, 6, 0, 1)); await h.tick();
  assert.equal(h.data.autoProgramSession.targetUrl, TARGET);
  assert.equal(h.data.autoProgramSession.previousCaptureEnabled, false);
  h.setTime(new Date(2026, 9, 6, 1, 20)); await h.tick();
  assert.equal(h.data.autoProgramSession.targetUrl, custom);
  h.setTime(new Date(2026, 9, 6, 2, 0)); await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
});


test('a fresh install opts out of recording, but upgrades keep the saved capture preference', async () => {
  const fresh = harness({ capture: null, settings: { enabled: false } });
  fresh.install({ reason: 'install' });
  await fresh.settle();
  assert.equal(fresh.data.captureEnabled, false);

  const existing = harness({ capture: true, settings: { enabled: false } });
  existing.install({ reason: 'update', previousVersion: '0.13.1' });
  await existing.settle();
  assert.equal(existing.data.captureEnabled, true);

  const legacy = harness({ capture: null, settings: { enabled: false } });
  legacy.install({ reason: 'update', previousVersion: '0.13.1' });
  await legacy.settle();
  assert.equal(legacy.data.captureEnabled, true);
});


test('updating an opted-out installation retains comments, tags, mutes and schedule', async () => {
  const originalSettings = { enabled: false, keyword: '既存番組',
    url: TARGET, days: [1, 3], startTime: '21:00', endTime: '23:00',
    newsEnabled: false, cnnEnabled: false };
  const legacyComments = [{ id: 'persist', userId: 'u', message: '保存済み', createdAtMs: Date.now() }];
  const h = harness({ capture: false, settings: originalSettings, legacyComments });
  h.data.userTags = { u: ['継続利用'] };
  h.data.mutedUsers = ['muted'];
  h.data.learningSelectedSamples = [{ id: 'sample', userId: 'u', message: '資料' }];
  const before = structuredClone({
    userTags: h.data.userTags, mutedUsers: h.data.mutedUsers,
    learningSelectedSamples: h.data.learningSelectedSamples,
    autoProgramSettings: h.data.autoProgramSettings
  });
  h.install({ reason: 'update', previousVersion: '0.13.1' });
  await h.settle();
  assert.equal(h.data.captureEnabled, false);
  for (const [key, expected] of Object.entries(before))
    assert.deepEqual(h.data[key], expected, `changed user data: ${key}`);
  // v0.13.4 moves the stored array into IndexedDB without losing a comment.
  assert.deepEqual(await h.storedComments(), legacyComments);
  assert.equal(h.data.comments, undefined);
  assert.equal(h.data.storageSchemaVersion, 7);
  assert.equal(h.created.length, 0);

  // Browser updates are not a new extension installation.
  h.install({ reason: 'chrome_update' });
  await h.settle();
  assert.equal(h.data.captureEnabled, false);
  assert.deepEqual(await h.storedComments(), legacyComments);
});

test('restoring disabled automation preserves the imported recording preference', async () => {
  for (const [previous, imported] of [[true, false], [false, true]]) {
    const h = harness({ capture: previous });
    await h.tick();
    assert.equal(h.data.captureEnabled, true);
    assert.equal(h.data.autoProgramSession.previousCaptureEnabled, previous);
    await h.local.set({
      captureEnabled: imported,
      autoProgramSettings: { ...h.data.autoProgramSettings, enabled: false },
      lastTransferImportAt: Date.now(),
      lastTransferCapturePreference: { importedAt: Date.now(), enabled: imported }
    });
    await h.settle();
    assert.equal(h.data.autoProgramSession, null);
    assert.equal(h.data.captureEnabled, imported);
  }
});

test('recording-only imports update the session preference even if capture is already ON', async () => {
  for (const [previous, imported] of [[false, true], [true, false], [true, null]]) {
    const h = harness({ capture: previous });
    await h.tick();
    await h.local.set({
      ...(imported === null ? {} : { captureEnabled: imported }),
      lastTransferImportAt: Date.now(),
      lastTransferCapturePreference: { importedAt: Date.now(), enabled: imported }
    });
    await h.settle();
    await h.stop();
    assert.equal(h.data.captureEnabled, imported === null ? previous : imported);
  }
});

test('partial imports do not restart a manually completed automatic window', async () => {
  const h = harness({ capture: false });
  await h.tick(); await h.stop();
  const created = h.created.length;
  await h.local.set({ lastTransferImportAt: Date.now(),
    lastTransferCapturePreference: { importedAt: Date.now(), enabled: null } });
  await h.settle();
  assert.equal(h.created.length, created);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.data.autoProgramSession, null);
});

test('manual recording stop stays OFF on the next automatic poll', async () => {
  const h = harness({ capture: false });
  await h.tick();
  assert.equal(h.data.captureEnabled, true);
  assert.equal((await h.setCapture(false)).ok, true);
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
});

test('manual stop before polling blocks only the current window and keeps settings intact', async () => {
  const h = harness({ capture: false });
  const settings = structuredClone(h.data.autoProgramSettings);
  await h.setCapture(false);
  await h.tick();
  assert.equal(h.created.length, 0);
  assert.equal(h.data.captureEnabled, false);
  assert.deepEqual(h.data.autoProgramSettings, settings);
  h.setTime(new Date(2026, 9, 7, 0, 30));
  await h.tick();
  assert.equal(h.data.captureEnabled, true);
  assert.equal(h.created.length, 1);
});

test('manual stop during detection cannot be undone by a delayed response and leaves the page open', async () => {
  const waiting = deferred(), response = deferred();
  const h = harness({ capture: false, readState: async state => { waiting.resolve(); await response.promise; return state; } });
  const tick = h.tick();
  await waiting.promise;
  const stop = h.setCapture(false);
  response.resolve();
  await Promise.all([tick, stop]);
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.tabs.size, 1);
  assert.equal(h.removed.length, 0);
  assert.equal(h.panelRequests.length, 0);
});

test('manual start takes over a waiting automatic session without closing its page', async () => {
  const h = harness({ capture: false, readState: state => ({ ...state, matched: false }) });
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.data.autoProgramSession.active, false);
  assert.equal((await h.setCapture(true)).ok, true);
  await h.tick();
  assert.equal(h.data.captureEnabled, true);
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.tabs.size, 1);
  assert.equal(h.created.length, 1);
});

const schedulesSource = fs.readFileSync(path.join(__dirname, '../auto-program-schedules.js'), 'utf8');

test('the initial settings watch only the timed 報道ステーション slot and stop it at 01:20', async () => {
  const h = harness({ capture: false });
  h.data.autoProgramSettings = { enabled: true, cnnEnabled: false }; // a new install that only turned automation on
  h.setTime(new Date(2026, 9, 13, 0, 0)); // Tuesday 00:00 JST
  await h.tick();
  assert.equal(h.created.length, 0, 'the empty program-name slot is not monitored');
  h.setTime(new Date(2026, 9, 13, 0, 1));
  await h.tick();
  assert.equal(h.data.autoProgramSession.windowKey, 'news:2026-10-13');
  assert.equal(h.data.autoProgramStatus.message.match(/報道ステーション/g).length, 1);
  h.setTime(new Date(2026, 9, 13, 1, 19));
  await h.tick(); assert.equal(h.data.captureEnabled, true);
  h.setTime(new Date(2026, 9, 13, 1, 20));
  await h.tick();
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
  h.setTime(new Date(2026, 9, 13, 1, 59));
  await h.tick();
  assert.equal(h.created.length, 1, 'nothing reopens before 02:00');
});

test('an empty program name is skipped even by a forced check', async () => {
  const h = harness({ capture: false, settings: { keyword: '   ', primaryEnabled: true } });
  h.setTime(new Date(2026, 9, 11, 12, 0)); // Sunday noon, outside every slot
  await h.tick({ force: true });
  // A forced check still opens the timed slots, but never the unnamed program slot.
  const keys = h.data.autoProgramSession?.windowKeys || [];
  assert.ok(keys.length > 0);
  assert.ok(keys.every(key => /^(news|cnn):/.test(key)), keys.join(', '));
  assert.notEqual(h.data.autoProgramSession.keyword.trim(), '');
});

test('a recording started by the old daily NEWS slot ends on Sunday and Monday after the update, but continues Tuesday to Saturday', async () => {
  const oldDaily = schedulesSource.replace('days: HOSUTE_DAYS', 'days: daily');
  assert.notEqual(oldDaily, schedulesSource);
  for (const [date, continues] of [[new Date(2026, 9, 12, 0, 25), false], [new Date(2026, 9, 13, 0, 25), true]]) {
    const h = harness({ capture: false, settings: { primaryEnabled: false, newsEnabled: true }, schedules: oldDaily });
    h.setTime(date);
    await h.tick();
    assert.equal(h.data.captureEnabled, true, 'the old version is recording');
    const tabId = h.data.autoProgramSession.tabId;
    h.update(schedulesSource); // the extension is updated and its worker restarts
    h.setTime(new Date(date.getTime() + 60000));
    await h.tick();
    if (continues) {
      assert.equal(h.data.autoProgramSession.tabId, tabId);
      assert.equal(h.data.captureEnabled, true);
    } else {
      // Sunday and Monday are no longer slot days, so the recording ends at the next check.
      assert.equal(h.data.autoProgramSession, null);
      assert.equal(h.data.captureEnabled, false);
      assert.equal(h.tabs.size, 0);
    }
  }
});

test('settings saved without a program name keep a Tuesday recording across the update and end it at 01:20', async () => {
  // The previous version filled a missing program name with 報道ステーション.
  const oldVersion = schedulesSource.replace("keyword: '', url: NEWS_URL", "keyword: '報道ステーション', url: NEWS_URL");
  assert.notEqual(oldVersion, schedulesSource);
  const h = harness({ capture: false, schedules: oldVersion });
  h.data.autoProgramSettings = { enabled: true, newsEnabled: true, primaryEnabled: true };
  h.setTime(new Date(2026, 9, 13, 0, 25)); // Tuesday
  await h.tick();
  const before = structuredClone(h.data.autoProgramSession);
  assert.equal(h.data.captureEnabled, true);
  assert.match(before.settingsKey, /報道ステーション/);
  h.update(schedulesSource); // the extension is updated and its worker restarts
  h.setTime(new Date(2026, 9, 13, 0, 26));
  await h.tick();
  assert.equal(h.created.length, 1, 'no new tab');
  assert.equal(h.removed.length, 0);
  assert.equal(h.data.autoProgramSession.tabId, before.tabId);
  assert.equal(h.data.autoProgramSession.startedAt, before.startedAt);
  assert.equal(h.data.captureEnabled, true);
  // The program-name slot is now empty, so the recording ends with the timed slot.
  h.setTime(new Date(2026, 9, 13, 1, 20));
  await h.tick();
  assert.equal(h.data.autoProgramSession, null);
  assert.equal(h.data.captureEnabled, false);
  assert.equal(h.tabs.size, 0);
});

test('a settings change made by the user still switches the recording', async () => {
  const h = harness({ capture: false, settings: { primaryEnabled: false, newsEnabled: true, keyword: '' } });
  h.setTime(new Date(2026, 9, 13, 0, 25));
  await h.tick();
  const tabId = h.data.autoProgramSession.tabId;
  await h.local.set({ autoProgramSettings: { ...h.data.autoProgramSettings, newsStartTime: '00:02' } });
  h.setTime(new Date(2026, 9, 13, 0, 26));
  await h.tick();
  assert.notEqual(h.data.autoProgramSession.tabId, tabId, 'a real settings change still switches the recording');
});
