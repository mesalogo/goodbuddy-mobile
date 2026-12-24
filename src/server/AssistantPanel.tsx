import { useEffect, useRef, useState, type ReactNode } from 'react'
import * as Crypto from 'expo-crypto'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import { BackHandler, Clipboard, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import { MarkdownAnswer } from '../probe/MarkdownAnswer'
import type { CapturedMaterial } from './CapturedMaterialPanel'
import { ServerWorkspacePanel } from './ServerWorkspacePanel'
import { CapabilityPanel } from './CapabilityPanel'
import { catalogModelName, grantedToolLabel, modelIssueLabel } from './capability-labels'
import { TaskPanel, TaskReplyDraftContext } from './TaskPanel'
import { taskStatusLabels, taskPanelState, type TaskReplyDrafts } from './task-panel-state'
import { nativeServerConnection as client } from './native-connection'
import { ServerConnectionError, type ServerConversation, type ServerConversationDetail, type ServerAssistantCatalog, type SelectedServerSource, type ServerResource, type ServerNote, type NoteSourceSelection, type NoteLink, type SelectedServerNote, type ServerNoteDetail, type CurrentRequestMaterial, type TaskAttention, type ServerTask } from './connection'
import { confirmsPendingChat, conversationTitle, createChatConversation, definitelyRejected, submitChatTurn, type PendingChatRequest } from './chat-submission'

const states = { running: '正在回答…', completed: '已收到回答', failed: '请求失败', cancelled: '已取消', unknown: '原请求结果未确认' }
const activityLabels = { completed: '已完成', denied: '未获授权', failed: '失败' }
const attentionStates = ['running', 'waiting_user', 'waiting_approval', 'failed', 'interrupted']
const describe = (error: unknown) => error instanceof Error ? error.message : 'Server 助手暂不可用。'
type Draft = { prompt: string; taskTitle: string; asTask: boolean }
const emptyDraft: Draft = { prompt: '', taskTitle: '', asTask: false }
export type ChatDraftState = {
  selected: string | null | undefined
  byConversation: Map<string | null, Draft>
  taskReplies: TaskReplyDrafts
}
type SourceSelection = SelectedServerSource & { name: string; filename: string }
type Props = {
  projectId: string | null
  scopeName: string
  disabled: boolean
  captured?: CapturedMaterial | null
  onCapturedDone?: () => void
  canReceive?: boolean
  onTakePhoto?: () => void
  onPickLocalFile?: () => void
  drafts?: Map<string, ChatDraftState>
  draftKey?: string
  visible?: boolean
  requestedConversationId?: string | null
  onRequestedConversationHandled?: () => void
  requestedCapturedOperationId?: string | null
  onRequestedCapturedHandled?: () => void
  requestedSource?: SourceSelection | null
  onRequestedSourceHandled?: () => void
}
type Sheet = 'history' | 'actions' | 'attachments' | 'models' | 'notes' | 'workspace' | 'capture' | 'links' | 'reader'
type Submitted = { requestId: string; prompt: string; continuation: boolean }

export function AssistantPanel({ projectId, scopeName, disabled, captured, onCapturedDone, canReceive = false, onTakePhoto, onPickLocalFile, drafts, draftKey, visible = true, requestedConversationId, onRequestedConversationHandled, requestedCapturedOperationId, onRequestedCapturedHandled, requestedSource, onRequestedSourceHandled }: Props) {
  const [draftState] = useState<ChatDraftState>(() => drafts?.get(draftKey ?? '') ?? { selected: undefined, byConversation: new Map(), taskReplies: new Map() })
  const selected = useRef<string | null>(draftState.selected ?? null)
  const [detail, setDetail] = useState<ServerConversationDetail | null>(null)
  const [catalog, setCatalog] = useState<ServerAssistantCatalog | null>(null)
  const [conversations, setConversations] = useState<ServerConversation[]>([])
  const [model, setModel] = useState<string | undefined>()
  const [draft, setDraft] = useState<Draft>(() => draftState.byConversation.get(selected.current) ?? emptyDraft)
  const [attention, setAttention] = useState<TaskAttention[]>([])
  const [sourceRows, setSourceRows] = useState<ServerResource[] | null>(null)
  const [selectedSources, setSelectedSources] = useState<SourceSelection[]>([])
  const [materials, setMaterials] = useState<CurrentRequestMaterial[]>([])
  const [selectedNotes, setSelectedNotes] = useState<(SelectedServerNote & { title: string; preview: string })[]>([])
  const [availableNotes, setAvailableNotes] = useState<ServerNote[] | null>(null)
  const [openedNote, setOpenedNote] = useState<ServerNoteDetail | null>(null)
  const [capture, setCapture] = useState<NoteSourceSelection | null>(null)
  const [noteRows, setNoteRows] = useState<ServerNote[]>([])
  const [noteLinks, setNoteLinks] = useState<NoteLink[]>([])
  const [sheet, setSheet] = useState<Sheet | null>(null)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
  const [workspaceOpened, setWorkspaceOpened] = useState(false)
  const [workspaceBusy, setWorkspaceBusy] = useState(false)
  const [reader, setReader] = useState<{title: string; text: string} | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(true)
  const [uncertain, setUncertain] = useState<PendingChatRequest | null>(null)
  const [submitted, setSubmitted] = useState<Submitted | null>(null)
  const active = useRef(true)
  const inFlight = useRef(false)
  const workspaceInFlight = useRef(false)
  const scroll = useRef<ScrollView>(null)
  const followLatest = useRef(true)
  const [atEnd, setAtEnd] = useState(true)

  const running = detail?.turns.find(turn => turn.state === 'running')
  const visibleAttention: TaskAttention[] = detail ? [
    ...attention.filter(task => task.conversationId !== detail.id),
    ...(detail.tasks ?? []).filter(task => attentionStates.includes(task.status)).map(task => ({ ...task, conversationTitle: detail.title }))
  ] : attention
  const locked = disabled || busy || workspaceBusy
  const composingLocked = locked || !!running || !!uncertain || !catalog?.defaultModel || (!!selected.current && !detail)
  const attachmentCount = selectedSources.length + selectedNotes.length + materials.length
  const modelName = catalog && catalogModelName(catalog, model ?? catalog.defaultModel)

  function updateDraft(next: Draft, id = selected.current) {
    draftState.byConversation.set(id, next)
    if (active.current && selected.current === id) setDraft(next)
  }
  function clearAttachments() {
    setSelectedSources([]); setSourceRows(null); setSelectedNotes([]); setAvailableNotes(null); setOpenedNote(null); setMaterials([])
  }
  function selectConversation(id: string | null) {
    selected.current = id
    draftState.selected = id
    setDraft(draftState.byConversation.get(id) ?? emptyDraft)
    setDetail(null); setCapture(null); setNoteLinks([]); setReader(null); setSubmitted(null)
    clearAttachments(); setWorkspaceOpened(false); setWorkspaceBusy(false)
    workspaceInFlight.current = false
    followLatest.current = true; setAtEnd(true)
  }
  function applyPending(pending: PendingChatRequest | null) {
    if (active.current) setUncertain(pending)
    if (pending) draftState.selected = pending.id
  }
  const loadDetail = async (id: string) => {
    const next = await client.conversation(id, projectId)
    if (active.current && selected.current === id) {
      setDetail(value => value && value.id === id && value.revision > next.revision ? value : next)
      setConversations(rows => [next, ...rows.filter(row => row.id !== next.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
    }
    return next
  }
  const run = async (action: () => Promise<void>, invalidate = false, reportToCaller = false) => {
    if (inFlight.current || workspaceInFlight.current) {
      if (reportToCaller) throw new Error('请等待当前操作完成。')
      return
    }
    inFlight.current = true; setBusy(true); setMessage('')
    try { await action() }
    catch (error) {
      if (active.current) {
        setMessage(describe(error))
        // A failed authoritative read or access denial must not leave the stale transcript usable.
        if (invalidate || (error instanceof ServerConnectionError && [401, 403, 404].includes(error.status))) {
          setDetail(null); setCapture(null); setNoteLinks([]); setReader(null)
          if (error instanceof ServerConnectionError && [401, 403].includes(error.status)) {
            setConversations([]); setAttention([]); setCatalog(null); clearAttachments()
          }
        }
      }
      if (reportToCaller) throw error
    } finally { inFlight.current = false; if (active.current) setBusy(false) }
  }

  const reconcile = async (pending: PendingChatRequest, next: ServerConversationDetail) => {
    if (!confirmsPendingChat(next, pending)) {
      if (active.current) setMessage('Server 尚未找到原请求，请继续核对。')
      return
    }
    await client.clearPendingConversation(pending.id, pending.requestId)
    const confirmedTurn = pending.requestId && next.turns.find(row => row.requestId === pending.requestId)
    if (confirmedTurn && !confirmedTurn.taskContinuation) updateDraft(emptyDraft, pending.id)
    if (active.current) {
      setUncertain(null); setSubmitted(null)
      if (confirmedTurn && !confirmedTurn.taskContinuation) clearAttachments()
    }
  }
  const refresh = () => run(async () => {
    // Read the durable marker before any network reads so failure still exposes recovery.
    const pending = await client.pendingConversation(projectId)
    if (!active.current) return
    setUncertain(pending ?? null); setCatalog(null); setConversations([]); setAttention([])
    if (pending && selected.current !== pending.id) selectConversation(pending.id)
    const [next, rows, preferred, tasks] = await Promise.all([client.assistantCatalog(projectId), client.conversations(projectId), client.preferredModel(), client.attentionTasks(projectId)])
    if (!active.current) return
    setCatalog(next); setConversations(rows); setAttention(tasks)
    setModel(next.models.some(option => option.alias === preferred && option.available) ? preferred : undefined)
    // Keep an explicitly selected blank chat or current conversation; after cold start
    // the latest server conversation provides the recovery entry point.
    // A cold start opens a blank conversation-first welcome. Historical
    // conversations remain in the history sheet and are opened explicitly;
    // only an unconfirmed operation has priority for automatic recovery.
    const id = pending?.id ?? selected.current ?? (draftState.selected ?? null)
    if (!id) { draftState.selected = null; return }
    if (selected.current !== id) selectConversation(id)
    const current = await loadDetail(id)
    if (pending) await reconcile(pending, current)
  }, true)
  useEffect(() => {
    active.current = true
    if (drafts && draftKey) drafts.set(draftKey, draftState)
    void refresh()
    return () => { active.current = false }
  }, [])
  useEffect(() => {
    if (!running || !detail || !visible) return
    const id = detail.id
    let stopped = false, polling = false
    const timer = setInterval(() => {
      if (stopped || polling || inFlight.current || workspaceInFlight.current || selected.current !== id) return
      polling = true
      void loadDetail(id).catch(error => {
        if (!stopped && active.current) { setMessage(describe(error)); setDetail(null); setCapture(null) }
      }).finally(() => { polling = false })
    }, 750)
    return () => { stopped = true; clearInterval(timer) }
  }, [running?.requestId, detail?.id, visible])
  const wasVisible = useRef(visible)
  useEffect(() => {
    const reopened = visible && !wasVisible.current
    wasVisible.current = visible
    if (reopened && !inFlight.current && !workspaceBusy) void refresh()
  }, [visible])
  useEffect(() => {
    if (!sheet || !visible) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { setSheet(null); return true })
    return () => subscription.remove()
  }, [sheet, visible])

  const choose = (id: string) => run(async () => {
    if (uncertain) return
    setAttention(visibleAttention)
    if (selected.current !== id) selectConversation(id)
    setSheet(null)
    await loadDetail(id)
  }, true)
  useEffect(() => {
    if (!requestedConversationId || !visible || locked || uncertain || inFlight.current) return
    void choose(requestedConversationId).finally(() => { if (active.current) onRequestedConversationHandled?.() })
  }, [requestedConversationId, visible, locked, uncertain])

  const newChat = () => {
    if (inFlight.current || workspaceInFlight.current || uncertain) return
    setAttention(visibleAttention)
    selectConversation(null); setSheet(null); setMessage('')
  }
  const chooseModel = (choice: string | undefined) => run(async () => {
    await client.setPreferredModel(projectId, choice)
    if (active.current) { setModel(choice); setSheet(null) }
  })
  const ensureConversation = async (title: string) => {
    if (detail) return detail
    if (selected.current) throw new Error('请先刷新原会话。')
    const id = Crypto.randomUUID()
    // Retain the current draft and material selection across the lazy creation.
    selected.current = id; draftState.selected = id
    draftState.byConversation.set(id, draft); draftState.byConversation.delete(null)
    try {
      const row = await createChatConversation(client, projectId, id, title, applyPending)
      if (active.current) setConversations(rows => [row, ...rows.filter(value => value.id !== id)])
    } catch (error) {
      // Creation rejection with a cleared durable marker can safely restore the unsent draft.
      const pending = await client.pendingConversation(projectId)
      if (active.current && pending) setUncertain(pending)
      if ((!pending && definitelyRejected(error)) || (pending && pending.id !== id)) {
        selected.current = null; draftState.selected = null
        draftState.byConversation.set(null, draft); draftState.byConversation.delete(id)
        if (active.current && pending) selectConversation(pending.id)
      }
      throw error
    }
    return loadDetail(id)
  }
  const send = (continuation?: { taskId: string; text: string }) => run(async () => {
    const text = (continuation?.text ?? draft.prompt).trim()
    const asTask = !continuation && draft.asTask
    if (!text || running || uncertain || !catalog?.defaultModel || ((asTask || continuation) && catalog.canReceiveTaskArtifact === false)) return
    const requestId = Crypto.randomUUID()
    followLatest.current = true; setAtEnd(true); setSheet(null); Keyboard.dismiss()
    setSubmitted({ requestId, prompt: text, continuation: !!continuation })
    let conversation: ServerConversationDetail
    try { conversation = await ensureConversation(conversationTitle(text)) }
    catch (error) { if (active.current) setSubmitted(null); throw error }
    if (!active.current || conversation.turns.some(turn => turn.state === 'running')) { if (active.current) setSubmitted(null); return }
    const existing = continuation && conversation.tasks?.find(task => task.id === continuation.taskId)
    const previous = existing && conversation.turns.find(turn => turn.requestId === existing.requestId)
    if (continuation && (!existing || !taskPanelState(existing, conversation, { disabled: false, running: false, uncertain: false, canReceiveArtifact: catalog.canReceiveTaskArtifact !== false }).canContinue || !previous?.result)) {
      setSubmitted(null); throw new Error('原任务状态已变化，请刷新后核对。')
    }
    const task = existing ? { id: existing.id, title: existing.title, continue: true as const, ...(previous?.result?.question ? { questionId: previous.result.question.id } : {}) }
      : asTask ? { id: Crypto.randomUUID(), title: draft.taskTitle.trim() || conversationTitle(text) } : undefined
    const id = conversation.id
    try {
      await submitChatTurn(client, projectId, id, {
        requestId, revision: conversation.revision, prompt: text,
        ...(previous ? { model: previous.model, selectedSources: previous.selectedSources, selectedNotes: previous.selectedNotes } : {
          ...(model ? { model } : {}),
          ...(selectedSources.length ? { selectedSources: selectedSources.map(({ resourceId, versionId, sha256 }) => ({ resourceId, versionId, sha256 })) } : {}),
          ...(selectedNotes.length ? { selectedNotes: selectedNotes.map(({ noteId, entryId, revision }) => ({ noteId, entryId, revision })) } : {}),
          ...(materials.length ? { materials } : {})
        }), ...(task ? { task } : {})
      }, applyPending)
      if (!continuation) updateDraft(emptyDraft, id)
      if (!active.current) return
      if (!continuation) clearAttachments()
      await loadDetail(id)
      setSubmitted(null)
    } catch (error) {
      const pending = await client.pendingConversation(projectId)
      if (active.current) {
        setUncertain(pending ?? null)
        if (pending && pending.id !== id) selectConversation(pending.id)
      }
      if (!pending) {
        if (active.current) setSubmitted(null)
        // A rejected revision is safe to refresh; retain the unsent draft and current task card.
        try { await loadDetail(id) } catch { if (active.current) setDetail(null) }
      }
      throw error
    }
  }, false, !!continuation)
  const recover = () => run(async () => {
    if (!uncertain) return
    const next = await loadDetail(uncertain.id)
    await reconcile(uncertain, next)
  }, true)

  const open = (next: Sheet) => { Keyboard.dismiss(); if (next === 'attachments') setFileDrawerOpen(false); setSheet(next) }
  const openFileDrawer = () => run(async () => {
    const rows = await client.projectResources(projectId)
    if (active.current) {
      setSourceRows(rows.filter(row => row.kind !== 'capability'))
      setFileDrawerOpen(true)
    }
  })
  const selectSource = (resource: ServerResource) => run(async () => {
    const entry = await client.resourceDetails(projectId, resource.id)
    if (!entry.permissions.includes('answer') || !entry.current) throw new Error('此资料未获 AI 使用权限或没有文件版本。')
    const version = entry.current
    if (active.current) {
      setSelectedSources(current => [...current.filter(ref => ref.resourceId !== resource.id), { resourceId: resource.id, versionId: version.id, sha256: version.sha256, name: entry.resource.name, filename: version.filename }].slice(0, 4))
      setFileDrawerOpen(false)
      setSheet('attachments')
    }
  })
  const uploadFile = () => run(async () => {
    if (!canReceive) throw new Error('当前空间未授权接收新文件。')
    const result = await DocumentPicker.getDocumentAsync({ multiple: false, copyToCacheDirectory: true })
    if (result.canceled) return
    const asset = result.assets[0], file = new File(asset.uri)
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 10 * 1024 * 1024) throw new Error('请选择不超过 10 MiB 的非空文件。')
    const bytes = await file.bytes()
    const filename = safeFileName(asset.name)
    const sha256 = await nativeMaterialFiles.digest(bytes)
    const receipt = await client.receiveResource(projectId, Crypto.randomUUID(), filename, bytes, sha256)
    const entry = await client.resourceDetails(projectId, receipt.resourceId)
    if (!entry.permissions.includes('answer') || !entry.current) throw new Error('文件已保存，但当前版本未获 AI 使用权限。')
    if (active.current) {
      setSelectedSources(current => [...current.filter(ref => ref.resourceId !== receipt.resourceId), { resourceId: receipt.resourceId, versionId: receipt.versionId, sha256: receipt.sha256, name: entry.resource.name, filename: receipt.filename }].slice(0, 4))
      setFileDrawerOpen(false)
      setMessage('文件已上传到当前空间，并加入本次请求。')
    }
  })
  const selectCaptured = () => run(async () => {
    if (!captured || await client.capturedReceive()) throw new Error('请先接续已确认的 Server 保存。')
    if (materials.length >= 8) throw new Error('每次请求最多选择 8 份文字材料。')
    if (materials.some(row => row.id === captured.sourceId)) { if (active.current) onCapturedDone?.(); return }
    if (!captured.mimeType.startsWith('text/') || captured.bytes.length + materials.reduce((sum, row) => sum + row.size, 0) > 64_000) throw new Error('当前仅支持合计不超过 64 KB 的当次文字材料。')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(captured.bytes)
    if (!text.trim() || text.includes('\u0000') || await nativeMaterialFiles.digest(captured.bytes) !== captured.sha256) throw new Error('原材料不可读取或校验失败。')
    if (active.current) {
      setMaterials(rows => [...rows, { id: captured.sourceId, name: captured.filename, mimeType: captured.mimeType, size: captured.bytes.length, sha256: captured.sha256, text, source: 'local-file', scope: 'current-request' }])
      onCapturedDone?.()
    }
  })
  useEffect(() => {
    if (!requestedCapturedOperationId || !visible || locked || uncertain || inFlight.current) return
    if (!captured || captured.operationId !== requestedCapturedOperationId) { onRequestedCapturedHandled?.(); return }
    if (composingLocked) return
    setSheet(null)
    void selectCaptured().finally(() => { if (active.current) onRequestedCapturedHandled?.() })
  }, [requestedCapturedOperationId, captured?.operationId, visible, locked, uncertain, composingLocked])
  useEffect(() => {
    if (!requestedSource || !visible || composingLocked || inFlight.current) return
    setSheet(null)
    void run(async () => {
      const source = requestedSource
      if (selectedSources.length >= 4 && !selectedSources.some(row => row.resourceId === source.resourceId)) throw new Error('每次请求最多选择 4 份资料。')
      const entry = await client.resourceDetails(projectId, source.resourceId)
      if (!entry.permissions.includes('answer') || !entry.current) throw new Error('此资料未获 AI 使用权限或没有文件版本。')
      if (entry.current.id === source.versionId && entry.current.sha256 !== source.sha256) throw new Error('原资料版本校验值不匹配。')
      // Answer permission is independent of preview/download. Keep the fixed version;
      // the Server checks its exact identity and hash when accepting the request.
      if (active.current) setSelectedSources(rows => [...rows.filter(row => row.resourceId !== source.resourceId), { ...source, name: entry.resource.name }])
    }).finally(() => { if (active.current) onRequestedSourceHandled?.() })
  }, [requestedSource, visible, composingLocked])
  const chooseCapture = (source: NoteSourceSelection) => run(async () => {
    if (await client.pendingNote()) throw new Error('请先在魔法笔记核对原保存。')
    const list = await client.notes(projectId)
    if (active.current) { setCapture(source); setNoteRows(list); open('capture') }
  })
  const copyText = async (value: string, success: string) => {
    try { await Clipboard.setString(value); if (active.current) setMessage(success) }
    catch { if (active.current) setMessage('复制失败，请手动选择文字复制。') }
  }
  const captureTo = (row: ServerNote) => run(async () => {
    if (!capture || capture.conversationId !== detail?.id) return
    if (await client.pendingNote()) throw new Error('请先在魔法笔记核对原保存。')
    const result = await client.saveNote({ kind: 'capture', projectId, noteId: row.id, entryId: Crypto.randomUUID(), revision: row.revision, source: capture })
    const links = await client.noteLinks(capture.conversationId)
    if (active.current) { setCapture(null); setNoteRows([]); setNoteLinks(links); setSheet(null); setMessage('已保存到「' + result.title + '」。') }
  })
  const openWorkspace = () => run(async () => {
    const conversation = await ensureConversation('新会话')
    if (active.current && selected.current === conversation.id) { setWorkspaceOpened(true); open('workspace') }
  })
  const openLinks = () => run(async () => {
    if (!detail) return
    const links = await client.noteLinks(detail.id)
    if (active.current) { setNoteLinks(links); open('links') }
  })
  const taskAction = (task: ServerTask, action: 'cancel' | 'accept' | 'read') => run(async () => {
    if (!detail) return
    if (action === 'read') {
      const artifact = task.artifact
      if (!artifact) return
      const bytes = await client.resourceBytes(projectId, artifact.resourceId, { id: artifact.versionId, filename: artifact.filename, size: artifact.size, sha256: artifact.sha256, createdAt: '' }, nativeMaterialFiles.digest)
      if (active.current) { setReader({ title: artifact.filename, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }); open('reader') }
      return
    }
    try {
      if (action === 'cancel') await client.cancelTask(detail.id, task.id, projectId)
      else await client.acceptTaskArtifact(detail.id, task.id, projectId, task.requestId)
      await loadDetail(detail.id)
    } catch (error) { if (active.current) setDetail(null); throw error }
  }, false, true)

  const taskCard = (task: ServerTask) => detail && <TaskPanel key={task.id} task={task} detail={detail} disabled={locked} running={!!running} uncertain={!!uncertain} canReceiveArtifact={catalog !== null && catalog.canReceiveTaskArtifact !== false} onCancel={() => taskAction(task, 'cancel')} onContinue={text => send({ taskId: task.id, text })} onAccept={() => taskAction(task, 'accept')} onReadArtifact={() => taskAction(task, 'read')}/>
  const optimistic = submitted && !detail?.turns.some(turn => turn.requestId === submitted.requestId)
  const notice = message || (uncertain ? '原操作结果未确认，请核对后继续。' : !catalog?.defaultModel && catalog ? modelIssueLabel(catalog.modelIssue) : busy && !detail ? '正在连接组织助手…' : '')
  const goLatest = () => { followLatest.current = true; setAtEnd(true); scroll.current?.scrollToEnd({ animated: true }) }
  const sheetTitles: Record<Sheet, string> = { history: '历史会话', actions: '会话操作', attachments: '添加材料', models: '选择模型', notes: '选择笔记', workspace: '远程工作区', capture: '保存到笔记', links: '会话笔记引用', reader: reader?.title ?? '原文' }

  return <TaskReplyDraftContext.Provider value={draftState.taskReplies}><View style={styles.panel}>
    <View style={styles.panel} importantForAccessibility={sheet ? 'no-hide-descendants' : 'auto'} accessibilityElementsHidden={sheet !== null}>
    <View style={styles.header}>
      <Action label="历史会话" icon="☰" disabled={locked} onPress={() => open('history')}/>
      <View style={styles.headerTitle}>
        <Text style={styles.title} numberOfLines={1}>{detail?.title ?? (uncertain ? '待核对会话' : '新对话')}</Text>
        <Text style={styles.caption} numberOfLines={1}>{scopeName}</Text>
      </View>
      {visibleAttention.length > 0 && <Action label={`需关注的任务 ${visibleAttention.length}`} icon={`任务 ${visibleAttention.length}`} disabled={locked} onPress={() => open('history')}/>}
      <Action label="会话操作" icon="…" disabled={locked} onPress={() => open('actions')}/>
    </View>

    <ScrollView key={detail?.id ?? 'new'} style={styles.scroll} contentContainerStyle={styles.transcript} ref={scroll} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" nestedScrollEnabled
      onScroll={event => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
        const nearEnd = contentSize.height - layoutMeasurement.height - contentOffset.y < 100
        followLatest.current = nearEnd; setAtEnd(nearEnd)
      }} scrollEventThrottle={32}
      onContentSizeChange={() => { if (followLatest.current) scroll.current?.scrollToEnd({ animated: false }) }}>
      {(!detail || (!detail.turns.length && !detail.workspaceReads?.length && !detail.tasks?.length)) && !optimistic && <View style={styles.welcome}>
        <View style={styles.welcomeHeading}>
          <Text style={styles.welcomeMark}>G</Text>
          <Text style={styles.welcomeTitle}>{busy ? '正在连接助手' : '今天一起做些什么？'}</Text>
        </View>
        <Text style={styles.welcomeText}>{scopeName} · 组织助手</Text>
        <Text style={styles.caption}>提问、阅读资料、整理思路。输入消息即可开始。</Text>
      </View>}
      {detail?.turns.map(turn => <View key={turn.requestId} style={styles.turn}>
        <ConversationTurn turn={turn} catalog={catalog} disabled={locked} onCapture={part => void chooseCapture({ conversationId: detail.id, requestId: turn.requestId, part })} onEditPrompt={prompt => { updateDraft({ ...draft, prompt, asTask: false, taskTitle: '' }); setSheet(null); setMessage('已将提示放入输入框，可修改后重新发送。') }} onCopy={copyText}/>
        {detail.tasks?.filter(task => task.requestId === turn.requestId).map(taskCard)}
      </View>)}
      {detail?.tasks?.filter(task => !detail.turns.some(turn => turn.requestId === task.requestId)).map(taskCard)}
      {detail?.workspaceReads?.map(read => <WorkspaceReadCard key={read.requestId} read={read}/>)}
      {optimistic && <View style={styles.turn}>
        <View style={styles.userBubble}><Text selectable style={styles.body}>{submitted.prompt}</Text></View>
        <Text accessibilityLiveRegion="polite" style={styles.caption}>{uncertain && !busy ? '原请求结果待核对' : '正在提交…'}</Text>
      </View>}
    </ScrollView>
    {!atEnd && <Pressable accessibilityRole="button" accessibilityLabel="跳到最新消息" onPress={goLatest} style={styles.latestFloat}><Text style={styles.latestFloatText}>↓ 新消息</Text></Pressable>}
    <View style={styles.composerArea}>
      {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice} numberOfLines={4}>{notice}</Text>}
      {uncertain ? <Action label="核对原请求状态" primary disabled={locked} onPress={() => void recover()}/>
        : selected.current && !detail && !busy ? <Action label="刷新原会话" disabled={locked} onPress={() => void refresh()}/>
        : !catalog?.defaultModel && !busy ? <Action label="重新读取组织助手状态" disabled={locked} onPress={() => void refresh()}/> : null}
      {draft.asTask && <View style={styles.modeRow}>
        <TextInput accessibilityLabel="任务名称" placeholder="文稿任务名称（可选）" placeholderTextColor="#69746E" value={draft.taskTitle} maxLength={120} editable={!composingLocked} onChangeText={taskTitle => updateDraft({ ...draft, taskTitle })} style={[styles.input, styles.flex]}/>
        <Action label="退出委托任务" icon="×" disabled={composingLocked} onPress={() => updateDraft({ ...draft, asTask: false, taskTitle: '' })}/>
      </View>}
      {captured && !attachmentCount && !draft.asTask && <Action label={`添加现场材料 ${captured.filename}`} icon={`＋ ${captured.filename}`} disabled={composingLocked} onPress={() => open('attachments')}/>}
      <View style={styles.composer}>
        {attachmentCount > 0 && <Pressable accessibilityRole="button" accessibilityLabel={`查看已选材料 ${attachmentCount}`} style={styles.attachmentSummary} onPress={() => open('attachments')}><Text style={styles.accent}>已选 {attachmentCount} 项材料 · 查看或移除</Text></Pressable>}
        <TextInput accessibilityLabel="向组织助手提问" multiline value={submitted && !submitted.continuation ? '' : draft.prompt} maxLength={8000} editable={!composingLocked} onChangeText={prompt => updateDraft({ ...draft, prompt })} placeholder={draft.asTask ? '描述需要委托的文稿任务' : '给组织助手发消息…'} placeholderTextColor="#69746E" style={styles.prompt}/>
        <View style={styles.composerTools}>
           <Action label="添加材料" icon="＋" disabled={composingLocked} onPress={() => open('attachments')}/>
          <Pressable accessibilityRole="button" accessibilityLabel="选择模型" disabled={locked || !!running || !!uncertain} style={styles.modelChoice} onPress={() => open('models')}><Text style={styles.modelChoiceText} numberOfLines={1}>模型 · {model ? modelName ?? '所选模型' : '自动选择'}⌄</Text></Pressable>
          {running ? <Action label="取消当前请求" icon="■ 停止" disabled={locked || !!uncertain} onPress={() => void run(async () => { await client.cancelConversationRequest(detail!.id, running.requestId); await loadDetail(detail!.id) }, true)}/>
            : <Action label={draft.asTask ? '确认委托 Server 文稿任务' : '发送给组织助手'} icon={draft.asTask ? '委托 ↑' : '↑'} primary disabled={composingLocked || !draft.prompt.trim() || (draft.asTask && catalog?.canReceiveTaskArtifact === false)} onPress={() => void send()}/>}
        </View>
      </View>
    </View>
    </View>

    <View style={[styles.sheet, !sheet && styles.hidden]} importantForAccessibility={sheet ? 'auto' : 'no-hide-descendants'} accessibilityViewIsModal={sheet !== null}>
        <View style={styles.sheetHeader}><Text style={[styles.heading, styles.flex]} numberOfLines={1}>{sheet ? sheetTitles[sheet] : ''}</Text><Action label="关闭" icon="×" onPress={() => setSheet(null)}/></View>
        {!!message && <Text accessibilityLiveRegion="polite" style={styles.notice}>{message}</Text>}
        <ScrollView style={styles.scroll} contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
           {sheet === 'history' && <>
             <Action label="新建共享会话" icon="＋ 新对话" primary disabled={locked || !!uncertain} onPress={newChat}/>
             {visibleAttention.length > 0 && <><Text style={styles.heading}>需关注的任务</Text>{visibleAttention.map(task => <Action key={task.id} label={`${task.title} · ${taskStatusLabels[task.status]} · ${task.conversationTitle}`} disabled={locked || !!uncertain} onPress={() => void choose(task.conversationId)}/>)}</>}
            <Text style={styles.heading}>当前空间的对话</Text>
            {!conversations.length && <Text style={styles.caption}>发送第一条消息后，对话会保存在这里。</Text>}
            {conversations.map(row => <Action key={row.id} label={row.title} icon={row.title + (detail?.id === row.id ? '  ✓' : '')} selected={detail?.id === row.id} disabled={locked || !!uncertain} onPress={() => void choose(row.id)}/>)}
          </>}
           {sheet === 'actions' && <>
             <Action label="新建共享会话" icon="＋ 新对话" primary disabled={locked || !!uncertain} onPress={newChat}/>
             <Disclosure label="更多工作工具">
               <View style={styles.advancedActions}>
                 <Text style={styles.caption}>需要时再使用这些工作能力，不会影响普通对话。</Text>
                 <Action label="读取本会话的笔记引用" disabled={locked || !detail} onPress={() => void openLinks()}/>
                 <Action label="选择魔法笔记" icon="笔记" disabled={composingLocked || selectedNotes.length >= 4} onPress={() => void run(async () => { const rows = await client.notes(projectId); if (active.current) { setAvailableNotes(rows); setOpenedNote(null); open('notes') } })}/>
                 <Action label="远程工作区" icon="工作区" disabled={locked || !!running || !!uncertain || (!!selected.current && !detail)} onPress={() => void openWorkspace()}/>
                 <Action label="委托文稿任务" icon="任务" disabled={composingLocked || catalog?.canReceiveTaskArtifact === false} onPress={() => { updateDraft({ ...draft, asTask: true }); setSheet(null) }}/>
               </View>
             </Disclosure>
           </>}
           {sheet === 'models' && <CapabilityPanel catalog={catalog} model={model} disabled={locked || !!running || !!uncertain} onChoose={chooseModel} showCapabilities={false}/>}
           {sheet === 'attachments' && <>
             <Text style={styles.caption}>仅选取的材料会随本次请求使用。移除不会删除原文件或笔记。</Text>
            {selectedSources.map(ref => <Selection key={ref.resourceId} title={ref.name} detail={ref.filename} disabled={composingLocked} onRemove={() => setSelectedSources(rows => rows.filter(row => row.resourceId !== ref.resourceId))}/>) }
            {selectedNotes.map(ref => <Selection key={ref.entryId} title={ref.title} detail={ref.preview} disabled={composingLocked} onRemove={() => setSelectedNotes(rows => rows.filter(row => row.entryId !== ref.entryId))}/>) }
            {materials.map(ref => <Selection key={ref.id} title={ref.name} detail={`当次文字材料 · ${ref.size} B\n${ref.text.slice(0, 200)}`} disabled={composingLocked} onRemove={() => setMaterials(rows => rows.filter(row => row.id !== ref.id))}/>) }
             {!fileDrawerOpen && <>
               <Action label="拍照" icon="拍照" disabled={composingLocked || !onTakePhoto} onPress={() => { setSheet(null); onTakePhoto?.() }}/>
               <Action label="文件" icon="文件" disabled={composingLocked} onPress={() => void openFileDrawer()}/>
             </>}
             {fileDrawerOpen && <>
               <Action label="返回添加材料" onPress={() => setFileDrawerOpen(false)}/>
               <Text style={styles.heading}>文件</Text>
               <Text style={styles.caption}>可以从本机选择文件，也可以直接使用当前空间的组织资料。</Text>
               <Action label="本机文件" icon="文件" disabled={composingLocked || !onPickLocalFile} onPress={() => { setSheet(null); setFileDrawerOpen(false); onPickLocalFile?.() }}/>
               <Action label="上传文件到当前空间" icon="上传" disabled={composingLocked || !canReceive} onPress={() => void uploadFile()}/>
               {!canReceive && <Text style={styles.caption}>当前空间未授权接收新文件。</Text>}
               <Text style={styles.heading}>组织资料</Text>
               {!sourceRows?.length && <Text style={styles.caption}>当前空间暂无可用资料。</Text>}
               {sourceRows?.map(row => <Action key={row.id} label={row.name} selected={selectedSources.some(ref => ref.resourceId === row.id)} disabled={composingLocked || selectedSources.length >= 4} onPress={() => void selectSource(row)}/>) }
             </>}
             {captured && <Action label={`仅将现场材料 ${captured.filename} 用于本次请求`} disabled={composingLocked || !captured.mimeType.startsWith('text/') || materials.length >= 8 || materials.some(row => row.id === captured.sourceId)} onPress={() => void selectCaptured()}/>}
             {captured && !captured.mimeType.startsWith('text/') && <Text style={styles.notice}>当前请求仅支持 UTF-8 文字材料。其他现场材料可在收集入口保存到资料或笔记。</Text>}
           </>}
          {sheet === 'notes' && <>
             <Action label="返回会话操作" onPress={() => open('actions')}/>
            {!availableNotes?.length && <Text style={styles.caption}>当前空间暂无笔记。</Text>}
            {openedNote ? <>
              <Action label="选择其他笔记" onPress={() => setOpenedNote(null)}/><Text style={styles.heading}>{openedNote.title}</Text>
              {openedNote.entries.map(entry => <Action key={entry.id} label={entry.plainText.slice(0, 200)} disabled={composingLocked || selectedNotes.length >= 4 || selectedNotes.some(ref => ref.entryId === entry.id)} onPress={() => {
                setSelectedNotes(rows => [...rows, { noteId: openedNote.id, entryId: entry.id, revision: entry.revision, title: openedNote.title, preview: entry.plainText.slice(0, 100) }]); open('attachments')
              }}/>) }
            </> : availableNotes?.map(row => <Action key={row.id} label={row.title} disabled={composingLocked} onPress={() => void run(async () => { const value = await client.note(projectId, row.id); if (active.current) setOpenedNote(value) })}/>)}
          </>}
          {workspaceOpened && detail && <View style={sheet === 'workspace' ? undefined : styles.hidden}><ServerWorkspacePanel key={detail.id} projectId={projectId} conversationId={detail.id} disabled={disabled || busy || !!running || !!uncertain} onBusyChange={value => { workspaceInFlight.current = value; setWorkspaceBusy(value) }} onRead={() => loadDetail(detail.id)}/></View>}
          {sheet === 'capture' && <>
            <Text style={styles.caption}>保存{capture?.part === 'answer' ? '回答' : '提问'}到当前空间的笔记。会话摘录仅本人可见。</Text>
            {!noteRows.length && <Text style={styles.caption}>请先在此空间新建魔法笔记。</Text>}
            {noteRows.map(row => <Action key={row.id} label={row.title} disabled={locked} onPress={() => void captureTo(row)}/>)}
          </>}
          {sheet === 'links' && <>
            {!noteLinks.length && <Text style={styles.caption}>当前会话暂无笔记引用。</Text>}
            {noteLinks.filter(link => link.source.conversationId === detail?.id).map(link => <Action key={link.entryId} label={`${link.title} · ${link.source.part === 'answer' ? '回答' : '提问'}`} disabled={locked} onPress={() => void run(async () => {
              const value = await client.note(projectId, link.noteId), entry = value.entries.find(row => row.id === link.entryId)
              if (!entry) throw new Error('原笔记记录不可访问。')
              if (active.current) { setReader({ title: value.title, text: entry.plainText }); open('reader') }
            })}/>)}
          </>}
          {sheet === 'reader' && reader && <Text selectable style={styles.body}>{reader.text}</Text>}
        </ScrollView>
    </View>
  </View></TaskReplyDraftContext.Provider>
}

