let fixedHistoryAnchor = null;
let autoTagSettings, userLimit = 200, detailLimit = 500;
let learningMemory = null;
let developer = false;
let learningSelectedSamples = { version: 1, samples: [] };
let learningSampleBusy = false;
const MAX_WINDOW_MINUTES=30*24*60; let storedComments=[],comments=[],mutedUsers=[],learningAutoMutedUsers=[],selected=null,windowMinutes=60,allHistoryMode=false,historyTargetTabId=null,learningResult=null,learningLastRun=0;
const DEFAULT_MODERATION={enabled:false,emojiEnabled:false,emojiCount:3,emojiWindowSec:120,rateEnabled:true,rateCount:8,rateWindowSec:30,duplicateEnabled:true,duplicateCount:3,duplicateWindowSec:60,ngEnabled:true,ngWords:[],whitelistUsers:[],learningEnabled:false,learningMinComments:5,learningMinMutedUsers:3,learningMaxCommentsPerUser:40,learningCandidateThreshold:0.25,learningSelectedMatchThreshold:0.70,learningAutoMute:false,learningAutoMuteThreshold:0.40,learningNormalPenalty:0.75};
const DEFAULT_AUTO_PROGRAM=ABEMAAutoPrograms.DEFAULTS;
const STORAGE_SCHEMA_VERSION=ABEMACommentStore.STORAGE_SCHEMA_VERSION;
// The transfer file format did not change when comments moved to IndexedDB (v7), so
// files keep v6 and stay readable by v0.13.3 for a rollback.
const TRANSFER_SCHEMA_VERSION=6;
const TRANSFER_FORMAT='abema-comment-analyzer-transfer';
const TRANSFER_KEYS=['comments','mutedUsers','learningAutoMutedUsers','analysisWindowMinutes','moderationSettings','autoMuteLog','captureEnabled','lastCommentAt','autoProgramSettings','userTags','learningMemory','learningSelectedSamples','autoTagSettings','autoTagExclusions'];
const $=id=>document.getElementById(id);
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function commentTime(c){return Number(c.createdAtMs||c.observedAt||0);}
// A comment without a time is not shown as 1970-01-01.
function commentTimeLabel(c){const t=commentTime(c);return t>0?new Date(t).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}):'時刻不明';}
function analysisAnchor(){return fixedHistoryAnchor ?? (storeBounds.newest||Date.now());}
// "保存分すべて" (#48): from the oldest saved comment to the newest one.
function analysisSpanMs(){return allHistoryMode?Math.max(60000,(storeBounds.newest||0)-(storeBounds.oldest||storeBounds.newest||0)):windowMinutes*60000;}
function analysisSpanLabel(){if(!allHistoryMode)return`直近${formatDuration(windowMinutes)}`;const ms=analysisSpanMs();return`保存分すべて（${ms>=86400000?`約${Math.round(ms/86400000)}日`:formatDuration(Math.max(1,Math.ceil(ms/60000)))}）`;}
function formatDuration(minutes){if(minutes>=1440&&minutes%1440===0)return`${minutes/1440}日`;if(minutes<60)return`${minutes}分`;if(minutes%60===0)return`${minutes/60}時間`;return`${Math.floor(minutes/60)}時間${minutes%60}分`;}
function currentWindowFromControls(){const value=Math.max(1,Number($('windowValue').value)||1);const unit=Number($('windowUnit').value)||1;return Math.min(MAX_WINDOW_MINUTES,Math.round(value*unit));}
function syncControlsFromMinutes(minutes){if(minutes>=1440&&minutes%1440===0){$('windowValue').value=minutes/1440;$('windowUnit').value='1440';}else if(minutes>=60&&minutes%60===0){$('windowValue').value=minutes/60;$('windowUnit').value='60';}else{$('windowValue').value=minutes;$('windowUnit').value='1';}}
function lines(v){return String(v||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);}
function renderAutoProgramSettings(settings) {
  const s={...DEFAULT_AUTO_PROGRAM,...(settings||{})};
  $('autoProgramEnabled').checked=!!s.enabled;
  $('autoProgramPrimaryEnabled').checked=!!s.primaryEnabled;
  $('autoProgramKeyword').value=s.keyword||'';
  $('autoProgramUrl').value=s.url||DEFAULT_AUTO_PROGRAM.url;
  $('autoProgramStart').value=s.startTime||'00:00';
  $('autoProgramEnd').value=s.endTime||'02:00';
  $('autoProgramCloseTab').checked=s.closeOwnedTab!==false;
  $('autoProgramOpenActive').checked=!!s.openActive;
  for (const [prefix, key] of [['News','news'], ['Cnn','cnn']]) {
    $(`autoProgram${prefix}Enabled`).checked=!!s[`${key}Enabled`];
    $(`autoProgram${prefix}Start`).value=s[`${key}StartTime`];
    $(`autoProgram${prefix}End`).value=s[`${key}EndTime`];
  }
  const days=new Set((s.days||[]).map(Number));
  document.querySelectorAll('.autoProgramDay').forEach(cb=>cb.checked=days.has(Number(cb.value)));
}
function renderAutoProgramStatus(status){const el=$('autoProgramStatus'),detail=$('autoProgramDetection');if(!status){el.textContent='未実行です。有効にして設定を保存するとバックグラウンド監視を開始します。';detail.textContent='';return;}const when=status.updatedAt?new Date(status.updatedAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}):'';el.textContent=`${status.message||status.status||''}${when?' / '+when:''}`;const d=status.detection;if(!d){detail.textContent='';return;}if(d.timed){detail.textContent='指定時刻で記録中（番組名の一致は不要です）';return;}const samples=(d.samples||[]).slice(0,4).map(x=>x.text).filter(Boolean);detail.textContent=`番組名判定: ${d.matched?'一致':'不一致'} / score ${d.score??0}${d.pageTitle?' / '+d.pageTitle:''}${samples.length?' / 検出候補: '+samples.join(' ｜ '):''}`;}

function renderModerationSettings(settings){const s={...DEFAULT_MODERATION,...(settings||{})};$('modEnabled').checked=!!s.enabled;$('emojiEnabled').checked=!!s.emojiEnabled;$('emojiCount').value=s.emojiCount;$('emojiWindowSec').value=s.emojiWindowSec;$('rateEnabled').checked=!!s.rateEnabled;$('rateCount').value=s.rateCount;$('rateWindowSec').value=s.rateWindowSec;$('duplicateEnabled').checked=!!s.duplicateEnabled;$('duplicateCount').value=s.duplicateCount;$('duplicateWindowSec').value=s.duplicateWindowSec;$('ngEnabled').checked=!!s.ngEnabled;$('ngWords').value=(s.ngWords||[]).join('\n');$('whitelistUsers').value=(s.whitelistUsers||[]).join('\n');$('learningEnabled').checked=!!s.learningEnabled;$('learningMinComments').value=s.learningMinComments;$('learningMinMutedUsers').value=s.learningMinMutedUsers;$('learningCandidateThreshold').value=Math.round(Number(s.learningCandidateThreshold||0.25)*100);$('learningSelectedMatchThreshold').value=Math.round(Number(s.learningSelectedMatchThreshold||0.70)*100);$('learningAutoMute').checked=!!s.learningAutoMute;$('learningAutoMuteThreshold').value=Math.round(Number(s.learningAutoMuteThreshold||0.40)*100);}
let muteLogItems = [], revokeBusy = false;
const selectedMuteUsers = new Set();
function visibleMuteLog() {
  const reason = $('muteLogReason').value, date = $('muteLogDate').value;
  return muteLogItems.filter(x => (!reason || String(x.reason).startsWith(reason)) &&
    (!date || (Number.isFinite(Number(x.mutedAt)) && new Date(Number(x.mutedAt) + 9*3600000).toISOString().slice(0,10) === date)));
}
function renderAutoMuteLog(log) {
  muteLogItems = Array.isArray(log) ? [...log].reverse() : [];
  const items = visibleMuteLog();
  const eligible = new Set(items.filter(x=>!x.revokedAt).map(x=>String(x.userId)));
  for (const uid of selectedMuteUsers) if (!eligible.has(uid)) selectedMuteUsers.delete(uid);
  $('autoMuteLog').innerHTML = items.length ? items.map(x => {
    const uid=String(x.userId);
    return `<div class="mute-log-item"><div class="actions"><b>${escapeHtml(uid)}</b> — ${escapeHtml(x.reason)} ${x.revokedAt ? '<span>取り消し済み</span>' : `<label><input type="checkbox" data-mute-select="${escapeHtml(uid)}" ${selectedMuteUsers.has(uid)?'checked':''} ${revokeBusy?'disabled':''}>選択</label><button type="button" data-revoke-mute="${escapeHtml(uid)}" ${revokeBusy?'disabled':''}>このユーザーの判定を取り消す</button>`}</div><span class="muted-text">${escapeHtml(new Date(x.mutedAt||Date.now()).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}))} / ${escapeHtml(x.message||'')}</span></div>`;
  }).join('') : '条件に一致する自動ミュート履歴はありません。';
  document.querySelectorAll('[data-mute-select]').forEach(el=>el.onchange=()=>{
    if(el.checked)selectedMuteUsers.add(el.dataset.muteSelect);else selectedMuteUsers.delete(el.dataset.muteSelect);
    const uid=el.dataset.muteSelect;renderAutoMuteLog([...muteLogItems].reverse());
    [...document.querySelectorAll('[data-mute-select]')].find(input=>input.dataset.muteSelect===uid)?.focus({preventScroll:true});
  });
  document.querySelectorAll('[data-revoke-mute]').forEach(el=>el.onclick=()=>revokeAutoMutes([el.dataset.revokeMute]));
  $('revokeSelectedMutes').disabled = revokeBusy || !selectedMuteUsers.size;
  $('selectMuteLog').disabled = revokeBusy || !eligible.size;
}
async function revokeAutoMutes(ids) {
  if(revokeBusy || !ids.length)return;
  const targets=[...new Set(ids)];
  if(!confirm(`${targets.length}人の自動判定を取り消します。対象ユーザーのミュート（手動分を含む）を解除し、自動保存した学習元を削除して自動判定から除外します。続けますか？`))return;
  revokeBusy=true;renderAutoMuteLog([...muteLogItems].reverse());
  try {
    const result=await chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'REVOKE_AUTO_MUTE',userIds:targets});
    if(!result?.ok)throw new Error(result?.error||'拡張機能を再読み込みしてください。');
    selectedMuteUsers.clear();learningLastRun=0;
    $('revokeMuteStatus').textContent=`${result.count}人の判定を取り消し、自動判定から除外しました。再び自動判定する場合は除外リストから外してください。`;
    await load(true);
  } catch(error) { $('revokeMuteStatus').textContent=`取り消しに失敗しました: ${error.message||error}`; }
  finally {revokeBusy=false;renderAutoMuteLog([...muteLogItems].reverse());}
}
$('muteLogReason').onchange=$('muteLogDate').onchange=()=>renderAutoMuteLog([...muteLogItems].reverse());
$('selectMuteLog').onclick=()=>{visibleMuteLog().filter(x=>!x.revokedAt).forEach(x=>selectedMuteUsers.add(String(x.userId)));renderAutoMuteLog([...muteLogItems].reverse());};
$('revokeSelectedMutes').onclick=()=>revokeAutoMutes([...selectedMuteUsers]);

