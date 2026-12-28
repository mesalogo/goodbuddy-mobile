import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openChatStore,runStoredChat} from '../src/probe/direct-chat-store.ts'
import {openLocalMaterials} from '../src/probe/local-materials.ts'
import {prepareMaterialWorkspace} from '../src/probe/material-workspace.ts'
import {streamDirectChat,streamDirectToolRound} from '../src/model/direct-chat.ts'
import {mobileAgentEventSchema} from '../src/probe/contracts.ts'
const connection={baseUrl:'https://fixture.invalid/v1',model:'fixture',authentication:'none',requestUsage:true}
const frame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
const choice=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]})
const usage=(input,output)=>({choices:[],usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output}})
const response=(...xs)=>new Response(xs.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
const toolFrame=(id='call-1',path='chosen/Source.txt',name='workspace_read_text',done=true,argumentsString=JSON.stringify({path,offset:2,limit:1}))=>{
 const events=[choice({tool_calls:[{index:0,id,type:'function',function:{name,arguments:argumentsString.slice(0,10)}}]}),choice({tool_calls:[{index:0,function:{arguments:argumentsString.slice(10)}}]}),choice({},'tool_calls'),usage(12,3)]
 if(done)events.push('[DONE]')
 return events
}
const answer=(content='Verified evidence')=>[choice({content}),choice({},'stop'),usage(22,4),'[DONE]']
async function fixture(fn){
 const dir=mkdtempSync(join(tmpdir(),'gb-direct-tools-'));const root=join(dir,'files');const path=join(dir,'chat.db');let raw,store,materials,reads=[]
 const files={async write(id,name,bytes){mkdirSync(join(root,id),{recursive:true});writeFileSync(join(root,id,name),bytes,{flag:'wx'})},async read(id,name){reads.push(id+'/'+name);return new Uint8Array(readFileSync(join(root,id,name)))},async remove(id){rmSync(join(root,id),{recursive:true,force:true})},async digest(bytes){return createHash('sha256').update(bytes).digest('hex')}}
 async function open(){raw=new DatabaseSync(path);const db={async execAsync(sql){raw.exec(sql)},async runAsync(sql,...p){return raw.prepare(sql).run(...p)},async getAllAsync(sql,...p){return raw.prepare(sql).all(...p).map(r=>({...r}))}};store=await openChatStore(db);materials=await openLocalMaterials(db,files)}
 try{await open();await store.createConversation('c','Fixture');await store.createConversation('other','Other')
 const enc=new TextEncoder();await materials.importFile('chosen','c','Source.txt','text/plain',enc.encode('first\nEVIDENCE-2373-EXACT\nlast\n'));await materials.importFile('unselected','c','Secret.txt','text/plain',enc.encode('UNSELECTED-PRIVATE'));await materials.importFile('other-file','other','Other.txt','text/plain',enc.encode('OTHER-CONVERSATION'));reads=[]
 await fn({get store(){return store},get materials(){return materials},get raw(){return raw},reads,root,async reopen(){raw.close();await open()}})
 }finally{raw?.close();rmSync(dir,{recursive:true,force:true})}
}
const send=(f,options={})=>runStoredChat({store:f.store,conversationId:'c',id:randomUUID(),prompt:'Read evidence',connection,materials:{store:f.materials,ids:['chosen']},readOnlyTools:true,...options})
test('real loopback tool round only sends manifest first, reads actual disk page, replays exact tool call/result, persists AgentEvent and separate call usage',()=>fixture(async f=>{
 const requests=[]
 const server=createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);requests.push(JSON.parse(Buffer.concat(chunks).toString()));res.writeHead(200,{'content-type':'text/event-stream'});res.end((requests.length===1?toolFrame():answer()).map(frame).join(''))})
 server.listen(0,'127.0.0.1');await once(server,'listening');try{
 const rows=await send(f,{connection:{...connection,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}});assert.equal(rows[0].status,'complete');assert.equal(rows[0].answer,'Verified evidence');assert.equal(requests.length,2)
 const first=requests[0],next=requests[1];assert.equal(first.tools[0].function.name,'workspace_read_text');assert.equal(first.parallel_tool_calls,false);assert.equal(first.tool_choice,'auto');assert.equal(first.messages.length,1)
 const manifest=JSON.parse(first.messages[0].content);assert.equal(manifest.workspace_files[0].path,'chosen/Source.txt');assert.ok(!JSON.stringify(first).includes('EVIDENCE-2373-EXACT'));assert.ok(!JSON.stringify(first).includes('Secret.txt'))
 assert.deepEqual(next.messages.slice(0,1),first.messages);assert.deepEqual(next.messages[1].tool_calls,[{id:'call-1',type:'function',function:{name:'workspace_read_text',arguments:JSON.stringify({path:'chosen/Source.txt',offset:2,limit:1})}}]);assert.deepEqual(next.messages[2],{role:'tool',tool_call_id:'call-1',content:'2: EVIDENCE-2373-EXACT\n[lines 2-2; more available]'})
 assert.deepEqual(f.reads,['chosen/Source.txt','chosen/Source.txt'])
 const trace=rows[0].toolTrace;assert.equal(trace.activities[0].state,'completed');assert.equal(trace.activities[0].requestId,rows[0].id);assert.equal(trace.activities[0].output,next.messages[2].content);assert.ok(mobileAgentEventSchema.safeParse(trace.activities[0]).success)
 assert.deepEqual(trace.modelCalls,[{round:1,usage:{inputTokens:12,outputTokens:3,reportedTotalTokens:15},terminal:'tool_calls'},{round:2,usage:{inputTokens:22,outputTokens:4,reportedTotalTokens:26},terminal:'stop'}]);assert.deepEqual(rows[0].usage,trace.modelCalls[1].usage);assert.deepEqual(rows[0].requestContext.toolScope,{name:'workspace_read_text',paths:['chosen/Source.txt']})
 await f.reopen();assert.deepEqual(await f.store.list('c'),rows);assert.equal((await f.store.list('other')).length,0)
 let sent=false;await send(f,{readOnlyTools:false,materials:undefined,fetcher:async(_,init)=>{sent=true;const b=JSON.parse(init.body);assert.equal(b.tools,undefined);assert.ok(b.messages.every(m=>m.role!=='tool'&&m.tool_calls===undefined));assert.ok(!JSON.stringify(b).includes('EVIDENCE-2373-EXACT'));return response(...answer())}});assert.equal(sent,true)
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
}))
test('unselected, absolute, traversal and unknown tool requests are recoverable; no out-of-scope read or content',()=>fixture(async f=>{
 const workspace=await prepareMaterialWorkspace({store:f.materials,conversationId:'c',ids:['chosen'],prompt:'scope'})
 for(const [path,name] of [['unselected/Secret.txt','workspace_read_text'],['other-file/Other.txt','workspace_read_text'],['../chosen/Source.txt','workspace_read_text'],['/chosen/Source.txt','workspace_read_text'],['chosen/Source.txt','process_execute']]){
  const result=await workspace.call({id:'x',name,arguments:JSON.stringify({path})},new AbortController().signal);assert.equal(result.state,'recoverable');assert.equal(JSON.parse(result.result).ok,false)
 }
 assert.deepEqual(f.reads,['chosen/Source.txt'])
 await assert.rejects(prepareMaterialWorkspace({store:f.materials,conversationId:'c',ids:['other-file'],prompt:'scope'}))
 let calls=0
 const rows=await send(f,{fetcher:async(_,init)=>{calls++;const b=JSON.parse(init.body)
 if(calls===1)return response(...toolFrame('wrong','unselected/Secret.txt'))
 if(calls===2){assert.equal(JSON.parse(b.messages.at(-1).content).recoverable,true);assert.ok(!JSON.stringify(b).includes('UNSELECTED-PRIVATE'));return response(...toolFrame('correct'))}
 assert.match(b.messages.at(-1).content,/EVIDENCE-2373-EXACT/);return response(...answer())
 }})
 assert.equal(calls,3);assert.deepEqual(rows[0].toolTrace.activities.map(a=>a.state),['recoverable','completed'])
}))
test('source is verified again before read; modified bytes are not disclosed',()=>fixture(async f=>{
 let calls=0
 const rows=await send(f,{fetcher:async(_,init)=>{calls++;if(calls===1){writeFileSync(join(f.root,'chosen','Source.txt'),'CHANGED-PRIVATE');return response(...toolFrame())}
 const b=JSON.parse(init.body);assert.equal(JSON.parse(b.messages.at(-1).content).recoverable,true);assert.ok(!JSON.stringify(b).includes('CHANGED-PRIVATE'));return response(...answer())
 }})
 assert.equal(calls,2);assert.equal(rows[0].toolTrace.activities[0].state,'recoverable');assert.equal(rows[0].status,'complete')
}))
test('incomplete stream, conflicting identities and missing tool terminal never dispatch tool',()=>fixture(async f=>{
 for(const frames of [toolFrame('incomplete','chosen/Source.txt','workspace_read_text',false),[choice({tool_calls:[{index:0,id:'a',function:{name:'workspace_read_text',arguments:'{}'}}]}),choice({tool_calls:[{index:0,id:'b',function:{arguments:''}}]}),choice({},'tool_calls'),'[DONE]'],[choice({tool_calls:[{index:0,id:'c',function:{name:'workspace_read_text',arguments:'{}'}}]}),choice({},'stop'),'[DONE]']]){
 const rows=await send(f,{fetcher:async()=>response(...frames),includeHistory:false});assert.notEqual(rows.at(-1).status,'complete');assert.equal(rows.at(-1).toolTrace.activities.length,0)
 }
 assert.deepEqual(f.reads,['chosen/Source.txt','chosen/Source.txt','chosen/Source.txt'])
}))
test('duplicate tool call IDs and round budget stop without replay or a fifth read',()=>fixture(async f=>{
 let count=0
 const a=await send(f,{fetcher:async()=>{count++;return response(...toolFrame('same'))}});assert.equal(count,2);assert.equal(a.at(-1).status,'failed');assert.equal(a.at(-1).toolTrace.activities.length,1)
 count=0;const b=await send(f,{fetcher:async()=>response(...toolFrame('call-'+(++count))),includeHistory:false});assert.equal(count,5);assert.equal(b.at(-1).status,'failed');assert.equal(b.at(-1).toolTrace.activities.length,4);assert.equal(b.at(-1).toolTrace.modelCalls.length,5)
}))
test('cancel before read and interrupted recovery preserve real receipts and never replay',()=>fixture(async f=>{
 const c=new AbortController();let calls=0
 const rows=await send(f,{connection:{...connection,signal:c.signal},fetcher:async()=>{calls++;return response(...toolFrame())},onCommitted:rows=>{if(rows.at(-1)?.toolTrace?.activities.at(-1)?.state==='running')c.abort()}})
 assert.equal(calls,1);assert.equal(rows.at(-1).status,'cancelled');assert.equal(rows.at(-1).toolTrace.activities[0].state,'failed');assert.equal(rows.at(-1).toolTrace.activities[0].output,undefined);assert.deepEqual(f.reads,['chosen/Source.txt'])
 const id=randomUUID();await f.store.begin('c',id,'crash');await f.store.recordToolTrace('c',id,{activities:[{requestId:id,type:'tool',callId:'unknown',name:'workspace_read_text',state:'running',summary:'Read selected workspace text',input:'{}'}],modelCalls:[{round:1,usage:null,terminal:'tool_calls'}]})
 await f.reopen();await f.store.recoverAll();const recovered=(await f.store.list('c')).at(-1);assert.equal(recovered.status,'interrupted');assert.equal(recovered.toolTrace.activities[0].state,'failed');assert.match(recovered.toolTrace.activities[0].error,/not confirmed/);assert.equal(recovered.toolTrace.activities[0].output,undefined)
}))
test('byte pagination preserves UTF-8 boundary and long-line continuation',()=>fixture(async f=>{
 const text='字'.repeat(6000)+'\nEnd';await f.materials.importFile('long','c','Long.txt','text/plain',new TextEncoder().encode(text))
 const w=await prepareMaterialWorkspace({store:f.materials,conversationId:'c',ids:['long'],prompt:'read'})
 const read=async args=>w.call({id:'x',name:'workspace_read_text',arguments:JSON.stringify({path:'long/Long.txt',...args})},new AbortController().signal)
 const first=await read({offset:1,limit:1});assert.equal(first.state,'completed');assert.match(first.result,/line truncated/)
 const bytes=await read({offsetBytes:0});assert.equal(bytes.state,'completed');const offset=Number(/continue with offsetBytes=(\d+)/u.exec(bytes.result)[1]);assert.equal(offset%3,0)
 const rest=await read({offsetBytes:offset});assert.equal(rest.state,'completed');assert.match(rest.result,/end of file/)
 assert.equal((await read({offsetBytes:1})).state,'recoverable')
}))
test('insecure tool endpoints fail before network',()=>fixture(async f=>{
 await assert.rejects(send(f,{connection:{...connection,baseUrl:'http://remote.invalid/v1'},fetcher:async()=>assert.fail('unsafe endpoint sent')}))
 assert.equal((await f.store.list('c')).length,0)
}))