function ConversationTurn({ turn, catalog, disabled, onCapture, onEditPrompt, onCopy }: { turn: ServerConversationDetail['turns'][number]; catalog: ServerAssistantCatalog | null; disabled: boolean; onCapture: (part: 'prompt' | 'answer') => void; onEditPrompt: (prompt: string) => void; onCopy: (value: string, success: string) => Promise<void> }) {
  const result = turn.result
  const hasRefs = !!(turn.materials?.length || turn.selectedNotes?.length || turn.selectedSources?.length)
  return <>
    <View style={styles.userBubble}>
      <Text selectable style={styles.body}>{turn.prompt}</Text>
      {hasRefs && <Text style={styles.caption}>{[turn.selectedSources?.length ? `${turn.selectedSources.length} 份资料` : '', turn.selectedNotes?.length ? `${turn.selectedNotes.length} 条笔记` : '', turn.materials?.length ? turn.materials.map(ref => ref.name).join('、') : ''].filter(Boolean).join(' · ')}</Text>}
      <View style={styles.messageActions}>
        <Action label="修改提示" icon="编辑" disabled={disabled || turn.state === 'running'} onPress={() => onEditPrompt(turn.prompt)}/>
        <Action label="复制提示" icon="复制" disabled={disabled} onPress={() => void onCopy(turn.prompt, '提示已复制。')}/>
      </View>
    </View>
    <View style={styles.answer}>
      <Text style={styles.assistantLabel}>GoodBuddy</Text>
      {turn.state !== 'completed' && <Text accessibilityLiveRegion="polite" style={turn.state === 'running' ? styles.caption : styles.notice}>{states[turn.state]}</Text>}
      {turn.state === 'running' && !!turn.preview && <Text selectable style={styles.body}>{turn.preview}</Text>}
      {!!turn.error && <Text selectable style={styles.notice}>{turn.error}</Text>}
      {result && <>
        <MarkdownAnswer source={result.answer} complete={turn.state === 'completed'}/>
        <View style={styles.messageActions}>
          <Action label="复制回答" icon="复制" disabled={disabled} onPress={() => void onCopy(result.answer, '回答已复制。')}/>
          <Action label="保存回答到笔记" icon="存笔记" disabled={disabled} onPress={() => onCapture('answer')}/>
        </View>
        {result.sources.length > 0 && <View style={styles.sourceList}>
          <Text style={styles.assistantLabel}>来源</Text>
          {result.sources.map(source => <Text key={source.id + source.versionId} selectable style={styles.caption}>{source.name} · {source.filename}</Text>)}
        </View>}
        {!!result.skillRefs?.length && <Text style={styles.caption}>使用 Skill · {result.skillRefs.map(skill => `${skill.name} ${skill.version}`).join('、')}</Text>}
        {!!result.noteRefs?.length && <Text style={styles.caption}>使用笔记 · {result.noteRefs.length} 条</Text>}
        {!!result.materialRefs?.length && <Text style={styles.caption}>使用当次材料 · {result.materialRefs.map(ref => ref.name).join('、')}</Text>}
        {result.activity.map((item, index) => <Text key={index} style={styles.caption}>{grantedToolLabel(item.name, catalog?.tools.find(tool => tool.name === item.name)?.label)} · {activityLabels[item.status]}</Text>)}
      </>}
       <Disclosure label="消息操作与详情">
        <Text selectable style={styles.caption}>请求 ID · {turn.requestId}</Text>
        {result && <Text selectable style={styles.caption}>模型 · {result.model}{'\n'}Gateway 请求 · {result.requestIds.join('、')}</Text>}
        {turn.materials?.map(ref => <Text key={ref.id} selectable style={styles.caption}>当次材料 · {ref.name} · {ref.size} B · {ref.sha256}</Text>)}
        {turn.selectedNotes?.map(ref => <Text key={ref.entryId} selectable style={styles.caption}>笔记记录 · {ref.entryId} · revision {ref.revision}</Text>)}
        {turn.selectedSources?.map(ref => <Text key={ref.resourceId} selectable style={styles.caption}>资料版本 · {ref.versionId} · {ref.sha256}</Text>)}
        {result?.sources.map(source => <Text key={source.id + source.versionId} selectable style={styles.caption}>{source.name} · {source.versionId} · {source.sha256 ?? ''}</Text>)}
        {result?.skillRefs?.map(skill => <Text key={skill.versionId} selectable style={styles.caption}>{skill.name} · {skill.versionId}</Text>)}
        {result?.noteRefs?.map(ref => <Text key={ref.entryId} selectable style={styles.caption}>实际笔记记录 · {ref.entryId} · revision {ref.revision}</Text>)}
        {result?.activity.map((item, index) => <Text key={index} selectable style={styles.caption}>{item.name} · {activityLabels[item.status]}</Text>)}
      </Disclosure>
    </View>
  </>
}

