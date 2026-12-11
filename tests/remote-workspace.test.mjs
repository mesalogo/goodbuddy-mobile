import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {prepareRemoteReadWorkspace} from '../src/probe/remote-workspace.ts'
import {AGENT_PROTOCOL_VERSION} from '../src/shared/portable/agent-protocol/contracts.ts'
import {AgentChannelState} from '../src/shared/portable/agent-protocol/channel-state.ts'
import {encodeAgentFrame,decodeAgentFrame} from '../src/shared/portable/agent-protocol/frame.ts'
import {attachPrefaceSchema} from '../src/shared/portable/agent-protocol/control-contracts.ts'
import {remoteModelToolsRequestSchema} from '../src/shared/portable/remote-model-tools-contracts.ts'
const config={host:'fixture.invalid',port:22,user:'fixture',hostKey:'SHA256:'+'A'.repeat(43),installationId:'installed-fixture',binaryDigest:'sha256:'+'a'.repeat(64),root:'/fixture/workspace',paths:['selected.txt']}
const welcome={type:'goodbuddy-agent-welcome',protocol:AGENT_PROTOCOL_VERSION,connectionId:'connection',generation:4,installationId:config.installationId,binaryDigest:config.binaryDigest,daemonBootId:'boot'}
const handle={workspaceId:'workspace',workspaceIdentity:'identity',canonicalDisplayPath:config.root,access:'read-only',git:'not-a-repository',capabilities:['read-text','search'],generation:7}
const catalog={kind:'tools',tools:['workspace_read_text','workspace_apply_patch','process_execute','workspace_rg'].map(name=>({name,displayName:name,description:name,inputSchema:{type:'object'},source:'builtin'}))}
const content='2: FIXTURE-READ\n[lines 2-2; end of file; 25 bytes]'
const enc=new TextEncoder(),dec=new TextDecoder()
const packet=v=>{const b=enc.encode(JSON.stringify(v)),out=new Uint8Array(b.length+4);new DataView(out.buffer).setUint32(0,b.length);out.set(b,4);return out}
// Protocol fixture with deliberately fragmented reads. Actual SSH and Desktop
// server acceptance is separate from these deterministic fault tests.
function peer(options={}){
 let closed=false,handshake=false,queue=new Uint8Array(),notify,closeCount=0
 const requests=[]
 const enqueue=bytes=>{const b=new Uint8Array(queue.length+bytes.length);b.set(queue);b.set(bytes,queue.length);queue=b;notify?.();notify=undefined}
 const prefaces=[]
 const stream={
  async read(n){while(!queue.length&&!closed)await new Promise(r=>{notify=r});if(closed)return new Uint8Array();const k=Math.min(queue.length,n,13),v=queue.slice(0,k);queue=queue.slice(k);return v},
  async write(bytes){
   if(closed)throw Error('closed')
   if(!handshake){const n=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0);assert.equal(n,bytes.length-4);prefaces.push(attachPrefaceSchema.parse(JSON.parse(dec.decode(bytes.slice(4)))));handshake=true;enqueue(packet({...welcome,...options.welcome}));return}
   const frame=decodeAgentFrame(bytes),m=JSON.parse(dec.decode(frame.payload));requests.push(m)
   const ch=new AgentChannelState({connectionId:welcome.connectionId,generation:welcome.generation,channelId:frame.header.channelId,channelEpoch:frame.header.channelEpoch,inboundDirection:'main-to-agent'})
   ch.acceptInbound(frame.header)
   const send=(value,kind='control')=>{const payload=enc.encode(JSON.stringify(value));enqueue(encodeAgentFrame({header:ch.reserveOutbound({protocolMajor:AGENT_PROTOCOL_VERSION.major,protocolMinor:AGENT_PROTOCOL_VERSION.minor,connectionId:welcome.connectionId,generation:welcome.generation,channelId:ch.channelId,channelEpoch:ch.channelEpoch,direction:'agent-to-main',kind,payloadLength:payload.length}),payload}))}
   send({acknowledgedSequence:'1'},'ack')
   let result,tool=false
   switch(m.method){
    case 'agent/status':result={state:'ready',installationId:welcome.installationId,binaryDigest:welcome.binaryDigest,daemonBootId:welcome.daemonBootId,agentVersion:'0.16.10',protocol:AGENT_PROTOCOL_VERSION,platform:'darwin',architecture:'arm64',supervisor:'detached-on-demand',remoteUserIdentity:'uid:501',draining:false,...options.status};break
    case 'agent/capabilities':result={generation:3,capabilities:[{name:'workspace/model-tools',version:1,critical:false}],runtimes:[],...options.capabilities};break
    case 'workspace/validate':result={handle:{...handle,...options.handle},validatedAt:'2026-12-11T02:00:00Z'};break
    case 'workspace/close':result={workspaceId:handle.workspaceId,generation:handle.generation,closed:true};break
    case 'workspace/modelTools':{
     const r=remoteModelToolsRequestSchema.parse(m.params)
     assert.equal(r.workspaceId,handle.workspaceId);assert.equal(r.generation,handle.generation)
     if(r.action.kind==='list')result=options.catalog??catalog
     else if(r.action.kind==='release')result={kind:'done'}
     else if(r.action.kind==='read'&&options.action)result=options.action(r.action)
     else if(r.action.kind==='call'){tool=true;if(options.hold)return;if(options.action)result=options.action(r.action);else{assert.equal(r.action.name,'workspace_read_text');assert.equal(r.action.arguments.path,'selected.txt');result=options.result??{kind:'result',result:{parts:[{type:'text',text:content}],contextBytes:enc.encode(content).length}}}}
     else assert.fail('Unexpected remote action');break
    }
    default:assert.fail('Unexpected method '+m.method)
   }
   await options.beforeReply?.(m)
   send({jsonrpc:'2.0',id:options.badId&&tool?'wrong-id':m.id,result})
   if(!(options.omitClose&&tool))send({jsonrpc:'2.0',method:'channel/close',params:{channelId:ch.channelId,channelEpoch:ch.channelEpoch}})
  },
  async close(){if(!closed)closeCount++;closed=true;notify?.();notify=undefined}
 }
 return {stream,requests,prefaces,get closeCount(){return closeCount}}
}
const open=(p,extra={})=>prepareRemoteReadWorkspace({stream:p.stream,config,requestId:randomUUID(),nonce:randomUUID(),prompt:'read evidence',signal:new AbortController().signal,newCallId:randomUUID,...extra})
const call=(ws,name,args,signal=new AbortController().signal)=>ws.call({id:randomUUID(),name,arguments:JSON.stringify(args)},signal)
test('Desktop control frames, catalog intersection, scope, generation and exact close',async()=>{
 const p=peer(),ws=await open(p)
 assert.deepEqual(p.requests.map(r=>r.method),['agent/status','agent/capabilities','workspace/validate','workspace/modelTools'])
 assert.deepEqual(JSON.parse(ws.prompt).workspace_files,[{path:'selected.txt'}]);assert.ok(!ws.prompt.includes(config.root))
 assert.equal(ws.receipt.generation,7)
 for(const [name,args] of [['process_execute',{command:'forbidden'}],['workspace_apply_patch',{patch:'forbidden'}],['workspace_rg',{args:['-F','x','.']}],['workspace_read_text',{path:'other.txt'}],['workspace_read_text',{path:'../selected.txt'}]])assert.equal((await call(ws,name,args)).state,'recoverable')
 assert.equal(p.requests.length,4)
 assert.deepEqual(await call(ws,'workspace_read_text',{path:'selected.txt',offset:2,limit:1}),{state:'completed',result:content})
 assert.equal(p.requests.length,5);assert.equal(p.requests[4].params.action.arguments.offset,2)
 await ws.close();assert.deepEqual(p.requests.at(-1).params,{workspaceId:'workspace',generation:7});assert.equal(p.closeCount,1)
})
test('changed installation, readiness, capability or root fails closed',async()=>{
 for(const options of [{welcome:{binaryDigest:'sha256:'+'b'.repeat(64)}},{status:{daemonBootId:'changed'}},{status:{state:'draining',draining:true}},{capabilities:{capabilities:[]}},{handle:{canonicalDisplayPath:'/different'}}]){
  const p=peer(options);await assert.rejects(open(p));assert.equal(p.closeCount,1);assert.ok(!p.requests.some(r=>r.method==='workspace/modelTools'))
 }
})
test('identity conflict, incomplete terminal and cancellation do not retry or adopt results',async()=>{
 for(const options of [{badId:true},{hold:true},{omitClose:true}]){
  const p=peer(options),c=new AbortController(),ws=await open(p,{signal:c.signal})
  const pending=call(ws,'workspace_read_text',{path:'selected.txt'},c.signal)
  if(options.hold||options.omitClose)setTimeout(()=>c.abort(),10)
  await assert.rejects(pending,e=>e.code===(options.badId?'transport':'cancelled'))
  await ws.close().catch(()=>undefined);assert.equal(p.requests.filter(r=>r.params?.action?.kind==='call').length,1);assert.equal(p.closeCount,1)
 }
})
test('inconsistent or oversized output rejected; retained output released',async()=>{
 for(const result of [{kind:'result',result:{parts:[{type:'text',text:'x'.repeat(17001)}],contextBytes:17001}},{kind:'result',result:{parts:[{type:'text',text:content}],contextBytes:1}},{kind:'result',result:{parts:[{type:'text',text:content}],contextBytes:enc.encode(content).length,outputReferences:[{handle:'retained',nextCursor:1,totalBytes:2}]}}]){
  const p=peer({result}),ws=await open(p)
  try{assert.equal((await call(ws,'workspace_read_text',{path:'selected.txt'})).state,'recoverable');assert.equal(p.requests.filter(r=>r.params?.action?.kind==='release').length,result.result.outputReferences?1:0)}finally{await ws.close()}
 }
})

