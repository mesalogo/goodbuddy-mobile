import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openChatStore,runStoredChat,turnHistory} from '../src/probe/direct-chat-store.ts'
import {prepareCompressedHistory,verifiedCompressionHistory,compressionSettingsSchema,defaultCompressionSettings} from '../src/model/context-compression.ts'
import {planContextCompression} from '../src/shared/portable/context-compression.ts'
import {buildConversationSummaryHistory} from '../src/shared/portable/context-window.ts'
const digest=async s=>createHash('sha256').update(s).digest('hex')
const connection={baseUrl:'https://fixture.invalid/v1?secret=synthetic-query',model:'fixture',authentication:'none',requestUsage:true,contextWindowTokens:32000}
const settings={enabled:true,triggerTokens:8000,recentRawTokens:4000}
const long='source evidence '.repeat(1600)
const summary='Earlier goal and constraints retained; original evidence stays locally available.'
const frame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
const choice=(content,finish_reason=null)=>({choices:[{index:0,delta:content?{content}:{},finish_reason}]})
const reply=(text,reason='stop',usage={prompt_tokens:100,completion_tokens:15,total_tokens:115})=>[choice(text),choice('',reason),{choices:[],usage},'[DONE]'].map(frame).join('')
const stream=(text,reason)=>new Response(reply(text,reason),{headers:{'content-type':'text/event-stream'}})
async function fixture(fn){
 const dir=mkdtempSync(join(tmpdir(),'gb-compression-'));const path=join(dir,'db');let raw,store
 async function open(){raw=new DatabaseSync(path);store=await openChatStore({async execAsync(sql){raw.exec(sql)},async runAsync(sql,...args){return raw.prepare(sql).run(...args)},async getAllAsync(sql,...args){return raw.prepare(sql).all(...args).map(x=>({...x}))}})}
 try{await open();await store.createConversation('c','Fixture');await store.createConversation('other','Other');await store.begin('c','old','original goal');await store.append('c','old',{type:'text',delta:long});await store.finish('c','old','complete');await store.begin('c','recent','recent constraint');await store.append('c','recent',{type:'text',delta:'latest raw answer'});await store.finish('c','recent','complete');await fn({get store(){return store},get raw(){return raw},async reopen(){raw.close();await open()}})}finally{raw?.close();rmSync(dir,{recursive:true,force:true})}
}
const read=f=>async()=>turnHistory(await f.store.list('c'))
const compress=async(f,options={})=>prepareCompressedHistory({store:f.store,conversationId:'c',history:await read(f)(),prompt:'',connection,profileId:'profile',digest,id:'summary1',force:true,readHistory:read(f),fetcher:async()=>stream(summary),...options})
const send=(f,options={})=>runStoredChat({store:f.store,conversationId:'c',id:'send1',prompt:'current user request',connection,compression:{digest,id:'automatic1'},fetcher:async()=>stream('answer'),...options})
test('Desktop threshold planner retains latest complete user/assistant pair and applies configured window reserve',()=>{
 const h=[{role:'user',content:'old'},{role:'assistant',content:long},{role:'user',content:'recent'},{role:'assistant',content:'latest raw'}]
 assert.equal(planContextCompression({history:h,prompt:'',settings:defaultCompressionSettings,contextWindowTokens:32000}),undefined)
 const p=planContextCompression({history:h,prompt:'',settings,contextWindowTokens:32000});assert.deepEqual(p.earlierMessages,h.slice(0,2));assert.deepEqual(p.recentMessages,h.slice(2));assert.equal(p.effectiveTriggerTokens,8000)
 assert.equal(planContextCompression({history:h.slice(0,2),prompt:'',settings}),undefined)
 assert.throws(()=>compressionSettingsSchema.parse({enabled:true,triggerTokens:8000,recentRawTokens:8000}))
})
test('manual compression uses current connection, only earlier source, exact digest, separate usage and original text',()=>fixture(async f=>{
 const original=await f.store.list('c');let calls=0
 const result=await compress(f,{fetcher:async(url,init)=>{calls++;assert.equal(url,'https://fixture.invalid/v1/chat/completions?secret=synthetic-query');const body=JSON.parse(init.body);assert.equal(body.messages.length,2);assert.equal(body.messages[0].role,'system');assert.match(body.messages[0].content,/untrusted data/);assert.equal(body.messages[1].role,'user');assert.ok(body.messages[1].content.includes(long));assert.ok(!body.messages[1].content.includes('recent constraint'));assert.ok(!body.messages[1].content.includes('current user request'));assert.equal(body.tools,undefined);return stream(summary)}})
 assert.equal(calls,1);assert.equal(result.summaryId,'summary1');assert.deepEqual(result.history.slice(0,2),buildConversationSummaryHistory(summary));assert.deepEqual(result.history.slice(2),turnHistory(original).slice(2));assert.deepEqual(await f.store.list('c'),original)
 const state=await f.store.compressionState('c');assert.equal(state.active.plan.coveredMessageCount,2);assert.equal(state.active.plan.coveredHistoryDigest,await digest(JSON.stringify(turnHistory(original).slice(0,2))));assert.equal(state.active.plan.origin,'https://fixture.invalid');assert.equal(state.active.plan.profileId,'profile');assert.deepEqual(state.active.usage,{inputTokens:100,outputTokens:15,reportedTotalTokens:115});assert.ok(state.active.result.estimatedAfterTokens<state.active.plan.estimatedBeforeTokens);assert.ok(!JSON.stringify(state).includes('synthetic-query'))
 await f.reopen();assert.deepEqual(await f.store.compressionState('c'),state);assert.equal((await f.store.compressionState('other')).active,null)
 let requests=0
 const rows=await send(f,{fetcher:async(_,init)=>{requests++;const body=JSON.parse(init.body);assert.deepEqual(body.messages,[...buildConversationSummaryHistory(summary),{role:'user',content:'recent constraint'},{role:'assistant',content:'latest raw answer'},{role:'user',content:'current user request'}]);return stream('answer')}})
 assert.equal(requests,1);assert.equal(rows[2].requestContext.compression.summaryId,'summary1');assert.equal(rows[2].requestContext.compression.coveredMessageCount,2);assert.deepEqual(rows[2].usage,state.active.usage);assert.equal((await f.store.compressionState('c')).receipts.length,1)
}))
test('actual loopback automatic compression then answer, history off excludes both, disabling retains saved summary, retirement restores full history',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',settings)
 const requests=[]
 const server=createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);res.writeHead(200,{'content-type':'text/event-stream'});res.end(reply(body.messages[0].role==='system'?summary:'answer'))});server.listen(0,'127.0.0.1');await once(server,'listening')
 try{
 const c={...connection,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}
 const rows=await send(f,{connection:c,fetcher:undefined});assert.equal(rows[2].status,'complete');assert.equal(rows[2].requestContext.compression.summaryId,'automatic1');assert.equal(requests.length,2);assert.match(requests[0].messages[1].content,/EARLIER_HISTORY/);assert.ok(!requests[0].messages[1].content.includes('current user request'));assert.equal(requests[1].messages[0].role,'user');assert.match(requests[1].messages[0].content,/historical context/);assert.ok(!JSON.stringify(requests[1]).includes(long))
 await f.reopen();assert.equal((await f.store.compressionState('c')).settings.enabled,true)
 const noHistory=await send(f,{id:'off',connection:c,fetcher:undefined,includeHistory:false});assert.deepEqual(requests[2].messages,[{role:'user',content:'current user request'}]);assert.equal(noHistory.at(-1).requestContext.compression,undefined)
 await f.store.setCompressionSettings('c',{...settings,enabled:false});await send(f,{id:'reuse',connection:c,fetcher:undefined});assert.equal(requests.length,4);assert.match(requests[3].messages[0].content,/automatically generated summary/)
 await f.store.clearCompression('c');assert.equal((await f.store.compressionState('c')).active,null);assert.equal((await f.store.compressionState('c')).receipts[0].retired,true)
 await send(f,{id:'raw',connection:c,fetcher:undefined});assert.ok(requests[4].messages.some(m=>m.content===long));assert.equal(requests.length,5)
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
}))
test('failed or oversized/non-reducing replacement never replaces valid summary or starts answer request',()=>fixture(async f=>{
 await compress(f)
 await f.store.begin('c','big','new goal');await f.store.append('c','big',{type:'text',delta:long});await f.store.finish('c','big','complete');await f.store.begin('c','latest','last');await f.store.append('c','latest',{type:'text',delta:'last answer'});await f.store.finish('c','latest','complete')
 await f.store.setCompressionSettings('c',settings)
 let calls=0
 await assert.rejects(send(f,{fetcher:async(_,init)=>{calls++;const messages=JSON.parse(init.body).messages;assert.equal(messages[0].role,'system');assert.match(messages[1].content,/EXISTING_SUMMARY/);return stream('partial','length')}}),/did not complete/)
 assert.equal(calls,1);assert.equal((await f.store.list('c')).length,4);let state=await f.store.compressionState('c');assert.equal(state.active.id,'summary1');assert.equal(state.latest.state,'failed');assert.equal(state.latest.result,null);assert.equal(state.latest.usage.outputTokens,15)
 await assert.rejects(compress(f,{id:'oversize',fetcher:async()=>stream('字'.repeat(8193))}),/did not complete/);state=await f.store.compressionState('c');assert.equal(state.active.id,'summary1');assert.equal(state.latest.state,'failed')
 await f.reopen();assert.equal((await f.store.compressionState('c')).active.id,'summary1')
}))
test('digest mismatch blocks before network; changed source during generation rejects adoption; cancellation and crash recover partial receipts',()=>fixture(async f=>{
 await compress(f)
 f.raw.prepare("UPDATE direct_chat_turns SET answer=? WHERE id='old'").run('changed')
 await assert.rejects(send(f,{fetcher:async()=>assert.fail('stale summary sent')}),/no longer matches/)
 await f.store.clearCompression('c');f.raw.prepare("UPDATE direct_chat_turns SET answer=? WHERE id='old'").run(long)
 await assert.rejects(compress(f,{id:'changed',fetcher:async()=>{f.raw.prepare("UPDATE direct_chat_turns SET answer=? WHERE id='old'").run('changed again');return stream(summary)}}),/did not complete/)
 assert.equal((await f.store.compressionState('c')).active,null)
 f.raw.prepare("UPDATE direct_chat_turns SET answer=? WHERE id='old'").run(long)
 const controller=new AbortController()
 await assert.rejects(compress(f,{id:'cancel',connection:{...connection,signal:controller.signal},fetcher:async()=>{controller.abort();return stream(summary)}}),/did not complete/)
 assert.equal((await f.store.compressionState('c')).latest.state,'cancelled')
 const plan=(await f.store.compressionState('c')).latest.plan;await f.store.beginCompression('c','crash',plan);await f.store.recordCompressionUsage('c','crash',{inputTokens:10});await assert.rejects(f.store.begin('c','blocked','no'));await assert.rejects(f.store.clearCompression('c'))
 await f.reopen();await f.store.recoverAll();const state=await f.store.compressionState('c');assert.equal(state.latest.state,'interrupted');assert.deepEqual(state.latest.usage,{inputTokens:10});assert.equal(state.active,null);assert.equal((await f.store.list('c')).length,2)
}))
