import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { ServerConversationDetail, ServerTask } from './connection'
import { replyWasReadBack, taskPanelState, taskStatusLabels, type TaskReplyDraft, type TaskReplyDrafts } from './task-panel-state'

// The conversation owner can retain drafts across an authoritative detail reload,
// including access failures that must unmount the previous task card.
export const TaskReplyDraftContext = createContext<TaskReplyDrafts | null>(null)

type TaskPanelProps = {
  task: ServerTask
  detail: ServerConversationDetail
  disabled: boolean
  running: boolean
  uncertain: boolean
  canReceiveArtifact: boolean
  onCancel: () => void | Promise<void>
  onContinue: (text: string) => void | Promise<void>
  onAccept: () => void | Promise<void>
  onReadArtifact: () => void | Promise<void>
}

export function TaskPanel(props: TaskPanelProps) {
  if (props.task.conversationId !== props.detail.id || props.task.projectId !== props.detail.projectId) return null
  return <TaskCard key={props.task.id} {...props}/>
}

type Action = 'cancel' | 'continue' | 'accept' | 'read'
const actionMessages: Record<Action, string> = {
  cancel: '正在提交取消请求…',
  continue: '正在提交原任务补充…',
  accept: '正在核对并接收文稿…',
  read: '正在读取成果原版本…'
}

