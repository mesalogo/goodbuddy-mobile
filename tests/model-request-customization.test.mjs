import assert from 'node:assert/strict'
import test from 'node:test'
import {modelRequestHeadersSchema,modelRequestBodySchema,mergeModelRequestHeaders,mergeModelRequestBody} from '../src/model/model-request-customization.ts'
import {parseCustomizationDraft} from '../src/model/request-customization.ts'
import {streamDirectChat} from '../src/model/direct-chat.ts'
import {listModels} from '../src/model/model-catalog.ts'

// Upstream ba9de2ac/8a0bf1c Vitest cases adapted to Node test; same assertions/behavior.
test('upstream: bounded headers and reserved or ambiguous names',()=>{
  assert.deepEqual(modelRequestHeadersSchema.parse({'x-tenant-id':'tenant-a','x-routing-mode':''}),{'x-tenant-id':'tenant-a','x-routing-mode':''})
  for(const h of [{Authorization:'Bearer replacement'},{'X-Tenant':'one','x-tenant':'two'},{'x-tenant':'租户甲'},Object.fromEntries(Array.from({length:65},(_,i)=>['x-header-'+i,'value']))])assert.throws(()=>modelRequestHeadersSchema.parse(h))
})
test('upstream: bounded JSON body and reserved top-level fields',()=>{
  const body={temperature:0.2,metadata:{trace:true,tags:['internal',null]}}
  assert.deepEqual(modelRequestBodySchema.parse(body),body)
  for(const b of [{model:'replacement'},{tools:[]},{oversized:'x'.repeat(32769)}])assert.throws(()=>modelRequestBodySchema.parse(b))
})
test('upstream: runtime header and body precedence',()=>{
  assert.deepEqual(Object.fromEntries(mergeModelRequestHeaders({'x-tenant':'custom',accept:'text/plain'},{Accept:'application/json','content-type':'application/json'}).entries()),{accept:'application/json','content-type':'application/json','x-tenant':'custom'})
  assert.deepEqual(mergeModelRequestBody({temperature:0.2,metadata:{source:'custom'}},{temperature:0.8,model:'runtime-model'}),{temperature:0.8,metadata:{source:'custom'},model:'runtime-model'})
})
const url='https://fixture.invalid/v1'
const custom={customHeaders:{'X-Tenant':'fixture-only',Accept:'text/plain'},customBody:{temperature:0.2,metadata:{trace:true}}}
const req={baseUrl:url,model:'fixture-model',authentication:'api-key',apiKey:'fixture-key-only',messages:[{role:'user',content:'hello'}],...custom}
const finish='data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const collect=async(r,fetcher)=>{const out=[];for await(const e of streamDirectChat(r,fetcher))out.push(e);return out}
test('Mobile chat transports custom fields and preserves runtime precedence',async()=>{
  const out=await collect(req,async(u,init)=>{
    assert.equal(u,url+'/chat/completions');assert.equal(init.redirect,'error');assert.equal(init.headers.accept,'text/event-stream');assert.equal(init.headers['x-tenant'],'fixture-only');assert.equal(init.headers.authorization,'Bearer fixture-key-only');assert.deepEqual(JSON.parse(init.body),{...custom.customBody,model:req.model,messages:req.messages,stream:true,n:1});return new Response(finish,{headers:{'content-type':'text/event-stream'}})
  });assert.deepEqual(out,[{type:'finish',reason:'stop'}])
})
test('Mobile model catalog uses custom headers but never sends generation body',async()=>{
  assert.deepEqual(await listModels(req,async(u,init)=>{assert.equal(u,url+'/models');assert.equal(init.method,'GET');assert.equal(init.headers.accept,'application/json');assert.equal(init.headers['x-tenant'],'fixture-only');assert.equal(init.headers.authorization,'Bearer fixture-key-only');assert.equal(init.body,undefined);return new Response(JSON.stringify({data:[{id:'fixture-model'}]}),{headers:{'content-type':'application/json'}})}),['fixture-model'])
})
test('Mobile validates draft and transport inputs before any network request',async()=>{
  assert.deepEqual(parseCustomizationDraft('', '', url),{customHeaders:{},customBody:{}})
  assert.deepEqual(parseCustomizationDraft(JSON.stringify(custom.customHeaders),JSON.stringify(custom.customBody),url),custom)
  for(const [h,b] of [['{','{}'],['null','{}'],['{}','[]'],['{"Authorization":"secret"}','{}'],['{}','{"MODEL":"bad"}'],['{}','{"tools":[]}'],['{}','{"stream_options":{}}'],[' '.repeat(1048577),'{}']])assert.throws(()=>parseCustomizationDraft(h,b,url))
  const noFetch=async()=>assert.fail('must not contact provider')
  for(const bad of [{...req,customHeaders:{Authorization:'replacement'}},{...req,customBody:{MODEL:'replacement'}},{...req,customHeaders:null},{...req,customBody:null},{...req,baseUrl:'http://127.0.0.1:8788/v1',authentication:'none',apiKey:undefined}]){
    await assert.rejects(collect(bad,noFetch),e=>e.code==='invalid-request'&&!e.message.includes('replacement'))
    await assert.rejects(listModels(bad,noFetch),e=>e.code==='invalid-request')
  }
})

test('editor accepts pretty-printed maximum body and full header values, while shared serialized limits still apply',()=>{
  const body={a:'a'.repeat(32760),b:'b'.repeat(32761)}
  assert.equal(Buffer.byteLength(JSON.stringify(body)),65536)
  const headers=Object.fromEntries(Array.from({length:64},(_,i)=>['x-'+i,'é'.repeat(4096)]))
  assert.deepEqual(parseCustomizationDraft(JSON.stringify(headers,null,2),JSON.stringify(body,null,2),url),{customHeaders:headers,customBody:body})
  assert.throws(()=>parseCustomizationDraft('{}',JSON.stringify({...body,c:'x'}),url))
})

test('Desktop gateway text request policy also guards the merged Mobile generation request',async()=>{
  let calls=0
  const fetcher=async()=>{calls++;return new Response(finish,{headers:{'content-type':'text/event-stream'}})}
  for(const customBody of [
    {store:true},{background:true},{web_search_options:{}},{mcp_servers:[]},
    {conversation:'fixture'},{previous_response_id:'fixture'},{service_tier:'priority'},
    {modalities:['text','audio']},{include:['web_search_call.action.sources']},
    {metadata:{type:'input_image'}}
  ])await assert.rejects(collect({...req,customBody},fetcher),e=>e.code==='invalid-request')
  assert.equal(calls,0)
  const allowed={store:false,background:false,service_tier:'default',modalities:['text'],temperature:0.2}
  assert.deepEqual(await collect({...req,customBody:allowed},fetcher),[{type:'finish',reason:'stop'}]);assert.equal(calls,1)
})
