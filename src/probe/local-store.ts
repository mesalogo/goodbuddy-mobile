import * as SQLite from 'expo-sqlite'
import type { SQLiteDatabase } from 'expo-sqlite'
import type { MobileAgentEvent, RemotePromptState } from './contracts'
import type { LocalTranscriptStore, TranscriptEntry } from './remote-prompt'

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

export async function openMobileDatabase(): Promise<SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync('goodbuddy-mobile-probe.db')
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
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
  return db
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

export async function saveOperation(db: SQLiteDatabase, operation: StoredOperation): Promise<void> {
  const now = Date.now()
  await db.runAsync(
    `INSERT INTO mobile_operations (
      binding_id, operation_id, request_id, conversation_id, prompt, state,
      last_applied_sequence, last_acknowledged_sequence, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    operation.bindingId, operation.operationId, operation.requestId,
    operation.conversationId, operation.prompt, operation.state, now, now
  )
}

export async function getLatestOperation(db: SQLiteDatabase): Promise<StoredOperation | null> {
  const row = await db.getFirstAsync<OperationRow>(
    'SELECT * FROM mobile_operations ORDER BY created_at DESC LIMIT 1'
  )
  return row ? toStoredOperation(row) : null
}

export async function updateOperationState(db: SQLiteDatabase, bindingId: string, operationId: string, state: RemotePromptState): Promise<void> {
  await db.runAsync('UPDATE mobile_operations SET state = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ?', state, Date.now(), bindingId, operationId)
}

export async function listAgentEvents(db: SQLiteDatabase, bindingId: string, operationId: string): Promise<StoredAgentEvent[]> {
  const rows = await db.getAllAsync<{ sequence: number; agent_events_json: string }>(
    'SELECT sequence, agent_events_json FROM mobile_events WHERE binding_id = ? AND operation_id = ? ORDER BY sequence ASC',
    bindingId, operationId
  )
  return rows.flatMap(row => (JSON.parse(row.agent_events_json) as MobileAgentEvent[]).map(event => ({ sequence: row.sequence, event })))
}

export function createSqliteTranscriptStore(db: SQLiteDatabase): LocalTranscriptStore {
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
      await db.withExclusiveTransactionAsync(async transaction => {
        const row = await transaction.getFirstAsync<{ last_applied_sequence: number }>(
          'SELECT last_applied_sequence FROM mobile_operations WHERE binding_id = ? AND operation_id = ?', bindingId, operationId
        )
        if (!row) throw new Error('Local mobile operation disappeared before transcript commit')
        let cursor = row.last_applied_sequence
        for (const entry of entries) {
          const sequence = Number(BigInt(entry.semanticEvent.sequence))
          if (!Number.isSafeInteger(sequence)) throw new Error('Remote transcript sequence exceeds SQLite safe integer range')
          if (sequence <= cursor) continue
          if (sequence !== cursor + 1) throw new Error(`Remote transcript sequence gap: expected ${cursor + 1}, received ${sequence}`)
          await transaction.runAsync(
            `INSERT OR IGNORE INTO mobile_events (
              binding_id, operation_id, sequence, semantic_kind, semantic_json, agent_events_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            bindingId, operationId, sequence, entry.semanticEvent.kind,
            JSON.stringify(entry.semanticEvent), JSON.stringify(entry.agentEvents), Date.now()
          )
          cursor = sequence
        }
        await transaction.runAsync(
          'UPDATE mobile_operations SET last_applied_sequence = ?, state = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ?',
          cursor, state, Date.now(), bindingId, operationId
        )
      })
    },
    async markAcknowledged(bindingId, operationId, sequence) {
      const value = Number(BigInt(sequence))
      if (!Number.isSafeInteger(value)) throw new Error('Remote ACK sequence exceeds SQLite safe integer range')
      await db.runAsync(
        'UPDATE mobile_operations SET last_acknowledged_sequence = MAX(last_acknowledged_sequence, ?), updated_at = ? WHERE binding_id = ? AND operation_id = ?',
        value, Date.now(), bindingId, operationId
      )
    },
    async updateState(bindingId, operationId, state) {
      await updateOperationState(db, bindingId, operationId, state)
    }
  }
}
