import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Crypto from 'expo-crypto'
import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import { nativeServerConnection as client } from './native-connection'
import type { PendingNote, ServerNote, ServerNoteDetail, ServerResource, SelectedServerSource } from './connection'

type NoteDraft = {noteId:string | null;title:string;text:string;attachment?:SelectedServerSource & {filename:string}}

export function NotePanel({ projectId, scopeName, disabled, drafts, draftKey }: { projectId: string | null; scopeName: string; disabled: boolean; drafts: Map<string,NoteDraft>; draftKey:string }) {
  const [rows, setRows] = useState<ServerNote[]>([])
  const [note, setNote] = useState<ServerNoteDetail | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(() => drafts.get(draftKey)?.noteId ?? null)
  const [query, setQuery] = useState('')
  const [title, setTitle] = useState(() => drafts.get(draftKey)?.title ?? '')
  const [draft, setDraft] = useState(() => drafts.get(draftKey)?.text ?? '')
  const [files,setFiles] = useState<ServerResource[] | null>(null)
  const [attachment,setAttachment] = useState<(SelectedServerSource & {filename:string}) | null>(()=>drafts.get(draftKey)?.attachment ?? null)
  const [pending, setPending] = useState<PendingNote | undefined>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [sourceText, setSourceText] = useState<{entryId:string;text:string} | null>(null)
  const active = useRef(true), inFlight = useRef(false)
  useEffect(() => {
    active.current = true
    void client.pendingNote().then(value => {
      if (!active.current) return
      setPending(value)
      if (!value || value.projectId !== projectId) return
      if (value.kind === 'append') { setSelectedId(value.noteId); setDraft(value.plainText); if(value.attachment)setAttachment({...value.attachment,filename:'原记录文件'}) }
      else if(value.kind === 'create') setTitle(value.title)
      else setSelectedId(value.noteId)
    }).catch(error => { if (active.current) setNotice(error instanceof Error ? error.message : '无法读取待核对笔记。') })
    return () => { active.current = false }
  }, [])
  useEffect(() => { drafts.set(draftKey,{noteId:selectedId,title,text:draft,...(attachment?{attachment}:{})}) }, [drafts,draftKey,selectedId,title,draft,attachment])
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setNotice('')
    try { await action() }
    catch (error) { if (active.current) { setNotice(error instanceof Error ? error.message : '笔记操作失败。'); setSourceText(null); setPending(await client.pendingNote().catch(() => pending)); setNote(null); setRows([]) } }
    finally { inFlight.current = false; if (active.current) setBusy(false) }
  }
  const refresh = async () => {
    const operation = await client.pendingNote()
    const list = await client.notes(projectId,query)
    if (active.current) { setRows(list); setPending(operation) }
  }
  const accept = async (operation: PendingNote) => {
    const value = await client.saveNote(operation)
    if (active.current) { setPending(undefined); setNote(value); setSelectedId(value.id); if (operation.kind === 'create') setTitle(''); else {setDraft('');setAttachment(null);setFiles(null)} setNotice('已保存笔记 · revision '+value.revision); await refresh() }
  }
  const locked = disabled || busy
  return <View style={styles.panel}>
    <Text style={styles.heading}>魔法笔记 · {scopeName}</Text>
    <TextInput accessibilityLabel="搜索笔记" style={styles.input} placeholder="搜索名称或记录" maxLength={200} value={query} onChangeText={setQuery}/>
    <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(refresh)}><Text>查找 Server 笔记</Text></Pressable>
    {rows.map(row => <Pressable key={row.id} accessibilityRole="button" disabled={locked || ((!!draft || !!attachment) && selectedId !== row.id)} style={styles.row} onPress={() => void run(async () => { const value = await client.note(projectId,row.id); if (active.current) { setNote(value); setSelectedId(value.id); setSourceText(null) } })}><Text>{row.title} · {row.entryCount} 条 · v{row.revision}</Text><Text>{row.preview}</Text></Pressable>)}
    <TextInput accessibilityLabel="新笔记名称" style={styles.input} placeholder="新笔记名称" maxLength={120} value={title} onChangeText={setTitle} editable={!locked && !pending}/>
    <Pressable accessibilityRole="button" disabled={locked || !!pending || !!draft || !!attachment || !title.trim()} style={styles.row} onPress={() => void run(() => accept({kind:'create',projectId,noteId:Crypto.randomUUID(),title:title.trim()}))}><Text>新建 Server 笔记</Text></Pressable>
    {!note && !!draft && <Text>原笔记尚有未提交记录，重新读取后可继续保存。</Text>}
    {!pending && <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(async () => { const operation = await client.pendingNote(); if(active.current){setPending(operation);setNotice(operation ? '发现原保存待核对。' : '暂无待核对保存。')} })}><Text>检查待核对笔记保存</Text></Pressable>}
    {pending && <View style={styles.panel}><Text>有待核对的原笔记操作{pending.projectId !== projectId ? '（另一空间）' : ''}</Text>
      <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(async () => { const value = await client.resolveNote(); if (active.current) { setPending(undefined); if (value?.projectId === projectId) { setNote(value); setSelectedId(value.id); setDraft(''); setTitle('');setAttachment(null); await refresh() } setNotice('原笔记操作已核对。') } })}><Text>核对原保存</Text></Pressable>
      {pending.projectId === projectId && <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(() => accept(pending))}><Text>按原身份接续保存</Text></Pressable>}
    </View>}
    {!note && selectedId && <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(async () => { const value = await client.note(projectId,selectedId); if (active.current) setNote(value) })}><Text>重新读取原笔记{draft ? '并保留待提交记录' : ''}</Text></Pressable>}
    {note && <View style={styles.panel}><Text style={styles.heading}>{note.title}</Text><Text>revision {note.revision}</Text>
      {note.entries.map(entry => <View key={entry.id} style={styles.entry}><Text selectable>{entry.plainText}</Text><Text>{entry.createdAt}</Text>{entry.source && <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(async () => {
        const source = entry.source!, conversation = await client.conversation(source.conversationId,projectId)
        const turn = conversation.turns.find(row => row.requestId === source.requestId)
        const text = source.part === 'prompt' ? turn?.prompt : turn?.result?.answer
        if (!text) throw new Error('原会话消息目前不可访问。')
        if (active.current) setSourceText({entryId:entry.id,text})
      })}><Text>读取原会话 · {entry.source.conversationTitle}</Text></Pressable>}{sourceText?.entryId === entry.id && <Text selectable>{sourceText.text}</Text>}{entry.attachment?.state === 'unavailable' && <Text>原文件目前不可访问。</Text>}{entry.attachment?.state === 'ready' && <View style={styles.panel}><Text selectable>{entry.attachment.version.filename} · {entry.attachment.version.size} B · {entry.attachment.versionId}</Text>{entry.attachment.version.download && <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={()=>void run(async()=>{
        const ref=entry.attachment!;if(ref.state!=='ready')return
        if(!await Sharing.isAvailableAsync())throw new Error('设备分享不可用。')
        const bytes=await client.resourceBytes(projectId,ref.resourceId,ref.version,nativeMaterialFiles.digest)
        const dir=new Directory(Paths.cache,'GoodBuddyServer',Crypto.randomUUID());dir.create({intermediates:true,idempotent:true});const file=new File(dir,safeFileName(ref.version.filename));file.create({overwrite:false});file.write(bytes);await Sharing.shareAsync(file.uri,{dialogTitle:'传递笔记原文件'});
        if(active.current)setNotice('已核对原文件并打开系统分享。')
      })}><Text>获取笔记原文件</Text></Pressable>}</View>}</View>)}
      {attachment && <View style={styles.panel}><Text>引用原文件 · {attachment.filename}</Text><Pressable accessibilityRole="button" disabled={locked || !!pending} style={styles.row} onPress={()=>setAttachment(null)}><Text>取消文件引用</Text></Pressable></View>}
      <Pressable accessibilityRole="button" disabled={locked || !!pending} style={styles.row} onPress={()=>void run(async()=>{const rows=await client.projectResources(projectId);if(active.current)setFiles(rows.filter(row=>row.kind!=='capability'))})}><Text>引用已有 Server 原文件</Text></Pressable>
      {files?.map(row=><Pressable key={row.id} accessibilityRole="button" disabled={locked || !!pending} style={styles.row} onPress={()=>void run(async()=>{const detail=await client.resourceDetails(projectId,row.id);if(!detail.current||!detail.permissions.some(action=>action==='read'||action==='download'))throw new Error('原文件未获读取授权。');if(active.current){setAttachment({resourceId:row.id,versionId:detail.current.id,sha256:detail.current.sha256,filename:detail.current.filename});setFiles(null)}})}><Text>{row.name}</Text></Pressable>)}
      <TextInput accessibilityLabel="追加笔记记录" style={styles.input} multiline maxLength={4000} placeholder="记录现场思考、链接或文字" value={draft} onChangeText={setDraft} editable={!locked && !pending}/>
      <Pressable accessibilityRole="button" disabled={locked || !!pending || !draft.trim()} style={styles.row} onPress={() => void run(() => accept({kind:'append',projectId,noteId:note.id,entryId:Crypto.randomUUID(),revision:note.revision,plainText:draft.trim(),...(attachment?{attachment:{resourceId:attachment.resourceId,versionId:attachment.versionId,sha256:attachment.sha256}}:{})}))}><Text>追加到 Server 笔记</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={locked} style={styles.row} onPress={() => void run(async () => { const value = await client.note(projectId,note.id); if (active.current) setNote(value) })}><Text>刷新原笔记版本</Text></Pressable>
    </View>}
    {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
  </View>
}
const styles = StyleSheet.create({ panel:{gap:8,paddingTop:8}, heading:{fontSize:16,fontWeight:'600',color:'#15212b'}, input:{minHeight:44,borderColor:'#c8d1da',borderWidth:1,borderRadius:8,padding:10}, row:{minHeight:44,backgroundColor:'#edf2f6',padding:10,borderRadius:8,justifyContent:'center'}, entry:{padding:10,backgroundColor:'#f6f8fa',gap:6} })
