importScripts('comment-store.js', 'learning-memory-store.js', 'user-tags.js', 'comment-tools.js', 'auto-user-tags.js', 'learning-model.js', 'learning-preview.js', 'moderation-store.js', 'auto-program-schedules.js', 'background-capture.js');
ABEMACommentStore.ready().catch(error => console.warn('[ABEMA] Comment store migration failed:', error));
ABEMAAutoUserTags.start().catch(error => console.warn('[ABEMA] Auto tags startup failed:', error));
const SOURCE = 'abema-comment-analyzer';
const ALARM_NAME = 'auto-program-watch';
const DEFAULT_AUTO_PROGRAM = ABEMAAutoPrograms.DEFAULTS;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Serialize session mutations within this worker. Durable session state stays in storage.
let autoProgramQueue = Promise.resolve();
let autoProgramRevision = 0;
async function appendCapturedComments(batch) {
  if (!Array.isArray(batch) || batch.some(c => !c || typeof c !== 'object' ||
      typeof c.message !== 'string' || !c.userId)) throw new Error('Invalid comment batch');
  // Only the new records are written (IndexedDB, keyed like the old de-duplication).
  // Nothing is pruned automatically. ready() moves a pre-v0.13.4 array first.
  await ABEMACommentStore.ready();
  // Restore and history deletion use the same lock, so a save cannot land between them.
  return navigator.locks.request(ABEMACommentStore.HISTORY_LOCK, async () => {
    const data = await chrome.storage.local.get('captureEnabled');
    if (data.captureEnabled !== true) return { ok: true, skipped: true };
    await ABEMACommentStore.append(batch, { extra: { lastCommentAt: Date.now() } });
    return { ok: true };
  });
}

function queueAutoProgram(operation) {
  const result = autoProgramQueue.then(operation);
  autoProgramQueue = result.catch(() => {});
  return result;
}

function tickAutoProgram(options = {}) {
  const revision = autoProgramRevision;
  return queueAutoProgram(() => {
    if (revision !== autoProgramRevision) return;
    return runAutoProgramTick(options, revision);
  });
}

function applyAutoProgramSettings({ capturePreference, resetCompleted = true } = {}) {
  const revision = ++autoProgramRevision;
  return queueAutoProgram(async () => {
    // A confirmed backup replaces the user's recording preference even while an
    // automatic session temporarily controls captureEnabled. Preserve this change
    // before an old session ends or a newer queued settings update takes over.
    if (typeof capturePreference?.enabled === 'boolean') {
      const { autoProgramSession } = await chrome.storage.local.get('autoProgramSession');
      if (autoProgramSession) await chrome.storage.local.set({ autoProgramSession: {
        ...autoProgramSession, previousCaptureHadValue: true,
        previousCaptureEnabled: capturePreference.enabled
      } });
    }
    if (revision !== autoProgramRevision) return;
    if (resetCompleted) {
      await chrome.storage.local.remove(['autoProgramLastCompletedWindowKey', 'autoProgramCompletedWindowKeys']);
    }
    if (revision === autoProgramRevision) return runAutoProgramTick({}, revision);
  });
}

function stopAutoProgram() {
  // Invalidate pending detections immediately, before waiting for the session writer.
  autoProgramRevision += 1;
  return queueAutoProgram(async () => {
    const settings = await getSettings();
    const data = await chrome.storage.local.get('autoProgramSession');
    if (data.autoProgramSession) {
      const session = data.autoProgramSession;
      session.windowKeys = [...new Set([...sessionWindowKeys(session),
        ...ABEMAAutoPrograms.windows(new Date(), settings).map(program => program.windowKey)])];
      await finishSession(settings, session, '手動で自動記録を停止しました。', true);
    } else {
      await completeWindows(ABEMAAutoPrograms.windows(new Date(), settings).map(program => program.windowKey));
      await setStatus('stopped', { message: '実行中の自動記録はありません。' });
    }
  });
}