function setTransferStatus(message,isError=false){const el=$('transferStatus');el.textContent=message;el.style.color=isError?'#f99':'#aaa';}
async function renderDeveloperLimit() {
  const install = await ABEMACommentLearning.isDeveloperInstall();
  const unlocked = !install && await ABEMACommentLearning.isDeveloperUnlocked();
  $('developerLimitState').textContent = install ? '未パッケージで読み込んでいるため、上限は1000です。' :
    unlocked ? '合言葉で上限を1000にしています。' : '';
  $('developerLock').disabled = !unlocked;
  // Hidden in builds without a passphrase hash, unless something is unlocked to undo.
  $('developerLimitSettings').hidden = !install && !unlocked && !ABEMACommentLearning.developerUnlockEnabled();
  $('developerUnlock').disabled = install || unlocked || !ABEMACommentLearning.developerUnlockEnabled();
}
$('developerUnlock').onclick = async () => {
  const input = $('developerPassphrase'), passphrase = input.value;
  input.value = '';
  $('developerLimitMessage').textContent = '確認しています…';
  try {
    const result = await ABEMACommentLearning.unlockDeveloper(passphrase);
    $('developerLimitMessage').textContent = result.ok ? '上限を1000にしました。' :
      result.reason === 'short' ? `合言葉は${ABEMACommentLearning.DEVELOPER_UNLOCK_MIN_LENGTH}文字以上です。` :
      result.reason === 'disabled' ? 'この版では合言葉を使えません。' : '合言葉が違います。';
  } catch (error) { $('developerLimitMessage').textContent = `確認できませんでした: ${error.message || error}`; }
};
$('developerLock').onclick = async () => {
  await ABEMACommentLearning.lockDeveloper();
  $('developerLimitMessage').textContent = '上限を200に戻しました。';
};
function renderSelectedLearningSamples() {
  const samples = learningSelectedSamples.samples;
  const {selectedSamples, trainingUsers} = ABEMACommentLearning.limits(developer);
  const active = Math.min(selectedSamples, samples.length);
  $('learningSelectedCount').textContent = `${active} / ${selectedSamples}件` + (active < samples.length ? `（保存 ${samples.length}件）` : '');
  $('learningUserLimit').textContent = trainingUsers;
  $('learningSelectedList').innerHTML = samples.length ? `<ul>${samples.map((sample,i) => `<li>
    <div class="learning-sample-heading"><b>${escapeHtml(sample.userId)}</b>${i >= selectedSamples ? '（上限超過・学習休止中）' : ''}
      <button type="button" data-selected-remove="${i}" aria-describedby="selected-message-${i}" ${learningSampleBusy?'disabled':''}>学習指定を解除</button></div>
    <p id="selected-message-${i}" class="msg">${escapeHtml(sample.message)}</p>
    <span class="time">${escapeHtml(new Date(sample.createdAtMs).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}))}</span>
    </li>`).join('')}</ul>` : '<p class="muted-text">投稿者を選び、問題になったコメントの「このコメントを学習」を押してください。</p>';
  document.querySelectorAll('[data-selected-remove]').forEach(button => {
    const sample = samples[Number(button.dataset.selectedRemove)];
    button.onclick = () => changeSelectedLearningComment(sample.key, true);
  });
}

async function changeSelectedLearningComment(commentKey, remove = false) {
  if (learningSampleBusy) return;
  learningSampleBusy = true;
  const active = document.activeElement;
  const focusKey = active?.dataset.learningkey;
  const focusUser = selected;
  const wasList = active?.hasAttribute('data-selected-remove');
  document.querySelectorAll('[data-learncomment],[data-selected-remove]').forEach(b => b.disabled = true);
  try {
    const result = await chrome.runtime.sendMessage({source:'abema-comment-analyzer',
      type:remove?'REMOVE_LEARNING_COMMENT':'SELECT_LEARNING_COMMENT',commentKey});
    if (!result?.ok) throw new Error(result?.error || '拡張機能を再読み込みしてください。');
    learningLastRun = 0;
    await load(false);
    $('learningSampleStatus').textContent = remove ? '学習指定を解除しました。' : 'このコメントを学習元に指定しました。';
    $('learningSampleStatus').classList.remove('error-text');
  } catch (error) {
    $('learningSampleStatus').textContent = `学習指定の保存に失敗しました: ${error.message || error}`;
    $('learningSampleStatus').classList.add('error-text');
  } finally {
    learningSampleBusy = false;
    renderSelectedLearningSamples();
    if (selected) renderDetail(selected);
    if (focusKey !== undefined && selected === focusUser) [...document.querySelectorAll('[data-learncomment]')].find(b=>b.dataset.learningkey===focusKey)?.focus({preventScroll:true});
    else if (wasList) (document.querySelector('[data-selected-remove]') || $('learningSelectedDetails').querySelector('summary')).focus({preventScroll:true});
  }
}

// Candidates come from the service worker, which analyses the last 30 days itself, so
// the dashboard only reads the period it shows (#34). No mute is applied by asking.
let learningRequest = null, learningSettingsKey = '', learningInputVersion = 0;
function clearLearningPreview() {
  learningRequest = null;
  learningResult = null;
  learningLastRun = 0;
}
function renderLearningCandidates(settings, force = false, drawCached = true) {
  const cfg = {...DEFAULT_MODERATION, ...(settings || {})};
  if (!cfg.learningEnabled) {
    clearLearningPreview();
    if (drawCached) paintLearningCandidates(cfg);
    return;
  }
  const key = JSON.stringify(cfg);
  const forced = force || learningLastRun === 0 || key !== learningSettingsKey;
  if (forced || (!learningRequest && (!learningResult || Date.now() - learningLastRun >= 10000))) {
    if (forced) learningResult = null;
    learningSettingsKey = key;
    learningLastRun = Date.now();
    const request = Promise.resolve().then(() => chrome.runtime.sendMessage({
      source:'abema-comment-analyzer', type:'PREVIEW_LEARNING_CANDIDATES', moderation:cfg, force:forced
    }));
    learningRequest = request;
    request.catch(error => ({error:String(error?.message || error)})).then(result => {
      if (learningRequest !== request) return;
      learningRequest = null;
      learningResult = result?.ok ? result : {ready:false, reason:`学習型ミュートの分析に失敗しました: ${result?.error || '応答がありません'}`};
      paintLearningCandidates(cfg);
    });
  }
  // Automatic refreshes after new comments only ask for a new answer when due; the
  // answer draws itself, so the cached one is not redrawn every time.
  if (drawCached) paintLearningCandidates(cfg);
}
// Every change to the candidate box goes through here. Like the comment lists, it is left
// alone while text in the page is selected so a copy is not lost (#41 review); when the
// selection ends it is drawn from the state at that moment, never from a held answer that
// a later settings change has made stale.
function paintLearningCandidates(cfg) {
  if (textSelectedInPage()) { learningDrawHeld = true; return; }
  learningDrawHeld = false;
  const box = $('learningCandidates'), status = $('learningStatus');
  if (!cfg.learningEnabled) {
    box.innerHTML = '';
    status.textContent = '学習型ミュートは無効です。指定したコメントは保存されています。';
  } else if (!learningResult) {
    box.innerHTML = '';
    status.textContent = '学習型ミュートの候補を分析しています…';
  } else drawLearningCandidates(cfg);
}
function drawLearningCandidates(cfg) {
  const box=$('learningCandidates'),status=$('learningStatus');
  if(!learningResult.ready){box.innerHTML='';status.textContent=learningResult.reason||'学習データが不足しています。';return;}
  const auto=cfg.learningAutoMute?` / 自動ミュート ${Math.round(Number(cfg.learningAutoMuteThreshold||0.40)*100)}%以上`:' / 候補表示のみ';
  const source=learningResult.mode==='selected-comments'?`指定したコメント ${learningResult.selectedSamples}件`:`学習元 ${learningResult.trainingUsers}人`;
  status.textContent=`${source} / 比較対象 ${learningResult.normalUsers||0}人 / 候補 ${learningResult.candidateCount??learningResult.candidates.length}人${auto}`;
  box.innerHTML=learningResult.candidates.length?learningResult.candidates.slice(0,50).map(x=>`<div class="learning-candidate">
    <b>${escapeHtml(x.userId)}</b> — 類似度 <b>${(x.score*100).toFixed(1)}%</b> / ${x.commentCount}件
    <button type="button" data-learnmute="${escapeHtml(x.userId)}">ミュート</button>
    <button type="button" data-learnwhite="${escapeHtml(x.userId)}">除外</button><br>
    <span class="muted-text">特徴: ${escapeHtml((x.patterns||[]).join(' / ')||'-')}</span>
    ${x.evidence?`<details class="learning-evidence"><summary>一致した投稿 ${x.matchedCommentCount}件（最大3件表示）</summary><ul>${x.evidence.map(e=>`<li>
      <p class="msg">${escapeHtml(e.message)}</p><span class="time">${escapeHtml(new Date(e.createdAtMs).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}))}</span>
      <p class="muted-text">学習元 ${escapeHtml(e.sourceUserId)} / 類似度 ${(e.score*100).toFixed(1)}%<br>${escapeHtml(e.sourceMessage)}</p>
      </li>`).join('')}</ul></details>`:''}
    </div>`).join(''):'候補はありません。';
  document.querySelectorAll('[data-learnmute]').forEach(b=>b.onclick=async()=>{const uid=b.dataset.learnmute;if(!mutedUsers.includes(uid))await toggleMute(uid);learningLastRun=0;});
  document.querySelectorAll('[data-learnwhite]').forEach(b=>b.onclick=async()=>{const uid=b.dataset.learnwhite;const d=await chrome.storage.local.get('moderationSettings');const next={...DEFAULT_MODERATION,...(d.moderationSettings||{})};next.whitelistUsers=[...new Set([...(next.whitelistUsers||[]).map(String),uid])];learningLastRun=0;await chrome.storage.local.set({moderationSettings:next});});
}
async function ensureStorageSchema(){const manifest=chrome.runtime.getManifest();const d=await chrome.storage.local.get(['storageSchemaVersion','installedExtensionVersion']);const current=Number(d.storageSchemaVersion)||0;if(current>STORAGE_SCHEMA_VERSION){setTransferStatus(`このデータは新しい保存形式 v${current} です。拡張機能を最新版へ更新してください。`,true);return;}if(current<STORAGE_SCHEMA_VERSION){await chrome.storage.local.set({storageSchemaVersion:STORAGE_SCHEMA_VERSION,lastSchemaMigrationAt:Date.now(),lastSchemaMigrationFrom:current});}if(d.installedExtensionVersion!==manifest.version){await chrome.storage.local.set({installedExtensionVersion:manifest.version,lastVersionUpgradeAt:Date.now(),previousExtensionVersion:d.installedExtensionVersion||null});}$('versionInfo').textContent=`v${manifest.version} / 保存形式 ${STORAGE_SCHEMA_VERSION}`;}
async function transferSettings() {
  return ABEMALearningMemoryStore.withLock(async store => {
    const data = await chrome.storage.local.get(TRANSFER_KEYS.filter(key => key !== 'comments' && key !== 'learningMemory'));
    const memory = await store.read();
    if (memory !== undefined) data.learningMemory = memory;
    return data;
  });
}
// The history is never pruned, so the export reads it page by page and joins JSON
// text, instead of holding every comment object plus a pretty-printed copy (#34).
// A transfer file larger than this cannot be read back (importTransferFile). Comments are
// no longer pruned, so export keeps the newest comments that fit and reports the rest,
// instead of writing a backup that would be refused on import.
function transferMaxBytes(){return globalThis.ABEMA_TRANSFER_MAX_BYTES||256*1024*1024;}
const utf8Encoder=new TextEncoder();
// Each comment is counted with a comma, but N comments need only N-1, so start one byte
// below the fixed part; with no comments the total is then still within the limit.
async function transferCommentsJson(fixedBytes=0){const pieces=[],sizes=[];let total=fixedBytes-1;await ABEMACommentStore.forEachPage(page=>{for(const c of page){const json=JSON.stringify(c);const size=utf8Encoder.encode(json).length;pieces.push(pieces.length?','+json:json);sizes.push(size+1);total+=size+1;}});
  // Pages come oldest first: drop from the front until the newest ones fit.
  let start=0;while(start<pieces.length&&total>transferMaxBytes())total-=sizes[start++];
  if(start&&start<pieces.length)pieces[start]=pieces[start].slice(1);
  return {count:pieces.length-start,omitted:start,parts:start?pieces.slice(start):pieces};}