test('stored chat reuses remote tool scope, reads back actual receipt, and ordinary chat never reopens tools',async()=>{
 const {DatabaseSync}=await import('node:sqlite')
 const {mkdtempSync,rmSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const {join}=await import('node:path')
 const {openChatStore,runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const root=mkdtempSync(join(tmpdir(),'gb-remote-workspace-db-')),file=join(root,'chat.db')
 let raw,store
 async function reopen(){raw?.close();raw=new DatabaseSync(file);store=await openChatStore({async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}})}
 const p=peer(),ws=await open(p)
 const connection={baseUrl:'https://fixture.invalid/v1',model:'fixture',authentication:'none'}
 const frame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
 const choice=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]})
 const response=(...xs)=>new Response(xs.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
 try{
  await reopen();await store.createConversation('c','Fixture')
  let round=0
  const rows=await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'read evidence',connection,remoteWorkspace:ws,fetcher:async(_,init)=>{
   const b=JSON.parse(init.body);round++
   assert.equal(b.tools[0].function.name,'workspace_read_text')
   assert.ok(!JSON.stringify(b).includes(config.binaryDigest));assert.ok(!JSON.stringify(b).includes(config.root))
   if(round===1){assert.ok(!JSON.stringify(b).includes('FIXTURE-READ'));return response(choice({tool_calls:[{index:0,id:'read',type:'function',function:{name:'workspace_read_text',arguments:'{"path":"selected.txt","offset":2,"limit":1}'}}]}),choice({},'tool_calls'),'[DONE]')}
   assert.deepEqual(b.messages.at(-1),{role:'tool',tool_call_id:'read',content})
   return response(choice({content:'Remote verified'}),choice({},'stop'),'[DONE]')
  }})
  assert.equal(rows[0].status,'complete');assert.equal(rows[0].toolTrace.activities[0].output,content)
  assert.equal(rows[0].requestContext.remoteWorkspace.workspaceId,'workspace');assert.equal(rows[0].requestContext.toolScope,undefined)
  await ws.close();await reopen();assert.deepEqual(await store.list('c'),rows)
  await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'ordinary',connection,fetcher:async(_,init)=>{const b=JSON.parse(init.body);assert.equal(b.tools,undefined);assert.ok(!JSON.stringify(b).includes('FIXTURE-READ'));return response(choice({content:'Ordinary'}),choice({},'stop'),'[DONE]')}})
  assert.equal(p.requests.filter(r=>r.params?.action?.kind==='call').length,1)
 }finally{await ws.close();raw?.close();rmSync(root,{recursive:true,force:true})}
})

const nativeResult=(value,outputReferences)=>{const text=JSON.stringify(value);return {kind:'result',result:{parts:[{type:'text',text}],contextBytes:enc.encode(text).length,...(outputReferences?{outputReferences}:{})}}}
const programmingConfig=(...tools)=>({...config,paths:[],programmingTools:tools})
const names=ws=>ws.toolScope.definitions.map(t=>t.function.name)
test('explicit capability selection intersects actual catalog, never falls back from rejected mutation lease',async()=>{
 const p=peer({action:()=>nativeResult({exitCode:1,stdout:'',stderr:'',stdoutTruncated:false,stderrTruncated:false})})
 const ws=await open(p,{config:programmingConfig('workspace_rg')})
 assert.deepEqual(names(ws),['workspace_read_text','workspace_rg','output_read'])
 assert.equal((await call(ws,'workspace_apply_patch',{patch:'invalid'})).state,'recoverable')
 assert.equal((await call(ws,'process_execute',{command:'not authorized'})).state,'recoverable')
 assert.equal(p.requests.length,4)
 const r=await call(ws,'workspace_rg',{args:['-F','nothing','.']});assert.equal(JSON.parse(r.result).exitCode,1)
 await ws.close()
 const rejected=peer();await assert.rejects(open(rejected,{config:programmingConfig('workspace_apply_patch')}))
 assert.equal(rejected.requests.filter(r=>r.method==='workspace/validate').length,1)
 assert.equal(rejected.requests.find(r=>r.method==='workspace/validate').params.requestedAccess,'read-write')
 assert.ok(!rejected.requests.some(r=>r.params?.action?.kind==='call'))
 const missing=peer({handle:{access:'read-write'},catalog:{kind:'tools',tools:catalog.tools.filter(t=>t.name!=='process_execute')}})
 await assert.rejects(open(missing,{config:programmingConfig('process_execute')}))
 assert.ok(!missing.requests.some(r=>r.params?.action?.kind==='call'))
})
test('retained host output is read by originating call and exact UTF-8 byte cursor, then released',async()=>{
 const body='界'.repeat(6000)+'\n',bytes=enc.encode(body),ref={handle:'process:fixture',totalBytes:bytes.length,nextCursor:3000}
 const p=peer({handle:{access:'read-write'},action:a=>{
   if(a.kind==='call')return nativeResult({exitCode:3,stdout:'界'.repeat(1000),stderr:'ERR',stdoutTruncated:true,stderrTruncated:false,stdoutReference:ref},[ref])
   assert.equal(a.handle,ref.handle)
   return {kind:'page',page:{handle:a.handle,content:dec.decode(bytes.subarray(a.cursor)),cursor:a.cursor,nextCursor:bytes.length,totalBytes:bytes.length,eof:true}}
 }})
 const ws=await open(p,{config:programmingConfig('process_execute')})
 const executed=await call(ws,'process_execute',{command:'synthetic fixture',timeoutMs:10000})
 const value=JSON.parse(executed.result)
 assert.equal(value.exitCode,3);assert.equal(value.stderr,'ERR')
 assert.deepEqual(executed.outputReferences,[{...ref,nextCursor:0}])
 const nativeCall=p.requests.find(r=>r.params?.action?.kind==='call').params.action
 let cursor=0,read=''
 while(cursor<bytes.length){const r=await call(ws,'output_read',{handle:ref.handle,cursor,limitBytes:7777});const page=JSON.parse(r.result);assert.equal(page.cursor,cursor);assert.equal(page.nextCursor,cursor+enc.encode(page.content).length);cursor=page.nextCursor;read+=page.content}
 assert.equal(read,body)
 assert.ok(p.requests.filter(r=>r.params?.action?.kind==='read').every(r=>r.params.action.callId===nativeCall.callId))
 const count=p.requests.length;assert.equal((await call(ws,'output_read',{handle:'process:other'})).state,'recoverable');assert.equal(p.requests.length,count)
 await ws.close()
 assert.deepEqual(p.requests.at(-2).params.action,{kind:'release',callId:nativeCall.callId});assert.equal(p.requests.at(-1).method,'workspace/close')
})
test('complete host previews can be locally retained without inventing missing bytes',async()=>{
 const body='a\\b\n界'.repeat(1600)
 const p=peer({action:()=>nativeResult({exitCode:0,stdout:body,stderr:'',stdoutTruncated:false,stderrTruncated:false})})
 const ws=await open(p,{config:programmingConfig('workspace_rg')})
 const r=await call(ws,'workspace_rg',{args:['--files']});const ref=JSON.parse(r.result).stdoutReference
 let cursor=0,text=''
 while(cursor<ref.totalBytes){const page=JSON.parse((await call(ws,'output_read',{handle:ref.handle,cursor,limitBytes:1700})).result);text+=page.content;cursor=page.nextCursor}
 assert.equal(text,body);assert.equal(ref.totalBytes,enc.encode(body).length)
 assert.equal(p.requests.filter(r=>r.params?.action?.kind==='read').length,0);await ws.close()
})
test('host-reported mutation failure is not recoverable replay; corrupted page is rejected',async()=>{
 const p=peer({handle:{access:'read-write'},action:()=>({kind:'error',message:'Partial patch failed',nextAction:'retry'})})
 const ws=await open(p,{config:programmingConfig('workspace_apply_patch')})
 const r=await call(ws,'workspace_apply_patch',{patch:'synthetic'});assert.equal(r.state,'failed');assert.equal(r.stopAfterFailure,true);assert.ok(r.result.includes('inspect actual state'));await ws.close()
 const ref={handle:'rg:fixture',nextCursor:0,totalBytes:3}
 const p2=peer({action:a=>a.kind==='call'?nativeResult({exitCode:0,stdout:'',stderr:'',stdoutTruncated:true,stderrTruncated:false,stdoutReference:ref},[ref]):{kind:'page',page:{handle:ref.handle,content:'abc',cursor:0,nextCursor:2,totalBytes:3,eof:false}}})
 const ws2=await open(p2,{config:programmingConfig('workspace_rg')})
 await call(ws2,'workspace_rg',{args:['--files']});await assert.rejects(call(ws2,'output_read',{handle:ref.handle}),e=>e.code==='transport');await ws2.close()
})
test('nonsecret Host connection details persist without any authorization or credentials',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {openChatStore}=await import('../src/probe/direct-chat-store.ts')
 const raw=new DatabaseSync(':memory:');const db={async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}}
 try{
  let store=await openChatStore(db);await store.createConversation('a','Host');await store.createConversation('b','Other')
  const {paths,...host}=config;await store.setRemoteHost('a',host);store=await openChatStore(db)
  assert.deepEqual(await store.remoteHost('a'),host);assert.equal(await store.remoteHost('b'),null)
  await assert.rejects(store.setRemoteHost('a',{...host,programmingTools:['process_execute']}))
  await assert.rejects(store.setRemoteHost('a',{...host,password:'not permitted'}))
  assert.deepEqual(await store.remoteHost('a'),host)
  await store.setRemoteHost('a',null);assert.equal(await store.remoteHost('a'),null)
 }finally{raw.close()}
})

