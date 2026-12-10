import assert from 'node:assert/strict'
import test from 'node:test'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {streamDirectChat} from '../src/model/direct-chat.ts'
import {listModels} from '../src/model/model-catalog.ts'
import {createAnthropicMessagesUrl} from '../src/model/anthropic-endpoint.ts'
import {effectiveProtocol,checkedProtocolSettings,defaultAnthropicMaximumOutputTokens} from '../src/model/model-protocol.ts'
const request={baseUrl:'https://fixture.invalid/proxy?route=synthetic',model:'fixture-model',protocol:'anthropic-messages',authentication:'api-key',apiKey:'fixture-key-only',messages:[{role:'system',content:'system note'},{role:'user',content:'hello'}],customHeaders:{'X-Tenant':'fixture',Accept:'text/plain'},customBody:{temperature:0.2}}
const start={type:'message_start',message:{role:'assistant',content:[],stop_reason:null}}
const block=(index,type,field,value='')=>({type:'content_block_start',index,content_block:{type,[field]:value}})
const delta=(index,type,field,value)=>({type:'content_block_delta',index,delta:{type,[field]:value}})
const stop=index=>({type:'content_block_stop',index})
const finish=stop_reason=>({type:'message_delta',delta:{stop_reason}})
const end={type:'message_stop'}
const events=[start,block(0,'thinking','thinking'),delta(0,'thinking_delta','thinking','推理'),delta(0,'signature_delta','signature','fixture'),stop(0),block(1,'text','text','Hi '),{type:'ping'},delta(1,'text_delta','text','你好'),stop(1),finish('end_turn'),end]
const frame=events=>events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join('')
const response=events=>new Response(frame(events),{headers:{'content-type':'text/event-stream'}})
const collect=async(r,fetcher)=>{const out=[];for await(const e of streamDirectChat(r,fetcher))out.push(e);return out}
const code=c=>e=>e.code===c