// One JSON object per line, as parts for download().
function jsonArrayParts(list,map=x=>x){const out=['['];list.forEach((x,i)=>out.push((i?',\n':'\n')+JSON.stringify(map(x))));out.push(list.length?'\n]':']');return out;}
function transferJson(payload,commentParts){const {data,...head}=payload;const rest=JSON.stringify(data);const body=rest.length>2?rest.slice(0,-1)+',':'{';return [JSON.stringify(head).slice(0,-1)+',"data":'+body+'"comments":[',...commentParts,']}}'];}
async function exportTransfer(){try{const data=await transferSettings();data.userTags=ABEMAUserTags.normalizeMap(data.userTags);data.autoTagExclusions=ABEMAAutoUserTags.normalizeExclusions(data.autoTagExclusions);data.learningSelectedSamples=ABEMACommentLearning.normalizeSelectedSamples(data.learningSelectedSamples);const manifest=chrome.runtime.getManifest();const payload={format:TRANSFER_FORMAT,schemaVersion:TRANSFER_SCHEMA_VERSION,extensionVersion:manifest.version,exportedAt:new Date().toISOString(),data};const fixedBytes=utf8Encoder.encode(transferJson(payload,[]).join('')).length;if(fixedBytes>transferMaxBytes())throw new Error('設定・学習データだけで引継ぎファイルの上限を超えています');const commentJson=await transferCommentsJson(fixedBytes);const stamp=new Date().toISOString().replace(/[-:]/g,'').replace(/T/,'-').replace(/\..+$/,'');download(`abema-comment-analyzer-transfer-v${manifest.version}-${stamp}.json`,transferJson(payload,commentJson.parts),'application/json');setTransferStatus(`引継ぎファイルを書き出しました。コメント ${commentJson.count}件、ミュート ${(data.mutedUsers||[]).length}件、タグ付きユーザー ${Object.keys(data.userTags).length}件を含みます。`+(commentJson.omitted?`読み込める大きさ（${Math.round(transferMaxBytes()/1048576)}MB）に収めるため、古いコメント ${commentJson.omitted}件は含めていません（端末に保存したコメントは消していません）。`:''));}catch(e){setTransferStatus(`書き出しに失敗しました: ${e.message||e}`,true);}}
function validateTransferData(data) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const id = value => (typeof value === 'string' && !!value.trim()) ||
    (typeof value === 'number' && Number.isFinite(value));
  const strings = value => Array.isArray(value) && value.every(x => typeof x === 'string');
  const ids = value => Array.isArray(value) && value.every(id);
  const time = value => Number.isFinite(value) && value >= 0 && value <= 8640000000000000;
  const check = (valid, field) => {
    if (!valid) throw new Error(`引継ぎデータの ${field} の形式が正しくありません`);
  };
  const optional = (value, key, valid, prefix) => {
    if (Object.hasOwn(value, key)) check(valid(value[key]), `${prefix}.${key}`);
  };
  const comment = value => object(value) && id(value.userId) && typeof value.message === 'string' &&
    ['createdAtMs', 'observedAt'].every(key => !Object.hasOwn(value, key) || time(value[key])) &&
    ['pageUrl', 'pageTitle'].every(key => !Object.hasOwn(value, key) || typeof value[key] === 'string') &&
    ['id', 'commentId'].every(key => !Object.hasOwn(value, key) ||
      typeof value[key] === 'string' || (typeof value[key] === 'number' && Number.isFinite(value[key]))) &&
    ['timestampReliable', 'isOwner'].every(key => !Object.hasOwn(value, key) || typeof value[key] === 'boolean');
  check(object(data), 'data');
  if (Object.hasOwn(data, 'autoTagSettings')) ABEMACommentTools.normalizeTagSettings(data.autoTagSettings);
  if (Object.hasOwn(data, 'autoLabelSettings')) ABEMACommentTools.migrateLabelSettings(data.autoLabelSettings);
  if (Object.hasOwn(data, 'autoTagExclusions')) ABEMAAutoUserTags.normalizeExclusions(data.autoTagExclusions);
  // History is no longer pruned, so a backup may hold any number of comments; the
  // 256MB file-size check above bounds memory. Validate before any storage write.
  optional(data, 'comments', value => Array.isArray(value) && value.every(comment), 'data');
  for (const key of ['mutedUsers', 'learningAutoMutedUsers']) optional(data, key, ids, 'data');
  optional(data, 'captureEnabled', value => typeof value === 'boolean', 'data');
  optional(data, 'analysisWindowMinutes', value =>
    Number.isFinite(value) && value >= 1 && value <= MAX_WINDOW_MINUTES, 'data');
  optional(data, 'lastCommentAt', value => value === null || time(value), 'data');
  optional(data, 'autoMuteLog', value => Array.isArray(value) && value.every(entry =>
    object(entry) && id(entry.userId) && typeof entry.reason === 'string' &&
    ['mutedAt', 'revokedAt'].every(key => !Object.hasOwn(entry, key) || time(entry[key]))), 'data');
  if (Object.hasOwn(data, 'moderationSettings')) {
    const settings = data.moderationSettings;
    check(object(settings), 'moderationSettings');
    // Settings imported from a file bypass the dashboard's input clamps.
    // Reject negative, unbounded and out-of-range values before any write.
    const countKeys = new Set(['emojiCount', 'rateCount', 'duplicateCount',
      'learningMinComments', 'learningMinMutedUsers', 'learningMaxCommentsPerUser']);
    const secondsKeys = new Set(['emojiWindowSec', 'rateWindowSec', 'duplicateWindowSec']);
    const thresholdKeys = new Set(['learningCandidateThreshold', 'learningSelectedMatchThreshold',
      'learningAutoMuteThreshold', 'learningNormalPenalty']);
    for (const [key, fallback] of Object.entries(DEFAULT_MODERATION)) {
      let validator;
      if (Array.isArray(fallback)) validator = strings;
      else if (typeof fallback === 'number') {
        validator = value => Number.isFinite(value) && (
          countKeys.has(key) ? value >= (key === 'rateCount' || key === 'duplicateCount' ||
            key === 'learningMinComments' ? 2 : 1) && value <= 100000 :
          secondsKeys.has(key) ? value >= 1 && value <= 86400 :
          thresholdKeys.has(key) ? value >= 0 && value <= 1 :
          value >= 0 && value <= 100000
        );
      } else validator = value => typeof value === typeof fallback;
      optional(settings, key, validator, 'moderationSettings');
    }
  }
  if (Object.hasOwn(data, 'autoProgramSettings')) {
    const settings = data.autoProgramSettings;
    check(object(settings), 'autoProgramSettings');
    for (const [key, fallback] of Object.entries(DEFAULT_AUTO_PROGRAM)) {
      if (key !== 'days') optional(settings, key,
        typeof fallback === 'number' ? value => Number.isInteger(value) &&
          value >= 1 && value <= 1000 :
          value => typeof value === typeof fallback, 'autoProgramSettings');
    }
    optional(settings, 'days', value => Array.isArray(value) &&
      value.every(day => Number.isInteger(day) && day >= 0 && day <= 6), 'autoProgramSettings');
    optional(settings, 'url', value => {
      try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'abema.tv'; }
      catch (_) { return false; }
    }, 'autoProgramSettings');
    for (const key of ['startTime', 'endTime', 'newsStartTime', 'newsEndTime', 'cnnStartTime', 'cnnEndTime']) {
      optional(settings, key, value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value), 'autoProgramSettings');
    }
  }
  // A transfer carries the saved examples, including inactive ones after a downgrade.
  optional(data, 'learningMemory', value => {
    if (value === null) return true;
    const maxUsers = ABEMACommentLearning.MAX_LIMITS.trainingUsers, perUser = ABEMACommentLearning.PER_USER;
    if (!object(value) || value.version !== 1 || !Array.isArray(value.samples) || value.samples.length > maxUsers * perUser) return false;
    const counts = new Map();
    return value.samples.every(c => {
      if (!comment(c)) return false;
      const uid = String(c.userId), count = (counts.get(uid) || 0) + 1;
      counts.set(uid, count);
      return count <= perUser && counts.size <= maxUsers;
    });
  }, 'data');
}