test('actual tool loop adopts complete long output into existing SQLite turn and reuses it without host reads after adoption',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {openChatStore,runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const {mkdtempSync,rmSync}=await import('node:fs');const {join}=await import('node:path');const {tmpdir}=await import('node:os')
 const dir=mkdtempSync(join(tmpdir(),'gb-retained-output-'));const file=join(dir,'chat.db');let raw,store
 const reopen=async()=>{raw?.close();raw=new DatabaseSync(file);store=await openChatStore({async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}})}
 const body='\uFEFF'+'界'.repeat(33333)+'X\n',bytes=enc.encode(body),ref={handle:'process:actual',nextCursor:0,totalBytes:bytes.length}
 let hostReads=0,execution=0
 const p=peer({handle:{access:'read-write'},action:a=>{
   if(a.kind==='call'){execution++;return nativeResult({exitCode:3,stdout:'',stderr:'ERR',stdoutTruncated:true,stderrTruncated:false,stdoutReference:ref},[ref])}
   hostReads++
   let end=Math.min(bytes.length,a.cursor+32768)
   while(end<bytes.length&&(bytes[end]&192)===128)end--
   return {kind:'page',page:{handle:ref.handle,content:new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes.subarray(a.cursor,end)),cursor:a.cursor,nextCursor:end,totalBytes:bytes.length,eof:end===bytes.length}}
 }})
 const ws=await open(p,{config:programmingConfig('process_execute')})
 const turnId=randomUUID(),owner={conversationId:'c',turnId,callId:'proc',handle:ref.handle}
 const frame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
 const choice=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]})
 const response=(...xs)=>new Response(xs.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
 const tool=(id,name,args)=>response(choice({tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}),choice({},'tool_calls'),'[DONE]')
 const connection={baseUrl:'https://fixture.invalid/v1',model:'fixture',authentication:'none'}
 try{
   await reopen();await store.createConversation('c','C');await store.createConversation('other','Other')
   let round=0
   const rows=await runStoredChat({store,conversationId:'c',id:turnId,prompt:'verify output',remoteWorkspace:ws,connection,fetcher:async(_,init)=>{
     const b=JSON.parse(init.body);round++
     if(round===1)return tool('proc','process_execute',{command:'synthetic',timeoutMs:10000})
     if(round===2){assert.equal(hostReads,4);assert.equal((await store.outputs.list('c')).length,1);assert.equal(JSON.parse(b.messages.at(-1).content).exitCode,3);return tool('read','output_read',{handle:ref.handle,cursor:0,limitBytes:4})}
     assert.equal(hostReads,4);const page=JSON.parse(b.messages.at(-1).content);assert.equal(page.content,'\uFEFF');assert.equal(page.nextCursor,3)
     return response(choice({content:'done'}),choice({},'stop'),'[DONE]')
   }})
   assert.equal(rows[0].status,'complete');assert.equal(rows[0].retainedOutputs.length,1);assert.equal(execution,1)
   await ws.close();assert.equal(p.requests.filter(r=>r.params?.action?.kind==='release').length,1)
   await reopen();await store.recoverAll()
   let cursor=0,actual=''
   while(cursor<bytes.length){const page=await store.outputs.read(owner,cursor,4096);actual+=page.content;cursor=page.nextCursor}
   assert.equal(actual,body);assert.equal(execution,1);assert.equal(hostReads,4)
   await assert.rejects(store.outputs.read({...owner,conversationId:'other'}));await assert.rejects(store.outputs.read({...owner,callId:'read'}));await assert.rejects(store.outputs.read(owner,1))
   await store.outputs.remove(owner);assert.deepEqual(await store.outputs.list('c'),[]);await assert.rejects(store.outputs.read(owner))
   assert.equal((await store.list('c'))[0].toolTrace.activities[0].state,'completed')
   assert.equal(raw.prepare('SELECT COUNT(*) n FROM conversation_tool_output_pages').get().n,0)
 }finally{await ws.close();raw?.close();rmSync(dir,{recursive:true,force:true})}
})

