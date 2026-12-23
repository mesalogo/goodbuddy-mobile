import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import * as Crypto from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'
import { nativeServerConnection as client } from './native-connection'
import { nativeMaterialFiles } from '../probe/native-material-files'
import { ServerConnectionError, type ServerWorkspace, type WorkspaceProvider, type WorkspaceRead } from './connection'
import { decodePendingWorkspaceRead, prepareWorkspaceRead, recoverWorkspaceRead, workspaceReadStorageKey, type PendingWorkspaceRead } from './workspace-read-recovery'

const storageOptions: SecureStore.SecureStoreOptions = {
  keychainService: 'goodbuddy.workspace-read',
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

function describeError(error: unknown) {
  if (error instanceof ServerConnectionError) {
    if (error.code === 'WORKSPACE_BINDING_CHANGED') return '工作区授权或设备身份已变化，请重新发现。'
    if (error.code === 'WORKSPACE_UNAVAILABLE') return '工作区当前不可用，可能尚未准备、授权已变化、设备离线或文件无法读取。'
    if (error.status === 401 || error.status === 403) return '当前身份或空间没有相应权限，请核对接入与授权。'
  }
  return error instanceof Error ? error.message : '工作区暂不可用，请核对原状态。'
}

function WorkspaceDetails({ workspace, result }: { workspace: ServerWorkspace; result?: WorkspaceRead }) {
  const [expanded, setExpanded] = useState(false)
  return <>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.link} onPress={() => setExpanded(value => !value)}>
      <Text style={styles.linkText}>{expanded ? '收起来源与校验详情' : '来源与校验详情'}</Text>
    </Pressable>
    {expanded && <View style={styles.details}>
      <Text selectable style={styles.meta}>Host 指纹 · {workspace.hostKey}</Text>
      <Text selectable style={styles.meta}>Agent 安装身份 · {workspace.agentInstallationId}</Text>
      <Text selectable style={styles.meta}>Agent 程序摘要 · {workspace.agentBinaryDigest}</Text>
      <Text selectable style={styles.meta}>工作区身份 · {workspace.workspaceIdentity}</Text>
      <Text selectable style={styles.meta}>工作区代次 · {workspace.generation}</Text>
      {result && <>
        <Text selectable style={styles.meta}>文件 SHA256 · {result.digest}</Text>
        <Text selectable style={styles.meta}>读取请求 · {result.requestId}</Text>
        <Text style={styles.meta}>本次读取连接已释放</Text>
      </>}
    </View>}
  </>
}

