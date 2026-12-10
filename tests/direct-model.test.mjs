import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { SseDataParser, SseFramingError } from '../src/model/sse-data.ts'
import { streamDirectChat, DirectChatError } from '../src/model/direct-chat.ts'
import { buildRuntimeHistory, cancelledResponseMarker } from '../src/shared/portable/runtime-history.ts'
import { createOpenAIChatCompletionsUrl } from '../src/model/openai-endpoint.ts'

const request = {baseUrl:'https://model.example/proxy/v1?api-version=2024-02-01', model:'test-model', authentication:'none', messages:[{role:'user',content:'Hello'}]}
const choice = (delta={}, finish_reason=null) => JSON.stringify({choices:[{index:0,delta,finish_reason}]})
const event = data => 'data: '+data+'\r\n\r\n'
const end = event(choice({},'stop'))+event('[DONE]')
const response = (text, options={}) => new Response(text,{headers:{'content-type':'text/event-stream'},...options})
const collect = async (input=request,fetcher) => {
  const events=[]
  for await(const e of streamDirectChat(input,fetcher))events.push(e)
  return events
}
const fails = code => e => e instanceof DirectChatError && e.code===code

describe('endpoint and SSE framing',()=>{
  it('preserves gateway path and query, strips fragment',()=>assert.equal(createOpenAIChatCompletionsUrl('https://model.example/proxy/v1/?api-version=x#fragment').href,'https://model.example/proxy/v1/chat/completions?api-version=x'))
  it('reassembles CRLF, comments, multiline fields and mixed line endings',()=>{
    const p=new SseDataParser()
    const chunks=[': ping\r','\ndata: first\r','\ndata:second\r\n','\r','\nunknown: a\ndata: next\n\n','data: third\r\r']
    assert.deepEqual(chunks.flatMap(x=>p.push(x)),['first\nsecond','next','third'])
  })
  it('does not dispatch incomplete event',()=>assert.deepEqual(new SseDataParser().push('data: unfinished\n'),[]))
  it('bounds a single line and accumulated multiline event',()=>{
    assert.throws(()=>new SseDataParser().push('x'.repeat(1024*1024+1)),SseFramingError)
    const p=new SseDataParser()
    p.push('data: '+'x'.repeat(600000)+'\n')
    assert.throws(()=>p.push('data: '+'x'.repeat(600000)+'\n'),SseFramingError)
  })
})

