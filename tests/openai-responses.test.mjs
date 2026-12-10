import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {streamDirectChat} from '../src/model/direct-chat.ts'
import {listModels} from '../src/model/model-catalog.ts'
const request={baseUrl:'https://fixture.invalid/v1?route=synthetic',model:'fixture-model',protocol:'openai-responses',authentication:'api-key',apiKey:'fixture-only',messages:[{role:'system',content:'system note'},{role:'user',content:'first'},{role:'assistant',content:'answer'},{role:'user',content:'next'}],customBody:{temperature:0.2},customHeaders:{'X-Tenant':'fixture'}}
const delta=(text)=>({type:'response.output_text.delta',delta:text})
const item=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]})
const completed=(output)=>({type:'response.completed',response:{status:'completed',output}})
const incomplete=(reason,output)=>({type:'response.incomplete',response:{status:'incomplete',incomplete_details:{reason},output}})
const frame=events=>events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join('')
const resp=events=>new Response(frame(events),{headers:{'content-type':'text/event-stream'}})
const collect=async(r,f)=>{const out=[];for await(const e of streamDirectChat(r,f))out.push(e);return out}
const code=c=>e=>e.code===c&&!e.message.includes('fixture-only')
test('Responses uses inherited endpoint, separate instructions and input, bearer auth, local-history policy and distinct terminal',async()=>{
 const events=[{type:'response.created',response:{status:'in_progress'}},{type:'response.reasoning_summary_text.delta',delta:'思考'},delta('答'),completed([{type:'reasoning',summary:[{type:'summary_text',text:'思考'}]},item('答案')])];const bytes=new TextEncoder().encode(frame(events));const body=new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close()}})
 assert.deepEqual(await collect(request,async(url,init)=>{assert.equal(url,'https://fixture.invalid/v1/responses?route=synthetic');assert.equal(init.headers.authorization,'Bearer fixture-only');assert.equal(init.headers['x-tenant'],'fixture');assert.equal(init.headers.accept,'text/event-stream');assert.equal(init.redirect,'error');assert.deepEqual(JSON.parse(init.body),{temperature:0.2,model:'fixture-model',instructions:'system note',input:request.messages.slice(1),stream:true,store:false,background:false});return new Response(body,{headers:{'content-type':'text/event-stream'}})}),[{type:'reasoning',delta:'思考'},{type:'text',delta:'答'},{type:'text',delta:'案'},{type:'finish',reason:'stop'}])
})
test('Responses distinguishes incomplete, refusal, failed, unsupported output, missing terminal and inconsistent terminal',async()=>{
 for(const [reason,expected] of [['max_output_tokens','length'],['content_filter','content_filter']])assert.deepEqual(await collect(request,async()=>resp([delta('part'),incomplete(reason,[item('part')])])),[{type:'text',delta:'part'},{type:'finish',reason:expected}])
 assert.deepEqual(await collect(request,async()=>resp([completed([{type:'message',role:'assistant',content:[{type:'refusal',refusal:'no'}]}])])),[{type:'finish',reason:'content_filter'}])
 for(const [events,c] of [[[delta('part')],'interrupted'],[[{type:'response.refusal.delta',delta:'no'},completed([item('yes')])],'protocol'],[[delta('part'),completed([item('different')])],'protocol'],[[{type:'response.completed',response:{status:'in_progress',output:[]}}],'protocol'],[[{type:'response.failed',response:{error:{message:'fixture-only'}}}],'provider-error'],[[completed([{type:'function_call',name:'fixture'}])],'unsupported-output'],[[{type:'response.output_item.added',item:{type:'web_search_call'}}],'unsupported-output'],[[incomplete('unknown',[])],'unsupported-output']])await assert.rejects(collect(request,async()=>resp(events)),code(c))
 await assert.rejects(collect(request,async()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})),code('protocol'))
})
test('Responses image input explicit opt-in and inherited request policy enforced before sending',async()=>{
 const messages=[{role:'user',content:[{type:'text',text:'question'},{type:'text',text:'source'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]
 await assert.rejects(collect({...request,messages},async()=>assert.fail('disabled image')),code('invalid-request'))
 assert.deepEqual(await collect({...request,messages,supportsImageInput:true},async(_,init)=>{assert.deepEqual(JSON.parse(init.body).input,[{role:'user',content:[{type:'input_text',text:'question'},{type:'input_text',text:'source'},{type:'input_image',image_url:'data:image/png;base64,AAAA'}]}]);return resp([completed([item('ok')])])}),[{type:'text',delta:'ok'},{type:'finish',reason:'stop'}])
 for(const customBody of [{store:true},{background:true},{previous_response_id:'fixture'},{tools:[]},{input:[]},{instructions:'override'}])await assert.rejects(collect({...request,customBody},async()=>assert.fail('invalid request')),code('invalid-request'))
 const c=new AbortController();c.abort();await assert.rejects(collect({...request,signal:c.signal},async()=>assert.fail('cancelled')),code('cancelled'))
})
test('actual loopback Responses catalog and POST use distinct endpoint with no provider account',async()=>{
 const seen=[];const server=createServer(async(req,res)=>{const chunks=[];for await(const b of req)chunks.push(b);seen.push({path:req.url,raw:Buffer.concat(chunks).toString()});if(req.url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture-model'}]}));return}res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame([delta('fixture'),completed([item('fixture')])]))});server.listen(0,'127.0.0.1');await once(server,'listening');try{const c={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'fixture-model',protocol:'openai-responses',authentication:'none'};assert.deepEqual(await listModels(c),['fixture-model']);assert.deepEqual(await collect({...c,messages:[{role:'user',content:'synthetic'}]}),[{type:'text',delta:'fixture'},{type:'finish',reason:'stop'}]);assert.deepEqual(seen,[{path:'/v1/models',raw:''},{path:'/v1/responses',raw:JSON.stringify({model:'fixture-model',input:[{role:'user',content:'synthetic'}],stream:true,store:false,background:false})}])}finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})
