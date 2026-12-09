import assert from 'node:assert/strict'
import test from 'node:test'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {listModels} from '../src/model/model-catalog.ts'

const auth={baseUrl:'https://fixture.invalid/custom/v1?api-version=fixture',authentication:'api-key',apiKey:'synthetic-only'}
const json=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json; charset=utf-8'}})
test('model discovery sends only GET catalog, preserves path and query, keeps exact unique IDs',async()=>{
  const ids=await listModels(auth,async(url,init)=>{
    assert.equal(url,'https://fixture.invalid/custom/v1/models?api-version=fixture')
    assert.equal(init.method,'GET')
    assert.equal(init.redirect,'error')
    assert.equal(init.headers.authorization,'Bearer synthetic-only')
    assert.equal(init.body,undefined)
    return json({object:'list',data:[{id:'model-a',description:'ignored'},{id:'模型-🙂'},{id:'model-a'}]})
  })
  assert.deepEqual(ids,['model-a','模型-🙂'])
})

test('real HTTP catalog read never sends conversation or invokes generation',async()=>{
  const requests=[]
  const server=createServer((req,res)=>{
    requests.push([req.method,req.url,req.headers.authorization??null])
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({data:[{id:'local-1'},{id:'local-2'}]}))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  try{
    const result=await listModels({baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',authentication:'none'})
    assert.deepEqual(result,['local-1','local-2'])
    assert.deepEqual(requests,[['GET','/v1/models',null]])
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
})

test('reject insecure credential and query combinations before network access',async()=>{
  for(const c of [{...auth,baseUrl:'http://fixture.invalid/v1'},{baseUrl:'http://fixture.invalid/v1?key=secret',authentication:'none'},{...auth,baseUrl:'https://user:password@fixture.invalid'},{...auth,apiKey:'x\ny'},{...auth,authentication:'none'}]){
    await assert.rejects(listModels(c,async()=>{assert.fail('network called')}),e=>e.code==='invalid-request')
  }
})

test('HTTP and provider errors never expose raw payload or credentials',async()=>{
  await assert.rejects(listModels(auth,async()=>new Response('synthetic-only',{status:401})),e=>e.code==='http'&&e.httpStatus===401&&!e.message.includes('synthetic-only'))
  await assert.rejects(listModels(auth,async()=>{throw new Error('synthetic-only')}),e=>e.code==='transport'&&!e.message.includes('synthetic-only'))
  await assert.rejects(listModels(auth,async()=>json({error:{message:'synthetic-only'},data:[]})),e=>e.code==='protocol'&&!e.message.includes('synthetic-only'))
})

test('empty list valid, malformed, oversized and non-JSON catalogs rejected',async()=>{
  assert.deepEqual(await listModels(auth,async()=>json({data:[]})),[])
  for(const response of [
    json({data:[{id:' ' }]}),json({data:[{id:123}]}),json({data:[{id:'x\ny'}]}),
    json({data:Array.from({length:2001},(_,i)=>({id:'m'+i}))}),
    json({data:[],padding:'x'.repeat(1024*1024)}),
    new Response('not JSON',{headers:{'content-type':'text/html'}})
  ])await assert.rejects(listModels(auth,async()=>response),e=>e.code==='protocol')
})

test('cancelled request does not return a reachable catalog',async()=>{
  const c=new AbortController()
  c.abort()
  await assert.rejects(listModels({...auth,signal:c.signal},async()=>{assert.fail('network called')}),e=>e.code==='cancelled')
  const later=new AbortController()
  await assert.rejects(listModels({...auth,signal:later.signal},async()=>{later.abort();return json({data:[{id:'m'}]})}),e=>e.code==='cancelled')
})