test('retention refuses foreign or uncommitted owners, bounds bytes, cleans partial transfer and preserves known effect',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {openChatStore}=await import('../src/probe/direct-chat-store.ts')
 const raw=new DatabaseSync(':memory:');const db={async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}}
 try{
   let store=await openChatStore(db);await store.createConversation('c','C');await store.createConversation('other','Other')
   const turnId=randomUUID(),owner={conversationId:'c',turnId,callId:'proc',handle:'process:1'},ref={handle:owner.handle,nextCursor:0,totalBytes:6}
   await store.begin('c',turnId,'synthetic')
   const trace={activities:[{requestId:turnId,type:'tool',callId:'proc',name:'process_execute',state:'completed',summary:'known',output:'confirmed exit',outputReferences:[ref]}],modelCalls:[]}
   let calls=0;const source=async cursor=>{calls++;return {handle:ref.handle,content:'abc',cursor,nextCursor:cursor+3,totalBytes:6,eof:cursor===3}}
   const signal=new AbortController().signal
   await assert.rejects(store.outputs.capture(owner,ref,source,signal));assert.equal(calls,0)
   await store.recordToolTrace('c',turnId,trace)
   await assert.rejects(store.outputs.capture({...owner,conversationId:'other'},ref,source,signal));assert.equal(calls,0)
   await assert.rejects(store.outputs.capture(owner,{...ref,totalBytes:1024*1024+1},source,signal));assert.equal(calls,0)
   await assert.rejects(store.outputs.capture(owner,ref,async cursor=>cursor===0?source(cursor):{...await source(cursor),nextCursor:5},signal))
   assert.deepEqual(await store.outputs.list('c'),[]);assert.equal(raw.prepare('SELECT COUNT(*) n FROM conversation_tool_output_pages').get().n,0)
   assert.equal((await store.list('c'))[0].toolTrace.activities[0].output,'confirmed exit')
   // Simulate a crash between staging writes and publication.
   raw.prepare("INSERT INTO conversation_tool_outputs VALUES(?,?,?,?,'staging')").run(turnId,'proc',ref.handle,6)
   raw.prepare("INSERT INTO conversation_tool_output_pages VALUES(?,?,?,?,?)").run(turnId,ref.handle,0,3,'abc')
   store=await openChatStore(db);await store.recoverAll()
   assert.deepEqual(await store.outputs.list('c'),[]);assert.equal(raw.prepare('SELECT COUNT(*) n FROM conversation_tool_output_pages').get().n,0)
   assert.equal((await store.list('c'))[0].toolTrace.activities[0].state,'completed')
   assert.equal((await store.list('c'))[0].status,'interrupted')
 }finally{raw.close()}
})

test('large output over durable budget remains live and does not turn a known execution into failure',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {openChatStore,runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const raw=new DatabaseSync(':memory:'),db={async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}}
 const ref={handle:'process:oversize',nextCursor:0,totalBytes:1024*1024+1};let reads=0,executions=0
 const p=peer({handle:{access:'read-write'},action:a=>{
   if(a.kind==='call'){executions++;return nativeResult({exitCode:0,stdout:'',stderr:'',stdoutTruncated:true,stderrTruncated:false,stdoutReference:ref},[ref])}
   reads++;return {kind:'page',page:{handle:ref.handle,content:'kept live',cursor:0,nextCursor:9,totalBytes:ref.totalBytes,eof:false}}
 }})
 const ws=await open(p,{config:programmingConfig('process_execute')})
 const frame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
 const choice=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]})
 const response=(...xs)=>new Response(xs.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})
 const tool=(id,name,args)=>response(choice({tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}),choice({},'tool_calls'),'[DONE]')
 try{
  const store=await openChatStore(db);await store.createConversation('c','C')
  let round=0
  const rows=await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'verify oversized output',remoteWorkspace:ws,connection:{baseUrl:'https://fixture.invalid/v1',model:'fixture',authentication:'none'},fetcher:async(_,init)=>{
    const b=JSON.parse(init.body);round++
    if(round===1)return tool('proc','process_execute',{command:'synthetic'})
    if(round===2){assert.equal(reads,0);assert.deepEqual(await store.outputs.list('c'),[]);assert.equal(JSON.parse(b.messages.at(-1).content).exitCode,0);return tool('read','output_read',{handle:ref.handle,cursor:0,limitBytes:9})}
    assert.equal(reads,1);assert.equal(JSON.parse(b.messages.at(-1).content).content,'kept live');return response(choice({content:'done'}),choice({},'stop'),'[DONE]')
  }})
  assert.equal(rows[0].status,'complete');assert.equal(rows[0].toolTrace.activities[0].state,'completed');assert.equal(rows[0].retainedOutputs,undefined);assert.equal(executions,1)
 }finally{await ws.close();raw.close()}
})