function setManualCapture(enabled) {
  if (typeof enabled !== 'boolean') return Promise.reject(new Error('記録設定が正しくありません。'));
  // Invalidate any pending detection before it can undo a manual choice.
  autoProgramRevision += 1;
  return queueAutoProgram(async () => {
    const settings = await getSettings();
    const { autoProgramSession } = await chrome.storage.local.get('autoProgramSession');
    const keys = ABEMAAutoPrograms.windows(new Date(), settings).map(program => program.windowKey);
    const message = enabled ? '手動でコメント記録を開始しました。' : '手動でコメント記録を停止しました。';
    if (autoProgramSession) {
      // Manual control takes over the open page; leave it available for viewing.
      await finishSession(settings, {
        ...autoProgramSession, ownedTab: false,
        previousCaptureHadValue: true, previousCaptureEnabled: enabled,
        windowKeys: [...new Set([...sessionWindowKeys(autoProgramSession), ...keys])]
      }, message, true);
    } else {
      await completeWindows(keys);
      await setStatus('stopped', { message });
    }
    await chrome.storage.local.set({ captureEnabled: enabled });
    return { ok: true, enabled };
  });
}

function sessionWindowKeys(session) {
  return session?.windowKeys || (session?.windowKey ? [session.windowKey] : []);
}

async function completeWindows(keys) {
  if (!keys.length) return;
  const data = await chrome.storage.local.get('autoProgramCompletedWindowKeys');
  const completed = [...new Set([...(data.autoProgramCompletedWindowKeys || []), ...keys])].slice(-60);
  await chrome.storage.local.set({ autoProgramCompletedWindowKeys: completed });
}

async function getSettings() {
  const data = await chrome.storage.local.get('autoProgramSettings');
  return { ...DEFAULT_AUTO_PROGRAM, ...(data.autoProgramSettings || {}) };
}

async function setStatus(status, extra = {}) {
  await chrome.storage.local.set({
    autoProgramStatus: {
      status,
      updatedAt: Date.now(),
      ...extra
    }
  });
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

function urlMatchesTarget(tabUrl, targetUrl) {
  try {
    const a = new URL(tabUrl || '');
    const b = new URL(targetUrl || '');
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch (_) {
    return false;
  }
}

async function findExistingTargetTab(settings) {
  const tabs = await chrome.tabs.query({ url: 'https://abema.tv/*' });
  return tabs.find((tab) => urlMatchesTarget(tab.pendingUrl || tab.url, settings.url)) || null;
}

async function waitForContent(tabId, keyword, maxAttempts = 12, isCurrent = () => true) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!isCurrent()) return null;
    try {
      const result = await chrome.tabs.sendMessage(tabId, {
        source: SOURCE,
        type: 'AUTO_PROGRAM_STATE_REQUEST',
        keyword
      });
      if (result?.ok) return result;
    } catch (error) {
      lastError = error;
    }
    if (isCurrent()) await sleep(800);
  }
  throw lastError || new Error('ABEMAタブへ接続できませんでした');
}

// A session remembers the settings it started with. A changed built-in default is not a
// change by the user: v0.13.4 emptied the program name that settings saved without one
// used to get, so a recording started by the previous version keeps its tab and start time.
const LEGACY_DEFAULTS = [{ keyword: '報道ステーション' }];
function sameSettings(sessionKey, config) {
  if (sessionKey === JSON.stringify(config)) return true;
  return LEGACY_DEFAULTS.some(defaults => {
    const keys = Object.keys(defaults);
    if (keys.some(key => config[key] !== DEFAULT_AUTO_PROGRAM[key])) return false;
    return sessionKey === JSON.stringify({ ...config, ...defaults });
  });
}