function TaskCard({ task, detail, disabled, running, uncertain, canReceiveArtifact, onCancel, onContinue, onAccept, onReadArtifact }: TaskPanelProps) {
  const storedDrafts = useContext(TaskReplyDraftContext)
  const draftKey = detail.id + ':' + task.id
  const [draft, setDraft] = useState<TaskReplyDraft | null>(() => storedDrafts?.get(draftKey)?.draft ?? null)
  const [submitted, setSubmitted] = useState<TaskReplyDraft | null>(() => storedDrafts?.get(draftKey)?.submitted ?? null)
  const [expandedRequest, setExpandedRequest] = useState<string | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [cancelRequested, setCancelRequested] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const inFlight = useRef(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  useEffect(() => {
    if (draft || submitted) storedDrafts?.set(draftKey, { draft, submitted })
    else storedDrafts?.delete(draftKey)
  }, [draftKey, storedDrafts, draft, submitted])
  useEffect(() => {
    if (!submitted || !replyWasReadBack(task, detail, submitted)) return
    setDraft(current => current?.requestId === submitted.requestId && current.text === submitted.text && current.questionId === submitted.questionId ? null : current)
    setSubmitted(null)
  }, [detail, task, submitted])

  const state = taskPanelState(task, detail, { disabled: disabled || action !== null, running, uncertain, canReceiveArtifact })
  const stopping = task.status === 'running' && cancelRequested === task.requestId
  const staleDraft = !!draft && (draft.requestId !== task.requestId || draft.questionId !== state.question?.id)
  const mayContinue = state.mayContinue
  const expanded = expandedRequest === task.requestId
  const editDraft = (text: string) => {
    const next = { requestId: task.requestId, text, questionId: state.question?.id }
    storedDrafts?.set(draftKey, { draft: next, submitted })
    setDraft(next)
  }

  const run = async (kind: Action, operation: () => void | Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setAction(kind)
    setNotice('')
    try { await operation() }
    catch (error) {
      if (active.current) setNotice(error instanceof Error ? error.message : '任务操作未确认，请刷新原会话。')
    } finally {
      inFlight.current = false
      if (active.current) setAction(null)
    }
  }

  return <View style={styles.card}>
    <Text style={styles.caption}>远端任务 · Server 助手</Text>
    <Text accessibilityRole="header" style={styles.title}>{task.title}</Text>
    <Text accessibilityLiveRegion="polite" style={styles.status}>
      {stopping ? '已发起取消，等待 Server 确认' : taskStatusLabels[task.status]}
    </Text>
    {uncertain && <Text style={styles.warning}>操作结果未确认。以上为最近一次读回的任务状态，请先核对原会话，暂缓继续提交。</Text>}
    <Text selectable style={styles.text}>{task.instructions}</Text>
    {!!task.error && <Text selectable style={styles.warning}>{task.error}</Text>}
    {task.status === 'running' && <Text style={styles.caption}>手机离开会话后，已接受的任务仍由 Server 执行。</Text>}
    {task.status === 'running' && state.turn?.state === 'running' && !!state.turn.preview && <Text selectable numberOfLines={6} style={styles.text}>{state.turn.preview}</Text>}
    {state.unknown && !state.canAccept && <Text style={styles.warning}>原任务终态尚未核实。请刷新原会话确认结果。</Text>}

    {!!state.result?.sources.length && <Text style={styles.caption}>已使用资料：{state.result.sources.map(source => source.name).join('、')}</Text>}
    {!!state.turn?.selectedNotes?.length && <Text style={styles.caption}>引用笔记：{state.turn.selectedNotes.length} 条</Text>}
    {!!state.turn?.materials?.length && <Text style={styles.caption}>当次材料：{state.turn.materials.map(material => material.name).join('、')}</Text>}

    {task.status === 'waiting_user' && <View style={styles.section}>
      <Text style={styles.heading}>需要你提供的信息</Text>
      {state.question ? <Text selectable style={styles.text}>{state.question.text}</Text> : <Text style={styles.warning}>原问题目前不可访问，请核对来源和会话状态。</Text>}
    </View>}
    {state.approval && state.answer !== undefined && <View style={styles.section}>
      <Text style={styles.heading}>{state.unknown ? '可核对的原文稿' : '最新待确认文稿'}</Text>
      <Text selectable numberOfLines={expanded ? undefined : 6} style={styles.text}>{state.answer || '文稿为空。'}</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.secondary} onPress={() => setExpandedRequest(expanded ? null : task.requestId)}><Text style={styles.actionText}>{expanded ? '收起文稿' : '查看完整文稿'}</Text></Pressable>
      {!state.canAccept && <Text style={styles.warning}>当前文稿不符合正式接收条件，请核对原任务。</Text>}
      {state.canAccept && <Text style={styles.caption}>{state.unknown ? '继续核对同一接收操作，确认原正式版本。' : '确认后，Server 将保存这份文稿到当前空间。'}</Text>}
      {state.canAccept && <Pressable accessibilityRole="button" disabled={!state.mayAccept} accessibilityState={{ disabled: !state.mayAccept }} style={[styles.primary, !state.mayAccept && styles.disabled]} onPress={() => void run('accept', onAccept)}><Text style={styles.primaryText}>{state.unknown ? '核对并接续原文稿接收' : '确认接收任务正式文稿'}</Text></Pressable>}
    </View>}
    {task.status === 'waiting_approval' && state.answer === undefined && <Text style={styles.warning}>最新文稿目前不可访问，请核对来源和会话状态。</Text>}
    {(state.needsReply || state.approval) && !canReceiveArtifact && <Text style={styles.warning}>当前未获任务成果接收授权，不能继续或接收文稿。请核对项目授权。</Text>}
    {state.needsReply && !!state.turn?.materials?.length && <Text style={styles.warning}>原任务含仅用于当次请求的材料。继续前须取消任务，再明确选择材料重新委托。</Text>}

    {state.canContinue && <View style={styles.section}>
      <Text style={styles.heading}>{state.question ? '回复原问题' : '补充任务要求'}</Text>
      <Text style={styles.caption}>继续原任务将保留原固定来源与笔记版本。</Text>
      {staleDraft && <Text style={styles.warning}>任务已有更新。请核对当前内容，再确认使用保留的草稿。</Text>}
      <TextInput accessibilityLabel={state.question ? '回复任务问题' : '补充任务要求'} placeholder={state.question ? '填写你的回复' : '填写需要补充或修改的要求'} multiline maxLength={8000} editable={mayContinue && !staleDraft} value={draft?.text ?? ''} onChangeText={editDraft} style={styles.input}/>
      {staleDraft && <Pressable accessibilityRole="button" disabled={!mayContinue} style={[styles.secondary, !mayContinue && styles.disabled]} onPress={() => editDraft(draft.text)}><Text style={styles.actionText}>将草稿用于当前任务内容</Text></Pressable>}
      <Pressable accessibilityRole="button" disabled={!mayContinue || staleDraft || !draft?.text.trim()} style={[styles.secondary, (!mayContinue || staleDraft || !draft?.text.trim()) && styles.disabled]} onPress={() => {
        if (!draft || !mayContinue || staleDraft || !draft.text.trim() || inFlight.current) return
        storedDrafts?.set(draftKey, { draft, submitted: draft })
        setSubmitted(draft)
        void run('continue', () => onContinue(draft.text.trim()))
      }}><Text style={styles.actionText}>{state.question ? '回复问题并继续原任务' : '补充并继续原任务'}</Text></Pressable>
    </View>}
    {!state.canContinue && !!draft?.text && <View style={styles.section}><Text style={styles.caption}>保留的任务草稿</Text><Text selectable style={styles.text}>{draft.text}</Text></View>}

    {state.canCancel && <Pressable accessibilityRole="button" disabled={!state.mayCancel || stopping} style={[styles.secondary, (!state.mayCancel || stopping) && styles.disabled]} onPress={() => void run('cancel', async () => {
      await onCancel()
      if (active.current) setCancelRequested(task.requestId)
    })}><Text style={styles.actionText}>取消任务</Text></Pressable>}
    {task.status === 'completed' && <View style={styles.section}>
      <Text style={styles.heading}>正式成果</Text>
      {state.artifact ? <>
        <Text style={styles.text}>{/^Task-[\da-f-]{36}\.md$/i.test(state.artifact.filename) ? 'Markdown 文稿' : state.artifact.filename} · {state.artifact.size} B</Text>
        <Pressable accessibilityRole="button" disabled={!state.mayReadArtifact} style={[styles.primary, !state.mayReadArtifact && styles.disabled]} onPress={() => void run('read', onReadArtifact)}><Text style={styles.primaryText}>读取任务成果原版本</Text></Pressable>
      </> : <Text style={styles.warning}>正式成果目前不可访问。请核对来源和读取权限。</Text>}
    </View>}
    {action && <Text accessibilityLiveRegion="polite" style={styles.caption}>{actionMessages[action]}</Text>}
    {!!notice && <Text accessibilityLiveRegion="polite" style={styles.warning}>{notice}</Text>}
  </View>
}

const styles = StyleSheet.create({
  card: { gap: 8, padding: 12, borderWidth: 1, borderColor: '#cbd8e2', borderRadius: 12, backgroundColor: '#f4f6f8' },
  caption: { fontSize: 13, lineHeight: 19, color: '#526679' },
  title: { fontSize: 17, fontWeight: '700', color: '#15212b' },
  status: { fontSize: 15, fontWeight: '600', color: '#1f5f8b' },
  heading: { fontSize: 14, fontWeight: '600', color: '#15212b' },
  text: { fontSize: 14, lineHeight: 21, color: '#344454' },
  warning: { fontSize: 14, lineHeight: 21, color: '#85531a' },
  section: { gap: 8, padding: 10, borderRadius: 8, backgroundColor: '#fff' },
  input: { minHeight: 64, padding: 12, borderWidth: 1, borderColor: '#c8d1da', borderRadius: 8, color: '#15212b', textAlignVertical: 'top' },
  secondary: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#e5edf3', justifyContent: 'center' },
  primary: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#1f5f8b', justifyContent: 'center' },
  disabled: { opacity: 0.5 },
  actionText: { color: '#15212b', fontWeight: '600' },
  primaryText: { color: '#fff', fontWeight: '600' }
})