async function importTransferFile(file) {
  try {
    if (!file) return;
    // A malformed or gigantic backup must not exhaust Chrome memory by default.
    const maxBytes = transferMaxBytes();
    if (Number.isFinite(file.size) && file.size > maxBytes) {
      throw new Error(`${Math.round(maxBytes / 1048576)}MBを超える引継ぎファイルは読み込めません`);
    }
    const jsonText = await file.text();
    if (typeof jsonText !== 'string' || jsonText.length > maxBytes) {
      throw new Error('引継ぎファイルが大きすぎるか読み込めません');
    }
    const payload = JSON.parse(jsonText);
    if (!payload || payload.format !== TRANSFER_FORMAT) {
      throw new Error('ABEMA Comment Analyzerの引継ぎファイルではありません');
    }
    const schema = payload.schemaVersion ?? 0;
    if (!Number.isInteger(schema) || schema < 0) throw new Error('保存形式の番号が正しくありません');
    if (schema > TRANSFER_SCHEMA_VERSION) {
      throw new Error(`引継ぎデータの保存形式 v${schema} はこの拡張では新しすぎます。先に最新版へ更新してください`);
    }
    // Validate every imported field before the first storage write.
    validateTransferData(payload.data);
    const recording = payload.data.captureEnabled === true;
    const schedule = payload.data.autoProgramSettings?.enabled === true;
    const effects = [
      '現在保存しているコメント・タグ・ミュート・設定の一部が上書きされます。',
      recording ? '復元後、コメント記録がONになります。' : '',
      schedule ? '復元後、指定番組の自動起動・記録設定がONになります。' : '',
      '引継ぎデータを復元しますか？'
    ].filter(Boolean).join('\n');
    if (!window.confirm(effects)) {
      setTransferStatus('引継ぎをキャンセルしました。既存データは変更していません。');
      return;
    }
    const restore = {};
    for (const key of TRANSFER_KEYS) {
      if (Object.hasOwn(payload.data, key)) restore[key] = payload.data[key];
    }
    if (!Object.hasOwn(restore, 'autoTagSettings') && Object.hasOwn(payload.data, 'autoLabelSettings')) {
      restore.autoTagSettings = ABEMACommentTools.migrateLabelSettings(payload.data.autoLabelSettings);
    }
    // The two IndexedDB stores publish their own revision keys.
    const restoredComments = Object.hasOwn(restore, 'comments') ? restore.comments : null;
    delete restore.comments;
    restore.storageSchemaVersion = STORAGE_SCHEMA_VERSION;
    restore.lastTransferImportAt = Date.now();
    // Notify the session writer even if captureEnabled already has this value.
    // A partial backup without a recording flag must keep the original preference.
    restore.lastTransferCapturePreference = {
      importedAt: restore.lastTransferImportAt,
      enabled: Object.hasOwn(restore, 'captureEnabled') ? restore.captureEnabled : null
    };
    restore.lastTransferSourceVersion = String(payload.extensionVersion || 'unknown');
    if (Object.hasOwn(restore, 'userTags')) restore.userTags = ABEMAUserTags.normalizeMap(restore.userTags);
    if (Object.hasOwn(restore, 'learningSelectedSamples')) {
      restore.learningSelectedSamples = ABEMACommentLearning.normalizeSelectedSamples(restore.learningSelectedSamples);
    }
    // ready() takes the history lock itself, so run it before the nested locks below.
    await ABEMACommentStore.ready();
    await withUserTagsLock(() => ABEMALearningMemoryStore.withLock(async store => {
      if (Object.hasOwn(restore, 'learningMemory')) {
        const existing = await chrome.storage.local.get(['mutedUsers', 'learningAutoMutedUsers', 'moderationSettings']);
        restore.learningMemory = ABEMACommentLearning.updateMemory(restore.learningMemory, [],
          restore.mutedUsers || existing.mutedUsers,
          [...(restore.learningAutoMutedUsers || existing.learningAutoMutedUsers || []),
            ...((restore.moderationSettings || existing.moderationSettings || {}).whitelistUsers || [])], Date.now(), {developer});
      }
      await navigator.locks.request('abema-comment-history', async () => {
        // Re-read under the write lock: another page may have upgraded storage
        // while the file was being read or the confirmation was open.
        const current = await chrome.storage.local.get('storageSchemaVersion');
        if (Number(current.storageSchemaVersion) > STORAGE_SCHEMA_VERSION) {
          throw new Error('新しい保存形式のデータは上書きできません。拡張機能を最新版へ更新してください。');
        }
        const restoreComments = async () => { if (restoredComments) await ABEMACommentStore.replaceAll(restoredComments); };
        if (Object.hasOwn(restore, 'learningMemory')) {
          const memory = restore.learningMemory;
          delete restore.learningMemory;
          await store.write(memory, restore, restoreComments);
        } else {
          await restoreComments();
          await chrome.storage.local.set(restore);
        }
      });
    }));
    setTransferStatus(`引継ぎ完了: v${payload.extensionVersion || '?'} のデータを復元しました。コメント ${restoredComments ? restoredComments.length : 0}件、ミュート ${restore.mutedUsers?.length || 0}件。${Object.hasOwn(restore, 'userTags') ? 'タグも復元しました。' : '旧形式のため現在のタグは保持しました。'}`);
    await ABEMAAutoUserTags.refresh();
    await load();
  } catch (e) {
    setTransferStatus(`引継ぎに失敗しました: ${e.message || e}`, true);
  } finally {
    $('transferFile').value = '';
  }
}
// The dashboard keeps a copy of only the windows it can show (#34): up to 30 days
// before the analysis anchor (the newest comment, or a fixed time), or, with
// "保存分すべて" (#48), the whole history. History is never pruned, so reading all of
// it on every open would grow without bound. After a save it reads only the records
// saved since its last read; restore/clear/migration ("reset") and anchor changes reload.
let storedCommentIndex=new Map(),storedCommentsSeq=0,commentsResetVersion=0,loadedCommentsVersion=-1;
let storedCommentsQueue=Promise.resolve();
let storeBounds={count:0,oldest:0,newest:0},storeBoundsAt=0,storeBoundsStale=false,storeBoundsTimer=null,loadedRanges=[];
// Tests may shorten the 15 s summary refresh before the dashboard loads.
const STORE_BOUNDS_REFRESH_MS=Number(globalThis.ABEMA_STORE_BOUNDS_REFRESH_MS)||15000;
// Only the period on screen: windowMinutes before the anchor (the newest comment, or
// a fixed time), or everything. Learned-mute candidates are computed by the service worker.
function desiredCommentRanges(){
  if(allHistoryMode)return [{from:-Infinity,to:Infinity}];
  const base=fixedHistoryAnchor ?? (storeBounds.newest||Date.now());
  return [{from:base-windowMinutes*60000,to:fixedHistoryAnchor===null?Infinity:base}];
}
// The whole history also holds comments without a time (a transfer file may carry
// {id,userId,message} only): they are shown as 時刻不明 there, and left out of periods.
function isWholeHistoryRange(r){return r.from===-Infinity&&r.to===Infinity;}
function inCommentRanges(time,ranges){return ranges.some(r=>isWholeHistoryRange(r)||time>0&&time>=r.from&&time<=r.to);}
function rangesCover(outer,inner){return inner.every(r=>outer.some(l=>r.from>=l.from&&r.to<=l.to));}
function sameRanges(a,b){return a.length===b.length&&a.every((r,i)=>r.from===b[i].from&&r.to===b[i].to);}
// Every record read from IndexedDB carries its own copy of each string. Page titles,
// URLs and user IDs repeat across many comments, so keep one copy of each: with the
// whole history loaded this is most of the memory besides the messages (#48).
let internedStrings=new Map();
function compactComment(c){
  for(const key in c){
    const value=c[key];
    if(typeof value!=='string'||key==='message'||key==='id'||value.length>512)continue;
    const kept=internedStrings.get(value);
    if(kept===undefined)internedStrings.set(value,value);else c[key]=kept;
  }
  return c;
}
// The whole history is read page by page, so the page never holds every raw record
// and its compact copy at the same time, and shows how far it has got. A newer request
// (適用, a restore) stops the read at the next page instead of waiting for the rest.
class CommentReadSuperseded extends Error {}
const ALL_HISTORY_PAGE_SIZE=Number(globalThis.ABEMA_ALL_HISTORY_PAGE_SIZE)||5000;
// Each page is read in its own transaction, so saves (live capture) are not held up
// until the whole history is read (#49 review). Pages stop at `seq`, read before this
// read began; what is saved after it, also a re-save of a comment already read, comes
// through getSince(seq) like any new comment.
async function readCommentRange(range,index,version,seq){
  if(isWholeHistoryRange(range)){
    const total=storeBounds.count;let read=0;
    await ABEMACommentStore.forEachSavedPage(page=>{
      if(version!==commentsResetVersion)throw new CommentReadSuperseded();
      for(const c of page)index.set(ABEMACommentStore.keyOf(c),compactComment(c));
      read+=page.length;
      if(allHistoryMode)$('historyRangeStatus').textContent=`保存済みのすべてのコメントを読み込んでいます… ${read.toLocaleString('ja-JP')} / ${total.toLocaleString('ja-JP')}件`;
    },{pageSize:ALL_HISTORY_PAGE_SIZE,toSeq:seq});
    return;
  }
  for(const c of await ABEMACommentStore.getRange(range))index.set(ABEMACommentStore.keyOf(c),compactComment(c));
}
// Counting is a full index scan, so the total is refreshed at most every 15 s while
// saves arrive. A pending refresh always runs once more after the last save, so the
// summary settles on the final count even when no further save follows.
function scheduleStoreBoundsRefresh(){
  if(storeBoundsTimer!==null)return;
  storeBoundsTimer=setTimeout(()=>{storeBoundsTimer=null;if(storeBoundsStale)scheduleCommentRefresh();},Math.max(0,STORE_BOUNDS_REFRESH_MS-(Date.now()-storeBoundsAt)));
}
function sortedStoredComments(){return [...storedCommentIndex.values()].sort((a,b)=>(commentTime(a)||0)-(commentTime(b)||0));}
function refreshStoredComments(){
  const next=storedCommentsQueue.catch(()=>{}).then(async()=>{
    for(;;){
      const version=commentsResetVersion;
      if(loadedCommentsVersion!==version){
        const seq=await ABEMACommentStore.lastSeq();
        const found=await ABEMACommentStore.bounds();
        // A reset received during a read invalidates its result, even if it finishes last.
        if(version!==commentsResetVersion)continue;
        storeBounds=found;storeBoundsAt=Date.now();storeBoundsStale=false;
        const ranges=desiredCommentRanges();
        const whole=ranges.some(isWholeHistoryRange);
        // Release the previous copy before reading the whole history, so the two are
        // not held together. What is on screen is then no longer held: the period
        // exports stay off until the newest request has been drawn (#49 review).
        if(whole){storedCommentIndex=new Map();storedComments=[];comments=[];setPeriodExportsReady(false);}
        internedStrings=new Map();
        const index=new Map();
        let readSeq=seq,caughtUp=[];
        try{
          for(const r of ranges)await readCommentRange(r,index,version,seq);
          // The pages are read in separate transactions and stop at `seq`: a comment
          // re-saved meanwhile is missing from them (or is its old copy). Read what was
          // saved since before the first draw, so the exports never hold an incomplete
          // list (#49 re-review 2).
          if(version===commentsResetVersion)({comments:caughtUp,lastSeq:readSeq}=await ABEMACommentStore.getSince(seq));
        }
        catch(error){
          if(error instanceof CommentReadSuperseded||version!==commentsResetVersion)continue;
          // Nothing is held any more: show that, and say why, instead of the old view.
          if(whole){storedCommentIndex=new Map();storedComments=[];loadedRanges=[];render();
            if(allHistoryMode)$('historyRangeStatus').textContent=`保存済みのコメントを読み込めませんでした: ${error.message||error}。「保存分すべて」または「適用」でもう一度読み込めます。`;}
          throw error;
        }
        if(version!==commentsResetVersion)continue;
        for(const c of caughtUp){
          const key=ABEMACommentStore.keyOf(c);
          index.delete(key);
          if(inCommentRanges(ABEMACommentStore.timeOf(c),ranges))index.set(key,compactComment(c));
        }
        if(caughtUp.length){
          const latest=await ABEMACommentStore.bounds();
          if(version!==commentsResetVersion)continue;
          storeBounds=latest;storeBoundsAt=Date.now();
        }
        storedCommentIndex=index;
        storedCommentsSeq=readSeq;loadedRanges=ranges;
        loadedCommentsVersion=version;
        storedComments=sortedStoredComments();
        // Every completed read of the whole history ends here, also a re-read after a
        // restore, so the progress text never stays behind.
        if(whole&&allHistoryMode)$('historyRangeStatus').textContent=ALL_HISTORY_STATUS;
        return;
      }
      const {comments:added,lastSeq}=await ABEMACommentStore.getSince(storedCommentsSeq);
      if(version!==commentsResetVersion)continue;
      let newestMayHaveMoved=false;
      // New comments normally arrive in time order after everything held: then they are
      // appended instead of sorting the whole copy again, which matters with the whole
      // history on screen and a refresh every 2 seconds (#48).
      let appendOnly=true,lastTime=storedComments.length?commentTime(storedComments[storedComments.length-1])||0:0;
      const appended=[];
      for(const c of added){
        const t=ABEMACommentStore.timeOf(c),key=ABEMACommentStore.keyOf(c);
        const before=storedCommentIndex.get(key);
        // A re-save with an earlier time can move the newest comment backwards.
        if(before&&ABEMACommentStore.timeOf(before)>=storeBounds.newest&&t<ABEMACommentStore.timeOf(before))newestMayHaveMoved=true;
        if(t>storeBounds.newest)storeBounds.newest=t;
        if(t&&(!storeBounds.oldest||t<storeBounds.oldest))storeBounds.oldest=t;
        if(before){storedCommentIndex.delete(key);appendOnly=false;}
        if(inCommentRanges(t,loadedRanges)){
          const kept=compactComment(c);
          storedCommentIndex.set(key,kept);
          if(t<lastTime)appendOnly=false;else{lastTime=t;appended.push(kept);}
        }
      }
      storedCommentsSeq=lastSeq;
      if(added.length)storeBoundsStale=true;
      let boundsChanged=false;
      if(storeBoundsStale){
        if(newestMayHaveMoved||Date.now()-storeBoundsAt>=STORE_BOUNDS_REFRESH_MS){
          const found=await ABEMACommentStore.bounds();
          if(version!==commentsResetVersion)continue;
          storeBounds=found;storeBoundsAt=Date.now();storeBoundsStale=false;boundsChanged=true;
        }else scheduleStoreBoundsRefresh();
      }
      const ranges=desiredCommentRanges();
      // The period now needed reaches outside what was read (a longer window, or the
      // newest comment moved back): read it again.
      if(!rangesCover(loadedRanges,ranges)){commentsResetVersion++;continue;}
      const rangesChanged=!sameRanges(ranges,loadedRanges);
      if(!added.length&&!boundsChanged&&!rangesChanged)return;
      // The latest-anchored window moves forward with new comments; drop what left it.
      // The whole history has no lower end, so nothing leaves it.
      if(rangesChanged||ranges.some(r=>r.from!==-Infinity)){
        const sizeBefore=storedCommentIndex.size;
        for(const [key,c] of storedCommentIndex)if(!inCommentRanges(ABEMACommentStore.timeOf(c),ranges))storedCommentIndex.delete(key);
        if(storedCommentIndex.size!==sizeBefore)appendOnly=false;
      }
      loadedRanges=ranges;
      if(appendOnly){for(const c of appended)storedComments.push(c);}
      else storedComments=sortedStoredComments();
      return;
    }
  });
  storedCommentsQueue=next;
  return next;
}
// A different anchor needs a different window: reload it, then redraw.
// A failed read has already drawn what is left and said why (refreshStoredComments).
async function reloadCommentRange(){commentsResetVersion++;try{await refreshStoredComments();}catch(error){console.warn('[ABEMA] 保存コメントの読み込みに失敗しました:',error);return;}applyFilter();}
// The window controls follow storage only when the saved value changes (here or in
// another page), so a refresh never undoes what the user is typing.
let lastStoredWindowMinutes=null;
// Settings of the last full load, and whether the candidate box waits for a selection to end.
let lastLearningSettings,learningDrawHeld=false;
async function load(renderForms=true){const previewVersion=learningInputVersion;const d=await chrome.storage.local.get(['mutedUsers','learningAutoMutedUsers','analysisWindowMinutes','historyLoadProgress','commentPanelOpenStatus','moderationSettings','autoMuteLog','autoProgramSettings','autoProgramStatus','userTags','learningSelectedSamples','autoTagSettings','backgroundCaptureStatus']);autoTagSettings=d.autoTagSettings;renderBackgroundCapture(d.backgroundCaptureStatus);developer=await ABEMACommentLearning.isDeveloper();await renderDeveloperLimit();learningSelectedSamples=ABEMACommentLearning.normalizeSelectedSamples(d.learningSelectedSamples);userTags=ABEMAUserTags.normalizeMap(d.userTags);mutedUsers=(d.mutedUsers||[]).map(String);learningAutoMutedUsers=(d.learningAutoMutedUsers||[]).map(String);const storedWindow=Math.min(MAX_WINDOW_MINUTES,Math.max(1,Number(d.analysisWindowMinutes)||60));if(storedWindow!==lastStoredWindowMinutes){lastStoredWindowMinutes=storedWindow;windowMinutes=storedWindow;syncControlsFromMinutes(windowMinutes);if(allHistoryMode){setAllHistoryMode(false);$('historyRangeStatus').textContent='';}}await refreshStoredComments();renderHistoryStatus(d.historyLoadProgress);renderCommentPanelOpenStatus(d.commentPanelOpenStatus);if(renderForms){renderModerationSettings(d.moderationSettings);renderAutoProgramSettings(d.autoProgramSettings);}renderAutoProgramStatus(d.autoProgramStatus);renderAutoMuteLog(d.autoMuteLog);renderSelectedLearningSamples();lastLearningSettings=d.moderationSettings;if(previewVersion===learningInputVersion)renderLearningCandidates(d.moderationSettings);
  // Settings saved in another page must not take away a selection here either (#41 review).
  redrawUnlessSelecting();}
