import { useEffect, useRef, useState } from 'react'
import * as Crypto from 'expo-crypto'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import type { CapturedMaterial } from './CapturedMaterialPanel'
import { ServerWorkspacePanel } from './ServerWorkspacePanel'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { nativeServerConnection as client } from './native-connection'
import { ServerConnectionError, type ServerConversation, type ServerConversationDetail, type ServerAssistantCatalog, type SelectedServerSource, type ServerResource, type ServerNote, type NoteSourceSelection, type NoteLink, type SelectedServerNote, type ServerNoteDetail, type CurrentRequestMaterial, type TaskAttention } from './connection'

const issueLabels: Record<string, string> = {
  NO_GATEWAY_CONFIG: '管理员尚未分配模型。', NO_AVAILABLE_MODEL: '当前没有可用模型。',
  DEVICE_KEY_NOT_ACTIVE: '设备模型权限已暂停或失效。', DEVICE_KEY_REVOKED: '设备模型权限已撤销。'
}
const toolLabels: Record<string, string> = { list_sources: '查找资料', read_source: '读取资料', load_skill: '加载 Skill' }
const activityLabels = { completed: '已完成', denied: '未获授权', failed: '失败' }
const states = { running: 'Server 正在处理…', completed: '已收到回答', failed: '请求失败', cancelled: '已取消', unknown: '原请求结果未确认' }

