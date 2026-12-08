import assert from 'node:assert/strict'
import test from 'node:test'
import {
  mapRemoteSemanticEvent,
  mobileAgentRequestSchema,
  toRemoteStartRequest,
  type RemoteOwnedPromptStartResult,
  type RemoteSemanticTranscriptPageResult
} from '../src/probe/contracts'
import { syncRemotePrompt, type LocalTranscriptStore, type TranscriptEntry } from '../src/probe/remote-prompt'
import type { RemotePromptTransport } from '../src/probe/transport'

const request = mobileAgentRequestSchema.parse({
  requestId: '123e4567-e89b-42d3-a456-426614174000',
  conversationId: 'conversation-1',
  prompt: 'Resume after app backgrounding'
})
const identity = {
  bindingId: '123e4567-e89b-42d3-a456-426614174001',
  operationId: request.requestId,
  requestId: request.requestId
}
const sessionId = 'session-1'

function startResult(state: RemoteOwnedPromptStartResult['state'] = 'running'): RemoteOwnedPromptStartResult {
  return { ...identity, sessionId, state, latestSemanticSequence: '0' }
}
function semanticEvent(sequence: string, kind: 'session-update' | 'prompt-terminal', payload: unknown) {
  return { sequence, kind, payload, createdAt: Number(sequence) }
}
function page(events: RemoteSemanticTranscriptPageResult['events'], state: RemoteSemanticTranscriptPageResult['state'] = 'running'): RemoteSemanticTranscriptPageResult {
  return { bindingId: identity.bindingId, operationId: identity.operationId, events, latestSequence: events.at(-1)?.sequence ?? '0', acknowledgedSequence: '0', state, sessionId, hasMore: false }
}

class MemoryStore implements LocalTranscriptStore {
  lastAppliedSequence = '0'
  lastAcknowledgedSequence = '0'
  state: 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'outcome-unknown' = 'running'
  entries: TranscriptEntry[] = []
  calls: string[] = []
  async readCursor() { return { lastAppliedSequence: this.lastAppliedSequence, lastAcknowledgedSequence: this.lastAcknowledgedSequence, state: this.state } }
  async commitPage(_bindingId: string, _operationId: string, entries: TranscriptEntry[], state: MemoryStore['state']) {
    this.calls.push('commit')
    this.entries.push(...entries)
    this.lastAppliedSequence = entries.at(-1)?.semanticEvent.sequence ?? this.lastAppliedSequence
    this.state = state
  }
  async markAcknowledged(_bindingId: string, _operationId: string, sequence: string) {
    this.calls.push('mark-ack')
    this.lastAcknowledgedSequence = sequence
  }
  async updateState(_bindingId: string, _operationId: string, state: MemoryStore['state']) { this.state = state }
}

function transportWithPages(pages: RemoteSemanticTranscriptPageResult[], store: MemoryStore): RemotePromptTransport {
  let pageIndex = 0
  return {
    async start() { return startResult() },
    async attach() { return startResult() },
    async page() { store.calls.push('page'); return pages[pageIndex++]! },
    async ack(input) {
      assert.equal(store.lastAppliedSequence, input.acknowledgedSequence, 'ACK must follow local commit')
      store.calls.push('ack')
      return { bindingId: identity.bindingId, operationId: identity.operationId, acknowledgedSequence: input.acknowledgedSequence }
    }
  }
}

test('mobile AgentRequest subset maps to the remote-owned prompt identity', () => {
  const start = toRemoteStartRequest(request, identity.bindingId)
  assert.equal(start.operationId, request.requestId)
  assert.equal(start.requestId, request.requestId)
  assert.deepEqual(start.prompt, [{ type: 'text', text: request.prompt }])
})

test('session-update maps the supported AgentEvent text delta', () => {
  const event = semanticEvent('1', 'session-update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } }
  })
  assert.deepEqual(mapRemoteSemanticEvent(event, request.requestId, sessionId), [
    { requestId: request.requestId, type: 'text', delta: 'hello' }
  ])
})

test('transcript is committed locally before remote ACK', async () => {
  const store = new MemoryStore()
  const events = [
    semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'remote' } } }),
    semanticEvent('2', 'prompt-terminal', { status: 'completed' })
  ]
  const result = await syncRemotePrompt(transportWithPages([page(events, 'completed')], store), store, identity)
  assert.equal(result.lastAppliedSequence, '2')
  assert.equal(result.lastAcknowledgedSequence, '2')
  assert.deepEqual(store.calls, ['page', 'commit', 'ack', 'mark-ack'])
})