// With the whole history every held comment is shown, so the copy is used as is.
function applyFilter(){if(allHistoryMode&&fixedHistoryAnchor===null)comments=storedComments;else{const anchor=analysisAnchor(),span=windowMinutes*60000;comments=storedComments.filter(c=>{const t=commentTime(c);return t&&anchor-t>=0&&anchor-t<=span;});}render();
  // The latest request is on screen: the exports write what is shown again.
  if(loadedCommentsVersion===commentsResetVersion)setPeriodExportsReady(true);}
// "期間JSON"/"CSV" write the comments on screen. While the held copy is being replaced
// (the whole history is read page by page), they are off, so they never write a
// half-read or empty list that the screen does not show (#49 review).
let periodExportsReady=true;
function setPeriodExportsReady(ready){periodExportsReady=ready;$('exportJson').disabled=$('exportCsv').disabled=!ready;}
// Comments per user. With the whole history on screen, new comments are appended to
// the same list, so only they are added to the groups already counted (#49 review).
let groupCache={comments:null,length:0,last:undefined,byUser:new Map()};
function userGroups(){
  const c=groupCache;
  const appended=comments===c.comments&&comments.length>=c.length&&(c.length===0||comments[c.length-1]===c.last);
  if(!appended)groupCache={comments,length:0,last:undefined,byUser:new Map()};
  const g=groupCache;
  for(let i=g.length;i<comments.length;i++){const x=comments[i],u=String(x.userId||'unknown');let group=g.byUser.get(u);if(!group)g.byUser.set(u,group={userId:u,list:[]});group.list.push(x);}
  g.length=comments.length;g.last=comments[comments.length-1];
  return g.byUser;
}
function groups(){return [...userGroups().values()].map(g=>({userId:g.userId,list:g.list,count:g.list.length})).sort((a,b)=>b.count-a.count);}
function avgGap(list){const t=list.map(commentTime).filter(t=>t>0).sort((a,b)=>a-b);if(t.length<2)return'-';let s=0;for(let i=1;i<t.length;i++)s+=t[i]-t[i-1];const sec=s/(t.length-1)/1000;return sec<60?`${sec.toFixed(1)}秒`:`${(sec/60).toFixed(1)}分`;}
function render(){ABEMAExplorer.refresh(comments,mutedUsers,autoTagSettings,userTags);const gs=groups();$('total').textContent=comments.length;$('unique').textContent=gs.length;$('muted').textContent=mutedUsers.length;const top=gs.slice(0,10).reduce((s,g)=>s+g.count,0);$('topShare').textContent=comments.length?`${(top/comments.length*100).toFixed(1)}%`:'0%';$('timelineTitle').textContent=`${fixedHistoryAnchor===null?'最新コメント基準':new Date(fixedHistoryAnchor).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})+'基準'}・${analysisSpanLabel()}のコメント数推移`;renderAvailableSpan();renderTimeline();renderTagFilter();renderUsers(gs);if(selected)renderDetail(selected);}
function renderAvailableSpan(){const {count,oldest,newest}=storeBounds;if(!count||!oldest){$('availableSpan').textContent='保存データなし';return;}const mins=Math.max(1,Math.round((newest-oldest)/60000));$('availableSpan').textContent=`保存中: ${formatDuration(mins)} / ${count}件 / ${new Date(oldest).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} ～ ${new Date(newest).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}`;}
function renderUsers(gs){const q=$('userSearch').value.toLowerCase();const visible=tagFilteredGroups(gs).filter(g=>!q||g.userId.toLowerCase().includes(q)||ABEMAUserTags.get(userTags,g.userId).some(tag=>tag.toLowerCase().includes(q))||g.list.some(c=>String(c.message||'').toLowerCase().includes(q)));$('userListStatus').textContent=`${visible.length}ユーザー中 ${Math.min(userLimit,visible.length)}人表示 / 件数・割合は分析時間内のコメントが対象です。`;$('moreUsers').hidden=visible.length<=userLimit;$('usersBody').innerHTML=visible.slice(0,userLimit).map(g=>`<tr data-user="${escapeHtml(g.userId)}"><td>${escapeHtml(g.userId)}${tagBadges(g.userId)}</td><td>${g.count}</td><td>${comments.length?(g.count/comments.length*100).toFixed(1):0}%</td><td>${avgGap(g.list)}</td><td><button class="mute" data-mute="${escapeHtml(g.userId)}">${mutedUsers.includes(g.userId)?'解除':'ミュート'}</button></td></tr>`).join('');document.querySelectorAll('tr[data-user]').forEach(tr=>tr.onclick=e=>{if(e.target.dataset.mute)return;selectUser(tr.dataset.user);});document.querySelectorAll('[data-mute]').forEach(b=>b.onclick=async e=>{e.stopPropagation();await toggleMute(b.dataset.mute);});}
async function toggleMute(uid) {
  const state = await navigator.locks.request('abema-learning-memory', async () => {
    const d = await chrome.storage.local.get(['mutedUsers','learningAutoMutedUsers']);
    const set = new Set((d.mutedUsers || []).map(String)), learned = new Set((d.learningAutoMutedUsers || []).map(String));
    if (set.has(uid)) set.delete(uid); else set.add(uid);
    learned.delete(uid);
    const next = { mutedUsers: [...set], learningAutoMutedUsers: [...learned], learningRebuildRequest: Date.now() };
    await chrome.storage.local.set(next);
    return next;
  });
  mutedUsers = state.mutedUsers; learningAutoMutedUsers = state.learningAutoMutedUsers; learningLastRun = 0; render();
}
function renderDetail(uid) {
  syncTagEditor(uid);
  // The list on screen is in time order, so the user's group is too.
  const all=userGroups().get(uid)?.list||[];
  const list=all.slice(-detailLimit);
  $('moreDetailComments').hidden=all.length<=detailLimit;
  const selectedKeys=new Set(learningSelectedSamples.samples.map(c=>c.key));
  const container=$('detailComments'),scroll=container.scrollTop;
  $('detailTitle').textContent=uid;
  $('detailMeta').innerHTML=`${all.length}件（最新${list.length}件を表示） / 平均間隔 ${avgGap(all)} <button class="mute" id="detailMute">${mutedUsers.includes(uid)?'ミュート解除':'この投稿者をミュート'}</button>`;
  container.innerHTML=list.length?list.map((c,i)=>{
    const chosen=selectedKeys.has(ABEMACommentLearning.selectedCommentKey(c));
    return `<div class="comment"><span class="time">${escapeHtml(commentTimeLabel(c))}</span>
      <span id="comment-message-${i}" class="msg">${escapeHtml(c.message)}</span>
      <div class="comment-learning"><button type="button" class="learning-comment-button ${chosen?'chosen':''}" data-learncomment="${i}"
        aria-describedby="comment-message-${i}" ${learningSampleBusy || (!chosen && selectedKeys.size >= ABEMACommentLearning.limits(developer).selectedSamples)?'disabled':''}>${chosen?'学習指定を解除':'このコメントを学習'}</button>
      ${chosen?'<span class="learning-selected-badge">学習指定済み</span>':''}</div></div>`;
  }).join(''):'<p class="muted-text">分析時間内のコメントはありません。タグは継続して保存されています。</p>';
  container.scrollTop=scroll;
  container.querySelectorAll('[data-learncomment]').forEach(button=>{
    const c=list[Number(button.dataset.learncomment)],key=ABEMACommentLearning.selectedCommentKey(c);
    button.dataset.learningkey=key;
    button.onclick=()=>changeSelectedLearningComment(key,selectedKeys.has(key));
  });
  $('detailMute').onclick=()=>toggleMute(uid);
}
function timelineLabel(minutes){if(minutes>=2*1440)return`${(minutes/1440).toFixed(minutes%1440?1:0)}d`;if(minutes>=60)return`${(minutes/60).toFixed(minutes%60?1:0)}h`;return`${minutes}m`;}
// The comments on screen are in time order (comments without a time first), so each
// bar is counted with binary searches instead of a pass over every comment (#49 review).
// countAtMost: how many have a time of at most `time` (no time counts as 0).
function countAtMost(list,time){let lo=0,hi=list.length;while(lo<hi){const mid=(lo+hi)>>>1;if((commentTime(list[mid])||0)<=time)lo=mid+1;else hi=mid;}return lo;}
// Bar i (of n) holds the ages (anchor - time) in [(n-1-i)*binMs, (n-i)*binMs); the
// first bar also everything older. Comments after the anchor are not counted.
function timelineBins(list,anchor,binMs,binCount){
  const bins=Array(binCount).fill(0),untimed=countAtMost(list,0);
  let upper=countAtMost(list,anchor);
  for(let i=binCount-1;i>=1;i--){const lower=Math.max(untimed,countAtMost(list,anchor-(binCount-i)*binMs));bins[i]=Math.max(0,upper-lower);upper=Math.min(upper,lower);}
  bins[0]=Math.max(0,upper-untimed);
  return {bins,untimed};
}
function renderTimeline(){const cv=$('timeline'),ctx=cv.getContext('2d');const w=cv.width,h=cv.height;ctx.clearRect(0,0,w,h);const binCount=12,anchor=analysisAnchor(),span=analysisSpanMs(),spanMinutes=span/60000,binMs=span/binCount;const {bins,untimed}=timelineBins(comments,anchor,binMs,binCount);const max=Math.max(1,...bins);ctx.fillStyle='#ccc';ctx.font='12px system-ui';for(let i=0;i<binCount;i++){const x=40+i*((w-60)/(binCount-1)),barH=(bins[i]/max)*(h-55);ctx.fillRect(x-12,h-28-barH,24,barH);ctx.fillText(String(bins[i]),x-7,h-34-barH);ctx.fillStyle='#777';const remaining=Math.round(spanMinutes-(i*(spanMinutes/(binCount-1))));ctx.fillText(timelineLabel(remaining),x-14,h-8);ctx.fillStyle='#ccc';}if(untimed)$('timelineTitle').textContent+=`（時刻不明の${untimed.toLocaleString('ja-JP')}件は推移に含めていません）`;}
function renderHistoryStatus(p){const el=$('historyStatus');if(!p){el.textContent='過去コメントを取得する場合は、ABEMAでコメント欄を表示した状態で「過去コメントを読み込む」を押してください。';$('cancelHistory').style.display='none';return;}const running=p.status==='running'||p.status==='starting';$('cancelHistory').style.display=running?'inline-block':'none';const oldest=p.oldestAt?` / 最古 ${new Date(p.oldestAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}`:'';el.textContent=`${p.message||p.status}${oldest}`;}
function renderCommentPanelOpenStatus(p){const el=$('commentPanelOpenStatus'),btn=$('openCommentPanelTest');if(!p){el.textContent='未テスト';btn.disabled=false;return;}const recent=Date.now()-Number(p.updatedAt||0)<15000;const busy=recent&&(p.status==='starting'||p.status==='clicking');btn.disabled=busy;const prefix=p.status==='success'?'成功: ':p.status==='error'?'失敗: ':'';const auto=/^auto-/.test(String(p.requestId||''))?'記録開始時の自動オープン ':'';el.textContent=auto+prefix+(p.message||p.status||'');}
// content is a string or an array of string parts; a Blob joins parts without first
// building one large string (#34).
function download(name,content,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(Array.isArray(content)?content:[content],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
async function findAbemaTab(){const tabs=await chrome.tabs.query({url:'https://abema.tv/*'});if(!tabs.length)return null;return tabs.find(t=>t.active)||tabs[0];}
$('saveAutoProgram').onclick=async()=>{
  const days=[...document.querySelectorAll('.autoProgramDay:checked')].map(cb=>Number(cb.value));
  let url=$('autoProgramUrl').value.trim();
  try{const u=new URL(url);if(u.protocol!=='https:'||u.hostname!=='abema.tv')throw new Error();url=u.href;}
  catch(_){$('autoProgramSaved').textContent='ABEMAのURLを指定してください';return;}
  if($('autoProgramPrimaryEnabled').checked&&$('autoProgramKeyword').value.trim()&&!days.length){$('autoProgramSaved').textContent='監視曜日を1つ以上選んでください';return;}
  const settings={enabled:$('autoProgramEnabled').checked,primaryEnabled:$('autoProgramPrimaryEnabled').checked,
    keyword:$('autoProgramKeyword').value.trim(),url,days,
    startTime:$('autoProgramStart').value||'00:00',endTime:$('autoProgramEnd').value||'02:00',
    closeOwnedTab:$('autoProgramCloseTab').checked,openActive:$('autoProgramOpenActive').checked,missingPollsToStop:2};
  for(const [prefix,key] of [['News','news'],['Cnn','cnn']]){
    settings[`${key}Enabled`]=$(`autoProgram${prefix}Enabled`).checked;
    settings[`${key}StartTime`]=$(`autoProgram${prefix}Start`).value;
    settings[`${key}EndTime`]=$(`autoProgram${prefix}End`).value;
    if(!settings[`${key}StartTime`]||!settings[`${key}EndTime`]){
      $('autoProgramSaved').textContent='開始・終了時刻を入力してください';return;
    }
  }
  try{
    await chrome.storage.local.set({autoProgramSettings:settings});
    const result=await chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'AUTO_PROGRAM_SETTINGS_SAVED'});
    if(!result?.ok)throw new Error(result?.error||'バックグラウンド処理に接続できません');
    $('autoProgramSaved').textContent='保存しました';setTimeout(()=>$('autoProgramSaved').textContent='',1800);
  }catch(error){$('autoProgramSaved').textContent='監視の再設定に失敗しました。拡張機能を再読み込みしてください。';}
};
$('inspectAutoProgram').onclick=async()=>{const keyword=$('autoProgramKeyword').value.trim();if(!keyword){$('autoProgramStatus').textContent='番組名を入力してから確認してください。';return;}$('autoProgramStatus').textContent='現在のABEMA画面を確認しています…';try{const r=await chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'AUTO_PROGRAM_CHECK_NOW',keyword});if(!r?.ok)$('autoProgramStatus').textContent='番組名確認に失敗しました。';}catch(e){$('autoProgramStatus').textContent='バックグラウンド処理へ接続できません。拡張機能を再読み込みしてください。';}};
$('stopAutoProgram').onclick=async()=>{try{await chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'AUTO_PROGRAM_STOP_NOW'});}catch(e){$('autoProgramStatus').textContent='停止処理に失敗しました。';}};

