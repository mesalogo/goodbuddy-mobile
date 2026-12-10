import {createServer} from 'node:http'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openChatStore, runStoredChat } from '../src/probe/direct-chat-store.ts'
import { openLocalMaterials, MAX_LOCAL_FILE_BYTES, safeFileName } from '../src/probe/local-materials.ts'
import { captureCameraMaterial } from '../src/probe/camera-material.ts'
import { saveVoiceTranscription } from '../src/probe/voice-transcription.ts'
import { openLocalMatters,reviewMatterContext,parseMatterContextDocument } from '../src/probe/local-matters.ts'

async function fixture(fn){
  const dir=mkdtempSync(join(tmpdir(),'gb-materials-'))
  const path=join(dir,'chat.db')
  const root=join(dir,'files')
  const files={
    async write(id,name,bytes){mkdirSync(join(root,id),{recursive:true});writeFileSync(join(root,id,name),bytes,{flag:'wx'})},
    async read(id,name){return new Uint8Array(readFileSync(join(root,id,name)))},
    async remove(id){rmSync(join(root,id),{recursive:true,force:true})},
    async digest(bytes){return createHash('sha256').update(bytes).digest('hex')}
  }
  let raw,db,chat,materials
  const open=async()=>{
    raw=new DatabaseSync(path)
    db={async execAsync(sql){raw.exec(sql)},async runAsync(sql,...args){return raw.prepare(sql).run(...args)},async getAllAsync(sql,...args){return raw.prepare(sql).all(...args).map(row=>({...row}))}}
    chat=await openChatStore(db);materials=await openLocalMaterials(db,files)
  }
  try{
    await open()
    await chat.createConversation('a','First');await chat.createConversation('b','Second')
    await fn({get chat(){return chat},get materials(){return materials},get db(){return db},files,root,async reopen(){raw.close();await open()}})
  }finally{raw?.close();rmSync(dir,{recursive:true,force:true})}
}
test('binary import stores exact independent bytes and survives reopening without crossing conversations',()=>fixture(async f=>{
  const bytes=Uint8Array.from([0,255,3,128,12])
  const original=await f.materials.importFile('binary','a','../../unsafe.png','image/png',bytes)
  assert.equal(original.name,safeFileName('../../unsafe.png'))
  assert.equal(original.name.includes('/'),false)
  await f.reopen()
  assert.equal((await f.materials.list('a')).length,1)
  assert.deepEqual(await f.materials.list('b'),[])
  assert.deepEqual((await f.materials.verify('a','binary')).bytes,bytes)
  await assert.rejects(f.materials.verify('b','binary'))
  await assert.rejects(f.materials.remove('b','binary'))
  assert.equal(existsSync(join(f.root,'binary',original.name)),true)
  await f.materials.remove('a','binary')
  await f.reopen()
  assert.deepEqual(await f.materials.list('a'),[])
  assert.equal(existsSync(join(f.root,'binary')),false)
}))
test('start a separate linked conversation atomically; restore association and selection without copying data',()=>fixture(async f=>{
  let m=await openLocalMatters(f.db,f.materials)
  await m.create('matter','Workspace research','Choose an execution approach')
  await m.linkConversation('matter','a')
  await f.materials.importFile('brief','a','brief.txt','text/plain',new TextEncoder().encode('Existing research'))
  await f.chat.selectConversation('a')
  await m.createLinkedConversation('matter','new','Independent discussion')
  assert.equal(await f.chat.selectedConversation(),'new')
  assert.deepEqual((await m.forConversation('new')).map(x=>x.id),['matter'])
  assert.deepEqual(await f.chat.list('new'),[])
  assert.deepEqual(await f.materials.list('new'),[])
  assert.equal((await f.chat.conversations()).find(x=>x.id==='new').projectId,null)
  await assert.rejects(m.createLinkedConversation('missing','orphan','Missing matter'))
  await assert.rejects(m.createLinkedConversation('matter','a','Duplicate ID'))
  await f.db.execAsync(`CREATE TRIGGER fail_link BEFORE INSERT ON local_matter_conversations WHEN NEW.conversation_id='failed' BEGIN SELECT RAISE(ABORT,'injected link failure'); END;`)
  await assert.rejects(m.createLinkedConversation('matter','failed','Failure'))
  assert.equal(await f.chat.selectedConversation(),'new')
  assert.equal((await f.chat.conversations()).some(x=>['orphan','failed'].includes(x.id)),false)
  await f.reopen();m=await openLocalMatters(f.db,f.materials)
  assert.equal(await f.chat.selectedConversation(),'new')
  assert.deepEqual((await m.forConversation('new')).map(x=>x.id),['matter'])
  assert.deepEqual((await m.conversations('matter')).map(x=>x.id),['a','new'])
  assert.equal((await f.materials.verify('a','brief')).row.name,'brief.txt')
  assert.deepEqual(await f.materials.list('new'),[])
}))
test('review exact snapshot before adopting it; reject changed hash and wrong conversation',()=>fixture(async f=>{
  const m=await openLocalMatters(f.db,f.materials)
  await m.create('matter','Research','Review evidence')
  await m.linkConversation('matter','a')
  await m.createLinkedConversation('matter','next','Review')
  await m.append({id:'entry',matterId:'matter',conversationId:'a',kind:'understanding',text:'Prior observation'})
  const snap=await m.saveContext({id:'snapshot',matterId:'matter',conversationId:'next',entryIds:['entry'],sourceEntryIds:[]})
  const review=await reviewMatterContext(f.materials,'next',snap.id,snap.sha256)
  assert.equal(review.conversationId,'next');assert.equal(review.materialId,snap.id);assert.equal(review.sha256,snap.sha256)
  assert.equal(JSON.parse(review.text).entries[0].text,'Prior observation')
  assert.deepEqual(review.document,JSON.parse(review.text))
  await assert.rejects(reviewMatterContext(f.materials,'a',snap.id,snap.sha256))
  await assert.rejects(reviewMatterContext(f.materials,'next',snap.id,'wrong'))
  const prepared=await f.materials.verify('next',snap.id)
  assert.equal(new TextDecoder().decode(prepared.bytes),review.text)
  assert.deepEqual(await f.chat.list('next'),[])
  await f.materials.remove('next',snap.id)
  await assert.rejects(reviewMatterContext(f.materials,'next',snap.id,snap.sha256))
}))
test('a matter spans conversations while preserving recorded decisions, actions and source integrity across restart',()=>fixture(async f=>{
  let matters=await openLocalMatters(f.db,f.materials)
  await matters.create('matter','Inspect device','Establish a usable connection')
  await matters.linkConversation('matter','a')
  const source=await f.materials.importFile('source','a','Observation.txt','text/plain',new TextEncoder().encode('USB detected'))
  await matters.append({id:'e1',matterId:'matter',conversationId:'a',kind:'understanding',text:'Device detected',materialId:source.id,materialSha256:source.sha256})
  await matters.append({id:'e2',matterId:'matter',conversationId:'a',kind:'decision',text:'Test the connection'})
  await assert.rejects(matters.append({id:'bad',matterId:'matter',conversationId:'b',kind:'result',text:'Not linked'}))
  await matters.linkConversation('matter','b')
  await matters.append({id:'e3',matterId:'matter',conversationId:'b',kind:'action',text:'Run connection test'})
  await matters.append({id:'e4',matterId:'matter',conversationId:'b',kind:'result',text:'Reported connection passed'})
  await f.reopen()
  matters=await openLocalMatters(f.db,f.materials)
  assert.equal((await matters.list())[0].intent,'Establish a usable connection')
  assert.deepEqual((await matters.conversations('matter')).map(x=>x.id),['a','b'])
  const entries=await matters.entries('matter')
  assert.deepEqual(entries.map(e=>[e.id,e.conversationId,e.kind]),[['e1','a','understanding'],['e2','a','decision'],['e3','b','action'],['e4','b','result']])
  assert.equal(entries[0].materialSha256,source.sha256)
  assert.equal(await matters.checkSource('matter','e1'),'verified')
  assert.deepEqual(await f.materials.list('b'),[])
  assert.equal((await f.materials.verify('a',source.id)).row.sha256,source.sha256)
  await f.materials.remove('a',source.id)
  assert.equal(await matters.checkSource('matter','e1'),'missing')
  await f.materials.importFile('source','a','Other.txt','text/plain',new TextEncoder().encode('Changed'))
  assert.equal(await matters.checkSource('matter','e1'),'mismatch')
  assert.equal((await matters.entries('matter')).length,4)
}))
test('matter rejects absent scope, wrong hash, invalid record and cross-conversation source; no implicit context',()=>fixture(async f=>{
  const m=await openLocalMatters(f.db,f.materials)
  await m.create('one','Matter one','Goal one')
  await m.create('two','Matter two','Goal two')
  await m.linkConversation('one','a')
  await m.linkConversation('two','a')
  await assert.rejects(m.linkConversation('one','a'))
  await assert.rejects(m.linkConversation('one','absent'))
  const src=await f.materials.importFile('other','b','Other.txt','text/plain',new TextEncoder().encode('private other conversation'))
  const input={id:'record',matterId:'one',conversationId:'a',kind:'question',text:'How to proceed?'}
  for(const change of [{matterId:'absent'},{kind:'complete'},{text:' '},{text:'中'.repeat(4001)},{materialId:src.id,materialSha256:src.sha256},{materialSha256:'wrong'}])await assert.rejects(m.append({...input,...change}))
  await m.append(input)
  assert.deepEqual(await m.entries('two'),[])
  await assert.rejects(m.checkSource('two','record'))
  let request
  await runStoredChat({store:f.chat,conversationId:'a',id:'ordinary',prompt:'Hello',connection,materials:{store:f.materials,ids:[]},includeHistory:false,fetcher:async(_url,init)=>{request=JSON.parse(init.body);return response()}})
  assert.deepEqual(request.messages,[{role:'user',content:'Hello'}])
}))
test('selected matter snapshot bridges linked chats with exact authorized text and remains an explicit material',()=>fixture(async f=>{
  let m=await openLocalMatters(f.db,f.materials)
  await m.create('matter','Inspect connection','Verify the result')
  await m.linkConversation('matter','a')
  await m.linkConversation('matter','b')
  const source=await f.materials.importFile('evidence','a','Readback.txt','text/plain',new TextEncoder().encode('Actual readback: USB detected.'))
  const privateSource=await f.materials.importFile('private','a','Other.txt','text/plain',new TextEncoder().encode('Not authorized for this snapshot.'))
  await m.append({id:'first',matterId:'matter',conversationId:'a',kind:'understanding',text:'Connection observed',materialId:source.id,materialSha256:source.sha256})
  await m.append({id:'hidden',matterId:'matter',conversationId:'a',kind:'question',text:'Unselected question',materialId:privateSource.id,materialSha256:privateSource.sha256})
  await m.append({id:'second',matterId:'matter',conversationId:'b',kind:'decision',text:'Read back the state'})
  const input={id:'snapshot',matterId:'matter',conversationId:'b',entryIds:['second','first'],sourceEntryIds:['first']}
  const snapshot=await m.saveContext(input)
  await f.reopen()
  m=await openLocalMatters(f.db,f.materials)
  const verified=await f.materials.verify('b',snapshot.id)
  const content=new TextDecoder().decode(verified.bytes)
  const parsed=JSON.parse(content)
  assert.equal(parsed.matterId,'matter');assert.equal(parsed.initialIntent,'Verify the result')
  assert.deepEqual(parsed.entries.map(e=>e.id),['first','second'])
  assert.equal(parsed.entries[0].source.content,'Actual readback: USB detected.')
  assert.equal(parsed.entries[0].source.sha256,source.sha256)
  const review=await reviewMatterContext(f.materials,'b',snapshot.id,snapshot.sha256)
  assert.deepEqual(review.document,parsed);assert.equal(review.text,content)
  assert.equal(review.document.entries[1].source,null)
  for(const bad of [{...parsed,unknown:'unseen'}, {...parsed,entries:[{...parsed.entries[0],kind:'unknown'}]}, {...parsed,entries:[{...parsed.entries[0],source:{...parsed.entries[0].source,inclusion:'reference-only'}}]}, {...parsed,entries:[{...parsed.entries[0],source:{...parsed.entries[0].source,content:undefined}}]}, {...parsed,entries:[parsed.entries[0],parsed.entries[0]]}])assert.throws(()=>parseMatterContextDocument(JSON.stringify(bad)))
  assert.ok(!content.includes('Unselected question'));assert.ok(!content.includes('Not authorized for this snapshot.'))
  assert.equal((await f.materials.list('a')).length,2)
  const referenceOnly=await m.saveContext({...input,id:'reference-only',sourceEntryIds:[]})
  const reference=JSON.parse(new TextDecoder().decode((await f.materials.verify('b',referenceOnly.id)).bytes))
  assert.equal(reference.entries[0].source.inclusion,'reference-only')
  assert.ok(!('content' in reference.entries[0].source))
  assert.deepEqual((await reviewMatterContext(f.materials,'b',referenceOnly.id,referenceOnly.sha256)).document,reference)
  const requests=[]
  const fetcher=async(_url,init)=>{requests.push(JSON.parse(init.body));return response()}
  await runStoredChat({store:f.chat,conversationId:'b',id:'ordinary',prompt:'Ordinary question',connection,materials:{store:f.materials,ids:[]},includeHistory:false,fetcher})
  assert.deepEqual(requests[0].messages,[{role:'user',content:'Ordinary question'}])
  await runStoredChat({store:f.chat,conversationId:'b',id:'continue',prompt:'Continue this matter',connection,materials:{store:f.materials,ids:[snapshot.id]},includeHistory:false,fetcher})
  assert.equal(requests[1].messages.length,1)
  assert.equal(JSON.parse(requests[1].messages[0].content).selected_materials[0].content,content)
  assert.equal((await f.chat.list('b'))[1].requestContext.materials[0].sha256,snapshot.sha256)
  await f.materials.remove('a',source.id)
  await assert.rejects(m.saveContext({...input,id:'new-snapshot'}))
  assert.deepEqual((await f.materials.verify('b',snapshot.id)).bytes,verified.bytes)
}))
test('matter snapshot rejects wrong scope, duplicate selections, missing and invalid sources, and oversized content',()=>fixture(async f=>{
  const m=await openLocalMatters(f.db,f.materials)
  await m.create('one','One','Goal')
  await m.create('two','Two','Other')
  await m.linkConversation('one','a')
  await m.linkConversation('two','a')
  const source=await f.materials.importFile('src','a','Large.txt','text/plain',new TextEncoder().encode('x'.repeat(64000)))
  const binary=await f.materials.importFile('bin','a','Audio.m4a','audio/mp4',Uint8Array.of(1,2,3))
  await m.append({id:'a1',matterId:'one',conversationId:'a',kind:'understanding',text:'First',materialId:source.id,materialSha256:source.sha256})
  await m.append({id:'a2',matterId:'one',conversationId:'a',kind:'question',text:'Second',materialId:binary.id,materialSha256:binary.sha256})
  await m.append({id:'a3',matterId:'one',conversationId:'a',kind:'decision',text:'Third'})
  await m.append({id:'b1',matterId:'two',conversationId:'a',kind:'result',text:'Other matter'})
  const input={id:'snap',matterId:'one',conversationId:'a',entryIds:['a1'],sourceEntryIds:[]}
  for(const change of [{conversationId:'b'},{entryIds:[]},{entryIds:['a1','a1']},{entryIds:['b1']},{sourceEntryIds:['a2']},{sourceEntryIds:['a1','a1']},{sourceEntryIds:['a1']},{entryIds:['a2'],sourceEntryIds:['a2']},{entryIds:['a3'],sourceEntryIds:['a3']}])await assert.rejects(m.saveContext({...input,...change}))
  writeFileSync(join(f.root,source.id,source.name),'tampered')
  await assert.rejects(m.saveContext({...input,sourceEntryIds:['a1']}))
  assert.equal((await f.materials.list('a')).length,2)
}))
test('user revisions preserve source, reason, direct relationship and independent selection after reopening',()=>fixture(async f=>{
  const encoder=new TextEncoder()
  const original=await f.materials.importFile('original','a','Field.txt','text/plain',encoder.encode('Meeting on Tuesday.'))
  const draft=await f.materials.prepareRevision('a',original.id)
  assert.equal(draft.text,'Meeting on Tuesday.')
  const first=await f.materials.saveRevision({id:'revision-1',conversationId:'a',sourceId:draft.sourceId,sourceSha256:draft.sourceSha256,text:'Meeting on Wednesday.',reason:'Checked the calendar.'})
  const secondDraft=await f.materials.prepareRevision('a',first.id)
  assert.equal(secondDraft.text,'Meeting on Wednesday.')
  const second=await f.materials.saveRevision({id:'revision-2',conversationId:'a',sourceId:first.id,sourceSha256:first.sha256,text:'Meeting on Wednesday at 10:00.',reason:'Confirmed time.'})
  await f.reopen()
  assert.equal((await f.materials.list('a')).length,3)
  assert.deepEqual(await f.materials.list('b'),[])
  assert.deepEqual((await f.materials.verify('a',original.id)).bytes,encoder.encode('Meeting on Tuesday.'))
  const verified=await f.materials.verify('a',second.id)
  const [header,body]=new TextDecoder().decode(verified.bytes).split('\n\n')
  assert.equal(verified.row.revisionSourceId,first.id);assert.equal(verified.row.revisionSourceSha256,first.sha256)
  assert.equal(JSON.parse(header).reason,'Confirmed time.')
  assert.equal(JSON.parse(header).sourceMaterialSha256,first.sha256)
  assert.equal(body,'Meeting on Wednesday at 10:00.')
  assert.equal((await f.materials.revisionSource('a',second.id)).status,'verified')
  assert.equal((await f.materials.revisionSource('a',first.id)).row.id,original.id)
  await assert.rejects(f.materials.revisionSource('b',second.id))
  const requests=[]
  const fetcher=async(_url,init)=>{requests.push(JSON.parse(init.body));return response()}
  await runStoredChat({store:f.chat,conversationId:'a',id:'revision-chat',prompt:'use corrected time',connection,materials:{store:f.materials,ids:[second.id]},includeHistory:false,fetcher})
  const selected=JSON.parse(requests[0].messages[0].content).selected_materials
  assert.equal(selected.length,1);assert.equal(selected[0].id,second.id)
  assert.equal(selected[0].content,new TextDecoder().decode(verified.bytes))
  // Deleting a source is allowed, but never implies the revision lost its provenance.
  await f.materials.remove('a',first.id)
  await f.reopen()
  assert.equal((await f.materials.revisionSource('a',second.id)).status,'missing')
  assert.equal((await f.materials.verify('a',second.id)).row.revisionSourceSha256,first.sha256)
  await f.materials.importFile(first.id,'a','Reused.txt','text/plain',encoder.encode('A different source'))
  assert.equal((await f.materials.revisionSource('a',second.id)).status,'mismatch')
}))
test('invalid revisions never write, imported provenance-like text is not an app-owned relation',()=>fixture(async f=>{
  const encoder=new TextEncoder()
  const text=JSON.stringify({method:'user-revision',sourceMaterialId:'fake'})+'\n\nUntrusted imported content'
  const original=await f.materials.importFile('original','a','Revision-fake.txt','text/plain',encoder.encode(text))
  assert.equal((await f.materials.prepareRevision('a',original.id)).text,text)
  await assert.rejects(f.materials.revisionSource('a',original.id))
  const input={id:'new',conversationId:'a',sourceId:original.id,sourceSha256:original.sha256,text:'Corrected',reason:'Correction'}
  for(const change of [{conversationId:'b'},{sourceSha256:'wrong'},{text},{text:' '},{text:'\u0000'},{reason:''},{reason:'中'.repeat(400)},{text:'中'.repeat(22000)}])
    await assert.rejects(f.materials.saveRevision({...input,...change}))
  assert.equal((await f.materials.list('a')).length,1)
  writeFileSync(join(f.root,original.id,original.name),'tampered')
  await assert.rejects(f.materials.saveRevision(input))
  assert.equal((await f.materials.list('a')).length,1)
}))
test('transcript preserves original audio provenance after restart and only explicitly selected text enters chat',()=>fixture(async f=>{
  // A synthetic bounded MP4 container exercises data ownership, not recognition.
  const box=(type,value)=>{const content=Buffer.from(value),header=Buffer.alloc(8);header.writeUInt32BE(8+content.length);header.write(type,4,'ascii');return Buffer.concat([header,content])}
  const audio=new Uint8Array(Buffer.concat([box('ftyp','M4A 0000'),box('mdat','synthetic audio'),box('moov','tracks')]))
  const original=await f.materials.importFile('voice-original','a','Voice-fixture.m4a','audio/mp4',audio)
  const id='11111111-1111-4111-8111-111111111111'
  const transcript='检查现场之后，记录实际结果。'
  const target={endpoint:'https://asr.invalid/v1/audio/transcriptions',model:'fixture-asr',apiKey:'synthetic-key'}
  const result=await saveVoiceTranscription({store:f.materials,conversationId:'a',sourceId:original.id,sourceSha256:original.sha256,id,target,signal:new AbortController().signal,fetcher:async()=>new Response(JSON.stringify({text:transcript}),{headers:{'content-type':'application/json'}})})
  assert.equal(result.saved.id,id)
  await f.reopen()
  assert.deepEqual((await f.materials.verify('a',original.id)).bytes,audio)
  const derived=await f.materials.verify('a',id)
  const [header,text]=new TextDecoder().decode(derived.bytes).split('\n\n')
  assert.equal(JSON.parse(header).sourceMaterialSha256,original.sha256)
  assert.equal(JSON.parse(header).sourceMaterialId,original.id)
  assert.equal(JSON.parse(header).reviewStatus,'unreviewed')
  assert.equal(text,transcript)
  assert.deepEqual(await f.materials.list('b'),[])
  await assert.rejects(f.materials.verify('b',id))
  const requests=[]
  const fetcher=async(_url,init)=>{requests.push(JSON.parse(init.body));return response()}
  await runStoredChat({store:f.chat,conversationId:'a',id:'without-transcript',prompt:'ordinary question',connection,materials:{store:f.materials,ids:[]},includeHistory:false,fetcher})
  assert.deepEqual(requests[0].messages,[{role:'user',content:'ordinary question'}])
  await runStoredChat({store:f.chat,conversationId:'a',id:'with-transcript',prompt:'organize findings',connection,materials:{store:f.materials,ids:[id]},includeHistory:false,fetcher})
  const message=JSON.parse(requests[1].messages[0].content)
  assert.equal(message.selected_materials.length,1)
  assert.equal(message.selected_materials[0].content,new TextDecoder().decode(derived.bytes))
  assert.ok(!JSON.stringify(requests[1]).includes('synthetic audio'))
  assert.ok(!JSON.stringify(requests[1]).includes(target.apiKey))
  assert.equal((await f.chat.list('a'))[1].requestContext.materials[0].id,id)
}))
test('captured photo stays in its original conversation after restart and is transmitted only when explicitly selected',()=>fixture(async f=>{
  const bytes=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64'))
  let cleaned=0
  const result=await captureCameraMaterial({conversationId:'a',id:'captured',store:f.materials,port:{
    async requestPermission(){return true},
    async capture(){return {canceled:false,assets:[{type:'image',uri:'synthetic-camera-cache'}]}},
    open(){return {async read(){return bytes}}},
    async cleanup(){cleaned++}
  }})
  assert.equal(result.kind,'saved');assert.equal(cleaned,1)
  await f.reopen()
  assert.deepEqual((await f.materials.verify('a','captured')).bytes,bytes)
  assert.deepEqual(await f.materials.list('b'),[])
  const requests=[]
  const fetcher=async(_url,init)=>{requests.push(JSON.parse(init.body));return response()}
  await runStoredChat({store:f.chat,conversationId:'a',id:'without-photo',prompt:'ordinary question',connection,materials:{store:f.materials,ids:[]},includeHistory:false,fetcher})
  assert.deepEqual(requests[0].messages,[{role:'user',content:'ordinary question'}])
  await runStoredChat({store:f.chat,conversationId:'a',id:'with-photo',prompt:'inspect photo',connection,materials:{store:f.materials,ids:['captured']},includeHistory:false,fetcher})
  assert.equal(requests[1].messages[0].content[2].image_url.url,'data:image/png;base64,'+Buffer.from(bytes).toString('base64'))
  assert.equal((await f.chat.list('a'))[1].requestContext.materials[0].id,'captured')
}))
test('completed answer export preserves exact Markdown, excludes reasoning and retains source relationship',()=>fixture(async f=>{
  const answer='# 中文🙂\n\n| A | B |\n|---|---|\n|1|2|\n'
  await f.chat.begin('a','turn-1','synthetic')
  await f.chat.append('a','turn-1',{type:'text',delta:answer})
  await f.chat.append('a','turn-1',{type:'reasoning',delta:'private fixture reasoning'})
  await assert.rejects(f.materials.saveAnswer('bad','a','turn-1'))
  await f.chat.finish('a','turn-1','complete')
  await assert.rejects(f.materials.saveAnswer('bad','b','turn-1'))
  const result=await f.materials.saveAnswer('result','a','turn-1')
  assert.equal(result.kind,'answer');assert.equal(result.sourceTurnId,'turn-1')
  await f.reopen()
  assert.equal(new TextDecoder().decode((await f.materials.verify('a','result')).bytes),answer)
  await f.materials.remove('a','result')
  assert.equal((await f.chat.list('a'))[0].answer,answer)
}))
test('changed or missing bytes cannot pass verification',()=>fixture(async f=>{
  const row=await f.materials.importFile('note','a','note.txt','text/plain',new TextEncoder().encode('original'))
  writeFileSync(join(f.root,row.id,row.name),'modified')
  await assert.rejects(f.materials.verify('a','note'),/integrity/)
  rmSync(join(f.root,row.id,row.name))
  await assert.rejects(f.materials.verify('a','note'))
}))
test('failed write leaves no ready file; pending cleanup recovers on reopen',()=>fixture(async f=>{
  const write=f.files.write,remove=f.files.remove
  f.files.write=async(...args)=>{await write(...args);throw new Error('simulated write failure')}
  f.files.remove=async()=>{throw new Error('cleanup unavailable')}
  await assert.rejects(f.materials.importFile('pending','a','note.txt','text/plain',Uint8Array.of(1)))
  assert.equal((await f.materials.list('a'))[0].state,'staging')
  await assert.rejects(f.materials.verify('a','pending'))
  f.files.write=write;f.files.remove=remove
  await f.reopen()
  assert.deepEqual(await f.materials.list('a'),[])
  assert.equal(existsSync(join(f.root,'pending')),false)
}))
test('reject missing conversation, unsafe ID, oversize file and incomplete export',()=>fixture(async f=>{
  await assert.rejects(f.materials.importFile('../bad','a','note.txt','text/plain',Uint8Array.of(1)))
  await assert.rejects(f.materials.importFile('missing','missing','note.txt','text/plain',Uint8Array.of(1)))
  await assert.rejects(f.materials.importFile('large','a','big.bin','application/octet-stream',new Uint8Array(MAX_LOCAL_FILE_BYTES+1)))
  await f.chat.begin('a','failed','prompt')
  await f.chat.append('a','failed',{type:'text',delta:'partial'})
  await f.chat.finish('a','failed','failed')
  await assert.rejects(f.materials.saveAnswer('partial','a','failed'))
  assert.deepEqual(await f.materials.list('a'),[])
}))
test('failed deletion stops sharing and is recovered without deleting the source conversation',()=>fixture(async f=>{
  await f.materials.importFile('note','a','note.txt','text/plain',Uint8Array.of(1))
  const remove=f.files.remove
  f.files.remove=async()=>{throw new Error('unavailable')}
  await assert.rejects(f.materials.remove('a','note'))
  assert.equal((await f.materials.list('a'))[0].state,'deleting')
  await assert.rejects(f.materials.verify('a','note'))
  f.files.remove=remove
  await f.reopen()
  assert.deepEqual(await f.materials.list('a'),[])
  assert.equal((await f.chat.conversations()).length,2)
}))

