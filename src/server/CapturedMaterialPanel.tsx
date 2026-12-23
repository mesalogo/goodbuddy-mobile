import { useEffect, useRef, useState } from 'react'
import { Image, Pressable, StyleSheet, Text, View, TextInput } from 'react-native'
import * as Crypto from 'expo-crypto'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { verifiedImagePart } from '../model/image-input'
import { nativeServerConnection as client } from './native-connection'
import { ServerConnectionError, type ServerNote, type CapturedReceive } from './connection'
import { capturedPreview, matchesCapturedSource, type CapturePreview, type CapturedMaterial } from './captured-material'

export type { CapturedMaterial } from './captured-material'

type Props = {
  material: CapturedMaterial
  projectId: string | null
  scopeName: string
  canReceive: boolean
  disabled: boolean
  onDone: () => void
  onUseForRequest?: () => void
  onBusyChange?: (busy: boolean) => void
}

// A scope or source change must never display previous asynchronous results as the new selection.
export function CapturedMaterialPanel(props: Props) {
  const { material, projectId } = props
  return <CaptureDestination key={JSON.stringify([material.sourceId, material.operationId, material.sha256, projectId])} {...props}/>
}

function CaptureDestination({ material, projectId, scopeName, canReceive, disabled, onDone, onUseForRequest, onBusyChange }: Props) {
  const [saved, setSaved] = useState<CapturedReceive | undefined>()
  const [loaded, setLoaded] = useState(false)
  const [preview, setPreview] = useState<CapturePreview | null>(null)
  const [imageUri, setImageUri] = useState<string | null>(null)
  const [choosingNote, setChoosingNote] = useState(false)
  const [notes, setNotes] = useState<ServerNote[]>([])
  const [caption, setCaption] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const active = useRef(true)

  const readSaved = async () => {
    const value = await client.capturedReceive()
    if (value && !matchesCapturedSource(value, material)) throw new Error('另有待核对的材料：' + value.filename + '。请先接续原材料。')
    if (active.current) { setSaved(value); setLoaded(true) }
    return value
  }

  const verify = async () => {
    if (await nativeMaterialFiles.digest(material.bytes) !== material.sha256) throw new Error('原材料校验失败，请重新打开手机原件。')
  }

  const refresh = async () => {
    setLoaded(false)
    setPreview(null)
    await verify()
    const value = await readSaved()
    if (!active.current) return
    setPreview(capturedPreview(material))
    if (value?.receipt && value.projectId === projectId && value.target === 'note' && !value.noteOperation) {
      setChoosingNote(true)
      setNotes(await client.notes(projectId))
    }
  }

  const run = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    onBusyChange?.(true)
    setNotice('')
    try { await action() }
    catch (error) {
      if (active.current) setNotice(error instanceof Error ? error.message : '保存尚未确认，请核对原操作。')
      // Storage is authoritative even when a write's acknowledgement was lost.
      try { await readSaved() }
      catch { if (active.current) setLoaded(false) }
    } finally {
      running.current = false
      if (active.current) setBusy(false)
      onBusyChange?.(false)
    }
  }

  useEffect(() => {
    active.current = true
    void run(refresh)
    return () => { active.current = false }
  }, [])

  const accept = async (kind: 'resource' | 'note', noteOperation?: CapturedReceive['noteOperation']) => {
    await verify()
    const value = await readSaved()
    if (value && (value.projectId !== projectId || value.target !== kind)) throw new Error('请回到已确认的原空间和保存去向。')
    if (value?.receipt) return value
    const operationId = value?.operationId ?? material.operationId
    const pending = await client.pendingResourceReceive()
    if (pending && (pending.operationId !== operationId || pending.filename !== material.filename || pending.sha256 !== material.sha256 || pending.size !== material.bytes.length || pending.projectId !== projectId)) throw new Error('另有待核对的文件，请先核对原接收。')
    // Older pending note captures may predate selection of the note. Preserve
    // their exact original operation; append will remember the note after receipt.
    const operation = value ?? { sourceId: material.sourceId, operationId, projectId, filename: material.filename, size: material.bytes.length, sha256: material.sha256, target: kind, ...(noteOperation ? { noteOperation } : {}) }
    await client.rememberCapturedReceive(operation)
    if (active.current) setSaved(operation)
    let receipt
    try {
      receipt = await client.receiveResource(projectId, operationId, material.filename, material.bytes, material.sha256)
    } catch (error) {
      if (!value && error instanceof ServerConnectionError && error.status >= 400 && error.status < 500 && error.status !== 408 && !await client.pendingResourceReceive()) await client.clearUnacceptedCapturedReceive(operationId)
      throw error
    }
    const accepted = { ...operation, receipt }
    if (active.current) setSaved(accepted)
    return accepted
  }

  const recover = async (resumeProject = false) => {
    const value = await readSaved()
    if (!value || value.projectId !== projectId) throw new Error('请回到原接收空间及材料。')
    if (resumeProject) {
      const pending = await client.pendingResourceReceive()
      if (pending?.operationId !== value.operationId || pending.projectId !== projectId || pending.sha256 !== value.sha256 || pending.size !== value.size || pending.filename !== value.filename) throw new Error('原项目接收操作不匹配。')
      await client.resolveResourceReceive(true)
    }
    await client.readCapturedReceipt(projectId, value.operationId)
    await refresh()
    if (active.current) setNotice('原文件接收结果已核对。')
  }

  const finish = async () => {
    const value = await readSaved()
    if (!value?.receipt || value.projectId !== projectId) throw new Error('原操作不匹配。')
    await client.finishCapturedReceive(value.operationId)
    if (active.current) onDone()
  }

  const chooseNotes = async () => {
    if (await client.pendingNote()) throw new Error('另有待核对的笔记，请先完成原保存。')
    const rows = await client.notes(projectId)
    if (active.current) { setNotes(rows); setChoosingNote(true) }
  }

  const toggleImage = () => {
    void run(async () => {
      await verify()
      if (active.current) setImageUri(imageUri ? null : verifiedImagePart(material.bytes, material.mimeType).image_url.url)
    })
  }

  const append = async (row?: ServerNote) => {
    let value = await readSaved()
    if (value && value.projectId !== projectId) throw new Error('请回到原接收空间。')
    if (await client.pendingNote() && !value?.noteOperation) throw new Error('另有待核对的笔记，请先完成原保存。')
    if (row && row.projectId !== projectId) throw new Error('笔记不属于当前空间。')
    const op = value?.noteOperation ?? (row ? { noteId: row.id, entryId: Crypto.randomUUID(), revision: row.revision, plainText: caption.trim() || '现场材料：' + material.filename } : undefined)
    if (!op) throw new Error('请选择原笔记。')
    if (!value?.receipt) {
      if (!canReceive) throw new Error('当前空间未授权接收新文件。')
      // Save the selected note identity and caption before the file upload so
      // even a lost upload acknowledgement preserves the whole user's choice.
      await accept('note', op)
      value = await readSaved()
    }
    if (!value?.receipt || value.projectId !== projectId) throw new Error('原文件接收未确认。')
    const attachment = { resourceId: value.receipt.resourceId, versionId: value.receipt.versionId, sha256: value.receipt.sha256 }
    const pending = await client.pendingNote()
    if (pending && (pending.kind !== 'append' || pending.entryId !== op.entryId || pending.noteId !== op.noteId || pending.projectId !== projectId || pending.revision !== op.revision || pending.plainText !== op.plainText || pending.attachment?.resourceId !== attachment.resourceId || pending.attachment?.versionId !== attachment.versionId || pending.attachment?.sha256 !== attachment.sha256)) throw new Error('另有待核对的笔记，请先完成原保存。')
    await client.rememberCapturedNote(value.operationId, op)
    if (active.current) setSaved({ ...value, noteOperation: op })
    try {
      await client.saveNote({ kind: 'append', projectId, ...op, attachment })
    } catch (error) {
      if (error instanceof ServerConnectionError && error.status >= 400 && error.status < 500 && error.status !== 408 && !await client.pendingNote()) {
        await client.clearUnacceptedCapturedNote(value.operationId, op.entryId)
        if (active.current) { setCaption(op.plainText); setChoosingNote(true); setNotes(await client.notes(projectId)) }
      }
      throw error
    }
    await confirmNote()
  }

  const confirmNote = async () => {
    const value = await readSaved()
    if (!value?.noteOperation || value.projectId !== projectId) throw new Error('原笔记操作不匹配。')
    const result = await client.resolveCapturedNote()
    if (active.current) {
      setSaved(undefined)
      setNotice('已将原文件记入「' + result.title + '」。')
      onDone()
    }
  }

  const useForRequest = async () => {
    if (await readSaved()) throw new Error('请先接续已确认的保存。')
    await verify()
    if (capturedPreview(material).kind !== 'text') throw new Error('组织助手当前仅支持可读取的 UTF-8 文字材料。')
    if (active.current) onUseForRequest?.()
  }

  const blocked = disabled || busy || !loaded || !preview
  const scopeMismatch = !!saved && saved.projectId !== projectId
  const receipt = saved?.receipt
  const writable = !blocked && !scopeMismatch && canReceive && material.bytes.length > 0
  const noteInProgress = !!saved?.noteOperation
  return <View style={styles.panel}>
    <Text style={styles.title}>材料保存去向</Text>
    <View style={styles.summary}>
      <Text selectable style={styles.filename}>{material.filename}</Text>
      <Text style={styles.secondaryText}>手机原件 · {material.bytes.length.toLocaleString()} B · {material.mimeType}</Text>
      {preview?.kind === 'text' && <><Text style={styles.tag}>文字可读取</Text><Text selectable numberOfLines={5} style={styles.preview}>{preview.text}</Text></>}
      {preview?.kind === 'image' && <><Text style={styles.secondaryText}>{preview.message}</Text><CaptureButton label={imageUri ? '收起照片' : '预览照片'} disabled={blocked} onPress={toggleImage}/>{imageUri && <Image accessibilityLabel={'原照片 ' + material.filename} source={{uri: imageUri}} style={styles.image} resizeMode="contain" onError={() => {setImageUri(null);setNotice('照片无法显示，手机原件仍保留。')}}/>}</>}
      {preview?.kind === 'file' && <Text style={styles.secondaryText}>{preview.message}</Text>}
      <Text style={styles.tag}>目标空间：{scopeName}</Text>
      <Text style={styles.secondaryText}>选择去向不会删除手机原件。</Text>
    </View>
    {scopeMismatch && <Text accessibilityLiveRegion="polite" style={styles.notice}>尚有此材料的原保存，请返回{saved.projectId === null ? '个人空间' : '原项目'}继续核对。</Text>}
    {!receipt && !scopeMismatch && <>
      {!choosingNote && (!saved || saved.target === 'resource') && <CaptureButton label={saved ? '按原操作接续文件保存' : '保存到文件'} detail={'接收到' + scopeName + '的资料'} disabled={!writable} onPress={() => void run(async () => { await accept('resource'); if(active.current)setNotice('原文件已接收并核对。') })} primary/>}
      {!choosingNote && !noteInProgress && (!saved || saved.target === 'note') && <CaptureButton label="记入魔法笔记" detail="保留原文件及笔记引用" disabled={!writable} onPress={() => void run(chooseNotes)}/>}
      {onUseForRequest && !saved && <CaptureButton label="用于本次请求" detail={preview?.kind === 'text' ? '仅加入当前请求，发送前可移除' : '当前仅支持可读取的文字材料'} disabled={blocked || preview?.kind !== 'text'} onPress={() => void run(useForRequest)}/>}
      {saved && <CaptureButton label="核对原文件接收结果" disabled={blocked} onPress={() => void run(() => recover())}/>}
      {saved && projectId !== null && <CaptureButton label="接续原项目接收" disabled={blocked || !canReceive} onPress={() => void run(() => recover(true))}/>}
      {!canReceive && <Text style={styles.secondaryText}>当前空间未授权接收新文件，可改选获准的空间或保留在手机。</Text>}
    </>}
    {receipt && !scopeMismatch && <>
      <Text style={styles.success}>✓ 文件已保存到{scopeName}</Text>
      {!noteInProgress && !choosingNote && <>
        <CaptureButton primary label="完成保存" disabled={blocked} onPress={() => void run(finish)}/>
        <CaptureButton label="记入魔法笔记" disabled={blocked} onPress={() => void run(chooseNotes)}/>
      </>}
    </>}
    {choosingNote && !scopeMismatch && !noteInProgress && <View style={styles.summary}>
      <Text style={styles.filename}>选择{scopeName}的笔记</Text>
      <Text style={styles.secondaryText}>{receipt ? '追加一条带原文件引用的记录。' : '保存原文件并追加一条带来源的记录。'}</Text>
      <TextInput accessibilityLabel="材料记录说明" style={styles.input} placeholder="记录说明（可选）" multiline maxLength={4000} editable={!blocked} value={caption} onChangeText={setCaption}/>
      {notes.map(row => <CaptureButton key={row.id} label={row.title} detail={'记入此笔记 · ' + row.entryCount + ' 条记录'} disabled={blocked || (!receipt && !canReceive)} onPress={() => void run(() => append(row))}/>)}
      {!notes.length && <Text style={styles.secondaryText}>此空间没有笔记，请先在笔记页新建，再返回刷新。</Text>}
      <CaptureButton label="刷新笔记" disabled={blocked} onPress={() => void run(chooseNotes)}/>
      <CaptureButton label={receipt ? '暂只保存到文件' : '返回选择去向'} disabled={blocked} onPress={() => setChoosingNote(false)}/>
    </View>}
    {noteInProgress && !scopeMismatch && <View style={styles.summary}>
      <Text style={styles.filename}>{receipt ? '原笔记记录待核对' : '原文件及笔记尚未确认'}</Text>
      <Text selectable style={styles.secondaryText}>{saved.noteOperation!.plainText}</Text>
      {receipt && <CaptureButton primary label="核对原笔记保存" disabled={blocked} onPress={() => void run(confirmNote)}/>}
      <CaptureButton label="按原记录身份接续" disabled={blocked || (!receipt && !canReceive)} onPress={() => void run(() => append())}/>
    </View>}
    <View style={styles.evidence}>
      <Text selectable style={styles.secondaryText}>来源标识：{material.sourceId}</Text>
      <Text selectable style={styles.secondaryText}>SHA-256：{material.sha256}</Text>
      {receipt && !scopeMismatch && <Text selectable style={styles.secondaryText}>原文件版本：{receipt.versionId}</Text>}
    </View>
    {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text>}
    {busy && <Text accessibilityLiveRegion="polite" style={styles.secondaryText}>正在核对，请稍候…</Text>}
    {(!loaded || !preview) && !busy && <CaptureButton label="重新核对材料" disabled={disabled} onPress={() => void run(refresh)}/>}
    <CaptureButton label={saved ? '稍后继续（保留原操作）' : '保留手机原件，暂不保存'} disabled={disabled || busy} onPress={onDone}/>
  </View>
}