test('a committed but unacknowledged page retries ACK before reading another page', async () => {
  const store = new MemoryStore()
  store.lastAppliedSequence = '2'
  store.lastAcknowledgedSequence = '0'
  store.state = 'completed'
  store.entries = [
    { semanticEvent: semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'persisted' } } }), agentEvents: [] },
    { semanticEvent: semanticEvent('2', 'prompt-terminal', { status: 'completed' }), agentEvents: [] }
  ]
  const transport: RemotePromptTransport = {
    async start() { return startResult() },
    async attach() { return startResult('completed') },
    async ack(input) {
      store.calls.push('ack')
      assert.equal(input.acknowledgedSequence, '2')
      return { bindingId: identity.bindingId, operationId: identity.operationId, acknowledgedSequence: '2' }
    },
    async page() { store.calls.push('page'); return {...page([], 'completed'),latestSequence:'2',acknowledgedSequence:'2'} }
  }
  const result = await syncRemotePrompt(transport, store, identity)
  assert.equal(result.lastAcknowledgedSequence, '2')
  assert.deepEqual(store.calls, ['ack', 'mark-ack', 'page'])
})

test('unsupported permission events are not ACKed or silently dropped', async () => {
  const store = new MemoryStore()
  const unsupported = semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'permission_request' } })
  const transport = transportWithPages([page([unsupported])], store)
  await assert.rejects(syncRemotePrompt(transport, store, identity), /Unsupported remote session update/)
  assert.equal(store.lastAcknowledgedSequence, '0')
  assert.deepEqual(store.calls, ['page'])
})

test('terminal page without terminal evidence cannot change the local state', async () => {
  const store = new MemoryStore()
  await assert.rejects(syncRemotePrompt(transportWithPages([page([], 'completed')], store), store, identity), /terminal/i)
  assert.equal(store.state, 'running')
  assert.equal(store.lastAcknowledgedSequence, '0')
})

test('remote terminal state on a partial page does not prematurely complete local work', async () => {
  const store = new MemoryStore()
  const text = semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } })
  const terminal = semanticEvent('2', 'prompt-terminal', { status: 'completed' })
  const transport = transportWithPages([{...page([text], 'completed'),latestSequence:'2',hasMore:true},page([terminal], 'completed')],store)
  const originalPage = transport.page
  let count = 0
  transport.page = async input => {
    if (++count === 2) assert.equal(store.state,'running')
    return originalPage(input)
  }
  const result = await syncRemotePrompt(transport,store,identity)
  assert.equal(result.state,'completed')
  assert.equal(result.lastAcknowledgedSequence,'2')
})

test('rejects an ACK beyond the local committed cursor', async () => {
  const store = new MemoryStore()
  const event = semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' } } })
  const transport = transportWithPages([page([event])],store)
  transport.ack = async () => ({bindingId:identity.bindingId,operationId:identity.operationId,acknowledgedSequence:'2'})
  await assert.rejects(syncRemotePrompt(transport,store,identity), /ACK/i)
  assert.equal(store.lastAppliedSequence,'1')
  assert.equal(store.lastAcknowledgedSequence,'0')
})

test('rejects a gap or a conflicting terminal event before durable commit', async () => {
  for (const events of [
    [semanticEvent('2','prompt-terminal',{status:'completed'})],
    [semanticEvent('1','prompt-terminal',{status:'failed'})],
    [semanticEvent('1','prompt-terminal',{status:'completed'}),semanticEvent('2','prompt-terminal',{status:'completed'})]
  ]) {
    const store = new MemoryStore()
    await assert.rejects(syncRemotePrompt(transportWithPages([page(events,'completed')],store),store,identity))
    assert.equal(store.lastAppliedSequence,'0')
    assert.equal(store.state,'running')
  }
})

test('rejects remote ACK ahead of local state and another session page', async () => {
  const event = semanticEvent('1','session-update',{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'one'}}})
  for(const result of [{...page([event]),acknowledgedSequence:'1'},{...page([event]),sessionId:'different-session'}]) {
    const store = new MemoryStore()
    await assert.rejects(syncRemotePrompt(transportWithPages([result],store),store,identity))
    assert.equal(store.lastAppliedSequence,'0')
  }
})

test('terminal local state with unacknowledged evidence still needs synchronization', async () => {
  const { needsRemoteSync } = await import('../src/probe/remote-prompt')
  assert.equal(needsRemoteSync({state:'completed',lastAppliedSequence:'2',lastAcknowledgedSequence:'1'}),true)
  assert.equal(needsRemoteSync({state:'completed',lastAppliedSequence:'2',lastAcknowledgedSequence:'2'}),false)
})

