const $ = (id) => document.getElementById(id);
let changingCapture = false;
async function render(){
  const [d,stats]=await Promise.all([
    chrome.storage.local.get(['captureEnabled','lastCommentAt','backgroundCaptureStatus']),
    ABEMACommentStore.stats().catch(()=>null)
  ]);
  // Counted in IndexedDB (count + distinct user keys) without loading the history.
  $('count').textContent=stats?stats.count.toLocaleString('ja-JP'):'-'; $('users').textContent=stats?stats.users.toLocaleString('ja-JP'):'-';
  const b=d.backgroundCaptureStatus;
  $('backgroundStatus').textContent=b?(b.enabled?`バックグラウンド接続 ${b.connected}/${b.tabs}タブ / 保存待ち ${b.pending}件`:'コメント記録は停止中です。'):'バックグラウンド確認待ち';
  const enabled=d.captureEnabled===true; $('toggle').textContent=enabled?'記録を停止':'記録を開始'; $('toggle').disabled=changingCapture;
  $('status').innerHTML=d.lastCommentAt?`<span class="ok">● 受信あり</span> 最終 ${new Date(d.lastCommentAt).toLocaleTimeString()}`:'<span class="warn">● まだコメント未検出</span>';
}
$('open').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('dashboard.html')});
$('toggle').onclick=async()=>{
  if(changingCapture)return;
  changingCapture=true;
  $('toggle').disabled=true;
  $('captureStatus').textContent='記録設定を変更しています…';
  try{
    const d=await chrome.storage.local.get('captureEnabled');
    const result=await chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'SET_CAPTURE_ENABLED',enabled:d.captureEnabled!==true});
    if(!result?.ok)throw new Error(result?.error||'バックグラウンド処理に接続できません');
    $('captureStatus').textContent=result.enabled?'記録を開始しました。':'記録を停止しました。';
  }catch(error){
    $('captureStatus').textContent='記録の切り替えに失敗しました。拡張機能を再読み込みして再試行してください。';
  }finally{
    changingCapture=false;
    await render();
  }
};
// A data-destructive action must never be triggered by a single ambiguous click.
// Only recorded comments are deleted; tags, mutes and schedule settings remain.
let clearingHistory = false;
$('clear').onclick=()=>{if(clearingHistory)return;$('clearConfirm').hidden=false;$('clearStatus').textContent='';};
$('cancelClear').onclick=()=>{if(clearingHistory)return;$('clearConfirm').hidden=true;$('clearStatus').textContent='';};
$('confirmClear').onclick=async()=>{
  if(clearingHistory)return;
  clearingHistory=true;
  $('confirmClear').disabled=true;
  $('cancelClear').disabled=true;
  $('clear').disabled=true;
  $('clearStatus').textContent='コメント履歴を削除しています…';
  try{
    await ABEMACommentStore.ready();
    await navigator.locks.request(ABEMACommentStore.HISTORY_LOCK,()=>ABEMACommentStore.clear({extra:{lastCommentAt:null}}));
    $('clearConfirm').hidden=true;
    $('clearStatus').textContent='コメント履歴を削除しました。タグ・ミュート・学習用データ・設定は保持されています。';
    await render();
  }catch(error){
    $('clearStatus').textContent='削除に失敗しました。再試行してください。';
    console.warn('[ABEMA] Comment history deletion failed:',error);
  }finally{
    clearingHistory=false;
    $('confirmClear').disabled=false;
    $('cancelClear').disabled=false;
    $('clear').disabled=false;
  }
};
render();
async function renderNetwork() {
  const { networkCaptureStatus: s, captureEnabled } = await chrome.storage.local.get(['networkCaptureStatus', 'captureEnabled']);
  if (captureEnabled !== true) { $('network').textContent = '記録OFF中は通信診断を表示しません。'; return; }
  if (!s) { $('network').textContent = '診断未受信。拡張機能とABEMAタブを再読み込みしてください。'; return; }
  $('network').textContent = [
    `対象: ${s.pageUrl}`,
    `計測開始: ${new Date(s.startedAt).toLocaleTimeString()}`,
    `接続作成: ${s.connections} / 接続成功: ${s.opened}`,
    `WS送信: ${s.sent ?? 0} / 購読らしき送信: ${s.subscriptionHints ?? 0}`,
    `関連fetch: 要求 ${s.fetchRequests ?? 0} / 応答 ${s.fetchResponses ?? 0}`,
    `関連XHR: 要求 ${s.xhrRequests ?? 0} / 応答 ${s.xhrResponses ?? 0}`,
    `受信: ${s.frames} / JSON受信: ${s.jsonFrames}`,
    `コメント解析: ${s.parsedComments}`,
    `切断: ${s.closed} / エラー: ${s.errors}`,
    `最終受信: ${s.lastFrameAt ? new Date(s.lastFrameAt).toLocaleTimeString() : '未受信'}`,
    `診断更新: ${new Date(s.updatedAt).toLocaleTimeString()}`,
    `データ項目: ${(s.sampleKeys || []).join(', ') || '未検出'}`,
    '直近に診断が届いたABEMAタブの情報です。'
    ,`診断版: ${s.diagnosticVersion || '旧版'}`,
    `API対象要求: ${s.apiSelected ?? 0} / 対象応答: ${s.apiResponses ?? 0}`,
    `画面移動で除外: ${s.apiRouteDiscarded ?? 0} / 本文なし: ${s.apiNoBody ?? 0}`,
    `API JSON解析: ${s.httpJson ?? 0} / APIコメント検出: ${s.httpComments ?? 0}`,
    `別経路のコメント候補: ${s.httpCandidates ?? 0}`,
    `API解析失敗: ${s.httpParseErrors ?? 0} / 対象外: ${s.httpSkipped ?? 0}`,
    `API最終解析: ${s.lastHttpAt ? new Date(s.lastHttpAt).toLocaleTimeString() : '未解析'}`,
    `全fetch: ${s.allFetch ?? 0} / 全XHR(open): ${s.allXhr ?? 0}`,
    `Worker: ${s.workers ?? 0} / SharedWorker: ${s.sharedWorkers ?? 0} / EventSource: ${s.eventSources ?? 0}`,
    '通信先（本文・認証情報は含みません）:',
    ...(s.destinations || []),
    '解析対象の選択結果:',
    ...(s.selectionReasons || []),
    'Worker内部・別フレームの通信は直接観測していません。'
  ].join('\n');
}
renderNetwork();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[ABEMACommentStore.REVISION_KEY] || changes.captureEnabled || changes.backgroundCaptureStatus) render();
  if (changes.networkCaptureStatus || changes.captureEnabled) renderNetwork();
});
