(() => {
  const DEFAULTS = {
    learningMinComments: 5,
    learningMinMutedUsers: 3,
    learningMaxCommentsPerUser: 40,
    learningCandidateThreshold: 0.25,
    learningSelectedMatchThreshold: 0.70,
    learningAutoMuteThreshold: 0.40,
    learningNormalPenalty: 0.75
  };

  function normalizeMessage(message) {
    return String(message || '')
      .toLowerCase()
      .normalize('NFKC')
      .replace(/https?:\/\/\S+/g, 'url')
      .replace(/\d{3,}/g, '0')
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .replace(/(.)\1{4,}/g, '$1$1$1$1')
      .slice(0, 160);
  }

  function extractFeatures(message) {
    const text = normalizeMessage(message);
    const set = new Set();
    if (!text) return set;
    if (text.length <= 12) set.add('w:' + text);
    for (const size of [2, 3]) {
      if (text.length < size) continue;
      for (let i = 0; i <= text.length - size; i++) {
        set.add(size + ':' + text.slice(i, i + size));
      }
    }
    return set;
  }

  // Everyone gets the standard limits. The developer gets the larger ones on an unpacked
  // build ("Load unpacked", installType "development") or after the passphrase below.
  const STANDARD_LIMITS = Object.freeze({ selectedSamples: 200, trainingUsers: 200 });
  const DEVELOPER_LIMITS = Object.freeze({ selectedSamples: 1000, trainingUsers: 1000 });
  const PER_USER = 40;
  function limits(developer) {
    return developer === true ? DEVELOPER_LIMITS : STANDARD_LIMITS;
  }
  // Store installs can also reach the developer limits with a passphrase entered on the
  // dashboard. The passphrase is never stored or sent: PBKDF2 turns it into a token, the
  // token is kept in chrome.storage.local, and only SHA-256(token) is written here. A
  // stored token cannot be forged from this value, so a guessed storage flag no longer
  // works. Empty means the passphrase is disabled. Make the value with
  // `node scripts/developer_unlock_hash.cjs` and paste the 64 hex digits below.
  const DEVELOPER_UNLOCK_SHA256 = '';
  const DEVELOPER_UNLOCK_SALT = 'abema-comment-analyzer/developer-limit/v1';
  const DEVELOPER_UNLOCK_ITERATIONS = 600000;
  const DEVELOPER_UNLOCK_MIN_LENGTH = 16;
  const DEVELOPER_UNLOCK_KEY = 'developerUnlock';
  const HEX_256 = /^[0-9a-f]{64}$/;
  const toHex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
  const fromHex = hex => new Uint8Array(hex.match(/../g).map(h => parseInt(h, 16)));
  function developerUnlockEnabled() { return HEX_256.test(DEVELOPER_UNLOCK_SHA256); }
  async function developerUnlockTokenValid(token) {
    if (!developerUnlockEnabled() || typeof token !== 'string' || !HEX_256.test(token)) return false;
    try {
      return toHex(await globalThis.crypto.subtle.digest('SHA-256', fromHex(token))) === DEVELOPER_UNLOCK_SHA256;
    } catch (_) { return false; }
  }
  async function deriveDeveloperUnlockToken(passphrase) {
    const subtle = globalThis.crypto.subtle, encode = text => new TextEncoder().encode(text);
    const key = await subtle.importKey('raw', encode(passphrase), 'PBKDF2', false, ['deriveBits']);
    return toHex(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encode(DEVELOPER_UNLOCK_SALT),
      iterations: DEVELOPER_UNLOCK_ITERATIONS }, key, 256));
  }
  async function unlockDeveloper(passphrase) {
    if (!developerUnlockEnabled()) return { ok: false, reason: 'disabled' };
    if (typeof passphrase !== 'string' || [...passphrase].length < DEVELOPER_UNLOCK_MIN_LENGTH) return { ok: false, reason: 'short' };
    const token = await deriveDeveloperUnlockToken(passphrase);
    if (!await developerUnlockTokenValid(token)) return { ok: false, reason: 'mismatch' };
    await globalThis.chrome.storage.local.set({ [DEVELOPER_UNLOCK_KEY]: token });
    return { ok: true };
  }
  async function lockDeveloper() { await globalThis.chrome.storage.local.remove(DEVELOPER_UNLOCK_KEY); }
  async function isDeveloperUnlocked() {
    try {
      const stored = await globalThis.chrome?.storage?.local?.get?.(DEVELOPER_UNLOCK_KEY);
      return await developerUnlockTokenValid(stored?.[DEVELOPER_UNLOCK_KEY]);
    } catch (_) { return false; }
  }
  // True for the developer's unpacked build, or after the developer passphrase.
  async function isDeveloper() {
    return await isDeveloperInstall() || await isDeveloperUnlocked();
  }
  let developerInstallCheck = null;
  function isDeveloperInstall() {
    if (!developerInstallCheck) {
      developerInstallCheck = (async () => {
        try {
          const self = await globalThis.chrome?.management?.getSelf?.();
          return self?.installType === 'development';
        } catch (_) { return false; }
      })();
    }
    return developerInstallCheck;
  }
  const SELECTED_MATCH_THRESHOLD = 0.70;
  const SELECTED_MIN_MATCHES = 2;

  function selectedCommentKey(comment) {
    const userId = String(comment.userId || ''), id = String(comment.commentId || comment.id || '');
    // A re-observed historical post keeps its identity even when fallback timestamps change.
    return id ? JSON.stringify(['id', userId, id]) : JSON.stringify(['text', userId,
      Number(comment.createdAtMs || comment.observedAt || 0), normalizeMessage(comment.message)]);
  }

  // Explicit examples are independent of mute status and history retention.
  function normalizeSelectedSamples(value) {
    if (value === undefined) return { version: 1, samples: [] };
    if (!value || value.version !== 1 || !Array.isArray(value.samples) || value.samples.length > DEVELOPER_LIMITS.selectedSamples) {
      throw new Error('指定した学習コメントの保存形式が正しくありません。');
    }
    const samples = new Map();
    for (const c of value.samples) {
      if (!c || typeof c.userId !== 'string' || !c.userId.trim() || c.userId.length > 128 ||
          typeof c.message !== 'string' || !normalizeMessage(c.message) || c.message.length > 4096 ||
          typeof c.commentId !== 'string' || c.commentId.length > 512 ||
          !Number.isFinite(c.createdAtMs) || c.createdAtMs <= 0 ||
          !Number.isFinite(c.selectedAt) || c.selectedAt <= 0) {
        throw new Error('指定した学習コメントに不正なデータがあります。');
      }
      const sample = { userId: c.userId, commentId: c.commentId, message: c.message,
        createdAtMs: c.createdAtMs, selectedAt: c.selectedAt };
      sample.key = selectedCommentKey(sample);
      samples.set(sample.key, sample);
    }
    return { version: 1, samples: [...samples.values()] };
  }

  function activeSelectedSamples(value, developer) {
    const {samples} = normalizeSelectedSamples(value);
    return {version: 1, samples: samples.slice(0, limits(developer).selectedSamples)};
  }

  function addSelectedSample(value, comment, now = Date.now(), developer) {
    const current = normalizeSelectedSamples(value);
    const sample = normalizeSelectedSamples({ version: 1, samples: [{
      // Keep the same ID precedence as selectedCommentKey, including restored metadata.
      userId: String(comment?.userId || ''), commentId: String(comment?.commentId || comment?.id || ''),
      message: String(comment?.message || ''), createdAtMs: Number(comment?.createdAtMs || comment?.observedAt || 0),
      selectedAt: now
    }] }).samples[0];
    if (current.samples.some(c => c.key === sample.key)) return current;
    const limit = limits(developer).selectedSamples;
    if (current.samples.length >= limit) throw new Error(`学習コメントは${limit}件までです。不要な指定を解除してください。`);
    return { version: 1, samples: [...current.samples, sample] };
  }

  // Bounded, normalized samples; no raw page titles or full comment archive.
  function updateMemory(memory, comments, mutedUsers, excludedUsers = [], now = Date.now(), {developer, trainingOnly = false} = {}) {
    const limit = limits(developer).trainingUsers;
    const allowed = new Set((mutedUsers || []).map(String));
    for (const id of excludedUsers) allowed.delete(String(id));
    const grouped = new Map();
    function collect(c) {
      const userId = String(c?.userId || '');
      const time = Number(c?.createdAtMs || c?.observedAt || 0);
      const message = normalizeMessage(c?.message);
      if (!allowed.has(userId) || userId.length > 128 || !message ||
          !Number.isFinite(time) || time <= 0 || time > now || now - time > 180 * 86400000) return;
      if (!grouped.has(userId)) grouped.set(userId, new Map());
      // Re-reading the same comment must not refresh its age or increase its weight.
      grouped.get(userId).set(JSON.stringify([time, message]), { userId, message, createdAtMs: time });
    }
    function rankedGroups() {
      return [...grouped.values()].map(items => [...items.values()]
        .sort((a,b) => a.createdAtMs - b.createdAtMs || a.message.localeCompare(b.message)).slice(-PER_USER))
        .sort((a,b) => b[b.length-1].createdAtMs - a[a.length-1].createdAtMs);
    }
    if (Array.isArray(memory?.samples)) memory.samples.forEach(collect);
    let inactive = [];
    if (grouped.size > limit) {
      // A lower limit freezes overflow sources at their last stored samples. They
      // still follow the usual expiry, unmute and exclusion rules above.
      const saved = rankedGroups().slice(0, DEVELOPER_LIMITS.trainingUsers);
      inactive = saved.slice(limit);
      allowed.clear();
      for (const list of saved.slice(0, limit)) allowed.add(list[0].userId);
      for (const id of grouped.keys()) if (!allowed.has(id)) grouped.delete(id);
    }
    if (Array.isArray(comments)) comments.forEach(collect);
    const active = rankedGroups().slice(0, limit);
    return { version: 1, samples: (trainingOnly ? active : active.concat(inactive)).flat() };
  }

  function buildProfiles(comments, maxCommentsPerUser) {
    const grouped = new Map();
    for (const comment of comments || []) {
      const userId = String(comment?.userId || '');
      if (!userId) continue;
      if (!grouped.has(userId)) grouped.set(userId, []);
      grouped.get(userId).push(comment);
    }

    const profiles = new Map();
    for (const [userId, list] of grouped) {
      list.sort((a, b) => Number(a.createdAtMs || a.observedAt || 0) - Number(b.createdAtMs || b.observedAt || 0));
      const recent = list.slice(-maxCommentsPerUser);
      const counts = new Map();
      for (const comment of recent) {
        const features = extractFeatures(comment.message);
        for (const feature of features) counts.set(feature, (counts.get(feature) || 0) + 1);
      }
      profiles.set(userId, {
        userId,
        commentCount: recent.length,
        updatedAt: Number(recent[recent.length - 1]?.createdAtMs || recent[recent.length - 1]?.observedAt || 0),
        counts,
        recent,
        sample: recent.slice(-3).map((c) => String(c.message || ''))
      });
    }
    return profiles;
  }

  function buildIdf(profiles) {
    const df = new Map();
    for (const profile of profiles.values()) {
      for (const feature of profile.counts.keys()) df.set(feature, (df.get(feature) || 0) + 1);
    }
    const n = Math.max(1, profiles.size);
    const idf = new Map();
    for (const [feature, count] of df) idf.set(feature, Math.log((n + 1) / (count + 1)) + 1);
    return idf;
  }

  function normalizedVector(profile, idf) {
    const vector = new Map();
    let normSq = 0;
    for (const [feature, count] of profile.counts) {
      const value = (1 + Math.log(count)) * (idf.get(feature) || 1);
      vector.set(feature, value);
      normSq += value * value;
    }
    const norm = Math.sqrt(normSq) || 1;
    for (const [feature, value] of vector) vector.set(feature, value / norm);
    return vector;
  }

  function centroid(ids, profiles, idf, now = null) {
    const result = new Map();
    let used = 0;
    for (const userId of ids) {
      const profile = profiles.get(userId);
      if (!profile) continue;
      const vector = normalizedVector(profile, idf);
      for (const [feature, value] of vector) result.set(feature, (result.get(feature) || 0) + value * (now === null ? 1 : Math.pow(0.5, Math.max(0, now - profile.updatedAt) / (30 * 86400000))));
      used++;
    }
    if (!used) return { vector: result, used: 0 };
    for (const [feature, value] of result) result.set(feature, value / used);
    return { vector: result, used };
  }

  function normalizeVector(vector) {
    let normSq = 0;
    for (const value of vector.values()) normSq += value * value;
    const norm = Math.sqrt(normSq) || 1;
    const out = new Map();
    for (const [feature, value] of vector) {
      if (value > 0) out.set(feature, value / norm);
    }
    return out;
  }

  function prettyFeature(feature) {
    const pos = feature.indexOf(':');
    return pos >= 0 ? feature.slice(pos + 1) : feature;
  }

  function scoreProfile(profile, model) {
    const vector = normalizedVector(profile, model.idf);
    let dot = 0;
    const matches = [];
    for (const [feature, value] of vector) {
      const modelValue = model.vector.get(feature) || 0;
      if (!modelValue) continue;
      const contribution = value * modelValue;
      dot += contribution;
      matches.push([feature, contribution]);
    }
    matches.sort((a, b) => b[1] - a[1]);
    const patterns = [];
    for (const [feature] of matches) {
      const text = prettyFeature(feature);
      if (!text || patterns.includes(text)) continue;
      patterns.push(text);
      if (patterns.length >= 6) break;
    }
    return {
      score: Math.max(0, Math.min(1, dot)),
      patterns
    };
  }

  function analyzeSelected(profiles, selected, muted, whitelist, settings) {
    const minComments = Math.max(2, Number(settings.learningMinComments) || 5);
    const normalIds = [...profiles.keys()].filter(id => !muted.has(id) && !whitelist.has(id) && profiles.get(id).commentCount >= minComments);
    const idf = buildIdf(profiles);
    const ordinary = centroid(normalIds, profiles, idf).vector;
    const penalty = Math.max(0, Math.min(1.5, Number(settings.learningNormalPenalty) || 0.75));
    const matchThreshold = Math.max(0.10, Math.min(1,
      Number(settings.learningSelectedMatchThreshold) || SELECTED_MATCH_THRESHOLD));
    const selectedKeys = new Set(selected.samples.map(c => c.key));
    const templates = selected.samples.map(sample => {
      const counts = new Map([...extractFeatures(sample.message)].map(f => [f, 1]));
      const positive = normalizedVector({ counts }, idf);
      const discriminant = new Map();
      for (const [f, v] of positive) {
        const distinctive = v - penalty * (ordinary.get(f) || 0);
        if (distinctive > 0) discriminant.set(f, distinctive);
      }
      return { sample, idf, vector: normalizeVector(discriminant) };
    });
    // Compare each post with each selected example, without averaging unrelated examples.
    // The inverted index shares work across examples and keeps large selections bounded.
    const index = new Map();
    templates.forEach((template, i) => {
      for (const [feature, value] of template.vector) {
        if (!index.has(feature)) index.set(feature, []);
        index.get(feature).push([i, value]);
      }
    });
    const candidates = [];
    const threshold = Math.max(0, Math.min(1, Number(settings.learningCandidateThreshold) || 0.25));
    for (const userId of normalIds) {
      const profile = profiles.get(userId);
      const seen = new Set(), evidence = [];
      for (const comment of profile.recent) {
        const key = selectedCommentKey(comment);
        if (seen.has(key) || selectedKeys.has(key)) continue;
        seen.add(key);
        const counts = new Map([...extractFeatures(comment.message)].map(f => [f, 1]));
        const vector = normalizedVector({ counts }, idf), scores = new Map();
        for (const [feature, value] of vector) {
          for (const [i, modelValue] of index.get(feature) || []) scores.set(i, (scores.get(i) || 0) + value * modelValue);
        }
        let best = -1, score = 0;
        for (const [i, dot] of scores) if (dot > score) { best = i; score = Math.min(1, dot); }
        if (best < 0 || score < matchThreshold) continue;
        const template = templates[best];
        evidence.push({ message: String(comment.message || ''), createdAtMs: Number(comment.createdAtMs || comment.observedAt),
          sourceUserId: template.sample.userId, sourceMessage: template.sample.message, sourceCommentKey: template.sample.key, score,
          patterns: scoreProfile({ counts }, template).patterns });
      }
      if (evidence.length < SELECTED_MIN_MATCHES) continue;
      const score = evidence.reduce((sum, item) => sum + item.score, 0) / evidence.length;
      if (score < threshold) continue;
      evidence.sort((a,b) => b.score - a.score);
      candidates.push({ userId, score, commentCount: profile.commentCount, matchedCommentCount: evidence.length,
        source: 'selected-comments', patterns: [...new Set(evidence.flatMap(e => e.patterns))].slice(0,6),
        sample: evidence.slice(0,3).map(e => e.message), evidence: evidence.slice(0,3) });
    }
    candidates.sort((a,b) => b.score - a.score || b.matchedCommentCount - a.matchedCommentCount);
    return { ready: true, reason: '', mode: 'selected-comments', trainingUsers: new Set(selected.samples.map(c => c.userId)).size,
      selectedSamples: selected.samples.length, normalUsers: normalIds.length, analyzedUsers: profiles.size,
      featureCount: index.size, candidates: candidates.slice(0,100) };
  }

  function analyze(comments, mutedUsers, whitelistUsers, options = {}) {
    const settings = { ...DEFAULTS, ...options };
    const currentProfiles = buildProfiles(comments, Math.min(PER_USER, Math.max(5, Number(settings.learningMaxCommentsPerUser) || PER_USER)));
    const muted = new Set((mutedUsers || []).map(String));
    const trainingExcluded = new Set((settings.learningTrainingExcludedUsers || []).map(String));
    const whitelist = new Set((whitelistUsers || []).map(String));
    const selected = activeSelectedSamples(settings.learningSelectedSamples, settings.developer);
    if (selected.samples.length) return analyzeSelected(currentProfiles, selected, muted, whitelist, settings);
    const now = Number(options.now) || Date.now();
    const memory = updateMemory(options.learningMemory, comments, [...muted], [...trainingExcluded, ...whitelist], now,
      {developer: settings.developer, trainingOnly: true});
    const profiles = new Map(currentProfiles);
    for (const id of muted) profiles.delete(id);
    for (const [id, profile] of buildProfiles(memory.samples, 40)) profiles.set(id, profile);
    const minComments = Math.max(2, Number(settings.learningMinComments) || 5);
    const minMutedUsers = Math.max(1, Number(settings.learningMinMutedUsers) || 3);

    const trainingIds = [...muted].filter((id) => !trainingExcluded.has(id) && !whitelist.has(id) && (profiles.get(id)?.commentCount || 0) >= minComments);
    if (trainingIds.length < minMutedUsers) {
      return {
        ready: false,
        reason: `学習に使えるミュート済みユーザーが ${trainingIds.length} 人です。最低 ${minMutedUsers} 人必要です。`,
        trainingUsers: trainingIds.length,
        analyzedUsers: profiles.size,
        candidates: []
      };
    }

    const normalIds = [...profiles.keys()].filter((id) =>
      !muted.has(id) &&
      !whitelist.has(id) &&
      (profiles.get(id)?.commentCount || 0) >= minComments
    );

    const idf = buildIdf(profiles);
    const mutedCentroid = centroid(trainingIds, profiles, idf, now);
    const normalCentroid = centroid(normalIds, profiles, idf);
    const penalty = Math.max(0, Math.min(1.5, Number(settings.learningNormalPenalty) || 0.75));
    const discriminant = new Map();

    for (const [feature, value] of mutedCentroid.vector) {
      const normalValue = normalCentroid.vector.get(feature) || 0;
      const distinctive = value - penalty * normalValue;
      if (distinctive > 0) discriminant.set(feature, distinctive);
    }

    const model = { idf, vector: normalizeVector(discriminant) };
    if (!model.vector.size) {
      return {
        ready: false,
        reason: 'ミュート済みユーザーに固有のコメント傾向をまだ抽出できません。',
        trainingUsers: trainingIds.length,
        analyzedUsers: profiles.size,
        candidates: []
      };
    }

    const threshold = Math.max(0, Math.min(1, Number(settings.learningCandidateThreshold) || 0.25));
    const candidates = [];
    for (const userId of normalIds) {
      const profile = profiles.get(userId);
      const result = scoreProfile(profile, model);
      if (result.score < threshold) continue;
      candidates.push({
        userId,
        score: result.score,
        commentCount: profile.commentCount,
        patterns: result.patterns,
        sample: profile.sample
      });
    }
    candidates.sort((a, b) => b.score - a.score || b.commentCount - a.commentCount);

    return {
      ready: true,
      reason: '',
      trainingUsers: trainingIds.length,
      normalUsers: normalIds.length,
      analyzedUsers: profiles.size,
      featureCount: model.vector.size,
      candidates: candidates.slice(0, 100)
    };
  }

  globalThis.ABEMACommentLearning = { analyze, normalizeMessage, updateMemory,
    selectedCommentKey, normalizeSelectedSamples, activeSelectedSamples, addSelectedSample, limits, isDeveloperInstall, isDeveloperUnlocked, isDeveloper,
    unlockDeveloper, lockDeveloper, developerUnlockEnabled, DEVELOPER_UNLOCK_KEY, DEVELOPER_UNLOCK_MIN_LENGTH, PER_USER,
    MAX_LIMITS: DEVELOPER_LIMITS,
    SELECTED_MATCH_THRESHOLD, SELECTED_MIN_MATCHES };
})();
