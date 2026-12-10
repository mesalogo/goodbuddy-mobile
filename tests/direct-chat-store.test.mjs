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
    await store.createConversation('c','Test conversation')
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

test('multiple conversations retain titles, empty conversations and selection after reopen, with isolated model context',async()=>fixture(async f=>{
  await f.store.createConversation('second','Research')
  await f.store.createConversation('empty','Empty conversation')
  await f.store.renameConversation('c','First conversation')
  await f.store.selectConversation('second')
  const requests=[]
  const fetcher=async(_url,init)=>{
    requests.push(JSON.parse(init.body).messages)
    return resp(chunk({content:'answer '+requests.length})+terminal('stop'))
  }
  await runStoredChat({store:f.store,conversationId:'c',id:'a',prompt:'private first',connection,fetcher})
  await runStoredChat({store:f.store,conversationId:'second',id:'b',prompt:'private second',connection,fetcher})
  const reopened=await f.reopen()
  assert.equal(await reopened.selectedConversation(),'second')
  const summaries=await reopened.conversations()
  assert.deepEqual(summaries.map(x=>[x.id,x.title,x.turnCount]).sort(),[['c','First conversation',1],['empty','Empty conversation',0],['second','Research',1]])
  await runStoredChat({store:reopened,conversationId:'second',id:'c2',prompt:'follow up',connection,fetcher})
  assert.deepEqual(requests[1],[{role:'user',content:'private second'}])
  assert.deepEqual(requests[2],[{role:'user',content:'private second'},{role:'assistant',content:'answer 2'},{role:'user',content:'follow up'}])
  assert.equal((await reopened.list('c')).length,1)
  await assert.rejects(reopened.selectConversation('missing'))
  await assert.rejects(reopened.renameConversation('c',' '))
  await assert.rejects(reopened.begin('missing','bad','no orphan'))
  assert.equal(await reopened.selectedConversation(),'second')
}))

test('existing single-probe database migrates without rewriting history or overwriting renamed title',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'gb-chat-legacy-'))
  const path=join(directory,'chat.db')
  let db
  try {
    const legacy=new DatabaseSync(path)
    legacy.exec(`CREATE TABLE direct_chat_turns (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,conversation_id TEXT NOT NULL,
      prompt TEXT NOT NULL,answer TEXT NOT NULL DEFAULT '',reasoning TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,error TEXT);
      INSERT INTO direct_chat_turns(id,conversation_id,prompt,answer,status) VALUES
        ('legacy','direct-chat-probe','prior question','prior answer','complete'),
        ('pending','direct-chat-probe','pending question','partial answer','streaming'),
        ('other','another-legacy','other question','other answer','streaming');`)
    legacy.close()
    db=disk(path)
    let store=await openChatStore(db)
    assert.equal((await store.conversations()).length,2)
    assert.ok((await store.conversations()).every(c=>c.projectId===null))
    assert.deepEqual(await store.projects(),[])
    await store.recoverAll()
    assert.deepEqual((await store.list('direct-chat-probe')).map(t=>[t.answer,t.status]),[['prior answer','complete'],['partial answer','interrupted']])
    assert.equal((await store.list('another-legacy'))[0].status,'interrupted')
    await store.renameConversation('direct-chat-probe','My old conversation')
    await store.selectConversation('direct-chat-probe')
    db.close();db=disk(path)
    store=await openChatStore(db)
    assert.equal((await store.conversations()).find(c=>c.id==='direct-chat-probe').title,'My old conversation')
    assert.equal(await store.selectedConversation(),'direct-chat-probe')
    assert.equal((await store.list('direct-chat-probe')).length,2)
  }finally{db?.close();rmSync(directory,{recursive:true,force:true})}
})

test('projects persist purpose, membership, counts, archive and restoration without losing independent conversations',()=>fixture(async f=>{
  assert.equal((await f.store.conversations())[0].projectId,null)
  assert.deepEqual(await f.store.projects(),[])
  await f.store.createProject('p',' Field research ',' Compare sources ')
  await f.store.createProject('q','Second project','Different purpose')
  await f.store.setConversationProject('c','p')
  await f.store.createConversation('second','Second chat','p')
  await f.store.createConversation('independent','Independent')
  await f.store.selectConversation('second')
  await f.store.updateProject('p','Research updated','Revised purpose')
  await f.reopen()
  const projects=await f.store.projects()
  assert.deepEqual(projects.map(p=>[p.id,p.name,p.description,p.status,p.conversationCount]).sort(),[
    ['p','Research updated','Revised purpose','active',2],['q','Second project','Different purpose','active',0]
  ])
  assert.equal(await f.store.selectedConversation(),'second')
  assert.deepEqual((await f.store.conversations()).map(c=>[c.id,c.projectId]).sort(),[['c','p'],['independent',null],['second','p']])
  await f.store.setProjectArchived('p',true)
  await assert.rejects(f.store.createConversation('bad','Forbidden','p'))
  await assert.rejects(f.store.setConversationProject('independent','p'))
  await assert.rejects(f.store.setConversationProject('c','missing'))
  await assert.rejects(f.store.createConversation('bad','Forbidden','missing'))
  await f.store.begin('second','turn','Existing archived project chat remains usable')
  await f.store.finish('second','turn','complete')
  await f.reopen()
  assert.equal((await f.store.projects()).find(p=>p.id==='p').status,'archived')
  assert.equal((await f.store.list('second'))[0].status,'complete')
  await f.store.setConversationProject('c','q')
  await f.store.setConversationProject('second',null)
  await f.store.setProjectArchived('p',false)
  await f.store.setConversationProject('independent','p')
  await f.reopen()
  assert.deepEqual((await f.store.conversations()).map(c=>[c.id,c.projectId]).sort(),[['c','q'],['independent','p'],['second',null]])
  assert.equal((await f.store.projects()).find(p=>p.id==='p').status,'active')
  assert.equal((await f.store.list('second'))[0].prompt,'Existing archived project chat remains usable')
}))

