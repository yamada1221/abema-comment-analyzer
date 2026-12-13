const $ = (id) => document.getElementById(id);
let changingCapture = false;
async function render(){
  const [d,stats]=await Promise.all([
    chrome.storage.local.get(['captureEnabled','backgroundCaptureStatus']),
    ABEMACommentStore.stats().catch(()=>null)
  ]);
  // Counted in IndexedDB (count + distinct user keys) without loading the history.
  $('count').textContent=stats?stats.count.toLocaleString('ja-JP'):'-'; $('users').textContent=stats?stats.users.toLocaleString('ja-JP'):'-';
  const b=d.backgroundCaptureStatus;
  $('backgroundStatus').textContent=b?(b.enabled?`バックグラウンド接続 ${b.connected}/${b.tabs}タブ / 保存待ち ${b.pending}件`:'コメント記録は停止中です。'):'バックグラウンド確認待ち';
  const enabled=d.captureEnabled===true; $('toggle').textContent=enabled?'記録を停止':'記録を開始'; $('toggle').disabled=changingCapture;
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
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[ABEMACommentStore.REVISION_KEY] || changes.captureEnabled || changes.backgroundCaptureStatus) render();
});
