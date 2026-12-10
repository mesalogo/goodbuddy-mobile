import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openModelProfiles} from '../src/model/model-profiles.ts'
import {openChatStore,runStoredChat,turnHistory} from '../src/probe/direct-chat-store.ts'
import {prepareCompressedHistory,verifiedCompressionHistory,compressionSettingsSchema,defaultCompressionSettings,readSummaryProfile,verifySummaryProfile,defaultSummaryPrompt} from '../src/model/context-compression.ts'
import {planContextCompression} from '../src/shared/portable/context-compression.ts'
import {reportedContextTokens} from '../src/model/model-usage.ts'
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
 const dir=mkdtempSync(join(tmpdir(),'gb-compression-'));const path=join(dir,'db');let raw,store,profiles;const values=new Map();const secrets={async get(k){return values.get(k)??null},async set(k,v){values.set(k,v)},async remove(k){values.delete(k)}}
 async function open(){raw=new DatabaseSync(path);const db={async execAsync(sql){raw.exec(sql)},async runAsync(sql,...args){return raw.prepare(sql).run(...args)},async getAllAsync(sql,...args){return raw.prepare(sql).all(...args).map(x=>({...x}))}};store=await openChatStore(db);profiles=await openModelProfiles(db,secrets)}
 try{await open();await store.createConversation('c','Fixture');await store.createConversation('other','Other');await store.begin('c','old','original goal');await store.append('c','old',{type:'text',delta:long});await store.finish('c','old','complete');await store.begin('c','recent','recent constraint');await store.append('c','recent',{type:'text',delta:'latest raw answer'});await store.finish('c','recent','complete');await fn({get store(){return store},get raw(){return raw},get profiles(){return profiles},values,async reopen(){raw.close();await open()}})}finally{raw?.close();rmSync(dir,{recursive:true,force:true})}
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

