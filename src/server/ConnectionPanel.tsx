import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native'
import { CameraView, scanFromURLAsync, useCameraPermissions } from 'expo-camera'
import * as DocumentPicker from 'expo-document-picker'
import { File, Paths } from 'expo-file-system'
import { nativeServerConnection as client } from './native-connection'
import { AssistantPanel, type ChatDraftState } from './AssistantPanel'
import { ResourcePanel, type ResourceDraft } from './ResourcePanel'
import { NotePanel } from './NotePanel'
import { CapturedMaterialPanel, type CapturedMaterial } from './CapturedMaterialPanel'
import { parseMobilePairing, ServerConnectionError, type ServerReadiness, type ServerProject, type ServerResource, type SelectedServerSource, type ServerConversation } from './connection'

const readinessLabels = { ready: '成员身份已确认', pending: '等待管理员批准', disabled: '设备已停用', rejected: '设备申请已拒绝' }
const tabs: Array<['chat'|'files', string]> = [ ['chat', '工作'], ['files', '资料库'] ]
type Tab = 'chat' | 'files'
type Pairing = ReturnType<typeof parseMobilePairing>

function Button({label, onPress, disabled, primary, selected}: {label:string;onPress:()=>void;disabled?:boolean;primary?:boolean;selected?:boolean}) {
  return <Pressable accessibilityRole="button" accessibilityState={{disabled:!!disabled,selected}} disabled={disabled} onPress={onPress} style={[styles.button,primary&&styles.primary,selected&&styles.selected,disabled&&styles.disabled]}>
    <Text style={[styles.buttonText,primary&&styles.primaryText]}>{label}</Text>
  </Pressable>
}