export function ServerWorkspacePanel({ projectId, conversationId, disabled, onRead, onBusyChange }: { projectId: string | null; conversationId: string; disabled: boolean; onRead: () => Promise<unknown>; onBusyChange?: (busy: boolean) => void }) {
  const [expanded, setExpanded] = useState(false)
  const [providers, setProviders] = useState<WorkspaceProvider[] | null>(null)
  const [provider, setProvider] = useState<WorkspaceProvider | null>(null)
  const [workspaces, setWorkspaces] = useState<ServerWorkspace[] | null>(null)
  const [workspace, setWorkspace] = useState<ServerWorkspace | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const [result, setResult] = useState<WorkspaceRead | null>(null)
  const [notice, setNotice] = useState('')
  const [unconfirmed, setUnconfirmed] = useState<PendingWorkspaceRead | null>(null)
  const [checkedMissing, setCheckedMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(true)
  const pending = useRef(false)
  const unavailable = useRef(disabled)
  const notifyBusy = useRef(onBusyChange)
  unavailable.current = disabled
  notifyBusy.current = onBusyChange
  useEffect(() => {
    active.current = true
    return () => { active.current = false; if (pending.current) notifyBusy.current?.(false) }
  }, [])

  // The parent can refresh or change authorization independently; do not retain a stale preview.
  useEffect(() => {
    if (!disabled) return
    setExpanded(false)
    setResult(null)
    setProviders(null)
    setProvider(null)
    setWorkspaces(null)
    setWorkspace(null)
    setPath(null)
  }, [disabled])

  const blocked = disabled || busy
  const run = async (action: () => Promise<void>) => {
    if (disabled || pending.current) return
    pending.current = true
    setBusy(true)
    notifyBusy.current?.(true)
    setNotice('')
    try { await action() }
    catch (error) {
      if (active.current) { clearSelection(); setNotice(describeError(error)) }
    }
    finally {
      pending.current = false
      if (active.current) { setBusy(false); notifyBusy.current?.(false) }
    }
  }

  const clearSelection = () => {
    setProviders(null)
    setProvider(null)
    setWorkspaces(null)
    setWorkspace(null)
    setPath(null)
    setResult(null)
  }

  const readStorageKey = async () => {
    const connection = await client.stored()
    if (!connection?.memberId) throw new Error('请先连接组织 Server。')
    return workspaceReadStorageKey(connection.deviceId, conversationId)
  }

  const discover = async () => {
    clearSelection()
    setCheckedMissing(false)
    const key = await readStorageKey()
    const saved = await SecureStore.getItemAsync(key, storageOptions)
    const original = saved ? decodePendingWorkspaceRead(saved) : null
    if (!active.current || unavailable.current) return
    setUnconfirmed(original)
    if (original) return
    const rows = await client.workspaceProviders(projectId)
    if (active.current && !unavailable.current) {
      setProviders(rows)
      if (!rows.length) setNotice('当前空间暂无获授权的只读工作区，请联系管理员。')
    }
  }

  const chooseProvider = (row: WorkspaceProvider) => run(async () => {
    setProvider(row)
    setWorkspaces(null)
    setWorkspace(null)
    setPath(null)
    setResult(null)
    const rows = await client.workspaces(projectId, row.id)
    if (!active.current || unavailable.current) return
    setWorkspaces(rows)
    if (!rows.length) setNotice('提供端尚未准备工作区，请重新发现。')
    if (rows.length === 1) setWorkspace(rows[0])
  })

  const finishRead = async (key: string, receipt: WorkspaceRead) => {
    if (!active.current || unavailable.current) return
    await SecureStore.deleteItemAsync(key, storageOptions)
    if (!active.current) return
    clearSelection()
    setUnconfirmed(null)
    setCheckedMissing(false)
    if (unavailable.current) return
    setResult(receipt)
    setNotice('已收到原文件，字节与读取身份已核对。')
    try {
      const current = await onRead()
      if (active.current && current && typeof current === 'object' && 'workspaceReads' in current &&
          Array.isArray(current.workspaceReads) && !current.workspaceReads.some(row => row?.requestId === receipt.requestId)) {
        setResult(null)
        setNotice('原读取已确认，但当前已无法访问会话中的结果。请核对授权。')
      }
    }
    catch (error) {
      if (active.current) {
        setResult(null)
        setNotice('读取已确认，但会话刷新未完成。请刷新原会话。' + describeError(error))
      }
    }
  }

  const read = () => run(async () => {
    if (!provider || !workspace || !path || unconfirmed) return
    const key = await readStorageKey()
    const saved = await SecureStore.getItemAsync(key, storageOptions)
    if (saved) {
      if (active.current && !unavailable.current) { setUnconfirmed(decodePendingWorkspaceRead(saved)); clearSelection() }
      return
    }
    const original = await prepareWorkspaceRead(Crypto.randomUUID(), provider.id, workspace, path, nativeMaterialFiles.digest)
    if (!active.current || unavailable.current) return
    // Keep the request identity before dispatch, including across screen/app restarts.
    await SecureStore.setItemAsync(key, JSON.stringify(original), storageOptions)
    if (!active.current || unavailable.current) return
    setUnconfirmed(original)
    setCheckedMissing(false)
    setNotice('正在读取所选文件…')
    try {
      const receipt = await client.readWorkspace(projectId, provider.id, workspace, path, original.requestId, nativeMaterialFiles.digest, conversationId)
      await finishRead(key, receipt)
    } catch (error) {
      if (active.current) {
        clearSelection()
        setNotice(describeError(error) + ' 请先核对原读取。')
      }
    }
  })

  const recover = () => run(async () => {
    if (!unconfirmed) return
    setCheckedMissing(false)
    const key = await readStorageKey()
    const detail = await client.conversation(conversationId, projectId)
    const receipt = await recoverWorkspaceRead(unconfirmed, detail.workspaceReads ?? [], nativeMaterialFiles.digest)
    if (!active.current || unavailable.current) return
    if (receipt) await finishRead(key, receipt)
    else {
      setCheckedMissing(true)
      setNotice('原会话尚无可访问的读取结果。可能仍在处理，或原权限已变化。')
      await onRead()
    }
  })

  const startNew = () => run(async () => {
    if (!checkedMissing || !unconfirmed) return
    // Explicitly stop tracking the unavailable result. A new read still requires a new selection.
    await SecureStore.deleteItemAsync(await readStorageKey(), storageOptions)
    if (active.current) {
      setUnconfirmed(null)
      await discover()
    }
  })

  const toggle = () => {
    if (blocked) return
    if (expanded) {
      clearSelection()
      setNotice('')
      setExpanded(false)
    } else {
      setExpanded(true)
      void run(discover)
    }
  }

  return <View style={styles.panel}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded, disabled: blocked }} disabled={blocked} style={[styles.row, styles.header]} onPress={toggle}>
      <View style={styles.heading}>
        <Text style={styles.title}>远程工作区</Text>
        <Text style={styles.meta}>{busy ? '正在连接或核对' : unconfirmed ? '原读取待核对' : '按需读取 · 只读'}</Text>
      </View>
      <Text style={styles.meta}>{expanded ? '收起' : '打开'}</Text>
    </Pressable>
    {expanded && <View style={styles.body}>
      {busy && <View style={styles.loading}><ActivityIndicator/><Text style={styles.meta}>正在连接或核对…</Text></View>}
      {!!notice && <Text style={styles.text} accessibilityLiveRegion="polite">{notice}</Text>}

      {unconfirmed ? <View style={styles.card}>
        <Text style={styles.title}>{busy ? '正在处理读取请求' : '原读取待核对'}</Text>
        <Text selectable style={styles.text}>{unconfirmed.relativePath}</Text>
        <Text selectable style={styles.meta}>读取请求 · {unconfirmed.requestId}</Text>
        <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void recover()}><Text style={styles.linkText}>核对原读取</Text></Pressable>
        {checkedMissing && <>
          <Text style={styles.meta}>继续核对不会重新读取文件；若改为新读取，原结果仍可能稍后出现。</Text>
          <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={() => void startNew()}><Text style={styles.linkText}>结束本次核对，重新发现</Text></Pressable>
        </>}
      </View> : <>
        <Pressable accessibilityRole="button" disabled={blocked} style={styles.link} onPress={() => void run(discover)}>
          <Text style={styles.linkText}>{providers === null && !result ? '发现已授权远程工作区' : '重新发现已授权工作区'}</Text>
        </Pressable>

        {providers && providers.length > 0 && !provider && <>
          <Text style={styles.meta}>选择已授权提供端</Text>
          {providers.map(row => <Pressable accessibilityRole="button" disabled={blocked} key={row.id} style={styles.row} onPress={() => void chooseProvider(row)}>
            <Text style={styles.text}>{row.name}</Text>
          </Pressable>)}
        </>}

        {provider && <View style={styles.card}>
          <Text selectable style={styles.title}>{provider.name}</Text>
          <Text style={styles.meta}>{workspace ? '已发现工作区 · 只读' : workspaces?.length ? '选择工作区' : busy ? '正在连接提供端' : '尚无可用工作区'}</Text>
          <Pressable accessibilityRole="button" disabled={blocked} style={styles.link} onPress={() => { setProvider(null); setWorkspaces(null); setWorkspace(null); setPath(null); setNotice('') }}><Text style={styles.linkText}>更换提供端</Text></Pressable>
          {!workspace && workspaces?.map(row => <Pressable accessibilityRole="button" disabled={blocked} key={row.id} style={styles.row} onPress={() => { setWorkspace(row); setPath(null) }}>
            <Text style={styles.text}>{row.name}</Text><Text style={styles.meta}>{row.host} · 只读 · 就绪</Text>
          </Pressable>)}
        </View>}

        {workspace && provider && <View style={styles.card}>
          <Text selectable style={styles.title}>{workspace.name}</Text>
          <Text selectable style={styles.text}>设备 · {workspace.host}</Text>
          <Text style={styles.meta}>发现时就绪 · 读取前会重新核对身份与授权</Text>
          <WorkspaceDetails key={workspace.id} workspace={workspace}/>
          {!!workspaces && workspaces.length > 1 && <Pressable accessibilityRole="button" disabled={blocked} style={styles.link} onPress={() => { setWorkspace(null); setPath(null) }}><Text style={styles.linkText}>更换工作区</Text></Pressable>}
          <Text style={styles.meta}>授权范围 · 以下相对路径</Text>
          {workspace.paths.map(file => <Pressable accessibilityRole="button" accessibilityState={{ selected: path === file }} disabled={blocked} key={file} style={[styles.row, path === file && styles.selected]} onPress={() => setPath(file)}>
            <Text style={styles.text}>{file}{path === file ? ' ✓' : ''}</Text>
          </Pressable>)}
        <Pressable accessibilityRole="button" disabled={blocked || !path} style={[styles.primary, (blocked || !path) && styles.muted]} onPress={() => void read()}>
            <Text style={styles.primaryText}>{path ? '读取所选文件' : '请先选择文件'}</Text>
          </Pressable>
        </View>}

        {result && <View style={styles.card}>
          <Text style={styles.title}>读取成功</Text>
          <Text selectable style={styles.text}>{result.workspace.name} · {result.workspace.host}</Text>
          <Text selectable style={styles.text}>{result.relativePath}</Text>
          <Text style={styles.meta}>{result.size} B · 已校验文件内容 · 原会话读取记录</Text>
          <Text selectable style={styles.text}>{result.content || '（空文件）'}</Text>
          <WorkspaceDetails key={result.requestId} workspace={result.workspace} result={result}/>
        </View>}
      </>}
    </View>}
  </View>
}

