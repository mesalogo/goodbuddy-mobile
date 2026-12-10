import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openChatStore,runStoredChat} from '../src/probe/direct-chat-store.ts'
import {openModelProfiles} from '../src/model/model-profiles.ts'
import {resolveModelChoice,readScopedSelection,verifyScopedSelection} from '../src/model/model-selection.ts'
const conn=(name,protocol='openai-chat-completions')=>({baseUrl:`https://${name}.example.invalid/v1?token=synthetic-${name}`,model:name,authentication:'api-key',apiKey:`synthetic-key-${name}`,protocol})
const fixture=async(fn)=>{
 const d=mkdtempSync(join(tmpdir(),'gb-scope-')),path=join(d,'chat.db'),values=new Map();let raw,store,profiles
 const secrets={async get(k){return values.get(k)??null},async set(k,v){values.set(k,v)},async remove(k){values.delete(k)}}
 async function open(){raw=new DatabaseSync(path);const db={async execAsync(s){raw.exec(s)},async runAsync(s,...p){return raw.prepare(s).run(...p)},async getAllAsync(s,...p){return raw.prepare(s).all(...p).map(x=>({...x}))}};store=await openChatStore(db);profiles=await openModelProfiles(db,secrets)}
 try{await open();await store.createProject('p','Project','');await store.createProject('q','Other project','');await store.createConversation('c','Conversation','p');await store.createConversation('d','Second','p');await store.createConversation('i','Independent');for(const [id,protocol] of [['global','openai-chat-completions'],['project','anthropic-messages'],['conversation','openai-responses']])await profiles.create(id,id,conn(id,protocol));await profiles.select('global');await fn({get store(){return store},get profiles(){return profiles},values,path,async reopen(){raw.close();await open()}})}finally{raw?.close();rmSync(d,{recursive:true,force:true})}
}
test('Desktop direct-model precedence, structural fallback and unavailable credential semantics',()=>{
 const layers={global:'a',project:'b',conversation:'c'}
 assert.deepEqual(resolveModelChoice(layers,()=> 'ok'),{profileId:'c',source:'conversation'})
 assert.deepEqual(resolveModelChoice({...layers,conversation:null},()=> 'ok'),{profileId:'b',source:'project'})
 assert.deepEqual(resolveModelChoice({...layers,project:null,conversation:null},()=> 'ok'),{profileId:'a',source:'global'})
 assert.deepEqual(resolveModelChoice(layers,id=>id==='c'?'missing':'ok'),{profileId:'b',source:'project',ignored:{layer:'conversation',reason:'missing'}})
 assert.deepEqual(resolveModelChoice(layers,id=>id==='c'?'incompatible':'ok'),{profileId:'b',source:'project',ignored:{layer:'conversation',reason:'incompatible'}})
 assert.deepEqual(resolveModelChoice(layers,id=>id==='c'?'unavailable':'ok'),{profileId:'c',source:'conversation'})
})
test('project and conversation choices persist independently, moves and inheritance remain correct',()=>fixture(async f=>{
 const read=id=>readScopedSelection(f.store,f.profiles,id)
 assert.equal((await read('c')).choice.profileId,'global')
 await f.store.setModelLayer('project','p','project');assert.equal((await read('c')).choice.source,'project');assert.equal((await read('d')).choice.profileId,'project');assert.equal((await read('i')).choice.profileId,'global')
 await f.store.setModelLayer('conversation','c','conversation');await f.reopen();assert.equal((await read('c')).choice.profileId,'conversation');assert.equal((await read('d')).choice.profileId,'project');assert.equal((await f.profiles.selected()),'global')
 await f.store.setConversationProject('c','q');assert.equal((await read('c')).choice.profileId,'conversation');await f.store.setModelLayer('conversation','c',null);assert.equal((await read('c')).choice.profileId,'global');await f.store.setConversationProject('c','p');assert.equal((await read('c')).choice.profileId,'project')
 await f.store.setProjectArchived('p',true);assert.equal((await read('c')).choice.profileId,'project');await assert.rejects(f.store.setModelLayer('project','p',null));await f.store.setProjectArchived('p',false);await f.store.setModelLayer('project','p',null);assert.equal((await read('c')).choice.profileId,'global')
 await f.reopen();const bytes=readFileSync(f.path).toString();for(const id of ['global','project','conversation']){assert.ok(!bytes.includes('synthetic-key-'+id));assert.ok(!bytes.includes('synthetic-'+id))}
}))
test('deleted and incompatible references require explicit repair; missing credential never falls back',()=>fixture(async f=>{
 await f.store.setModelLayer('project','p','project');await f.store.setModelLayer('conversation','c','conversation');const read=()=>readScopedSelection(f.store,f.profiles,'c');f.values.delete('model-profile.conversation');let r=await read();assert.equal(r.status,'unavailable');assert.equal(r.choice.profileId,'conversation');assert.equal(r.connection,undefined);await assert.rejects(verifyScopedSelection(f.store,f.profiles,'c',r))
 f.values.set('model-profile.conversation',JSON.stringify({...conn('conversation'),protocol:'system-one'}));r=await read();assert.equal(r.status,'repair-required');assert.deepEqual(r.choice.ignored,{layer:'conversation',reason:'incompatible'});assert.equal(r.choice.profileId,'project');await assert.rejects(verifyScopedSelection(f.store,f.profiles,'c',r))
 await f.profiles.remove('conversation');await f.reopen();r=await read();assert.equal(r.status,'repair-required');assert.equal(r.choice.ignored.reason,'missing');assert.equal(r.layers.conversation,'conversation');await f.store.setModelLayer('conversation','c',null);assert.equal((await read()).choice.profileId,'project')
}))
test('send guard rejects stale displayed selection, changed credential or membership before any fetch',()=>fixture(async f=>{
 const read=()=>readScopedSelection(f.store,f.profiles,'c');let preview=await read();await f.store.setModelLayer('project','p','project');await assert.rejects(verifyScopedSelection(f.store,f.profiles,'c',preview),/destination changed/);preview=await read();f.values.set('model-profile.project',JSON.stringify({...conn('project','anthropic-messages'),apiKey:'synthetic-replaced'}));await assert.rejects(verifyScopedSelection(f.store,f.profiles,'c',preview),/destination changed/);preview=await read();await f.store.setConversationProject('c','q');await assert.rejects(verifyScopedSelection(f.store,f.profiles,'c',preview),/destination changed/)
}))
test('actual stored chat uses resolved protocol, endpoint, auth and records selected layer without secrets',()=>fixture(async f=>{
 await f.store.setModelLayer('project','p','project');await f.store.setModelLayer('conversation','c','conversation');const preview=await readScopedSelection(f.store,f.profiles,'c');const fresh=await verifyScopedSelection(f.store,f.profiles,'c',preview);assert.equal(fresh.status,'ready');let calls=0
 const rows=await runStoredChat({store:f.store,conversationId:'c',id:'turn',prompt:'synthetic',connection:fresh.connection,modelSelection:{source:fresh.choice.source,profileId:fresh.choice.profileId},fetcher:async(url,init)=>{calls++;assert.equal(url,'https://conversation.example.invalid/v1/responses?token=synthetic-conversation');assert.equal(init.headers.authorization,'Bearer synthetic-key-conversation');assert.deepEqual(JSON.parse(init.body).input,[{role:'user',content:'synthetic'}]);return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'verified'}]}]}})+'\n\n',{headers:{'content-type':'text/event-stream'}})}});assert.equal(calls,1);assert.equal(rows[0].status,'complete');assert.deepEqual(rows[0].requestContext.modelSelection,{source:'conversation',profileId:'conversation'});assert.equal(rows[0].requestContext.protocol,'openai-responses');await f.reopen();assert.deepEqual(await f.store.list('c'),rows);assert.ok(!JSON.stringify(rows).includes('synthetic-key'));assert.ok(!JSON.stringify(rows).includes('token='))
}))
