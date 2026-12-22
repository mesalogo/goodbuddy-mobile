import { useEffect, useRef, useState } from 'react'
import { Alert, Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { Directory, File, Paths } from 'expo-file-system'
import * as Crypto from 'expo-crypto'
import * as Sharing from 'expo-sharing'
import * as DocumentPicker from 'expo-document-picker'
import { nativeServerConnection as client } from './native-connection'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import type { ServerResource, ServerResourceDetail, ServerResourcePreview, PendingResourceRevision, PendingResourceReceive, ServerOfficeDocument, ServerOfficePreview } from './connection'

export function ResourcePanel({ projectId, scopeName, canReceive, resources, disabled, onReceived }: { projectId: string | null; scopeName: string; canReceive: boolean; resources: ServerResource[]; disabled: boolean; onReceived: () => void }) {
  const [officeRows, setOfficeRows] = useState<ServerOfficeDocument[] | null>(null)
  const [officeChoices, setOfficeChoices] = useState<ServerOfficeDocument[] | null>(null)
  const [office, setOffice] = useState<ServerOfficeDocument | null>(null)
  const [officePreview, setOfficePreview] = useState<ServerOfficePreview | null>(null)
  const [query, setQuery] = useState('')
  const [detail, setDetail] = useState<ServerResourceDetail | null>(null)
  const [preview, setPreview] = useState<ServerResourcePreview | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingResourceRevision | undefined>()
  const [pendingReceive, setPendingReceive] = useState<PendingResourceReceive | undefined>()
  const [upload, setUpload] = useState<{filename:string; bytes:Uint8Array; sha256:string; operationId:string} | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const active = useRef(true)
  const inFlight = useRef(false)
  useEffect(() => {
    active.current = true
    void client.pendingResourceRevision().then(value => { if (active.current) setPending(value) }).catch(() => undefined)
    void client.pendingResourceReceive().then(value => { if (active.current) setPendingReceive(value) }).catch(() => undefined)
    return () => { active.current = false }
  }, [])
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setNotice('')
    try { await action() }
    catch (error) { if (active.current) { setNotice(error instanceof Error ? error.message : '资料操作失败。'); setPending(await client.pendingResourceRevision().catch(() => pending)); setPendingReceive(await client.pendingResourceReceive().catch(() => pendingReceive)); setImage(null); setOfficePreview(null); if (draft === null) { setPreview(null); setDetail(null) } } }
    finally { inFlight.current = false; if (active.current) setBusy(false) }
  }
  const open = async (id: string) => {
    setDetail(null); setPreview(null); setImage(null); setDraft(null); setOffice(null); setOfficePreview(null)
    const next = await client.resourceDetails(projectId, id)
    if (!active.current) return
    setDetail(next)
    if (!next.current || !next.permissions.some(action => action === 'read' || action === 'download')) return
    if (/\.(png|jpe?g)$/i.test(next.current.filename)) {
      if (!next.permissions.includes('download')) { setNotice('图片预览需要文件获取权限。'); return }
      const file = await copyFile(next)
      if (active.current) setImage(file.uri)
      return
    }
    try {
      const current = await client.resourcePreview(projectId, id, next.current.id)
      if (active.current) setPreview(current)
    } catch (error) { if (active.current) setNotice(error instanceof Error ? error.message : '无法预览，请获取原文件。') }
  }
  const copyFile = async (selected: ServerResourceDetail) => {
    if (!selected.current || !selected.permissions.includes('download')) throw new Error('未获文件获取权限。')
    const bytes = await client.resourceBytes(projectId, selected.resource.id, selected.current, nativeMaterialFiles.digest)
    const directory = new Directory(Paths.cache,'GoodBuddyServer',Crypto.randomUUID())
    directory.create({ intermediates: true, idempotent: true })
    const file = new File(directory,safeFileName(selected.current.filename))
    file.create({ overwrite: false }); file.write(bytes)
    return file
  }
  const save = () => run(async () => {
    if (!detail?.current || draft === null || pending) return
    const bytes = new TextEncoder().encode(draft)
    if (bytes.length > 64_000) throw new Error('轻量修改最多支持 64 KB 文字。')
    const receipt = await client.reviseResource(projectId,detail.resource.id,detail.current.id,Crypto.randomUUID(),draft,await nativeMaterialFiles.digest(bytes))
    if (active.current) { await open(detail.resource.id); setNotice('已保存 Server 版本 ' + receipt.id) }
  })
  const pick = () => run(async () => {
    const result = await DocumentPicker.getDocumentAsync({ multiple:false, copyToCacheDirectory:true })
    if (result.canceled) return
    const asset = result.assets[0]
    const file = new File(asset.uri)
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 10 * 1024 * 1024) throw new Error('请选择不超过 10 MiB 的文件。')
    const bytes = await file.bytes()
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error('文件大小无效。')
    const filename = safeFileName(asset.name), sha256 = await nativeMaterialFiles.digest(bytes)
    if (pendingReceive && (pendingReceive.projectId !== projectId || pendingReceive.filename !== filename || pendingReceive.sha256 !== sha256 || pendingReceive.size !== bytes.length)) throw new Error('请选择原接收操作的同一文件。')
    if (active.current) setUpload({ filename, bytes, sha256, operationId:pendingReceive?.operationId ?? Crypto.randomUUID() })
  })
  const receive = () => run(async () => {
    if (!upload) return
    const receipt = await client.receiveResource(projectId,upload.operationId,upload.filename,upload.bytes,upload.sha256)
    if (active.current) { setUpload(null); setPendingReceive(undefined); await open(receipt.resourceId); setNotice('已接收 Server 原版本 ' + receipt.versionId); onReceived() }
  })
  const resolveReceive = (resume = false) => run(async () => {
    const receipt = await client.resolveResourceReceive(resume)
    if (active.current) { setPendingReceive(undefined); setUpload(null); if (receipt?.projectId === projectId) { await open(receipt.resourceId); onReceived() } setNotice(receipt ? '原文件接收已核对 · ' + receipt.filename : '没有待核对接收') }
  })
  const loadOffice = async () => {
    const result = await client.officeDocuments(projectId)
    if (active.current) { setOfficeRows(result.documents); setOffice(null); setOfficePreview(null); setOfficeChoices(null); if (!result.enabled) setNotice('Server 尚未启用 Office 主存。') }
  }
  const openOffice = (document:ServerOfficeDocument) => run(async()=>{
    setOffice(document);setOfficePreview(null);setDetail(null);setPreview(null);setImage(null)
    const result=await client.officePreview(projectId,document)
    if(active.current)setOfficePreview(result)
  })
  const shown = resources.filter(resource => resource.kind !== 'capability' && resource.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const blocked = disabled || busy
  return <View style={styles.panel}>
    <Text style={styles.heading}>授权资料</Text>
    {canReceive && !upload && (!pendingReceive || pendingReceive.projectId === projectId) && <Pressable accessibilityRole="button" disabled={blocked || draft !== null} style={styles.row} onPress={() => void pick()}><Text>{pendingReceive ? '重新选择原文件' : '选择要接收的文件'}</Text></Pressable>}
    {upload && <View style={styles.panel}><Text>接收至 {scopeName} · {upload.filename} · {upload.bytes.length} B</Text><Text selectable>SHA-256 {upload.sha256}</Text><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void receive()}><Text>{pendingReceive ? '按原操作身份接续接收' : '确认接收到 Server'}</Text></Pressable><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => setUpload(null)}><Text>取消选择</Text></Pressable></View>}
    {pendingReceive && <><Text>待核对接收 · {pendingReceive.filename}</Text><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void resolveReceive()}><Text>核对原文件接收结果</Text></Pressable>{pendingReceive.projectId !== null && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void resolveReceive(true)}><Text>接续原项目接收</Text></Pressable>}</>}
    <TextInput accessibilityLabel="搜索资料" value={query} onChangeText={setQuery} placeholder="按资料名称搜索" style={styles.input}/>
    <Pressable accessibilityRole="button" disabled={blocked || draft !== null} style={styles.row} onPress={() => void run(loadOffice)}><Text>读取 Office 正式文稿</Text></Pressable>
    {officeRows && <>
      {officeRows.filter(row=>row.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(row=><Pressable accessibilityRole="button" disabled={blocked || draft !== null} key={row.id} style={styles.row} onPress={()=>void openOffice(row)}><Text>{row.name} · Office revision {row.revision}</Text></Pressable>)}
      {projectId && canReceive && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{const result=await client.officeDocuments(null);if(active.current)setOfficeChoices(result.documents.filter(row=>row.permissions.manage&&row.owner?.kind==='member'&&!officeRows.some(existing=>existing.id===row.id)))})}><Text>选择本人 Office 文稿加入项目</Text></Pressable>}
      {officeChoices?.map(row=><Pressable accessibilityRole="button" disabled={blocked} key={row.id} style={styles.row} onPress={()=>void run(async()=>{await client.attachOfficeDocument(projectId!,row.id);await loadOffice()})}><Text>加入项目 · {row.name}</Text></Pressable>)}
    </>}
    {office && <View style={styles.panel}><Text style={styles.heading}>{office.name}</Text><Text selectable>Office 原文稿 · revision {office.revision} · {office.size} B</Text>{officePreview&&<Text selectable>{officePreview.text}{officePreview.truncated?'\n（预览已截断）':''}</Text>}<Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{if(!await Sharing.isAvailableAsync())throw new Error('设备分享不可用。');const bytes=await client.officeBytes(projectId,office,nativeMaterialFiles.digest);const directory=new Directory(Paths.cache,'GoodBuddyServer',Crypto.randomUUID());directory.create({intermediates:true,idempotent:true});const file=new File(directory,safeFileName(office.name));file.create({overwrite:false});file.write(bytes);await Sharing.shareAsync(file.uri,{dialogTitle:'传递 Office 原文稿'});if(active.current)setNotice('已核对 Office 原版本并打开系统分享。')})}><Text>获取并传递 Office 原版本</Text></Pressable>{projectId && canReceive && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => Alert.alert('解除项目关联', '原文稿继续保留在 Server Office 主存。', [{text:'取消',style:'cancel'},{text:'解除关联',onPress:()=>void run(async()=>{await client.detachOfficeDocument(projectId,office.id);await loadOffice()})}])}><Text>解除项目文稿关联</Text></Pressable>}</View>}
    {shown.map(resource => <Pressable key={resource.id} accessibilityRole="button" disabled={blocked || draft !== null} onPress={() => void run(() => open(resource.id))} style={styles.row}><Text>{resource.name} · v{resource.version}</Text></Pressable>)}
    {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
    {pending && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void run(async () => { const receipt = await client.resolveResourceRevision(); if (active.current) { setPending(undefined); if (pending.projectId === projectId && detail?.resource.id === pending.resourceId) await open(pending.resourceId); setNotice(receipt ? '原修改已保存 · ' + receipt.id : '原修改已核对') } })}><Text>核对原文稿修改结果</Text></Pressable>}
    {detail && <View style={styles.panel}>
      <Text style={styles.heading}>{detail.resource.name}</Text>
      <Text selectable>Server · {detail.current?.filename ?? '暂无内容版本'}</Text>
      {!!detail.current && <Text selectable>版本 {detail.current.id} · {detail.current.size} B</Text>}
      {image && <Image source={{ uri: image }} resizeMode="contain" style={{ width:'100%', height:240 }}/>}
      {preview && draft === null && <Text selectable>{preview.text}{preview.truncated ? '\n（预览已截断）' : ''}</Text>}
      {detail.current && detail.permissions.includes('download') && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void run(async () => { if (!await Sharing.isAvailableAsync()) throw new Error('设备分享不可用。'); const file = await copyFile(detail); await Sharing.shareAsync(file.uri,{dialogTitle:'传递 Server 文件'}); if (active.current) setNotice('已核对原文件并打开系统分享。') })}><Text>获取并传递原文件</Text></Pressable>}
      {preview?.textEditable && detail.resource.kind === 'document' && detail.permissions.includes('edit') && draft === null && !pending && <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => setDraft(preview.text)}><Text>轻量文字修改</Text></Pressable>}
      {draft !== null && <><TextInput accessibilityLabel="修改文稿" multiline value={draft} onChangeText={setDraft} editable={!blocked && !pending} style={styles.input}/><Pressable accessibilityRole="button" style={styles.row} disabled={blocked || !!pending || draft === preview?.text} onPress={() => void save()}><Text>保存为 Server 新版本</Text></Pressable><Pressable accessibilityRole="button" style={styles.row} disabled={blocked || !!pending} onPress={() => setDraft(null)}><Text>退出修改</Text></Pressable></>}
    </View>}
  </View>
}
const styles = StyleSheet.create({ panel: { gap:8, paddingTop:8 }, heading:{fontSize:16,fontWeight:'600',color:'#15212b'}, input:{minHeight:44,borderColor:'#c8d1da',borderWidth:1,borderRadius:8,padding:10}, row:{minHeight:44,backgroundColor:'#edf2f6',padding:10,borderRadius:8,justifyContent:'center'} })
