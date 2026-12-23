const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, '../learning-model.js'), 'utf8'), context);
const { updateMemory, analyze } = context.ABEMACommentLearning;
const now = Date.now(), day = 86400000;
const comments = (id, time, message = '特定の繰り返し発言') => Array.from({length:5}, (_,i) => ({userId:id, message, createdAtMs:time-i}));
test('next-day candidates use retained training samples; current candidates only', () => {
  const old = ['m1','m2','m3'].flatMap(id => comments(id,now-2*day));
  const memory = updateMemory(null,old,['m1','m2','m3'],[],now);
  const current = comments('candidate',now);
  assert.equal(analyze(current,['m1','m2','m3'],[],{now}).ready,false);
  const result = analyze(current,['m1','m2','m3'],[],{now,learningMemory:memory});
  assert.equal(result.ready,true);
  assert.equal(result.candidates[0].userId,'candidate');
  assert.equal(result.trainingUsers,3);
});
test('unmute, whitelist and auto-learning exclusions erase training samples', () => {
  const ids=['m1','m2','m3'];
  const memory=updateMemory(null,ids.flatMap(id=>comments(id,now)),ids,[],now);
  assert.equal(updateMemory(memory,[],['m2','m3'],['m2','m3'],now).samples.length,0);
  assert.equal(analyze([],ids,['m1'],{now,learningMemory:memory,learningTrainingExcludedUsers:['m2']}).trainingUsers,1);
});
test('repeated reads do not refresh sample dates; expired and malformed samples removed', () => {
  const data=comments('m',now-100*day);
  const first=updateMemory(null,data,['m'],[],now);
  const second=updateMemory(first,data,['m'],[],now+day);
  assert.equal(JSON.stringify(second),JSON.stringify(first));
  assert.equal(updateMemory(first,[],['m'],[],now+181*day).samples.length,0);
  assert.equal(updateMemory({samples:[null,{userId:'m',message:'a',createdAtMs:now+day}]},[],['m'],[],now).samples.length,0);
});
test('global and per-user bounds hold even for imported archives', () => {
  const ids=Array.from({length:210},(_,i)=>'id'+i);
  const data=ids.flatMap((id,j)=>Array.from({length:50},(_,i)=>({userId:id,message:'x'.repeat(1000)+i,createdAtMs:now-j*100-i})));
  const m=updateMemory(null,data,ids,[],now);
  assert.equal(m.samples.length,8000);
  assert.equal(new Set(m.samples.map(c=>c.userId)).size,200);
  assert.ok(m.samples.every(c=>c.message.length<=160));
});
test('a standard install freezes surplus training users kept by a developer build and keeps them', () => {
  const ids = Array.from({length:1002}, (_, i) => 'm' + i);
  const input = ids.flatMap((userId, i) => comments(userId, now - i*1000));
  const developer = updateMemory(null, input, ids, [], now, {developer:true});
  assert.equal(developer.samples.length, 5000);
  const inactive = developer.samples.filter(c => c.userId === 'm999');
  const standard = updateMemory(developer, [...comments('m999', now), ...comments('m1001', now)], ids, [], now);
  assert.deepEqual(standard.samples.filter(c => c.userId === 'm999'), inactive);
  assert.equal(standard.samples.length, developer.samples.length);
  assert.equal(standard.samples.some(c => c.userId === 'm1001'), false);
  assert.equal(analyze([], ids, [], {learningMemory:standard, now}).trainingUsers, 200);
  assert.equal(analyze([], ids, [], {learningMemory:standard, now, developer:true}).trainingUsers, 1000);
  assert.equal(updateMemory(standard, [], ids, ['m999'], now).samples.some(c => c.userId === 'm999'), false);
});
test('the old paid setting and any other value keep training users at 200', () => {
  const ids = Array.from({length:250}, (_, i) => 'u' + i);
  const input = ids.flatMap((userId, i) => comments(userId, now - i*1000));
  for (const developer of [undefined, false, 'paid', 'true', 1, {}]) {
    assert.equal(new Set(updateMemory(null, input, ids, [], now, {developer}).samples.map(c => c.userId)).size, 200);
    assert.equal(analyze([], ids, [], {learningMemory:updateMemory(null, input, ids, [], now, {developer:true}), now,
      developer, entitlement:'paid'}).trainingUsers, 200);
  }
});
test('background persists memory across history removal and prunes after unmute', async () => {
  const {commentStoreEnv}=require('./helpers/comment-store-env.cjs');
  const state={comments:comments('m',now),mutedUsers:['m'],moderationSettings:{learningEnabled:true}};
  const listeners=[];
  const raw={
    get:async keys=>Object.fromEntries([].concat(keys).filter(k=>k in state).map(k=>[k,structuredClone(state[k])])),
    set:async update=>{const changes={};for(const [k,v] of Object.entries(update)){changes[k]={newValue:structuredClone(v)};state[k]=structuredClone(v);}listeners.forEach(fn=>fn(changes,'local'));},
    remove:async keys=>{for(const k of [].concat(keys))delete state[k];}
  };
  const env=commentStoreEnv({state,local:raw});
  const ctx=vm.createContext({console,setTimeout,clearTimeout,navigator:{locks:{request:async(_key,fn)=>fn()}},chrome:{storage:{local:env.local,onChanged:{addListener:fn=>listeners.push(fn)}}}});
  env.install(ctx);
  vm.runInContext(fs.readFileSync(require('node:path').join(__dirname,'../comment-tools.js'),'utf8'),ctx);
  vm.runInContext(fs.readFileSync(require('node:path').join(__dirname,'../learning-model.js'),'utf8'),ctx);
  const source=fs.readFileSync(require('node:path').join(__dirname,'../background.js'),'utf8');
  vm.runInContext(source.slice(source.indexOf('// A single writer')),ctx);
  await vm.runInContext('learningMemoryQueue',ctx);
  assert.equal((await ctx.ABEMALearningMemoryStore.read()).samples.length,5);
  // Deleting the history ("reset") rebuilds at once, and the memory keeps its samples.
  await env.local.set({comments:[]});
  await vm.runInContext('learningMemoryQueue',ctx);
  assert.equal((await ctx.ABEMALearningMemoryStore.read()).samples.length,5);
  await raw.set({mutedUsers:[]});
  await vm.runInContext('learningMemoryQueue',ctx);
  assert.equal((await ctx.ABEMALearningMemoryStore.read()).samples.length,0);
});

