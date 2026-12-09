import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openChatStore } from '../src/probe/direct-chat-store.ts'
import { openLocalMaterials, MAX_LOCAL_FILE_BYTES, safeFileName } from '../src/probe/local-materials.ts'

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
    await fn({get chat(){return chat},get materials(){return materials},files,root,async reopen(){raw.close();await open()}})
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
