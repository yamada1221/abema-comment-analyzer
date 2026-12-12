const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Comments live in the extension's IndexedDB since v0.13.4. These helpers read and
// write the key "comments" through ABEMACommentStore in an extension page or the
// service worker, and every other key through chrome.storage.local.
function readStorage(page, keys) {
  return page.evaluate(async keys => {
    const list = [].concat(keys);
    const data = await chrome.storage.local.get(list.filter(key => key !== 'comments' && key !== 'learningMemory'));
    if (list.includes('comments')) data.comments = await ABEMACommentStore.getAll();
    if (list.includes('learningMemory')) data.learningMemory = await ABEMALearningMemoryStore.read();
    return data;
  }, keys);
}

function writeStorage(page, values) {
  return page.evaluate(async values => {
    const { comments, ...rest } = values;
    if (comments) { await ABEMACommentStore.ready(); await ABEMACommentStore.replaceAll(comments); }
    if (Object.keys(rest).length) await chrome.storage.local.set(rest);
  }, values);
}

async function waitForStorage(page, keys, predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let state;
  do {
    state = await readStorage(page, keys);
    if (predicate(state)) return state;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Storage condition did not become true: ${JSON.stringify(state)}`);
}

module.exports = { waitForStorage, readStorage, writeStorage };