const subagentConnection={baseUrl:'https://fixture.invalid/v1',model:'fixture',authentication:'none'}
const subagentFrame=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'
const subagentChoice=(delta,finish_reason=null)=>({choices:[{index:0,delta,finish_reason}]})
const subagentResponse=(...xs)=>new Response(xs.map(subagentFrame).join(''),{headers:{'content-type':'text/event-stream'}})
const subagentTool=(id,name,args,usage)=>subagentResponse(subagentChoice({tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}),subagentChoice({},'tool_calls'),...(usage?[{choices:[],usage}]:[]),'[DONE]')
const subagentAnswer=(content,usage)=>subagentResponse(subagentChoice({content}),subagentChoice({},'stop'),...(usage?[{choices:[],usage}]:[]),'[DONE]')
const sqliteSubagent=async(raw)=>{
 const {openChatStore}=await import('../src/probe/direct-chat-store.ts')
 return openChatStore({async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}})
}
test('one real child model loop inherits exact tools and lease, separate usage and durable parent-owned output',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const {mkdtempSync,rmSync}=await import('node:fs');const {join}=await import('node:path');const {tmpdir}=await import('node:os')
 const dir=mkdtempSync(join(tmpdir(),'gb-subagent-'));let raw=new DatabaseSync(join(dir,'chat.db'))
 const p=peer({action:a=>{assert.equal(a.name,'workspace_rg');return nativeResult({exitCode:0,stdout:'CHILD-FOUND',stderr:'',stdoutTruncated:false,stderrTruncated:false})}})
 const ws=await open(p,{config:programmingConfig('workspace_rg','subagent_delegate')})
 const id=randomUUID(),childText='CHILD-RESULT\n'+'界'.repeat(3000)
 const parentNames=['workspace_read_text','workspace_rg','subagent_delegate','output_read'],childNames=parentNames.filter(n=>n!=='subagent_delegate')
 let store=await sqliteSubagent(raw),round=0,childId,ref
 const usage={prompt_tokens:7,completion_tokens:3,total_tokens:10}
 try{
  await store.createConversation('c','Parent');await store.createConversation('other','Other')
  const rows=await runStoredChat({store,conversationId:'c',id,prompt:'parent private history marker',remoteWorkspace:ws,connection:subagentConnection,fetcher:async(_,init)=>{
    const b=JSON.parse(init.body);round++;const names=b.tools.map(t=>t.function.name),last=b.messages.at(-1)
    if(round===1){assert.deepEqual(names,parentNames);return subagentTool('same','subagent_delegate',{task:'Focused search'},usage)}
    if(round===2){assert.deepEqual(names,childNames);assert.equal(b.messages.length,2);assert.equal(b.messages[0].role,'system');assert.equal(last.content,'Focused search');assert.ok(!JSON.stringify(b).includes('parent private history marker'));return subagentTool('same','workspace_rg',{args:['-F','CHILD','canary.txt']},usage)}
    if(round===3){assert.deepEqual(names,childNames);assert.match(last.content,/CHILD-FOUND/);return subagentTool('nested','subagent_delegate',{task:'forbidden'},usage)}
    if(round===4){assert.deepEqual(names,childNames);assert.equal(JSON.parse(last.content).recoverable,true);return subagentTool('forbidden','process_execute',{command:'forbidden'},usage)}
    if(round===5){assert.equal(JSON.parse(last.content).recoverable,true);return subagentAnswer(childText,usage)}
    if(round===6){
      assert.deepEqual(names,parentNames);assert.equal(last.tool_call_id,'same')
      const result=JSON.parse(last.content);assert.equal(result.status,'completed');assert.equal(result.outputTruncated,true);assert.deepEqual(result.modelUsage,{inputTokens:28,outputTokens:12})
      childId=result.childRunId;ref=result.outputReference;assert.equal(result.conversationId,'direct-model-subagent:'+id+':'+childId)
      assert.equal(ref.totalBytes,enc.encode(childText).length);assert.equal(ref.nextCursor,enc.encode(result.output).length)
      assert.equal((await store.outputs.list('c')).length,1);return subagentTool('read','output_read',{handle:ref.handle,cursor:0,limitBytes:100},usage)
    }
    if(round===7){assert.match(JSON.parse(last.content).content,/CHILD-RESULT/);return subagentTool('again','subagent_delegate',{task:'forbidden second child'},usage)}
    assert.equal(round,8);assert.equal(JSON.parse(last.content).recoverable,true);return subagentAnswer('Parent final',usage)
  }})
  assert.equal(rows[0].status,'complete');assert.equal(rows[0].answer,'Parent final');assert.equal(rows[0].usage.inputTokens,7)
  const trace=rows[0].toolTrace,delegation=trace.activities[0]
  assert.equal(delegation.subagent.childRunId,childId);assert.equal(delegation.subagent.state,'completed');assert.equal(delegation.subagent.modelCalls.length,4)
  assert.equal(trace.modelCalls.length,4);assert.equal(trace.activities.filter(a=>a.childRunId===childId).length,3)
  assert.equal(trace.activities[1].providerCallId,'same');assert.notEqual(trace.activities[1].callId,'same')
  assert.equal(p.requests.filter(r=>r.params?.action?.kind==='call').length,1)
  await ws.close();raw.close();raw=new DatabaseSync(join(dir,'chat.db'));store=await sqliteSubagent(raw);await store.recoverAll()
  const owner={conversationId:'c',turnId:id,callId:'same',handle:ref.handle}
  let actual='',cursor=0
  while(cursor<ref.totalBytes){const page=await store.outputs.read(owner,cursor,4096);actual+=page.content;cursor=page.nextCursor}
  assert.equal(actual,childText);await assert.rejects(store.outputs.read({...owner,conversationId:'other'}))
  assert.deepEqual((await store.list('c'))[0].toolTrace,trace)
  await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'ordinary',connection:subagentConnection,fetcher:async(_,init)=>{const b=JSON.parse(init.body);assert.equal(b.tools,undefined);assert.ok(!JSON.stringify(b).includes('CHILD-RESULT'));return subagentAnswer('ordinary')}})
 }finally{await ws.close();raw.close();rmSync(dir,{recursive:true,force:true})}
})
test('unauthorized delegation never starts child; cancellation propagates and recovery retains interrupted identity',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const raw=new DatabaseSync(':memory:');let store=await sqliteSubagent(raw);await store.createConversation('c','C')
 const p=peer(),ws=await open(p,{config:programmingConfig('workspace_rg')})
 try{
  let round=0
  const rows=await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'no grant',remoteWorkspace:ws,connection:subagentConnection,fetcher:async(_,init)=>{
    round++;if(round===1)return subagentTool('denied','subagent_delegate',{task:'not allowed'})
    assert.equal(JSON.parse(JSON.parse(init.body).messages.at(-1).content).recoverable,true);return subagentAnswer('denied')
  }})
  assert.equal(round,2);assert.equal(rows[0].toolTrace.activities[0].subagent,undefined)
 }finally{await ws.close()}
 const controller=new AbortController(),p2=peer({hold:true}),ws2=await open(p2,{config:programmingConfig('workspace_rg','subagent_delegate'),signal:controller.signal})
 const id=randomUUID();let round=0
 try{
  const rows=await runStoredChat({store,conversationId:'c',id,prompt:'cancel child',remoteWorkspace:ws2,connection:{...subagentConnection,signal:controller.signal},fetcher:async(_,init)=>{
    round++;if(round===1)return subagentTool('delegate','subagent_delegate',{task:'cancel me'})
    assert.equal(round,2);setTimeout(()=>controller.abort(),20);return subagentTool('rg','workspace_rg',{args:['--files']})
  }})
  const t=rows.at(-1);assert.equal(t.status,'cancelled');assert.equal(t.toolTrace.activities[0].subagent.state,'cancelled');assert.equal(t.toolTrace.activities[1].state,'failed');assert.equal(round,2)
  assert.equal(p2.requests.filter(r=>r.params?.action?.kind==='call').length,1)
  await ws2.close()
  // interrupted process snapshot: no restart of child or command.
  const pendingId=randomUUID(),childId=randomUUID()
  await store.begin('c',pendingId,'crash')
  await store.recordToolTrace('c',pendingId,{activities:[{requestId:pendingId,type:'tool',callId:'delegate',name:'subagent_delegate',summary:'running',state:'running',subagent:{childRunId:childId,conversationId:'direct-model-subagent:'+pendingId+':'+childId,state:'running',modelCalls:[{round:1,usage:null}]}}],modelCalls:[{round:1,usage:null,terminal:'tool_calls'}]})
  store=await sqliteSubagent(raw);await store.recoverAll()
  const recovered=(await store.list('c')).at(-1)
  assert.equal(recovered.status,'interrupted');assert.equal(recovered.toolTrace.activities[0].subagent.state,'interrupted');assert.equal(recovered.toolTrace.activities[0].subagent.modelCalls[0].terminal,'interrupted')
 }finally{await ws2.close().catch(()=>undefined);raw.close()}
})

test('managed Host identity and workspace references are reusable, revisioned, secret-free and survive SQLite reopen',async()=>{
 const {DatabaseSync}=await import('node:sqlite')
 const {mkdtempSync,rmSync}=await import('node:fs'),{join}=await import('node:path'),{tmpdir}=await import('node:os')
 const {openChatStore}=await import('../src/probe/direct-chat-store.ts')
 const {snapshot}=await import('../src/probe/managed-host.ts')
 const dir=mkdtempSync(join(tmpdir(),'gb-managed-host-')),file=join(dir,'chat.db')
 let raw=new DatabaseSync(file)
 const openStore=()=>openChatStore({async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(r=>({...r}))}})
 const {paths,root,...identity}=config
 const draft={...identity,name:'Reusable fixture'}
 const id=randomUUID(),legacy={...identity,root}
 try{
   let store=await openStore()
   await store.createConversation('a','A');await store.createConversation('b','B')
   await store.setRemoteHost('a',legacy)
   const h=await store.managedHosts.create(id,draft)
   assert.equal(h.revision,1);assert.equal(h.hostKeyGeneration,1)
   await assert.rejects(store.managedHosts.create(randomUUID(),{...draft,password:'not allowed'}))
   await assert.rejects(store.managedHosts.update(snapshot(h),{...draft,programmingTools:['process_execute']}))
   await store.managedHosts.bind('a',snapshot(h),root)
   await store.managedHosts.bind('b',snapshot(h),'/another')
   raw.close();raw=new DatabaseSync(file);store=await openStore()
   assert.deepEqual(await store.managedHosts.list(),[h])
   assert.equal((await store.managedHosts.binding('a')).stale,false)
   assert.equal((await store.managedHosts.binding('b')).root,'/another')
   assert.deepEqual(await store.remoteHost('a'),legacy)
   await assert.rejects(store.managedHosts.assertCurrent(snapshot(h),{...legacy,user:'different'}))
   const renamed=await store.managedHosts.update(snapshot(h),{...draft,name:'Renamed'})
   assert.equal(renamed.revision,2);assert.equal(renamed.hostKeyGeneration,1)
   assert.equal((await store.managedHosts.binding('a')).stale,true)
   await assert.rejects(store.managedHosts.assertCurrent(snapshot(h)))
   await assert.rejects(store.managedHosts.bind('b',snapshot(h),'/wrong'))
   await assert.rejects(store.managedHosts.update(snapshot(h),draft))
   const rotated=await store.managedHosts.update(snapshot(renamed),{...draft,hostKey:'SHA256:'+'B'.repeat(43)})
   assert.equal(rotated.revision,3);assert.equal(rotated.hostKeyGeneration,2)
   const installed=await store.managedHosts.update(snapshot(rotated),{...draft,hostKey:rotated.hostKey,binaryDigest:'sha256:'+'b'.repeat(64)})
   assert.equal(installed.revision,4);assert.equal(installed.hostKeyGeneration,2)
   await store.managedHosts.bind('a',snapshot(installed),'/reviewed')
   assert.equal((await store.managedHosts.binding('a')).stale,false)
   assert.equal((await store.managedHosts.binding('b')).stale,true)
   await assert.rejects(store.managedHosts.remove(snapshot(rotated)))
   await store.managedHosts.remove(snapshot(installed))
   assert.equal(await store.managedHosts.read(id),null);assert.deepEqual(await store.managedHosts.list(),[])
   assert.equal((await store.managedHosts.binding('a')).host,null);assert.equal((await store.managedHosts.binding('b')).stale,true)
   await assert.rejects(store.managedHosts.create(id,draft))
   await store.managedHosts.unbind('a');assert.equal(await store.managedHosts.binding('a'),null)
   assert.deepEqual(await store.remoteHost('a'),legacy) // old data preserved; UI does not auto-fallback from retired pointer
   raw.close();raw=new DatabaseSync(file);store=await openStore()
   assert.equal((await store.managedHosts.binding('b')).host,null)
   assert.deepEqual({...raw.prepare('SELECT identity,retired FROM managed_ssh_hosts WHERE id=?').get(id)},{identity:'{}',retired:1})
 }finally{raw.close();rmSync(dir,{recursive:true,force:true})}
})

