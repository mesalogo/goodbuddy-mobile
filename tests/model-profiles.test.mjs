import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openModelProfiles } from '../src/model/model-profiles.ts'
import { streamDirectChat } from '../src/model/direct-chat.ts'

const connection={baseUrl:'https://example.invalid/v1?version=fixture&token=fixture-query-only',model:'fixture-model',authentication:'api-key',apiKey:'fixture-key-only'}
const noauth={baseUrl:'http://127.0.0.1:8788/v1',model:'fixture',authentication:'none'}
async function fixture(fn){
  const dir=mkdtempSync(join(tmpdir(),'gb-profile-test-'))
  const path=join(dir,'profile.db')
  const values=new Map()
  const secrets={async get(key){return values.get(key)??null},async set(key,value){values.set(key,value)},async remove(key){values.delete(key)}}
  let raw,db,profiles
  async function open(){
    raw=new DatabaseSync(path)
    db={async execAsync(sql){raw.exec(sql)},async runAsync(sql,...params){return raw.prepare(sql).run(...params)},async getAllAsync(sql,...params){return raw.prepare(sql).all(...params).map(row=>({...row}))}}
    profiles=await openModelProfiles(db,secrets)
  }
  try{
    await open()
    await fn({get profiles(){return profiles},get db(){return db},secrets,values,path,async reopen(){raw.close();await open()}})
  }finally{raw?.close();rmSync(dir,{recursive:true,force:true})}
}

test('profiles survive database reopen, select distinct connection envelopes, and never store keys or URL queries in SQL',()=>fixture(async f=>{
  await f.profiles.create('one','Research',connection)
  await f.profiles.create('two','Local fixture',noauth)
  await f.profiles.select('one')
  await f.reopen()
  assert.equal(await f.profiles.selected(),'one')
  assert.deepEqual(await f.profiles.resolve('one'),connection)
  assert.deepEqual(await f.profiles.resolve('two'),noauth)
  assert.deepEqual(await f.profiles.list(),[{id:'two',name:'Local fixture'},{id:'one',name:'Research'}])
  const bytes=readFileSync(f.path).toString('utf8')
  for(const secret of [connection.apiKey,'fixture-query-only',connection.baseUrl]) assert.equal(bytes.includes(secret),false)
  let seen
  for await(const _ of streamDirectChat({...await f.profiles.resolve('one'),messages:[{role:'user',content:'synthetic'}]},async(url,init)=>{
    seen={url,authorization:init.headers.authorization,body:JSON.parse(init.body)}
    return new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
  })){}
  assert.equal(seen.authorization,'Bearer '+connection.apiKey)
  assert.equal(seen.url,'https://example.invalid/v1/chat/completions?version=fixture&token=fixture-query-only')
  assert.equal(seen.body.model,connection.model)
  await f.profiles.select('two')
  await f.reopen()
  assert.equal(await f.profiles.selected(),'two')
  await f.profiles.remove('one')
  assert.equal(f.values.has('model-profile.one'),false)
  assert.deepEqual(await f.profiles.list(),[{id:'two',name:'Local fixture'}])
}))

test('unavailable secure envelope never downgrades a selected authenticated profile to anonymous',()=>fixture(async f=>{
  await f.profiles.create('one','Private',connection)
  await f.profiles.select('one')
  f.values.delete('model-profile.one')
  await f.reopen()
  assert.equal(await f.profiles.selected(),'one')
  await assert.rejects(f.profiles.resolve('one'),/missing/)
  await assert.rejects(f.profiles.select('one'),/missing/)
  assert.equal(await f.profiles.selected(),'one')
  await f.profiles.remove('one')
  assert.equal(await f.profiles.selected(),null)
}))

test('invalid or oversized profile is rejected before writing any secret',()=>fixture(async f=>{
  for(const c of [{...connection,baseUrl:'http://example.invalid/v1'},{...connection,baseUrl:'https://user:pass@example.invalid/v1'},{...noauth,baseUrl:'http://127.0.0.1/v1?token=secret'},{...noauth,apiKey:'should-not-store'},{...connection,apiKey:'x'.repeat(1900)}]){
    await assert.rejects(f.profiles.create('bad','Invalid',c))
  }
  assert.equal(f.values.size,0)
  assert.deepEqual(await f.profiles.list(),[])
}))

