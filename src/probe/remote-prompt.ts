import {
  mapRemoteSemanticEvent,
  remotePromptStateSchema,
  type MobileAgentEvent,
  type RemoteOwnedPromptAttachRequest,
  type RemoteOwnedPromptStartResult,
  type RemotePromptState,
  type RemoteSemanticTranscriptEvent
} from './contracts'
import type { RemotePromptTransport } from './transport'

export type TranscriptEntry = {
  semanticEvent: RemoteSemanticTranscriptEvent
  agentEvents: MobileAgentEvent[]
}

export type TranscriptCursor = {
  lastAppliedSequence: string
  lastAcknowledgedSequence: string
  state: RemotePromptState
}

export interface LocalTranscriptStore {
  readCursor(bindingId: string, operationId: string): Promise<TranscriptCursor>
  commitPage(bindingId: string, operationId: string, entries: TranscriptEntry[], state: RemotePromptState): Promise<void>
  markAcknowledged(bindingId: string, operationId: string, sequence: string): Promise<void>
  updateState(bindingId: string, operationId: string, state: RemotePromptState): Promise<void>
}

function assertStartIdentity(result: RemoteOwnedPromptStartResult, request: RemoteOwnedPromptAttachRequest): void {
  if (result.bindingId !== request.bindingId || result.operationId !== request.operationId || result.requestId !== request.requestId) {
    throw new Error('Remote prompt attach identity mismatch')
  }
}

export async function syncRemotePrompt(
  transport: RemotePromptTransport,
  store: LocalTranscriptStore,
  identity: RemoteOwnedPromptAttachRequest
): Promise<TranscriptCursor> {
  const attached = await transport.attach(identity)
  assertStartIdentity(attached, identity)
  let cursor = await store.readCursor(identity.bindingId, identity.operationId)

  // A crash after local commit but before remote ACK must retry ACK, not replay the prompt.
  if (BigInt(cursor.lastAppliedSequence) > BigInt(cursor.lastAcknowledgedSequence)) {
    const ack = await transport.ack({
      bindingId: identity.bindingId,
      operationId: identity.operationId,
      acknowledgedSequence: cursor.lastAppliedSequence
    })
    if (ack.bindingId !== identity.bindingId || ack.operationId !== identity.operationId || BigInt(ack.acknowledgedSequence) < BigInt(cursor.lastAppliedSequence)) {
      throw new Error('Remote transcript recovery ACK identity mismatch')
    }
    await store.markAcknowledged(identity.bindingId, identity.operationId, ack.acknowledgedSequence)
    cursor = await store.readCursor(identity.bindingId, identity.operationId)
  }

  for (let pageNumber = 0; pageNumber < 16; pageNumber += 1) {
    const page = await transport.page({
      bindingId: identity.bindingId,
      operationId: identity.operationId,
      afterSequence: cursor.lastAppliedSequence,
      limit: 128
    })
    if (page.bindingId !== identity.bindingId || page.operationId !== identity.operationId) {
      throw new Error('Remote transcript page identity mismatch')
    }
    // This probe has no approval UI. Never ACK a page that still contains
    // pending questions, or the remote Agent could lose an unresolved request.
    if (page.pendingQuestions?.length) {
      throw new Error('Remote transcript contains pending questions that require explicit approval')
    }
    const pending = page.events.filter(event => BigInt(event.sequence) > BigInt(cursor.lastAppliedSequence))
    if (pending.length === 0) {
      await store.updateState(identity.bindingId, identity.operationId, page.state)
      if (page.hasMore) throw new Error('Remote transcript page made no cursor progress')
      if (['completed', 'failed', 'cancelled', 'outcome-unknown'].includes(page.state) &&
        !['completed', 'failed', 'cancelled', 'outcome-unknown'].includes(cursor.state)) {
        throw new Error('Remote Agent is terminal but its terminal transcript event is missing')
      }
      return { ...cursor, state: page.state }
    }
    const entries = pending.map(semanticEvent => ({
      semanticEvent,
      agentEvents: mapRemoteSemanticEvent(semanticEvent, identity.requestId, attached.sessionId)
    }))
    const containsTerminal = pending.some(event => event.kind === 'prompt-terminal')
    if (!page.hasMore && ['completed', 'failed', 'cancelled', 'outcome-unknown'].includes(page.state) && !containsTerminal) {
      throw new Error('Remote Agent is terminal but the terminal transcript event is missing')
    }

    // Local SQLite commit is the durability boundary. ACK is deliberately after it.
    await store.commitPage(identity.bindingId, identity.operationId, entries, page.state)
    const lastSequence = pending[pending.length - 1]!.sequence
    const ack = await transport.ack({
      bindingId: identity.bindingId,
      operationId: identity.operationId,
      acknowledgedSequence: lastSequence
    })
    if (ack.bindingId !== identity.bindingId || ack.operationId !== identity.operationId || BigInt(ack.acknowledgedSequence) < BigInt(lastSequence)) {
      throw new Error('Remote transcript ACK identity mismatch')
    }
    await store.markAcknowledged(identity.bindingId, identity.operationId, ack.acknowledgedSequence)
    cursor = await store.readCursor(identity.bindingId, identity.operationId)
    if (!page.hasMore) return cursor
  }
  throw new Error('Remote transcript exceeded the probe page budget')
}

export function isActivePromptState(state: string): state is 'starting' | 'running' {
  return remotePromptStateSchema.options.slice(0, 2).includes(state as 'starting' | 'running')
}
