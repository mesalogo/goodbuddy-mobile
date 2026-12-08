import {
  mapRemoteSemanticEvent,
  remoteOwnedPromptAttachRequestSchema,
  remoteOwnedPromptStartResultSchema,
  remoteSemanticTranscriptPageResultSchema,
  remoteSemanticTranscriptAckResultSchema,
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

export function assertStartIdentity(result: RemoteOwnedPromptStartResult, request: RemoteOwnedPromptAttachRequest): void {
  if (result.bindingId !== request.bindingId || result.operationId !== request.operationId || result.requestId !== request.requestId) {
    throw new Error('Remote prompt attach identity mismatch')
  }
}

export function isActivePromptState(state: string): state is 'starting' | 'running' {
  return state === 'starting' || state === 'running'
}

export function needsRemoteSync(cursor: TranscriptCursor): boolean {
  return isActivePromptState(cursor.state) || BigInt(cursor.lastAppliedSequence) > BigInt(cursor.lastAcknowledgedSequence)
}

function assertCursor(cursor: TranscriptCursor): void {
  if (BigInt(cursor.lastAcknowledgedSequence) > BigInt(cursor.lastAppliedSequence)) {
    throw new Error('Local ACK exceeds committed transcript')
  }
}

/** The local terminal state is owned by committed terminal evidence, not attach/page metadata. */
export async function syncRemotePrompt(
  transport: RemotePromptTransport,
  store: LocalTranscriptStore,
  input: RemoteOwnedPromptAttachRequest
): Promise<TranscriptCursor> {
  const identity = remoteOwnedPromptAttachRequestSchema.parse(input)
  const attached = remoteOwnedPromptStartResultSchema.parse(await transport.attach(identity))
  assertStartIdentity(attached, identity)
  let cursor = await store.readCursor(identity.bindingId, identity.operationId)
  assertCursor(cursor)

  const acknowledgeCommitted = async (sequence: string) => {
    const ack = remoteSemanticTranscriptAckResultSchema.parse(await transport.ack({
      bindingId: identity.bindingId,
      operationId: identity.operationId,
      acknowledgedSequence: sequence
    }))
    // This mobile projection never acknowledges output it has not durably committed.
    if (ack.bindingId !== identity.bindingId || ack.operationId !== identity.operationId || ack.acknowledgedSequence !== sequence) {
      throw new Error('Remote transcript ACK identity or committed cursor mismatch')
    }
    await store.markAcknowledged(identity.bindingId, identity.operationId, sequence)
  }

  // A crash after local commit but before remote ACK must retry ACK, not replay the prompt.
  if (BigInt(cursor.lastAppliedSequence) > BigInt(cursor.lastAcknowledgedSequence)) {
    await acknowledgeCommitted(cursor.lastAppliedSequence)
    cursor = await store.readCursor(identity.bindingId, identity.operationId)
    assertCursor(cursor)
  }

  for (let pageNumber = 0; pageNumber < 16; pageNumber += 1) {
    const page = remoteSemanticTranscriptPageResultSchema.parse(await transport.page({
      bindingId: identity.bindingId,
      operationId: identity.operationId,
      afterSequence: cursor.lastAppliedSequence,
      limit: 128
    }))
    if (page.bindingId !== identity.bindingId || page.operationId !== identity.operationId ||
      (page.sessionId !== undefined && page.sessionId !== attached.sessionId)) {
      throw new Error('Remote transcript page identity mismatch')
    }
    if (page.pendingQuestions?.length) {
      throw new Error('Remote pending questions require a supported question UI')
    }
    const applied = BigInt(cursor.lastAppliedSequence)
    const latest = BigInt(page.latestSequence)
    if (BigInt(page.acknowledgedSequence) > applied || latest < applied ||
      BigInt(page.acknowledgedSequence) > latest || page.events.length > 128) {
      throw new Error('Remote transcript page cursor mismatch')
    }

    let expected = applied + 1n
    let terminal: RemotePromptState | undefined
    const entries: TranscriptEntry[] = []
    for (const semanticEvent of page.events) {
      const sequence = BigInt(semanticEvent.sequence)
      if (sequence <= applied) continue // a replayed committed tail
      if (sequence !== expected || sequence > latest || terminal !== undefined || !isActivePromptState(cursor.state)) {
        throw new Error('Remote transcript sequence gap, order or terminal conflict')
      }
      if (semanticEvent.kind === 'prompt-terminal') {
        const payload = semanticEvent.payload
        const status = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.status : undefined
        if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'outcome-unknown') {
          throw new Error('Invalid remote terminal evidence')
        }
        if (status !== page.state || page.hasMore || sequence !== latest) {
          throw new Error('Remote terminal evidence conflicts with page metadata')
        }
        terminal = status
      }
      entries.push({
        semanticEvent,
        agentEvents: mapRemoteSemanticEvent(semanticEvent, identity.requestId, attached.sessionId)
      })
      expected++
    }

    const last = expected - 1n
    if (page.hasMore !== (last < latest) || (page.hasMore && entries.length === 0)) {
      throw new Error('Remote transcript page made no progress or omitted events')
    }
    if (!isActivePromptState(page.state) && !page.hasMore && terminal === undefined &&
      (isActivePromptState(cursor.state) || page.state !== cursor.state)) {
      throw new Error('Remote Agent is terminal but its matching terminal transcript event is missing')
    }
    if (!isActivePromptState(cursor.state) && page.state !== cursor.state) {
      throw new Error('Remote terminal state changed after commit')
    }

    const nextState = terminal ?? (isActivePromptState(cursor.state)
      ? (page.state === 'starting' && cursor.state === 'starting' ? 'starting' : 'running')
      : cursor.state)

    // Validate the complete page before mutating anything. ACK follows local commit.
    if (entries.length === 0) {
      if (cursor.state !== nextState) await store.updateState(identity.bindingId, identity.operationId, nextState)
      return store.readCursor(identity.bindingId, identity.operationId)
    }
    await store.commitPage(identity.bindingId, identity.operationId, entries, nextState)
    const sequence = entries[entries.length - 1]!.semanticEvent.sequence
    cursor = await store.readCursor(identity.bindingId, identity.operationId)
    if (cursor.lastAppliedSequence !== sequence || cursor.state !== nextState) {
      throw new Error('Local transcript commit readback mismatch')
    }
    assertCursor(cursor)
    await acknowledgeCommitted(sequence)
    cursor = await store.readCursor(identity.bindingId, identity.operationId)
    assertCursor(cursor)
    if (cursor.lastAcknowledgedSequence !== sequence) throw new Error('Local ACK readback mismatch')
    if (!page.hasMore) return cursor
  }
  throw new Error('Remote transcript exceeded the probe page budget')
}