test('interrupted secure write never publishes a callable profile and pending cleanup survives restart',()=>fixture(async f=>{
  const originalSet=f.secrets.set,originalRemove=f.secrets.remove
  f.secrets.set=async(key,value)=>{await originalSet(key,value);throw new Error('native details must not escape')}
  f.secrets.remove=async()=>{throw new Error('device locked')}
  await assert.rejects(f.profiles.create('one','Incomplete',connection),/Unable to securely save/)
  assert.deepEqual(await f.profiles.list(),[])
  assert.deepEqual(await f.profiles.pending(),[{id:'one',name:'Incomplete'}])
  await assert.rejects(f.profiles.resolve('one'),/unavailable/)
  f.secrets.set=originalSet;f.secrets.remove=originalRemove
  await f.reopen()
  assert.equal(f.values.size,0)
  assert.deepEqual(await f.profiles.pending(),[])
}))

test('failed deletion makes profile non-callable immediately and cleanup completes after reopen',()=>fixture(async f=>{
  await f.profiles.create('one','Private',connection)
  await f.profiles.select('one')
  const original=f.secrets.remove
  f.secrets.remove=async()=>{throw new Error('locked')}
  await assert.rejects(f.profiles.remove('one'),/pending/)
  assert.equal(await f.profiles.selected(),'one')
  assert.deepEqual(await f.profiles.list(),[])
  await assert.rejects(f.profiles.resolve('one'),/unavailable/)
  f.secrets.remove=original
  await f.reopen()
  assert.equal(await f.profiles.selected(),null)
  assert.equal(f.values.size,0)
  assert.deepEqual(await f.profiles.pending(),[])
}))

test('customized connection and explicit copy preserve original credentials and survive reopen',()=>fixture(async f=>{
  const original={...connection,customHeaders:{'x-tenant':'fixture-original'},customBody:{temperature:0.2}}
  await f.profiles.create('source','Source',original)
  await f.profiles.select('source')
  const copy={...await f.profiles.resolve('source'),customHeaders:{'x-tenant':'fixture-copy'},customBody:{temperature:0.7}}
  await f.profiles.create('copy','Customized copy',copy)
  await f.profiles.select('copy');await f.reopen()
  assert.equal(await f.profiles.selected(),'copy');assert.deepEqual(await f.profiles.resolve('source'),original);assert.deepEqual(await f.profiles.resolve('copy'),copy)
  const bytes=readFileSync(f.path).toString('utf8');for(const s of ['fixture-original','fixture-copy',connection.apiKey])assert.equal(bytes.includes(s),false)
  await f.profiles.remove('copy');assert.deepEqual(await f.profiles.resolve('source'),original)
}))

test('reserved, insecure or oversized customization never writes a profile or replaces the original',()=>fixture(async f=>{
  await f.profiles.create('source','Source',connection);await f.profiles.select('source')
  for(const bad of [{...connection,customHeaders:{authorization:'secret'}},{...connection,customBody:{model:'other'}},{...connection,customBody:{metadata:'x'.repeat(32769)}},{...noauth,customBody:{temperature:0.2}},{...connection,customHeaders:null}])await assert.rejects(f.profiles.create('bad','Bad',bad))
  assert.deepEqual(await f.profiles.list(),[{id:'source',name:'Source'}]);assert.equal(f.values.size,1);assert.equal(await f.profiles.selected(),'source');assert.deepEqual(await f.profiles.resolve('source'),connection)
}))

test('full upstream body and header bounds round trip in the same secure envelope',()=>fixture(async f=>{
  const customBody={a:'a'.repeat(32760),b:'b'.repeat(32761)}
  assert.equal(Buffer.byteLength(JSON.stringify(customBody)),65536)
  const customHeaders=Object.fromEntries(Array.from({length:64},(_,i)=>['x-'+String(i).padStart(2,'0')+'a'.repeat(124),'é'.repeat(4096)]))
  // Maximum UTF-8 header values and maximum serialized body; the existing
  // base-connection limit remains independent.
  const full={...connection,customBody,customHeaders}
  await f.profiles.create('one','Full',full);await f.profiles.select('one');await f.reopen()
  assert.deepEqual(await f.profiles.resolve('one'),full)
  assert.equal(f.values.size,1)
  assert.ok(Buffer.byteLength(f.values.get('model-profile.one'))>580000)
  const bytes=readFileSync(f.path).toString('utf8');assert.equal(bytes.includes('a'.repeat(1024)),false)
}))