async function ensureSession(settings, windowKey) {
  const data = await chrome.storage.local.get(['autoProgramSession', 'captureEnabled']);
  let session = data.autoProgramSession || null;

  if (session?.windowKey === windowKey) {
    const needsMetadata = !session.targetUrl || !session.keyword;
    session = { ...session, targetUrl: settings.url, keyword: settings.keyword };
    let tab = await getTab(session.tabId);
    if (tab && urlMatchesTarget(tab.pendingUrl || tab.url, settings.url)) {
      if (needsMetadata) await chrome.storage.local.set({ autoProgramSession: session });
      return { session, tab };
    }

    tab = await findExistingTargetTab(settings);
    let ownedTab = false;
    if (!tab) {
      tab = await chrome.tabs.create({ url: settings.url, active: !!settings.openActive });
      ownedTab = true;
    }
    session = {
      ...session,
      tabId: tab.id,
      ownedTab,
      missingPolls: 0,
      reopenedAt: Date.now()
    };
    await chrome.storage.local.set({
      autoProgramSession: session,
      captureEnabled: session.active ? true : false
    });
    await setStatus('waiting-page', {
      message: '監視対象のABEMAタブに接続し直しました。',
      tabId: tab.id,
      windowKey
    });
    return { session, tab };
  }

  let tab = await findExistingTargetTab(settings);
  let ownedTab = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url: settings.url, active: !!settings.openActive });
    ownedTab = true;
  }

  const hadCaptureValue = Object.prototype.hasOwnProperty.call(data, 'captureEnabled');
  session = {
    windowKey,
    targetUrl: settings.url,
    keyword: settings.keyword,
    tabId: tab.id,
    ownedTab,
    active: false,
    missingPolls: 0,
    createdAt: Date.now(),
    previousCaptureHadValue: hadCaptureValue,
    previousCaptureEnabled: data.captureEnabled
  };
  await chrome.storage.local.set({
    autoProgramSession: session,
    captureEnabled: false
  });
  await setStatus('waiting-page', {
    message: 'ABEMAを起動しました。番組名を確認します。',
    tabId: tab.id,
    windowKey
  });
  return { session, tab };
}

async function restoreCapture(session) {
  if (!session) return;
  if (session.previousCaptureHadValue) {
    await chrome.storage.local.set({ captureEnabled: session.previousCaptureEnabled });
  } else {
    await chrome.storage.local.remove('captureEnabled');
  }
}

async function finishSession(settings, session, reason, completed = true) {
  if (!session) return;
  await restoreCapture(session);

  if (session.ownedTab && (session.closeOwnedTab ?? settings.closeOwnedTab)) {
    const tab = await getTab(session.tabId);
    const targetUrl = session.targetUrl || session.lastDetection?.url || settings.url;
    if (tab && urlMatchesTarget(tab.pendingUrl || tab.url, targetUrl)) {
      try {
        await chrome.tabs.remove(session.tabId);
      } catch (_) {}
    }
  }

  const update = {
    autoProgramSession: null,
    autoProgramStatus: {
      status: 'stopped',
      message: reason,
      updatedAt: Date.now(),
      windowKey: session.windowKey
    }
  };
  if (completed) {
    await completeWindows(sessionWindowKeys(session));
    update.autoProgramLastCompletedWindowKey = session.windowKey;
  }
  await chrome.storage.local.set(update);
}

async function openSessionCommentPanel(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      source: SOURCE,
      type: 'OPEN_COMMENT_PANEL_REQUEST',
      requestId: Date.now()
    });
  } catch (_) {}
}

