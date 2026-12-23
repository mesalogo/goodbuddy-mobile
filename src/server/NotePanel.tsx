import { useEffect, useRef, useState } from 'react'
import { Alert, Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Crypto from 'expo-crypto'
import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { SQLiteStorage } from 'expo-sqlite/kv-store'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import { nativeServerConnection as client } from './native-connection'
import { ServerConnectionError, type PendingNote, type ServerNote, type ServerNoteDetail, type ServerResource } from './connection'
import { blankNoteDraft, decodeNoteDrafts, hasNoteDraft, matchesSavedNote, noteDraftId, noteDraftReadyText, noteDraftStorageKey, noteTitle, sameNoteOperation, settleNoteDraft, type NoteDraft, type NoteDrafts } from './note-drafts'

const draftStorage = new SQLiteStorage('goodbuddy-note-drafts.db')
type Entry = ServerNoteDetail['entries'][number]
type InlineSource = { entryId: string; text?: string; image?: string; unavailable?: string }

type Props = {
  projectId: string | null
  scopeName: string
  disabled: boolean
  drafts: Map<string, NoteDraft>
  draftKey: string
  onOpenConversation?: (id: string) => void
}

function Button({ label, onPress, disabled, primary = false }: { label: string; onPress: () => void; disabled?: boolean; primary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={[styles.button, primary && styles.primary, disabled && styles.disabled]}>
    <Text style={primary ? styles.primaryText : styles.buttonText}>{label}</Text>
  </Pressable>
}

function dateLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function NotePanel(props: Props) {
  // Remount the scope-specific view even when a caller does not supply a React key.
  return <ScopedNotes key={JSON.stringify([props.draftKey, props.projectId])} {...props}/>
}

function ScopedNotes({ projectId, scopeName, disabled, drafts, draftKey, onOpenConversation }: Props) {
  const [rows, setRows] = useState<ServerNote[]>([])
  const [note, setNote] = useState<ServerNoteDetail | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [editor, setEditor] = useState<'list' | 'new' | 'detail'>('list')
  const [query, setQuery] = useState('')
  const [searched, setSearched] = useState('')
  const [localDrafts, setLocalDrafts] = useState<NoteDrafts>({})
  const local = useRef<NoteDrafts>({})
  const storageKey = useRef<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [listed, setListed] = useState(false)
  const [files, setFiles] = useState<ServerResource[] | null>(null)
  const [pickedAttachment, setPickedAttachment] = useState<NoteDraft['attachment']>()
  const [pending, setPending] = useState<PendingNote | undefined>()
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState('')
  const [draftError, setDraftError] = useState('')
  const [inlineSource, setInlineSource] = useState<InlineSource | null>(null)
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const active = useRef(true)
  const inFlight = useRef(true)

  const selectedId = editor === 'detail' ? detailId : null
  const draft = localDrafts[noteDraftId(selectedId)] ?? blankNoteDraft(selectedId)

  // Only unfinished edits and submission identities are stored locally, never a cached directory or note history.
  const persist = (next: NoteDrafts) => {
    if (!storageKey.current) throw new Error('本地草稿存储尚未就绪。')
    draftStorage.setItemSync(storageKey.current, JSON.stringify(next))
    local.current = next
    if (active.current) { setLocalDrafts(next); setDraftError('') }
  }

  const writeDraft = (value: NoteDraft) => {
    const next = { ...local.current }
    const key = noteDraftId(value.noteId)
    if (hasNoteDraft(value)) next[key] = value
    else delete next[key]
    persist(next)
  }

  const editDraft = (value: NoteDraft) => {
    try { writeDraft(value) }
    catch {
      // Retain the latest text in memory if the device cannot persist it. Saving must first durably record its operation.
      const next = { ...local.current, [noteDraftId(value.noteId)]: value }
      local.current = next
      setLocalDrafts(next)
      setDraftError('草稿暂未写入本机，请重试保存，并在离开前复制重要文字。')
    }
  }

  const list = async (term: string) => {
    const [operation, notes] = await Promise.all([client.pendingNote(), client.notes(projectId, term)])
    if (active.current) { setPending(operation); setRows(notes); setListed(true); setSearched(term) }
  }

  const clearDetail = () => {
    setNote(null); setDetailId(null); setFiles(null); setPickedAttachment(undefined); setInlineSource(null); setDetailsId(null); setEditor('list')
  }

  const clearAuthorizedContent = () => {
    setNote(null); setRows([]); setListed(false); setFiles(null); setPickedAttachment(undefined); setInlineSource(null); setDetailsId(null)
  }

  useEffect(() => {
    active.current = true
    void (async () => {
      try {
        const connection = await client.stored()
        if (!connection?.memberId) throw new Error('请先连接原 Server 并确认成员身份。')
        if (!active.current) return
        storageKey.current = noteDraftStorageKey(connection, projectId)
        const raw = draftStorage.getItemSync(storageKey.current)
        const previous = drafts.get(draftKey)
        const recovered = raw ? decodeNoteDrafts(raw, projectId) : previous && hasNoteDraft(previous) ? { [noteDraftId(previous.noteId)]: previous } : {}
        persist(recovered)
        drafts.delete(draftKey)
        // A server-side operation may have been started by Chat or by the material receiver.
        const operation = await client.pendingNote()
        if (!active.current) return
        setPending(operation)
        setLoaded(true)
        const first = Object.values(recovered).find(value => value.operation || hasNoteDraft(value))
        if (first?.noteId === null) setEditor('new')
        else if (first?.noteId) { setDetailId(first.noteId); setEditor('detail') }
        await list('')
        if (!active.current) return
        if (first?.noteId) await open(first.noteId)
      } catch (error) {
        if (active.current) setNotice(error instanceof Error ? error.message : '暂时无法读取笔记。')
      } finally {
        inFlight.current = false
        if (active.current) setBusy(false)
      }
    })()
    return () => { active.current = false }
  }, [])

  const run = async (action: () => Promise<void>, hideOnFailure = false) => {
    if (inFlight.current || disabled || !loaded) return
    inFlight.current = true; setBusy(true); setNotice('')
    try { await action() }
    catch (error) {
      if (active.current) {
        setNotice(error instanceof Error ? error.message : '笔记操作失败。')
        if (hideOnFailure || !(error instanceof ServerConnectionError) || [0,401,403,404].includes(error.status)) clearAuthorizedContent()
        const operation = await client.pendingNote().catch(() => pending)
        if (active.current) setPending(operation)
      }
    } finally { inFlight.current = false; if (active.current) setBusy(false) }
  }

  const open = async (id: string) => {
    if (active.current) {
      clearDetail()
      setDetailId(id); setEditor('detail')
    }
    const value = await client.note(projectId, id)
    if (active.current) setNote(value)
  }

  const confirmSave = (operation: PendingNote, value: ServerNoteDetail) => {
    // A user may return to this tab while an earlier save is settling. Merge only the matching draft identity.
    const raw = storageKey.current && draftStorage.getItemSync(storageKey.current)
    const current = raw ? decodeNoteDrafts(raw, projectId) : local.current
    persist(settleNoteDraft(current, operation, value))
    if (!active.current) return
    setPending(undefined); setNote(value); setDetailId(value.id); setEditor('detail'); setFiles(null); setInlineSource(null)
    setNotice(operation.kind === 'create' ? (local.current[value.id] ? '已创建笔记，首条记录仍为草稿。' : '已创建笔记。') : '已保存记录。')
  }

  const submit = async (operation: PendingNote) => {
    const key = noteDraftId(operation.kind === 'create' ? null : operation.noteId)
    try {
      const value = await client.saveNote(operation)
      confirmSave(operation, value)
      return value
    } catch (error) {
      const outstanding = await client.pendingNote().catch(() => operation)
      if (active.current) setPending(outstanding)
      const raw = storageKey.current && draftStorage.getItemSync(storageKey.current)
      const current = raw ? decodeNoteDrafts(raw, projectId) : local.current
      const previous = current[key]
      // The client clears only a definitely rejected first write; an uncertain receipt keeps its original identity.
      if (!outstanding && error instanceof ServerConnectionError && error.status >= 400 && error.status < 500 && error.status !== 408 && previous?.operation && sameNoteOperation(previous.operation, operation)) {
        persist({ ...current, [key]: {...previous,operation:undefined} })
      }
      throw error
    }
  }

  const append = async (value: ServerNoteDetail, input: NoteDraft) => {
    const plainText = noteDraftReadyText(input)
    const operation: PendingNote = {
      kind: 'append', projectId, noteId: value.id, entryId: Crypto.randomUUID(), revision: value.revision, plainText,
      ...(input.attachment ? { attachment: { resourceId: input.attachment.resourceId, versionId: input.attachment.versionId, sha256: input.attachment.sha256 } } : {})
    }
    writeDraft({ ...input, operation })
    try { return await submit(operation) }
    catch (error) {
      if (error instanceof ServerConnectionError && error.code === 'NOTE_CONFLICT' && !await client.pendingNote()) {
        if (active.current) {
          setNote(null)
          const current = await client.note(projectId, value.id)
          if (active.current) {
            setNote(current); setDetailId(value.id); setEditor('detail')
            setNotice('笔记已更新。未提交草稿保留，请核对最新记录后再次保存。')
          }
        }
        return
      }
      throw error
    }
  }

  const save = async () => {
    if (await client.pendingNote()) throw new Error('先核对上一笔保存，再继续。')
    if (!active.current) return
    if (editor === 'new') {
      const operation: PendingNote = { kind: 'create', projectId, noteId: Crypto.randomUUID(), title: noteTitle(draft) }
      writeDraft({ ...draft, operation })
      const value = await submit(operation)
      const firstEntry = local.current[value.id]
      // One explicit save can create the note and then its first record. The local draft survives either interrupted step.
      if (active.current && firstEntry && noteDraftReadyText(firstEntry)) await append(value, firstEntry)
    } else if (note && noteDraftReadyText(draft)) await append(note, draft)
  }

  const outstanding = pending?.projectId === projectId ? pending : undefined
  const localOperation = draft.operation ?? Object.values(localDrafts).find(item => item.operation)?.operation
  const recovery = outstanding ?? (!pending ? localOperation : undefined)

  const recover = async (retry: boolean) => {
    if (!recovery) return
    const original = await client.pendingNote()
    if (!active.current) return
    if (original && !sameNoteOperation(original, recovery)) throw new Error('另有待核对的保存，请先返回原记录。')
    if (retry) { await submit(original ?? recovery); return }
    const value = original ? await client.resolveNote() : await client.note(projectId, recovery.noteId)
    if (!value || !matchesSavedNote(value, recovery)) throw new Error('原保存尚未确认，请核对后继续原保存。')
    confirmSave(recovery, value)
  }

  const readConversation = async (entry: Entry, navigate = false) => {
    if (!entry.source) return
    const source = entry.source
    setInlineSource(null)
    try {
      const conversation = await client.conversation(source.conversationId, projectId)
      const turn = conversation.turns.find(row => row.requestId === source.requestId)
      const text = source.part === 'prompt' ? turn?.prompt : turn?.result?.answer
      if (!text) throw new Error('原会话消息目前不可访问。')
      if (!active.current) return
      if (navigate && onOpenConversation) onOpenConversation(conversation.id)
      else setInlineSource({ entryId: entry.id, text })
    } catch {
      if (active.current) setInlineSource({ entryId: entry.id, unavailable: '原会话目前不可访问。' })
      // If the whole note was revoked, hide its records as well.
      if (note) {
        try { const latest = await client.note(projectId, note.id); if (active.current) setNote(latest) }
        catch { if (active.current) clearAuthorizedContent() }
      }
    }
  }

  const copyAttachment = async (ref: Extract<NonNullable<Entry['attachment']>, {state:'ready'}>) => {
    if (!ref.version.download) throw new Error('未获原文件获取权限。')
    const bytes = await client.resourceBytes(projectId, ref.resourceId, ref.version, nativeMaterialFiles.digest)
    const dir = new Directory(Paths.cache, 'GoodBuddyServer', Crypto.randomUUID())
    dir.create({intermediates:true,idempotent:true})
    const file = new File(dir, safeFileName(ref.version.filename))
    file.create({overwrite:false}); file.write(bytes)
    return file
  }

  const readAttachment = async (entry: Entry, share: boolean) => {
    const ref = entry.attachment
    if (ref?.state !== 'ready') return
    setInlineSource(null)
    try {
      if (ref.resourceId !== ref.version.resourceId || ref.versionId !== ref.version.id || ref.sha256 !== ref.version.sha256) throw new Error('原文件版本信息不匹配。')
      if (share) {
        if (!await Sharing.isAvailableAsync()) throw new Error('设备分享不可用。')
        const file = await copyAttachment(ref)
        if (active.current) await Sharing.shareAsync(file.uri, {dialogTitle:'传递笔记原文件'})
      } else if (ref.version.download && /\.(png|jpe?g|gif|webp)$/i.test(ref.version.filename)) {
        const file = await copyAttachment(ref)
        if (active.current) setInlineSource({entryId:entry.id,image:file.uri})
      } else {
        const preview = await client.resourcePreview(projectId, ref.resourceId, ref.versionId)
        if (active.current) setInlineSource({entryId:entry.id,text:preview.text + (preview.truncated ? '\n（预览已截断）' : '')})
      }
    } catch (error) {
      if (active.current) setInlineSource({entryId:entry.id,unavailable:error instanceof Error ? error.message : '原文件目前不可访问。'})
      if (note) {
        try { const latest = await client.note(projectId,note.id); if (active.current) setNote(latest) }
        catch { if (active.current) clearAuthorizedContent() }
      }
    }
  }

  const locked = disabled || busy || !loaded
  const editLocked = locked || !!draft.operation
  const saveLocked = locked || !!pending || !!localOperation
  const missingNote = editor === 'detail' && !note
  const draftPresent = hasNoteDraft(draft)
  const activeDraftCount = Object.values(localDrafts).filter(hasNoteDraft).length
  return <View style={styles.panel}>
    <Text style={styles.scope}>{scopeName}</Text>
    {busy && <Text accessibilityLiveRegion="polite" style={styles.muted}>正在读取或保存笔记…</Text>}
    {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text>}
    {!!draftError && <Text accessibilityLiveRegion="polite" style={styles.notice}>{draftError}</Text>}
    {pending && !outstanding && <Text style={styles.notice}>另一空间有待核对的笔记保存，请返回原空间完成。</Text>}
    {recovery && <View style={styles.card}>
      <Text style={styles.heading}>上一笔保存待确认</Text>
      <Text style={styles.muted}>{recovery.kind === 'create' ? '新笔记' : recovery.kind === 'capture' ? '会话摘录' : '追加记录'}</Text>
      <Text style={styles.muted}>先查询原保存。未确认时可以继续同一次保存，避免重复记录。</Text>
      <Button label="核对保存结果" disabled={locked} onPress={() => void run(() => recover(false))}/>
      <Button label="继续原保存" disabled={locked} onPress={() => void run(() => recover(true))}/>
    </View>}
    {editor === 'list' ? <>
      <View style={styles.header}><Text style={styles.heading}>魔法笔记</Text><Button label={localDrafts.new ? '继续新笔记' : '＋ 新笔记'} primary disabled={locked} onPress={() => {setEditor('new');setFiles(null)}}/></View>
      <View style={styles.header}>
        <TextInput accessibilityLabel="搜索笔记" style={[styles.input,styles.flex]} placeholder="搜索标题或记录" placeholderTextColor="#69736D" maxLength={200} value={query} onChangeText={setQuery} onSubmitEditing={() => void run(() => list(query.trim()), true)} returnKeyType="search"/>
        <Button label="搜索" disabled={locked} onPress={() => void run(() => list(query.trim()), true)}/>
      </View>
      {searched && <Button label="清除搜索" disabled={locked} onPress={() => {setQuery('');void run(() => list(''),true)}}/>}
      {!listed && <Text style={styles.muted}>{busy ? '正在读取笔记…' : '笔记列表暂不可用。'}</Text>}
      {listed && !rows.length && <Text style={styles.muted}>{searched ? '没有匹配的笔记。' : '还没有笔记。可以先记录一件小事。'}</Text>}
      {rows.map(row => <Pressable key={row.id} accessibilityRole="button" disabled={locked} onPress={() => void run(() => open(row.id),true)} style={[styles.card,locked&&styles.disabled]}>
        <Text style={styles.heading}>{row.title}</Text>
        <Text style={styles.muted}>{row.entryCount} 条记录 · {dateLabel(row.updatedAt)}{localDrafts[row.id] && ' · 草稿'}</Text>
        {!!row.preview && <Text style={styles.body} numberOfLines={3}>{row.preview}</Text>}
      </Pressable>)}
      {activeDraftCount > 0 && <View style={styles.card}>
        <Text style={styles.muted}>本机还有 {activeDraftCount} 份未提交草稿。</Text>
        {Object.values(localDrafts).filter(item => item.noteId && !rows.some(row => row.id === item.noteId)).map((item, index) => <Button key={item.noteId} label={'继续未提交草稿 ' + (index + 1)} disabled={locked} onPress={() => void run(() => open(item.noteId!))}/>)}
      </View>}
      <Button label="刷新笔记" disabled={locked} onPress={() => void run(() => list(query.trim()),true)}/>
    </> : <>
      <Button label="‹ 返回笔记列表" disabled={locked} onPress={() => { clearDetail(); void run(() => list(query.trim()),true) }}/>
      {editor === 'new' ? <Text style={styles.heading}>新笔记</Text> : <View style={styles.header}>
        <Text style={[styles.heading,styles.flex]}>{note?.title ?? '未提交草稿'}</Text>
        <Button label="刷新" disabled={locked} onPress={() => void run(async () => { if (detailId) await open(detailId) })}/>
      </View>}
      {missingNote && <Text style={styles.muted}>原笔记暂时不可读取。只能查看本机草稿，重新读取原笔记后才能保存。</Text>}
      <View style={styles.card}>
        {editor === 'new' && <TextInput accessibilityLabel="笔记标题" style={styles.input} placeholder="标题（可选）" placeholderTextColor="#69736D" maxLength={120} value={draft.title} onChangeText={title => editDraft({...draft,title})} editable={!editLocked}/>}
        <TextInput accessibilityLabel={editor === 'new' ? '笔记内容' : '追加笔记记录'} style={[styles.input,styles.composer]} placeholder="写下想记的事、链接或现场记录…" placeholderTextColor="#69736D" value={draft.text} multiline maxLength={4000} editable={!editLocked} onChangeText={text => editDraft({...draft,text})}/>
        {draft.attachment ? <View style={styles.attachment}>
          <Text style={styles.body}>附件 · {pickedAttachment?.resourceId === draft.attachment.resourceId && pickedAttachment.versionId === draft.attachment.versionId ? pickedAttachment.filename : '已选择原文件（保存时重新核对）'}</Text>
          <Button label="移除附件引用" disabled={editLocked} onPress={() => editDraft({...draft,attachment:undefined})}/>
        </View> : <Button label="＋ 添加资料附件" disabled={editLocked || missingNote} onPress={() => void run(async () => { const data = await client.projectResources(projectId); if (active.current) setFiles(data.filter(row => row.kind !== 'capability')) })}/>}
        {files && <View style={styles.attachment}>
          <Text style={styles.muted}>从 {scopeName} 选择原文件</Text>
          {!files.length && <Text>没有可选资料。</Text>}
          {files.map(row => <Button key={row.id} label={row.name} disabled={editLocked} onPress={() => void run(async () => {
            const detail = await client.resourceDetails(projectId,row.id)
            if (!detail.current || !detail.permissions.some(action => action === 'read' || action === 'download')) throw new Error('原文件未获读取授权。')
            if (active.current) {
              const attachment = {resourceId:row.id,versionId:detail.current.id,sha256:detail.current.sha256,filename:detail.current.filename}
              writeDraft({...draft,attachment})
              setPickedAttachment(attachment)
              setFiles(null)
            }
          })}/>)}
          <Button label="取消选择" onPress={() => setFiles(null)}/>
        </View>}
        <Button primary label={editor === 'new' ? '创建并保存笔记' : '保存记录'} disabled={saveLocked || missingNote || (editor === 'new' ? !draftPresent : !noteDraftReadyText(draft))} onPress={() => void run(save)}/>
        {draftPresent && !draft.operation && <>
          <Text style={styles.muted}>{draftError ? '草稿保留在当前页面' : '草稿保留在本机，保存后才成为共享记录。'}</Text>
          <Button label="清空草稿" disabled={editLocked} onPress={() => Alert.alert('清空草稿？','仅清空未提交的文字和附件引用。',[{text:'取消',style:'cancel'},{text:'清空',style:'destructive',onPress:()=>editDraft(blankNoteDraft(selectedId))}])}/>
        </>}
      </View>
      {note && <>
        <Text style={styles.muted}>{note.entries.length ? `${note.entries.length} 条记录` : '暂无记录'}</Text>
        {note.entries.map(entry => <View key={entry.id} style={styles.card}>
          <Text style={styles.muted}>{dateLabel(entry.createdAt)}</Text>
          <Text selectable style={styles.record}>{entry.plainText}</Text>
          {entry.source && <View style={styles.attachment}>
            <Text style={styles.body}>来自会话 · {entry.source.conversationTitle}</Text>
            <Text style={styles.muted}>{entry.source.part === 'prompt' ? '提问' : '回答'} · {dateLabel(entry.source.capturedAt)}</Text>
            <Button label="查看原消息" disabled={locked} onPress={() => void run(() => readConversation(entry))}/>
            {onOpenConversation && <Button label="打开原会话" disabled={locked} onPress={() => void run(() => readConversation(entry,true))}/>}
          </View>}
          {entry.attachment?.state === 'unavailable' && <Text style={styles.muted}>原文件目前不可访问。</Text>}
          {entry.attachment?.state === 'ready' && <View style={styles.attachment}>
            <Text style={styles.body}>{entry.attachment.version.filename}</Text>
            <Text style={styles.muted}>{dateLabel(entry.attachment.version.createdAt)} · {(entry.attachment.version.size/1024).toFixed(1)} KB</Text>
            <Button label="预览原文件" disabled={locked} onPress={() => void run(() => readAttachment(entry,false))}/>
            {entry.attachment.version.download ? <Button label="获取 / 分享原文件" disabled={locked} onPress={() => void run(() => readAttachment(entry,true))}/> : <Text style={styles.muted}>未获文件下载权限</Text>}
            <Button label={detailsId === entry.id ? '收起文件详情' : '文件版本详情'} disabled={locked} onPress={() => setDetailsId(detailsId === entry.id ? null : entry.id)}/>
            {detailsId === entry.id && <Text selectable style={styles.muted}>版本 {entry.attachment.versionId}{'\n'}SHA-256 {entry.attachment.sha256}</Text>}
          </View>}
          {inlineSource?.entryId === entry.id && <View style={styles.attachment}>
            {!!inlineSource.unavailable && <Text accessibilityLiveRegion="polite">{inlineSource.unavailable}</Text>}
            {inlineSource.text !== undefined && <Text selectable style={styles.body}>{inlineSource.text}</Text>}
            {inlineSource.image && <Image accessibilityLabel="原笔记图片" source={{uri:inlineSource.image}} resizeMode="contain" style={styles.image}/>}
            <Button label="收起原内容" onPress={() => setInlineSource(null)}/>
          </View>}
        </View>)}
      </>}
    </>}
  </View>
}

const styles = StyleSheet.create({
  panel:{gap:12,paddingVertical:12,backgroundColor:'#F7F7F5'},
  scope:{fontSize:14,color:'#52605A'}, heading:{fontSize:19,fontWeight:'600',color:'#202522'},
  body:{fontSize:15,lineHeight:22,color:'#202522'}, record:{fontSize:16,lineHeight:25,color:'#202522'},
  muted:{fontSize:13,lineHeight:19,color:'#52605A'}, notice:{fontSize:14,lineHeight:21,color:'#16695A'},
  header:{flexDirection:'row',alignItems:'center',gap:8}, flex:{flex:1},
  card:{padding:12,borderRadius:12,backgroundColor:'#fff',gap:10,borderWidth:1,borderColor:'#E2E5E0'},
  button:{minHeight:48,paddingHorizontal:12,paddingVertical:10,borderRadius:8,backgroundColor:'#E8EEEA',justifyContent:'center',alignItems:'center'},
  primary:{backgroundColor:'#16695A'}, primaryText:{color:'#fff',fontSize:15,fontWeight:'600'},
  buttonText:{color:'#202522',fontSize:15,fontWeight:'500'}, disabled:{opacity:.5},
  input:{minHeight:48,borderColor:'#D6DDD7',borderWidth:1,borderRadius:8,padding:12,color:'#202522',backgroundColor:'#fff',fontSize:16},
  composer:{minHeight:112,maxHeight:240,textAlignVertical:'top'}, attachment:{gap:8,padding:10,borderRadius:8,backgroundColor:'#F7F7F5'},
  image:{height:240,width:'100%'}
})