test('update existing customization preserves profile identity, selection, endpoint and credentials',()=>fixture(async f=>{
  await f.profiles.create('one','Legacy',connection);await f.profiles.select('one')
  const fields={customHeaders:{'x-tenant':'fixture-new'},customBody:{metadata:'x'.repeat(4096)}}
  await f.profiles.updateCustomization('one',fields);await f.reopen()
  assert.deepEqual(await f.profiles.list(),[{id:'one',name:'Legacy'}]);assert.equal(await f.profiles.selected(),'one')
  assert.deepEqual(await f.profiles.resolve('one'),{...connection,...fields});assert.equal(f.values.size,1)
  await f.profiles.updateCustomization('one',{customHeaders:{},customBody:{}});await f.reopen()
  assert.deepEqual(await f.profiles.resolve('one'),{...connection,customHeaders:{},customBody:{}})
}))

test('invalid update does not write or change the original connection',()=>fixture(async f=>{
  await f.profiles.create('one','Legacy',connection);const old=f.values.get('model-profile.one');let calls=0
  const set=f.secrets.set;f.secrets.set=async(...args)=>{calls++;await set(...args)}
  for(const invalid of [{customHeaders:{authorization:'bad'},customBody:{}},{customHeaders:{},customBody:{MODEL:'bad'}},{customHeaders:{},customBody:{},apiKey:'other'},{customHeaders:{},customBody:{a:'x'.repeat(32768),b:'x'.repeat(32768)}}])await assert.rejects(f.profiles.updateCustomization('one',invalid))
  assert.equal(calls,0);assert.equal(f.values.get('model-profile.one'),old)
}))

test('secure update reports actual readback; no blind retry or rollback on ambiguous native write',()=>fixture(async f=>{
  await f.profiles.create('one','Legacy',connection);const set=f.secrets.set;let writes=0
  const next={customHeaders:{},customBody:{temperature:0.4}}
  f.secrets.set=async()=>{writes++;throw new Error('fixture native error')}
  await assert.rejects(f.profiles.updateCustomization('one',next),/not confirmed/);assert.equal(writes,1);assert.deepEqual(await f.profiles.resolve('one'),connection)
  f.secrets.set=async(...args)=>{writes++;await set(...args);throw new Error('fixture after commit')}
  await f.profiles.updateCustomization('one',next);assert.equal(writes,2);assert.deepEqual(await f.profiles.resolve('one'),{...connection,...next})
  const get=f.secrets.get;let reads=0;f.secrets.get=async(...args)=>{if(++reads===2)throw new Error('fixture read unavailable');return get(...args)}
  f.secrets.set=async(...args)=>{writes++;await set(...args)}
  const later={customHeaders:{},customBody:{temperature:0.8}}
  await assert.rejects(f.profiles.updateCustomization('one',later),/not confirmed/);assert.equal(writes,3)
  f.secrets.get=get;await f.reopen();assert.deepEqual(await f.profiles.resolve('one'),{...connection,...later})
}))

test('legacy connection stays byte-identical and new Anthropic profiles persist independent protocol settings',()=>fixture(async f=>{
  await f.profiles.create('legacy','Legacy',connection);const old=f.values.get('model-profile.legacy')
  const anthropic={...connection,protocol:'anthropic-messages',maximumOutputTokens:4096,supportsImageInput:true,customHeaders:{'x-tenant':'fixture'},customBody:{temperature:0.3}}
  await f.profiles.create('anthropic','Messages',anthropic);await f.profiles.select('anthropic');await f.reopen();assert.deepEqual(await f.profiles.resolve('anthropic'),anthropic);assert.equal(await f.profiles.selected(),'anthropic');assert.deepEqual(await f.profiles.resolve('legacy'),connection);assert.equal(f.values.get('model-profile.legacy'),old)
  await f.profiles.updateCustomization('anthropic',{customHeaders:{},customBody:{temperature:0.1}});await f.reopen();assert.deepEqual(await f.profiles.resolve('anthropic'),{...anthropic,customHeaders:{},customBody:{temperature:0.1}})
  for(const bad of [{protocol:'system-one'},{protocol:null},{protocol:'anthropic-messages',maximumOutputTokens:0},{protocol:'openai-chat-completions',maximumOutputTokens:128}])await assert.rejects(f.profiles.create('bad','Bad',{...connection,...bad}))
  assert.equal((await f.profiles.list()).length,2)
}))

test('Responses profile persists separately with explicit image capability and legacy unchanged',()=>fixture(async f=>{
 await f.profiles.create('legacy','Legacy',connection);const old=f.values.get('model-profile.legacy');const r={...connection,protocol:'openai-responses',supportsImageInput:true};await f.profiles.create('responses','Responses',r);await f.profiles.select('responses');await f.reopen();assert.deepEqual(await f.profiles.resolve('responses'),r);assert.equal(await f.profiles.selected(),'responses');assert.equal(f.values.get('model-profile.legacy'),old)
}))