async function runAutoProgramTick({ force = false } = {}, revision) {
  const config = await getSettings();
  const data = await chrome.storage.local.get(['autoProgramSession', 'autoProgramLastCompletedWindowKey', 'autoProgramCompletedWindowKeys']);
  let session = data.autoProgramSession || null;
  if (revision !== autoProgramRevision) return;

  if (!config.enabled && !force) {
    if (session) await finishSession(config, session, '自動起動を停止しました。', false);
    else await setStatus('disabled', { message: '自動起動はOFFです。' });
    return;
  }

  const windows = ABEMAAutoPrograms.windows(new Date(), config, force);
  if (!windows.length) {
    if (session) await finishSession(config, session, '監視時間帯を終了しました。', true);
    else await setStatus('idle', { message: '次の監視時間帯を待っています。' });
    return;
  }

  const completed = new Set([...(data.autoProgramCompletedWindowKeys || []), data.autoProgramLastCompletedWindowKey]);
  const pending = windows.filter(program => force || !completed.has(program.windowKey));
  if (!pending.length) {
    if (session) await finishSession(config, session, 'この時間帯の自動記録を終了しました。', true);
    await setStatus('completed', {
      message: 'この時間帯の自動記録は終了済みです。',
      windowKey: windows[0].windowKey
    });
    return;
  }

  // Overlapping windows for one channel share its tab and original capture preference.
  const target = pending.find(program => program.timed) ||
    pending.find(program => urlMatchesTarget(program.url, session?.targetUrl)) || pending[0];
  const group = pending.filter(program => urlMatchesTarget(program.url, target.url));
  const keys = group.map(program => program.windowKey);
  const primary = group.find(program => !program.timed);
  const settings = { ...target, keyword: primary?.keyword || target.label,
    label: group.map(program => program.label).join(' / '), timed: group.some(program => program.timed) };
  const settingsKey = JSON.stringify(config);
  const sessionUrl = session?.targetUrl || session?.lastDetection?.url;
  const sessionKeyword = session?.keyword || session?.lastDetection?.keyword;
  const changed = session?.settingsKey ? !sameSettings(session.settingsKey, config) :
    sessionKeyword && sessionKeyword !== settings.keyword;
  if (session && (!sessionWindowKeys(session).some(key => keys.includes(key))
      || (sessionUrl && !urlMatchesTarget(sessionUrl, settings.url)) || changed)) {
    await finishSession(config, session, '監視枠または対象番組が変わったため記録を切り替えます。', false);
    session = null;
  }
  const schedule = { windowKey: session?.windowKey || target.windowKey };
  if (revision !== autoProgramRevision) return;

  const ensured = await ensureSession(settings, schedule.windowKey);
  session = { ...ensured.session, settingsKey, closeOwnedTab: settings.closeOwnedTab,
    windowKeys: [...new Set([...sessionWindowKeys(ensured.session), ...keys])] };
  await chrome.storage.local.set({ autoProgramSession: session });
  const tab = ensured.tab;

  let state;
  try {
    state = await waitForContent(tab.id, settings.keyword, 12, () => revision === autoProgramRevision);
  } catch (error) {
    if (revision !== autoProgramRevision) return;
    await setStatus('error', {
      message: `ABEMAページへ接続できません: ${String(error?.message || error)}`,
      tabId: tab.id,
      windowKey: schedule.windowKey
    });
    return;
  }

  if (revision !== autoProgramRevision) return;
  const currentWindows = ABEMAAutoPrograms.windows(new Date(), config, force);
  const currentGroup = currentWindows.filter(program => keys.includes(program.windowKey));
  if (!currentGroup.length) {
    await finishSession(settings, session, '監視時間帯を終了しました。', true);
    return;
  }
  settings.timed = currentGroup.some(program => program.timed);
  settings.label = currentGroup.map(program => program.label).join(' / ');
  const currentTab = await getTab(tab.id);
  if (!state || !urlMatchesTarget(state.url, settings.url) || !currentTab
      || !urlMatchesTarget(currentTab.pendingUrl || currentTab.url, settings.url)) {
    await setStatus('waiting-page', {
      message: 'ページが切り替わったため、次の番組確認を待っています。',
      tabId: tab.id,
      windowKey: schedule.windowKey
    });
    return;
  }
  if (revision !== autoProgramRevision) return;

  if (settings.timed || state.matched) {
    const wasActive = !!session.active;
    session = {
      ...session,
      active: true,
      missingPolls: 0,
      lastMatchedAt: Date.now(),
      lastDetection: state
    };
    await chrome.storage.local.set({
      autoProgramSession: session,
      captureEnabled: true
    });

    await openSessionCommentPanel(tab.id);

    await setStatus('recording', {
      message: wasActive
        ? `${settings.label} を記録中です。`
        : settings.timed ? `${settings.label} の指定時刻になりました。コメント記録を開始しました。`
          : `${settings.label} を検出しました。コメント記録を開始しました。`,
      tabId: tab.id,
      windowKey: schedule.windowKey,
      detection: settings.timed ? { ...state, timed: true } : state,
      startedAt: session.startedAt || Date.now()
    });
    if (!session.startedAt) {
      session.startedAt = Date.now();
      await chrome.storage.local.set({ autoProgramSession: session });
    }
    return;
  }

  if (session.active) {
    const missingPolls = Number(session.missingPolls || 0) + 1;
    session = { ...session, missingPolls, lastDetection: state };
    await chrome.storage.local.set({
      autoProgramSession: session,
      captureEnabled: true
    });
    // Reconnected or reloaded pages may have a closed panel even while capture stays active.
    // The page bridge leaves an already-open panel open and serializes duplicate requests.
    await openSessionCommentPanel(tab.id);
    await setStatus('recording-unconfirmed', {
      message: `番組名を一時的に確認できませんが、監視時間帯内なので ${settings.keyword} の記録を継続します。`,
      tabId: tab.id,
      windowKey: schedule.windowKey,
      detection: state,
      missingPolls,
      startedAt: session.startedAt || session.lastMatchedAt || Date.now()
    });
    return;
  }

  await chrome.storage.local.set({ captureEnabled: false });
  await setStatus('waiting-program', {
    message: `${settings.keyword} の開始を待っています。`,
    tabId: tab.id,
    windowKey: schedule.windowKey,
    detection: state
  });
}

