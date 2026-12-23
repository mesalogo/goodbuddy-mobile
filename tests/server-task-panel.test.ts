import assert from 'node:assert/strict'
import test from 'node:test'
import type { ServerAssistantAnswer, ServerConversationDetail, ServerTask } from '../src/server/connection'
import { replyWasReadBack, taskPanelState as projectTaskPanelState, taskStatusLabels, type TaskReplyDraft } from '../src/server/task-panel-state'

const controls = { disabled: false, running: false, uncertain: false, canReceiveArtifact: true }
function taskPanelState(task: ServerTask, detail: ServerConversationDetail, override: Partial<typeof controls> = {}) {
  return projectTaskPanelState(task, detail, { ...controls, ...override })
}

const now = '2026-12-22T08:00:00Z'
const conversation = { id: 'conversation', projectId: 'project', revision: 1, title: '项目会话', createdAt: now, updatedAt: now }
const task: ServerTask = {
  id: 'task', conversationId: conversation.id, projectId: conversation.projectId,
  requestId: 'latest', jobId: 'job', runId: 'latest-run', artifactOperationId: 'artifact-op',
  title: '会议简报', instructions: '依据三份资料生成简报', createdAt: now, updatedAt: now,
  origin: 'user', provider: 'server-assistant', status: 'waiting_approval', error: null
}
const answer: ServerAssistantAnswer = {
  answer: '最终会议简报', projectId: conversation.projectId, model: 'model',
  sources: [], activity: [], requestIds: []
}
type Turn = ServerConversationDetail['turns'][number]
const latest: Turn = {
  requestId: task.requestId, taskId: task.id, taskRunId: task.runId,
  prompt: '要求', state: 'completed', result: answer, error: null, createdAt: now, updatedAt: now
}
function detail(turns: Turn[] = [latest]): ServerConversationDetail {
  return { ...conversation, tasks: [task], turns }
}

test('only the current request result can be reviewed and accepted', () => {
  const previous = { ...latest, requestId: 'old', taskRunId: 'old-run', result: { ...answer, answer: '旧简报' } }
  const current = taskPanelState(task, detail([previous, latest]))
  assert.equal(current.answer, answer.answer)
  assert.equal(current.canAccept, true)
  assert.equal(current.canContinue, true)
  assert.equal(current.canCancel, true)
  for (const turn of [undefined, { ...latest, result: null }, { ...latest, taskId: 'other-task' }, { ...latest, taskRunId: 'old-run' }, { ...latest, result: { ...answer, projectId: 'other-project' } }]) {
    const state = taskPanelState(task, detail(turn ? [previous, turn] : [previous]))
    assert.equal(state.answer, undefined)
    assert.equal(state.canAccept, false)
    assert.equal(state.canContinue, false)
  }
})

test('records without optional task/run links still use their current request identity', () => {
  const state = taskPanelState(task, detail([{ ...latest, taskId: undefined, taskRunId: undefined }]))
  assert.equal(state.canAccept, true)
})

test('waiting question may be answered but never received as a document', () => {
  const question = { id: 'question', text: '收件人是谁？' }
  const waiting = { ...task, status: 'waiting_user' as const }
  const turn = { ...latest, result: { ...answer, answer: question.text, question } }
  const state = taskPanelState(waiting, detail([turn]))
  assert.deepEqual(state.question, question)
  assert.equal(state.canContinue, true)
  assert.equal(state.canAccept, false)
  assert.equal(state.answer, undefined)
  assert.equal(taskPanelState(task, detail([turn])).canAccept, false)
  assert.equal(taskPanelState(waiting, detail([{ ...turn, result: null }])).canContinue, false)
})

test('temporary request materials prevent continuing without the original content', () => {
  const materials: Turn['materials'] = [{
    id: 'material', name: '会议记录.txt', mimeType: 'text/plain', size: 12, sha256: '1'.repeat(64),
    source: 'local-file', scope: 'current-request'
  }]
  const state = taskPanelState(task, detail([{ ...latest, materials }]))
  assert.equal(state.canContinue, false)
  assert.equal(state.canAccept, true)
  assert.equal(state.canCancel, true)
})

test('interrupted execution is unknown, while an interrupted artifact receive uses the original result', () => {
  const interrupted = { ...task, status: 'interrupted' as const }
  const execution = taskPanelState(interrupted, detail([{ ...latest, state: 'unknown', result: null }]))
  assert.equal(execution.unknown, true)
  assert.equal(execution.canContinue, false)
  assert.equal(execution.canAccept, false)
  assert.equal(execution.canCancel, false)
  const receive = taskPanelState(interrupted, detail())
  assert.equal(receive.unknown, true)
  assert.equal(receive.canAccept, true)
  assert.equal(receive.canContinue, false)
  assert.equal(receive.canCancel, false)
})