const aStart={type:'message_start',message:{role:'assistant',content:[],stop_reason:null,usage:{input_tokens:12,output_tokens:0}}}
const aBlock=(index,content_block)=>({type:'content_block_start',index,content_block})
const aDelta=(index,delta)=>({type:'content_block_delta',index,delta})
const aStop=index=>({type:'content_block_stop',index})
const aEnd=reason=>[{type:'message_delta',delta:{stop_reason:reason},usage:{output_tokens:4}},{type:'message_stop'}]
const aTool=(id,path='chosen/Source.txt',input={path,offset:2,limit:1})=>{
 const args=JSON.stringify(input)
 return [aStart,aBlock(0,{type:'thinking',thinking:'',signature:''}),aDelta(0,{type:'thinking_delta',thinking:'inspect'}),aDelta(0,{type:'signature_delta',signature:'fixture-signature'}),aStop(0),aBlock(1,{type:'tool_use',id,name:'workspace_read_text',input:{}}),aDelta(1,{type:'input_json_delta',partial_json:args.slice(0,12)}),aDelta(1,{type:'input_json_delta',partial_json:args.slice(12)}),aStop(1),...aEnd('tool_use')]
}
const aAnswer=[aStart,aBlock(0,{type:'text',text:''}),aDelta(0,{type:'text_delta',text:'Verified evidence'}),aStop(0),...aEnd('end_turn')]
const rReason={type:'reasoning',id:'rs_fixture',summary:[{type:'summary_text',text:'inspect'}],encrypted_content:'fixture-encrypted'}
const rTool=(call_id,path='chosen/Source.txt',input={path,offset:2,limit:1})=>{
 const item={type:'function_call',id:'fc_'+call_id,call_id,name:'workspace_read_text',arguments:JSON.stringify(input),status:'completed'}
 return [{type:'response.output_item.added',output_index:0,item:{...rReason,summary:[]}},{type:'response.output_item.done',output_index:0,item:rReason},
 {type:'response.output_item.added',output_index:1,item:{...item,status:'in_progress',arguments:''}},
 ...[item.arguments.slice(0,12),item.arguments.slice(12)].map(delta=>({type:'response.function_call_arguments.delta',output_index:1,item_id:item.id,delta})),
 {type:'response.function_call_arguments.done',output_index:1,item_id:item.id,arguments:item.arguments,name:item.name},
 {type:'response.output_item.done',output_index:1,item},
 {type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[rReason,item],usage:{input_tokens:12,output_tokens:4,total_tokens:16}}}]
}
const rAnswer=[{type:'response.output_text.delta',delta:'Verified evidence'},{type:'response.completed',response:{id:'resp_final',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Verified evidence'}]}],usage:{input_tokens:22,output_tokens:4,total_tokens:26}}}]
for(const [protocol,makeTool,final] of [['anthropic-messages',aTool,aAnswer],['openai-responses',rTool,rAnswer]]){
 const config={...connection,protocol,requestUsage:undefined}
 test(protocol+' real HTTP tool rounds: scoped denial, exact protocol replay, disk result, durable receipts and ordinary chat isolation',()=>fixture(async f=>{
  const requests=[]
  const server=createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);requests.push({url:req.url,headers:req.headers,body:JSON.parse(Buffer.concat(chunks).toString())});res.writeHead(200,{'content-type':'text/event-stream'});res.end((requests.length===1?makeTool('bad','../outside'):requests.length===2?makeTool('good'):final).map(frame).join(''))})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  try{
   const local={...config,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}
   const rows=await send(f,{connection:local})
   assert.equal(rows[0].status,'complete',JSON.stringify(rows[0].diagnostic));assert.equal(rows[0].answer,'Verified evidence');assert.equal(requests.length,3)
   const [first,second,third]=requests.map(r=>r.body)
   assert.ok(!JSON.stringify(first).includes('EVIDENCE-2373-EXACT'))
   const expectResult='2: EVIDENCE-2373-EXACT\n[lines 2-2; more available]'
   if(protocol==='anthropic-messages'){
    assert.equal(requests[0].url,'/v1/messages');assert.equal(requests[0].headers['anthropic-version'],'2023-06-01')
    assert.equal(first.tools[0].name,'workspace_read_text');assert.ok(first.tools[0].input_schema);assert.equal(first.tool_choice.disable_parallel_tool_use,true)
    assert.deepEqual(second.messages[1].content,[{type:'thinking',thinking:'inspect',signature:'fixture-signature'},{type:'tool_use',id:'bad',name:'workspace_read_text',input:{path:'../outside',offset:2,limit:1}}])
    const err=second.messages[2].content[0];assert.equal(err.tool_use_id,'bad');assert.equal(err.is_error,true);assert.equal(JSON.parse(err.content[0].text).recoverable,true)
    assert.deepEqual(third.messages.at(-1).content,[{type:'tool_result',tool_use_id:'good',content:[{type:'text',text:expectResult}]}])
   }else{
    assert.equal(requests[0].url,'/v1/responses');assert.equal(first.store,false);assert.equal(first.background,false);assert.equal(first.parallel_tool_calls,false);assert.ok(first.include.includes('reasoning.encrypted_content'));assert.equal(first.tools[0].strict,false)
    assert.deepEqual(second.input[1],rReason);assert.equal(second.input[2].call_id,'bad')
    assert.equal(second.input[3].call_id,'bad');assert.equal(JSON.parse(second.input[3].output[0].text).recoverable,true)
    assert.deepEqual(third.input.at(-1),{type:'function_call_output',call_id:'good',output:[{type:'input_text',text:expectResult}]})
   }
   assert.deepEqual(f.reads,['chosen/Source.txt','chosen/Source.txt'])
   assert.deepEqual(rows[0].toolTrace.activities.map(a=>a.state),['recoverable','completed'])
   assert.deepEqual(rows[0].toolTrace.modelCalls.map(c=>c.terminal),['tool_calls','tool_calls','stop'])
   await f.reopen();assert.deepEqual(await f.store.list('c'),rows)
   await send(f,{connection:local,readOnlyTools:false,materials:undefined});assert.equal(requests.length,4);assert.equal(requests[3].body.tools,undefined);assert.ok(!JSON.stringify(requests[3].body).includes('EVIDENCE-2373-EXACT'))
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
 }))
 test(protocol+' incomplete or conflicting tool terminal never dispatches; normal text adapter rejects tools',()=>fixture(async f=>{
  const full=makeTool('call')
  const bad=protocol==='anthropic-messages'?full.map(x=>x.type==='message_delta'?{...x,delta:{stop_reason:'end_turn'}}:x):full.map(x=>x.type==='response.completed'?{...x,response:{...x.response,output:x.response.output.map(i=>i.type==='function_call'?{...i,call_id:'changed'}:i)}}:x)
  for(const events of [full.slice(0,-1),bad]){
   const rows=await send(f,{connection:config,includeHistory:false,fetcher:async()=>response(...events)})
   assert.notEqual(rows.at(-1).status,'complete');assert.equal(rows.at(-1).toolTrace.activities.length,0)
  }
  await assert.rejects(async()=>{for await(const e of streamDirectChat({...config,messages:[{role:'user',content:'plain'}]},async()=>response(...full))){}},e=>e.code==='unsupported-output')
  assert.deepEqual(f.reads,['chosen/Source.txt','chosen/Source.txt'])
 }))
}

test('explicit remote catalog is encoded without scope widening by all three text protocols',async()=>{
 const names=['workspace_read_text','workspace_rg','workspace_apply_patch','process_execute','output_read','subagent_delegate']
 const scope={maxCalls:12,definitions:names.map(name=>({type:'function',function:{name,description:'Fixture capability',parameters:{type:'object',properties:{path:{type:'string'}},additionalProperties:false}}}))}
 for(const [protocol,final] of [['openai-chat-completions',answer()],['anthropic-messages',aAnswer],['openai-responses',rAnswer]]){
   let calls=0
   for await(const _ of streamDirectToolRound({...connection,protocol,requestUsage:protocol==='openai-chat-completions'?true:undefined,messages:[{role:'user',content:'Fixture'}]},[],async(_url,init)=>{
     const b=JSON.parse(init.body);calls++
     assert.deepEqual(b.tools.map(t=>t.function?.name??t.name),names)
     assert.ok(b.tools.every(t=>JSON.stringify(t.function?.parameters??t.input_schema??t.parameters)===JSON.stringify(scope.definitions[0].function.parameters)))
     return response(...final)
   },scope)){}
   assert.equal(calls,1)
 }
})

const runDigest=async text=>createHash('sha256').update(text).digest('hex')
const runSettings={enabled:true,agentRunEnabled:true,triggerTokens:16000,recentRawTokens:4000}
function highUsage(events,protocol,tokens){
 if(protocol==='openai-chat-completions')return events.map(e=>e.usage?usage(tokens,3):e)
 if(protocol==='anthropic-messages')return events.map(e=>e.type==='message_start'?{...e,message:{...e.message,usage:{input_tokens:tokens,output_tokens:0}}}:e)
 return events.map(e=>e.type==='response.completed'?{...e,response:{...e.response,usage:{input_tokens:tokens,output_tokens:4,total_tokens:tokens+4}}}:e)
}
for(const [protocol,makeTool,finish] of [
 ['openai-chat-completions',(id,path)=>toolFrame(id,path,'workspace_read_text',true,JSON.stringify({path,offsetBytes:0})),answer('Final task complete')],
 ['anthropic-messages',(id,path)=>aTool(id,path,id==='old-round'?{path,offsetBytes:0}:undefined),aAnswer],
 ['openai-responses',(id,path)=>rTool(id,path,id==='old-round'?{path,offsetBytes:0}:undefined),rAnswer]
]){
 test(protocol+' Agent execution compression preserves whole recent protocol pair, base task and immutable durable trace',()=>fixture(async f=>{
  // Two distinct file pages: the earlier one is large, the recent one small.
  // For Anthropic and Responses the existing fixture call reads line 2.
  const content='first\n'+'界'.repeat(4000)+'\nlast'
  await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode(content))
  await f.store.setCompressionSettings('c',runSettings)
  const bodies=[];let summarySource,retainedRecent
  const earlierPath='earlier/Large.txt',recentPath='chosen/Source.txt'
  const opts={connection:{...connection,protocol,requestUsage:protocol==='openai-chat-completions'?true:undefined},materials:{store:f.materials,ids:['earlier','chosen']},includeHistory:false,compression:{digest:runDigest,id:'unused-ordinary',expectedSettings:runSettings}}
  const rows=await send(f,{...opts,fetcher:async(_,init)=>{
   const b=JSON.parse(init.body);bodies.push(b)
   if(bodies.length===1)return response(...makeTool('old-round',earlierPath))
   if(bodies.length===2){assert.ok(JSON.stringify(b).includes('old-round'));return response(...highUsage(makeTool('recent-round',recentPath),protocol,16000))}
   if(bodies.length===3){
     assert.equal(b.tools,undefined);assert.equal(b.tool_choice,undefined)
     const raw=JSON.stringify(b);assert.match(raw,/earlier execution rounds/);assert.ok(raw.includes('old-round'));assert.ok(!raw.includes('recent-round'));assert.ok(!raw.includes('fixture-signature'));assert.ok(!raw.includes('fixture-encrypted'))
     summarySource=JSON.parse(protocol==='openai-responses'?b.input.at(-1).content:b.messages.at(-1).content)
     assert.equal(summarySource.earlierRounds[0].call.id,'old-round')
     // tool-free summary protocol-specific terminal; short factual summary
     return response(...(protocol==='openai-chat-completions'?answer('Earlier selected file read; continue original task.'):finish))
   }
   assert.equal(bodies.length,4);assert.ok(b.tools);const raw=JSON.stringify(b)
   assert.ok(raw.includes('Earlier steps from this Agent run'));assert.ok(raw.includes('Read evidence'));assert.ok(raw.includes('old-round')) // deterministic record index
   if(protocol==='openai-chat-completions'){
     assert.equal(b.messages.filter(m=>m.role==='tool').length,1);assert.equal(b.messages.at(-1).tool_call_id,'recent-round');retainedRecent=b.messages.slice(-2)
   }else if(protocol==='anthropic-messages'){
     assert.deepEqual(b.messages.at(-2).content,[{type:'thinking',thinking:'inspect',signature:'fixture-signature'},{type:'tool_use',id:'recent-round',name:'workspace_read_text',input:{path:recentPath,offset:2,limit:1}}]);assert.equal(b.messages.at(-1).content[0].tool_use_id,'recent-round')
     assert.equal(b.messages.filter(m=>Array.isArray(m.content)&&m.content.some(i=>i.type==='tool_use')).length,1)
   }else{
     assert.deepEqual(b.input.at(-3),rReason);assert.equal(b.input.at(-2).call_id,'recent-round');assert.equal(b.input.at(-1).call_id,'recent-round')
     assert.equal(b.input.filter(i=>i.type==='function_call').length,1);assert.equal(b.store,false);assert.equal(b.background,false)
   }
   return response(...finish)
  }})
  const row=rows.at(-1);assert.equal(row.status,'complete',JSON.stringify(row));assert.equal(row.toolTrace.activities.length,2)
  const c=row.toolTrace.compressions[0];assert.equal(c.state,'complete');assert.deepEqual(c.coveredCallIds,['old-round']);assert.deepEqual(c.recentCallIds,['recent-round'])
  assert.equal(c.sourceDigest,await runDigest(JSON.stringify(summarySource)));assert.equal(c.coveredTraceDigest,await runDigest(JSON.stringify([row.toolTrace.activities[0]])));assert.equal(c.summaryDigest,await runDigest(c.summary));assert.ok(c.estimatedAfterTokens<c.estimatedBeforeTokens)
  assert.equal(row.toolTrace.modelCalls.length,3);assert.equal((await f.store.compressionState('c')).receipts.length,0)
  await f.reopen();assert.deepEqual((await f.store.list('c')).at(-1),row)
 }))
}
test('Agent compression opt-in, summary failure and compressed call identity do not authorize replay',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000}
 const opts={includeHistory:false,compression:{digest:runDigest,id:'none',expectedSettings:settings}}
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const selected={store:f.materials,ids:['earlier']}
 const call=highUsage(toolFrame('once','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000)
 await f.store.setCompressionSettings('c',{...settings,agentRunEnabled:false})
 let n=0
 let rows=await send(f,{...opts,compression:{...opts.compression,expectedSettings:{...settings,agentRunEnabled:false}},materials:selected,fetcher:async(_,init)=>{assert.ok(JSON.parse(init.body).tools);return response(...(++n===1?call:answer()))}})
 assert.equal(rows.at(-1).status,'complete');assert.equal(n,2);assert.equal(rows.at(-1).toolTrace.compressions,undefined)
 await f.store.setCompressionSettings('c',settings);n=0
 rows=await send(f,{...opts,materials:selected,fetcher:async(_,init)=>{n++;if(n===1)return response(...call);assert.equal(JSON.parse(init.body).tools,undefined);return new Response('failed',{status:429})}})
 assert.equal(n,2);assert.equal(rows.at(-1).status,'failed');assert.equal(rows.at(-1).toolTrace.compressions[0].state,'failed');assert.equal(rows.at(-1).toolTrace.activities[0].state,'completed')
 n=0;rows=await send(f,{...opts,materials:selected,fetcher:async(_,init)=>{n++;return response(...(n===1?call:n===2?answer('Earlier read completed.'):call))}})
 assert.equal(n,3);assert.equal(rows.at(-1).status,'failed');assert.equal(rows.at(-1).toolTrace.compressions[0].state,'complete');assert.equal(rows.at(-1).toolTrace.activities.length,1)
}))

