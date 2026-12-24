import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { Directory, File, Paths } from 'expo-file-system'
import * as Crypto from 'expo-crypto'
import * as Sharing from 'expo-sharing'
import * as DocumentPicker from 'expo-document-picker'
import { nativeServerConnection as client } from './native-connection'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { safeFileName } from '../probe/local-materials'
import {
  ServerConnectionError,
  type ServerResource, type ServerResourceDetail, type ServerResourceVersion, type ServerResourcePreview,
  type PendingResourceRevision, type PendingResourceReceive, type ServerOfficeDocument, type ServerOfficePreview,
  type SelectedServerSource
} from './connection'
import { selectResourceVersion, mayEditResourceVersion, referenceResourceVersion, type ResourceVersionReceipt } from './resource-versions'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_TEXT_BYTES = 64_000

type SourceSelection = SelectedServerSource & { name: string; filename: string }
type SiteFile = { detail: ServerResourceDetail; version: ServerResourceVersion | null }
export type ResourceDraft = { resourceId: string; baseVersionId: string; original: string; text: string }
type Upload = { filename: string; bytes: Uint8Array; sha256: string; operationId: string }

type ResourcePanelProps = {
  projectId: string | null
  scopeName: string
  canReceive: boolean
  resources: ServerResource[]
  disabled: boolean
  onReceived: () => void
  onSelectSource?: (source: SourceSelection) => void
  drafts?: Map<string, ResourceDraft>
  draftKey?: string
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function fileType(name: string, fallback: string) {
  const extension = name.match(/\.([a-z0-9]{1,6})$/i)?.[1]?.toLowerCase()
  if (extension && ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(extension)) return '图片'
  if (extension === 'pdf') return 'PDF'
  if (extension && ['doc', 'docx', 'odt'].includes(extension)) return 'Word'
  if (extension && ['xls', 'xlsx', 'ods'].includes(extension)) return '表格'
  if (extension && ['ppt', 'pptx', 'odp'].includes(extension)) return '演示'
  if (extension && ['txt', 'md', 'csv'].includes(extension)) return extension.toUpperCase()
  return fallback
}

function errorText(error: unknown, fallback: string) {
  return error instanceof ServerConnectionError || (error instanceof Error && error.name === 'Error' && error.message.length < 200)
    ? error.message : fallback
}

function denied(error: unknown) {
  return error instanceof ServerConnectionError && [401, 403, 404].includes(error.status)
}

function createTemporaryFile(filename: string, bytes: Uint8Array) {
  const directory = new Directory(Paths.cache, 'GoodBuddyServer', Crypto.randomUUID())
  directory.create({ intermediates: true, idempotent: true })
  const file = new File(directory, safeFileName(filename))
  try {
    file.create({ overwrite: false })
    file.write(bytes)
    return file
  } catch (error) {
    removeTemporaryFile(file)
    throw error
  }
}

function removeTemporaryFile(file: File) {
  // Each temporary file has its own private, random cache directory.
  try { file.parentDirectory.delete() } catch { /* OS cache cleanup can reclaim the file. */ }
}

function Action({ label, onPress, disabled, primary = false }: { label: string; onPress: () => void; disabled?: boolean; primary?: boolean }) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={[styles.action, primary && styles.primary, disabled && styles.disabled]}>
    <Text style={[styles.actionText, primary && styles.primaryText]}>{label}</Text>
  </Pressable>
}

