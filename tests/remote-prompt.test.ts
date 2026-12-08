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
    async page() { store.calls.push('page'); return page([], 'completed') }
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