function CaptureButton({ label, detail, disabled, onPress, primary }: { label: string; detail?: string; disabled: boolean; onPress: () => void; primary?: boolean }) {
  return <Pressable accessibilityRole="button" disabled={disabled} style={[styles.button, primary && styles.primary, disabled && styles.disabled]} onPress={onPress}>
    <Text style={[styles.buttonText, primary && styles.primaryText]}>{label}</Text>
    {detail && <Text style={[styles.secondaryText, primary && styles.primaryText]}>{detail}</Text>}
  </Pressable>
}

const styles = StyleSheet.create({
  panel: { gap: 12, padding: 14, borderRadius: 16, backgroundColor: '#F7F7F5' },
  title: { color: '#202522', fontSize: 20, fontWeight: '700' },
  summary: { gap: 10, padding: 12, borderRadius: 12, backgroundColor: '#fff', borderWidth: 1, borderColor: '#DFE3DF' },
  filename: { color: '#202522', fontSize: 16, fontWeight: '700' },
  secondaryText: { color: '#606963', fontSize: 13, lineHeight: 19 },
  tag: { color: '#16695A', fontSize: 14, fontWeight: '600' },
  preview: { color: '#202522', fontSize: 15, lineHeight: 22 },
  image: { width: '100%', height: 220, backgroundColor: '#F7F7F5', borderRadius: 8 },
  button: { minHeight: 48, gap: 3, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: '#DFE3DF', backgroundColor: '#fff', justifyContent: 'center' },
  primary: { backgroundColor: '#16695A', borderColor: '#16695A' },
  buttonText: { color: '#202522', fontSize: 15, fontWeight: '600' },
  primaryText: { color: '#fff' },
  disabled: { opacity: 0.45 },
  evidence: { gap: 3, paddingHorizontal: 2 },
  success: { color: '#16695A', fontSize: 15, fontWeight: '700' },
  notice: { color: '#202522', fontSize: 14, lineHeight: 21, backgroundColor: '#E8EFEA', padding: 12, borderRadius: 8 },
  input: { minHeight: 60, padding: 12, borderWidth: 1, borderColor: '#DFE3DF', borderRadius: 10, color: '#202522', textAlignVertical: 'top' },
})