describe('direct model transport',()=>{
  it('sends text messages, bearer auth and gateway query; handles split UTF-8 and reasoning',async()=>{
    const bytes=new TextEncoder().encode(event(choice({role:'assistant'}))+event(choice({reasoning_content:'思考'}))+event(choice({content:'你好🙂'}))+event(choice({},'stop'))+event(JSON.stringify({choices:[],usage:{total_tokens:4}}))+event('[DONE]'))
    const stream=new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close()}})
    const got=await collect({...request,authentication:'api-key',apiKey:'fixture-not-a-real-key'},async(url,init)=>{
      assert.equal(url,'https://model.example/proxy/v1/chat/completions?api-version=2024-02-01')
      assert.equal(init.headers.authorization,'Bearer fixture-not-a-real-key')
      assert.equal(init.redirect,'error')
      assert.deepEqual(JSON.parse(init.body),{model:'test-model',messages:request.messages,stream:true,n:1})
      return response(stream)
    })
    assert.deepEqual(got,[{type:'reasoning',delta:'思考'},{type:'text',delta:'你好🙂'},{type:'usage',usage:{reportedTotalTokens:4}},{type:'finish',reason:'stop'}])
  })
  it('keeps partial output but rejects EOF without terminal marker',async()=>{
    const got=[]
    await assert.rejects(async()=>{for await(const e of streamDirectChat(request,async()=>response(event(choice({content:'partial'}))+event(choice({},'stop')))))got.push(e)},fails('interrupted'))
    assert.deepEqual(got,[{type:'text',delta:'partial'}])
  })
  it('reports length and content filtering as distinct finish reasons',async()=>{
    for(const reason of ['length','content_filter']) assert.deepEqual(await collect(request,async()=>response(event(choice({},reason))+event('[DONE]'))),[{type:'finish',reason}])
  })
  it('does not accept DONE without finish reason',async()=>assert.rejects(collect(request,async()=>response(event('[DONE]'))),fails('protocol')))
  it('rejects malformed JSON, choice shape and post-finish content',async()=>{
    for(const text of [event('{oops'),event(JSON.stringify({choices:[{index:1,delta:{content:'x'}}]})),event(choice({},'stop'))+event(choice({content:'late'}))+event('[DONE]')])
      await assert.rejects(collect(request,async()=>response(text)),fails('protocol'))
  })
  it('rejects unsupported tool calls rather than falsely completing',async()=>assert.rejects(collect(request,async()=>response(event(choice({tool_calls:[{index:0}]}))+end)),fails('unsupported-output')))
  it('does not leak raw provider errors or credentials',async()=>{
    const secret='sensitive fixture string'
    await assert.rejects(collect(request,async()=>response(event(JSON.stringify({error:{message:secret}})))),e=>fails('provider-error')(e)&&!e.message.includes(secret))
    await assert.rejects(collect(request,async()=>{throw Error(secret)}),e=>fails('transport')(e)&&!e.message.includes(secret))
    await assert.rejects(collect(request,async()=>new Response(secret,{status:401})),e=>fails('http')(e)&&e.httpStatus===401&&!e.message.includes(secret))
  })
  it('rejects non-SSE and malformed UTF-8',async()=>{
    await assert.rejects(collect(request,async()=>new Response('{}',{headers:{'content-type':'application/json'}})),fails('protocol'))
    await assert.rejects(collect(request,async()=>response(Uint8Array.of(0xff))),fails('protocol'))
  })
  it('validates URL/authentication before network access',async()=>{
    const noFetch=async()=>{assert.fail('must not connect')}
    for(const input of [{...request,baseUrl:'file:///tmp/x'},{...request,baseUrl:'https://user:password@model.example/v1'},{...request,baseUrl:'http://model.example/v1',authentication:'api-key',apiKey:'fixture'},{...request,authentication:'api-key',apiKey:''},{...request,authentication:'none',apiKey:'fixture'},{...request,messages:[]}])
      await assert.rejects(collect(input,noFetch),fails('invalid-request'))
  })
  it('reports cancellation before a request and cancels reader when caller exits',async()=>{
    const ac=new AbortController()
    ac.abort()
    await assert.rejects(collect({...request,signal:ac.signal},async()=>assert.fail('must not connect')),fails('cancelled'))
    let cancelled=false
    const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(event(choice({content:'one'}))))},cancel(){cancelled=true}})
    for await(const e of streamDirectChat(request,async()=>response(stream))){assert.equal(e.type,'text');break}
    assert.equal(cancelled,true)
  })
  it('does not report completion when the caller cancels after a partial delta',async()=>{
    const controller=new AbortController()
    const got=[]
    await assert.rejects(async()=>{
      for await(const e of streamDirectChat({...request,signal:controller.signal},async()=>response(event(choice({content:'partial'}))+end))){
        got.push(e)
        controller.abort()
      }
    },fails('cancelled'))
    assert.deepEqual(got,[{type:'text',delta:'partial'}])
  })
  it('carries interrupted conversation history into the next actual request body',async()=>{
    const history=buildRuntimeHistory([
      {id:'1',role:'user',content:'first',state:'complete'},
      {id:'2',role:'assistant',content:'half',state:'error',terminalStatus:'cancelled'},
      {id:'3',role:'user',content:'continue',state:'complete'}
    ])
    const got=await collect({...request,messages:history},async(_url,init)=>{
      assert.deepEqual(JSON.parse(init.body).messages,[
        {role:'user',content:'first'},
        {role:'assistant',content:'half\n\n'+cancelledResponseMarker},
        {role:'user',content:'continue'}
      ])
      return response(event(choice({content:'continued'}))+end)
    })
    assert.deepEqual(got,[{type:'text',delta:'continued'},{type:'finish',reason:'stop'}])
  })
  it('performs real local HTTP streaming without an external account',async()=>{
    let observed
    const server=createServer(async(req,res)=>{
      let body=''
      for await(const part of req)body+=part
      observed={url:req.url,method:req.method,auth:req.headers.authorization,body:JSON.parse(body)}
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'})
      res.write(event(choice({content:'实测'})))
      res.end(end)
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    try{
      const got=await collect({...request,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1?probe=1'})
      assert.deepEqual(got,[{type:'text',delta:'实测'},{type:'finish',reason:'stop'}])
      assert.deepEqual(observed,{url:'/v1/chat/completions?probe=1',method:'POST',auth:undefined,body:{model:'test-model',messages:request.messages,stream:true,n:1}})
    }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
  })
})

it('restricts structured input to inline current-user image parts and safe destinations',async()=>{
  const parts=[{type:'text',text:'inspect'},{type:'text',text:'source'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]
  const user={role:'user',content:parts}
  for(const input of [
    {...request,messages:[{role:'system',content:parts}]},
    {...request,messages:[user,...request.messages]},
    {...request,messages:[{role:'user',content:[parts[0],parts[1],{type:'image_url',image_url:{url:'https://example.invalid/image.png'}}]}]},
    {...request,messages:[{role:'user',content:[parts[0],parts[1],{type:'image_url',image_url:{url:'data:image/png;base64,a==='}}]}]},
    {...request,messages:[{role:'user',content:[parts[0],parts[1]]}]},
    {...request,messages:[user],baseUrl:'http://192.168.1.1/v1'},
    {...request,messages:[user],baseUrl:'http://localhost/v1?secret=fixture'},
  ]) await assert.rejects(collect(input,async()=>assert.fail('unexpected request')),fails('invalid-request'))
})
