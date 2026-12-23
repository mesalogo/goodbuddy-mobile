import { useEffect, useRef, useState } from 'react'
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { nativeServerConnection } from './native-connection'
import { AssistantPanel } from './AssistantPanel'
import { ResourcePanel } from './ResourcePanel'
import { NotePanel } from './NotePanel'
import { CapturedMaterialPanel, type CapturedMaterial } from './CapturedMaterialPanel'
import { parseMobilePairing, ServerConnectionError, type ServerReadiness, type ServerProject, type ServerResource } from './connection'

const readinessLabels = { ready: '成员身份已确认', pending: '等待管理员批准', disabled: '设备已停用', rejected: '设备申请已拒绝' }

export function ConnectionPanel({captured,onCapturedDone}:{captured?:CapturedMaterial|null;onCapturedDone?:()=>void} = {}) {
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [confirmHttp, setConfirmHttp] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [cameraPermission, requestCameraPermission] = useCameraPermissions()
  const scanned = useRef(false)
  const [saved, setSaved] = useState(false)
  const [readiness, setReadiness] = useState<ServerReadiness | null>(null)
  const [projects, setProjects] = useState<ServerProject[]>([])
  const [resources, setResources] = useState<ServerResource[]>([])
  const [scope, setScope] = useState<ServerProject | null>(null)
  const noteDrafts = useRef(new Map<string, {noteId:string | null; title:string; text:string}>())
  const [directoryMessage, setDirectoryMessage] = useState('')
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('正在读取接入信息…')
  const inFlight = useRef(true)
  const mounted = useRef(true)

  const apply = (result: ServerReadiness) => {
    if (mounted.current) { setReadiness(result); setMessage(readinessLabels[result.state]); setProjects([]); setResources([]); setScope(null); setDirectoryMessage('') }
  }
  const errorMessage = (error: unknown) => error instanceof ServerConnectionError ? error.message : '接入未确认，请核对地址、账号及当前设备状态。'
  useEffect(() => {
    mounted.current = true
    nativeServerConnection.stored().then(async connection => {
      if (!mounted.current) return
      if (!connection) { setMessage('连接组织 Server'); return }
      setEndpoint(connection.endpoint); setUsername(connection.username); setSaved(true)
      apply(await nativeServerConnection.refresh())
    }).catch(error => { if (mounted.current) setMessage(errorMessage(error)) }).finally(() => {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    })
    return () => { mounted.current = false }
  }, [])

  const run = async (register: boolean) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setReadiness(null); setProjects([]); setResources([]); setScope(null); setDirectoryMessage(''); setMessage('正在核对 Server…')
    try {
      apply(register
        ? await nativeServerConnection.connect(endpoint, { username: username.trim(), password: secret, pairingCode: pairingCode.trim() || undefined }, confirmHttp)
        : await nativeServerConnection.refresh())
      if (mounted.current) setPairingCode('')
    } catch (error) { if (mounted.current) setMessage(errorMessage(error)) }
    finally {
      try {
        const connection = await nativeServerConnection.stored()
        if (connection && mounted.current) { setSaved(true); setEndpoint(connection.endpoint); setUsername(connection.username) }
      } catch { if (mounted.current) setMessage('设备安全存储不可用。') }
      inFlight.current = false
      if (mounted.current) { setSecret(''); setBusy(false) }
    }
  }

  const browse = async (project: ServerProject | null, refreshProjects = false) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setResources([]); setScope(project); setDirectoryMessage('正在读取授权范围…')
    if (refreshProjects) setProjects([])
    try {
      if (refreshProjects) {
        const rows = await nativeServerConnection.projects()
        if (mounted.current) setProjects(rows)
      }
      const rows = await nativeServerConnection.projectResources(project?.id ?? null)
      if (mounted.current) { setResources(rows); setDirectoryMessage(rows.length ? '已读取授权资料' : '此范围暂无可访问资料') }
    } catch (error) {
      if (mounted.current) {
        setProjects([]); setResources([]); setScope(null); setReadiness(null); setDirectoryMessage(''); setMessage(errorMessage(error) + ' 请刷新原设备状态。')
      }
    } finally { inFlight.current = false; if (mounted.current) setBusy(false) }
  }

  const forget = async () => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true)
    try {
      await nativeServerConnection.forgetConnection()
      if (!mounted.current) return
      setSaved(false); setEndpoint(''); setUsername(''); setSecret(''); setPairingCode(''); setConfirmHttp(false)
      setReadiness(null); setScope(null); setProjects([]); setResources([]); setDirectoryMessage(''); noteDrafts.current.clear()
      setMessage('已移除本机接入信息，可以连接其他 Server。')
    } catch (error) {
      if (mounted.current) setMessage(error instanceof Error ? error.message : '无法移除本机接入信息。')
    } finally { inFlight.current = false; if (mounted.current) setBusy(false) }
  }

  return <View style={styles.panel}>
    <Text style={styles.heading}>连接组织</Text>
    <Text accessibilityLiveRegion="polite" style={styles.status}>{message}</Text>
    {readiness && <Text style={styles.status}>{readiness.member.displayName} · {readiness.member.username}</Text>}
    <Pressable accessibilityRole="button" disabled={busy || scanning} style={styles.secondary} onPress={async () => {
      try {
        const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission()
        if (!permission.granted) { setMessage('相机未获授权，可以手动输入 Server 地址。'); return }
        scanned.current = false; setScanning(true)
      } catch { setMessage('相机不可用，可以手动输入 Server 地址。') }
    }}><Text>扫描接入二维码</Text></Pressable>
    {scanning && <>
      <CameraView style={{ height: 240 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={({data}) => {
        if (scanned.current) return
        scanned.current = true; setScanning(false)
        try {
          const entry = parseMobilePairing(data)
          if (saved && entry.endpoint !== endpoint) { setMessage('此接入码属于另一 Server，请先完成原连接接续。'); return }
          setEndpoint(entry.endpoint); setPairingCode(entry.code); setConfirmHttp(false)
          setMessage('请确认 Server 地址并使用成员账号认证。')
        } catch { setMessage('二维码无效或已过期，请重新扫描。') }
      }}/>
      <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => { scanned.current = true; setScanning(false) }}><Text>取消扫描</Text></Pressable>
    </>}
    <TextInput accessibilityLabel="Server 地址" value={endpoint} onChangeText={value => { setEndpoint(value); setConfirmHttp(false) }} editable={!busy && !saved} autoCapitalize="none" autoCorrect={false} keyboardType="url" maxLength={300} placeholder="https://server.example" style={styles.input}/>
    <TextInput accessibilityLabel="成员账号" value={username} onChangeText={setUsername} editable={!busy && !saved} autoCapitalize="none" autoCorrect={false} maxLength={64} placeholder="成员账号" style={styles.input}/>
    <TextInput accessibilityLabel="成员密码" value={secret} onChangeText={setSecret} editable={!busy} secureTextEntry autoCapitalize="none" maxLength={1024} placeholder="成员密码" style={styles.input}/>
    <TextInput accessibilityLabel="手机接入码" value={pairingCode} onChangeText={setPairingCode} editable={!busy} secureTextEntry autoCapitalize="none" autoCorrect={false} maxLength={32} placeholder="手机接入码（可选）" style={styles.input}/>
    {endpoint.trim().startsWith('http:') && <Pressable accessibilityRole="checkbox" accessibilityState={{checked: confirmHttp}} disabled={busy} onPress={() => setConfirmHttp(!confirmHttp)} style={styles.secondary}><Text>{confirmHttp ? '☑' : '☐'} 我确认此内网 HTTP 地址，凭据将通过未加密连接发送</Text></Pressable>}
    <Pressable accessibilityRole="button" disabled={busy || scanning || !endpoint.trim() || !username.trim() || !secret || (endpoint.trim().startsWith('http:') && !confirmHttp)} style={[styles.button, busy && styles.disabled]} onPress={() => void run(true)}><Text style={styles.buttonText}>认证并连接</Text></Pressable>
    {saved && <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run(false)} style={styles.secondary}><Text>刷新原设备状态</Text></Pressable>}
    {saved && <Pressable accessibilityRole="button" disabled={busy || scanning} onPress={() => Alert.alert('移除此设备接入信息', '将移除本机保存的 Server 地址及设备凭据，保留本地材料和 Server 原有数据。若需撤销原设备授权，请在 Server 管理端处理。', [{text:'取消',style:'cancel'},{text:'移除',style:'destructive',onPress:()=>void forget()}])} style={styles.secondary}><Text>移除此设备接入信息</Text></Pressable>}
    {readiness?.state === 'ready' && <View style={styles.directory}>
      <Text style={styles.heading}>组织工作空间</Text>
      <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={() => void browse(null, true)}><Text>读取已授权项目</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={busy} accessibilityState={{ selected: scope === null }} style={styles.secondary} onPress={() => void browse(null)}><Text>个人资料</Text></Pressable>
      {projects.map(project => <Pressable key={project.id} accessibilityRole="button" disabled={busy} accessibilityState={{ selected: scope?.id === project.id }} style={styles.secondary} onPress={() => void browse(project)}><Text>{project.name}</Text></Pressable>)}
      {!!directoryMessage && <Text accessibilityLiveRegion="polite" style={styles.status}>{scope ? scope.name : '个人资料'} · {directoryMessage}</Text>}
      {captured && <CapturedMaterialPanel key={captured.operationId} material={captured} projectId={scope?.id ?? null} scopeName={scope?.name ?? '个人空间'} canReceive={!scope || scope.ownerId===readiness.member.id} disabled={busy} onDone={()=>{onCapturedDone?.();void browse(scope)}}/>}
      <ResourcePanel key={readiness.member.id + ":resources:" + (scope?.id ?? "personal")} projectId={scope?.id ?? null} scopeName={scope?.name ?? "个人空间"} canReceive={!scope || scope.ownerId === readiness.member.id} resources={resources} disabled={busy} onReceived={() => void browse(scope)}/>
      <NotePanel key={readiness.member.id + ':notes:' + (scope?.id ?? 'personal')} projectId={scope?.id ?? null} scopeName={scope?.name ?? '个人空间'} disabled={busy} drafts={noteDrafts.current} draftKey={readiness.member.id + ':' + (scope?.id ?? 'personal')}/>
      <AssistantPanel key={readiness.member.id + ':' + (scope?.id ?? 'personal')} projectId={scope?.id ?? null} scopeName={scope?.name ?? '个人空间'} disabled={busy} captured={captured} onCapturedDone={onCapturedDone}/>
    </View>}
  </View>
}

const styles = StyleSheet.create({
  panel: { padding: 16, gap: 12, borderWidth: 1, borderColor: '#dce2e8', borderRadius: 12, backgroundColor: '#fff' },
  heading: { fontSize: 20, fontWeight: '700', color: '#15212b' },
  status: { fontSize: 14, color: '#344454', lineHeight: 20 },
  input: { minHeight: 48, padding: 12, borderWidth: 1, borderColor: '#c8d1da', borderRadius: 8, color: '#15212b' },
  button: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#1f5f8b', alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontWeight: '600', color: '#fff' },
  secondary: { minHeight: 48, padding: 12, borderRadius: 8, backgroundColor: '#edf2f6', justifyContent: 'center' },
  disabled: { opacity: 0.6 },
  directory: { gap: 8, paddingTop: 16, borderTopWidth: 1, borderTopColor: '#dce2e8' }
})
