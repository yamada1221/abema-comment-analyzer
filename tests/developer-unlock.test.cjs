const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { webcrypto } = require('node:crypto');
const { unlockHash } = require('../scripts/developer_unlock_hash.cjs');

const PASSPHRASE = 'テスト用の長い合言葉 correct horse';
const source = fs.readFileSync(path.join(__dirname, '../learning-model.js'), 'utf8');
const PLACEHOLDER = "const DEVELOPER_UNLOCK_SHA256 = '';";

function load({ hash = unlockHash(PASSPHRASE), installType = 'normal', state = {} } = {}) {
  assert.ok(source.includes(PLACEHOLDER), 'the shipped code keeps the empty placeholder');
  const local = {
    async get(key) { return Object.hasOwn(state, key) ? { [key]: state[key] } : {}; },
    async set(values) { Object.assign(state, values); },
    async remove(key) { delete state[key]; }
  };
  const chrome = { storage: { local }, management: { getSelf: async () => ({ installType }) } };
  const ctx = vm.createContext({ chrome, crypto: webcrypto, TextEncoder });
  vm.runInContext(hash === null ? source : source.replace(PLACEHOLDER, `const DEVELOPER_UNLOCK_SHA256 = '${hash}';`), ctx);
  return { model: ctx.ABEMACommentLearning, state };
}

test('the right passphrase raises a store install to the developer limits without storing the passphrase', async () => {
  const { model, state } = load();
  assert.equal(await model.isDeveloper(), false);
  assert.deepEqual({ ...model.limits(await model.isDeveloper()) }, { selectedSamples: 200, trainingUsers: 200 });
  assert.deepEqual({ ...await model.unlockDeveloper('短い') }, { ok: false, reason: 'short' });
  assert.deepEqual({ ...await model.unlockDeveloper('まちがった長い合言葉 correct horse') }, { ok: false, reason: 'mismatch' });
  assert.equal(await model.isDeveloper(), false);
  assert.deepEqual({ ...await model.unlockDeveloper(PASSPHRASE) }, { ok: true });
  assert.match(state.developerUnlock, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(state).includes(PASSPHRASE), false);
  assert.notEqual(state.developerUnlock, unlockHash(PASSPHRASE), 'the stored token is not the value in the code');
  assert.equal(await model.isDeveloper(), true);
  assert.deepEqual({ ...model.limits(await model.isDeveloper()) }, { selectedSamples: 1000, trainingUsers: 1000 });
  await model.lockDeveloper();
  assert.equal(Object.hasOwn(state, 'developerUnlock'), false);
  assert.equal(await model.isDeveloper(), false);
});

test('a stored value cannot be guessed from the code or the old switch', async () => {
  const hash = unlockHash(PASSPHRASE);
  for (const developerUnlock of [hash, 'f'.repeat(64), 'paid', true, 1, PASSPHRASE, hash.toUpperCase()]) {
    const { model } = load({ state: { developerUnlock, entitlement: 'paid' } });
    assert.equal(await model.isDeveloper(), false, String(developerUnlock));
  }
});

test('with the empty placeholder the passphrase is disabled', async () => {
  const { model, state } = load({ hash: null });
  assert.equal(model.developerUnlockEnabled(), false);
  assert.deepEqual({ ...await model.unlockDeveloper(PASSPHRASE) }, { ok: false, reason: 'disabled' });
  assert.equal(Object.hasOwn(state, 'developerUnlock'), false);
  // Even a token that would match some hash is refused while the value is empty.
  const unlocked = load();
  await unlocked.model.unlockDeveloper(PASSPHRASE);
  assert.equal(await load({ hash: null, state: { ...unlocked.state } }).model.isDeveloper(), false);
  assert.equal(await load({ hash: null, installType: 'development' }).model.isDeveloper(), true);
});

test('the generator script prints the same value and refuses a short passphrase', () => {
  const script = path.join(__dirname, '../scripts/developer_unlock_hash.cjs');
  const ok = spawnSync(process.execPath, [script], { input: PASSPHRASE + '\n', encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), unlockHash(PASSPHRASE));
  assert.equal(ok.stdout.includes(PASSPHRASE), false);
  const short = spawnSync(process.execPath, [script], { input: 'short\n', encoding: 'utf8' });
  assert.equal(short.status, 1);
  assert.equal(short.stdout, '');
});
