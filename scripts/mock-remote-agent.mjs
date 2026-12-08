import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const port = Number(process.env.MOCK_AGENT_PORT ?? 8787)
const databasePath = process.env.MOCK_AGENT_DB ?? join(tmpdir(), 'goodbuddy-mobile-remote-agent.sqlite')
const db = new DatabaseSync(databasePath)
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS operations (
    binding_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_id TEXT NOT NULL,
    session_id TEXT NOT NULL, prompt_digest TEXT NOT NULL, state TEXT NOT NULL,
    latest_sequence INTEGER NOT NULL DEFAULT 0, acknowledged_sequence INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(binding_id, operation_id)
  );
  CREATE TABLE IF NOT EXISTS events (
    binding_id TEXT NOT NULL, operation_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(binding_id, operation_id, sequence),
    FOREIGN KEY(binding_id, operation_id) REFERENCES operations(binding_id, operation_id) ON DELETE CASCADE
  );
`)

const getOperation = db.prepare('SELECT * FROM operations WHERE binding_id = ? AND operation_id = ?')
const insertEvent = db.prepare('INSERT INTO events (binding_id, operation_id, sequence, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
function appendEvent(bindingId, operationId, kind, payload, terminalState) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const operation = getOperation.get(bindingId, operationId)
    if (!operation || !['starting', 'running'].includes(operation.state)) { db.exec('ROLLBACK'); return }
    const sequence = operation.latest_sequence + 1
    const now = Date.now()
    insertEvent.run(bindingId, operationId, sequence, kind, JSON.stringify(payload), now)
    db.prepare('UPDATE operations SET latest_sequence = ?, state = COALESCE(?, state), updated_at = ? WHERE binding_id = ? AND operation_id = ?')
      .run(sequence, terminalState ?? null, now, bindingId, operationId)
    db.exec('COMMIT')
  } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
}
function resultFor(operation) {
  return {
    bindingId: operation.binding_id, operationId: operation.operation_id,
    requestId: operation.request_id, sessionId: operation.session_id,
    state: operation.state, latestSemanticSequence: String(operation.latest_sequence)
  }
}

// Match the production Agent owner's fail-closed restart rule: an interrupted
// running prompt becomes outcome-unknown and is never silently replayed.
for (const operation of db.prepare("SELECT * FROM operations WHERE state IN ('starting', 'running')").all()) {
  appendEvent(operation.binding_id, operation.operation_id, 'prompt-terminal', {
    status: 'outcome-unknown', error: { message: 'Mock remote Agent restarted before terminal evidence' }
  }, 'outcome-unknown')
}

function send(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(payload))
}
async function readBody(request) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > 1024 * 1024) throw new Error('Request body too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
function schedulePrompt(bindingId, operationId, sessionId) {
  const updates = [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Remote Agent accepted the request. ' } },
    { sessionUpdate: 'tool_call', toolCallId: 'probe-tool', title: 'mobile-probe', status: 'in_progress', rawInput: { check: 'remote transcript' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The Agent kept its transcript while the mobile client was away. ' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'probe-tool', title: 'mobile-probe', status: 'completed', rawOutput: { persisted: true } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reattach, replay, local commit, then ACK.' } }
  ]
  updates.forEach((update, index) => setTimeout(() => appendEvent(
    bindingId, operationId, 'session-update', { sessionId, update }
  ), 900 * (index + 1)))
  setTimeout(() => appendEvent(bindingId, operationId, 'prompt-terminal', { status: 'completed' }, 'completed'), 900 * (updates.length + 1))
}

const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true, databasePath })
  if (request.method !== 'POST') return send(response, 405, { error: 'POST required' })
  let body
  try { body = await readBody(request) } catch (error) { return send(response, 400, { error: String(error) }) }

  if (request.url === '/runtime/startPrompt') {
    const { bindingId, operationId, requestId, prompt } = body ?? {}
    if (typeof bindingId !== 'string' || typeof operationId !== 'string' || typeof requestId !== 'string' || operationId !== requestId || !Array.isArray(prompt) || prompt.length === 0) {
      return send(response, 400, { error: 'Invalid remote-owned prompt start identity' })
    }
    const digest = createHash('sha256').update(JSON.stringify(prompt)).digest('hex')
    let operation = getOperation.get(bindingId, operationId)
    if (operation) {
      if (operation.prompt_digest !== digest || operation.request_id !== requestId) return send(response, 409, { error: 'Prompt operation identity conflicts with existing content' })
      return send(response, 200, resultFor(operation))
    }
    const sessionId = `mock-${randomUUID()}`
    const now = Date.now()
    db.prepare('INSERT INTO operations (binding_id, operation_id, request_id, session_id, prompt_digest, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(bindingId, operationId, requestId, sessionId, digest, 'running', now, now)
    operation = getOperation.get(bindingId, operationId)
    schedulePrompt(bindingId, operationId, sessionId)
    return send(response, 200, resultFor(operation))
  }

  if (request.url === '/runtime/attachPrompt') {
    const operation = getOperation.get(body?.bindingId, body?.operationId)
    if (!operation || operation.request_id !== body?.requestId) return send(response, 404, { error: 'Remote prompt not found' })
    return send(response, 200, resultFor(operation))
  }

  if (request.url === '/runtime/pagePromptTranscript') {
    const operation = getOperation.get(body?.bindingId, body?.operationId)
    if (!operation) return send(response, 404, { error: 'Remote prompt not found' })
    const after = Number(BigInt(body.afterSequence ?? '0'))
    const limit = Math.max(1, Math.min(256, Number(body.limit ?? 64)))
    const rows = db.prepare('SELECT sequence, kind, payload_json, created_at FROM events WHERE binding_id = ? AND operation_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?')
      .all(body.bindingId, body.operationId, after, limit + 1)
    const hasMore = rows.length > limit
    const events = rows.slice(0, limit).map(row => ({
      sequence: String(row.sequence), kind: row.kind,
      payload: JSON.parse(row.payload_json), createdAt: row.created_at
    }))
    return send(response, 200, {
      bindingId: operation.binding_id, operationId: operation.operation_id,
      events, latestSequence: String(operation.latest_sequence),
      acknowledgedSequence: String(operation.acknowledged_sequence),
      state: operation.state, sessionId: operation.session_id, hasMore
    })
  }

  if (request.url === '/runtime/ackPromptTranscript') {
    const operation = getOperation.get(body?.bindingId, body?.operationId)
    if (!operation) return send(response, 404, { error: 'Remote prompt not found' })
    const sequence = Number(BigInt(body.acknowledgedSequence ?? '0'))
    if (!Number.isSafeInteger(sequence) || sequence > operation.latest_sequence) return send(response, 409, { error: 'Transcript ACK exceeds committed output' })
    const acknowledged = Math.max(sequence, operation.acknowledged_sequence)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('UPDATE operations SET acknowledged_sequence = ?, updated_at = ? WHERE binding_id = ? AND operation_id = ?').run(acknowledged, Date.now(), body.bindingId, body.operationId)
      db.prepare('DELETE FROM events WHERE binding_id = ? AND operation_id = ? AND sequence <= ?').run(body.bindingId, body.operationId, acknowledged)
      db.exec('COMMIT')
    } catch (error) { try { db.exec('ROLLBACK') } catch {} return send(response, 500, { error: String(error) }) }
    return send(response, 200, { bindingId: operation.binding_id, operationId: operation.operation_id, acknowledgedSequence: String(acknowledged) })
  }
  return send(response, 404, { error: 'Unknown remote Agent route' })
})

const host = process.env.MOCK_AGENT_HOST ?? '127.0.0.1'
server.listen(port, host, () => {
  process.stdout.write(`MOCK_REMOTE_AGENT_LISTENING http://${host}:${server.address().port} db=${databasePath}\n`)
})
process.on('SIGTERM', () => { server.close(() => { db.close(); process.exit(0) }) })
process.on('SIGINT', () => { server.close(() => { db.close(); process.exit(0) }) })