function FileRow({ name, type, subtitle, disabled, onPress }: { name: string; type: string; subtitle: string; disabled: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={`${name}，${type}，${subtitle}`} disabled={disabled} onPress={onPress}
    style={[styles.fileRow, disabled && styles.disabled]}>
    <View style={styles.fileBadge}><Text style={styles.badgeText}>{type}</Text></View>
    <View style={styles.fileLabel}>
      <Text style={styles.fileName} numberOfLines={2}>{name}</Text>
      <Text style={styles.muted}>{subtitle}</Text>
    </View>
    <Text style={styles.chevron}>›</Text>
  </Pressable>
}

function TechnicalDetails({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  return <View style={styles.technical}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.disclosure} onPress={() => setExpanded(!expanded)}>
      <Text style={styles.link}>{expanded ? '收起版本与权限详情' : '版本与权限详情'}</Text>
      <Text style={styles.link}>{expanded ? '−' : '+'}</Text>
    </Pressable>
    {expanded && children}
  </View>
}

export function ResourcePanel(props: ResourcePanelProps) {
  // A scope change must never reuse another project's open file, selection or draft.
  return <ScopedResources key={props.projectId ?? 'personal'} {...props} />
}

function ScopedResources({ projectId, scopeName, canReceive, disabled, onReceived, onSelectSource, drafts, draftKey }: ResourcePanelProps) {
  const [siteRows, setSiteRows] = useState<ServerResource[] | null>(null)
  const [officeRows, setOfficeRows] = useState<ServerOfficeDocument[] | null>(null)
  const [officeChoices, setOfficeChoices] = useState<ServerOfficeDocument[] | null>(null)
  const [directoryError, setDirectoryError] = useState('')
  const [officeError, setOfficeError] = useState('')
  const [officeEnabled, setOfficeEnabled] = useState(true)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<'all'|'document'|'page'|'slide'|'sheet'|'image'|'site'|'meeting'|'note'>('all')
  const [site, setSite] = useState<SiteFile | null>(null)
  const [preview, setPreview] = useState<ServerResourcePreview | null>(null)
  const [image, setImage] = useState<File | null>(null)
  const [office, setOffice] = useState<ServerOfficeDocument | null>(null)
  const [officePreview, setOfficePreview] = useState<ServerOfficePreview | null>(null)
  const [draft, setDraftState] = useState<ResourceDraft | null>(() => draftKey ? drafts?.get(draftKey) ?? null : null)
  const [conflict, setConflict] = useState(false)
  const [pending, setPending] = useState<PendingResourceRevision | undefined>()
  const [pendingReceive, setPendingReceive] = useState<PendingResourceReceive | undefined>()
  const [pendingCaptured, setPendingCaptured] = useState(false)
  const [pendingLoaded, setPendingLoaded] = useState(false)
  const [upload, setUpload] = useState<Upload | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const active = useRef(true)
  const inFlight = useRef(false)
  const setDraft = (value: ResourceDraft | null) => {
    if (draftKey && drafts) {
      if (value) drafts.set(draftKey, value)
      else drafts.delete(draftKey)
    }
    if (active.current) setDraftState(value)
  }

  const syncPending = async () => {
    const revision = await client.pendingResourceRevision()
    const receive = await client.pendingResourceReceive()
    const captured = await client.capturedReceive()
    if (active.current) {
      setPending(revision)
      setPendingReceive(receive)
      setPendingCaptured(!!receive && captured?.operationId === receive.operationId)
      setPendingLoaded(true)
    }
  }
  const closeFile = () => {
    setSite(null)
    setPreview(null)
    setImage(null)
    setOffice(null)
    setOfficePreview(null)
  }
  const run = async (action: () => Promise<unknown>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    setNotice('')
    try { await action() }
    catch (error) {
      if (active.current) {
        setFailure(errorText(error, '资料操作失败，请重试。'))
        if (denied(error)) {
          closeFile()
          if (draft) setConflict(true)
          await loadDirectory()
        }
        await syncPending().catch(() => { if (active.current) setPendingLoaded(false) })
      }
    } finally {
      inFlight.current = false
      if (active.current) setBusy(false)
    }
  }
  const loadOffice = async () => {
    setOfficeRows(null)
    setOfficeError('')
    setOfficeChoices(null)
    try {
      const result = await client.officeDocuments(projectId)
      if (active.current) {
        setOfficeRows(result.documents.filter(row => row.permissions.read))
        setOfficeEnabled(result.enabled)
      }
    } catch (error) {
      if (active.current) setOfficeError(errorText(error, 'Office 正式文稿读取失败。'))
    }
  }
  const loadDirectory = async () => {
    setSiteRows(null)
    setDirectoryError('')
    setOfficeRows(null)
    setOfficeError('')
    try {
      const result = await client.projectResources(projectId)
      if (active.current) setSiteRows(result)
    } catch (error) {
      if (active.current) setDirectoryError(errorText(error, '授权资料读取失败。'))
    }
    if (active.current) await loadOffice()
  }
  const refresh = () => run(async () => {
    closeFile()
    await loadDirectory()
    await syncPending()
    if (draft && active.current) {
      const current = await readSite(draft.resourceId)
      // A reopened draft keeps its original base if that version remains current.
      if (active.current) setConflict(current?.id !== draft.baseVersionId)
    }
  })
  useEffect(() => {
    active.current = true
    void refresh()
    return () => { active.current = false }
  }, [])
  useEffect(() => () => { if (image) removeTemporaryFile(image) }, [image])

  const readSite = async (id: string, pinned?: ResourceVersionReceipt) => {
    closeFile()
    const detail = await client.resourceDetails(projectId, id)
    if (!active.current) return
    const version = selectResourceVersion(detail, pinned)
    setSite({ detail, version })
    if (!version || !detail.permissions.some(action => action === 'read' || action === 'download')) return
    if (/\.(png|jpe?g|gif|webp)$/i.test(version.filename)) {
      if (!detail.permissions.includes('download')) {
        setNotice('图片预览需要文件获取权限。')
        return version
      }
      const bytes = await client.resourceBytes(projectId, id, version, nativeMaterialFiles.digest)
      if (active.current) setImage(createTemporaryFile(version.filename, bytes))
      return version
    }
    try {
      const result = await client.resourcePreview(projectId, id, version.id)
      if (active.current) setPreview(result)
    } catch (error) {
      if (denied(error)) throw error
      if (active.current) setFailure(errorText(error, '此文件暂不能预览，可按授权获取原件。'))
    }
    return version
  }
  const readOffice = async (document: ServerOfficeDocument) => {
    closeFile()
    setOffice(document)
    try {
      const result = await client.officePreview(projectId, document)
      if (active.current) setOfficePreview(result)
    } catch (error) {
      if (denied(error)) throw error
      if (active.current) setFailure(errorText(error, '此文稿暂不能预览，可获取原文稿。'))
    }
  }
  const readReceipt = async (resourceId: string, version: ResourceVersionReceipt, message: string) => {
    if (!active.current) return
    setNotice(message)
    // Never present a later version as the confirmed result of the original operation.
    try { await readSite(resourceId, version) }
    catch (error) {
      if (active.current) {
        closeFile()
        setFailure('原操作已确认，但暂不能打开该版本。' + errorText(error, '请刷新资料。'))
      }
    }
    if (active.current) {
      try {
        const rows = await client.projectResources(projectId)
        if (active.current) { setSiteRows(rows); setDirectoryError('') }
      }
      catch (error) {
        if (active.current) {
          setSiteRows(null)
          setDirectoryError(errorText(error, '原操作已确认，但资料目录尚未刷新。'))
        }
      }
      if (active.current) onReceived()
    }
  }
  const save = () => run(async () => {
    if (!draft || conflict || !site?.version || site.version.id !== draft.baseVersionId || site.detail.resource.id !== draft.resourceId) return
    const bytes = new TextEncoder().encode(draft.text)
    if (bytes.length > MAX_TEXT_BYTES || draft.text.includes('\u0000')) throw new Error('轻量修改只支持 64 KB 以内的有效 UTF-8 文字。')
    if (await client.pendingResourceRevision()) throw new Error('请先核对原文稿修改结果。')
    let receipt
    try {
      receipt = await client.reviseResource(projectId, draft.resourceId, draft.baseVersionId, Crypto.randomUUID(), draft.text, await nativeMaterialFiles.digest(bytes))
    } catch (error) {
      if (active.current && error instanceof ServerConnectionError && error.status === 409) {
        setConflict(true)
        // The local draft stays intact; the user must review the newest version before rebasing it.
        try { await readSite(draft.resourceId) } catch { if (active.current) closeFile() }
      }
      throw error
    }
    setDraft(null)
    if (active.current) {
      setConflict(false)
      setPending(undefined)
      await readReceipt(receipt.resourceId, receipt, '修改已保存为 Server 新版本。')
    }
  })
  const resolveRevision = () => run(async () => {
    const original = await client.pendingResourceRevision()
    if (!original) { setPending(undefined); return }
    if (original.projectId !== projectId) throw new Error('请返回原修改空间核对。')
    const matchesDraft = draft?.resourceId === original.resourceId && draft.baseVersionId === original.baseVersionId &&
      await nativeMaterialFiles.digest(new TextEncoder().encode(draft.text)) === original.sha256
    const receipt = await client.resolveResourceRevision()
    if (receipt && matchesDraft) setDraft(null)
    if (active.current && receipt) {
      setConflict(!!draft && !matchesDraft)
      setPending(undefined)
      if (draft && !matchesDraft) {
        setNotice('原修改已核对，另有本地修改仍保留。')
        await readSite(draft.resourceId)
      } else {
        await readReceipt(receipt.resourceId, receipt, '已核对原修改，版本保存成功。')
      }
    }
  })
  const pick = () => run(async () => {
    const original = await client.pendingResourceReceive()
    const captured = await client.capturedReceive()
    if (original && (original.projectId !== projectId || captured?.operationId === original.operationId)) throw new Error('请返回原接收空间或现场材料核对。')
    const result = await DocumentPicker.getDocumentAsync({ multiple: false, copyToCacheDirectory: true })
    if (result.canceled) return
    const asset = result.assets[0]
    const file = new File(asset.uri)
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_FILE_BYTES) throw new Error('请选择不超过 10 MiB 的非空文件。')
    const bytes = await file.bytes()
    if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error('文件大小无效。')
    const filename = safeFileName(asset.name)
    const sha256 = await nativeMaterialFiles.digest(bytes)
    if (original && (original.filename !== filename || original.sha256 !== sha256 || original.size !== bytes.length)) throw new Error('请选择原接收操作的同一文件。')
    if (active.current) setUpload({ filename, bytes, sha256, operationId: original?.operationId ?? Crypto.randomUUID() })
  })
  const receive = () => run(async () => {
    if (!upload || !canReceive) return
    const receipt = await client.receiveResource(projectId, upload.operationId, upload.filename, upload.bytes, upload.sha256)
    if (active.current) {
      setUpload(null)
      setPendingReceive(undefined)
      await readReceipt(receipt.resourceId, { id: receipt.versionId, filename: receipt.filename, size: receipt.size, sha256: receipt.sha256 }, '原文件已接收至 Server。')
    }
  })
  const resolveReceive = (resume = false) => run(async () => {
    const original = await client.pendingResourceReceive()
    if (!original) { setPendingReceive(undefined); return }
    if (original.projectId !== projectId) throw new Error('请返回原接收空间核对。')
    const receipt = await client.resolveResourceReceive(resume)
    if (active.current && receipt) {
      setPendingReceive(undefined)
      setUpload(null)
      await readReceipt(receipt.resourceId, { id: receipt.versionId, filename: receipt.filename, size: receipt.size, sha256: receipt.sha256 }, '已核对原文件接收结果。')
    }
  })
  const share = (filename: string, readBytes: () => Promise<Uint8Array>) => run(async () => {
    if (!await Sharing.isAvailableAsync()) throw new Error('此设备暂不支持系统文件分享。')
    const bytes = await readBytes()
    if (!active.current) return
    const file = createTemporaryFile(filename, bytes)
    // The chosen app may consume this URI after the share sheet returns; keep the copy in OS-managed cache.
    await Sharing.shareAsync(file.uri, { dialogTitle: '传递 Server 原文件' })
    if (active.current) setNotice('原版本文件已获取并校验，已打开系统分享。是否送达由接收应用确认。')
  })
  const returnToList = () => {
    closeFile()
    setNotice('')
    setFailure('')
  }

  const blocked = disabled || busy
  const selection = site?.version
  const detail = site?.detail
  const currentVersion = !!selection && selection.id === detail?.current?.id
  const canEdit = !!detail && mayEditResourceVersion(detail, selection ?? null, preview)
  const source = detail && selection ? referenceResourceVersion(detail, selection) : null
  const needle = query.trim().toLocaleLowerCase()
  const shown = (siteRows ?? []).filter(row => row.kind !== 'capability' && row.name.toLocaleLowerCase().includes(needle) && (category === 'all' || (category === 'note' ? /note|笔记/i.test(row.name) : category === 'image' ? /\.(png|jpe?g|gif|webp)$/i.test(row.name) : category === 'page' ? /\.pdf$/i.test(row.name) : category === 'slide' ? /\.(ppt|pptx)$/i.test(row.name) : category === 'sheet' ? /\.(xls|xlsx|csv)$/i.test(row.name) : category === 'site' ? /https?:|site|网页/i.test(row.name) : category === 'meeting' ? /meeting|会议|memo/i.test(row.name) : true)))
  const shownOffice = (officeRows ?? []).filter(row => row.name.toLocaleLowerCase().includes(needle))
  const inDetail = !!site || !!office || draft !== null
  const directoryLoading = (siteRows === null && !directoryError) || (officeRows === null && !officeError)
  const pendingInScope = pending?.projectId === projectId
  const receiveInScope = pendingReceive?.projectId === projectId
  const dirty = draft !== null && draft.original !== draft.text

  return <View style={styles.panel}>
    <View style={styles.headingRow}>
      <View style={styles.fileLabel}>
        <Text style={styles.heading}>资料</Text>
        <Text style={styles.muted}>{scopeName} · Server 文件与文稿</Text>
      </View>
      {!inDetail && <Action label="刷新" disabled={blocked || !!upload} onPress={() => void refresh()} />}
      {inDetail && !draft && <Action label="返回资料" disabled={blocked} onPress={returnToList} />}
    </View>

    {busy && <View style={styles.statusRow}><ActivityIndicator color="#28658b" /><Text accessibilityLiveRegion="polite" style={styles.muted}>正在处理…</Text></View>}
    {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text>}
    {!!failure && <Text accessibilityLiveRegion="polite" style={styles.warning}>{failure}</Text>}
    {!pendingLoaded && !busy && <View style={styles.card}>
      <Text style={styles.muted}>尚未读取原操作状态。确认后才能接收或修改文件。</Text>
      <Action label="核对操作状态" disabled={blocked} onPress={() => void run(syncPending)} />
    </View>}
    {pending && <View style={styles.card}>
      <Text style={styles.cardTitle}>有一项文稿修改待核对</Text>
      <Text style={styles.muted}>{pendingInScope ? '保存结果尚未确认，请先查询原修改结果。' : '请返回原修改空间，查询原操作结果。'}</Text>
      {pendingInScope && <Action label="核对原文稿修改结果" disabled={blocked} onPress={() => void resolveRevision()} />}
    </View>}
    {pendingReceive && <View style={styles.card}>
      <Text style={styles.cardTitle}>有一项文件接收待核对</Text>
      <Text style={styles.muted}>{receiveInScope ? pendingReceive.filename : '请返回原接收空间。'}</Text>
      {pendingCaptured && <Text style={styles.muted}>请返回现场材料入口接续原保存去向。</Text>}
      {receiveInScope && !pendingCaptured && <>
        <Action label="核对原文件接收结果" disabled={blocked || !!draft} onPress={() => void resolveReceive()} />
        {projectId !== null && canReceive && <Action label="接续原项目接收" disabled={blocked || !!draft} onPress={() => void resolveReceive(true)} />}
      </>}
    </View>}

    {!inDetail && <>
      {!upload && canReceive && (!pendingReceive || receiveInScope && !pendingCaptured) && <Action
        label={pendingReceive ? '重新选择原文件' : '接收文件 · 最大 10 MiB'} primary disabled={blocked || !pendingLoaded} onPress={() => void pick()} />}
      {upload && <View style={styles.card}>
        <Text style={styles.cardTitle}>接收至 {scopeName}</Text>
        <Text style={styles.fileName}>{upload.filename}</Text>
        <Text style={styles.muted}>{formatSize(upload.bytes.length)} · 原文件将保存至 Server</Text>
        <TechnicalDetails key={upload.operationId}><Text selectable style={styles.technicalText}>SHA-256 {upload.sha256}</Text></TechnicalDetails>
        <Action label={pendingReceive ? '按原操作身份接续接收' : '确认接收到 Server'} primary disabled={blocked || !canReceive || !pendingLoaded} onPress={() => void receive()} />
        <Action label="取消选择" disabled={blocked} onPress={() => setUpload(null)} />
      </View>}
      <TextInput accessibilityLabel="搜索资料" value={query} onChangeText={setQuery} placeholder="搜索文件或文稿名称" placeholderTextColor="#697987" style={styles.input} returnKeyType="search" />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.categoryRow}>
        {([['all','全部'],['document','文档'],['page','页面'],['slide','幻灯片'],['sheet','电子表格'],['image','图像'],['site','站点'],['meeting','会议'],['note','笔记']] as const).map(([id,label])=><Action key={id} label={label} disabled={blocked} primary={category===id} onPress={()=>setCategory(id)}/>) }
      </ScrollView>
      {!!directoryError && <Text style={styles.warning}>文件目录读取失败：{directoryError}</Text>}
      {shown.length > 0 && <Text style={styles.sectionLabel}>文件 · {shown.length}</Text>}
      {shown.map(resource => <FileRow key={resource.id} name={resource.name} type={fileType(resource.name, resource.kind === 'document' ? '文稿' : '资料')}
        subtitle={`版本 ${resource.version}`} disabled={blocked || !!upload} onPress={() => void run(() => readSite(resource.id))} />)}
      {!!officeError && <Text style={styles.warning}>Office 目录读取失败：{officeError}</Text>}
      {shownOffice.length > 0 && <Text style={styles.sectionLabel}>Office 正式文稿 · {shownOffice.length}</Text>}
      {shownOffice.map(document => <FileRow key={document.id} name={document.name} type={fileType(document.name, 'Office')}
        subtitle={`Office · 版本 ${document.revision} · ${formatSize(document.size)}`} disabled={blocked || !!upload} onPress={() => void run(() => readOffice(document))} />)}
      {!directoryLoading && !shown.length && !shownOffice.length && !directoryError && !officeError && <View style={styles.empty}>
        <Text style={styles.cardTitle}>{needle ? '没有匹配的资料' : '此空间暂无可访问资料'}</Text>
        <Text style={styles.muted}>{needle ? '试试其他名称。' : canReceive ? '可以接收一份文件，或由 Desktop 添加资料。' : '可向项目负责人申请接收资料或授权。'}</Text>
      </View>}
      {directoryLoading && !busy && <Text style={styles.muted}>正在读取授权目录…</Text>}
      {!officeEnabled && <Text style={styles.muted}>Server 尚未启用 Office 主存。</Text>}
      {projectId && canReceive && officeRows && officeEnabled && <>
        <Action label={officeChoices ? '取消选择 Office 文稿' : '加入本人 Office 文稿'} disabled={blocked || !!upload} onPress={() => {
          if (officeChoices) { setOfficeChoices(null); return }
          void run(async () => {
            const result = await client.officeDocuments(null)
            if (active.current) setOfficeChoices(result.documents.filter(row => row.permissions.manage && row.owner?.kind === 'member' && !officeRows.some(existing => existing.id === row.id)))
          })
        }} />
        {officeChoices?.length === 0 && <Text style={styles.muted}>暂无可加入的本人 Office 文稿。</Text>}
        {officeChoices?.map(document => <FileRow key={document.id} name={document.name} type="Office" subtitle="点击确认加入此项目" disabled={blocked} onPress={() => Alert.alert('加入项目', `将「${document.name}」关联到 ${scopeName}，原文稿保持在 Office 主存。`, [
          { text: '取消', style: 'cancel' }, { text: '确认加入', onPress: () => void run(async () => { await client.attachOfficeDocument(projectId, document.id); await loadOffice() }) }
        ])} />)}
      </>}
    </>}

    {site && <View style={styles.card}>
      <Text style={styles.detailTitle}>{site.detail.resource.name}</Text>
      {selection && <>
        <Text style={styles.muted}>{selection.filename} · {formatSize(selection.size)}</Text>
        <Text style={styles.version}>{currentVersion ? `当前版本 ${site.detail.resource.version}` : '原操作确认版本'} · {fileType(selection.filename, '文件')}</Text>
        {!currentVersion && !draft && <Action label="查看当前最新版本" disabled={blocked} onPress={() => void run(() => readSite(site.detail.resource.id))} />}
      </>}
      {!selection && <Text style={styles.muted}>暂无可读内容版本，或需要相应文件权限。</Text>}
      {selection && !draft && <>
        {site.detail.permissions.includes('download') && <Action label="获取并传递原文件" primary disabled={blocked} onPress={() => void share(selection.filename, () => client.resourceBytes(projectId, site.detail.resource.id, selection, nativeMaterialFiles.digest))} />}
        {!site.detail.permissions.includes('download') && <Text style={styles.muted}>当前未获文件下载权限。</Text>}
        {canEdit && !pending && <Action label="轻量文字修改" disabled={blocked || !pendingLoaded} onPress={() => {
          if (preview) setDraft({ resourceId: site.detail.resource.id, baseVersionId: selection.id, original: preview.text, text: preview.text })
        }} />}
        {onSelectSource && source && <Action label="引用此版本到对话" disabled={blocked} onPress={() => onSelectSource(source)} />}
        {!onSelectSource && source && <Text style={styles.muted}>可在当前空间的对话中选择资料引用。</Text>}
      </>}
      {image && !draft && <Image accessibilityLabel={selection?.filename ?? '原文件图片预览'} source={{ uri: image.uri }} resizeMode="contain" style={styles.image} onError={() => {
        setImage(null); setFailure('图片暂不能预览，可获取原文件。')
      }} />}
      {preview && (!draft || conflict) && <View style={styles.preview}>
        <Text style={styles.sectionLabel}>{conflict ? 'Server 最新版本' : '内容预览'}</Text>
        <Text selectable style={styles.bodyText}>{preview.text || '（空文稿）'}</Text>
        {preview.truncated && <Text style={styles.muted}>预览已截断，请获取原文件查看完整内容。</Text>}
      </View>}
      <TechnicalDetails key={selection?.id ?? site.detail.resource.id}>
        <Text selectable style={styles.technicalText}>资源 ID：{site.detail.resource.id}</Text>
        {selection && <>
          <Text selectable style={styles.technicalText}>版本 ID：{selection.id}</Text>
          <Text selectable style={styles.technicalText}>SHA-256：{selection.sha256}</Text>
          {!!selection.createdAt && <Text selectable style={styles.technicalText}>版本时间：{selection.createdAt}</Text>}
        </>}
        <Text style={styles.technicalText}>授权：{site.detail.permissions.map(action => ({ discover: '发现', read: '读取', download: '下载', edit: '修改', answer: 'AI 引用' })[action]).join('、')}</Text>
      </TechnicalDetails>
    </View>}
    {draft && <View style={styles.card}>
      <Text style={styles.cardTitle}>{conflict ? '保留的本地修改' : '轻量文字修改'}</Text>
      <Text style={styles.muted}>{conflict ? '原文稿版本或授权可能已有变化。请先核对最新版本，确认后再保存本地修改。' : '保存会追加一个新版本，原版本继续保留。'}</Text>
      {conflict && preview && detail?.resource.id === draft.resourceId && <TechnicalDetails key={draft.baseVersionId}>
        <Text style={styles.sectionLabel}>原编辑基准</Text>
        <Text selectable style={styles.technicalText}>版本 ID：{draft.baseVersionId}</Text>
        <Text selectable style={styles.bodyText}>{draft.original || '（空文稿）'}</Text>
      </TechnicalDetails>}
      <TextInput accessibilityLabel="修改文稿" multiline value={draft.text} onChangeText={text => setDraft({ ...draft, text })} editable={!blocked && !pending} style={[styles.input, styles.editor]} />
      {conflict && <>
        <Action label="读取最新版本" disabled={blocked || !!pending} onPress={() => void run(() => readSite(draft.resourceId))} />
        {canEdit && detail?.resource.id === draft.resourceId && preview && selection && <Action label="已核对，以此版本继续修改" disabled={blocked || !!pending} onPress={() => Alert.alert('确认新的编辑基准', '保存前请检查本地修改是否包含需要保留的最新正文。', [
          { text: '取消', style: 'cancel' }, { text: '确认', onPress: () => {
            setDraft({ ...draft, baseVersionId: selection.id, original: preview.text }); setConflict(false); setFailure('')
          } }
        ])} />}
      </>}
      {!conflict && !site && <Action label="重新核对文稿" disabled={blocked || !!pending} onPress={() => void run(async () => { await readSite(draft.resourceId); if (active.current) setConflict(true) })} />}
      <Action label="保存为 Server 新版本" primary disabled={blocked || !pendingLoaded || !!pending || conflict || !canEdit || !dirty || selection?.id !== draft.baseVersionId || detail?.resource.id !== draft.resourceId} onPress={() => void save()} />
      <Action label="退出修改" disabled={blocked || !!pending} onPress={() => {
        const discard = () => { setDraft(null); setConflict(false); setFailure('') }
        if (dirty) Alert.alert('退出修改', '本次未保存的文字修改将被放弃。', [{ text: '继续修改', style: 'cancel' }, { text: '放弃修改', style: 'destructive', onPress: discard }])
        else discard()
      }} />
    </View>}
    {office && <View style={styles.card}>
      <Text style={styles.detailTitle}>{office.name}</Text>
      <Text style={styles.version}>Office 正式文稿 · 版本 {office.revision} · {formatSize(office.size)}</Text>
      {office.permissions.read && <Action label="获取并传递 Office 原版本" primary disabled={blocked || office.size > 20 * 1024 * 1024} onPress={() => void share(office.name, () => client.officeBytes(projectId, office, nativeMaterialFiles.digest))} />}
      {office.size > 20 * 1024 * 1024 && <Text style={styles.muted}>手机获取 Office 文稿限 20 MiB，请在 Desktop 获取。</Text>}
      <Text style={styles.muted}>如需修改格式、结构或内容，请在 Desktop 打开原 Office 文稿。</Text>
      {officePreview && <View style={styles.preview}>
        <Text style={styles.sectionLabel}>文本预览</Text>
        <Text selectable style={styles.bodyText}>{officePreview.text || '（无可提取文本）'}</Text>
        {officePreview.truncated && <Text style={styles.muted}>预览已截断，请获取原文稿查看完整内容。</Text>}
      </View>}
      {projectId && canReceive && <Action label="解除项目文稿关联" disabled={blocked} onPress={() => Alert.alert('解除项目关联', '原文稿继续保留在 Server Office 主存。', [
        { text: '取消', style: 'cancel' }, { text: '解除关联', onPress: () => void run(async () => { await client.detachOfficeDocument(projectId, office.id); closeFile(); await loadOffice() }) }
      ])} />}
      <TechnicalDetails key={office.id + ':' + office.revision}>
        <Text selectable style={styles.technicalText}>Office 文稿 ID：{office.id}</Text>
        <Text selectable style={styles.technicalText}>SHA-256：{office.digest}</Text>
        <Text style={styles.technicalText}>授权：{[office.permissions.read && '读取', office.permissions.edit && '修改', office.permissions.manage && '管理'].filter(Boolean).join('、')}</Text>
      </TechnicalDetails>
    </View>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 12, paddingVertical: 8 },
  headingRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  heading: { fontSize: 24, fontWeight: '700', color: '#15212b' },
  detailTitle: { fontSize: 20, fontWeight: '700', color: '#15212b' },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#15212b' },
  card: { gap: 10, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#dce4eb', backgroundColor: '#fff' },
  sectionLabel: { fontSize: 13, fontWeight: '600', color: '#526575' },
  categoryRow: { gap: 8, paddingVertical: 2 },
  muted: { fontSize: 13, lineHeight: 19, color: '#526575' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  notice: { fontSize: 14, lineHeight: 21, color: '#205d49', backgroundColor: '#edf7f1', padding: 12, borderRadius: 8 },
  warning: { fontSize: 14, lineHeight: 21, color: '#85431b', backgroundColor: '#fff5e4', padding: 12, borderRadius: 8 },
  action: { minHeight: 44, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8, backgroundColor: '#edf2f6', justifyContent: 'center', alignItems: 'center' },
  actionText: { fontSize: 14, fontWeight: '600', color: '#21587c', textAlign: 'center' },
  primary: { backgroundColor: '#1f5f8b' },
  primaryText: { color: '#fff' },
  disabled: { opacity: 0.5 },
  input: { minHeight: 48, borderColor: '#c8d1da', borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 15, color: '#15212b', backgroundColor: '#fff' },
  editor: { minHeight: 180, textAlignVertical: 'top', lineHeight: 23 },
  fileRow: { flexDirection: 'row', alignItems: 'center', minHeight: 64, padding: 10, gap: 12, borderWidth: 1, borderColor: '#e0e6ec', borderRadius: 10, backgroundColor: '#fff' },
  fileBadge: { width: 48, minHeight: 48, padding: 3, borderRadius: 8, backgroundColor: '#eaf2f8', justifyContent: 'center', alignItems: 'center' },
  badgeText: { color: '#28658b', fontSize: 12, fontWeight: '700' },
  fileLabel: { flex: 1, gap: 3 },
  fileName: { fontSize: 15, fontWeight: '600', color: '#15212b' },
  chevron: { fontSize: 24, color: '#526575' },
  version: { fontSize: 13, fontWeight: '600', color: '#28658b' },
  image: { width: '100%', height: 240, backgroundColor: '#f5f7f9', borderRadius: 8 },
  preview: { gap: 10, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#dce4eb' },
  bodyText: { fontSize: 16, lineHeight: 25, color: '#233342' },
  technical: { gap: 5, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#dce4eb' },
  technicalText: { fontSize: 12, lineHeight: 18, color: '#526575' },
  disclosure: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 44 },
  link: { fontSize: 13, color: '#21587c', fontWeight: '600' },
  empty: { gap: 8, padding: 20, borderRadius: 10, backgroundColor: '#f4f7f9' }
})
