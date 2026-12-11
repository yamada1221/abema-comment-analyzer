(function (root) {
  'use strict';
  const FORMAT = 'abema-comment-analyzer-tag-merge';
  const tags = ABEMAUserTags;

  function parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        value.format !== FORMAT || value.version !== 1 ||
        !Object.hasOwn(value, 'tags') || Object.keys(value).some(key => !['format', 'version', 'tags'].includes(key))) {
      throw new Error('タグ一括追加ファイルの形式が正しくありません。format・version・tags を確認してください。');
    }
    return { format: FORMAT, version: 1, tags: tags.normalizeMap(value.tags) };
  }

  // Pure preview: preserve existing order and only append names that fit in the limit.
  function preview(value, existing, exclusions) {
    const input = parse(value);
    const current = tags.normalizeMap(existing);
    const excluded = ABEMAAutoUserTags.normalizeExclusions(exclusions);
    const next = new Map(Object.entries(current));
    const nextExcluded = new Map(Object.entries(excluded));
    const counts = new Map();
    const summary = { requestedUsers: Object.keys(input.tags).length, addedUsers: 0,
      addedTags: 0, existingTags: 0, clearedExclusions: 0, tagCounts: [], skipped: [] };
    const snapshot = [];
    for (const [uid, requested] of Object.entries(input.tags)) {
      const before = tags.get(current, uid), blocked = tags.get(excluded, uid);
      snapshot.push([uid, before, blocked]);
      const after = [...before], remainingExclusions = new Set(blocked), skipped = [];
      let added = 0;
      for (const name of requested) {
        if (after.includes(name)) summary.existingTags++;
        else if (after.length < tags.MAX_TAGS) {
          after.push(name); added++;
          counts.set(name, (counts.get(name) || 0) + 1);
        } else { skipped.push(name); continue; }
        // Explicit additions clear only the exclusions for names actually present.
        if (remainingExclusions.delete(name)) summary.clearedExclusions++;
      }
      if (added) { summary.addedUsers++; summary.addedTags += added; next.set(uid, tags.parse(after)); }
      if (remainingExclusions.size) nextExcluded.set(uid, [...remainingExclusions]);
      else nextExcluded.delete(uid);
      if (skipped.length) summary.skipped.push({ userId: uid, tags: skipped });
    }
    summary.tagCounts = [...counts].sort(([a], [b]) => a.localeCompare(b, 'ja')).map(([tag, count]) => ({ tag, count }));
    return { userTags: Object.fromEntries(next), autoTagExclusions: Object.fromEntries(nextExcluded),
      summary, changed: summary.addedTags > 0 || summary.clearedExclusions > 0,
      // Only the target users require confirmation again if they change before saving.
      snapshot: JSON.stringify(snapshot) };
  }

  root.ABEMATagMerge = { FORMAT, parse, preview };
})(globalThis);