function WorkspaceReadCard({ read }: { read: NonNullable<ServerConversationDetail['workspaceReads']>[number] }) {
  return <View style={styles.sourceList}>
    <Text style={styles.assistantLabel}>工作区已读取 · {read.workspace.name}</Text>
    <Text selectable style={styles.body}>{read.relativePath}</Text>
    <Disclosure label="查看原文件内容"><Text selectable style={styles.body}>{read.content}</Text></Disclosure>
    <Disclosure label="读取证据"><Text selectable style={styles.caption}>{read.size} B · {read.digest}{'\n'}请求 ID · {read.requestId}</Text></Disclosure>
  </View>
}

function Action({ label, icon, disabled, primary, selected, onPress }: { label: string; icon?: string; disabled?: boolean; primary?: boolean; selected?: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled, ...(selected !== undefined ? { selected } : {}) }} disabled={disabled} onPress={onPress} style={[styles.action, primary && styles.primary, selected && styles.selected, disabled && styles.disabled]}>
    <Text style={[styles.actionText, primary && styles.primaryText, icon === '+' || icon === '＋' || icon === '↑' || icon === '×' ? styles.symbol : undefined]}>{icon ?? label}</Text>
  </Pressable>
}
function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  return <View style={styles.disclosure}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={label} style={styles.detailToggle} onPress={() => setExpanded(!expanded)}><Text style={styles.caption}>{expanded ? '⌄' : '›'} {label}</Text></Pressable>
    {expanded && <View style={styles.disclosureContent}>{children}</View>}
  </View>
}
function Selection({ title, detail, disabled, onRemove }: { title: string; detail: string; disabled: boolean; onRemove: () => void }) {
  return <View style={styles.selection}><View style={styles.flex}><Text style={styles.actionText}>{title}</Text><Text selectable style={styles.caption}>{detail}</Text></View><Action label={`移除 ${title}`} icon="×" disabled={disabled} onPress={onRemove}/></View>
}