test('repeated Agent compression carries prior summary and exact accumulated index, including interrupted receipt recovery',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000};await f.store.setCompressionSettings('c',settings)
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const selected={store:f.materials,ids:['earlier']}
 const call=id=>highUsage(toolFrame(id,'earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000)
 let n=0
 const rows=await send(f,{includeHistory:false,materials:selected,compression:{digest:runDigest,id:'unused',expectedSettings:settings},fetcher:async(_,init)=>{
   n++;const b=JSON.parse(init.body)
   if(n===1)return response(...call('one'))
   if(n===2){assert.equal(b.tools,undefined);return response(...answer('First selected read.'))}
   if(n===3){assert.ok(b.tools);assert.match(JSON.stringify(b),/First selected read/);return response(...call('two'))}
   if(n===4){const source=JSON.parse(b.messages.at(-1).content);assert.equal(b.tools,undefined);assert.equal(source.previousSummary,'First selected read.');assert.equal(source.earlierRounds[0].call.id,'two');assert.deepEqual(source.confirmedToolIndex.map(a=>a.callId),['one','two']);return response(...answer('Both selected reads.'))}
   assert.equal(n,5);assert.match(JSON.stringify(b),/Both selected reads/);assert.ok(!JSON.stringify(b).includes('First selected read.'));assert.equal(b.messages.filter(m=>m.role==='tool').length,0);return response(...answer('Done'))
 }})
 const row=rows.at(-1);assert.equal(row.status,'complete');assert.equal(n,5)
 const [first,second]=row.toolTrace.compressions;assert.deepEqual(first.coveredCallIds,['one']);assert.deepEqual(second.coveredCallIds,['one','two']);assert.equal(second.previousSummaryDigest,first.summaryDigest);assert.equal(second.count,2)
 // Same shape as a process stopped during a summary; source is original tools.
 const id=randomUUID();await f.store.begin('c',id,'interrupted')
 const {summary,summaryDigest,estimatedAfterTokens,...running}=second
 await f.store.recordToolTrace('c',id,{activities:row.toolTrace.activities.map(a=>({...a,requestId:id})),modelCalls:row.toolTrace.modelCalls,compressions:[{...running,state:'running',count:1}]})
 await f.reopen();await f.store.recoverAll()
 const interrupted=(await f.store.list('c')).at(-1);assert.equal(interrupted.status,'interrupted');assert.equal(interrupted.toolTrace.compressions[0].state,'interrupted');assert.equal(interrupted.toolTrace.compressions[0].diagnostic.code,'interrupted');assert.equal(interrupted.toolTrace.activities.length,2)
}))

