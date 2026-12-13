const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs/promises');
const {chromium}=require('playwright');
const {waitForStorage,readStorage,writeStorage}=require('./helpers.cjs');
const root=path.resolve(__dirname,'../..');
async function extension() {
  const context=await chromium.launchPersistentContext('',{
    channel:'chromium',headless:true,ignoreDefaultArgs:['--disable-extensions'],
    args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`]
  });
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker',{timeout:15000});
  const id=new URL(worker.url()).host;
  return {context,worker,id};
}
async function screenshot(page,name) {
  if(!process.env.ABEMA_SCREENSHOT_DIR)return;
  await fs.mkdir(process.env.ABEMA_SCREENSHOT_DIR,{recursive:true});
  await page.screenshot({path:path.join(process.env.ABEMA_SCREENSHOT_DIR,`${name}.png`)});
}
test('comment search, automatic user tags, replay and narrow layouts work as an installed extension',async()=>{
  const {context,worker,id}=await extension();
  try {
    const now=Date.now()-30000;
    await writeStorage(worker,{captureEnabled:false,userTags:{a:['識別用']},comments:[
      {id:'a',userId:'a',message:'地震 XX <script>test</script>',createdAtMs:now,pageTitle:'検証番組'},
      {id:'b',userId:'a',message:'通常コメント',createdAtMs:now+10000,pageTitle:'検証番組'},
      {id:'c',userId:'b'.repeat(120),message:'地震 ｘｘ？',createdAtMs:now+20000,pageTitle:'長い番組名'.repeat(20)}
    ]});
    const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(`chrome-extension://${id}/dashboard.html`);
    await page.waitForFunction(()=>document.getElementById('total').textContent==='3');
    await page.locator('#commentQuery').fill('xx');
    await page.waitForFunction(()=>document.getElementById('commentStatus').textContent.includes('2件一致'));
    assert.equal(await page.locator('#commentResults article').count(),2);
    assert.doesNotMatch(await page.locator('#commentResults').innerText(),/通常コメント/);
    assert.equal(await page.locator('#commentResults script').count(),0);
    assert.equal(await page.locator('#commentResults mark').count(),2);
    await page.locator('.auto-tag-settings summary').click();
    await page.locator('#autoTagRules').fill('災害情報: 地震, 津波');
    await page.locator('#saveAutoTags').click();
    await waitForStorage(page,'autoTagSettings',state=>state.autoTagSettings?.rules[0]?.tag==='災害情報');
    await waitForStorage(page,'userTags',state=>state.userTags?.a?.includes('災害情報'));
    await page.locator('#commentTagFilter').selectOption('災害情報');
    assert.equal(await page.locator('#commentResults article').count(),2);
    assert.doesNotMatch(await page.locator('body').innerText(),/疑問表現|自動ラベル/);
    for(const [width,height] of [[1440,1000],[1280,800],[900,900],[390,844]]) {
      await page.setViewportSize({width,height});
      await page.locator('#commentExplorer').scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),`overflow at ${width}`);
      await screenshot(page,`comments-${width}`);
    }
    await page.locator('#loadReplay').click();
    await page.locator('#replayNext').click();
    await page.waitForFunction(()=>document.getElementById('replayStatus').textContent.includes('2 / 2件'));
    await page.locator('#replayRestart').click();
    await page.locator('#replaySpeed').selectOption('60');
    await page.locator('#replayPlay').click();
    await page.waitForFunction(()=>document.getElementById('replayStatus').textContent.includes('再生終了'));
    await page.locator('#commentReplay').scrollIntoViewIfNeeded();await screenshot(page,'replay-390');
    const tag=await worker.evaluate(()=>chrome.storage.local.get('userTags'));assert.deepEqual(tag.userTags.a,['識別用','災害情報']);
    assert.deepEqual(tag.userTags['b'.repeat(120)],['災害情報']);
    await page.locator('#tagFilter').selectOption('tag:災害情報');
    assert.equal(await page.locator('#usersBody tr').count(),2);
    await page.locator('[data-user="a"] td').first().click();
    assert.equal(await page.locator('#userTagsInput').inputValue(),'識別用, 災害情報');
    await page.locator('#userTagsInput').fill('識別用');
    await page.locator('#saveUserTags').click();
    await waitForStorage(page,'autoTagExclusions',s=>s.autoTagExclusions?.a?.includes('災害情報'));
    // Saving tags redraws the user table, so query the button each time instead of holding
    // one that may be replaced (a detached element has no computed style).
    await page.waitForFunction(()=>{const el=document.querySelector('.user-table-wrap .mute');return !!el&&getComputedStyle(el).whiteSpace==='nowrap';});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    await page.locator('#userAnalysis').scrollIntoViewIfNeeded();await screenshot(page,'tags-390');
    await page.locator('#emojiEnabled').scrollIntoViewIfNeeded();await screenshot(page,'moderation-390');
    assert.deepEqual(errors,[]);
    await page.close();
    // New captured comments must tag users even with every dashboard closed.
    await worker.evaluate(()=>ABEMACommentStore.append([
      {id:'after-close',userId:'new-user',message:'津波',createdAtMs:Date.now()},
      {id:'removed-tag',userId:'a',message:'地震',createdAtMs:Date.now()}]));
    // Tagging of captured comments is coalesced (30 s after the last save, #27).
    const saved=await waitForStorage(worker,'userTags',s=>s.userTags?.['new-user']?.includes('災害情報'),45000);
    assert.deepEqual(saved.userTags.a,['識別用']);

  }finally{await context.close();}
});
test('background capture protects tabs, saves received comments and supports reversible emoji mutes',async()=>{
  const {context,worker,id}=await extension();
  try {
    // Fresh installs intentionally start with capture disabled. Wait for install
    // initialization, then exercise the actual user-facing opt-in control.
    await waitForStorage(worker,'captureEnabled',s=>s.captureEnabled===false);
    // Opening ABEMA must not store comments before the user's first opt-in.
    await context.route('https://abema.tv/**',route=>route.fulfill({contentType:'text/html',
      body:'<!doctype html><html><head><title>模擬放送</title></head><body>Mock ABEMA</body></html>'}));
    const beforeConsent=await context.newPage();
    await beforeConsent.goto('https://abema.tv/now-on-air/abema-news');
    await beforeConsent.evaluate(()=>window.postMessage({
      source:'abema-comment-analyzer',type:'COMMENT',
      payload:{id:'pre-consent',userId:'early-user',message:'同意前',createdAtMs:Date.now(),timestampReliable:true}
    },'*'));
    await beforeConsent.waitForTimeout(250);
    const pre=await readStorage(worker,['comments','captureEnabled']);
    assert.equal(pre.captureEnabled,false);
    assert.equal((pre.comments||[]).length,0);
    await beforeConsent.close();

    const popup=await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.waitForFunction(()=>document.getElementById('toggle').textContent==='記録を開始');
    assert.match(await popup.locator('#captureDisclosure').innerText(),/コメント本文・投稿者ID/);
    assert.equal(await popup.locator('#toggle').isEnabled(),true);
    await popup.locator('#toggle').click();
    await waitForStorage(worker,'captureEnabled',s=>s.captureEnabled===true);
    await popup.close();
    await worker.evaluate(()=>chrome.storage.local.set({moderationSettings:{enabled:true,
      emojiEnabled:true,emojiCount:3,emojiWindowSec:120,rateEnabled:false,duplicateEnabled:false,ngEnabled:false,whitelistUsers:['allowed']}}));
    await context.route('https://abema.tv/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><head><title>模擬放送</title></head><body>Mock ABEMA</body></html>'}));
    const abema=await context.newPage();await abema.goto('https://abema.tv/now-on-air/abema-news');
    const dashboard=await context.newPage();await dashboard.goto(`chrome-extension://${id}/dashboard.html`);
    await waitForStorage(dashboard,'backgroundCaptureStatus',s=>s.backgroundCaptureStatus?.connected===1);
    assert.equal(await worker.evaluate(async()=>{const [tab]=await chrome.tabs.query({url:'https://abema.tv/*'});return tab.autoDiscardable;}),false);
    await dashboard.bringToFront();
    await abema.evaluate(()=>{
      const now=Date.now();for(const userId of ['emoji-user','allowed','normal-user'])for(let i=0;i<3;i++) {
        window.postMessage({source:'abema-comment-analyzer',type:'COMMENT',payload:{id:`${userId}-${i}`,userId,
          message:userId==='normal-user'&&i===0?'通常文':'\u{1F600}',createdAtMs:now-2000+i*1000,timestampReliable:true}},'*');
      }
    });
    await waitForStorage(dashboard,['comments','mutedUsers'],s=>s.comments?.length===9&&s.mutedUsers?.includes('emoji-user'));
    const state=await worker.evaluate(()=>chrome.storage.local.get(['mutedUsers','autoMuteLog']));
    assert.deepEqual(state.mutedUsers,['emoji-user']);assert.match(state.autoMuteLog[0].reason,/絵文字のみ 3件/);
    const undo=await dashboard.evaluate(()=>chrome.runtime.sendMessage({source:'abema-comment-analyzer',type:'REVOKE_AUTO_MUTE',userIds:['emoji-user']}));
    assert.equal(undo.count,1);
    await worker.evaluate(()=>chrome.storage.local.set({captureEnabled:false}));
    await waitForStorage(dashboard,'backgroundCaptureStatus',s=>s.backgroundCaptureStatus?.enabled===false);
    assert.equal(await worker.evaluate(async()=>{const [tab]=await chrome.tabs.query({url:'https://abema.tv/*'});return tab.autoDiscardable;}),true);
  }finally{await context.close();}
});