async function inspectExistingAbema(keyword) {
  const tabs = await chrome.tabs.query({ url: 'https://abema.tv/*' });
  const tab = tabs.find((item) => item.active) || tabs[0];
  if (!tab?.id) {
    await setStatus('inspect-error', { message: 'ABEMAタブが見つかりません。' });
    return null;
  }
  try {
    const state = await waitForContent(tab.id, keyword, 2);
    await setStatus('inspect', {
      message: state.matched ? `「${keyword}」を検出しました。` : `「${keyword}」は現在の画面では検出されませんでした。`,
      tabId: tab.id,
      detection: state
    });
    return state;
  } catch (error) {
    await setStatus('inspect-error', {
      message: 'ABEMAタブを再読み込みしてから再試行してください。'
    });
    return null;
  }
}

async function setupAlarm() {
  if (!await chrome.alarms.get(ALARM_NAME)) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  (async () => {
    // Treat a missing capture flag as OFF at runtime, including during install.
    // On upgrade, migrate the old implicit-ON default so existing users keep
    // their previous recording preference without needing to opt in again.
    if (details?.reason === 'install' || details?.reason === 'update') {
      const { captureEnabled } = await chrome.storage.local.get('captureEnabled');
      if (typeof captureEnabled !== 'boolean') {
        await chrome.storage.local.set({
          captureEnabled: details.reason === 'update'
        });
      }
    }
    await setupAlarm();
    if (details?.reason === 'update' && details.previousVersion === '0.7.0') {
      await chrome.storage.local.remove('autoProgramLastCompletedWindowKey');
    }
    await tickAutoProgram();
  })().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarm();
  tickAutoProgram().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) tickAutoProgram().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.autoProgramSettings || changes.lastTransferCapturePreference)) {
    applyAutoProgramSettings({
      capturePreference: changes.lastTransferCapturePreference?.newValue,
      resetCompleted: !!changes.autoProgramSettings
    }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.source !== SOURCE) return;
  if (message.type === 'SET_CAPTURE_ENABLED') {
    setManualCapture(message.enabled).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }
  // The dashboard asks for learned-mute candidates; no mute is applied here (#34).
  if (message.type === 'PREVIEW_LEARNING_CANDIDATES') {
    ABEMALearningPreview.preview(message.moderation, { force: message.force === true }).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }
  if (message.type === 'RUN_LEARNING_ANALYSIS') {
    runLearningAnalysis(message.moderation, String(message.pageTitle || '')).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }
  if (message.type === 'APPEND_CAPTURED_COMMENTS') {
    appendCapturedComments(message.comments).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }
  if (['REVOKE_AUTO_MUTE', 'APPLY_AUTO_MUTE', 'SELECT_LEARNING_COMMENT', 'REMOVE_LEARNING_COMMENT'].includes(message.type)) {
    ABEMAModerationStore.apply(message).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }


  if (message.type === 'AUTO_PROGRAM_CHECK_NOW') {
    const keyword = String(message.keyword || '').trim();
    if (!keyword) {
      sendResponse({ ok: false, error: '番組名が空欄です。' });
      return false;
    }
    inspectExistingAbema(keyword)
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === 'AUTO_PROGRAM_TICK_NOW') {
    tickAutoProgram({ force: !!message.force })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === 'AUTO_PROGRAM_SETTINGS_SAVED') {
    applyAutoProgramSettings()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === 'AUTO_PROGRAM_STOP_NOW') {
    stopAutoProgram()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
});