$('openCommentPanelTest').onclick=async()=>{const id=Date.now();const tab=await findAbemaTab();if(!tab?.id){const p={status:'error',requestId:id,message:'ABEMAタブが見つかりません。ABEMAの視聴画面を開いてください。',updatedAt:id};await chrome.storage.local.set({commentPanelOpenStatus:p});renderCommentPanelOpenStatus(p);return;}const p={status:'starting',requestId:id,message:`ABEMAタブを検出しました: ${tab.title||'ABEMA'}`,updatedAt:id};await chrome.storage.local.set({commentPanelOpenStatus:p});renderCommentPanelOpenStatus(p);try{await chrome.tabs.sendMessage(tab.id,{source:'abema-comment-analyzer',type:'OPEN_COMMENT_PANEL_REQUEST',requestId:id});}catch(e){const err={status:'error',requestId:id,message:'ABEMAタブへ接続できません。拡張機能を更新後、ABEMAタブを再読み込みしてから再試行してください。',updatedAt:Date.now()};await chrome.storage.local.set({commentPanelOpenStatus:err});renderCommentPanelOpenStatus(err);}};
$('exportTransfer').onclick=exportTransfer;$('importTransfer').onclick=()=>$('transferFile').click();$('transferFile').onchange=e=>importTransferFile(e.target.files?.[0]);
$('saveModeration').onclick=async()=>{const settings={enabled:$('modEnabled').checked,emojiEnabled:$('emojiEnabled').checked,emojiCount:Math.min(100,Math.max(1,Math.round(Number($('emojiCount').value)||3))),emojiWindowSec:Math.min(86400,Math.max(1,Math.round(Number($('emojiWindowSec').value)||120))),rateEnabled:$('rateEnabled').checked,rateCount:Math.min(100000,Math.max(2,Number($('rateCount').value)||8)),rateWindowSec:Math.min(86400,Math.max(1,Number($('rateWindowSec').value)||30)),duplicateEnabled:$('duplicateEnabled').checked,duplicateCount:Math.min(100000,Math.max(2,Number($('duplicateCount').value)||3)),duplicateWindowSec:Math.min(86400,Math.max(1,Number($('duplicateWindowSec').value)||60)),ngEnabled:$('ngEnabled').checked,ngWords:lines($('ngWords').value),whitelistUsers:lines($('whitelistUsers').value),learningEnabled:$('learningEnabled').checked,learningMinComments:Math.min(100000,Math.max(2,Number($('learningMinComments').value)||5)),learningMinMutedUsers:Math.min(100000,Math.max(1,Number($('learningMinMutedUsers').value)||3)),learningMaxCommentsPerUser:40,learningCandidateThreshold:Math.max(0.01,Math.min(0.99,(Number($('learningCandidateThreshold').value)||25)/100)),learningSelectedMatchThreshold:Math.max(0.10,Math.min(1,(Number($('learningSelectedMatchThreshold').value)||70)/100)),learningAutoMute:$('learningAutoMute').checked,learningAutoMuteThreshold:Math.max(0.01,Math.min(1,(Number($('learningAutoMuteThreshold').value)||40)/100)),learningNormalPenalty:0.75};learningLastRun=0;await chrome.storage.local.set({moderationSettings:settings,learningRebuildRequest:Date.now()});renderModerationSettings(settings);$('moderationSaved').textContent='保存しました';renderLearningCandidates(settings,true);setTimeout(()=>$('moderationSaved').textContent='',1800);};
// "適用" leaves "保存分すべて". An empty period (as shown while everything is on screen)
// keeps the last period that was applied.
$('applyWindow').onclick=async()=>{const raw=$('historyAnchor').value;const anchor=raw?Date.parse(raw+'+09:00'):null;if(raw&&!Number.isFinite(anchor)){$('historyRangeStatus').textContent='基準日時を確認してください。';return;}fixedHistoryAnchor=anchor;$('historyRangeStatus').textContent='';if($('windowValue').value!=='')windowMinutes=currentWindowFromControls();setAllHistoryMode(false);await chrome.storage.local.set({analysisWindowMinutes:windowMinutes});syncControlsFromMinutes(windowMinutes);await reloadCommentRange();};
// "保存分すべて" (#48): every saved comment, from the oldest to the newest. The period
// controls are left empty ("すべて") rather than showing a length that is not applied.
// Reading the whole history takes seconds once it holds hundreds of thousands of
// comments, so it is not saved: the next opening shows the last applied period, and
// the stored period is left as it was.
// The fields are emptied only on entering the mode: what the user types while the
// history is being read stays for the next 適用 (#49 review).
const ALL_HISTORY_STATUS='保存済みのすべてのコメント（最も古いコメントから最新まで）を表示しています。時刻のないコメントは「時刻不明」と表示します。期間を入力して「適用」を押すと期間指定に戻ります。';
function setAllHistoryMode(on){
  allHistoryMode=!!on;
  $('windowValue').placeholder=allHistoryMode?'すべて':'';
  $('showAllHistory').setAttribute('aria-pressed',String(allHistoryMode));
  if(allHistoryMode){$('windowValue').value='';$('historyAnchor').value='';}
}
$('showAllHistory').onclick=async()=>{fixedHistoryAnchor=null;setAllHistoryMode(true);$('historyRangeStatus').textContent='保存済みのすべてのコメントを読み込んでいます…';await reloadCommentRange();};
$('loadHistory').onclick=async()=>{const id=Date.now();const tab=await findAbemaTab();if(!tab?.id){const p={status:'error',requestId:id,message:'ABEMAタブが見つかりません。ABEMAを開いてコメント欄を表示してください。',updatedAt:id};await chrome.storage.local.set({historyLoadProgress:p});renderHistoryStatus(p);return;}historyTargetTabId=tab.id;const p={status:'starting',requestId:id,message:`ABEMAタブを検出しました。取得開始: ${tab.title||'ABEMA'}`,updatedAt:id};await chrome.storage.local.set({historyLoadProgress:p});renderHistoryStatus(p);try{await chrome.tabs.sendMessage(tab.id,{source:'abema-comment-analyzer',type:'LOAD_HISTORY_REQUEST',requestId:id});}catch(e){const err={status:'error',requestId:id,message:'ABEMAタブへ接続できません。ABEMAタブを再読み込みしてから再試行してください。',updatedAt:Date.now()};await chrome.storage.local.set({historyLoadProgress:err});renderHistoryStatus(err);}};
$('cancelHistory').onclick=async()=>{if(!historyTargetTabId){const tab=await findAbemaTab();historyTargetTabId=tab?.id||null;}if(historyTargetTabId)try{await chrome.tabs.sendMessage(historyTargetTabId,{source:'abema-comment-analyzer',type:'CANCEL_HISTORY_REQUEST',requestId:Date.now()});}catch(_){};};
let commentRefreshTimer=null,commentRefreshRunning=false,commentRefreshPending=false,commentRefreshCost=0;
// New comments are shown about every 2 seconds. When one refresh takes long (the whole
// history of hundreds of thousands of comments on screen), wait at least 4 times as long
// as it took, so redrawing never takes more than a fifth of the time (#48).
function commentRefreshDelay(){return Math.max(2000,Math.min(30000,commentRefreshCost*4));}
function scheduleCommentRefresh(){
  commentRefreshPending=true;
  if(commentRefreshTimer!==null||commentRefreshRunning)return;
  commentRefreshTimer=setTimeout(async()=>{
    commentRefreshTimer=null;
    if(!commentRefreshPending)return;
    commentRefreshPending=false;
    commentRefreshRunning=true;
    const started=performance.now();
    try{await refreshCommentView();}catch(error){console.warn('[ABEMA] 分析画面の更新に失敗しました:',error);}
    finally{commentRefreshCost=performance.now()-started;commentRefreshRunning=false;if(commentRefreshPending)scheduleCommentRefresh();}
  },commentRefreshDelay());
}
// New comments only change the comment view: read them and redraw, without reloading
// settings or touching the controls the user may be editing.
async function refreshCommentView(){await refreshStoredComments();redrawUnlessSelecting();
  // New comments can make new learned-mute candidates (review on #41): ask again when
  // the 10-second interval has passed, with the settings of the last full load.
  if(lastLearningSettings!==undefined)renderLearningCandidates(lastLearningSettings,false,false);}