test('legacy missing protocol defaults to Chat Completions; unknown or unimplemented protocols fail closed',()=>{
  assert.equal(effectiveProtocol(undefined),'openai-chat-completions')
  for(const p of [null,'unknown','openai-responses','openai-images-generations','system-one'])assert.throws(()=>effectiveProtocol(p))
  assert.deepEqual(checkedProtocolSettings({protocol:'anthropic-messages'}),{protocol:'anthropic-messages',supportsImageInput:false,maximumOutputTokens:32000})
  for(const maximumOutputTokens of [0,-1,1.2,Infinity,'1000',Number.MAX_SAFE_INTEGER+1])assert.throws(()=>checkedProtocolSettings({protocol:'anthropic-messages',maximumOutputTokens}))
  assert.equal(defaultAnthropicMaximumOutputTokens,32000)
})
test('inherited Anthropic endpoint normalizes /v1 and preserves query',()=>{
  assert.equal(createAnthropicMessagesUrl('https://fixture.invalid/proxy/?route=synthetic').href,'https://fixture.invalid/proxy/v1/messages?route=synthetic')
  assert.equal(createAnthropicMessagesUrl('https://fixture.invalid/v1/').href,'https://fixture.invalid/v1/messages')
})
test('Anthropic sends system separately, correct auth/version, customization and required max_tokens; parses fragmented native events',async()=>{
  const bytes=new TextEncoder().encode(frame(events));const stream=new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close()}})
  assert.deepEqual(await collect(request,async(url,init)=>{
    assert.equal(url,'https://fixture.invalid/proxy/v1/messages?route=synthetic');assert.equal(init.method,'POST');assert.equal(init.redirect,'error');assert.equal(init.headers['x-api-key'],'fixture-key-only');assert.equal(init.headers.authorization,undefined);assert.equal(init.headers['anthropic-version'],'2023-06-01');assert.equal(init.headers.accept,'text/event-stream');assert.equal(init.headers['x-tenant'],'fixture');assert.deepEqual(JSON.parse(init.body),{temperature:0.2,model:'fixture-model',messages:[{role:'user',content:'hello'}],system:'system note',stream:true,max_tokens:32000});return new Response(stream,{headers:{'content-type':'text/event-stream'}})
  }),[{type:'reasoning',delta:'推理'},{type:'text',delta:'Hi '},{type:'text',delta:'你好'},{type:'finish',reason:'stop'}])
})
test('Anthropic explicit image capability and max output limit are respected',async()=>{
  const image={type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}
  const messages=[{role:'user',content:[{type:'text',text:'question'},{type:'text',text:'source'},image]}]
  await assert.rejects(collect({...request,messages},async()=>assert.fail('disabled image must not send')),code('invalid-request'))
  assert.deepEqual(await collect({...request,messages,supportsImageInput:true,maximumOutputTokens:128},async(url,init)=>{
    assert.deepEqual(JSON.parse(init.body).messages,[{role:'user',content:[{type:'text',text:'question'},{type:'text',text:'source'},{type:'image',source:{type:'base64',media_type:'image/png',data:'AAAA'}}]}]);assert.equal(JSON.parse(init.body).max_tokens,128);return response([start,finish('end_turn'),end])
  }),[{type:'finish',reason:'stop'}])
})
test('Anthropic terminal reasons are explicit; interrupted, invalid and structured streams cannot complete',async()=>{
  for(const [reason,expected] of [['end_turn','stop'],['stop_sequence','stop'],['max_tokens','length'],['model_context_window_exceeded','length'],['refusal','content_filter']])assert.deepEqual(await collect(request,async()=>response([start,finish(reason),end])),[{type:'finish',reason:expected}])
  for(const [seq,c] of [[[start,finish('end_turn')],'interrupted'],[[start,end],'protocol'],[[start,block(0,'text','text'),finish('end_turn'),end],'protocol'],[[start,delta(0,'text_delta','text','oops')],'protocol'],[[start,block(0,'tool_use','input',{})],'unsupported-output'],[[start,finish('tool_use'),end],'unsupported-output'],[[start,{type:'error',error:{message:'fixture-key-only'}}],'provider-error']])await assert.rejects(collect(request,async()=>response(seq)),e=>e.code===c&&!e.message.includes('fixture-key-only'))
  await assert.rejects(collect(request,async()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})),code('protocol'))
})
test('Anthropic cancellation and final merged request policy prevent inappropriate sends',async()=>{
  const controller=new AbortController();controller.abort()
  await assert.rejects(collect({...request,signal:controller.signal},async()=>assert.fail('cancelled request')),code('cancelled'))
  for(const change of [{protocol:'openai-responses'},{customBody:{max_tokens:5}},{customBody:{store:true}},{customBody:{background:true}},{customHeaders:{'anthropic-version':'other'}},{maximumOutputTokens:0}])await assert.rejects(collect({...request,...change},async()=>assert.fail('invalid request')),code('invalid-request'))
})
test('Anthropic catalog uses protocol-specific auth/version and bounded response; partial catalogs not misrepresented',async()=>{
  assert.deepEqual(await listModels(request,async(url,init)=>{assert.equal(url,'https://fixture.invalid/proxy/v1/models?route=synthetic');assert.equal(init.headers['x-api-key'],'fixture-key-only');assert.equal(init.headers['anthropic-version'],'2023-06-01');assert.equal(init.headers.authorization,undefined);assert.equal(init.headers.accept,'application/json');assert.equal(init.body,undefined);return Response.json({data:[{id:'fixture-model'}],has_more:false})}),['fixture-model'])
  await assert.rejects(listModels(request,async()=>Response.json({data:[{id:'fixture-model'}],has_more:true})),code('protocol'))
  await assert.rejects(listModels({...request,protocol:'system-one'},async()=>assert.fail('unsupported protocol')),code('invalid-request'))
})
test('real loopback Anthropic HTTP fixture receives correct native protocol shape without account or credentials',async()=>{
  const seen=[];const server=createServer(async(req,res)=>{const buffers=[];for await(const chunk of req)buffers.push(chunk);seen.push({path:req.url,version:req.headers['anthropic-version'],body:Buffer.concat(buffers).toString()});if(req.url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture-model'}],has_more:false}));return}res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame([start,block(0,'text','text','fixture reply'),stop(0),finish('end_turn'),end]))});server.listen(0,'127.0.0.1');await once(server,'listening')
  try{const c={protocol:'anthropic-messages',baseUrl:`http://127.0.0.1:${server.address().port}`,model:'fixture-model',authentication:'none',maximumOutputTokens:128};assert.deepEqual(await listModels(c),['fixture-model']);assert.deepEqual(await collect({...c,messages:[{role:'user',content:'synthetic'}]}),[{type:'text',delta:'fixture reply'},{type:'finish',reason:'stop'}]);assert.deepEqual(seen,[{path:'/v1/models',version:'2023-06-01',body:''},{path:'/v1/messages',version:'2023-06-01',body:JSON.stringify({model:'fixture-model',messages:[{role:'user',content:'synthetic'}],stream:true,max_tokens:128})}])}finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

test('Anthropic paginates the actual catalog with last_id, preserving destination, auth and query',async()=>{
  let calls=0
  const ids=await listModels(request,async(url,init)=>{
    const u=new URL(url);assert.equal(u.origin,'https://fixture.invalid');assert.equal(u.pathname,'/proxy/v1/models');assert.equal(u.searchParams.get('route'),'synthetic');assert.equal(init.headers['x-api-key'],'fixture-key-only');assert.equal(init.redirect,'error')
    if(++calls===1){assert.equal(u.searchParams.get('after_id'),null);return Response.json({data:[{id:'first'},{id:'cursor&/+'}],last_id:'cursor&/+',has_more:true})}
    assert.equal(u.searchParams.get('after_id'),'cursor&/+');return Response.json({data:[{id:'last'}],last_id:'last',has_more:false})
  });assert.deepEqual(ids,['first','cursor&/+','last']);assert.equal(calls,2)
})
test('Anthropic rejects duplicate, invalid cursor, malformed has_more, page overflow and partial failure',async()=>{
  for(const pages of [[{data:[{id:'a'}],last_id:'b',has_more:true}],[{data:[{id:'a'}],has_more:'true'}],[{data:[{id:'a'}],last_id:'a',has_more:true},{data:[{id:'b'}]}],[{data:[{id:'a'}],last_id:'a',has_more:true},{data:[{id:'a'}],has_more:false}],[{data:[{id:'a'}],last_id:'a',has_more:true},{data:Array.from({length:2000},(_,i)=>({id:'m'+i})),has_more:false}]]){
    let i=0;await assert.rejects(listModels(request,async()=>Response.json(pages[i++])),code('protocol'))
  }
  let calls=0;await assert.rejects(listModels(request,async()=>{const id='m'+(++calls);return Response.json({data:[{id}],last_id:id,has_more:true})}),code('protocol'));assert.equal(calls,100)
  calls=0;await assert.rejects(listModels(request,async()=>++calls===1?Response.json({data:[{id:'a'}],last_id:'a',has_more:true}):new Response('',{status:503})),code('http'))
})
test('Anthropic aggregate byte budget and cancellation apply across pages',async()=>{
  let calls=0;await assert.rejects(listModels(request,async()=>{const id='m'+(++calls);return Response.json({data:[{id,description:'x'.repeat(600000)}],last_id:id,has_more:true})}),code('protocol'));assert.equal(calls,2)
  const c=new AbortController();calls=0;await assert.rejects(listModels({...request,signal:c.signal},async()=>{calls++;c.abort();return Response.json({data:[{id:'a'}],last_id:'a',has_more:true})}),code('cancelled'));assert.equal(calls,1)
})