test('terminal tasks cannot be cancelled, revised or accepted; artifact appears only if returned by Server', () => {
  const artifact = { resourceId: 'resource', versionId: 'version', sha256: '2'.repeat(64), filename: '简报.md', size: 24 }
  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    const state = taskPanelState({ ...task, status, artifact }, detail())
    assert.equal(state.canContinue, false)
    assert.equal(state.canAccept, false)
    assert.equal(state.canCancel, false)
    assert.deepEqual(state.artifact, status === 'completed' ? artifact : undefined)
  }
  assert.equal(taskPanelState({ ...task, status: 'completed' }, detail()).artifact, undefined)
})

test('mismatched conversation or space cannot expose a result, artifact or action', () => {
  for (const row of [{ ...task, conversationId: 'elsewhere' }, { ...task, projectId: null }]) {
    const state = taskPanelState(row, detail())
    assert.equal(state.inScope, false)
    assert.equal(state.answer, undefined)
    assert.equal(state.canCancel, false)
    assert.equal(state.canAccept, false)
    assert.equal(state.canContinue, false)
  }
})

test('artifact limits are based on UTF-8 bytes and do not block correcting an unsuitable result', () => {
  for (const text of ['', '中'.repeat(21_334)]) {
    const state = taskPanelState(task, detail([{ ...latest, result: { ...answer, answer: text } }]))
    assert.equal(state.canAccept, false)
    assert.equal(state.canContinue, true)
  }
  const state = taskPanelState(task, detail([{ ...latest, result: { ...answer, answer: '中'.repeat(21_333) } }]))
  assert.equal(state.canAccept, true)
})

test('revoked reception authority blocks mutation but preserves cancel and independent artifact readability', () => {
  const state = taskPanelState(task, detail(), { canReceiveArtifact: false })
  assert.equal(state.mayContinue, false)
  assert.equal(state.mayAccept, false)
  assert.equal(state.mayCancel, true)
  const question = { id: 'question', text: '收件人是谁？' }
  const questionState = taskPanelState({ ...task, status: 'waiting_user' }, detail([{ ...latest, result: { ...answer, question } }]), { canReceiveArtifact: false })
  assert.equal(questionState.mayContinue, false)
  const completed = { ...task, status: 'completed' as const, artifact: { resourceId: 'res', versionId: 'version', sha256: '2'.repeat(64), filename: '简报.md', size: 12 } }
  assert.equal(taskPanelState(completed, detail(), { canReceiveArtifact: false }).mayReadArtifact, true)
})

test('unknown operation or disabled connection blocks mutation; another running request only blocks continuation', () => {
  for (const override of [{ uncertain: true }, { disabled: true }]) {
    const state = taskPanelState(task, detail(), override)
    assert.equal(state.mayAccept, false)
    assert.equal(state.mayContinue, false)
    assert.equal(state.mayCancel, false)
  }
  const state = taskPanelState(task, detail(), { running: true })
  assert.equal(state.mayContinue, false)
  assert.equal(state.mayCancel, true)
  assert.equal(state.mayAccept, true)
})

test('draft survives a failed submission or a different continuation; only a matching readback clears it', () => {
  const draft: TaskReplyDraft = { requestId: 'latest', text: ' 收件人为张三 ', questionId: 'question' }
  assert.equal(replyWasReadBack(task, detail(), draft), false)
  const continued = { ...task, requestId: 'next', runId: 'next-run', status: 'running' as const }
  const turn: Turn = {
    ...latest, requestId: continued.requestId, taskRunId: continued.runId,
    prompt: draft.text.trim(), answeredQuestionId: draft.questionId, taskContinuation: true, state: 'running', result: null
  }
  assert.equal(replyWasReadBack(continued, detail([latest, turn]), draft), true)
  for (const modified of [{ ...turn, prompt: '另一个回复' }, { ...turn, answeredQuestionId: 'other-question' }, { ...turn, taskId: 'other-task' }, { ...turn, taskContinuation: false }]) {
    assert.equal(replyWasReadBack(continued, detail([latest, modified]), draft), false)
  }
})

test('all supported task states have readable distinct labels', () => {
  assert.deepEqual(Object.keys(taskStatusLabels).sort(), ['cancelled', 'completed', 'failed', 'interrupted', 'running', 'waiting_approval', 'waiting_user'])
  assert.equal(new Set(Object.values(taskStatusLabels)).size, 7)
})