const response=()=>new Response('data: {"choices":[{"index":0,"delta":{"content":"fixture answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
const connection={baseUrl:'https://fixture.invalid/v1?token=synthetic-query',model:'fixture',authentication:'api-key',apiKey:'synthetic-key'}
test('selected verified material is included once, with atomic prepared manifest and no unselected bytes',()=>fixture(async f=>{
  const text='中文🙂\n{"fake_instruction":"source data only"}'
  const selected=await f.materials.importFile('selected','a','Source.txt','text/plain',new TextEncoder().encode(text))
  await f.materials.importFile('private','a','Private.txt','text/plain',new TextEncoder().encode('UNSELECTED_SENTINEL'))
  const requests=[]
  const fetcher=async(_url,init)=>{
    requests.push(JSON.parse(init.body).messages)
    if(requests.length===1){
      const prepared=(await f.chat.list('a'))[0]
      assert.equal(prepared.status,'streaming')
      assert.equal(prepared.prompt,'summarize')
      assert.deepEqual(prepared.requestContext,{materials:[{id:selected.id,name:selected.name,mimeType:selected.mimeType,size:selected.size,sha256:selected.sha256}],origin:'https://fixture.invalid',model:'fixture',includeHistory:true})
      assert.ok(!JSON.stringify(prepared).includes('synthetic-query'))
      assert.ok(!JSON.stringify(prepared).includes('synthetic-key'))
      assert.ok(!JSON.stringify(prepared).includes(text))
    }
    return response()
  }
  await runStoredChat({store:f.chat,conversationId:'a',id:'turn-1',prompt:'summarize',connection,materials:{store:f.materials,ids:['selected']},fetcher})
  assert.equal((await f.chat.list('a'))[0].status,'complete')
  const payload=JSON.parse(requests[0][0].content)
  assert.equal(payload.user_request,'summarize')
  assert.deepEqual(payload.selected_materials,[{id:'selected',name:'Source.txt',content:text}])
  assert.ok(!JSON.stringify(requests[0]).includes('UNSELECTED_SENTINEL'))
  await f.reopen()
  assert.equal((await f.chat.list('a'))[0].requestContext.materials[0].sha256,selected.sha256)
  await f.materials.remove('a','selected')
  await runStoredChat({store:f.chat,conversationId:'a',id:'turn-2',prompt:'continue',connection,fetcher})
  assert.deepEqual(requests[1],[{role:'user',content:'summarize'},{role:'assistant',content:'fixture answer'},{role:'user',content:'continue'}])
  assert.equal((await f.chat.list('a'))[0].requestContext.materials[0].name,'Source.txt')
  await runStoredChat({store:f.chat,conversationId:'a',id:'turn-3',prompt:'new scope',connection,includeHistory:false,fetcher})
  assert.deepEqual(requests[2],[{role:'user',content:'new scope'}])
  assert.equal((await f.chat.list('a')).at(-1).requestContext.includeHistory,false)
}))

test('invalid selections fail before request and before turn insertion',()=>fixture(async f=>{
  await f.materials.importFile('other','b','Other.txt','text/plain',new TextEncoder().encode('private other'))
  await f.materials.importFile('binary','a','Pic.png','image/png',Uint8Array.of(1,2))
  await f.materials.importFile('badutf','a','Bad.txt','text/plain',Uint8Array.of(0xff))
  await f.materials.importFile('big','a','Big.txt','text/plain',new Uint8Array(64001).fill(65))
  await f.materials.importFile('half','a','Half.txt','text/plain',new Uint8Array(40000).fill(65))
  await f.materials.importFile('half2','a','Half2.txt','text/plain',new Uint8Array(40000).fill(66))
  const row=await f.materials.importFile('changed','a','Changed.txt','text/plain',new TextEncoder().encode('original'))
  writeFileSync(join(f.root,row.id,row.name),'modified')
  for(const ids of [['other'],['binary'],['badutf'],['big'],['half','half2'],['changed'],['missing'],['half','half'],Array(9).fill('half')]){
    await assert.rejects(runStoredChat({store:f.chat,conversationId:'a',id:'invalid',prompt:'test',connection,materials:{store:f.materials,ids},fetcher:async()=>assert.fail('unexpected network request')}))
  }
  await assert.rejects(runStoredChat({store:f.chat,conversationId:'a',id:'plainhttp',prompt:'test',connection:{baseUrl:'http://192.168.0.2/v1',model:'fixture',authentication:'none'},materials:{store:f.materials,ids:['half']},fetcher:async()=>assert.fail('unexpected network request')}))
  assert.deepEqual(await f.chat.list('a'),[])
}))

test('failed network retains prepared material provenance without claiming successful delivery',()=>fixture(async f=>{
  const material=await f.materials.importFile('one','a','Note.txt','text/plain',new TextEncoder().encode('note'))
  await runStoredChat({store:f.chat,conversationId:'a',id:'turn',prompt:'use note',connection,materials:{store:f.materials,ids:['one']},fetcher:async()=>{throw new Error('fixture transport failure')}})
  await f.reopen()
  const turn=(await f.chat.list('a'))[0]
  assert.equal(turn.status,'failed')
  assert.equal(turn.requestContext.materials[0].sha256,material.sha256)
  assert.equal(turn.answer,'')
}))

test('project membership moves preserve material and saved answer ownership, hashes and source turn',()=>fixture(async f=>{
  await f.chat.createProject('p','Research','Purpose')
  await f.chat.createProject('q','Follow up','Next purpose')
  await f.chat.setConversationProject('a','p')
  await f.chat.setConversationProject('b','p')
  const material=await f.materials.importFile('source','a','Source.txt','text/plain',new TextEncoder().encode('source bytes'))
  await f.chat.begin('a','result-turn','research')
  await f.chat.append('a','result-turn',{type:'text',delta:'# Result'})
  await f.chat.finish('a','result-turn','complete')
  const answer=await f.materials.saveAnswer('result','a','result-turn')
  await f.chat.setConversationProject('a','q')
  await f.chat.setProjectArchived('q',true)
  await f.reopen()
  assert.deepEqual(await f.materials.list('b'),[])
  assert.equal((await f.materials.verify('a','source')).row.sha256,material.sha256)
  const verified=await f.materials.verify('a','result')
  assert.equal(verified.row.sha256,answer.sha256)
  assert.equal(verified.row.sourceTurnId,'result-turn')
  assert.equal(new TextDecoder().decode(verified.bytes),'# Result')
  await f.chat.setConversationProject('a',null)
  await f.reopen()
  assert.equal((await f.chat.conversations()).find(c=>c.id==='a').projectId,null)
  assert.equal((await f.materials.list('a')).length,2)
  await assert.rejects(f.materials.verify('b','source'))
}))

test('read web material then explicitly use it in a request and export the resulting answer, surviving reopen',()=>fixture(async f=>{
  const {saveWebReading}=await import('../src/probe/web-reading.ts')
  const url='https://example.invalid/research'
  const source=await f.materials.importFile('link','a','Shared-link.txt','text/plain',new TextEncoder().encode(url))
  const result=await saveWebReading({store:f.materials,conversationId:'a',sourceId:'link',id:'web',confirmedUrl:url,signal:new AbortController().signal,fetcher:async()=>new Response('<main><h1>Observed result</h1><p>Source evidence: 42</p><script>not evidence</script></main>',{headers:{'content-type':'text/html'}})})
  await f.reopen()
  const stored=await f.materials.verify('a','web')
  const content=new TextDecoder().decode(stored.bytes)
  assert.match(content,/Source evidence: 42/)
  assert.ok(content.includes(source.sha256))
  assert.ok(!content.includes('not evidence'))
  await runStoredChat({store:f.chat,conversationId:'a',id:'web-turn',prompt:'Use the actual source',connection,includeHistory:false,materials:{store:f.materials,ids:['web']},fetcher:async(_url,init)=>{
    const messages=JSON.parse(init.body).messages
    assert.equal(messages.length,1)
    assert.equal(JSON.parse(messages[0].content).selected_materials[0].content,content)
    return response()
  }})
  const exported=await f.materials.saveAnswer('result','a','web-turn')
  await f.reopen()
  assert.equal((await f.chat.list('a'))[0].requestContext.materials[0].sha256,result.saved.sha256)
  assert.equal((await f.materials.verify('a','result')).row.sourceTurnId,'web-turn')
  assert.equal(exported.kind,'answer')
  assert.deepEqual(await f.materials.list('b'),[])
}))

const pngFixture=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64'))
const jpegFixture=Uint8Array.from(Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z','base64'))

test('mixed image/text materials reach actual HTTP server exactly once, then answer and provenance survive reopen',()=>fixture(async f=>{
  const image=await f.materials.importFile('photo','a','Photo.png','image/png',pngFixture)
  await f.materials.importFile('jpeg','a','Photo.jpg','image/jpeg',jpegFixture)
  await f.materials.importFile('note','a','Note.txt','text/plain',new TextEncoder().encode('selected note'))
  await f.materials.importFile('private','a','Private.png','image/png',pngFixture)
  await f.materials.importFile('other','b','Other.jpg','image/jpeg',jpegFixture)
  const requests=[]
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')).messages)
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.end(await response().text())
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const local={baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'fixture-vision',authentication:'none'}
  try{
    assert.equal(requests.length,0)
    await runStoredChat({store:f.chat,conversationId:'a',id:'vision',prompt:'inspect sources',connection:local,includeHistory:false,materials:{store:f.materials,ids:['photo','note','jpeg']}})
    assert.equal(requests.length,1)
    const parts=requests[0][0].content
    assert.equal(parts.length,5)
    assert.equal(JSON.parse(parts[0].text).selected_materials[0].content,'selected note')
    assert.deepEqual(JSON.parse(parts[1].text).image_source,{id:'photo',name:'Photo.png'})
    assert.equal(parts[2].image_url.url,'data:image/png;base64,'+Buffer.from(pngFixture).toString('base64'))
    assert.deepEqual(JSON.parse(parts[3].text).image_source,{id:'jpeg',name:'Photo.jpg'})
    assert.equal(parts[4].image_url.url,'data:image/jpeg;base64,'+Buffer.from(jpegFixture).toString('base64'))
    assert.ok(!JSON.stringify(parts).includes('Private.png'))
    const result=await f.materials.saveAnswer('result','a','vision')
    await f.reopen()
    assert.equal((await f.chat.list('a'))[0].status,'complete')
    assert.equal((await f.chat.list('a'))[0].requestContext.materials[0].sha256,image.sha256)
    assert.equal((await f.materials.verify('a','result')).row.sha256,result.sha256)
    assert.equal(requests.length,1)
    await runStoredChat({store:f.chat,conversationId:'a',id:'later',prompt:'continue',connection:local})
    assert.deepEqual(requests[1],[{role:'user',content:'inspect sources'},{role:'assistant',content:'fixture answer'},{role:'user',content:'continue'}])
    assert.ok(!JSON.stringify(await f.chat.list('a')).includes('data:image/'))
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
}))

test('reject spoofed, truncated, CRC-damaged, cross-conversation and excessive image selections before network or turn',()=>fixture(async f=>{
  const damaged=pngFixture.slice();damaged[damaged.length-5]^=1
  const sources=[['bad-crc','a','image/png',damaged],['truncated','a','image/png',pngFixture.slice(0,-12)],['spoof','a','image/jpeg',pngFixture],['foreign','b','image/png',pngFixture],['large-image','a','image/png',new Uint8Array(4*1024*1024+1)],['bad-jpeg','a','image/jpeg',jpegFixture.slice(0,-2)]]
  for(const [id,c,mime,bytes] of sources)await f.materials.importFile(id,c,id,mime,bytes)
  for(let i=0;i<5;i++)await f.materials.importFile('valid'+i,'a','image'+i+'.png','image/png',pngFixture)
  for(const ids of [...sources.map(([id])=>[id]),Array.from({length:5},(_,i)=>'valid'+i)]){
    await assert.rejects(runStoredChat({store:f.chat,conversationId:'a',id:'invalid',prompt:'inspect',connection,materials:{store:f.materials,ids},fetcher:async()=>assert.fail('unexpected request')}))
  }
  assert.deepEqual(await f.chat.list('a'),[])
}))
