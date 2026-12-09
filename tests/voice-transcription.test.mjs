import assert from 'node:assert/strict'
import test from 'node:test'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {canTranscribe,saveVoiceTranscription,transcriptionTarget} from '../src/probe/voice-transcription.ts'

const id='11111111-1111-4111-8111-111111111111'
const box=(type,content)=>{const h=Buffer.alloc(8);h.writeUInt32BE(8+content.length);h.write(type,4,'ascii');return Buffer.concat([h,Buffer.from(content)])}
// Synthetic container, not a decodable audio sample or evidence of speech recognition.
const bytes=Buffer.concat([box('ftyp','M4A 0000'),box('mdat',Buffer.from([0,255,13,10,128])),box('moov','tracks')])
const row={id:'audio',conversationId:'c',name:'private-name.m4a',mimeType:'audio/mp4',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),state:'ready'}
const target={endpoint:'https://transcription.invalid/v1/audio/transcriptions',model:'fixture-asr',apiKey:'synthetic-secret'}
const json=(value,headers={})=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json',...headers}})
function fixture(){
  const writes=[]
  const store={async verify(c,id){assert.equal(c,'c');assert.equal(id,'audio');return {row,bytes}},async importFile(...args){writes.push(args);return {id:args[0]}}}
  const input={store,conversationId:'c',sourceId:'audio',sourceSha256:row.sha256,id,target,signal:new AbortController().signal,fetcher:async()=>json({text:'现场记录：下一步检查。🙂'})}
  return {input,writes,run:()=>saveVoiceTranscription(input)}
}
test('transcription target is explicit and refuses unsafe endpoint and credential configurations',()=>{
  assert.deepEqual(transcriptionTarget(target),target)
  for(const endpoint of ['https://u:p@example.invalid/v1/audio/transcriptions','https://example.invalid/v1/audio/transcriptions?k=x','https://example.invalid/v1/audio/transcriptions#x','https://example.invalid/v1/chat/completions','http://example.invalid/v1/audio/transcriptions','https://example.invalid\\@other.invalid/audio/transcriptions']){
    assert.throws(()=>transcriptionTarget({...target,endpoint},true))
  }
  const local={...target,endpoint:'http://127.0.0.1:8080/v1/audio/transcriptions',apiKey:''}
  assert.throws(()=>transcriptionTarget(local));assert.deepEqual(transcriptionTarget(local,true),local)
  assert.throws(()=>transcriptionTarget({...local,apiKey:'key'},true))
  assert.throws(()=>transcriptionTarget({...target,model:'bad\r\nfield'}))
  assert.throws(()=>transcriptionTarget({...target,apiKey:'bad\nkey'}))
})
test('real HTTP receives exact selected audio bytes and only transcription fields; saved text retains provenance',async()=>{
  const requests=[]
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk)
    requests.push({url:req.url,headers:req.headers,body:Buffer.concat(chunks)})
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'现场记录：下一步检查。🙂'}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try{
    const f=fixture()
    f.input.target={...target,endpoint:'http://127.0.0.1:'+server.address().port+'/v1/audio/transcriptions',apiKey:''}
    f.input.fetcher=fetch;f.input.allowLoopback=true
    await f.run()
    assert.equal(requests.length,1)
    const request=requests[0]
    assert.equal(request.url,'/v1/audio/transcriptions')
    assert.equal(request.headers.authorization,undefined);assert.equal(request.headers.cookie,undefined)
    const form=await new Response(request.body,{headers:{'content-type':request.headers['content-type']}}).formData()
    assert.deepEqual([...form.keys()],['model','response_format','file'])
    assert.equal(form.get('model'),'fixture-asr');assert.equal(form.get('response_format'),'json')
    assert.equal(form.get('file').name,'recording.m4a')
    assert.equal(form.get('file').type,'audio/mp4')
    assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()),bytes)
    assert.ok(!request.body.includes(Buffer.from(row.name)))
    assert.equal(f.writes.length,1)
    assert.deepEqual(f.writes[0].slice(0,4),[id,'c','Transcript-'+id+'.txt','text/plain'])
    const [header,text]=new TextDecoder().decode(f.writes[0][4]).split('\n\n')
    const provenance=JSON.parse(header)
    assert.equal(provenance.sourceMaterialId,row.id);assert.equal(provenance.sourceMaterialSha256,row.sha256)
    assert.equal(provenance.endpoint,f.input.target.endpoint);assert.equal(provenance.reviewStatus,'unreviewed')
    assert.equal(text,'现场记录：下一步检查。🙂')
  }finally{await new Promise(resolve=>server.close(resolve))}
})
test('verified source and pre-confirmed hash are required before network',async()=>{
  for(const change of [
    f=>{f.input.sourceSha256='other'},
    f=>{f.input.store.verify=async()=>{throw new Error('wrong conversation')}},
    f=>{f.input.store.verify=async()=>({row:{...row,mimeType:'text/plain'},bytes})},
    f=>{f.input.store.verify=async()=>({row,bytes:bytes.subarray(0,9)})},
  ]){
    const f=fixture();change(f);f.input.fetcher=async()=>assert.fail('must not send')
    await assert.rejects(f.run());assert.deepEqual(f.writes,[])
  }
  assert.equal(canTranscribe({...row,state:'deleting'}),false)
  assert.equal(canTranscribe({...row,size:2*1024*1024+1}),false)
})
test('only selected provider gets bearer key, omitted cookies and redirect refusal; key not saved',async()=>{
  const f=fixture()
  f.input.fetcher=async(url,init)=>{
    assert.equal(url,target.endpoint);assert.equal(init.headers.authorization,'Bearer synthetic-secret')
    assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error')
    return json({text:'test transcript'})
  }
  await f.run();assert.ok(!new TextDecoder().decode(f.writes[0][4]).includes(target.apiKey))
})
test('failure, oversized response, empty, echoed secret, malformed response and cancellation create no transcript',async()=>{
  const failures=[
    ()=>json({text:''}),()=>json({text:123}),()=>json({text:'x',error:{message:'private'}}),
    ()=>json({text:'synthetic-secret'}),()=>json({text:'中'.repeat(22000)}),
    ()=>json({text:'x'},{'content-length':String(256*1024+1)}),
    ()=>new Response('x'.repeat(256*1024+1),{headers:{'content-type':'application/json'}}),
    ()=>new Response('{bad',{headers:{'content-type':'application/json'}}),
    ()=>new Response('not json'),()=>new Response('secret error',{status:403}),
    ()=>new Response(Uint8Array.of(255),{headers:{'content-type':'application/json'}}),
  ]
  for(const failure of failures){
    const f=fixture();f.input.fetcher=async()=>failure()
    await assert.rejects(f.run());assert.deepEqual(f.writes,[])
  }
  const f=fixture(),controller=new AbortController()
  f.input.signal=controller.signal;controller.abort()
  f.input.fetcher=async()=>assert.fail('cancelled must not send')
  await assert.rejects(f.run(),/cancelled/);assert.deepEqual(f.writes,[])
  const g=fixture(),during=new AbortController()
  g.input.signal=during.signal;g.input.fetcher=async()=>{during.abort();return json({text:'late'})}
  await assert.rejects(g.run(),/cancelled/);assert.deepEqual(g.writes,[])
})