test('real local HTTP execution compression performs separate tool-free summary then resumes current request',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000}
 await f.store.setCompressionSettings('c',settings)
 const content='first\n'+'界'.repeat(4000)+'\nlast'
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode(content))
 const bodies=[]
 const server=createServer(async(req,res)=>{
   const chunks=[];for await(const c of req)chunks.push(c)
   bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
   const n=bodies.length
   const events=n===1?highUsage(toolFrame('actual','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000):n===2?answer('Selected file read, original task still active.'):answer('Task completed')
   res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(frame).join(''))
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 try{
  const rows=await send(f,{connection:{...connection,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'},materials:{store:f.materials,ids:['earlier']},includeHistory:false,compression:{digest:runDigest,id:'unused',expectedSettings:settings}})
  const row=rows.at(-1);assert.equal(row.status,'complete');assert.equal(row.answer,'Task completed');assert.equal(bodies.length,3)
  assert.ok(bodies[0].tools);assert.equal(bodies[1].tools,undefined);assert.ok(bodies[2].tools)
  const source=JSON.parse(bodies[1].messages.at(-1).content)
  assert.match(source.earlierRounds[0].result,/界{100}/u);assert.ok(!JSON.stringify(bodies[2]).includes('界'.repeat(100)))
  assert.ok(JSON.stringify(bodies[2]).includes('Read evidence'));assert.equal(bodies[2].messages.filter(m=>m.role==='tool').length,0)
  const r=row.toolTrace.compressions[0];assert.equal(r.state,'complete');assert.equal(r.sourceDigest,await runDigest(JSON.stringify(source)));assert.ok(r.estimatedAfterTokens<r.estimatedBeforeTokens)
  assert.equal(row.toolTrace.activities[0].output,source.earlierRounds[0].result)
  await f.reopen();assert.deepEqual((await f.store.list('c')).at(-1),row)
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
}))

test('revoked execution-summary consent after running receipt commit prevents source disclosure',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000}
 await f.store.setCompressionSettings('c',settings)
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const call=highUsage(toolFrame('once','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000)
 let calls=0,revoked=false
 const rows=await send(f,{includeHistory:false,materials:{store:f.materials,ids:['earlier']},
 compression:{digest:runDigest,id:'unused',expectedSettings:settings},
 onCommitted:rows=>{
   if(!revoked&&rows.at(-1)?.toolTrace?.compressions?.[0]?.state==='running'){
     const changed=f.raw.prepare('UPDATE conversation_compression_settings SET settings=? WHERE conversation_id=?').run(JSON.stringify({...settings,agentRunEnabled:false}),'c')
     assert.equal(changed.changes,1);revoked=true
   }
 },
 fetcher:async(_,init)=>{calls++;if(calls===1)return response(...call);return response(...answer('Summary must not be sent after revocation.'))}
 })
 const turn=rows.at(-1)
 assert.equal(revoked,true);assert.equal(calls,1,'no summary request after revocation')
 assert.equal(turn.status,'failed');assert.equal(turn.toolTrace.compressions[0].state,'failed')
 assert.equal(turn.toolTrace.activities.length,1);assert.equal(turn.toolTrace.activities[0].state,'completed')
 await f.reopen();assert.deepEqual((await f.store.list('c')).at(-1),turn)
}))

test('execution summary destination changed during receipt commit prevents summary dispatch',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000,modelSource:{kind:'profile',profileId:'summary'}}
 await f.store.setCompressionSettings('c',settings)
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const call=highUsage(toolFrame('once','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000)
 let calls=0,changed=false,resolutions=0
 const rows=await send(f,{includeHistory:false,materials:{store:f.materials,ids:['earlier']},
 compression:{digest:runDigest,id:'unused',expectedSettings:settings,resolveSummaryProfile:async id=>{
   assert.equal(id,'summary');resolutions++
   return {...connection,model:changed?'changed-summary':'reviewed-summary'}
 }},
 onCommitted:rows=>{if(rows.at(-1)?.toolTrace?.compressions?.[0]?.state==='running')changed=true},
 fetcher:async()=>{calls++;return response(...(calls===1?call:answer('Unexpected summary request.')))}
 })
 const turn=rows.at(-1)
 assert.equal(changed,true);assert.equal(resolutions,2);assert.equal(calls,1)
 assert.equal(turn.status,'failed');assert.equal(turn.toolTrace.compressions[0].state,'failed')
 assert.equal(turn.toolTrace.activities[0].state,'completed')
 assert.equal(turn.toolTrace.compressions[0].model,'reviewed-summary')
 assert.equal(turn.toolTrace.compressions[0].usage,null)
}))

test('execution compression without provider usage estimates the next serialized request including the completed tool result',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000};await f.store.setCompressionSettings('c',settings)
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const call=toolFrame('large-no-usage','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})).filter(e=>typeof e==='string'||!e.usage)
 const bodies=[]
 const rows=await send(f,{includeHistory:false,materials:{store:f.materials,ids:['earlier']},compression:{digest:runDigest,id:'unused',expectedSettings:settings},fetcher:async(_,init)=>{
   const b=JSON.parse(init.body);bodies.push(b)
   if(bodies.length===1)return response(...call)
   if(!b.tools){const source=JSON.parse(b.messages.at(-1).content);assert.match(source.earlierRounds[0].result,/界{100}/u);return response(...answer('Selected file read.'))}
   return response(...answer('Done'))
 }})
 const row=rows.at(-1);assert.equal(row.status,'complete');assert.equal(bodies.length,3,'large completed tool result should trigger summary before next model round')
 assert.equal(bodies[1].tools,undefined);assert.ok(bodies[2].tools);assert.equal(bodies[2].messages.filter(m=>m.role==='tool').length,0)
 const receipt=row.toolTrace.compressions[0];assert.equal(receipt.state,'complete');assert.equal(receipt.triggerMetric.source,'estimated');assert.equal(receipt.triggerMetric.tokens,receipt.estimatedBeforeTokens);assert.ok(receipt.estimatedBeforeTokens>=8000);assert.ok(receipt.estimatedAfterTokens<receipt.estimatedBeforeTokens)
 assert.equal(row.toolTrace.activities.length,1);assert.equal(row.toolTrace.activities[0].state,'completed');await f.reopen();assert.deepEqual((await f.store.list('c')).at(-1),row)
}))