export function ConnectionPanel({captured,onCapturedDone,onTakePhoto,onPickLocalFile,onOpenLocalWorkspace,hidden=false}: {captured?:CapturedMaterial|null;onCapturedDone?:()=>void;onTakePhoto?:()=>void;onPickLocalFile?:()=>void;onOpenLocalWorkspace?:()=>void;hidden?:boolean} = {}) {
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [pairing, setPairing] = useState<Pairing | null>(null)
  const [pairingCode, setPairingCode] = useState('')
  const [confirmHttp, setConfirmHttp] = useState(false)
  const [manual, setManual] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [cameraPermission, requestCameraPermission] = useCameraPermissions()
  const scanned = useRef(false)
  const [saved, setSaved] = useState(false)
  const [readiness, setReadiness] = useState<ServerReadiness | null>(null)
  const [projects, setProjects] = useState<ServerProject[]>([])
  const [resources, setResources] = useState<ServerResource[]>([])
  const [scope, setScope] = useState<ServerProject | null>(null)
  const [tab, setTab] = useState<Tab>('chat')
  const [serverConversations, setServerConversations] = useState<ServerConversation[]>([])
  const [treeExpanded, setTreeExpanded] = useState(true)
  const [pinnedConversationIds] = useState<string[]>([])
  const [panel, setPanel] = useState<'space'|'account'|null>(null)
  const [requestedConversationId, setRequestedConversationId] = useState<string|null>(null)
  const [requestedCapturedOperationId,setRequestedCapturedOperationId] = useState<string|null>(null)
  const [requestedSource,setRequestedSource] = useState<(SelectedServerSource & {name:string;filename:string})|null>(null)
  const [captureDestination, setCaptureDestination] = useState(true)
  const [captureBusy, setCaptureBusy] = useState(false)
  const noteDrafts = useRef(new Map<string, {noteId:string | null; title:string; text:string}>())
  const chatDrafts = useRef(new Map<string,ChatDraftState>())
  const resourceDrafts = useRef(new Map<string,ResourceDraft>())
  const [directoryMessage, setDirectoryMessage] = useState('')
  const [refreshNotice, setRefreshNotice] = useState('')
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('正在恢复工作空间…')
  const inFlight = useRef(true)
  const mounted = useRef(true)
  const wide = useWindowDimensions().width >= 760
  const signInMember = pairing && 'member' in pairing ? pairing.member : undefined

  const errorMessage = (error: unknown) => error instanceof Error ? error.message : '接入未确认，请核对当前网络及设备状态。'
  const loadProjects = async (preferredProjectId?: string | null) => {
    const rows = await client.projects()
    if (!mounted.current) return
    setProjects(rows)
    if (preferredProjectId !== undefined) setScope(rows.find(row => row.id === preferredProjectId) ?? null)
  }
  const apply = (result: ServerReadiness) => {
    if (!mounted.current) return
    setReadiness(result); setMessage(readinessLabels[result.state])
    if (result.state === 'ready') { setManual(false); setPanel(null); setTab('chat') }
  }
  // The device identity remains in SecureStore and is independently read from Server.
  useEffect(() => {
    mounted.current = true
    client.stored().then(async connection => {
      if (!mounted.current) return
      if (!connection) { setMessage(''); return }
      setEndpoint(connection.endpoint); setUsername(connection.username); setSaved(true)
      const result = await client.refresh()
       if(result.state==='ready'){
         try { await loadProjects(connection.preferredProjectId ?? null) }
         catch(error){if(mounted.current)setDirectoryMessage(errorMessage(error))}
       }
       apply(result)
       if (result.state === 'ready') await loadProjects((await client.stored())?.preferredProjectId ?? null)
    }).catch(error => { if (mounted.current) setMessage(errorMessage(error)) }).finally(() => {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    })
    return () => { mounted.current = false }
  }, [])

  useEffect(() => { if (captured) setCaptureDestination(true) }, [captured?.operationId])

  const run = async (register: boolean) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setMessage('正在连接组织…')
    try {
      const result = register
        ? signInMember && pairing
          ? await client.connectWithPairing(pairing.endpoint, pairing.code, signInMember, confirmHttp)
          : await client.connect(endpoint, { username: username.trim(), password: secret, pairingCode: pairingCode.trim() || undefined }, confirmHttp)
        : await client.refresh()
      apply(result)
      if (mounted.current) { setPairing(null); setPairingCode('') }
    } catch (error) {
      if (mounted.current) { setMessage(errorMessage(error)); setReadiness(null); setPairing(null); setPairingCode('') }
    } finally {
      try {
        const connection = await client.stored()
        if (connection && mounted.current) { setSaved(true); setEndpoint(connection.endpoint); setUsername(connection.username) }
      } catch { if (mounted.current) setMessage('设备安全存储不可用。') }
      inFlight.current = false
      if (mounted.current) { setSecret(''); setBusy(false) }
    }
  }

  const loadDirectory = async (target: Tab, project: ServerProject | null) => {
    if (inFlight.current || target === 'chat') return
    inFlight.current = true; setBusy(true); setDirectoryMessage('正在读取…')
    try {
      if (target === 'files') {
        const rows = await client.projectResources(project?.id ?? null)
        if (mounted.current) setResources(rows)
      }
      if (mounted.current) setDirectoryMessage('')
    } catch (error) {
      if (mounted.current) {
        setResources([])
        setDirectoryMessage(errorMessage(error))
        if (error instanceof ServerConnectionError && ['DEVICE_DISABLED','DEVICE_REJECTED','DEVICE_ACCOUNT_UNAVAILABLE','DEVICE_CREDENTIAL_INVALID'].includes(error.code)) {
          setReadiness(null);setMessage(errorMessage(error))
        }
      }
    } finally { inFlight.current = false; if (mounted.current) setBusy(false) }
  }
  const openTab = (next: Tab) => {
    if (busy) return
    setPanel(null);setTab(next)
    if (next === 'chat') void loadWork()
    if (next === 'files') setResources([])
    void loadDirectory(next, scope)
  }
  const loadWork = async () => {
    setRefreshNotice('正在更新')
    try { setServerConversations(await client.conversations(scope?.id ?? null)); if(mounted.current)setRefreshNotice('已更新') }
    catch (error) { if (mounted.current) { setDirectoryMessage(errorMessage(error));setRefreshNotice('更新失败') } }
  }
  const chooseProject = async (project:ServerProject|null) => {
    if (busy||inFlight.current) return
    inFlight.current=true;setBusy(true)
    try{
      await client.setPreferredProject(project?.id??null)
      if(!mounted.current)return
       setScope(project);setResources([]);setRequestedConversationId(null);setRequestedCapturedOperationId(null);setRequestedSource(null);setDirectoryMessage('');setRefreshNotice('');setPanel(null);setTab('chat')
    }catch(error){if(mounted.current)setDirectoryMessage(errorMessage(error))}
    finally{inFlight.current=false;if(mounted.current)setBusy(false)}
  }

  const forget = async () => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true)
    try {
      await client.forgetConnection()
      if (!mounted.current) return
      setSaved(false); setEndpoint(''); setUsername(''); setSecret(''); setPairing(null);setPairingCode(''); setConfirmHttp(false)
      setReadiness(null); setScope(null); setProjects([]); setResources([]); setDirectoryMessage(''); noteDrafts.current.clear();chatDrafts.current.clear();resourceDrafts.current.clear()
       setPanel(null);setManual(false);setMessage('已移除本机接入信息，可以连接其他组织。')
    } catch (error) { if (mounted.current) setMessage(errorMessage(error)) }
    finally { inFlight.current = false; if (mounted.current) setBusy(false) }
  }
  const scan = async () => {
    try {
      const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission()
      if (!permission.granted) { setMessage('相机未获授权，可以手动连接。'); return }
      scanned.current = false; setScanning(true);setPairing(null);setSecret('');setPairingCode('')
    } catch { setMessage('相机不可用，可以手动连接。') }
  }
  const acceptPairing = (data:string) => {
    setScanning(false)
    try {
      const entry = parseMobilePairing(data)
      if (saved&&entry.endpoint!==endpoint) {setMessage('接入码属于另一组织，请先完成原连接接续。');return}
      setEndpoint(entry.endpoint);setPairingCode(entry.code);setPairing(entry);setConfirmHttp(false)
      if ('member' in entry&&entry.member) {setUsername(entry.member.username);setManual(false);setMessage('请确认组织与账号。')}
      else {setManual(true);setMessage('已识别组织，请使用成员账号登录。')}
    } catch {setMessage('二维码无效或已过期，请重新扫描。')}
  }
  // A user may receive a QR image in chat rather than have another screen nearby.
  const scanImage = async () => {
    if(inFlight.current)return
    inFlight.current=true;setBusy(true)
    let copy:File|undefined
    try{
      const result=await DocumentPicker.getDocumentAsync({type:['image/png','image/jpeg'],copyToCacheDirectory:true,multiple:false})
      if(result.canceled)return
      const selected=new File(result.assets[0].uri)
      if(!selected.uri.startsWith(Paths.cache.uri.replace(/\/$/,'')+'/'))throw new Error('二维码图片未能复制到安全的本机缓存。')
      copy=selected
      if(!copy.exists||copy.size<=0||copy.size>8*1024*1024)throw new Error('请选择不超过 8 MiB 的二维码图片。')
      const results=await scanFromURLAsync(copy.uri,['qr'])
      if(results.length!==1)throw new Error('请选择仅包含一个接入二维码的清晰图片。')
      if(mounted.current)acceptPairing(results[0].data)
    }catch(error){if(mounted.current)setMessage(errorMessage(error))}
    finally{
      try{if(copy?.exists)copy.delete()}catch{/* The picker copy is in application cache. */}
      inFlight.current=false;if(mounted.current)setBusy(false)
    }
  }
  const removeConnection = () => Alert.alert('移除此设备接入信息', '本机材料和 Server 中的工作仍保留。撤销设备授权请在组织管理端完成。', [{text:'取消',style:'cancel'},{text:'移除',style:'destructive',onPress:()=>void forget()}])

  if (readiness?.state !== 'ready') return <ScrollView style={styles.screen} contentContainerStyle={styles.onboarding} keyboardShouldPersistTaps="handled">
    <View style={styles.welcome}>
      <View style={styles.mark}><Text style={styles.markText}>G</Text></View>
      <Text style={styles.brand}>GoodBuddy</Text>
      <Text style={styles.lead}>{saved ? '继续你的工作' : '你的移动 AI 工作伙伴'}</Text>
      <Text style={styles.muted}>{saved ? '使用原设备身份恢复组织工作空间。' : '扫码连接组织，开始对话、记录和工作。'}</Text>
    </View>
    {!!message&&<Text accessibilityLiveRegion="polite" style={styles.notice}>{message}</Text>}
    {readiness&&<Text style={styles.muted}>{readiness.member.displayName} · {readinessLabels[readiness.state]}</Text>}
    {scanning ? <>
      {!hidden&&<CameraView style={styles.camera} facing="back" barcodeScannerSettings={{barcodeTypes:['qr']}} onBarcodeScanned={({data})=>{
        if (scanned.current) return
        scanned.current = true;acceptPairing(data)
      }}/>}
      <Button label="取消扫描" onPress={()=>{scanned.current=true;setScanning(false)}}/>
    </> : <>
      {signInMember ? <View style={styles.card}>
        <Text style={styles.heading}>以 {signInMember.displayName || signInMember.username} 登录</Text>
        <Text style={styles.muted}>{pairing?.endpoint}</Text>
        <Text style={styles.muted}>为此手机建立独立的设备身份。</Text>
      </View> : <>
        {!saved&&<Button label="扫描接入二维码" primary onPress={()=>void scan()} disabled={busy}/>}
        {!manual&&<Button label="从图片识别二维码" onPress={()=>void scanImage()} disabled={busy}/>}
        {!manual&&<Button label={saved?'重新认证':'手动连接组织'} onPress={()=>setManual(true)} disabled={busy}/>}
        {manual&&<View style={styles.card}>
          <TextInput accessibilityLabel="Server 地址" value={endpoint} onChangeText={value=>{setEndpoint(value);setConfirmHttp(false)}} editable={!busy&&!saved&&!pairing} autoCapitalize="none" autoCorrect={false} keyboardType="url" maxLength={300} placeholder="组织 Server 地址" style={styles.input}/>
          <TextInput accessibilityLabel="成员账号" value={username} onChangeText={setUsername} editable={!busy&&!saved} autoCapitalize="none" autoCorrect={false} maxLength={64} placeholder="成员账号" style={styles.input}/>
          <TextInput accessibilityLabel="成员密码" value={secret} onChangeText={setSecret} editable={!busy} secureTextEntry autoCapitalize="none" maxLength={1024} placeholder="成员密码" style={styles.input}/>
          {!pairing&&<TextInput accessibilityLabel="手机接入码" value={pairingCode} onChangeText={setPairingCode} editable={!busy} secureTextEntry autoCapitalize="none" autoCorrect={false} maxLength={32} placeholder="接入码（可选）" style={styles.input}/>}
          <Button label="返回扫码" disabled={busy} onPress={()=>{setManual(false);setPairing(null);setPairingCode('');setSecret('')}}/>
        </View>}
      </>}
      {(signInMember||manual)&&<>
        {endpoint.trim().startsWith('http:')&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:confirmHttp}} disabled={busy} onPress={()=>setConfirmHttp(!confirmHttp)} style={styles.button}><Text style={styles.muted}>{confirmHttp?'☑':'☐'} 信任此内网地址（连接未加密）</Text></Pressable>}
        <Button label={signInMember?'确认登录':'认证并连接'} primary onPress={()=>void run(true)} disabled={busy||!endpoint.trim()||(!signInMember&&(!username.trim()||!secret))||(endpoint.trim().startsWith('http:')&&!confirmHttp)}/>
      </>}
      {signInMember&&<Button label="取消登录" disabled={busy} onPress={()=>{setPairing(null);setPairingCode('');setConfirmHttp(false);setMessage('')}}/>}
      {saved&&<Button label="刷新原设备状态" primary={!manual} disabled={busy} onPress={()=>void run(false)}/>}
      {saved&&<Button label="移除此设备接入信息" disabled={busy} onPress={removeConnection}/>}
      {saved&&!manual&&!signInMember&&<Button label="扫描新的接入二维码" disabled={busy} onPress={()=>void scan()}/>}
    </>}
    <Button label="本地工作空间" disabled={busy} onPress={()=>onOpenLocalWorkspace?.()}/>
  </ScrollView>

  const scopeName = scope?.name ?? '个人空间'
  const projectId = scope?.id ?? null
  const draftKey = `${endpoint}:${readiness.member.id}:${projectId ?? 'personal'}`
  const canReceive = !scope || scope.ownerId === readiness.member.id
  const pullRefresh = () => tab === 'files' ? loadDirectory('files', scope) : loadWork()
  const scrollPage = (content:ReactNode) => <ScrollView style={styles.screen} contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled" refreshControl={<RefreshControl refreshing={busy} onRefresh={()=>void pullRefresh()} />}>{content}</ScrollView>
  const showCapture = !!captured&&captureDestination&&!panel
  const workRows = [...serverConversations].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))
  const pinnedRows = workRows.filter(row=>pinnedConversationIds.includes(row.id))
  const recentRows = workRows.filter(row=>!pinnedConversationIds.includes(row.id)).slice(0,8)
  const workTree = <View style={styles.workTree}>
    <View style={styles.treeHeader}><View><Text style={styles.treeTitle}>工作</Text>{!!refreshNotice&&<Text style={styles.treeStatus}>{refreshNotice}</Text>}</View><Button label="＋ 新对话" primary disabled={busy} onPress={()=>{setRequestedConversationId(null);setTab('chat')}}/></View>
    <Button label="个人空间" selected={!scope} disabled={busy} onPress={()=>void chooseProject(null)}/>
    <Pressable accessibilityRole="button" accessibilityState={{expanded:treeExpanded}} onPress={()=>setTreeExpanded(value=>!value)} style={styles.treeFolder}><Text style={styles.treeFolderText}>{treeExpanded?'⌄':'›'} 最近对话</Text></Pressable>
    {treeExpanded&&pinnedRows.map(row=><Pressable key={row.id} accessibilityRole="button" style={styles.treeRow} onPress={()=>{setRequestedConversationId(row.id);setTab('chat')}}><Text numberOfLines={1} style={styles.treeRowTitle}>📌 {row.title}</Text></Pressable>)}
    {treeExpanded&&recentRows.map(row=><Pressable key={row.id} accessibilityRole="button" style={styles.treeRow} onPress={()=>{setRequestedConversationId(row.id);setTab('chat')}}><Text numberOfLines={1} style={styles.treeRowTitle}>{row.title}</Text></Pressable>)}
    {!workRows.length&&<Text style={styles.muted}>发送第一条消息后，对话会出现在这里。</Text>}
  </View>

  return <View style={styles.screen}>
    <View style={styles.header}>
       <View style={styles.brandBlock}><View style={styles.headerMark}><Text style={styles.headerMarkText}>G</Text></View><Text style={styles.headerBrand}>GoodBuddy</Text></View>
       <Pressable accessibilityRole="button" accessibilityLabel="切换工作空间" disabled={busy||captureBusy} style={styles.scopeButton} onPress={()=>setPanel('space')}><Text numberOfLines={1} style={styles.scopeButtonText}>{scopeName}</Text><Text style={styles.scopeChevron}>⌄</Text></Pressable>
       <Pressable accessibilityRole="button" accessibilityLabel="账号与组织" disabled={busy||captureBusy} style={styles.avatar} onPress={()=>setPanel('account')}><Text style={styles.avatarText}>{(readiness.member.displayName||readiness.member.username).slice(0,1)}</Text></Pressable>
    </View>
    <View style={[styles.body,wide&&styles.wide]}>
      <View style={[styles.tabs,wide&&styles.rail]} accessibilityRole="tablist">
         {tabs.map(([id,label])=><Pressable key={id} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{selected:!panel&&!showCapture&&tab===id,disabled:busy||captureBusy}} disabled={busy||captureBusy} onPress={()=>{setCaptureDestination(false);openTab(id)}} style={[styles.tab,!panel&&!showCapture&&tab===id&&styles.activeTab]}><Text style={[styles.tabText,!panel&&!showCapture&&tab===id&&styles.activeText]}>{id==='chat'?'▦ ':'▤ '}{label}</Text></Pressable>)}
      </View>
      <View style={styles.content}>
        {tab==='chat'&&wide&&workTree}
         <View style={[styles.content,(panel||showCapture||tab!=='chat')&&styles.hidden]}>
          <AssistantPanel key={draftKey} projectId={projectId} scopeName={scopeName} disabled={busy} captured={captured} onCapturedDone={onCapturedDone} canReceive={canReceive} onTakePhoto={onTakePhoto} onPickLocalFile={onPickLocalFile} drafts={chatDrafts.current} draftKey={draftKey} visible={!hidden&&!panel&&!showCapture&&tab==='chat'} requestedConversationId={requestedConversationId} onRequestedConversationHandled={()=>setRequestedConversationId(null)} requestedCapturedOperationId={requestedCapturedOperationId} onRequestedCapturedHandled={()=>setRequestedCapturedOperationId(null)} requestedSource={requestedSource} onRequestedSourceHandled={()=>setRequestedSource(null)}/>
        </View>
         {panel === 'space' ? scrollPage(<>
           <Text style={styles.heading}>选择工作空间</Text>
           <Text style={styles.muted}>当前对话、资料和笔记都跟随所选空间。</Text>
           <Button label="个人空间" selected={!scope} disabled={busy} onPress={()=>void chooseProject(null)}/>
           {projects.map(project=><Pressable key={project.id} accessibilityRole="button" accessibilityState={{selected:projectId===project.id}} disabled={busy} style={styles.card} onPress={()=>void chooseProject(project)}><Text style={styles.heading}>{project.name}</Text>{!!project.description&&<Text numberOfLines={2} style={styles.muted}>{project.description}</Text>}</Pressable>)}
           {!busy&&!projects.length&&<Text style={styles.muted}>当前组织暂无可访问项目。</Text>}
           <Button label="返回工作空间" primary onPress={()=>setPanel(null)}/>
         </>) : panel === 'account' ? scrollPage(<>
           <Text style={styles.heading}>账号与组织</Text>
           <View style={styles.card}><Text style={styles.heading}>{readiness.member.displayName||readiness.member.username}</Text><Text style={styles.muted}>{readiness.member.username} · {message}</Text><Text selectable style={styles.muted}>{endpoint}</Text></View>
           <Button label="刷新原设备状态" disabled={busy} onPress={()=>void run(false)}/>
           <Button label="本地工作空间与高级设置" disabled={busy} onPress={()=>onOpenLocalWorkspace?.()}/>
           <Button label="移除此设备接入信息" disabled={busy} onPress={removeConnection}/>
           <Button label="返回工作空间" primary onPress={()=>setPanel(null)}/>
        </>) : showCapture&&captured ? scrollPage(<>
          <Text style={styles.heading}>添加到工作空间</Text>
          <CapturedMaterialPanel key={captured.operationId+':'+draftKey} material={captured} projectId={projectId} scopeName={scopeName} canReceive={canReceive} disabled={busy} onBusyChange={setCaptureBusy} onDone={()=>{onCapturedDone?.();setCaptureDestination(false);openTab('files')}} onUseForRequest={()=>{setCaptureDestination(false);setRequestedCapturedOperationId(captured.operationId);setTab('chat')}}/>
          <Button label="稍后处理" disabled={busy||captureBusy} onPress={()=>setCaptureDestination(false)}/>
        </>) : tab==='files' ? scrollPage(<>
           {!!directoryMessage&&<Text accessibilityLiveRegion="polite" style={styles.muted}>{directoryMessage}</Text>}
           <ResourcePanel key={draftKey} projectId={projectId} scopeName={scopeName} canReceive={canReceive} resources={resources} disabled={busy} onReceived={()=>void loadDirectory('files',scope)} drafts={resourceDrafts.current} draftKey={draftKey} onSelectSource={source=>{setRequestedSource(source);setTab('chat')}}/>
           <NotePanel key={draftKey+':notes'} projectId={projectId} scopeName={scopeName} disabled={busy} drafts={noteDrafts.current} draftKey={draftKey} onOpenConversation={id=>{setRequestedConversationId(id);setTab('chat')}}/>
        </>) : null}
         {!panel&&!showCapture&&captured&&tab!=='chat'&&<Button label="继续处理现场材料" disabled={busy} onPress={()=>setCaptureDestination(true)}/>}
      </View>
    </View>
  </View>
}