// A redraw replaces the lists, which drops a text selection the user is making or
// about to copy. Hold automatic redraws while text in the page is selected, and redraw
// once the selection is gone.
let redrawHeld=false;
function textSelectedInPage(){const sel=document.getSelection();return !!(sel&&sel.rangeCount&&!sel.isCollapsed&&String(sel).trim()&&document.querySelector('main')?.contains(sel.anchorNode));}
function redrawUnlessSelecting(){if(textSelectedInPage()){redrawHeld=true;return;}redrawHeld=false;applyFilter();}
function releaseHeldDraws(){if(textSelectedInPage())return;if(redrawHeld)redrawUnlessSelecting();if(learningDrawHeld)paintLearningCandidates({...DEFAULT_MODERATION,...(lastLearningSettings||{})});}
document.addEventListener('selectionchange',releaseHeldDraws);
$('refresh').onclick=()=>{document.getSelection()?.removeAllRanges();load();};$('userSearch').oninput=()=>{userLimit=200;renderUsers(groups());};$('exportJson').onclick=()=>periodExportsReady&&download('abema-comments.json',jsonArrayParts(comments,c=>({...c,userTags:[...ABEMAUserTags.get(userTags,String(c.userId))]})),'application/json');$('exportCsv').onclick=()=>{
  if(!periodExportsReady)return;
  const values=comments.map(c=>[
    commentTime(c)>0?new Date(commentTime(c)).toISOString():'',c.userId,c.message,c.pageTitle,
    JSON.stringify(ABEMAUserTags.get(userTags,String(c.userId)))
  ]);
  download('abema-comments.csv',ABEMACsvExport.parts(values),'text/csv;charset=utf-8');
};chrome.storage.onChanged.addListener((c,a)=>{if(a!=='local')return;if(c.developerUnlock||c.learningMemoryRevision||c.learningSelectedSamples||c.mutedUsers||c.learningAutoMutedUsers||c.moderationSettings||c.lastTransferImportAt){learningInputVersion++;clearLearningPreview();}const revision=c[ABEMACommentStore.REVISION_KEY]?.newValue;if(revision){if(revision.kind==='reset'){commentsResetVersion++;load(false);}else scheduleCommentRefresh();}if(c.lastTransferImportAt||c.developerUnlock||c.mutedUsers||c.learningAutoMutedUsers||c.autoMuteLog||c.userTags||c.learningMemoryRevision||c.learningSelectedSamples||c.autoTagSettings||c.analysisWindowMinutes)load(false);if(c.moderationSettings)load(true);if(c.backgroundCaptureStatus)renderBackgroundCapture(c.backgroundCaptureStatus.newValue);if(c.autoProgramSettings)renderAutoProgramSettings(c.autoProgramSettings.newValue);if(c.autoProgramStatus)renderAutoProgramStatus(c.autoProgramStatus.newValue);if(c.historyLoadProgress)renderHistoryStatus(c.historyLoadProgress.newValue);if(c.commentPanelOpenStatus)renderCommentPanelOpenStatus(c.commentPanelOpenStatus.newValue);});

let userTags = {};
let tagEditorUser = null;
let tagEditorOriginal = [];
let tagEditorDirty = false;
let tagSaveBusy = false;

function tagBadges(uid) {
  return `<div class="tag-badges">${ABEMAUserTags.get(userTags, uid).map(tag => `<span class="user-tag">${escapeHtml(tag)}</span>`).join('')}</div>`;
}

function renderTagFilter() {
  const select = $('tagFilter');
  const previous = select.value;
  const names = [...new Set(Object.values(userTags).flat())].sort((a,b) => a.localeCompare(b, 'ja'));
  // Keep an active filter even when its last user has just been untagged.
  if (previous.startsWith('tag:') && !names.includes(previous.slice(4))) names.push(previous.slice(4));
  const choices = [['', '全ユーザー'], ['tagged', 'タグ付きユーザー'], ['untagged', 'タグなしユーザー'], ...names.map(name => [`tag:${name}`, name])];
  select.innerHTML = choices.map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join('');
  select.value = previous;
}

