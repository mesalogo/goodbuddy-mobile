import { remotePromptStateSchema, remoteSemanticTranscriptEventSchema, mobileAgentEventSchema, type MobileAgentEvent, type RemotePromptState } from './contracts'
import { isActivePromptState, type LocalTranscriptStore, type TranscriptEntry } from './remote-prompt'

type SqlValue = string | number | null

export interface TranscriptSqliteConnection {
  execAsync(sql: string): Promise<void>
  runAsync(sql: string, ...params: SqlValue[]): Promise<{ changes: number | bigint }>
  getFirstAsync<T>(sql: string, ...params: SqlValue[]): Promise<T | null>
  getAllAsync<T>(sql: string, ...params: SqlValue[]): Promise<T[]>
}

/** Expo SQLite supplies this port on-device; host tests execute the same SQL. */
export interface TranscriptSqlite extends TranscriptSqliteConnection {
  withExclusiveTransactionAsync(task: (transaction: TranscriptSqliteConnection) => Promise<void>): Promise<void>
}

export type StoredOperation = {
  bindingId: string
  operationId: string
  requestId: string
  conversationId: string
  prompt: string
  state: RemotePromptState
  lastAppliedSequence: string
  lastAcknowledgedSequence: string
}

export type StoredAgentEvent = { sequence: number; event: MobileAgentEvent }

type OperationRow = {
  binding_id: string; operation_id: string; request_id: string; conversation_id: string;
  prompt: string; state: RemotePromptState; last_applied_sequence: number;
  last_acknowledged_sequence: number
}

export async function initializeTranscriptDatabase(db: TranscriptSqlite): Promise<void> {
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS mobile_operations (
      binding_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      state TEXT NOT NULL,
      last_applied_sequence INTEGER NOT NULL DEFAULT 0,
      last_acknowledged_sequence INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (binding_id, operation_id),
      CHECK (last_acknowledged_sequence <= last_applied_sequence)
    );
    CREATE TABLE IF NOT EXISTS mobile_events (
      binding_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      semantic_kind TEXT NOT NULL,
      semantic_json TEXT NOT NULL,
      agent_events_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (binding_id, operation_id, sequence),
      FOREIGN KEY (binding_id, operation_id)
        REFERENCES mobile_operations(binding_id, operation_id) ON DELETE CASCADE
    );
  `)
}

function toStoredOperation(row: OperationRow): StoredOperation {
  return {
    bindingId: row.binding_id,
    operationId: row.operation_id,
    requestId: row.request_id,
    conversationId: row.conversation_id,
    prompt: row.prompt,
    state: row.state,
    lastAppliedSequence: String(row.last_applied_sequence),
    lastAcknowledgedSequence: String(row.last_acknowledged_sequence)
  }
}

function requireOne(result: {changes: number | bigint}, action: string): void {
  if (Number(result.changes) !== 1) throw new Error(action + ': expected exactly one changed row')
}

function safeSequence(value: string): number {
  if (!/^(0|[1-9][0-9]{0,15})$/u.test(value)) throw new Error('Invalid transcript sequence')
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new Error('Transcript sequence exceeds SQLite safe integer range')
  return number
}

export async function saveOperation(db: TranscriptSqlite, operation: StoredOperation): Promise<void> {
  if (!isActivePromptState(operation.state) || operation.lastAppliedSequence !== '0' ||
      operation.lastAcknowledgedSequence !== '0') throw new Error('A new operation must be active with empty cursors')
  // This probe intentionally exposes a single current operation. Never hide an
  // unfinished operation or outstanding ACK behind a newer one.
  await db.withExclusiveTransactionAsync(async transaction => {
    const outstanding = await transaction.getFirstAsync<{operation_id: string}>(
      "SELECT operation_id FROM mobile_operations WHERE state IN ('starting','running') OR last_acknowledged_sequence < last_applied_sequence LIMIT 1"
    )
    if (outstanding) throw new Error('An existing operation still requires synchronization')
    const now = Date.now()
    requireOne(await transaction.runAsync(
      `INSERT INTO mobile_operations (
        binding_id, operation_id, request_id, conversation_id, prompt, state,
        last_applied_sequence, last_acknowledged_sequence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      operation.bindingId, operation.operationId, operation.requestId,
      operation.conversationId, operation.prompt, operation.state, now, now
    ), 'Insert operation')
  })
}

export async function getLatestOperation(db: TranscriptSqlite): Promise<StoredOperation | null> {
  const row = await db.getFirstAsync<OperationRow>(
    'SELECT * FROM mobile_operations ORDER BY created_at DESC, rowid DESC LIMIT 1'
  )
  return row ? toStoredOperation(row) : null
}