test('managed attach passes actual revision and key generation; stale identity before attach or dispatch fails closed',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot}=await import('../src/probe/managed-host.ts')
 const raw=new DatabaseSync(':memory:');let store=await sqliteSubagent(raw)
 const {paths,root,...identity}=config
 const installationId='agent-'+'a'.repeat(64)
 const draft={...identity,installationId,name:'Host'}
 try{
   await store.createConversation('c','C')
   const h=await store.managedHosts.create(randomUUID(),draft)
   const changed=await store.managedHosts.update(snapshot(h),{...draft,hostKey:'SHA256:'+'B'.repeat(43)})
   const selected={...config,installationId,hostKey:changed.hostKey}
   const expected=snapshot(changed)
   const p=peer({welcome:{installationId},status:{installationId}}),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
   const registryInspection=await registryFixture(selected)
   const ws=await open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection})
   assert.equal(p.prefaces[0].hostRevision,2);assert.equal(p.prefaces[0].hostKeyGeneration,2)
   assert.deepEqual(ws.receipt.managedHost,expected)
   assert.equal(ws.receipt.agentVersion,'0.16.10');assert.equal(ws.receipt.architecture,'arm64');assert.equal(ws.receipt.capabilityGeneration,3)
   assert.equal((await call(ws,'workspace_read_text',{path:'selected.txt'})).state,'completed')
   const before=p.requests.length
   await store.managedHosts.remove(expected)
   await assert.rejects(call(ws,'workspace_read_text',{path:'selected.txt'}))
   assert.equal(p.requests.length,before)
   await ws.close()
   const stale=peer()
   await assert.rejects(open(stale,{config:selected,managedHost:expected,assertHostCurrent,registryInspection}))
   assert.equal(stale.prefaces.length,0);assert.equal(stale.requests.length,0);assert.equal(stale.closeCount,1)
   const noCheck=peer()
   await assert.rejects(open(noCheck,{config:selected,managedHost:expected}))
   assert.equal(noCheck.prefaces.length,0);assert.equal(noCheck.closeCount,1)
 }finally{raw.close()}
})

test('Desktop registry import uses current only, exact source hash and strict manifest identity/protocol',async()=>{
 const {readInstallationExpectation}=await import('../src/probe/installation-expectation.ts'),{createHash}=await import('node:crypto')
 const digest=async s=>createHash('sha256').update(s).digest('hex')
 const current={installationId:'agent-'+'a'.repeat(64),agentVersion:'0.16.10',manifestSha256:'a'.repeat(64),arch:'arm64',protocol:AGENT_PROTOCOL_VERSION}
 const candidate={...current,installationId:'agent-'+'b'.repeat(64),manifestSha256:'b'.repeat(64),agentVersion:'0.16.11'}
 const raw=JSON.stringify({formatVersion:1,current,candidate},null,2)
 const expected=await readInstallationExpectation(raw,digest)
 assert.deepEqual(expected,{source:'user-imported-registry',registrySha256:await digest(raw),current})
 const legacy=JSON.stringify({formatVersion:1,current:{...current,releaseSequence:4,productVersion:'0.16.10',binaryDigest:'sha256:'+current.manifestSha256},minimumTrustedReleaseSequence:4})
 assert.deepEqual((await readInstallationExpectation(legacy,digest)).current,current)
 for(const value of [
  {formatVersion:1,candidate},
  {formatVersion:1,current,candidate:current},
  {formatVersion:1,current:{...current,installationId:'other'}},
  {formatVersion:1,current:{...current,protocol:undefined}},
  {formatVersion:1,current:{...current,protocol:{major:999,minor:0}}},
  {formatVersion:1,current:{...current,arch:'unknown'}},
  {formatVersion:1,current:{...current,agentVersion:'invalid'}},
  {formatVersion:1,current,unexpected:true}
 ])await assert.rejects(readInstallationExpectation(JSON.stringify(value),digest))
 await assert.rejects(readInstallationExpectation(' '.repeat(1024*1024+1),digest))
})

test('imported installation expectation survives reopen and refuses inconsistent Host changes',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot,hostInput}=await import('../src/probe/managed-host.ts'),{readInstallationExpectation}=await import('../src/probe/installation-expectation.ts'),{createHash}=await import('node:crypto')
 const raw=new DatabaseSync(':memory:');let store=await sqliteSubagent(raw)
 const current={installationId:'agent-'+'a'.repeat(64),agentVersion:'0.16.10',manifestSha256:'a'.repeat(64),arch:'arm64',protocol:AGENT_PROTOCOL_VERSION}
 const expectation=await readInstallationExpectation(JSON.stringify({formatVersion:1,current}),async s=>createHash('sha256').update(s).digest('hex'))
 const {paths,root,...identity}=config
 const value={...identity,name:'Imported registry',installationId:current.installationId,installationExpectation:expectation}
 try{
  await store.createConversation('c','C')
  const h=await store.managedHosts.create(randomUUID(),value)
  await store.managedHosts.bind('c',snapshot(h),root)
  store=await sqliteSubagent(raw)
  assert.deepEqual(await store.managedHosts.read(h.id),h);assert.deepEqual(hostInput(h),value)
  await assert.rejects(store.managedHosts.update(snapshot(h),{...value,binaryDigest:'sha256:'+'b'.repeat(64)}))
  await assert.rejects(store.managedHosts.update(snapshot(h),{...value,installationExpectation:{...expectation,signatureVerified:true}}))
  const renamed=await store.managedHosts.update(snapshot(h),{...hostInput(h),name:'Renamed'})
  assert.deepEqual(renamed.installationExpectation,expectation);assert.equal((await store.managedHosts.binding('c')).stale,true)
  await assert.rejects(store.managedHosts.assertCurrent(snapshot(h)))
 }finally{raw.close()}
})