const styles = StyleSheet.create({
  panel: { gap: 8 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  heading: { flex: 1, gap: 3 },
  body: { gap: 8, padding: 8, borderRadius: 8, backgroundColor: '#f4f6f8' },
  card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#fff' },
  title: { fontSize: 15, fontWeight: '700', color: '#15212b' },
  text: { fontSize: 14, lineHeight: 21, color: '#344454' },
  meta: { fontSize: 13, lineHeight: 19, color: '#536676' },
  row: { minHeight: 48, backgroundColor: '#edf2f6', padding: 10, borderRadius: 8, justifyContent: 'center' },
  link: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  linkText: { fontSize: 14, color: '#1f5f8b', fontWeight: '600' },
  details: { gap: 6, padding: 8, borderRadius: 8, backgroundColor: '#f4f6f8' },
  selected: { backgroundColor: '#d9e8f2', borderWidth: 1, borderColor: '#1f5f8b' },
  primary: { minHeight: 48, borderRadius: 8, backgroundColor: '#1f5f8b', justifyContent: 'center', alignItems: 'center', padding: 12 },
  primaryText: { fontWeight: '600', color: '#fff' },
  muted: { opacity: 0.5 },
  loading: { flexDirection: 'row', gap: 8, alignItems: 'center', padding: 8 }
})