export async function updateOperationState(db: TranscriptSqlite, bindingId: string, operationId: string, state: RemotePromptState): Promise<void> {
  if (!isActivePromptState(state)) throw new Error('Terminal state requires committed terminal evidence')
  requireOne(await db.runAsync(
    "UPDATE mobile_operations SET state = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ? AND (state = 'starting' OR (state = 'running' AND ? = 'running'))",
    state, Date.now(), bindingId, operationId, state
  ), 'Update active operation')
}

export async function listAgentEvents(db: TranscriptSqlite, bindingId: string, operationId: string): Promise<StoredAgentEvent[]> {
  const rows = await db.getAllAsync<{ sequence: number; agent_events_json: string }>(
    'SELECT sequence, agent_events_json FROM mobile_events WHERE binding_id = ? AND operation_id = ? ORDER BY sequence ASC',
    bindingId, operationId
  )
  return rows.flatMap(row => (JSON.parse(row.agent_events_json) as MobileAgentEvent[]).map(event => ({ sequence: row.sequence, event })))
}

export function createSqliteTranscriptStore(db: TranscriptSqlite): LocalTranscriptStore {
  return {
    async readCursor(bindingId, operationId) {
      const row = await db.getFirstAsync<OperationRow>(
        'SELECT * FROM mobile_operations WHERE binding_id = ? AND operation_id = ?', bindingId, operationId
      )
      if (!row) throw new Error('Local mobile operation does not exist')
      const operation = toStoredOperation(row)
      return {
        lastAppliedSequence: operation.lastAppliedSequence,
        lastAcknowledgedSequence: operation.lastAcknowledgedSequence,
        state: operation.state
      }
    },
    async commitPage(bindingId, operationId, entries: TranscriptEntry[], state: RemotePromptState) {
      remotePromptStateSchema.parse(state)
      if (entries.length === 0) throw new Error('Transcript commit requires evidence')
      await db.withExclusiveTransactionAsync(async transaction => {
        const row = await transaction.getFirstAsync<OperationRow>(
          'SELECT * FROM mobile_operations WHERE binding_id = ? AND operation_id = ?', bindingId, operationId
        )
        if (!row) throw new Error('Local mobile operation disappeared before transcript commit')
        if (!isActivePromptState(row.state)) throw new Error('Committed terminal operation is immutable')
        if (row.state === 'running' && state === 'starting') throw new Error('Operation state cannot regress')
        let cursor = row.last_applied_sequence
        let terminal: RemotePromptState | undefined
        for (const entry of entries) {
          const semantic = remoteSemanticTranscriptEventSchema.parse(entry.semanticEvent)
          const sequence = safeSequence(semantic.sequence)
          if (sequence !== cursor + 1) throw new Error(`Remote transcript sequence gap or replay conflict: expected ${cursor + 1}, received ${sequence}`)
          if (terminal !== undefined) throw new Error('Transcript contains events after terminal evidence')
          if (semantic.kind === 'prompt-terminal') {
            const payload = semantic.payload
            const status = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.status : undefined
            if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'outcome-unknown') {
              throw new Error('Invalid terminal evidence')
            }
            terminal = status
          }
          const events = entry.agentEvents.map(event => mobileAgentEventSchema.parse(event))
          if (events.some(event => event.requestId !== row.request_id)) throw new Error('Projected event belongs to another request')
          requireOne(await transaction.runAsync(
            `INSERT INTO mobile_events (
              binding_id, operation_id, sequence, semantic_kind, semantic_json, agent_events_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            bindingId, operationId, sequence, semantic.kind,
            JSON.stringify(semantic), JSON.stringify(events), Date.now()
          ), 'Insert transcript evidence')
          cursor = sequence
        }
        if (terminal !== undefined ? terminal !== state : !isActivePromptState(state)) {
          throw new Error('Local terminal state does not match transcript evidence')
        }
        requireOne(await transaction.runAsync(
          'UPDATE mobile_operations SET last_applied_sequence = ?, state = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ?',
          cursor, state, Date.now(), bindingId, operationId
        ), 'Commit transcript cursor')
      })
    },
    async markAcknowledged(bindingId, operationId, sequence) {
      const value = safeSequence(sequence)
      requireOne(await db.runAsync(
        'UPDATE mobile_operations SET last_acknowledged_sequence = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ? AND last_applied_sequence = ? AND last_acknowledged_sequence <= ?',
        value, Date.now(), bindingId, operationId, value, value
      ), 'ACK must match the committed local cursor')
    },
    async updateState(bindingId, operationId, state) {
      await updateOperationState(db, bindingId, operationId, state)
    }
  }
}