test('registry expectation matches observed status before any workspace access; wrong version or architecture stops attach',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot}=await import('../src/probe/managed-host.ts'),{readInstallationExpectation}=await import('../src/probe/installation-expectation.ts'),{createHash}=await import('node:crypto')
 const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
 const current={installationId:'agent-'+'a'.repeat(64),agentVersion:'0.16.10',manifestSha256:'a'.repeat(64),arch:'arm64',protocol:AGENT_PROTOCOL_VERSION}
 const expectation=await readInstallationExpectation(JSON.stringify({formatVersion:1,current}),async s=>createHash('sha256').update(s).digest('hex'))
 const {paths,root,...identity}=config
 const selected={...config,installationId:current.installationId}
 try{
  const h=await store.managedHosts.create(randomUUID(),{...identity,name:'Imported registry',installationId:current.installationId,installationExpectation:expectation})
  const expected=snapshot(h),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
  const p=peer({welcome:{installationId:current.installationId},status:{installationId:current.installationId}})
  const registryInspection=await registryFixture(selected)
  const ws=await open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection})
  assert.deepEqual(ws.receipt.installationExpectation,expectation)
  assert.equal(ws.receipt.observedPlatform,'darwin');assert.equal(ws.receipt.agentVersion,current.agentVersion);assert.equal(ws.receipt.architecture,current.arch)
  assert.deepEqual(p.requests.map(r=>r.method),['agent/status','agent/capabilities','workspace/validate','workspace/modelTools'])
  await ws.close()
  for(const changed of [{agentVersion:'0.16.11'},{architecture:'x64'},{draining:true}]){
    const bad=peer({welcome:{installationId:current.installationId},status:{installationId:current.installationId,...changed}})
    await assert.rejects(open(bad,{config:selected,managedHost:expected,assertHostCurrent,registryInspection}))
    assert.deepEqual(bad.requests.map(r=>r.method),['agent/status'])
    assert.equal(bad.closeCount,1)
  }
 }finally{raw.close()}
})

async function registryFixture(selected,changes={}){
 const {observeRemoteRegistry}=await import('../src/probe/installation-expectation.ts'),{createHash}=await import('node:crypto')
 const current={installationId:selected.installationId,agentVersion:'0.16.10',manifestSha256:selected.binaryDigest.slice(7),arch:'arm64',protocol:AGENT_PROTOCOL_VERSION,...changes}
 const initial=await observeRemoteRegistry(enc.encode(JSON.stringify({formatVersion:1,current})),async s=>createHash('sha256').update(s).digest('hex'),selected)
 return {initial,recheck:async()=>initial}
}

test('managed registry inspection must precede fixed attach and recheck exact authenticated bytes',async()=>{
 const {inspectAndAttachManaged}=await import('../src/probe/managed-agent-attach.ts')
 const {createHash}=await import('node:crypto')
 const current={installationId:'agent-'+'a'.repeat(64),agentVersion:'0.16.10',manifestSha256:'a'.repeat(64),arch:'arm64',protocol:AGENT_PROTOCOL_VERSION}
 const selected={...config,installationId:current.installationId}
 const raw=JSON.stringify({formatVersion:1,current})
 const host={...selected,name:'Fixture',id:randomUUID(),revision:1,hostKeyGeneration:1}
 const signal=new AbortController().signal
 let reads=0,attaches=0,checks=0,bytes=enc.encode(raw)
 const input={config:selected,signal,assertHostCurrent:async()=>{checks++;return host},readRegistry:async()=>{reads++;return bytes},attach:async()=>{attaches++;return true},digest:async s=>createHash('sha256').update(s).digest('hex')}
 const inspection=await inspectAndAttachManaged(input)
 assert.equal(reads,1);assert.equal(attaches,1);assert.equal(checks,2)
 assert.equal(inspection.initial.source,'authenticated-sftp-registry')
 assert.equal(inspection.initial.registrySha256,await input.digest(raw))
 assert.deepEqual(await inspection.recheck(),inspection.initial)
 bytes=enc.encode(raw+' ')
 await assert.rejects(inspection.recheck(),/changed/)
 assert.equal(attaches,1)
 for(const invalid of [enc.encode('{}'),enc.encode(JSON.stringify({formatVersion:1,current:{...current,installationId:'agent-'+'b'.repeat(64)}})),new Uint8Array(1048577),Uint8Array.of(0xff)]){
  bytes=invalid;await assert.rejects(inspectAndAttachManaged(input))
 }
 assert.equal(attaches,1)
 bytes=enc.encode(raw)
 const cancelled=new AbortController();cancelled.abort()
 await assert.rejects(inspectAndAttachManaged({...input,signal:cancelled.signal}))
 assert.equal(attaches,1)
})

test('managed connection requires registry evidence and rejects changed registry before workspace validation',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot}=await import('../src/probe/managed-host.ts')
 const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
 const installationId='agent-'+'a'.repeat(64),selected={...config,installationId}
 const {paths,root,...identity}=selected
 try{
  const host=await store.managedHosts.create(randomUUID(),{...identity,name:'Registry'})
  const expected=snapshot(host),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
  const options={welcome:{installationId},status:{installationId}}
  const noEvidence=peer(options)
  await assert.rejects(open(noEvidence,{config:selected,managedHost:expected,assertHostCurrent}))
  assert.equal(noEvidence.prefaces.length,0);assert.equal(noEvidence.closeCount,1)
  const registryInspection=await registryFixture(selected)
  const p=peer(options),ws=await open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection})
  assert.deepEqual(ws.receipt.remoteRegistry,registryInspection.initial);await ws.close()
  const changed=peer(options)
  await assert.rejects(open(changed,{config:selected,managedHost:expected,assertHostCurrent,registryInspection:{...registryInspection,recheck:async()=>({...registryInspection.initial,registrySha256:'b'.repeat(64)})}}))
  assert.deepEqual(changed.requests.map(r=>r.method),['agent/status']);assert.equal(changed.closeCount,1)
 }finally{raw.close()}
})

test('managed Host revision changed during capability discovery blocks workspace validation',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot,hostInput}=await import('../src/probe/managed-host.ts')
 const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
 const installationId='agent-'+'a'.repeat(64),selected={...config,installationId}
 const {paths,root,...identity}=selected
 try{
   const h=await store.managedHosts.create(randomUUID(),{...identity,name:'Old'})
   const expected=snapshot(h),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
   const registryInspection=await registryFixture(selected)
   const p=peer({welcome:{installationId},status:{installationId},beforeReply:async m=>{
     if(m.method==='agent/capabilities')await store.managedHosts.update(expected,{...hostInput(h),name:'Changed during discovery'})
   }})
   await assert.rejects(open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection}),/changed/i)
   assert.deepEqual(p.requests.map(r=>r.method),['agent/status','agent/capabilities'])
   assert.equal(p.closeCount,1)
   assert.equal((await store.managedHosts.read(h.id)).revision,2)
 }finally{raw.close()}
})

test('managed Host revision changed during workspace validation closes lease without fetching catalog',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot,hostInput}=await import('../src/probe/managed-host.ts')
 const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
 const installationId='agent-'+'a'.repeat(64),selected={...config,installationId}
 const {paths,root,...identity}=selected
 try{
   const h=await store.managedHosts.create(randomUUID(),{...identity,name:'Old'})
   const expected=snapshot(h),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
   const registryInspection=await registryFixture(selected)
   const p=peer({welcome:{installationId},status:{installationId},beforeReply:async m=>{
     if(m.method==='workspace/validate')await store.managedHosts.update(expected,{...hostInput(h),name:'Changed during validation'})
   }})
   await assert.rejects(open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection}),/changed/i)
   assert.deepEqual(p.requests.map(r=>r.method),['agent/status','agent/capabilities','workspace/validate','workspace/close'])
   assert.equal(p.closeCount,1)
   assert.equal((await store.managedHosts.read(h.id)).revision,2)
 }finally{raw.close()}
})