for(const change of ['consent','cancel'])test('execution compression stops before continuation when '+change+' changes during completed summary receipt commit',()=>fixture(async f=>{
 const settings={...runSettings,triggerTokens:8000};await f.store.setCompressionSettings('c',settings)
 await f.materials.importFile('earlier','c','Large.txt','text/plain',new TextEncoder().encode('first\n'+'界'.repeat(4000)+'\nlast'))
 const call=highUsage(toolFrame('once','earlier/Large.txt','workspace_read_text',true,JSON.stringify({path:'earlier/Large.txt',offsetBytes:0})),'openai-chat-completions',12000)
 const controller=new AbortController();let changed=false,calls=0
 const rows=await send(f,{connection:{...connection,signal:controller.signal},includeHistory:false,materials:{store:f.materials,ids:['earlier']},compression:{digest:runDigest,id:'unused',expectedSettings:settings},
 onCommitted:rows=>{if(!changed&&rows.at(-1)?.toolTrace?.compressions?.[0]?.state==='complete'){
   changed=true
   if(change==='cancel')controller.abort()
   else assert.equal(f.raw.prepare('UPDATE conversation_compression_settings SET settings=? WHERE conversation_id=?').run(JSON.stringify({...settings,agentRunEnabled:false}),'c').changes,1)
 }},
 fetcher:async(_,init)=>{calls++;if(calls===1)return response(...call);if(calls===2){assert.equal(JSON.parse(init.body).tools,undefined);return response(...answer('Selected material read.'))}return response(...answer('Unexpected continuation'))}})
 const turn=rows.at(-1);assert.equal(changed,true);assert.equal(calls,2,'no continuation after completed receipt changes')
 assert.equal(turn.status,change==='cancel'?'cancelled':'failed');assert.equal(turn.toolTrace.modelCalls.length,1,'no unstarted continuation receipt')
 assert.equal(turn.toolTrace.compressions[0].state,'complete','completed summary evidence remains truthful')
 assert.equal(turn.toolTrace.activities.length,1);assert.equal(turn.toolTrace.activities[0].state,'completed')
 await f.reopen();assert.deepEqual((await f.store.list('c')).at(-1),turn)
}))