test('same-project conversations never implicitly share model context or project description',()=>fixture(async f=>{
  await f.store.createProject('p','PROJECT_NAME_SENTINEL','PROJECT_PURPOSE_SENTINEL')
  await f.store.setConversationProject('c','p')
  await f.store.createConversation('peer','Peer','p')
  await f.store.begin('peer','private','PEER_PRIVATE_SENTINEL')
  await f.store.append('peer','private',{type:'text',delta:'PEER_ANSWER_SENTINEL'})
  await f.store.finish('peer','private','complete')
  let observed
  await runStoredChat({store:f.store,conversationId:'c',id:'one',prompt:'Only this conversation',connection,fetcher:async(_url,init)=>{
    observed=JSON.parse(init.body).messages
    return resp(chunk({content:'answer'})+terminal('stop'))
  }})
  assert.deepEqual(observed,[{role:'user',content:'Only this conversation'}])
  assert.equal((await f.store.list('c'))[0].status,'complete')
  assert.equal((await f.store.list('peer'))[0].answer,'PEER_ANSWER_SENTINEL')
}))

test('Anthropic stored chat records protocol and preserves terminal status and history across reopen',async()=>fixture(async f=>{
  const a={...connection,protocol:'anthropic-messages',maximumOutputTokens:128}
  const s=(reason,answer)=>[{type:'message_start',message:{role:'assistant',content:[],stop_reason:null}},{type:'content_block_start',index:0,content_block:{type:'text',text:answer}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:reason}},{type:'message_stop'}].map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')
  const first=await runStoredChat({store:f.store,conversationId:'c',id:'a',prompt:'first',connection:a,fetcher:async(url,init)=>{assert.equal(url,'https://model.example/v1/messages');assert.deepEqual(JSON.parse(init.body).messages,[{role:'user',content:'first'}]);return resp(s('end_turn','answer'))}})
  assert.equal(first[0].status,'complete');assert.equal(first[0].requestContext.protocol,'anthropic-messages')
  const reopened=await f.reopen();assert.deepEqual(await reopened.list('c'),first)
  const second=await runStoredChat({store:reopened,conversationId:'c',id:'b',prompt:'next',connection:a,fetcher:async(url,init)=>{assert.deepEqual(JSON.parse(init.body).messages,[{role:'user',content:'first'},{role:'assistant',content:'answer'},{role:'user',content:'next'}]);return resp(s('max_tokens','partial'))}})
  assert.equal(second[1].status,'truncated');assert.equal(second[1].answer,'partial');assert.equal(second[1].requestContext.protocol,'anthropic-messages')
}))

test('Responses stored history and incomplete state survive reopen without remote response IDs',async()=>fixture(async f=>{
 const c={...connection,protocol:'openai-responses'};const s=(status,answer)=>'data: '+JSON.stringify({type:status==='completed'?'response.completed':'response.incomplete',response:{status,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:answer}]}],...(status==='incomplete'?{incomplete_details:{reason:'max_output_tokens'}}:{})}})+'\n\n';const first=await runStoredChat({store:f.store,conversationId:'c',id:'a',prompt:'first',connection:c,fetcher:async(url,init)=>{assert.equal(url,'https://model.example/v1/responses');assert.equal(JSON.parse(init.body).store,false);return resp(s('completed','answer'))}});assert.equal(first[0].status,'complete');assert.equal(first[0].requestContext.protocol,'openai-responses');await f.reopen();const second=await runStoredChat({store:f.store,conversationId:'c',id:'b',prompt:'next',connection:c,fetcher:async(url,init)=>{assert.deepEqual(JSON.parse(init.body).input,[{role:'user',content:'first'},{role:'assistant',content:'answer'},{role:'user',content:'next'}]);return resp(s('incomplete','part'))}});assert.equal(second[1].status,'truncated');assert.equal(second[1].answer,'part');await f.reopen();assert.deepEqual(await f.store.list('c'),second)
}))
