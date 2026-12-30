import type { ServerConversationDetail, ServerTask } from './connection'

export const taskStatusLabels: Record<ServerTask['status'], string> = {
  running: '正在远端执行',
  waiting_user: '等待你的回复',
  waiting_approval: '等待你确认成果',
  completed: '已接收正式成果',
  failed: '任务失败',
  cancelled: '任务已取消',
  interrupted: '任务结果未确认'
}

type TaskControls = { disabled: boolean; running: boolean; uncertain: boolean; canReceiveArtifact: boolean }

export function taskPanelState(task: ServerTask, detail: ServerConversationDetail, controls: TaskControls = { disabled: false, running: false, uncertain: false, canReceiveArtifact: true }) {
  const inScope = task.conversationId === detail.id && task.projectId === detail.projectId
  // Follow the task's current request, never a previous draft or another task's result.
  // Older conversation records may omit the task/run link on the turn.
  const turn = inScope ? detail.turns.find(row => row.requestId === task.requestId &&
    (!row.taskId || row.taskId === task.id) && (!row.taskRunId || row.taskRunId === task.runId)) : undefined
  const result = turn?.state === 'completed' && turn.result?.projectId === detail.projectId ? turn.result : null
  const question = task.status === 'waiting_user' ? result?.question : undefined
  const approval = task.status === 'waiting_approval' || task.status === 'interrupted'
  const answer = approval && result && !result.question ? result.answer : undefined
  const needsReply = task.status === 'waiting_user' || task.status === 'waiting_approval'
  const canContinue = inScope && !task.artifact && !turn?.materials?.length &&
    (task.status === 'waiting_user' ? !!question : task.status === 'waiting_approval' && answer !== undefined)
  const artifact = inScope && task.status === 'completed' ? task.artifact : undefined
  const canCancel = inScope && ['running', 'waiting_user', 'waiting_approval'].includes(task.status)
  const canAccept = inScope && !task.artifact && !!answer && new TextEncoder().encode(answer).length <= 64_000
  const locked = controls.disabled || controls.uncertain
  return {
    inScope, turn, result, question, answer, needsReply, canContinue, artifact,
    canCancel, canAccept,
    mayContinue: canContinue && !locked && !controls.running && controls.canReceiveArtifact,
    mayAccept: canAccept && !locked && controls.canReceiveArtifact,
    mayCancel: canCancel && !locked,
    mayReadArtifact: !!artifact && !locked,
    approval,
    unknown: task.status === 'interrupted' || turn?.state === 'unknown'
  }
}

export type TaskReplyDraft = { requestId: string; text: string; questionId?: string }
export type TaskReplyDrafts = Map<string, { draft: TaskReplyDraft | null; submitted: TaskReplyDraft | null }>

/** A lost HTTP response must not clear a draft before the accepted original continuation is read back. */
export function replyWasReadBack(task: ServerTask, detail: ServerConversationDetail, draft: TaskReplyDraft) {
  if (task.conversationId !== detail.id || task.projectId !== detail.projectId || task.requestId === draft.requestId) return false
  const previous = detail.turns.findIndex(turn => turn.requestId === draft.requestId)
  if (previous < 0) return false
  const continuation = detail.turns.slice(previous + 1).find(turn => turn.taskId === task.id)
  return continuation?.taskContinuation === true && continuation.answeredQuestionId === draft.questionId && continuation.prompt === draft.text.trim()
}
