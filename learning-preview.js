// Learned-mute candidates for the dashboard (#34).
//
// The dashboard used to run the learning analysis itself, which made it read the last
// 30 days of comments even when it showed one hour. The service worker now computes the
// candidates on the analysis window (last 30 days, newest 100,000) and returns the top
// ones, without applying any mute. The dashboard reads only the period it shows.
(function (root) {
  'use strict';

  const CANDIDATE_LIMIT = 50;

  function slim(candidate) {
    return {
      userId: candidate.userId, score: candidate.score, commentCount: candidate.commentCount,
      patterns: candidate.patterns || [],
      ...(candidate.evidence ? { evidence: candidate.evidence, matchedCommentCount: candidate.matchedCommentCount } : {})
    };
  }

  async function compute(settings) {
    const cfg = settings && typeof settings === 'object' ? settings : {};
    if (!cfg.learningEnabled) return { ok: true, ready: false, disabled: true, candidates: [], candidateCount: 0 };
    // Settings and the learning memory snapshot are read at one point under the
    // learning lock (#37), like the service worker's own analysis.
    const [comments, data] = await Promise.all([
      root.ABEMACommentStore.getRecent(),
      root.ABEMALearningMemoryStore.withLock(async store => ({
        ...await chrome.storage.local.get(['mutedUsers', 'learningAutoMutedUsers', 'learningSelectedSamples']),
        developer: await root.ABEMACommentLearning.isDeveloperInstall(),
        learningMemory: await store.read()
      }))
    ]);
    const result = root.ABEMACommentLearning.analyze(comments, (data.mutedUsers || []).map(String), cfg.whitelistUsers || [],
      { ...cfg, developer: data.developer, learningMemory: data.learningMemory,
        learningSelectedSamples: data.learningSelectedSamples,
        learningTrainingExcludedUsers: (data.learningAutoMutedUsers || []).map(String) });
    const candidates = result.candidates || [];
    return {
      ok: true, ready: !!result.ready, reason: result.reason || '', mode: result.mode || 'muted-users',
      selectedSamples: result.selectedSamples || 0, trainingUsers: result.trainingUsers || 0,
      normalUsers: result.normalUsers || 0, candidateCount: candidates.length,
      candidates: candidates.slice(0, CANDIDATE_LIMIT).map(slim)
    };
  }

  // One computation at a time; identical settings within 10 s reuse the last answer.
  const MIN_INTERVAL_MS = 10000;
  let generation = 0, runningGeneration = 0;
  let running = null, runningKey = '', lastKey = '', lastAt = 0, last = null;
  function preview(settings, { force = false } = {}) {
    const key = JSON.stringify(settings || {});
    if (running && runningKey === key && runningGeneration === generation) return running;
    if (!force && last && lastKey === key && Date.now() - lastAt < MIN_INTERVAL_MS) return Promise.resolve(last);
    const version = generation;
    const run = (running || Promise.resolve()).catch(() => {}).then(() => compute(settings));
    running = run; runningKey = key; runningGeneration = version;
    run.then(result => {
      if (version === generation && running === run) {
        last = result; lastKey = key; lastAt = Date.now();
      }
    }, () => {}).finally(() => { if (running === run) running = null; });
    return run;
  }
  function invalidate() { generation++; last = null; }

  root.ABEMALearningPreview = { compute, preview, invalidate, CANDIDATE_LIMIT };
})(globalThis);