test('wire subset rejects invalid identifiers, image encoding and UTF-8 quotas', async () => {
  const { remoteOwnedPromptStartRequestSchema,remoteSemanticTranscriptEventSchema,remoteSemanticTranscriptPageResultSchema } = await import('../src/probe/contracts')
  const good=toRemoteStartRequest(request,identity.bindingId)
  assert.equal(remoteOwnedPromptStartRequestSchema.safeParse({...good,bindingId:'bad id'}).success,false)
  assert.equal(remoteOwnedPromptStartRequestSchema.safeParse({...good,prompt:[{type:'image',data:'!!!!',mimeType:'image/png'}]}).success,false)
  assert.equal(remoteOwnedPromptStartRequestSchema.safeParse({...good,acpSessionId:'session-1'}).success,true)
  const large=semanticEvent('1','session-update',{text:'汉'.repeat(180000)})
  assert.equal(remoteSemanticTranscriptEventSchema.safeParse(large).success,false)
  const entries=[semanticEvent('1','session-update',{text:'x'.repeat(400000)}),semanticEvent('2','session-update',{text:'x'.repeat(400000)})]
  assert.equal(remoteSemanticTranscriptPageResultSchema.safeParse(page(entries)).success,false)
})

test('pending questions cannot be silently acknowledged',async()=>{
  const store = new MemoryStore()
  await assert.rejects(syncRemotePrompt(transportWithPages([{...page([]),pendingQuestions:[{id:'q'}]}],store),store,identity),/pending questions/)
  assert.equal(store.lastAcknowledgedSequence,'0')
})

test('real mock HTTP owner keeps output through disconnected client and lost ACK reply', async () => {
  const {spawn}=await import('node:child_process')
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {once}=await import('node:events')
  const {createHttpRemotePromptTransport}=await import('../src/probe/transport')
  const directory=mkdtempSync(join(tmpdir(),'gb-remote-replay-'))
  const child=spawn(process.execPath,['scripts/mock-remote-agent.mjs'],{
    env:{...process.env,MOCK_AGENT_PORT:'0',MOCK_AGENT_HOST:'127.0.0.1',MOCK_AGENT_DB:join(directory,'remote.sqlite')},
    stdio:['ignore','pipe','pipe']
  })
  const exited=once(child,'exit')
  try {
    // The mock chooses its ephemeral port. The startup line is its readback.
    const root=await new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Mock owner startup timeout')),5000)
      let output=''
      child.stdout!.on('data',data=>{
        output+=String(data)
        const match=output.match(/MOCK_REMOTE_AGENT_LISTENING (http:\/\/127\.0\.0\.1:\d+) /)
        if(match){clearTimeout(timer);resolve(match[1]!)}
      })
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('Mock owner exited'))})
    })
    const transport=createHttpRemotePromptTransport(root)
    const started=await transport.start(toRemoteStartRequest(request,identity.bindingId))
    assert.equal(started.operationId,identity.operationId)
    const store=new MemoryStore()
    // The client is absent while the owner produces its transcript.
    let attached=await transport.attach(identity)
    const deadline=Date.now()+10000
    while(attached.state==='running' && Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,100))
      attached=await transport.attach(identity)
    }
    assert.equal(attached.state,'completed')
    const lossy={...transport,async ack(input:Parameters<typeof transport.ack>[0]){
      await transport.ack(input)
      throw new Error('simulated lost ACK reply')
    }}
    await assert.rejects(syncRemotePrompt(lossy,store,identity),/lost ACK/)
    assert.equal(store.state,'completed')
    assert.equal(store.lastAppliedSequence,'6')
    assert.equal(store.lastAcknowledgedSequence,'0')
    const before=store.entries.length
    assert.throws(()=>transport.page({...identity,afterSequence:'0',limit:128}), /unrecognized_keys/)
    const recovered=await syncRemotePrompt(transport,store,identity)
    assert.deepEqual(recovered,{state:'completed',lastAppliedSequence:'6',lastAcknowledgedSequence:'6'})
    assert.equal(store.entries.length,before)
    const remaining=await transport.page({bindingId:identity.bindingId,operationId:identity.operationId,afterSequence:'0',limit:128})
    assert.equal(remaining.events.length,0)
    assert.equal(remaining.acknowledgedSequence,'6')
  }finally{
    if(child.exitCode===null)child.kill('SIGTERM')
    await exited
    rmSync(directory,{recursive:true,force:true})
  }
})

test('pending remote questions are not ACKed without an approval UI', async () => {
  const store = new MemoryStore()
  const pendingQuestionPage = {
    ...page([semanticEvent('1', 'session-update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } } })]),
    pendingQuestions: [{ questionId: 'question-1', prompt: 'Approve this action?' }]
  }
  const transport = transportWithPages([pendingQuestionPage], store)
  await assert.rejects(syncRemotePrompt(transport, store, identity), /pending questions/)
  assert.equal(store.lastAppliedSequence, '0')
  assert.equal(store.lastAcknowledgedSequence, '0')
  assert.deepEqual(store.calls, ['page'])
})
