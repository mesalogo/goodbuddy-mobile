import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { openChatStore, runStoredChat } from '../src/probe/direct-chat-store.ts'
import { cancelledResponseMarker, failedResponseMarker } from '../src/shared/portable/runtime-history.ts'

function disk(path) {
  const db=new DatabaseSync(path)
  return {
    async execAsync(sql){db.exec(sql)},
    async runAsync(sql,...params){return db.prepare(sql).run(...params)},
    async getAllAsync(sql,...params){return db.prepare(sql).all(...params)},
    close(){db.close()}
  }
}
const chunk = (delta,reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:reason}]})+'\n\n'
const terminal = reason=>chunk({},reason)+'data: [DONE]\n\n'
const connection={baseUrl:'https://model.example/v1',model:'fixture',authentication:'none'}
const resp=s=>new Response(s,{headers:{'content-type':'text/event-stream'}})
const fixture=async(fn)=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-direct-chat-test-'))
  let db=disk(join(dir,'chat.db'))
  try{
    let store=await openChatStore(db)
    await fn({get store(){return store},async reopen(){db.close();db=disk(join(dir,'chat.db'));store=await openChatStore(db);return store}})
  }finally{db.close();rmSync(dir,{recursive:true,force:true})}
}

test('real HTTP -> SQLite -> close/reopen -> next HTTP request preserves actual history',async()=>fixture(async f=>{
  const seen=[]
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const part of req)body+=part
    seen.push(JSON.parse(body))
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.write(chunk({reasoning_content:'private reasoning'}))
    res.end(chunk({content:seen.length===1?'第一条回答🙂':'继续回答'})+terminal('stop'))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const local={...connection,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}
  try{
    const first=await runStoredChat({store:f.store,conversationId:'c',id:'1',prompt:'问题一',connection:local})
    assert.equal(first[0].answer,'第一条回答🙂')
    assert.equal(first[0].status,'complete')
    const reopened=await f.reopen()
    assert.deepEqual(await reopened.list('c'),first)
    const second=await runStoredChat({store:reopened,conversationId:'c',id:'2',prompt:'继续',connection:local})
    assert.deepEqual(second.map(x=>[x.answer,x.status]),[['第一条回答🙂','complete'],['继续回答','complete']])
    assert.deepEqual(seen[1].messages,[{role:'user',content:'问题一'},{role:'assistant',content:'第一条回答🙂'},{role:'user',content:'继续'}])
    assert.equal((await reopened.list('other')).length,0)
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
}))
test('cancelled partial delta survives reopen and becomes an interruption marker',async()=>fixture(async f=>{
  const controller=new AbortController()
  const rows=await runStoredChat({store:f.store,conversationId:'c',id:'1',prompt:'first',connection:{...connection,signal:controller.signal},fetcher:async()=>resp(chunk({content:'half'})+terminal('stop')),onCommitted:rows=>{if(rows[0].answer==='half')controller.abort()}})
  assert.equal(rows[0].status,'cancelled')
  assert.equal(rows[0].answer,'half')
  const reopened=await f.reopen()
  await runStoredChat({store:reopened,conversationId:'c',id:'2',prompt:'continue',connection,fetcher:async(_url,init)=>{
    assert.equal(JSON.parse(init.body).messages[1].content,'half\n\n'+cancelledResponseMarker)
    return resp(chunk({content:'ok'})+terminal('stop'))
  }})
}))
test('abandoned foreground turn is recovered, never replayed automatically',async()=>fixture(async f=>{
  await f.store.begin('c','1','work')
  await f.store.append('c','1',{type:'text',delta:'saved'})
  const reopened=await f.reopen()
  await reopened.recover('c')
  const rows=await reopened.list('c')
  assert.equal(rows[0].status,'interrupted')
  assert.equal(rows[0].answer,'saved')
  await runStoredChat({store:reopened,conversationId:'c',id:'2',prompt:'continue',connection,fetcher:async(_url,init)=>{
    assert.equal(JSON.parse(init.body).messages[1].content,'saved\n\n'+failedResponseMarker)
    return resp(terminal('stop'))
  }})
}))
test('EOF, truncation and filtering are not recorded as normal completion',async()=>fixture(async f=>{
  for(const [id,stream,status] of [['1',chunk({content:'partial'}),'interrupted'],['2',chunk({content:'limit'})+terminal('length'),'truncated'],['3',terminal('content_filter'),'filtered']]){
    const rows=await runStoredChat({store:f.store,conversationId:'c',id,prompt:'question',connection,fetcher:async()=>resp(stream)})
    assert.equal(rows.at(-1).status,status)
  }
}))
test('SQL enforces one active turn, scoped writes and terminal immutability',async()=>fixture(async f=>{
  await f.store.begin('c','1','first')
  await assert.rejects(f.store.begin('c','2','second'))
  await assert.rejects(f.store.append('other','1',{type:'text',delta:'wrong'}))
  await f.store.finish('c','1','complete')
  await assert.rejects(f.store.append('c','1',{type:'text',delta:'late'}))
  await assert.rejects(f.store.finish('c','1','failed'))
  assert.equal((await f.store.list('c'))[0].answer,'')
}))