export function AssistantPanel({ projectId, scopeName, disabled, captured, onCapturedDone }: { projectId: string | null; scopeName: string; disabled: boolean; captured?:CapturedMaterial|null;onCapturedDone?:()=>void }) {
  const [catalog, setCatalog] = useState<ServerAssistantCatalog | null>(null)
  const [conversations, setConversations] = useState<ServerConversation[]>([])
  const [detail, setDetail] = useState<ServerConversationDetail | null>(null)
  const [model, setModel] = useState<string | undefined>()
  const [prompt, setPrompt] = useState('')
  const [taskTitle,setTaskTitle]=useState('')
  const [supplement,setSupplement]=useState<{taskId:string;text:string}|null>(null)
  const [attention,setAttention]=useState<TaskAttention[]>([])
  const [sourceRows, setSourceRows] = useState<ServerResource[] | null>(null)
  const [selectedSources, setSelectedSources] = useState<(SelectedServerSource & {name:string; filename:string})[]>([])
  const [materials,setMaterials] = useState<CurrentRequestMaterial[]>([])
  const [selectedNotes,setSelectedNotes] = useState<(SelectedServerNote & {title:string;preview:string})[]>([])
  const [availableNotes,setAvailableNotes] = useState<ServerNote[] | null>(null)
  const [openedNote,setOpenedNote] = useState<ServerNoteDetail | null>(null)
  const [capture, setCapture] = useState<NoteSourceSelection | null>(null)
  const [noteRows, setNoteRows] = useState<ServerNote[]>([])
  const [noteLinks, setNoteLinks] = useState<NoteLink[]>([])
  const [title, setTitle] = useState('')
  const [message, setMessage] = useState('正在读取已授权能力…')
  const [busy, setBusy] = useState(true)
  const [uncertain, setUncertain] = useState<{ id: string; requestId?: string } | null>(null)
  const active = useRef(true)
  const inFlight = useRef(false)
  const selected = useRef<string | null>(null)
  const describe = (error: unknown) => error instanceof Error ? error.message : 'Server 助手暂不可用。'
  const running = detail?.turns.find(turn => turn.state === 'running')
  const visibleAttention = detail ? [
    ...attention.filter(task => task.conversationId !== detail.id),
    ...(detail.tasks ?? [])
      .filter(task => ['running', 'waiting_user', 'waiting_approval', 'failed', 'interrupted'].includes(task.status))
      .map(task => ({ ...task, artifact: undefined, conversationTitle: detail.title }))
  ] : attention
  const loadDetail = async (id: string) => {
    const next = await client.conversation(id, projectId)
    if (active.current && selected.current === id) { setDetail(value => value && value.id === id && value.revision > next.revision ? value : next); setMessage(next.turns.length ? states[next.turns.at(-1)!.state] : '会话已就绪') }
    return next
  }
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true)
    try { await action() }
    catch (error) { if (active.current) { setMessage(describe(error)); setDetail(null); setCapture(null) } }
    finally { inFlight.current = false; if (active.current) setBusy(false) }
  }
  const refresh = () => run(async () => {
    const [next, rows, pending, preferred, tasks] = await Promise.all([client.assistantCatalog(projectId), client.conversations(projectId), client.pendingConversation(projectId), client.preferredModel(), client.attentionTasks(projectId)])
    if (!active.current) return
    setCatalog(next); setConversations(rows); setAttention(tasks)
    setModel(next.models.some(option => option.alias === preferred && option.available) ? preferred : undefined)
    setMessage(next.defaultModel ? '已准备好' : issueLabels[next.modelIssue ?? ''] ?? '当前没有可用模型。')
    const id = pending?.id ?? selected.current ?? rows[0]?.id
    setUncertain(pending ?? null)
    if (id) {
      selected.current = id
      const current = await loadDetail(id)
      if (pending && (!pending.requestId || current.turns.some(turn => turn.requestId === pending.requestId))) { await client.clearPendingConversation(id, pending.requestId); setUncertain(null) }
    }
  })
  useEffect(() => {
    active.current = true; void refresh()
    return () => { active.current = false }
  }, [])
  useEffect(() => {
    if (!running || !detail) return
    const id = detail.id
    let stopped = false, pending = false
    const timer = setInterval(() => {
      if (stopped || pending || inFlight.current || selected.current !== id) return
      pending = true
      void loadDetail(id).catch(error => { if (!stopped && active.current) { setMessage(describe(error)); setDetail(null); setCapture(null) } }).finally(() => { pending = false })
    }, 750)
    return () => { stopped = true; clearInterval(timer) }
  }, [running?.requestId, detail?.id])

  const chooseModel = async (choice: string | undefined) => {
    if (inFlight.current) return
    await run(async () => {
      await client.setPreferredModel(projectId, choice)
      if (active.current) setModel(choice)
    })
  }
  const choose = (id: string) => run(async () => { if (uncertain) return; setAttention(visibleAttention); setSupplement(null); selected.current = id; setDetail(null); setCapture(null); setNoteLinks([]); setUncertain(null); setSupplement(null); setPrompt(''); setTaskTitle(''); setSelectedSources([]); setSourceRows(null); setSelectedNotes([]); setAvailableNotes(null); setOpenedNote(null); setMaterials([]); await loadDetail(id) })
  const create = () => run(async () => {
    setAttention(visibleAttention); setSupplement(null)
    const id = Crypto.randomUUID()
    selected.current = id; setUncertain({ id }); setDetail(null); setCapture(null); setNoteLinks([])
    await client.rememberConversation(projectId, id)
    let row: ServerConversation
    try { row = await client.createConversation(id, projectId, title.trim() || '新会话') }
    catch (error) { if (error instanceof ServerConnectionError && error.status > 0 && error.status < 500) { await client.clearPendingConversation(id); setUncertain(null); selected.current = null } throw error }
    await client.clearPendingConversation(id)
    if (!active.current) return
    setUncertain(null); setTitle(''); setPrompt(''); setTaskTitle(''); setSelectedSources([]); setSourceRows(null); setSelectedNotes([]); setAvailableNotes(null); setOpenedNote(null); setMaterials([]); setConversations(rows => [row, ...rows]); await loadDetail(id)
  })
  const send = (asTask=false, continuationId?:string) => run(async () => {
    const text=continuationId ? supplement?.taskId===continuationId ? supplement.text.trim() : '' : prompt.trim()
    if (!detail || running || uncertain || !text || ((asTask||continuationId)&&catalog?.canReceiveTaskArtifact===false)) return
    const requestId = Crypto.randomUUID(), id = detail.id
    const existing=detail.tasks?.find(task=>task.id===continuationId)
    const previous=existing&&detail.turns.find(turn=>turn.requestId===existing.requestId)
    if(continuationId&&(!existing||!['waiting_user','waiting_approval'].includes(existing.status)||!previous?.result||previous.materials?.length))return
    const task=existing?{id:existing.id,title:existing.title,continue:true as const,...(previous?.result?.question?{questionId:previous.result.question.id}:{})}:asTask?{id:Crypto.randomUUID(),title:taskTitle.trim()}:undefined
    if(asTask&&!task?.title)return
    setUncertain({ id, requestId }); setMessage('正在提交请求…')
    await client.rememberConversation(projectId, id, requestId)
    try {
      await client.startConversationRequest(id, { requestId, revision: detail.revision, prompt: text, ...(previous ? {model:previous.model,selectedSources:previous.selectedSources,selectedNotes:previous.selectedNotes} : { ...(model ? { model } : {}), ...(selectedSources.length ? { selectedSources: selectedSources.map(({resourceId,versionId,sha256}) => ({resourceId,versionId,sha256})) } : {}), ...(selectedNotes.length ? {selectedNotes:selectedNotes.map(({noteId,entryId,revision})=>({noteId,entryId,revision}))} : {}),...(materials.length?{materials}:{}) }),...(task?{task}:{}) })
      await client.clearPendingConversation(id, requestId)
      if (!active.current) return
      if(existing)setSupplement(null)
      else {setPrompt(''); setTaskTitle(''); setSelectedSources([]); setSourceRows(null); setSelectedNotes([]); setAvailableNotes(null); setOpenedNote(null); setMaterials([])}
      setUncertain(null); await loadDetail(id)
    } catch (error) {
      if (error instanceof ServerConnectionError && error.status > 0 && error.status < 500) { await client.clearPendingConversation(id, requestId); setUncertain(null) }
      throw error
    }
  })
  const selectSource = (resource: ServerResource) => run(async () => {
    const entry = await client.resourceDetails(projectId,resource.id)
    if (!entry.permissions.includes('answer') || !entry.current) throw new Error('此资料未获 AI 使用权限或没有文件版本。')
    if (active.current) setSelectedSources(current => [...current.filter(ref => ref.resourceId !== resource.id), {resourceId:resource.id,versionId:entry.current!.id,sha256:entry.current!.sha256,name:entry.resource.name,filename:entry.current!.filename}].slice(0,4))
  })
  const pickMaterial=()=>run(async()=>{
    const result=await DocumentPicker.getDocumentAsync({multiple:false,copyToCacheDirectory:true,type:['text/*','application/octet-stream']})
    if(result.canceled)return
    const asset=result.assets[0],file=new File(asset.uri)
    if(!file.exists||!Number.isSafeInteger(file.size)||file.size<1||file.size>64_000)throw new Error('请选择不超过 64 KB 的 UTF-8 文字材料。')
    const bytes=await file.bytes(),text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
    if(!text.trim()||text.includes('\u0000')||bytes.length+materials.reduce((sum,row)=>sum+row.size,0)>64_000)throw new Error('文字不可读取或材料超过 64 KB。')
    const mimeType=asset.mimeType?.startsWith('text/')?asset.mimeType:'text/plain'
    if(!/^text\/[a-z0-9.+-]{1,80}$/i.test(mimeType))throw new Error('暂不支持所选文件类型。')
    const material={id:Crypto.randomUUID(),name:safeFileName(asset.name),mimeType,size:bytes.length,sha256:await nativeMaterialFiles.digest(bytes),source:'local-file' as const,scope:'current-request' as const,text}
    if(active.current)setMaterials(rows=>[...rows,material])
  })
  const selectCaptured=()=>run(async()=>{
    if(!captured||await client.capturedReceive())throw new Error('请先接续已确认的 Server 保存。')
    if(!captured.mimeType.startsWith('text/')||captured.bytes.length+materials.reduce((sum,row)=>sum+row.size,0)>64_000)throw new Error('当前仅支持合计不超过 64 KB 的当次文字材料。')
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(captured.bytes)
    if(!text.trim()||text.includes('\u0000')||await nativeMaterialFiles.digest(captured.bytes)!==captured.sha256)throw new Error('原材料不可读取或校验失败。')
    if(active.current){setMaterials(rows=>[...rows,{id:captured.sourceId,name:captured.filename,mimeType:captured.mimeType,size:captured.bytes.length,sha256:captured.sha256,text,source:'local-file',scope:'current-request'}]);onCapturedDone?.()}
  })
  const chooseCapture = (source: NoteSourceSelection) => run(async () => {
    if (await client.pendingNote()) throw new Error('请先在魔法笔记核对原保存。')
    const list = await client.notes(projectId)
    if (active.current) { setCapture(source); setNoteRows(list); setMessage(list.length ? '请选择同一空间的笔记。会话摘录仅本人可见。' : '请先在此空间新建魔法笔记。') }
  })
  const captureTo = (row: ServerNote) => run(async () => {
    if (!capture || capture.conversationId !== detail?.id) return
    if (await client.pendingNote()) throw new Error('请先在魔法笔记核对原保存。')
    const result = await client.saveNote({kind:'capture',projectId,noteId:row.id,entryId:Crypto.randomUUID(),revision:row.revision,source:capture})
    if (active.current) { setCapture(null);setNoteRows([]);setNoteLinks(await client.noteLinks(capture.conversationId));setMessage('已保存到 '+result.title+' · revision '+result.revision) }
  })
  const recover = () => run(async () => {
    if (!uncertain) return
    const id = uncertain.id
    const next = await loadDetail(id)
    if (uncertain.requestId && !next.turns.some(turn => turn.requestId === uncertain.requestId)) {
      setMessage('Server 尚未找到原请求，请继续核对。'); return
    }
    await client.clearPendingConversation(id, uncertain.requestId)
    setUncertain(null); setSupplement(null); setPrompt(''); setTaskTitle(''); setSelectedSources([]); setSourceRows(null); setSelectedNotes([]); setAvailableNotes(null); setOpenedNote(null); setMaterials([]); setConversations(await client.conversations(projectId))
  })
  return <View style={styles.panel}>
    <Text style={styles.title}>{scopeName} · 智能助手</Text>
    {detail && <ServerWorkspacePanel key={detail.id} projectId={projectId} conversationId={detail.id} disabled={disabled||busy||!!running||!!uncertain} onRead={()=>loadDetail(detail.id)}/>}

    <Text accessibilityLiveRegion="polite" style={styles.text}>{message}</Text>
    <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void refresh()}><Text>刷新会话及授权能力</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={disabled||busy||!!uncertain} style={styles.secondary} onPress={()=>void run(async()=>{const rows=await client.attentionTasks(projectId);if(active.current)setAttention(rows)})}><Text>查看需关注的任务</Text></Pressable>
    {visibleAttention.map(task=><Pressable accessibilityRole="button" key={task.id} disabled={disabled||busy||!!uncertain} style={styles.secondary} onPress={()=>void choose(task.conversationId)}><Text>{task.title} · {task.status} · {task.conversationTitle}</Text></Pressable>)}
    {conversations.map(row => <Pressable key={row.id} accessibilityRole="button" disabled={disabled || busy || !!uncertain} accessibilityState={{ selected: detail?.id === row.id }} style={styles.secondary} onPress={() => void choose(row.id)}><Text>{row.title}{detail?.id === row.id ? ' ✓' : ''}</Text></Pressable>)}
    <TextInput accessibilityLabel="新会话名称" value={title} onChangeText={setTitle} editable={!disabled && !busy} maxLength={120} placeholder="新会话名称（可选）" style={styles.input}/>
    <Pressable accessibilityRole="button" disabled={disabled || busy || !!uncertain} style={styles.secondary} onPress={() => void create()}><Text>新建共享会话</Text></Pressable>
    {uncertain && <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void recover()}><Text>核对原请求状态</Text></Pressable>}
    {detail && <>
      <Text style={styles.title}>{detail.title}</Text>
      {detail.turns.map(turn => <View key={turn.requestId} style={styles.result}>
        <Text selectable style={styles.text}>{turn.prompt}</Text>
        <Text style={styles.text}>{states[turn.state]}</Text>
        {turn.state === 'running' && !!turn.preview && <Text selectable style={styles.text}>{turn.preview}</Text>}
        {turn.materials?.map(ref=><Text key={ref.id} selectable style={styles.text}>当次材料 {ref.name} · {ref.size} B · {ref.sha256}</Text>)}
        {turn.selectedNotes?.map(ref=><Text key={ref.entryId} selectable style={styles.text}>请求笔记记录 {ref.entryId} · revision {ref.revision}</Text>)}
        {turn.selectedSources?.map(ref => <Text key={ref.resourceId} selectable style={styles.text}>请求资料版本 · {ref.versionId} · {ref.sha256}</Text>)}
        {turn.error && <Text style={styles.text}>{turn.error}</Text>}
        <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void chooseCapture({conversationId:detail.id,requestId:turn.requestId,part:'prompt'})}><Text>保存提问到笔记</Text></Pressable>
        {turn.result && <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void chooseCapture({conversationId:detail.id,requestId:turn.requestId,part:'answer'})}><Text>保存回答到笔记</Text></Pressable>}
        {turn.result && <>
          <Text selectable style={styles.text}>{turn.result.answer}</Text>
          <Text style={styles.text}>模型 · {turn.result.model}</Text>
          {turn.result.skillRefs?.map(skill => <Text key={skill.versionId} style={styles.text}>Skill · {skill.name} {skill.version}</Text>)}
          {turn.result.activity.map((item, index) => <Text key={index} style={styles.text}>{toolLabels[item.name] ?? item.name} · {activityLabels[item.status]}</Text>)}
          {turn.result.sources.map(source => <Text key={source.id} selectable style={styles.text}>来源 · {source.name}（{source.filename}） · {source.versionId}</Text>)}
        </>}
      </View>)}
      {detail.tasks?.map(task=><View key={task.id} style={styles.result}><Text style={styles.title}>{task.title}</Text><Text selectable>{task.instructions}</Text><Text>Server任务 · {task.status==='waiting_user'?'等待你的回复':task.status} · {task.error??''}</Text>
        {(task.status==='running'||task.status==='waiting_user'||task.status==='waiting_approval')&&<Pressable accessibilityRole="button" disabled={disabled||busy} style={styles.secondary} onPress={()=>void run(async()=>{await client.cancelTask(detail.id,task.id,projectId);await loadDetail(detail.id)})}><Text>取消任务</Text></Pressable>}
        {(task.status==='waiting_approval'||task.status==='waiting_user')&&detail.turns.some(turn=>turn.requestId===task.requestId&&turn.result&&!turn.materials?.length)&&<>
          <TextInput accessibilityLabel={'补充任务要求 '+task.title} placeholder="补充要求，继续原任务" value={supplement?.taskId===task.id?supplement.text:''} multiline maxLength={8000} editable={!disabled&&!busy&&!running&&!uncertain} onChangeText={text=>setSupplement({taskId:task.id,text})} style={styles.input}/>
          <Pressable accessibilityRole="button" disabled={disabled||busy||!!running||!!uncertain||catalog?.canReceiveTaskArtifact===false||supplement?.taskId!==task.id||!supplement.text.trim()} style={styles.secondary} onPress={()=>void send(false,task.id)}><Text>{task.status==='waiting_user'?'回复问题并继续原任务':'补充并继续原任务'}</Text></Pressable>
        </>}
        {(task.status==='waiting_approval'||task.status==='interrupted')&&detail.turns.some(turn=>turn.requestId===task.requestId&&turn.result&&!turn.result.question)&&<Pressable accessibilityRole="button" disabled={disabled||busy} style={styles.secondary} onPress={()=>void run(async()=>{await client.acceptTaskArtifact(detail.id,task.id,projectId,task.requestId);await loadDetail(detail.id)})}><Text>确认接收任务正式文稿</Text></Pressable>}
        {task.artifact&&<View style={styles.result}><Text selectable>{task.artifact.filename} · {task.artifact.versionId} · {task.artifact.sha256}</Text><Pressable accessibilityRole="button" disabled={disabled||busy} style={styles.secondary} onPress={()=>void run(async()=>{const artifact=task.artifact!;const bytes=await client.resourceBytes(projectId,artifact.resourceId,{id:artifact.versionId,filename:artifact.filename,size:artifact.size,sha256:artifact.sha256,createdAt:''},nativeMaterialFiles.digest);if(active.current)setMessage(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes))})}><Text>读取任务成果原版本</Text></Pressable></View>}
      </View>)}
      {detail.workspaceReads?.map(read=><View key={read.requestId} style={styles.result}><Text selectable>工作区 {read.workspace.name} · {read.relativePath} · {read.digest}</Text><Text selectable>{read.content}</Text><Text selectable>读取请求 {read.requestId}</Text></View>)}
      {capture && <View style={styles.result}><Text>选择保存到的笔记（会话摘录仅本人可见）{capture.part === 'answer' ? ' · 回答' : ' · 提问'}</Text>{noteRows.map(row => <Pressable key={row.id} accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void captureTo(row)}><Text>{row.title} · v{row.revision}</Text></Pressable>)}<Pressable accessibilityRole="button" style={styles.secondary} onPress={() => setCapture(null)}><Text>取消保存</Text></Pressable></View>}
      <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void run(async () => { const links = await client.noteLinks(detail.id); if (active.current) setNoteLinks(links) })}><Text>读取本会话的笔记引用</Text></Pressable>
      {noteLinks.filter(link => link.source.conversationId === detail.id).map(link => <Pressable key={link.entryId} accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void run(async () => { const value = await client.note(projectId,link.noteId); const entry=value.entries.find(row=>row.id===link.entryId); if(active.current)setMessage(entry ? value.title+' · '+entry.plainText : '原笔记记录不可访问。') })}><Text>{link.title} · {link.source.part === 'answer' ? '回答' : '提问'}</Text></Pressable>)}
      {running && <Pressable accessibilityRole="button" disabled={disabled || busy} style={styles.secondary} onPress={() => void run(async () => { await client.cancelConversationRequest(detail.id, running.requestId); await loadDetail(detail.id) })}><Text>取消当前请求</Text></Pressable>}
      {catalog?.defaultModel && <>
        <Text style={styles.text}>默认模型 · {catalog.defaultModel}</Text>
        <Text style={styles.text}>本设备模型偏好 · {model ?? '自动选择'}</Text>
        {!!catalog.skills?.length && <Text style={styles.text}>可用 Skill · {catalog.skills.map(skill => skill.name + ' ' + skill.version).join('、')}</Text>}
        <Text style={styles.text}>可用工具 · {catalog.tools.map(tool => (tool.label ?? toolLabels[tool.name] ?? tool.name) + (tool.action === 'read' ? '（读取）' : tool.action === 'write' ? '（写入）' : '（执行）')).join('、')}</Text>
        <Pressable accessibilityRole="button" disabled={disabled || busy || !!running} accessibilityState={{ selected: model === undefined }} style={styles.secondary} onPress={() => void chooseModel(undefined)}><Text>自动选择</Text></Pressable>
        {catalog.models.map(option => <Pressable key={option.alias} accessibilityRole="button" disabled={disabled || busy || !!running || !option.available} accessibilityState={{ selected: model === option.alias }} style={styles.secondary} onPress={() => void chooseModel(option.alias)}><Text>{option.name}{!option.available ? '（不可用）' : model === option.alias ? ' ✓' : ''}</Text></Pressable>)}
        {selectedSources.map(ref => <View key={ref.resourceId} style={styles.result}><Text selectable style={styles.text}>{ref.name} · {ref.filename} · 版本 {ref.versionId}</Text><Pressable accessibilityRole="button" disabled={disabled || busy || !!running || !!uncertain} style={styles.secondary} onPress={() => setSelectedSources(rows => rows.filter(row => row.resourceId !== ref.resourceId))}><Text>移除此请求资料</Text></Pressable></View>)}
        <Pressable accessibilityRole="button" disabled={disabled || busy || !!running || !!uncertain} style={styles.secondary} onPress={() => void run(async () => { const rows = await client.projectResources(projectId); if (active.current) setSourceRows(rows.filter(row => row.kind !== 'capability')) })}><Text>选择本次请求资料</Text></Pressable>
        {sourceRows?.map(row => <Pressable key={row.id} accessibilityRole="button" disabled={disabled || busy || !!running || !!uncertain || selectedSources.length >= 4} style={styles.secondary} onPress={() => void selectSource(row)}><Text>{row.name} · v{row.version}</Text></Pressable>)}
        {captured && <Pressable accessibilityRole="button" disabled={disabled||busy||!!running||!!uncertain||materials.length>=8||materials.some(row=>row.id===captured.sourceId)} style={styles.secondary} onPress={()=>void selectCaptured()}><Text>仅将现场材料 {captured.filename} 用于本次请求</Text></Pressable>}
        {materials.map(ref=><View key={ref.id} style={styles.result}><Text selectable>{ref.name} · 本地文件 · 当前请求 · 可用 · {ref.size} B</Text><Text selectable>{ref.text.slice(0,200)}</Text><Pressable accessibilityRole="button" disabled={disabled||busy||!!running||!!uncertain} style={styles.secondary} onPress={()=>setMaterials(rows=>rows.filter(row=>row.id!==ref.id))}><Text>移除此临时材料</Text></Pressable></View>)}
        <Pressable accessibilityRole="button" disabled={disabled||busy||!!running||!!uncertain||materials.length>=8} style={styles.secondary} onPress={()=>void pickMaterial()}><Text>选择当次文字材料</Text></Pressable>
        {selectedNotes.map(ref=><View key={ref.entryId} style={styles.result}><Text selectable>{ref.title} · {ref.preview} · v{ref.revision}</Text><Pressable accessibilityRole="button" disabled={disabled || busy || !!running} style={styles.secondary} onPress={()=>setSelectedNotes(rows=>rows.filter(row=>row.entryId!==ref.entryId))}><Text>移除此笔记记录</Text></Pressable></View>)}
        <Pressable accessibilityRole="button" disabled={disabled || busy || !!running || !!uncertain} style={styles.secondary} onPress={()=>void run(async()=>{const rows=await client.notes(projectId);if(active.current){setAvailableNotes(rows);setOpenedNote(null)}})}><Text>选择本次请求笔记</Text></Pressable>
        {availableNotes?.map(row=><Pressable key={row.id} accessibilityRole="button" disabled={disabled || busy || !!running} style={styles.secondary} onPress={()=>void run(async()=>{const value=await client.note(projectId,row.id);if(active.current)setOpenedNote(value)})}><Text>{row.title}</Text></Pressable>)}
        {openedNote?.entries.map(entry=><Pressable key={entry.id} accessibilityRole="button" disabled={disabled || busy || !!running || selectedNotes.length>=4 || selectedNotes.some(ref=>ref.entryId===entry.id)} style={styles.secondary} onPress={()=>setSelectedNotes(rows=>[...rows,{noteId:openedNote.id,entryId:entry.id,revision:entry.revision,title:openedNote.title,preview:entry.plainText.slice(0,100)}])}><Text>{entry.plainText.slice(0,200)}</Text></Pressable>)}
        <TextInput accessibilityLabel="向组织助手提问" multiline value={prompt} maxLength={8000} editable={!disabled && !busy && !running && !uncertain} onChangeText={setPrompt} placeholder="向组织助手提问" style={styles.input}/>
        {catalog.canReceiveTaskArtifact===false&&<Text style={styles.text}>项目尚未授权你接收正式任务成果，请联系项目所有者。</Text>}<TextInput accessibilityLabel="任务名称" placeholder="需要持续委托时填写任务名称" value={taskTitle} maxLength={120} editable={!disabled&&!busy&&!running&&!uncertain} onChangeText={setTaskTitle} style={styles.input}/>
        <Pressable accessibilityRole="button" disabled={disabled||busy||!!running||!!uncertain||catalog?.canReceiveTaskArtifact===false||!taskTitle.trim()||!prompt.trim()} style={styles.secondary} onPress={()=>void send(true)}><Text>确认委托 Server 文稿任务</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={disabled || busy || !!running || !!uncertain || !prompt.trim()} style={styles.button} onPress={() => void send()}><Text style={styles.buttonText}>发送给组织助手</Text></Pressable>
      </>}
    </>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 10, paddingTop: 16, borderTopWidth: 1, borderTopColor: '#dce2e8' },
  title: { fontSize: 18, fontWeight: '700', color: '#15212b' },
  text: { fontSize: 14, lineHeight: 21, color: '#344454' },
  secondary: { minHeight: 44, padding: 12, borderRadius: 8, backgroundColor: '#edf2f6', justifyContent: 'center' },
  input: { minHeight: 48, padding: 12, borderWidth: 1, borderColor: '#c8d1da', borderRadius: 8, color: '#15212b', textAlignVertical: 'top' },
  button: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#1f5f8b', alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontWeight: '600', color: '#fff' },
  result: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f6f8' }
})
