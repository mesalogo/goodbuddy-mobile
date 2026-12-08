import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { initializeTranscriptDatabase, saveOperation, getLatestOperation, listAgentEvents, createSqliteTranscriptStore, updateOperationState, type TranscriptSqlite, type StoredOperation } from '../src/probe/transcript-store'
import { syncRemotePrompt, type TranscriptEntry } from '../src/probe/remote-prompt'
import { createHttpRemotePromptTransport } from '../src/probe/transport'
import { mapRemoteSemanticEvent, toRemoteStartRequest, mobileAgentRequestSchema } from '../src/probe/contracts'

function disk(path: string) {
  const raw = new DatabaseSync(path)
  const db: TranscriptSqlite = {
    async execAsync(sql) { raw.exec(sql) },
    async runAsync(sql,...params) { return raw.prepare(sql).run(...params) },
    async getFirstAsync<T>(sql:string,...params:(string|number|null)[]) { return (raw.prepare(sql).get(...params) ?? null) as T|null },
    async getAllAsync<T>(sql:string,...params:(string|number|null)[]) { return raw.prepare(sql).all(...params) as T[] },
    async withExclusiveTransactionAsync(task) {
      raw.exec('BEGIN IMMEDIATE')
      try { await task(db); raw.exec('COMMIT') }
      catch (error) { raw.exec('ROLLBACK'); throw error }
    }
  }
  return {...db, close:()=>raw.close()}
}
const request = mobileAgentRequestSchema.parse({
  requestId:'123e4567-e89b-42d3-a456-426614174000',
  conversationId:'c-1',prompt:'synthetic test'
})
const identity = {bindingId:'b-1', operationId:request.requestId, requestId:request.requestId}
const initial: StoredOperation = {...identity,conversationId:request.conversationId,prompt:request.prompt,state:'running',lastAppliedSequence:'0',lastAcknowledgedSequence:'0'}
function entry(sequence: number, terminal=false, content='fixture'): TranscriptEntry {
  const semanticEvent = terminal
    ? {sequence:String(sequence),kind:'prompt-terminal' as const,payload:{status:'completed'},createdAt:sequence}
    : {sequence:String(sequence),kind:'session-update' as const,payload:{sessionId:'s-1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:content}}},createdAt:sequence}
  return {semanticEvent,agentEvents:mapRemoteSemanticEvent(semanticEvent,request.requestId,'s-1')}
}

async function fixture(run:(f:{db:ReturnType<typeof disk>;store:ReturnType<typeof createSqliteTranscriptStore>;directory:string;reopen:()=>Promise<void>})=>Promise<void>) {
  const directory=mkdtempSync(join(tmpdir(),'gb-transcript-disk-'))
  const path=join(directory,'client.sqlite')
  let db=disk(path)
  try {
    await initializeTranscriptDatabase(db)
    await saveOperation(db,initial)
    const f={get db(){return db},get store(){return createSqliteTranscriptStore(db)},directory,async reopen(){db.close();db=disk(path);await initializeTranscriptDatabase(db)}}
    await run(f)
  } finally {db.close();rmSync(directory,{recursive:true,force:true})}
}

test('SQL transcript state and event writes roll back together on a sequence gap',()=>fixture(async f=>{
  await assert.rejects(f.store.commitPage(identity.bindingId,identity.operationId,[entry(1),entry(3)],'running'),/gap/)
  assert.deepEqual(await f.store.readCursor(identity.bindingId,identity.operationId),{state:'running',lastAppliedSequence:'0',lastAcknowledgedSequence:'0'})
  assert.equal((await listAgentEvents(f.db,identity.bindingId,identity.operationId)).length,0)
}))

test('SQL refuses a terminal state without matching evidence and does not mutate a completed operation',()=>fixture(async f=>{
  await assert.rejects(updateOperationState(f.db,identity.bindingId,identity.operationId,'completed'))
  await assert.rejects(f.store.commitPage(identity.bindingId,identity.operationId,[entry(1)],'completed'))
  assert.equal((await getLatestOperation(f.db))?.state,'running')
  await f.store.commitPage(identity.bindingId,identity.operationId,[entry(1),entry(2,true)],'completed')
  await assert.rejects(updateOperationState(f.db,identity.bindingId,identity.operationId,'running'))
  await assert.rejects(f.store.commitPage(identity.bindingId,identity.operationId,[entry(3)],'running'))
  await f.reopen()
  assert.equal((await getLatestOperation(f.db))?.state,'completed')
  assert.equal((await listAgentEvents(f.db,identity.bindingId,identity.operationId)).length,2)
}))

test('SQL rejects conflicting duplicate sequence and absent operation ACK',()=>fixture(async f=>{
  await f.store.commitPage(identity.bindingId,identity.operationId,[entry(1)],'running')
  await assert.rejects(f.store.commitPage(identity.bindingId,identity.operationId,[entry(1,false,'changed')],'running'))
  await assert.rejects(f.store.markAcknowledged('absent',identity.operationId,'1'))
  await assert.rejects(f.store.markAcknowledged(identity.bindingId,identity.operationId,'2'))
  assert.deepEqual(await f.store.readCursor(identity.bindingId,identity.operationId),{state:'running',lastAppliedSequence:'1',lastAcknowledgedSequence:'0'})
  assert.equal((await listAgentEvents(f.db,identity.bindingId,identity.operationId))[0]?.event.type,'text')
}))

test('SQL prevents a new probe operation from hiding an outstanding transcript or ACK',()=>fixture(async f=>{
  const next={...initial,bindingId:'b-2',operationId:'op-2',requestId:'op-2',state:'starting' as const}
  await assert.rejects(saveOperation(f.db,next))
  await f.store.commitPage(identity.bindingId,identity.operationId,[entry(1,true)],'completed')
  await assert.rejects(saveOperation(f.db,next))
  await f.store.markAcknowledged(identity.bindingId,identity.operationId,'1')
  await saveOperation(f.db,next)
  assert.equal((await getLatestOperation(f.db))?.operationId,'op-2')
}))

test('real HTTP owner and disk SQLite recover lost ACK across client database close/reopen',()=>fixture(async f=>{
  const child=spawn(process.execPath,['scripts/mock-remote-agent.mjs'],{
    env:{...process.env,MOCK_AGENT_PORT:'0',MOCK_AGENT_HOST:'127.0.0.1',MOCK_AGENT_DB:join(f.directory,'owner.sqlite')},
    stdio:['ignore','pipe','pipe']
  })
  const exited=once(child,'exit')
  try {
    const root=await new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('fixture startup timeout')),5000)
      let stdout=''
      child.stdout!.on('data',data=>{
        stdout+=String(data)
        const match=stdout.match(/MOCK_REMOTE_AGENT_LISTENING (http:\/\/127\.0\.0\.1:\d+) /)
        if(match){clearTimeout(timer);resolve(match[1]!)}
      })
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('fixture exited'))})
    })
    const transport=createHttpRemotePromptTransport(root)
    await transport.start(toRemoteStartRequest(request,identity.bindingId))
    // Client closes before remote completion.
    await f.reopen()
    let attached=await transport.attach(identity)
    const deadline=Date.now()+10000
    while(attached.state==='running' && Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,100));attached=await transport.attach(identity)
    }
    assert.equal(attached.state,'completed')
    const lossy={...transport,async ack(input:Parameters<typeof transport.ack>[0]){
      await transport.ack(input)
      throw new Error('lost ACK reply')
    }}
    await assert.rejects(syncRemotePrompt(lossy,f.store,identity),/lost ACK reply/)
    const before=await listAgentEvents(f.db,identity.bindingId,identity.operationId)
    assert.equal(before.length,6)
    await f.reopen()
    assert.deepEqual(await f.store.readCursor(identity.bindingId,identity.operationId),{state:'completed',lastAppliedSequence:'6',lastAcknowledgedSequence:'0'})
    const recovered=await syncRemotePrompt(transport,f.store,identity)
    assert.deepEqual(recovered,{state:'completed',lastAppliedSequence:'6',lastAcknowledgedSequence:'6'})
    await f.reopen()
    assert.deepEqual(await listAgentEvents(f.db,identity.bindingId,identity.operationId),before)
    assert.deepEqual(await f.store.readCursor(identity.bindingId,identity.operationId),recovered)
    const page=await transport.page({bindingId:identity.bindingId,operationId:identity.operationId,afterSequence:'0',limit:128})
    assert.equal(page.events.length,0)
    assert.equal(page.acknowledgedSequence,'6')
  }finally{if(child.exitCode===null)child.kill('SIGTERM');await exited}
}))