setupAlarm();

// A single writer serializes learning-memory updates across tabs and dashboards.
// The memory keeps comments of muted users only, so only those are read (user index).
let learningMemoryQueue = Promise.resolve();
function refreshLearningMemory() {
  learningMemoryQueue = learningMemoryQueue.catch(() => {}).then(() => ABEMALearningMemoryStore.withLock(async store => {
    const d = await chrome.storage.local.get(['mutedUsers', 'learningAutoMutedUsers', 'moderationSettings']);
    const cfg = d.moderationSettings || {};
    const excluded = [...(d.learningAutoMutedUsers || []), ...(cfg.whitelistUsers || [])].map(String);
    const sources = (d.mutedUsers || []).map(String).filter(id => !excluded.includes(id));
    const comments = cfg.learningEnabled ? await ABEMACommentStore.getByUsers(sources) : [];
    const previous = await store.read();
    const memory = ABEMACommentLearning.updateMemory(previous, comments, d.mutedUsers, excluded, Date.now(), {developer: await ABEMACommentLearning.isDeveloper()});
    if (JSON.stringify(memory) !== JSON.stringify(previous)) await store.write(memory);
  }));
  learningMemoryQueue.catch(error => console.warn('[ABEMA] Learning memory save failed:', error));
  return learningMemoryQueue;
}
// Comment saves arrive every few seconds; coalesce memory rebuilds for those (#27),
// but react immediately to mute/settings/import changes and to restore/clear.
const refreshLearningMemorySoon = ABEMACommentTools.coalesce(refreshLearningMemory, { delayMs: 30000, maxWaitMs: 120000 });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const revision = changes[ABEMACommentStore.REVISION_KEY]?.newValue;
  if (['mutedUsers', 'learningAutoMutedUsers', 'moderationSettings', 'lastTransferImportAt', 'developerUnlock'].some(key => changes[key]) ||
      revision?.kind === 'reset') refreshLearningMemory();
  else if (revision) refreshLearningMemorySoon();
});
refreshLearningMemory();