const summarySettings={...settings,modelSource:{kind:'profile',profileId:'summary-profile'},summaryPrompt:'Retain exact evidence identifiers.'}
const dedicated={baseUrl:'https://summary.invalid/v1?query=synthetic-summary',model:'summary-model',protocol:'anthropic-messages',authentication:'api-key',apiKey:'synthetic-summary-key',customHeaders:{'X-Summary':'synthetic-only'},customBody:{temperature:0.2}}
const anthSummary=()=>new Response([
 {type:'message_start',message:{role:'assistant',content:[],stop_reason:null,usage:{input_tokens:51,output_tokens:1}}},
 {type:'content_block_start',index:0,content_block:{type:'text',text:summary}},
 {type:'content_block_stop',index:0},
 {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:7}},
 {type:'message_stop'}
].map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
test('independent summary profile uses its own protocol and credentials and custom prompt, chat retains its original destination',()=>fixture(async f=>{
 await f.profiles.create('summary-profile','Summary',dedicated)
 await f.store.setCompressionSettings('c',summarySettings)
 await f.reopen()
 assert.deepEqual((await f.store.compressionState('c')).settings,summarySettings)
 const preview=await readSummaryProfile(f.profiles,'summary-profile')
 const original=await f.store.list('c');const requests=[]
 const rows=await send(f,{connection:{...connection,authentication:'api-key',apiKey:'synthetic-chat-key'},
 compression:{digest,id:'dedicated-summary',expectedSettings:summarySettings,resolveSummaryProfile:id=>verifySummaryProfile(f.profiles,id,preview)},
 fetcher:async(url,init)=>{
 const b=JSON.parse(init.body);requests.push(String(url))
 if(requests.length===1){
 assert.equal(url,'https://summary.invalid/v1/messages?query=synthetic-summary')
 assert.equal(init.headers['x-api-key'],'synthetic-summary-key');assert.equal(init.headers.authorization,undefined)
 assert.equal(init.headers['x-summary'],'synthetic-only');assert.equal(b.temperature,0.2);assert.equal(b.model,'summary-model')
 assert.equal(b.messages.length,1);assert.equal(b.messages[0].role,'user');assert.match(b.messages[0].content,/original goal/);assert.ok(!b.messages[0].content.includes('recent constraint'));assert.ok(!b.messages[0].content.includes('current user request'))
 assert.ok(b.system.startsWith(summarySettings.summaryPrompt+'\n\n'));assert.match(b.system,/untrusted data/);assert.equal(b.tools,undefined);return anthSummary()
 }
 assert.equal(url,'https://fixture.invalid/v1/chat/completions?secret=synthetic-query');assert.equal(init.headers.authorization,'Bearer synthetic-chat-key');assert.equal(init.headers['x-api-key'],undefined);assert.equal(init.headers['x-summary'],undefined);assert.equal(b.temperature,undefined);assert.equal(b.model,'fixture');assert.deepEqual(b.messages.slice(0,2),buildConversationSummaryHistory(summary));return stream('answer')
 }})
 assert.equal(requests.length,2);assert.deepEqual(rows.slice(0,2),original);assert.equal(rows.at(-1).requestContext.model,'fixture')
 const state=await f.store.compressionState('c');assert.equal(state.active.plan.model,'summary-model');assert.equal(state.active.plan.origin,'https://summary.invalid');assert.equal(state.active.plan.profileId,'summary-profile');assert.equal(state.active.plan.protocol,'anthropic-messages');assert.deepEqual(state.active.plan.modelSource,summarySettings.modelSource);assert.match(state.active.plan.summaryPromptDigest,/^[a-f0-9]{64}$/)
 assert.deepEqual(state.active.usage,{inputTokens:51,outputTokens:7});assert.deepEqual(rows.at(-1).usage,{inputTokens:100,outputTokens:15,reportedTotalTokens:115});assert.ok(!JSON.stringify(state).includes('synthetic-summary-key'));assert.ok(!JSON.stringify(state).includes('query='))
 await f.reopen();assert.deepEqual(await f.store.compressionState('c'),state)
}))
test('missing, changed or deleted summary profile cannot silently fall back; history off never resolves summary model',()=>fixture(async f=>{
 await f.profiles.create('summary-profile','Summary',dedicated)
 await f.store.setCompressionSettings('c',summarySettings)
 const preview=await readSummaryProfile(f.profiles,'summary-profile')
 await f.profiles.updateCustomization('summary-profile',{customHeaders:{'X-Summary':'changed'},customBody:{temperature:0.2}})
 const compression={digest,id:'bad-summary',expectedSettings:summarySettings,resolveSummaryProfile:id=>verifySummaryProfile(f.profiles,id,preview)}
 await assert.rejects(send(f,{compression,fetcher:async()=>assert.fail('changed destination sent')}),/model unavailable or changed/)
 await f.profiles.remove('summary-profile')
 await assert.rejects(send(f,{compression,fetcher:async()=>assert.fail('deleted destination sent')}),/model unavailable or changed/)
 assert.equal((await f.store.compressionState('c')).latest,null);assert.equal((await f.store.list('c')).length,2)
 const rows=await send(f,{includeHistory:false,compression,fetcher:async(_,init)=>{assert.deepEqual(JSON.parse(init.body).messages,[{role:'user',content:'current user request'}]);return stream('ok')}})
 assert.equal(rows.at(-1).status,'complete')
 await f.store.setCompressionSettings('c',{...summarySettings,modelSource:{kind:'current'}})
 await assert.rejects(send(f,{id:'stale',compression,fetcher:async()=>assert.fail('stale settings sent')}),/settings changed/)
}))
test('legacy compression settings and old receipts reopen; prompt bounds and HTTPS summary privacy enforced',()=>fixture(async f=>{
 assert.equal((await f.store.compressionState('c')).settings.modelSource,undefined)
 await compress(f);const s=await f.store.compressionState('c');const {modelSource,summaryPromptDigest,...legacy}=s.active.plan
 f.raw.prepare("UPDATE conversation_compressions SET plan=? WHERE id='summary1'").run(JSON.stringify(legacy))
 await f.reopen();assert.equal((await f.store.compressionState('c')).active.plan.modelSource,undefined)
 await f.store.clearCompression('c')
 assert.throws(()=>compressionSettingsSchema.parse({...settings,summaryPrompt:' '}))
 assert.throws(()=>compressionSettingsSchema.parse({...settings,summaryPrompt:'x'.repeat(20001)}))
 assert.throws(()=>compressionSettingsSchema.parse({...settings,modelSource:{kind:'profile',profileId:'bad id'}}))
 await assert.rejects(compress(f,{id:'http',connection:{...connection,baseUrl:'http://remote.invalid/v1'},fetcher:async()=>assert.fail('unsafe summary sent')}),/requires HTTPS/)
 await f.store.setCompressionSettings('c',{...settings,summaryPrompt:defaultSummaryPrompt,modelSource:{kind:'current'}})
 const result=await compress(f,{id:'current'});assert.equal(result.summaryId,'current')
}))

