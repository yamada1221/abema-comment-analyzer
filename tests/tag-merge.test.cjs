const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ctx = vm.createContext({ setTimeout, clearTimeout });
for (const file of ['user-tags.js', 'comment-tools.js', 'auto-user-tags.js', 'tag-merge.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ctx);
}
const merge = ctx.ABEMATagMerge;
const payload = tags => ({ format: merge.FORMAT, version: 1, tags });
const plain = value => JSON.parse(JSON.stringify(value));

test('tag merge preserves existing tags and users, deduplicates normalized names, and never mutates inputs', () => {
  const existing = { a: ['keep', '重複'], untouched: ['other'] };
  const input = payload({ a: ['重複', 'new', 'new', ' e\u0301 '], unknown: ['new'] });
  const before = JSON.stringify({ existing, input });
  const result = merge.preview(input, existing, {});
  assert.deepEqual(plain(result.userTags), { a: ['keep', '重複', 'new', 'é'], untouched: ['other'], unknown: ['new'] });
  assert.equal(result.summary.addedUsers, 2);
  assert.equal(result.summary.addedTags, 3);
  assert.equal(result.summary.existingTags, 1);
  assert.deepEqual(plain(result.summary.tagCounts), [{ tag: 'é', count: 1 }, { tag: 'new', count: 2 }]);
  assert.equal(JSON.stringify({ existing, input }), before);
  const repeat = merge.preview(input, result.userTags, result.autoTagExclusions);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.summary.addedTags, 0);
});

test('tag merge fills available slots in file order and reports every omitted user and tag', () => {
  const names = Array.from({ length: 11 }, (_, i) => `tag${i}`);
  const result = merge.preview(payload({ a: ['first', 'second'], full: ['new'] }),
    { a: names, full: [...names, 'last'] }, { a: ['first', 'second'], full: ['new'] });
  assert.deepEqual(plain(result.userTags.a), [...names, 'first']);
  assert.equal(result.userTags.full.length, 12);
  assert.deepEqual(plain(result.summary.skipped), [{ userId: 'a', tags: ['second'] }, { userId: 'full', tags: ['new'] }]);
  assert.deepEqual(plain(result.autoTagExclusions), { a: ['second'], full: ['new'] });
});

test('explicit imported names clear only their exclusions, including already present names', () => {
  const result = merge.preview(payload({ a: ['new', 'already'] }), { a: ['already'] },
    { a: ['new', 'already', 'other'], untouched: ['keep'] });
  assert.deepEqual(plain(result.autoTagExclusions), { a: ['other'], untouched: ['keep'] });
  assert.equal(result.summary.clearedExclusions, 2);
  const exclusionsOnly = merge.preview(payload({ a: ['already'] }), { a: ['already'] }, { a: ['already'] });
  assert.equal(exclusionsOnly.changed, true);
  assert.equal(exclusionsOnly.summary.addedTags, 0);
  assert.deepEqual(plain(exclusionsOnly.autoTagExclusions), {});
});

test('invalid envelopes, IDs and tag values are rejected before a merge', () => {
  for (const input of [null, [], {}, { ...payload({}), version: 2 }, { ...payload({}), version: '1' },
    { ...payload({}), format: 'abema-comment-analyzer-transfer' }, { ...payload({}), remove: {} },
    { format: merge.FORMAT, version: 1 }, payload(null), payload([]), payload({ ' a ': ['tag'] }),
    payload({ ['x'.repeat(201)]: ['tag'] }), payload({ a: 'tag' }), payload({ a: [123] }),
    payload({ a: ['x'.repeat(33)] }), payload({ a: ['has,comma'] }),
    payload({ a: Array.from({ length: 13 }, (_, i) => `tag${i}`) })]) {
    assert.throws(() => merge.preview(input, {}, {}), undefined, JSON.stringify(input));
  }
});

test('prototype-like IDs and tag names remain ordinary data', () => {
  const result = merge.preview(payload(JSON.parse('{"__proto__":["__proto__"],"constructor":["prototype"]}')), {}, {});
  assert.deepEqual(plain(result.userTags), JSON.parse('{"__proto__":["__proto__"],"constructor":["prototype"]}'));
  assert.equal(result.summary.addedUsers, 2);
  assert.equal(Object.prototype.polluted, undefined);
});

test('target snapshots detect target changes but permit unrelated concurrent edits', () => {
  const input = payload({ a: ['new'] });
  const first = merge.preview(input, { a: ['keep'] }, {});
  assert.equal(merge.preview(input, { a: ['keep'], b: ['other'] }, {}).snapshot, first.snapshot);
  assert.notEqual(merge.preview(input, { a: ['changed'] }, {}).snapshot, first.snapshot);
  assert.notEqual(merge.preview(input, { a: ['keep'] }, { a: ['new'] }).snapshot, first.snapshot);
});

test('an empty file plan changes nothing and invalid stored data is not overwritten', () => {
  assert.equal(merge.preview(payload({ a: [] }), { a: ['keep'] }, {}).changed, false);
  assert.throws(() => merge.preview(payload({ a: ['new'] }), { a: [123] }, {}));
  assert.throws(() => merge.preview(payload({ a: ['new'] }), {}, { a: 'bad' }));
});