test('Agent-run compression during a real child tool loop retains parent identity and original output; summary profile isolated',async()=>{
 const {createHash}=await import('node:crypto');const {DatabaseSync}=await import('node:sqlite');const {runStoredChat}=await import('../src/probe/direct-chat-store.ts')
 const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
 const settings={enabled:true,agentRunEnabled:true,triggerTokens:8000,recentRawTokens:4000,modelSource:{kind:'profile',profileId:'summary-profile'}}
 await store.createConversation('c','C');await store.setCompressionSettings('c',settings)
 const body='CHILD-TOOL-OUTPUT\n'+'界'.repeat(6000),bytes=enc.encode(body),ref={handle:'rg:child',nextCursor:0,totalBytes:bytes.length}
 let executions=0,hostReads=0
 const p=peer({action:a=>{
  if(a.kind==='call'){executions++;return nativeResult({exitCode:0,stdout:'',stderr:'',stdoutTruncated:true,stderrTruncated:false,stdoutReference:ref},[ref])}
  hostReads++;return {kind:'page',page:{handle:ref.handle,content:body,cursor:0,nextCursor:bytes.length,totalBytes:bytes.length,eof:true}}
 }})
 const ws=await open(p,{config:programmingConfig('workspace_rg','subagent_delegate')})
 const digest=async s=>createHash('sha256').update(s).digest('hex')
 let round=0,summaryCalls=0
 try{
 const rows=await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'PARENT-OBJECTIVE',includeHistory:false,remoteWorkspace:ws,connection:subagentConnection,compression:{id:'unused',digest,expectedSettings:settings,resolveSummaryProfile:async id=>{
    assert.equal(id,'summary-profile');return {...subagentConnection,baseUrl:'https://summary.invalid/v1',model:'summary'}
 }},fetcher:async(url,init)=>{
   const b=JSON.parse(init.body),last=b.messages.at(-1);round++
   if(round===1)return subagentTool('delegate','subagent_delegate',{task:'CHILD-OBJECTIVE'})
   if(round===2)return subagentTool('search','workspace_rg',{args:['--files']})
   if(round===3){assert.equal(JSON.parse(last.content).stdoutReference.handle,ref.handle);return subagentTool('page','output_read',{handle:ref.handle,cursor:0,limitBytes:16000},{prompt_tokens:16000,completion_tokens:5,total_tokens:16005})}
   if(round===4){
     summaryCalls++;assert.equal(new URL(url).origin,'https://summary.invalid');assert.equal(b.model,'summary');assert.equal(b.tools,undefined)
     const source=JSON.parse(last.content);assert.equal(source.originalTask,'CHILD-OBJECTIVE');assert.equal(source.earlierRounds.length,2);assert.equal(source.confirmedToolIndex[0].exitCode,0);assert.equal(source.confirmedToolIndex[1].page.handle,ref.handle);assert.equal(source.confirmedToolIndex[1].page.nextCursor,JSON.parse(source.earlierRounds[1].result).nextCursor);assert.match(source.earlierRounds[1].result,/CHILD-TOOL-OUTPUT/);assert.ok(!JSON.stringify(b).includes('PARENT-OBJECTIVE'))
     return subagentAnswer('Child search completed; long output retained in rg:child.',{prompt_tokens:7000,completion_tokens:20,total_tokens:7020})
   }
   if(round===5){
     assert.equal(b.model,'fixture');assert.ok(JSON.stringify(b).includes('CHILD-OBJECTIVE'));assert.ok(JSON.stringify(b).includes('rg:child'));assert.equal(b.messages.filter(m=>m.role==='tool').length,0)
     return subagentAnswer('Child finished.')
   }
   assert.equal(round,6);assert.equal(JSON.parse(last.content).status,'completed');assert.equal(b.model,'fixture');return subagentAnswer('Parent finished.')
 }})
 const t=rows[0];assert.equal(t.status,'complete',JSON.stringify(t.diagnostic));assert.equal(t.answer,'Parent finished.');assert.equal(summaryCalls,1)
 const c=t.toolTrace.compressions[0],child=t.toolTrace.activities[0].subagent
 assert.equal(c.state,'complete');assert.equal(c.childRunId,child.childRunId);assert.equal(c.profileId,'summary-profile');assert.equal(c.model,'summary');assert.equal(c.usage.outputTokens,20)
 assert.deepEqual(c.coveredCallIds,t.toolTrace.activities.slice(1).map(a=>a.callId));assert.equal(child.state,'completed');assert.equal(child.modelCalls.length,3);assert.equal(t.toolTrace.modelCalls.length,2)
 assert.equal(executions,1);assert.equal(hostReads,1);assert.equal(t.retainedOutputs[0].totalBytes,bytes.length)
 await ws.close()
 }finally{await ws.close();raw.close()}
})

test('managed Host revision remains binding across execution compression; stale read denied before dispatch',async()=>{
 const {DatabaseSync}=await import('node:sqlite'),{snapshot,hostInput}=await import('../src/probe/managed-host.ts')
 const {runStoredChat}=await import('../src/probe/direct-chat-store.ts'),{createHash}=await import('node:crypto')
 const digest=async s=>createHash('sha256').update(s).digest('hex')
 const installationId='agent-'+'a'.repeat(64),selected={...config,installationId}
 const {paths,root,...identity}=selected
 for(const changeHost of [false,true]){
   const raw=new DatabaseSync(':memory:'),store=await sqliteSubagent(raw)
   const settings={enabled:true,agentRunEnabled:true,triggerTokens:8000,recentRawTokens:4000}
   await store.createConversation('c','C');await store.setCompressionSettings('c',settings)
   const h=await store.managedHosts.create(randomUUID(),{...identity,name:'Compression fixture'})
   const expected=snapshot(h),assertHostCurrent=()=>store.managedHosts.assertCurrent(expected,selected)
   const registryInspection=await registryFixture(selected)
   const p=peer({welcome:{installationId},status:{installationId}})
   const ws=await open(p,{config:selected,managedHost:expected,assertHostCurrent,registryInspection})
   const reasoning='Earlier synthetic reasoning. '.repeat(1000)
   let round=0
   try{
     const rows=await runStoredChat({store,conversationId:'c',id:randomUUID(),prompt:'read evidence',includeHistory:false,remoteWorkspace:ws,connection:subagentConnection,compression:{id:'unused',digest,expectedSettings:settings},fetcher:async(_,init)=>{
       const b=JSON.parse(init.body);round++
       if(round===1){
         assert.deepEqual(b.tools.map(t=>t.function.name),['workspace_read_text'])
         return subagentResponse(subagentChoice({reasoning_content:reasoning}),subagentChoice({tool_calls:[{index:0,id:'first',type:'function',function:{name:'workspace_read_text',arguments:JSON.stringify({path:'selected.txt',offset:2,limit:1})}}]}),subagentChoice({},'tool_calls'),{choices:[],usage:{prompt_tokens:12000,completion_tokens:100,total_tokens:12100}},'[DONE]')
       }
       if(round===2){
         assert.equal(b.tools,undefined)
         const source=JSON.parse(b.messages.at(-1).content)
         assert.equal(source.earlierRounds[0].result,content)
         assert.equal(source.earlierRounds[0].reasoning,reasoning)
         if(changeHost)await store.managedHosts.update(expected,{...hostInput(h),name:'Revised during summary'})
         return subagentAnswer('Selected text was read; retain original read scope.',{prompt_tokens:15,completion_tokens:5,total_tokens:20})
       }
       if(round===3){
         assert.deepEqual(b.tools.map(t=>t.function.name),['workspace_read_text'])
         assert.equal(b.messages.filter(m=>m.role==='tool').length,0)
         assert.ok(!JSON.stringify(b).includes(reasoning))
         return subagentTool('second','workspace_read_text',{path:'selected.txt',offset:2,limit:1})
       }
       assert.equal(changeHost,false)
       assert.equal(round,4)
       assert.equal(b.messages.at(-1).content,content)
       return subagentAnswer('Read scope retained.')
     }})
     const t=rows[0]
     assert.equal(t.status,changeHost?'failed':'complete')
     assert.deepEqual(t.requestContext.remoteWorkspace.managedHost,expected)
     assert.deepEqual(t.requestContext.remoteWorkspace.remoteRegistry,registryInspection.initial)
     assert.equal(t.toolTrace.compressions[0].state,'complete')
     assert.deepEqual(t.toolTrace.compressions[0].coveredCallIds,['first'])
     assert.equal(t.toolTrace.activities[0].state,'completed')
     assert.equal(t.toolTrace.activities[0].output,content)
     assert.equal(t.toolTrace.activities[1].state,changeHost?'failed':'completed')
     assert.equal(p.requests.filter(r=>r.params?.action?.kind==='call').length,changeHost?1:2)
     assert.equal(round,changeHost?3:4)
     await ws.close()
     assert.equal(p.closeCount,1)
     assert.equal(p.requests.at(-1).method,'workspace/close')
     assert.equal((await store.managedHosts.read(h.id)).revision,changeHost?2:1)
   }finally{await ws.close();raw.close()}
 }
})