// Learned-mute analysis used to run in every ABEMA tab on the whole stored history.
// Content scripts cannot read the extension's IndexedDB, and one run in the worker on
// the analysis window is cheaper than one per tab. Tabs ask; runs are single-flight.
let learningAnalysisRun = null, learningAnalysisAt = 0, learningAnalysisLast = null;
let limitVersion = 0, runningLimitVersion = 0;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.developerUnlock || changes.learningMemoryRevision)) { limitVersion++; learningAnalysisLast = null; }
});
// Candidates shown on the dashboard must follow mutes, exclusions, examples and limits.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ['mutedUsers', 'learningAutoMutedUsers', 'learningMemoryRevision', 'learningSelectedSamples',
    'developerUnlock', 'moderationSettings', 'lastTransferImportAt'].some(key => changes[key])) globalThis.ABEMALearningPreview?.invalidate();
});
const LEARNING_ANALYSIS_MIN_INTERVAL_MS = 10000;
function runLearningAnalysis(moderation, pageTitle) {
  if (learningAnalysisRun) {
    if (runningLimitVersion === limitVersion) return learningAnalysisRun;
    return learningAnalysisRun.catch(() => {}).then(() => runLearningAnalysis(moderation, pageTitle));
  }
  // Several tabs ask after their saves; one run per 10 s answers all of them.
  if (learningAnalysisLast && Date.now() - learningAnalysisAt < LEARNING_ANALYSIS_MIN_INTERVAL_MS) return Promise.resolve(learningAnalysisLast);
  runningLimitVersion = limitVersion;
  learningAnalysisRun = (async () => {
    const settings = moderation && typeof moderation === 'object' ? moderation : {};
    if (!settings.learningEnabled) return { ok: true, skipped: true };
    const [comments, data] = await Promise.all([
      ABEMACommentStore.getRecent(),
      ABEMALearningMemoryStore.withLock(async store => ({
        ...await chrome.storage.local.get(['mutedUsers', 'learningAutoMutedUsers', 'learningSelectedSamples']),
        developer: await ABEMACommentLearning.isDeveloper(),
        learningMemory: await store.read()
      }))
    ]);
    const learnedAuto = (data.learningAutoMutedUsers || []).map(String);
    const result = ABEMACommentLearning.analyze(comments, (data.mutedUsers || []).map(String), settings.whitelistUsers || [],
      { ...settings, developer: data.developer, learningMemory: data.learningMemory, learningSelectedSamples: data.learningSelectedSamples,
        learningTrainingExcludedUsers: learnedAuto });
    const learningStatus = {
      ready: !!result.ready, reason: result.reason || '',
      trainingUsers: result.trainingUsers || 0, normalUsers: result.normalUsers || 0,
      analyzedUsers: result.analyzedUsers || 0, candidateCount: result.candidates?.length || 0,
      mode: result.mode || 'muted-users', selectedSamples: result.selectedSamples || 0, updatedAt: Date.now()
    };
    let muted = 0;
    if (result.ready && settings.learningAutoMute) {
      const threshold = Math.max(Number(settings.learningCandidateThreshold || 0.25), Number(settings.learningAutoMuteThreshold || 0.40));
      const entries = (result.candidates || []).filter(candidate => candidate.score >= threshold).map(candidate => ({
        userId: candidate.userId, learned: true,
        reason: `学習型ミュート 類似度 ${(candidate.score * 100).toFixed(1)}%`,
        message: (candidate.sample || []).join(' / '), commentAt: Date.now(),
        pageTitle, patterns: candidate.patterns || [],
        ...(candidate.evidence ? { evidence: candidate.evidence, source: candidate.source } : {})
      }));
      if (entries.length) {
        const saved = await ABEMAModerationStore.apply({ source: SOURCE, type: 'APPLY_AUTO_MUTE', entries,
          trainingUserLimit: ABEMACommentLearning.limits(data.developer).trainingUsers });
        if (!saved?.ok) throw new Error(saved?.error || '学習型ミュートの保存に失敗しました');
        muted = saved.count || 0;
      }
    }
    if (runningLimitVersion !== limitVersion) return {ok:true, skipped:true};
    await chrome.storage.local.set({ learningStatus });
    if (runningLimitVersion !== limitVersion) return {ok:true, skipped:true};
    learningAnalysisAt = Date.now();
    return (learningAnalysisLast = { ok: true, ready: learningStatus.ready, candidates: learningStatus.candidateCount, muted });
  })();
  learningAnalysisRun.finally(() => { learningAnalysisRun = null; }).catch(() => {});
  return learningAnalysisRun;
}