const styles = StyleSheet.create({
  panel: { flex: 1, minHeight: 0, backgroundColor: '#F7F7F5' },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 4, gap: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#DFE3DE' },
  headerTitle: { flex: 1, minWidth: 0, paddingHorizontal: 6, gap: 2 },
  title: { fontSize: 16, fontWeight: '700', color: '#202522' },
  heading: { fontSize: 20, fontWeight: '700', color: '#202522' },
  caption: { fontSize: 13, lineHeight: 19, color: '#59665E' },
  body: { fontSize: 16, lineHeight: 24, color: '#202522' },
  assistantLabel: { fontSize: 14, fontWeight: '600', color: '#16695A' },
  accent: { fontSize: 14, color: '#16695A', fontWeight: '600' },
  scroll: { flex: 1, minHeight: 0 },
  transcript: { flexGrow: 1, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 16, gap: 24, width: '100%', maxWidth: 780, alignSelf: 'center' },
  welcome: { alignItems: 'center', gap: 8, paddingVertical: 8 },
  welcomeHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  welcomeMark: { fontSize: 24, fontWeight: '700', color: '#16695A', backgroundColor: '#E2EEE8', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 12, overflow: 'hidden' },
  welcomeTitle: { flexShrink: 1, fontSize: 22, color: '#202522', fontWeight: '700', textAlign: 'center' },
  welcomeText: { fontSize: 16, color: '#59665E', textAlign: 'center' },
  turn: { gap: 12 },
  userBubble: { alignSelf: 'flex-end', maxWidth: '90%', backgroundColor: '#E3EBE5', borderRadius: 18, borderBottomRightRadius: 5, padding: 14, gap: 6 },
  answer: { gap: 8, paddingRight: 4 },
  sourceList: { gap: 6, backgroundColor: '#FFFFFF', borderWidth: StyleSheet.hairlineWidth, borderColor: '#DFE3DE', borderRadius: 12, padding: 12 },
  messageActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  disclosure: { gap: 4 },
  detailToggle: { minHeight: 48, justifyContent: 'center' },
  disclosureContent: { gap: 5, padding: 8, backgroundColor: '#E9ECE8', borderRadius: 8 },
  advancedActions: { gap: 6 },
  composerArea: { paddingHorizontal: 12, paddingVertical: 8, gap: 6, backgroundColor: '#F7F7F5', width: '100%', maxWidth: 780, alignSelf: 'center' },
  latestFloat: { position: 'absolute', right: 24, bottom: 150, zIndex: 5, minHeight: 44, paddingHorizontal: 14, borderRadius: 22, backgroundColor: '#16695A', justifyContent: 'center', alignItems: 'center', shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 8, elevation: 3 },
  latestFloatText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  composer: { gap: 4, padding: 6, borderWidth: 1, borderColor: '#CCD4CE', borderRadius: 22, backgroundColor: '#FFFFFF' },
  prompt: { minHeight: 52, maxHeight: 152, paddingHorizontal: 12, paddingVertical: 10, color: '#202522', fontSize: 16, lineHeight: 23, textAlignVertical: 'top' },
  input: { minHeight: 48, paddingHorizontal: 12, borderWidth: 1, borderColor: '#CCD4CE', borderRadius: 10, color: '#202522', fontSize: 16, backgroundColor: '#FFFFFF' },
  modeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  composerTools: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  modelChoice: { flex: 1, minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 12, backgroundColor: '#E2EEE8', borderWidth: 1, borderColor: '#BFD8CB' },
  modelChoiceText: { color: '#16695A', fontSize: 14, fontWeight: '700' },
  attachmentSummary: { minHeight: 48, paddingHorizontal: 10, justifyContent: 'center' },
  notice: { fontSize: 14, lineHeight: 20, color: '#875A28' },
  action: { minHeight: 48, minWidth: 48, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, backgroundColor: '#E9ECE8', justifyContent: 'center', alignItems: 'center' },
  actionText: { color: '#202522', fontSize: 15, fontWeight: '500' },
  symbol: { fontSize: 24, lineHeight: 28, fontWeight: '600' },
  primary: { backgroundColor: '#16695A' },
  primaryText: { color: '#FFFFFF', fontWeight: '700' },
  selected: { borderWidth: 1, borderColor: '#16695A', backgroundColor: '#E2EEE8' },
  disabled: { opacity: 0.45 },
  flex: { flex: 1, minWidth: 0 },
  sheet: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, backgroundColor: '#F7F7F5', zIndex: 2 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#DFE3DE' },
  sheetContent: { padding: 16, gap: 10 },
  selection: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, borderRadius: 12, backgroundColor: '#FFFFFF' },
  hidden: { display: 'none' }
})
