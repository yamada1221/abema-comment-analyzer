const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../content.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function harness(hidden=true) {
  const events={},messages=[],changes=[],writes=[],warnings=[];let fail=false,release,attempts=0;
  const document={hidden,title:'fixture',addEventListener:(type,fn)=>events[`document:${type}`]=fn};
  const window={addEventListener:(type,fn)=>events[type]=fn,postMessage(){}};
  const ctx=vm.createContext({console:{warn:(...args)=>warnings.push(args)},setTimeout,clearTimeout,setInterval:()=>1,clearInterval(){},window,document,
    location:{href:'https://abema.tv/now-on-air/abema-news'},chrome:{runtime:{id:'test',
      onMessage:{addListener:fn=>messages.push(fn)},sendMessage:async message=>{
        if(release)await new Promise(resolve=>{release=resolve;});
        attempts++;if(fail){const text=fail===true?'temporary failure':fail;fail=false;throw new Error(text);}
        writes.push(structuredClone(message));return {ok:true};
      }},storage:{local:{get:async()=>({captureEnabled:true}),set:async()=>{}},onChanged:{addListener:fn=>changes.push(fn)}}}
  });
  vm.runInContext(source,ctx);await settle();
  return {document,writes,events,failNext:(text=true)=>fail=text,attempts:()=>attempts,warnings:()=>warnings,hold:()=>release=true,release:()=>{const fn=release;release=null;fn();},
    comment(id){events.message({source:window,data:{source:'abema-comment-analyzer',type:'COMMENT',payload:{id,userId:'u',message:id,createdAtMs:Date.now()}}});},
    disable(){changes.forEach(fn=>fn({captureEnabled:{newValue:false}},'local'));},
    enable(){changes.forEach(fn=>fn({captureEnabled:{newValue:true}},'local'));},
    heartbeat:()=>new Promise(resolve=>messages[0]({source:'abema-comment-analyzer',type:'CAPTURE_HEARTBEAT'},{},resolve))};
}
test('a single hidden-tab arrival saves without waiting for a throttled interval',async()=>{
  const h=await harness();h.comment('a');await settle();assert.equal(h.writes[0].comments[0].id,'a');
});
test('a full batch that arrived during a save drains even when all timers are suspended',async()=>{
  const h=await harness();h.hold();h.comment('a');await settle();
  const ids=Array.from({length:50},(_,i)=>`b${i}`);ids.forEach(id=>h.comment(id));h.release();await settle();await settle();
  assert.deepEqual(h.writes.flatMap(message=>message.comments.map(c=>c.id)),['a',...ids]);
});
test('a small remainder waits for the save interval and is picked up by the heartbeat',async()=>{
  const h=await harness();h.hold();h.comment('a');await settle();h.comment('b');h.release();await settle();await settle();
  assert.equal(h.writes.length,1);
  await h.heartbeat();
  assert.deepEqual(h.writes.flatMap(message=>message.comments.map(c=>c.id)),['a','b']);
});
test('arrivals within the save interval are batched into one message',async()=>{
  const h=await harness();h.comment('a');await settle();h.comment('b');h.comment('c');await settle();
  assert.equal(h.writes.length,1);
  await h.heartbeat();
  assert.deepEqual(h.writes[1].comments.map(c=>c.id),['b','c']);
});
test('a service-worker restart error backs off instead of retrying on every arrival',async()=>{
  const h=await harness();h.failNext('Could not establish connection. Receiving end does not exist.');h.comment('a');await settle();
  assert.equal(h.writes.length,0);
  for(let i=0;i<60;i++)h.comment(`x${i}`);await settle();
  assert.equal(h.attempts(),1,'no new save while waiting to retry');
  assert.equal(h.warnings().length,1);
  await h.heartbeat();
  assert.equal(h.writes.length,1);assert.equal(h.writes[0].comments.length,61);
});
test('heartbeat retries a failed write and stopping capture clears queued data',async()=>{
  const h=await harness();h.failNext();h.comment('a');await settle();
  const result=await h.heartbeat();assert.equal(result.pending,0);assert.equal(h.writes[0].comments[0].id,'a');
  h.comment('b');h.disable();h.comment('ignored');await h.heartbeat();
  assert.equal(h.writes.length,1);
});
test('visibility and pagehide events flush small foreground queues',async()=>{
  const h=await harness(false);h.comment('first');await settle();h.comment('second');
  h.document.hidden=true;h.events['document:visibilitychange']();await settle();
  assert.ok(h.writes.some(message=>message.comments.some(c=>c.id==='second')));
  h.document.hidden=false;h.comment('third');h.events.pagehide();await settle();
  assert.ok(h.writes.some(message=>message.comments.some(c=>c.id==='third')));
});

test('a write that fails after recording is stopped cannot resurrect its batch on restart',async()=>{
  const h=await harness();h.hold();h.failNext();h.comment('a');await settle();h.disable();h.release();await settle();
  h.enable();await h.heartbeat();assert.equal(h.writes.length,0);
});

// Review on #29: a forced save requested while another save is in flight must not wait
// for the drain timer, because timers may never fire after pagehide / hidden.
for (const [name,trigger] of [
  ['pagehide',h=>h.events.pagehide()],
  ['visibilitychange to hidden',h=>{h.document.hidden=true;h.events['document:visibilitychange']();}],
  ['heartbeat',h=>{h.heartbeat();}],
]) test(`${name} during a save drains a small remainder immediately`,async()=>{
  const h=await harness(false);h.hold();h.comment('a');await settle();
  h.comment('b');trigger(h);h.release();await settle();await settle();
  assert.deepEqual(h.writes.flatMap(m=>m.comments.map(c=>c.id)),['a','b']);
});
test('a forced save during a failing save keeps the back-off instead of retrying in a loop',async()=>{
  const h=await harness(false);h.hold();h.failNext('Could not establish connection. Receiving end does not exist.');h.comment('a');await settle();
  h.comment('b');h.events.pagehide();h.release();await settle();await settle();
  assert.equal(h.attempts(),1);assert.equal(h.writes.length,0);
  for(let i=0;i<5;i++){h.comment(`x${i}`);await settle();}
  assert.equal(h.attempts(),1,'arrivals during the back-off do not retry');
  await h.heartbeat();
  assert.equal(h.attempts(),2);
  assert.deepEqual(h.writes[0].comments.map(c=>c.id),['a','b','x0','x1','x2','x3','x4']);
});