function tagFilteredGroups(gs) {
  const filter = $('tagFilter').value;
  const all = new Map(gs.map(g => [g.userId, g]));
  if (filter === 'tagged' || filter.startsWith('tag:')) {
    for (const uid of Object.keys(userTags)) {
      if (!all.has(uid)) all.set(uid, { userId: uid, list: [], count: 0 });
    }
  }
  return [...all.values()].filter(g => {
    const tags = ABEMAUserTags.get(userTags, g.userId);
    return !filter || (filter === 'tagged' && tags.length > 0) ||
      (filter === 'untagged' && tags.length === 0) ||
      (filter.startsWith('tag:') && tags.includes(filter.slice(4)));
  }).sort((a,b) => b.count - a.count || a.userId.localeCompare(b.userId));
}

function selectUser(uid) {
  if (tagSaveBusy) return;
  if (selected !== uid && tagEditorDirty && !confirm('未保存のタグ変更を破棄して別のユーザーを開きますか？')) return;
  if (selected !== uid) detailLimit = 500;
  selected = uid;
  renderDetail(uid);
}

function syncTagEditor(uid, force = false) {
  $('tagEditor').hidden = false;
  if (!force && tagEditorUser === uid && tagEditorDirty) return;
  const changedUser = tagEditorUser !== uid;
  tagEditorUser = uid;
  tagEditorOriginal = [...ABEMAUserTags.get(userTags, uid)];
  $('userTagsInput').value = tagEditorOriginal.join(', ');
  tagEditorDirty = false;
  if (changedUser || force) setTagStatus('');
}

function setTagStatus(message, error = false) {
  $('tagStatus').textContent = message;
  $('tagStatus').classList.toggle('error-text', error);
}

function withUserTagsLock(task) {
  // Chrome extension pages share an origin; serialize edits across open dashboards.
  return navigator.locks.request('abema-comment-analyzer-user-tags', task);
}

async function saveUserTags() {
  if (!selected || tagSaveBusy) return;
  const uid = selected;
  try {
    const tags = ABEMAUserTags.parse($('userTagsInput').value);
    const expected = [...tagEditorOriginal];
    tagSaveBusy = true;
    $('saveUserTags').disabled = true;
    $('userTagsInput').disabled = true;
    const next = await withUserTagsLock(async () => {
      const data = await chrome.storage.local.get(['userTags', 'autoTagExclusions', 'storageSchemaVersion']);
      if (Number(data.storageSchemaVersion) > STORAGE_SCHEMA_VERSION) throw new Error('新しい保存形式です。拡張機能を更新してください。');
      const current = ABEMAUserTags.normalizeMap(data.userTags);
      if (JSON.stringify(ABEMAUserTags.get(current, uid)) !== JSON.stringify(expected)) {
        throw new Error('自動付与・別の画面・引継ぎによってタグが更新されました。「保存済みに戻す」で確認してから編集してください。');
      }
      if (tags.length) Object.defineProperty(current, uid, { value: tags, enumerable: true, configurable: true, writable: true });
      else delete current[uid];
      const autoTagExclusions = ABEMAAutoUserTags.editedExclusions(data.autoTagExclusions, uid, expected, tags);
      await chrome.storage.local.set({ userTags: current, autoTagExclusions });
      return current;
    });
    userTags = next;
    syncTagEditor(uid, true);
    renderTagFilter();
    renderUsers(groups());
    setTagStatus(tags.length ? 'タグを保存しました。' : 'このユーザーのタグをすべて削除しました。');
  } catch (error) {
    setTagStatus(error.message || String(error), true);
  } finally {
    tagSaveBusy = false;
    $('saveUserTags').disabled = false;
    $('userTagsInput').disabled = false;
  }
}

$('userTagsInput').oninput = () => { tagEditorDirty = true; setTagStatus('未保存の変更があります。'); };
$('saveUserTags').onclick = saveUserTags;
$('resetUserTags').onclick = async () => {
  if (tagSaveBusy || !selected) return;
  try {
    const data = await chrome.storage.local.get('userTags');
    userTags = ABEMAUserTags.normalizeMap(data.userTags);
    syncTagEditor(selected, true);
  } catch (error) { setTagStatus(error.message || String(error), true); }
};
$('clearUserTags').onclick = () => {
  if (tagSaveBusy) return;
  $('userTagsInput').value = '';
  tagEditorDirty = true;
  setTagStatus('「タグを保存」で削除を確定します。');
};
document.querySelectorAll('[data-tag-preset]').forEach(button => {
  button.onclick = () => {
    if (tagSaveBusy) return;
    try {
      const tags = ABEMAUserTags.parse($('userTagsInput').value);
      $('userTagsInput').value = ABEMAUserTags.parse([...tags, button.dataset.tagPreset]).join(', ');
      tagEditorDirty = true;
      setTagStatus('未保存の変更があります。');
    } catch (error) { setTagStatus(error.message || String(error), true); }
  };
});
$('tagFilter').onchange = () => {userLimit=200;renderUsers(groups());};
$('moreUsers').onclick=()=>{userLimit+=200;renderUsers(groups());};
$('moreDetailComments').onclick=()=>{detailLimit+=500;renderDetail(selected);};
$('openTagUser').onsubmit = event => {
  event.preventDefault();
  try {
    const uid = ABEMAUserTags.userId($('tagUserId').value);
    $('tagLookupStatus').textContent = '';
    selectUser(uid);
    if (selected === uid) $('tagEditor').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) { $('tagLookupStatus').textContent = error.message || String(error); }
};

let tagMergePending = null, tagMergeBusy = false, tagMergeReadRevision = 0;

function setTagMergeStatus(message, error = false) {
  $('tagMergeStatus').textContent = message;
  $('tagMergeStatus').classList.toggle('error-text', error);
}

function renderTagMergePreview(result, saved = false) {
  const s = result.summary;
  $('tagMergeReport').hidden = false;
  $('tagMergeSummary').textContent = `${saved ? '追加結果' : '追加予定'}: ${s.addedUsers}人に${s.addedTags}個のタグ。対象${s.requestedUsers}人、登録済み${s.existingTags}個、自動タグ除外の解除${s.clearedExclusions}個、上限で追加できないユーザー${s.skipped.length}人。`;
  $('tagMergeCounts').replaceChildren(...s.tagCounts.map(({ tag, count }) => {
    const row = document.createElement('tr');
    for (const value of [tag, `${count}人`]) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    return row;
  }));
  $('tagMergeSkipped').hidden = s.skipped.length === 0;
  $('tagMergeSkippedList').replaceChildren(...s.skipped.map(({ userId, tags }) => {
    const item = document.createElement('li'); item.textContent = `${userId}: ${tags.join(', ')}`; return item;
  }));
  $('tagMergeConfirmControls').hidden = saved;
  $('confirmTagMerge').disabled = !result.changed;
}

async function readTagMergePreview(input) {
  const data = await chrome.storage.local.get(['userTags', 'autoTagExclusions', 'storageSchemaVersion']);
  if (Number(data.storageSchemaVersion) > STORAGE_SCHEMA_VERSION) throw new Error('新しい保存形式です。拡張機能を更新してください。');
  return ABEMATagMerge.preview(input, data.userTags, data.autoTagExclusions);
}

async function importTagMergeFile(file) {
  if (!file || tagMergeBusy) return;
  const revision = ++tagMergeReadRevision;
  tagMergePending = null;
  $('tagMergeReport').hidden = true;
  $('tagMergeFile').value = '';
  setTagMergeStatus('ファイルを確認しています。');
  try {
    const input = ABEMATagMerge.parse(JSON.parse(await file.text()));
    const result = await readTagMergePreview(input);
    if (revision !== tagMergeReadRevision) return;
    tagMergePending = { input, snapshot: result.snapshot, changed: result.changed };
    renderTagMergePreview(result);
    setTagMergeStatus(result.changed ? '追加内容を確認して「確認して追加する」を押してください。' : '追加・除外解除できる変更はありません。結果を確認してください。');
  } catch (error) {
    if (revision === tagMergeReadRevision) setTagMergeStatus(`読み込みに失敗しました: ${error.message || error}`, true);
  }
}

async function confirmTagMerge() {
  if (!tagMergePending?.changed || tagMergeBusy) return;
  tagMergeBusy = true;
  for (const id of ['importTagMerge', 'confirmTagMerge', 'cancelTagMerge']) $(id).disabled = true;
  try {
    const outcome = await withUserTagsLock(async () => {
      const result = await readTagMergePreview(tagMergePending.input);
      if (result.snapshot !== tagMergePending.snapshot) return { result, reconfirm: true };
      if (result.changed) await chrome.storage.local.set({ userTags: result.userTags, autoTagExclusions: result.autoTagExclusions });
      return { result, reconfirm: false };
    });
    if (outcome.reconfirm) {
      tagMergePending.snapshot = outcome.result.snapshot;
      tagMergePending.changed = outcome.result.changed;
      renderTagMergePreview(outcome.result);
      setTagMergeStatus('対象ユーザーの保存内容が変わりました。更新された追加内容を確認し、もう一度「確認して追加する」を押してください。');
    } else {
      tagMergePending = null;
      renderTagMergePreview(outcome.result, true);
      setTagMergeStatus(`追加完了: ${outcome.result.summary.addedUsers}人に${outcome.result.summary.addedTags}個のタグを追加しました。`);
    }
  } catch (error) {
    setTagMergeStatus(`追加に失敗しました: ${error.message || error}`, true);
  } finally {
    tagMergeBusy = false;
    $('importTagMerge').disabled = false;
    $('cancelTagMerge').disabled = false;
    // A no-change preview stays disabled; a failed save remains retryable.
    $('confirmTagMerge').disabled = !tagMergePending?.changed;
  }
}

$('importTagMerge').onclick = () => $('tagMergeFile').click();
$('tagMergeFile').onchange = event => importTagMergeFile(event.target.files?.[0]);
$('confirmTagMerge').onclick = confirmTagMerge;
$('cancelTagMerge').onclick = () => {
  if (tagMergeBusy) return;
  tagMergeReadRevision++;
  tagMergePending = null;
  $('tagMergeReport').hidden = true;
  setTagMergeStatus('一括追加を中止しました。');
};

function renderBackgroundCapture(status){if(!status){$('backgroundCaptureStatus').textContent='バックグラウンド接続の確認待ちです。';return;}const when=new Date(status.updatedAt).toLocaleTimeString('ja-JP',{timeZone:'Asia/Tokyo'});$('backgroundCaptureStatus').textContent=status.enabled?`バックグラウンド: 接続 ${status.connected}/${status.tabs}タブ / 自動休止を抑制 ${status.protectedTabs}タブ / 保存待ち ${status.pending}件 / 確認 ${when}${status.discarded?' / 休止済みタブは再読み込みが必要です。':''}${status.connected<status.tabs?' / 未接続のABEMAタブを再読み込みしてください。':''}`:'コメント記録は停止中です。';}

// Exposed so tests (and other scripts) can wait for the first render.
globalThis.ABEMADashboardReady=(async()=>{await ABEMACommentStore.ready();await ensureStorageSchema();await ABEMAAutoUserTags.start();await load();})().catch(error=>setTransferStatus(`読み込みに失敗しました: ${error.message||error}`,true));