const styles = StyleSheet.create({
  screen:{flex:1,minHeight:0,backgroundColor:'#F7F7F5'},
  body:{flex:1,minHeight:0,flexDirection:'column-reverse'},wide:{flexDirection:'row'},content:{flex:1,minHeight:0,minWidth:0},hidden:{display:'none'},
  onboarding:{flexGrow:1,justifyContent:'center',padding:24,gap:12,width:'100%',maxWidth:460,alignSelf:'center'},
  welcome:{gap:10,alignItems:'center',marginBottom:20},mark:{width:58,height:58,borderRadius:18,backgroundColor:'#16695A',alignItems:'center',justifyContent:'center'},markText:{fontSize:32,fontWeight:'700',color:'#fff'},brand:{fontSize:32,fontWeight:'700',color:'#202522'},lead:{fontSize:19,fontWeight:'600',color:'#202522'},
  heading:{fontSize:18,fontWeight:'600',color:'#202522'},muted:{fontSize:14,lineHeight:21,color:'#66716A'},notice:{fontSize:15,lineHeight:22,color:'#36443D',backgroundColor:'#EAF1ED',borderRadius:12,padding:12},
  card:{padding:16,borderRadius:14,backgroundColor:'#fff',gap:10,borderWidth:1,borderColor:'#E4E8E3'},
  input:{minHeight:50,padding:14,borderWidth:1,borderColor:'#D6DED7',borderRadius:12,color:'#202522',fontSize:16,backgroundColor:'#fff'},
  button:{minHeight:48,paddingHorizontal:14,paddingVertical:12,justifyContent:'center',alignItems:'center',borderRadius:12,backgroundColor:'#EAEDE9'},buttonText:{fontSize:15,fontWeight:'600',color:'#202522'},primary:{backgroundColor:'#16695A'},primaryText:{color:'#fff'},disabled:{opacity:0.5},selected:{backgroundColor:'#DCEBE4'},
    camera:{height:280,borderRadius:16,overflow:'hidden'},header:{flexDirection:'row',alignItems:'center',paddingHorizontal:18,paddingVertical:8,minHeight:62,borderBottomWidth:StyleSheet.hairlineWidth,borderColor:'#DDE2DD',backgroundColor:'#fff'},brandBlock:{flexDirection:'row',alignItems:'center',gap:8,flex:1,minWidth:0},headerMark:{width:32,height:32,borderRadius:10,backgroundColor:'#16695A',alignItems:'center',justifyContent:'center'},headerMarkText:{fontSize:19,fontWeight:'700',color:'#fff'},headerBrand:{fontSize:20,fontWeight:'700',color:'#202522'},scopeButton:{minWidth:0,minHeight:44,flexDirection:'row',alignItems:'center',gap:4,paddingHorizontal:10},scopeButtonText:{maxWidth:160,fontSize:14,fontWeight:'600',color:'#16695A'},scopeChevron:{fontSize:16,color:'#16695A'},avatar:{width:48,height:48,borderRadius:24,backgroundColor:'#DCEBE4',alignItems:'center',justifyContent:'center'},avatarText:{fontWeight:'700',fontSize:17,color:'#16695A'},
   tabs:{flexDirection:'row',padding:6,gap:4,backgroundColor:'#fff',borderTopWidth:StyleSheet.hairlineWidth,borderColor:'#DDE2DD'},rail:{flexDirection:'column',width:116,borderRightWidth:StyleSheet.hairlineWidth},tab:{flex:1,minHeight:48,alignItems:'center',justifyContent:'center',borderRadius:10},tabText:{fontSize:15,color:'#66716A',fontWeight:'500'},activeTab:{backgroundColor:'#EAF1ED'},activeText:{color:'#16695A',fontWeight:'700'},page:{padding:16,gap:12,width:'100%',maxWidth:880,alignSelf:'center'},
   workTree:{width:'100%',maxWidth:880,alignSelf:'center',paddingHorizontal:16,paddingTop:12,paddingBottom:4,gap:6,backgroundColor:'#F7F7F5'},treeHeader:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:12},treeTitle:{fontSize:18,fontWeight:'700',color:'#202522'},treeStatus:{fontSize:12,color:'#16695A'},treeFolder:{minHeight:40,justifyContent:'center',paddingHorizontal:10,borderRadius:8},treeFolderText:{fontSize:14,fontWeight:'600',color:'#425048'},treeRow:{minHeight:40,justifyContent:'center',paddingHorizontal:18,borderRadius:8,backgroundColor:'#fff'},treeRowTitle:{fontSize:14,color:'#202522'},librarySwitch:{flexDirection:'row',gap:8}
})