test('completed context metric counts Anthropic cache input but never doubles OpenAI caches or invents missing usage',()=>{
 const usage={inputTokens:5000,outputTokens:2000,cacheReadTokens:1000,cacheWriteTokens:500,reportedTotalTokens:7000}
 assert.equal(reportedContextTokens('anthropic-messages',usage),8500)
 assert.equal(reportedContextTokens('openai-chat-completions',usage),7000)
 assert.equal(reportedContextTokens('openai-responses',usage),7000)
 assert.equal(reportedContextTokens('openai-responses',{reportedTotalTokens:8000}),8000)
 assert.equal(reportedContextTokens('anthropic-messages',{inputTokens:100}),undefined)
 assert.equal(reportedContextTokens('openai-chat-completions',{inputTokens:Number.MAX_SAFE_INTEGER,outputTokens:1}),undefined)
 assert.equal(reportedContextTokens('openai-chat-completions',undefined),undefined)
})
const postSettings={enabled:true,triggerTokens:20000,recentRawTokens:4000}
const postOptions=(extra={})=>({digest,id:'pre',postId:'post',expectedSettings:postSettings,...extra})
const highUsage={prompt_tokens:19800,completion_tokens:200,total_tokens:20000}
const highStream=(answer='complete answer',reason='stop')=>new Response(reply(answer,reason,highUsage),{headers:{'content-type':'text/event-stream'}})
test('actual HTTPS-shaped completed-context trigger calls dedicated summarizer after durable answer; exact source and usage survive reopen',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',{...postSettings,modelSource:{kind:'profile',profileId:'summary-profile'}})
 await f.profiles.create('summary-profile','Summary',dedicated)
 const configured=(await f.store.compressionState('c')).settings
 const preview=await readSummaryProfile(f.profiles,'summary-profile')
 const prior=await f.store.list('c'),requests=[]
 const rows=await send(f,{compression:postOptions({expectedSettings:configured,resolveSummaryProfile:id=>verifySummaryProfile(f.profiles,id,preview)}),fetcher:async(url,init)=>{
 const b=JSON.parse(init.body);requests.push(String(url))
 if(requests.length===1){assert.equal(b.messages.at(-1).content,'current user request');assert.ok(b.messages.some(m=>m.content===long));return highStream()}
 assert.equal(url,'https://summary.invalid/v1/messages?query=synthetic-summary')
 const durable=(await f.store.list('c')).at(-1);assert.equal(durable.status,'complete');assert.equal(durable.answer,'complete answer');assert.equal(durable.postCompression.state,'running')
 assert.match(b.messages[0].content,/original goal/);assert.ok(b.messages[0].content.includes(long));assert.ok(!b.messages[0].content.includes('current user request'));assert.ok(!b.messages[0].content.includes('complete answer'))
 return anthSummary()
 }})
 assert.equal(requests.length,2);assert.deepEqual(rows.slice(0,2),prior);assert.equal(rows.at(-1).status,'complete');assert.deepEqual(rows.at(-1).postCompression,{id:'post',metric:{tokens:20000,source:'provider'},effectiveTriggerTokens:20000,state:'complete'})
 const c=(await f.store.compressionState('c')).active;assert.equal(c.id,'post');assert.deepEqual(c.plan.completedContext,{tokens:20000,source:'provider'});assert.equal(c.plan.completedTurnId,'send1');assert.equal(c.plan.profileId,'summary-profile');assert.deepEqual(c.usage,{inputTokens:51,outputTokens:7})
 await f.reopen();assert.deepEqual(await f.store.list('c'),rows);assert.deepEqual((await f.store.compressionState('c')).active,c)
}))
test('post-answer summary failure is independent of saved answer and does not cause a second answer call',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',postSettings)
 let calls=0
 const rows=await send(f,{compression:postOptions(),fetcher:async()=>++calls===1?highStream():new Response('synthetic provider error',{status:429})})
 assert.equal(calls,2);assert.equal(rows.at(-1).status,'complete');assert.equal(rows.at(-1).answer,'complete answer');assert.equal(rows.at(-1).postCompression.state,'failed')
 assert.equal((await f.store.compressionState('c')).active,null);assert.equal((await f.store.compressionState('c')).latest.diagnostic.httpStatus,429)
 await f.reopen();assert.deepEqual(await f.store.list('c'),rows)
}))
test('history off, automatic disabled, below threshold and noncomplete answers do not start post compression',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',postSettings)
 let calls=0
 const fetcher=async()=>{calls++;return highStream()}
 const a=await send(f,{id:'off',includeHistory:false,compression:postOptions(),fetcher})
 assert.equal(a.at(-1).postCompression,undefined)
 const b=await send(f,{id:'low',compression:postOptions(),fetcher:async()=>{calls++;return stream('short answer')}})
 assert.equal(b.at(-1).postCompression,undefined)
 const c=await send(f,{id:'truncated',compression:postOptions(),fetcher:async()=>{calls++;return highStream('partial','length')}})
 assert.equal(c.at(-1).status,'truncated');assert.equal(c.at(-1).postCompression,undefined)
 await f.store.setCompressionSettings('c',{...postSettings,enabled:false})
 const d=await send(f,{id:'disabled',compression:postOptions({expectedSettings:{...postSettings,enabled:false}}),fetcher})
 assert.equal(d.at(-1).postCompression,undefined);assert.equal(calls,4);assert.equal((await f.store.compressionState('c')).latest,null)
}))
test('missing provider receipt uses actual prepared text estimate plus completed answer; latest oversized turn may be compressed only after answer',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',postSettings)
 const bigAnswer='completed answer evidence '.repeat(3500)
 let calls=0
 const rows=await send(f,{compression:postOptions(),fetcher:async(_,init)=>{
 const b=JSON.parse(init.body);calls++
 if(calls===1)return new Response([choice(bigAnswer),choice('','stop'),'[DONE]'].map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
 assert.ok(b.messages[1].content.includes(bigAnswer));return stream(summary)
 }})
 assert.equal(calls,2);assert.equal(rows.at(-1).answer,bigAnswer);assert.equal(rows.at(-1).usage,undefined);assert.equal(rows.at(-1).postCompression.metric.source,'estimated');assert.equal(rows.at(-1).postCompression.state,'complete')
 const state=await f.store.compressionState('c');assert.equal(state.active.plan.coveredMessageCount,6);assert.equal(state.active.plan.completedContext.source,'estimated')
}))
test('post compression recovery uses durable linked summary state without replaying committed answer',()=>fixture(async f=>{
 await f.store.setCompressionSettings('c',postSettings)
 const rows=await send(f,{compression:postOptions(),fetcher:async(_,init)=>JSON.parse(init.body).messages[0].role==='system'?stream(summary):highStream()})
 const done=rows.at(-1);assert.equal(done.postCompression.state,'complete')
 f.raw.prepare("UPDATE direct_chat_turns SET post_compression=? WHERE id='send1'").run(JSON.stringify({...done.postCompression,state:'running'}))
 await f.reopen();await f.store.recoverAll();assert.deepEqual((await f.store.list('c')).at(-1),done)
 await f.store.begin('c','later','later prompt');await f.store.append('c','later',{type:'text',delta:'saved'});await f.store.finish('c','later','complete')
 await f.store.beginPostCompression('c','later',{id:'unfinished',metric:{tokens:20000,source:'provider'},effectiveTriggerTokens:20000,state:'running'})
 await f.reopen();await f.store.recoverAll();const later=(await f.store.list('c')).at(-1);assert.equal(later.status,'complete');assert.equal(later.postCompression.state,'interrupted');assert.equal(later.answer,'saved')
}))
