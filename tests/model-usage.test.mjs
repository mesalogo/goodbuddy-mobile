import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {usageUpdate,mergeUsage,usageLabel} from '../src/model/model-usage.ts'
import {streamDirectChat} from '../src/model/direct-chat.ts'
import {openChatStore,runStoredChat} from '../src/probe/direct-chat-store.ts'
import {openModelProfiles} from '../src/model/model-profiles.ts'
const connection={baseUrl:'https://fixture.invalid/v1',model:'fixture-model',authentication:'none'}
const frame=v=>'data: '+(typeof v==='string'?v:JSON.stringify(v))+'\n\n'
const cc=(delta={},reason=null)=>({choices:[{index:0,delta,finish_reason:reason}]})
const anthStart={type:'message_start',message:{role:'assistant',content:[],stop_reason:null,usage:{input_tokens:17,output_tokens:1,cache_read_input_tokens:3,cache_creation_input_tokens:2}}}
const anthStop={type:'message_stop'}
const terminal=(status,usage)=>({type:status==='completed'?'response.completed':'response.incomplete',response:{status,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}],usage,...(status==='incomplete'?{incomplete_details:{reason:'max_output_tokens'}}:{})}})
const resp=(...events)=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
async function collect(request,fetcher){const out=[];for await(const e of streamDirectChat({...connection,messages:[{role:'user',content:'synthetic'}],...request},fetcher))out.push(e);return out}
async function fixture(fn){const d=mkdtempSync(join(tmpdir(),'gb-usage-'));const path=join(d,'chat.db');let raw,store,profiles;const values=new Map();const secrets={async get(k){return values.get(k)??null},async set(k,v){values.set(k,v)},async remove(k){values.delete(k)}};async function open(){raw=new DatabaseSync(path);const db={async execAsync(sql){raw.exec(sql)},async runAsync(sql,...p){return raw.prepare(sql).run(...p)},async getAllAsync(sql,...p){return raw.prepare(sql).all(...p).map(r=>({...r}))}};store=await openChatStore(db);profiles=await openModelProfiles(db,secrets)}try{await open();await store.createConversation('c','Fixture');await fn({get store(){return store},get profiles(){return profiles},values,path,async reopen(){raw.close();await open()}})}finally{raw?.close();rmSync(d,{recursive:true,force:true})}}
test('Desktop token fields are bounded, zero is reported, absence remains unknown, caches not added to totals',()=>{
 const result=usageUpdate({usage:{prompt_tokens:12,completion_tokens:0,total_tokens:12,prompt_tokens_details:{cached_tokens:4}}},'openai-chat-completions')
 assert.deepEqual(result,{inputTokens:12,outputTokens:0,cacheReadTokens:4,reportedTotalTokens:12})
 assert.equal(usageLabel(result),'input: 12 · output: 0 · cache read: 4 · reported total: 12')
 assert.deepEqual(usageUpdate({usage:{prompt_tokens:-1,completion_tokens:1.2,total_tokens:Number.MAX_SAFE_INTEGER+1,cache_read_tokens:'1'}},'openai-chat-completions'),{})
 assert.deepEqual(usageUpdate({type:'response.created',response:{usage:{input_tokens:99}}},'openai-responses'),{})
 assert.deepEqual(mergeUsage({inputTokens:1,outputTokens:2},{outputTokens:5}),{inputTokens:1,outputTokens:5})
})
test('opt-in Chat Completions usage request, cumulative snapshot deduplication and legacy wire compatibility',async()=>{
 const events=[cc({content:'answer'}),cc({},'stop'),{choices:[],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}},{choices:[],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}},'[DONE]']
 const expected=[{type:'text',delta:'answer'},{type:'usage',usage:{inputTokens:12,outputTokens:4,reportedTotalTokens:16}},{type:'finish',reason:'stop'}]
 assert.deepEqual(await collect({requestUsage:true},async(_,init)=>{assert.deepEqual(JSON.parse(init.body).stream_options,{include_usage:true});return resp(...events)}),expected)
 assert.deepEqual(await collect({},async(_,init)=>{assert.equal(JSON.parse(init.body).stream_options,undefined);return resp(...events)}),expected)
 await assert.rejects(collect({protocol:'anthropic-messages',requestUsage:true},async()=>assert.fail('invalid option sent')),e=>e.code==='invalid-request')
})
test('Anthropic start and delta accumulate absolute token counts rather than sum; Responses incomplete terminal reports actual counts',async()=>{
 const a=await collect({protocol:'anthropic-messages'},async()=>resp(anthStart,{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}},anthStop))
 assert.deepEqual(a,[{type:'usage',usage:{inputTokens:17,outputTokens:1,cacheReadTokens:3,cacheWriteTokens:2}},{type:'usage',usage:{inputTokens:17,outputTokens:5,cacheReadTokens:3,cacheWriteTokens:2}},{type:'finish',reason:'stop'}])
 const b=await collect({protocol:'openai-responses'},async()=>resp(terminal('incomplete',{input_tokens:20,output_tokens:5,total_tokens:25,input_tokens_details:{cached_tokens:7}})))
 assert.deepEqual(b,[{type:'usage',usage:{inputTokens:20,outputTokens:5,cacheReadTokens:7,reportedTotalTokens:25}},{type:'text',delta:'answer'},{type:'finish',reason:'length'}])
})
test('actual loopback stream reports usage, persists per turn, reopens and distinguishes unknown or interrupted counts',()=>fixture(async f=>{
 const received=[];const server=createServer(async(req,res)=>{const chunks=[];for await(const x of req)chunks.push(x);received.push(JSON.parse(Buffer.concat(chunks).toString()));res.writeHead(200,{'content-type':'text/event-stream'});res.end([cc({content:'ok'}),cc({},'stop'),{choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}},'[DONE]'].map(frame).join(''))});server.listen(0,'127.0.0.1');await once(server,'listening');try{
 const rows=await runStoredChat({store:f.store,conversationId:'c',id:'one',prompt:'first',connection:{...connection,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',requestUsage:true}})
 assert.equal(rows[0].status,'complete');assert.deepEqual(rows[0].usage,{inputTokens:10,outputTokens:2,reportedTotalTokens:12});assert.ok(rows[0].requestContext.estimatedInputTokens>4000);assert.deepEqual(received[0].stream_options,{include_usage:true})
 await f.reopen();assert.deepEqual(await f.store.list('c'),rows)
 const unknown=await runStoredChat({store:f.store,conversationId:'c',id:'two',prompt:'no receipt',connection,fetcher:async()=>resp(cc({},'stop'),'[DONE]')});assert.equal(unknown[1].usage,undefined);assert.equal(unknown[1].status,'complete')
 const partial=await runStoredChat({store:f.store,conversationId:'c',id:'three',prompt:'partial',connection:{...connection,protocol:'anthropic-messages'},fetcher:async()=>resp(anthStart)});assert.equal(partial[2].status,'interrupted');assert.deepEqual(partial[2].usage,{inputTokens:17,outputTokens:1,cacheReadTokens:3,cacheWriteTokens:2})
 await f.reopen();assert.deepEqual(await f.store.list('c'),partial);await assert.rejects(f.store.recordUsage('c','three',{outputTokens:999}))
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
}))
test('saved usage toggle changes only secure profile option, preserves old IDs and exact secret data',()=>fixture(async f=>{
 const original={...connection,baseUrl:'https://fixture.invalid/v1?token=synthetic-query',authentication:'api-key',apiKey:'synthetic-key'}
 await f.profiles.create('p','Fixture',original);await f.profiles.select('p');await f.profiles.updateUsageReporting('p',true);await f.reopen();assert.deepEqual(await f.profiles.resolve('p'),{...original,requestUsage:true});assert.equal(await f.profiles.selected(),'p');assert.ok(!readFileSync(f.path).includes('synthetic-key'));await f.profiles.updateUsageReporting('p',false);assert.deepEqual(await f.profiles.resolve('p'),{...original,requestUsage:false})
 await f.profiles.create('a','Anthropic',{...connection,protocol:'anthropic-messages'});await assert.rejects(f.profiles.updateUsageReporting('a',true))
}))

test('configured context is distinct from estimates and receipts, editable without credential change or hidden truncation',()=>fixture(async f=>{
 await f.profiles.create('p','Fixture',connection);await f.profiles.updateContextWindow('p',32000);await f.reopen();assert.deepEqual(await f.profiles.resolve('p'),{...connection,contextWindowTokens:32000})
 await assert.rejects(f.profiles.updateContextWindow('p',31000));await assert.rejects(f.profiles.updateContextWindow('p',10000001));assert.equal((await f.profiles.resolve('p')).contextWindowTokens,32000)
 const text='x'.repeat(128000);let calls=0;const rows=await runStoredChat({store:f.store,conversationId:'c',id:'one',prompt:text,connection:await f.profiles.resolve('p'),fetcher:async(_,init)=>{calls++;const body=JSON.parse(init.body);assert.equal(body.messages[0].content,text);assert.equal(body.contextWindowTokens,undefined);return resp(cc({},'stop'),'[DONE]')}})
 assert.equal(calls,1);assert.equal(rows[0].requestContext.configuredContextWindowTokens,32000);assert.ok(rows[0].requestContext.estimatedInputTokens>32000);assert.equal(rows[0].usage,undefined);await f.profiles.updateContextWindow('p',null);assert.deepEqual(await f.profiles.resolve('p'),connection)
 await assert.rejects(runStoredChat({store:f.store,conversationId:'c',id:'bad',prompt:'invalid',connection:{...connection,contextWindowTokens:0},fetcher:async()=>assert.fail('invalid limit sent')}));assert.equal((await f.store.list('c')).length,1)
}))
test('bounded diagnostics persist for HTTP, interruption and cancellation with no provider body or credential',()=>fixture(async f=>{
 const r=await runStoredChat({store:f.store,conversationId:'c',id:'http',prompt:'http',connection,fetcher:async()=>new Response('synthetic-secret-provider-body',{status:429})})
 assert.equal(r[0].status,'failed');assert.deepEqual(r[0].diagnostic,{code:'http',httpStatus:429});assert.ok(!JSON.stringify(r).includes('synthetic-secret-provider-body'))
 const controller=new AbortController()
 const a=await runStoredChat({store:f.store,conversationId:'c',id:'cancel',prompt:'cancel',connection:{...connection,protocol:'anthropic-messages',signal:controller.signal},fetcher:async()=>resp(anthStart,{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}},anthStop),onCommitted:rows=>{if(rows.at(-1).usage)controller.abort()}})
 assert.equal(a[1].status,'cancelled');assert.deepEqual(a[1].diagnostic,{code:'cancelled'});assert.equal(a[1].usage.outputTokens,1)
 await f.store.begin('c','crash','crash');await f.store.recordUsage('c','crash',{inputTokens:7});await f.reopen();await f.store.recoverAll();const rows=await f.store.list('c');assert.equal(rows[2].status,'interrupted');assert.deepEqual(rows[2].usage,{inputTokens:7});assert.deepEqual(rows[2].diagnostic,{code:'interrupted'});await f.reopen();assert.deepEqual(await f.store.list('c'),rows)
}))
test('all protocol receipts persist distinct per-turn snapshots with known zero and no invented totals',()=>fixture(async f=>{
 const a=await runStoredChat({store:f.store,conversationId:'c',id:'anthropic',prompt:'synthetic',connection:{...connection,protocol:'anthropic-messages'},fetcher:async()=>resp(anthStart,{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}},anthStop)})
 assert.deepEqual(a[0].usage,{inputTokens:17,outputTokens:5,cacheReadTokens:3,cacheWriteTokens:2});assert.equal(a[0].status,'complete')
 const b=await runStoredChat({store:f.store,conversationId:'c',id:'responses',prompt:'synthetic',connection:{...connection,protocol:'openai-responses'},fetcher:async()=>resp(terminal('incomplete',{input_tokens:20,output_tokens:0,total_tokens:20}))})
 assert.deepEqual(b[1].usage,{inputTokens:20,outputTokens:0,reportedTotalTokens:20});assert.equal(b[1].status,'truncated')
 await f.reopen();assert.deepEqual(await f.store.list('c'),b)
}))
