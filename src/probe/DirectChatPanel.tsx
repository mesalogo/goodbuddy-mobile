import { useEffect, useRef, useState, type ReactNode } from 'react'
import { View, Text, TextInput, Pressable, StyleSheet, Alert, ScrollView, KeyboardAvoidingView, Platform, BackHandler, useWindowDimensions, Keyboard, Linking, AppState, Image, PermissionsAndroid } from 'react-native'
import { fetch as expoFetch } from 'expo/fetch'
import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { File } from 'expo-file-system'
import { openChatStore, runStoredChat, turnHistory, type ChatStore, type ChatTurn, type Conversation, type LocalProject } from './direct-chat-store'

import { openModelProfiles, type ModelProfiles } from '../model/model-profiles'
import {readScopedSelection,verifyScopedSelection,type ScopedSelection} from '../model/model-selection'
import { nativeProfileSecrets } from '../model/native-profile-secrets'
import { listModels } from '../model/model-catalog'
import { DirectChatError } from '../model/direct-chat'
import { parseCustomizationDraft } from '../model/request-customization'
import {usageLabel} from '../model/model-usage'
import {defaultCompressionSettings,compressionSettingsSchema,prepareCompressedHistory,defaultSummaryPrompt,readSummaryProfile,verifySummaryProfile,type SummaryModelSource,type SummaryProfilePreview} from '../model/context-compression'
import {estimateContextInputTokens} from '../shared/portable/context-window'
import { protocolLabel, defaultAnthropicMaximumOutputTokens, type SupportedTextProtocol } from '../model/model-protocol'
import { MarkdownAnswer } from './MarkdownAnswer'
import {RetainedOutputView,RecordedToolOutput} from './RetainedOutputView'
import { openLocalMaterials, type LocalMaterials, type MaterialRow } from './local-materials'
import { openLocalMatters,MATTER_ENTRY_KINDS,MAX_MATTER_CONTEXT_ENTRIES,type LocalMatters,type LocalMatter,type MatterConversation,type MatterEntry,type MatterEntryKind } from './local-matters'
import { boundedRead, materialFile, nativeMaterialFiles } from './native-material-files'
import { isImageMime,isModelImageMime,MAX_IMAGE_BYTES,validateImageBytes } from '../model/image-input'
import { captureCameraMaterial,CameraMaterialError } from './camera-material'
import { nativeCameraPort } from './native-camera-material'
import { canTranscribe,saveVoiceTranscription,transcriptionTarget,TranscriptionError,type TranscriptionTarget } from './voice-transcription'
import { MAX_REVISION_BYTES,type RevisionDraft } from './local-materials'
import { MAX_VOICE_BYTES,MAX_VOICE_DURATION_MS,VOICE_MIME,VoiceMaterialError,saveVoiceMaterial,validateVoiceBytes,voiceCacheFileName,type VoicePort } from './voice-material'
import { Paths } from 'expo-file-system'
import { canIncludeMaterial, selectionWithinLimits, MATERIAL_LIMIT_NOTE } from './material-context'
import { detectSupportedImage } from '../shared/portable/image-media-type'

import { requireOptionalNativeModule } from 'expo'
import { parseNativeShare,saveNativeShare,type NativeShareState,type IncomingSharePort } from './incoming-share'
import { readablePageUrl,saveWebReading,WebReadError } from './web-reading'
import type {ManagedHost} from './managed-host'
import {RemoteWorkspacePanel,type RemoteWorkspaceSelection} from './RemoteWorkspacePanel'
import {openNativeAgentSsh,nativeAgentSsh} from './native-agent-ssh'
import {prepareRemoteReadWorkspace,remoteHostConfigSchema,type RemoteHostConfig,type RemoteReadWorkspace} from './remote-workspace'
import { saveNodeObservation,type NodeObservationPort } from './node-observation'
import { ConnectionPanel } from '../server/ConnectionPanel'
import { nativeServerConnection } from '../server/native-connection'
import { CaptureActions } from './CaptureActions'

const incomingPort=Platform.OS==='android'?requireOptionalNativeModule<IncomingSharePort>('GoodBuddyIncomingShare'):null
const voicePort=Platform.OS==='android'?requireOptionalNativeModule<VoicePort>('GoodBuddyVoice'):null

const nodeObservationPort=Platform.OS==='android'?requireOptionalNativeModule<NodeObservationPort>('GoodBuddyNodeObservation'):null

type RecordingOwner={token:string;conversationId:string;startedAt:number}
async function readVoiceCache(uri:string,token:string){
  const name=voiceCacheFileName(Paths.cache.uri,uri,token)
  if(!name)throw new Error('Unexpected voice cache file')
  const file=new File(Paths.cache,'GoodBuddyVoice',name)
  if(!file.exists||!Number.isSafeInteger(file.size)||file.size<=0||file.size>MAX_VOICE_BYTES)
    throw new Error('Recording is unavailable or exceeds 2 MiB')
  return boundedRead(file)
}

const fetcher: typeof fetch = (url,init) => expoFetch(String(url),init)
const digestHistory=(value:string)=>Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,value)

type Page='remote-workspace'|'context'|'incoming'|'projects'|'matters'|'conversations'|'chat'|'materials'|'models'|'diagnostics'|'server'
const pages: {id:Page;label:string}[]=[
  {id:'conversations',label:'Chats'},{id:'chat',label:'Chat'},{id:'materials',label:'Materials'},{id:'models',label:'Models'}
]
function NavigationButton({label,selected,onPress,wide}:{label:string;selected:boolean;onPress:()=>void;wide:boolean}){
  return <Pressable accessibilityRole="tab" accessibilityState={{selected}} accessibilityLabel={label} onPress={onPress} style={[styles.navButton,wide&&styles.navButtonWide,selected&&styles.navActive]}>
    <Text style={[styles.navText,selected&&styles.navActiveText]}>{label}</Text>
  </Pressable>
}
export function DirectChatPanel({diagnostics}:{diagnostics?:ReactNode}) {
  const [page,setPage]=useState<Page>('server')
  const [quickCapture,setQuickCapture]=useState(false)
  const [scopeExpanded,setScopeExpanded]=useState(false)
  const scroll=useRef<ScrollView>(null)
  const followLatest=useRef(true)
  const {width}=useWindowDimensions()
  const wide=width>=760
  const navigate=(next:Page)=>{
    if(next===page||reopening.current)return
    void voicePort?.stopPlayback().catch(()=>undefined)
    Keyboard.dismiss()
    followLatest.current=true
    setPage(next)
  }
  useEffect(()=>{
    const subscription=BackHandler.addEventListener('hardwareBackPress',()=>{
      if(reopening.current)return true
      if(page==='server')return false
      void voicePort?.stopPlayback().catch(()=>undefined)
      setPage('server');followLatest.current=true;return true
    })
    return ()=>subscription.remove()
  },[page])

  const [store,setStore]=useState<ChatStore|null>(null)
  const [conversations,setConversations]=useState<Conversation[]>([])
  const [projects,setProjects]=useState<LocalProject[]>([])
  const [matterStore,setMatterStore]=useState<LocalMatters|null>(null)
  const [matters,setMatters]=useState<LocalMatter[]>([])
  const [matterId,setMatterId]=useState<string|null>(null)
  const [matterChats,setMatterChats]=useState<MatterConversation[]>([])
  const [matterEntries,setMatterEntries]=useState<MatterEntry[]>([])
  const [matterTitle,setMatterTitle]=useState('')
  const [matterIntent,setMatterIntent]=useState('')
  const [matterKind,setMatterKind]=useState<MatterEntryKind>('understanding')
  const [matterText,setMatterText]=useState('')
  const [matterSource,setMatterSource]=useState<{id:string;sha256:string}|null>(null)
  const [matterStatus,setMatterStatus]=useState('')
  const [matterCheck,setMatterCheck]=useState<{id:string;status:string}|null>(null)
  const [matterContextIds,setMatterContextIds]=useState<string[]>([])
  const [matterContextSources,setMatterContextSources]=useState<string[]>([])
  const currentMatter=matters.find(m=>m.id===matterId)
  const [projectFilter,setProjectFilter]=useState<{kind:'all'}|{kind:'independent'}|{kind:'project';id:string}>({kind:'all'})
  const [editingProject,setEditingProject]=useState<string|null>(null)
  const [projectName,setProjectName]=useState('')
  const [projectDescription,setProjectDescription]=useState('')
  const [projectStatus,setProjectStatus]=useState('')
  const filteredProject=projectFilter.kind==='project'?projects.find(p=>p.id===projectFilter.id):undefined
  const visibleConversations=conversations.filter(c=>projectFilter.kind==='all'||(projectFilter.kind==='independent'?c.projectId===null:c.projectId===projectFilter.id))

  const [conversationId,setConversationId]=useState('')
  useEffect(()=>{setMatterSource(null);setMatterText('');setMatterCheck(null)},[conversationId,matterId])
  useEffect(()=>{setMatterCheck(null)},[page])
  useEffect(()=>{setMatterContextIds([]);setMatterContextSources([])},[conversationId,matterId,page,matterStore])
  const currentProject=projects.find(p=>p.id===conversations.find(c=>c.id===conversationId)?.projectId)
  const [title,setTitle]=useState('')
  const drafts=useRef(new Map<string,string>())
  const [turns,setTurns]=useState<ChatTurn[]>([])
  const [baseUrl,setBaseUrl]=useState(process.env.EXPO_PUBLIC_DIRECT_CHAT_BASE_URL ?? '')
  const [model,setModel]=useState('probe-model')
  const [modelProtocol,setModelProtocol]=useState<SupportedTextProtocol>('openai-chat-completions')
  const [anthropicImages,setAnthropicImages]=useState(false)
  const [maximumOutputTokens,setMaximumOutputTokens]=useState('')
  const [requestUsage,setRequestUsage]=useState(false)
  const [savedUsageOption,setSavedUsageOption]=useState<boolean|null>(null)
  const [contextWindowDraft,setContextWindowDraft]=useState('')
  const [savedContextWindow,setSavedContextWindow]=useState<number|null>(null)
  const [apiKey,setApiKey]=useState('')
  const [profileStore,setProfileStore]=useState<ModelProfiles|null>(null)
  const [profiles,setProfiles]=useState<{id:string;name:string}[]>([])
  const [pendingProfiles,setPendingProfiles]=useState<{id:string;name:string}[]>([])
  const [selectedProfile,setSelectedProfile]=useState<string|null>(null)
  const [profileInfo,setProfileInfo]=useState('')
  const [layerRevision,setLayerRevision]=useState(0)
  // Reference identities invalidate the preview immediately on any owner change.
  const [scopePreview,setScopePreview]=useState<{selection:ScopedSelection;conversationId:string;projects:typeof projects;conversations:typeof conversations;profiles:typeof profiles;revision:number}|null>(null)
  const [layerStatus,setLayerStatus]=useState('')
  const previewCurrent=scopePreview?.conversationId===conversationId&&scopePreview.projects===projects&&scopePreview.conversations===conversations&&scopePreview.profiles===profiles&&scopePreview.revision===layerRevision
  const selection=previewCurrent?scopePreview.selection:null
  useEffect(()=>{
    let alive=true
    if(!store||!profileStore||!conversationId){setScopePreview(null);return}
    void readScopedSelection(store,profileStore,conversationId).then(next=>{
      if(alive)setScopePreview({selection:next,conversationId,projects,conversations,profiles,revision:layerRevision})
    }).catch(()=>{if(alive){setScopePreview(null);setLayerStatus('Unable to read model selection. Reopen storage or refresh before sending.')}})
    return ()=>{alive=false}
  },[store,profileStore,conversationId,projects,conversations,profiles,layerRevision])
  const changeLayer=(layer:'project'|'conversation',profileId:string|null)=>{
    if(!store||!profileStore||!selection||busy||active.current||reopening.current||customizingProfile)return
    const id=layer==='project'?selection.projectId:conversationId
    if(!id)return
    reopening.current=true;setBusy(true);setLayerStatus('');setError('')
    const run=(async()=>{
      if(profileId!==null)await profileStore.resolve(profileId)
      await store.setModelLayer(layer,id,profileId)
      const result=await readScopedSelection(store,profileStore,conversationId)
      if(result.layers[layer]!==profileId)throw new Error('Layer readback mismatch')
      if(mounted.current){setSelectedMaterialIds([]);setLayerRevision(v=>v+1);setLayerStatus('Model selection saved. Review the active destination before sending.')}
    })().catch(()=>{if(mounted.current){setLayerRevision(v=>v+1);setLayerStatus('Model selection change not confirmed. Refresh and inspect before sending.')}})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const [profileName,setProfileName]=useState('')
  const [customHeaders,setCustomHeaders]=useState('')
  const [customBody,setCustomBody]=useState('')
  const [customizingProfile,setCustomizingProfile]=useState<string|null>(null)
  const [customizationStatus,setCustomizationStatus]=useState('')
  const resetCustomization=()=>{setCustomizingProfile(null);setCustomHeaders('');setCustomBody('');setCustomizationStatus('')}
  const unsavedConnection=()=>({baseUrl,model,protocol:modelProtocol,...(contextWindowDraft.trim()?{contextWindowTokens:Number(contextWindowDraft)}:{}),...(modelProtocol==='openai-chat-completions'&&requestUsage?{requestUsage:true}:{}),...(modelProtocol!=='openai-chat-completions'?{supportsImageInput:anthropicImages,...(modelProtocol==='anthropic-messages'&&maximumOutputTokens.trim()?{maximumOutputTokens:Number(maximumOutputTokens)}:{})}:{}),authentication:apiKey?'api-key' as const:'none' as const,...(apiKey?{apiKey}:{}),...parseCustomizationDraft(customHeaders,customBody,baseUrl)})
  const [catalog,setCatalog]=useState<string[]|null>(null)
  const [catalogStatus,setCatalogStatus]=useState('')
  const [catalogFilter,setCatalogFilter]=useState('')
  const clearCatalog=()=>{setCatalog(null);setCatalogStatus('');setCatalogFilter('')}
  const matchingModels=catalog?.filter(id=>id.toLowerCase().includes(catalogFilter.trim().toLowerCase()))??[]
  const [materialStore,setMaterialStore]=useState<LocalMaterials|null>(null)
  const [materials,setMaterials]=useState<MaterialRow[]>([])
  const [personalMaterials,setPersonalMaterials]=useState<MaterialRow[]>([])
  const [selectedMaterialIds,setSelectedMaterialIds]=useState<string[]>([])
  const [includeHistory,setIncludeHistory]=useState(true)
  const [readOnlyTools,setReadOnlyTools]=useState(false)
  const [remoteSelection,setRemoteSelection]=useState<(RemoteWorkspaceSelection & {conversationId:string})|null>(null)
  const remoteActive=useRef(false)
  const remoteForegroundEpoch=useRef(0)
  const [savedRemoteHost,setSavedRemoteHost]=useState<RemoteHostConfig|null>(null)
  const [remoteHostReading,setRemoteHostReading]=useState(false)
  const [hostLibrary,setHostLibrary]=useState<ManagedHost[]>([])
  const [hostBinding,setHostBinding]=useState<Awaited<ReturnType<ChatStore['managedHosts']['binding']>>>(null)
  useEffect(()=>{setRemoteSelection(null)},[conversationId,store])
  useEffect(()=>{
    const listener=AppState.addEventListener('change',state=>{if(state!=='active'){remoteForegroundEpoch.current++;setRemoteSelection(null);if(remoteActive.current)active.current?.abort()}})
    return ()=>listener.remove()
  },[])
  const [compressionRevision,setCompressionRevision]=useState(0)
  const [compressionRead,setCompressionRead]=useState<{conversationId:string;value:Awaited<ReturnType<ChatStore['compressionState']>>}|null>(null)
  const compressionState=compressionRead?.conversationId===conversationId?compressionRead.value:null
  const [compressionEnabled,setCompressionEnabled]=useState(false)
  const [compressionTrigger,setCompressionTrigger]=useState(String(defaultCompressionSettings.triggerTokens))
  const [compressionRecent,setCompressionRecent]=useState(String(defaultCompressionSettings.recentRawTokens))
  const [compressionStatus,setCompressionStatus]=useState('')
  const [summarySource,setSummarySource]=useState<SummaryModelSource>({kind:'current'})
  const [summaryPromptDraft,setSummaryPromptDraft]=useState(defaultSummaryPrompt)
  const [summaryPreview,setSummaryPreview]=useState<{id:string;profiles:typeof profiles;store:ModelProfiles;preview:SummaryProfilePreview}|null>(null)
  const savedSummarySource=compressionState?.settings.modelSource
  const savedSummaryId=savedSummarySource?.kind==='profile'?savedSummarySource.profileId:null
  const summaryPreviewCurrent=summaryPreview?.id===savedSummaryId&&summaryPreview?.profiles===profiles&&summaryPreview?.store===profileStore?summaryPreview.preview:null
  useEffect(()=>{
    let alive=true
    if(!profileStore||!savedSummaryId){setSummaryPreview(null);return}
    void readSummaryProfile(profileStore,savedSummaryId).then(preview=>{if(alive)setSummaryPreview({id:savedSummaryId,profiles,store:profileStore,preview})})
    return ()=>{alive=false}
  },[profileStore,profiles,savedSummaryId,compressionRevision])
  const summaryDestination=savedSummaryId?(summaryPreviewCurrent?'Summary connection: '+(profiles.find(p=>p.id===savedSummaryId)?.name??'Saved connection')+' · '+new URL(summaryPreviewCurrent.connection.baseUrl).origin+' · '+summaryPreviewCurrent.connection.model+' · '+protocolLabel(summaryPreviewCurrent.connection.protocol):'Saved summary connection unavailable or reading. Review Context settings.'):'Summary connection: current chat model'
  const resolveSummaryProfile=(id:string)=>verifySummaryProfile(profileStore!,id,summaryPreviewCurrent)

  useEffect(()=>{
    let alive=true
    if(!store||!conversationId){setCompressionRead(null);return}
    void store.compressionState(conversationId).then(value=>{
      if(alive){setCompressionRead({conversationId,value});setCompressionEnabled(value.settings.enabled);setCompressionTrigger(String(value.settings.triggerTokens));setCompressionRecent(String(value.settings.recentRawTokens));setSummarySource(value.settings.modelSource??{kind:'current'});setSummaryPromptDraft(value.settings.summaryPrompt??defaultSummaryPrompt)}
    }).catch(()=>{if(alive){setCompressionRead(null);setCompressionStatus('Unable to read saved context state. Reopen storage before sending.')}})
    return ()=>{alive=false}
  },[store,conversationId,compressionRevision])
  useEffect(()=>{setCompressionStatus('')},[conversationId])

  const selectedMaterials=materials.filter(row=>selectedMaterialIds.includes(row.id))
  const selectedBytes=selectedMaterials.reduce((sum,row)=>sum+row.size,0)
  const selectedImageCount=selectedMaterials.filter(row=>isModelImageMime(row.mimeType)).length
  const [materialText,setMaterialText]=useState('')
  const [materialStatus,setMaterialStatus]=useState('')
  const [revisionDraft,setRevisionDraft]=useState<RevisionDraft|null>(null)
  const [revisionText,setRevisionText]=useState('')
  const [revisionReason,setRevisionReason]=useState('')
  const [revisionCheck,setRevisionCheck]=useState<{id:string;message:string;text?:string}|null>(null)
  const clearRevision=()=>{setRevisionDraft(null);setRevisionText('');setRevisionReason('')}
  useEffect(()=>{clearRevision();setRevisionCheck(null)},[conversationId,page,materialStore])
  const [transcribeId,setTranscribeId]=useState<string|null>(null)
  const [transcribeEndpoint,setTranscribeEndpoint]=useState('')
  const [transcribeModel,setTranscribeModel]=useState('')
  const [transcribeKey,setTranscribeKey]=useState('')
  useEffect(()=>{setTranscribeId(null);setTranscribeKey('')},[conversationId,page])
  const [preview,setPreview]=useState<({id:string;text:string}|{id:string;uri:string})|null>(null)
  const [prompt,setPrompt]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const database=useRef<SQLite.SQLiteDatabase|null>(null)
  const initialization=useRef<Promise<void>|null>(null)
  const reopening=useRef(false)
  const active=useRef<AbortController|null>(null)
  const mounted=useRef(false)
  const pending=useRef<Promise<unknown>|null>(null)
  const recordingOwner=useRef<RecordingOwner|null>(null)
  const [recording,setRecording]=useState<RecordingOwner|null>(null)
  const [recordingSeconds,setRecordingSeconds]=useState(0)

  const startVoice=()=>{
    if(!voicePort||!materialStore||!conversationId||busy||active.current||reopening.current)return
    const port=voicePort,token=Crypto.randomUUID(),target=conversationId
    reopening.current=true;setBusy(true);setMaterialStatus('');setError('')
    Keyboard.dismiss()
    const run=(async()=>{
      if(!await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)){
        const permission=await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
        if(mounted.current)setMaterialStatus(permission===PermissionsAndroid.RESULTS.GRANTED?'Microphone permission granted. Tap Record voice note again to begin.':'Microphone permission not granted. No recording started.')
        return
      }
      if(!mounted.current||AppState.currentState!=='active')return
      await port.start(token)
      if(!mounted.current||AppState.currentState!=='active'){await port.discard(token);return}
      const owner={token,conversationId:target,startedAt:Date.now()}
      recordingOwner.current=owner
      setRecording(owner);setRecordingSeconds(0)
      setMaterialStatus('Recording locally. Stop and save or discard. Leaving the app interrupts the recording.')
    })().catch(async()=>{
      await port.discard(token).catch(()=>undefined)
      if(mounted.current)setMaterialStatus('Recording could not start. No material saved.')
    }).finally(()=>{
      pending.current=null
      if(!recordingOwner.current){reopening.current=false;if(mounted.current)setBusy(false)}
    })
    pending.current=run
  }
  const finishVoice=(save:boolean)=>{
    const owner=recordingOwner.current
    if(!owner||!voicePort||!materialStore)return
    const port=voicePort,local=materialStore
    recordingOwner.current=null;setRecording(null)
    const run=(async()=>{
      if(save){
        const result=await saveVoiceMaterial({port,store:local,conversationId:owner.conversationId,token:owner.token,read:readVoiceCache})
        const rows=await local.list(owner.conversationId)
         if(mounted.current){setMaterials(rows);setMaterialStatus('Voice note saved and verified locally ('+Math.ceil(result.durationMs/1000)+' s). '+(result.cleanupPending?'Temporary cache cleanup pending. ':'')+'Not transcribed or sent to a model.')}
      }else{
        await port.discard(owner.token)
        if(mounted.current)setMaterialStatus('Recording discarded or interrupted. No material saved.')
      }
    })().catch(error=>{if(mounted.current)setMaterialStatus(error instanceof VoiceMaterialError?error.message+' No material saved.':'Recording could not be saved or cleared. Check local materials before retrying.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  useEffect(()=>{
    if(!recording||!voicePort)return
    let checking=false,alive=true
    const port=voicePort
    const timer=setInterval(()=>{
      if(!alive||recordingOwner.current?.token!==recording.token||checking)return
      setRecordingSeconds(Math.min(MAX_VOICE_DURATION_MS/1000,Math.floor((Date.now()-recording.startedAt)/1000)))
      checking=true
      void port.isRecording(recording.token).then(value=>{
        if(alive&&!value&&recordingOwner.current?.token===recording.token)finishVoice(false)
      }).catch(()=>{if(alive&&recordingOwner.current?.token===recording.token)finishVoice(false)})
        .finally(()=>{checking=false})
    },500)
    const subscription=AppState.addEventListener('change',state=>{
      if(state==='background'&&recordingOwner.current?.token===recording.token)finishVoice(false)
    })
    return ()=>{alive=false;clearInterval(timer);subscription.remove()}
  },[recording])

  const [incoming,setIncoming]=useState<NativeShareState>({kind:'empty'})
  const incomingRef=useRef<NativeShareState>({kind:'empty'})
  const incomingRead=useRef(0)
  const savedIncomingToken=useRef<string|null>(null)
  const [incomingStatus,setIncomingStatus]=useState('')
  const applyIncoming=(next:NativeShareState)=>{
    incomingRef.current=next;setIncoming(next)
  }
  const refreshIncoming=async()=>{
    if(!incomingPort)return
    const version=++incomingRead.current
    try{
      const next=parseNativeShare(await incomingPort.snapshot())
      if(version!==incomingRead.current)return
      const previous=incomingRef.current
      if(previous.kind==='empty'||next.kind==='empty'||previous.token!==next.token){
        applyIncoming(next);setIncomingStatus('')
      }
    }catch{if(version===incomingRead.current)setIncomingStatus('Unable to read shared content. Share it again from the source app.')}
  }
  useEffect(()=>{
    if(!incomingPort)return
    void refreshIncoming()
    const link=Linking.addEventListener('url',event=>{
      if(event.url.endsWith('://expo-sharing'))void refreshIncoming()
    })
    const app=AppState.addEventListener('change',state=>{if(state==='active')void refreshIncoming()})
    return ()=>{incomingRead.current++;link.remove();app.remove()}
  },[])
  const handleIncoming=(save:boolean)=>{
    if(!incomingPort||busy||active.current||reopening.current)return
    const port=incomingPort,snapshot=incomingRef.current
    if(snapshot.kind==='empty'||(save&&(snapshot.kind!=='ready'||!materialStore||!conversationId||savedIncomingToken.current===snapshot.token)))return
    reopening.current=true;setBusy(true);setIncomingStatus('')
    const target=conversationId
    const run=(async()=>{
      const current=parseNativeShare(await port.snapshot())
      if(current.kind==='empty'||current.token!==snapshot.token){
        applyIncoming(current);throw new Error('Share changed')
      }
      if(save&&snapshot.kind==='ready'&&materialStore){
        const row=await saveNativeShare(materialStore,port,target,Crypto.randomUUID(),snapshot)
        savedIncomingToken.current=snapshot.token
        const rows=await materialStore.list(target)
         if(mounted.current){setMaterials(rows)}
      }
      if(!mounted.current)return
      // Native compare-and-clear is serialized with new intent delivery.
      const cleared=await port.clear(snapshot.token)
      await refreshIncoming()
      setIncomingStatus(save?(cleared?'Shared material saved and verified locally. No model request.':'Previous material saved locally; newer share retained.'):(cleared?'Share discarded.':'Share changed; newest share retained.'))
      if(cleared&&save&&incomingRef.current.kind==='empty'){
        setMaterialStatus('Shared material saved and verified locally.');if(!quickCapture)setPage('materials')
      }
    })().catch(()=>{if(mounted.current)setIncomingStatus('Share operation did not finish. File may exceed 8 MiB or lack a read grant. Check saved materials before retrying.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  async function refreshProfiles(next:ModelProfiles,isAlive:()=>boolean,preserveDraft=false) {
    const [items,pending,selected]=await Promise.all([next.list(),next.pending(),next.selected()])
    let info=''
    let usageOption:boolean|null=null
    let contextWindow:number|null=null
    if(selected){
      try{
        const c=await next.resolve(selected)
        contextWindow=c.contextWindowTokens??null
        if((c.protocol??'openai-chat-completions')==='openai-chat-completions')usageOption=c.requestUsage===true
        info=new URL(c.baseUrl).origin+' · '+c.model+' · '+protocolLabel(c.protocol)+' · '+(c.authentication==='api-key'?'API key':'No authentication')+' · '+Object.keys(c.customHeaders??{}).length+' custom header(s) / '+Object.keys(c.customBody??{}).length+' body field(s)'
      }catch{ /* Never fall back to the ad hoc fields on missing credentials. */ }
    }
    if(!isAlive())return
    clearCatalog();setSelectedMaterialIds([])
    setProfiles(items);setPendingProfiles(pending);setSelectedProfile(selected);setProfileInfo(info);setSavedUsageOption(usageOption);setSavedContextWindow(contextWindow);setContextWindowDraft(contextWindow===null?'':String(contextWindow))
    if(!preserveDraft||selected!==selectedProfile)resetCustomization()
    if(selected){setApiKey('');setBaseUrl('');setModel('');setModelProtocol('openai-chat-completions');setAnthropicImages(false);setMaximumOutputTokens('');setRequestUsage(false)}
  }

  async function loadStorage(isAlive:()=>boolean) {
    const db=await SQLite.openDatabaseAsync('goodbuddy-mobile-direct-chat-probe.db',{useNewConnection:true})
    try {
      const next=await openChatStore(db)
      const models=await openModelProfiles(db,nativeProfileSecrets)
      const localFiles=await openLocalMaterials(db,nativeMaterialFiles)
      const localMatters=await openLocalMatters(db,localFiles)
      const matterRows=await localMatters.list()
      if(!isAlive()){await db.closeAsync();return}
      await next.recoverAll()
      let list=await next.conversations()
      if(!list.length){
        await next.createConversation(Crypto.randomUUID(),'New conversation')
        list=await next.conversations()
      }
      const selected=await next.selectedConversation() ?? list[0]!.id
      await next.selectConversation(selected)
      const rows=await next.list(selected)
      const files=await localFiles.list(selected)
      const personalFiles=await localFiles.listPersonal()
      const projectRows=await next.projects()
      await refreshProfiles(models,isAlive)
      if(!isAlive()){await db.closeAsync();return}
      database.current=db
      setMatterStore(localMatters);setMatters(matterRows);setMatterId(null);setMatterChats([]);setMatterEntries([]);setMatterCheck(null);setMatterStatus('')
      setProfileStore(models);setMaterialStore(localFiles);setMaterials(files);setPersonalMaterials(personalFiles);setSelectedMaterialIds([]);setIncludeHistory(true);setReadOnlyTools(false);setPreview(null);setMaterialText('');setMaterialStatus('')
      setProjects(projectRows);setConversations(list);setConversationId(selected)
      setTitle(list.find(c=>c.id===selected)!.title)
      setPrompt(drafts.current.get(selected) ?? '')
      setTurns(rows);setStore(next)
    } catch(error) {
      await db.closeAsync().catch(()=>undefined)
      throw error
    }
  }

  useEffect(()=>{
    let alive=true
    mounted.current=true
    initialization.current=loadStorage(()=>alive).catch(()=>{
      if(alive)setError('Unable to open or read local chat storage')
    })
    return ()=>{
      alive=false;mounted.current=false
      const owner=recordingOwner.current
      recordingOwner.current=null
      if(owner)void voicePort?.discard(owner.token).catch(()=>undefined)
      void voicePort?.stopPlayback().catch(()=>undefined)
      active.current?.abort()
      const init=initialization.current
      const running=pending.current
      const db=database.current
      database.current=null
      void Promise.allSettled([init,running]).then(()=>db?.closeAsync()).catch(()=>undefined)
    }
  },[])

  const reopen=()=>{
    if(active.current||reopening.current||busy)return
    reopening.current=true
    drafts.current.set(conversationId,prompt)
    setBusy(true);setStore(null);setProfileStore(null);setMaterialStore(null);setMatterStore(null);setError('')
    const old=database.current
    database.current=null
    const run=(async()=>{
      if(old)await old.closeAsync()
      await loadStorage(()=>mounted.current)
    })().catch(()=>{if(mounted.current)setError('Unable to reopen local chat storage')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const changeConversation=(action:'new'|'select'|'rename',id?:string)=>{
    if(!store||!materialStore||busy||active.current||reopening.current)return
    if(action==='select'&&id===conversationId){navigate('chat');return}
    reopening.current=true
    setBusy(true);setError('')
    drafts.current.set(conversationId,prompt)
    const run=(async()=>{
      let selected=conversationId
      if(action==='new'){
        selected=Crypto.randomUUID()
        await store.createConversation(selected,'New conversation',projectFilter.kind==='project'?projectFilter.id:null)
      } else if(action==='select'){
        selected=id!
      } else {
        await store.renameConversation(selected,title)
      }
      await store.selectConversation(selected)
      const list=await store.conversations()
      const rows=await store.list(selected)
      const files=await materialStore.list(selected)
      const projectRows=await store.projects()
      if(mounted.current){
        setProjects(projectRows);setConversations(list);setConversationId(selected)
        setTitle(list.find(c=>c.id===selected)!.title)
        setTurns(rows);setMaterials(files);setSelectedMaterialIds([]);setIncludeHistory(true);setReadOnlyTools(false);setPreview(null);setMaterialText('');setMaterialStatus('');setPrompt(drafts.current.get(selected) ?? '')
        if(action!=='rename'){followLatest.current=true;setPage('chat')}
      }
    })().catch(()=>{if(mounted.current)setError('Unable to change conversation; reopen storage to read the saved state')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const resetProjectForm=()=>{setEditingProject(null);setProjectName('');setProjectDescription('')}
  const saveMatterContext=()=>{
    if(!matterStore||!materialStore||!matterId||!conversationId||busy||active.current||reopening.current||!matterContextIds.length)return
    reopening.current=true;setBusy(true);setMatterStatus('');setError('')
    const run=(async()=>{
      const row=await matterStore.saveContext({id:Crypto.randomUUID(),matterId,conversationId,entryIds:matterContextIds,sourceEntryIds:matterContextSources})
      const verified=await materialStore.verify(conversationId,row.id)
      const files=await materialStore.list(conversationId)
      if(mounted.current){
        setMaterials(files);setPreview({id:row.id,text:new TextDecoder('utf-8',{fatal:true}).decode(verified.bytes)})
        setSelectedMaterialIds([]);setIncludeHistory(false);setReadOnlyTools(false);setMatterContextIds([]);setMatterContextSources([])
        setMaterialStatus('Matter context saved locally. Review it, then explicitly select it for a request. No audio, images or other chat history copied. Nothing sent.')
        setPage('materials')
        scroll.current?.scrollTo({y:0,animated:false})
      }
    })().catch(()=>{if(mounted.current)setMatterStatus('Context snapshot failed. Check selected entries, readable text source integrity and the 64000-byte limit. Nothing sent.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const matterAction=(action:'create'|'open'|'link'|'append'|'check',targetId?:string)=>{
    if(!matterStore||busy||active.current||reopening.current)return
    if(action!=='create'&&action!=='open'&&!matterId)return
    reopening.current=true;setBusy(true);setMatterStatus('');setError('')
    const local=matterStore
    const run=(async()=>{
      let selected=matterId
      if(action==='create'){
        selected=Crypto.randomUUID()
        await local.create(selected,matterTitle,matterIntent)
      }else if(action==='open'){
        selected=targetId!
      }else if(action==='link'){
        await local.linkConversation(selected!,conversationId)
      }else if(action==='append'){
        await local.append({id:Crypto.randomUUID(),matterId:selected!,conversationId,kind:matterKind,text:matterText,
          ...(matterSource?{materialId:matterSource.id,materialSha256:matterSource.sha256}:{})})
      }else{
        const status=await local.checkSource(selected!,targetId!)
        if(mounted.current)setMatterCheck({id:targetId!,status})
      }
      const rows=await local.list()
      if(!selected||!rows.some(m=>m.id===selected))throw new Error('Matter not available')
      const chats=await local.conversations(selected),entries=await local.entries(selected)
      if(mounted.current){
        setMatters(rows);setMatterId(selected);setMatterChats(chats);setMatterEntries(entries)
        if(action==='create'){setMatterTitle('');setMatterIntent('');setMatterStatus('Matter created. Link a conversation to record progress.')}
        if(action==='link')setMatterStatus('Conversation linked. Its existing data stays in place.')
        if(action==='append'){setMatterText('');setMatterSource(null);setMatterStatus('Entry saved. Recorded claims are not independently verified.')}
      }
    })().catch(()=>{if(mounted.current)setMatterStatus('Matter operation failed. Check linked conversation, selected source, text limits or saved state.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const editProject=(project:LocalProject)=>{
    setEditingProject(project.id);setProjectName(project.name);setProjectDescription(project.description)
    setProjectStatus('');scroll.current?.scrollTo({y:0,animated:true})
  }
  const changeProject=(action:'save'|'archive'|'restore'|'move',id:string|null=null)=>{
    if(!store||busy||active.current||reopening.current)return
    if(action==='move'&&!conversationId)return
    reopening.current=true;setBusy(true);setError('');setProjectStatus('')
    const run=(async()=>{
      if(action==='save'){
        if(editingProject)await store.updateProject(editingProject,projectName,projectDescription)
        else await store.createProject(Crypto.randomUUID(),projectName,projectDescription)
        if(mounted.current){resetProjectForm();setProjectStatus('Project saved.')}
      }else if(action==='move'){
        await store.setConversationProject(conversationId,id)
        if(mounted.current){setProjectStatus(id?'Current conversation moved to project.':'Current conversation is independent.')}
      }else{
        await store.setProjectArchived(id!,action==='archive')
        if(mounted.current)setProjectStatus(action==='archive'?'Project archived. Existing conversations remain available.':'Project restored.')
      }
      const [nextProjects,nextConversations]=await Promise.all([store.projects(),store.conversations()])
      if(mounted.current){setProjects(nextProjects);setConversations(nextConversations)}
    })().catch(()=>{if(mounted.current)setError('Unable to change project; reopen storage to read saved state')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const changeProfile=(action:'create'|'select'|'remove'|'customized-copy'|'update-customization'|'toggle-usage'|'save-context-window',id:string|null=null)=>{
    if(!profileStore||busy||active.current||reopening.current)return
    reopening.current=true
    setBusy(true);setError('')
    const run=(async()=>{
      let failed=false
      let updateStarted=false
      try{
        if(action==='create'||action==='customized-copy'){
          const newId=Crypto.randomUUID()
          let connection
          if(action==='customized-copy'){
            if(!selectedProfile||customizingProfile!==selectedProfile)throw new Error('Select a source profile first')
            const source=await profileStore.resolve(selectedProfile)
            connection={...source,...parseCustomizationDraft(customHeaders,customBody,source.baseUrl)}
          }else connection=unsavedConnection()
          await profileStore.create(newId,profileName,connection)
          await profileStore.select(newId)
          if(mounted.current){setProfileName('');resetCustomization()}
        }else if(action==='update-customization'){
          if(!selectedProfile||customizingProfile!==selectedProfile)throw new Error('Select a profile first')
          const source=await profileStore.resolve(selectedProfile)
          const fields=parseCustomizationDraft(customHeaders,customBody,source.baseUrl)
          updateStarted=true
          await profileStore.updateCustomization(selectedProfile,fields)
          if(mounted.current){setProfileName('');resetCustomization()}
        }else if(action==='save-context-window'){
          if(!selectedProfile||customizingProfile)throw new Error('Select a saved connection')
          await profileStore.updateContextWindow(selectedProfile,contextWindowDraft.trim()?Number(contextWindowDraft):null)
        }else if(action==='toggle-usage'){
          if(!selectedProfile||customizingProfile||savedUsageOption===null)throw new Error('No compatible saved profile')
          await profileStore.updateUsageReporting(selectedProfile,!savedUsageOption)
        }else if(action==='select'){
          await profileStore.select(id)
        }else if(id){
          await profileStore.remove(id)
        }
      }catch{
        failed=true
        if(mounted.current)setError('Model profile change was not confirmed. Check HTTPS, JSON limits, reserved fields or secure storage. Reopen and inspect saved values before retrying.')
      }
      await refreshProfiles(profileStore,()=>mounted.current,failed&&(action==='create'||action==='customized-copy'||(action==='update-customization'&&!updateStarted)))
    })().catch(()=>{if(mounted.current){setProfileInfo('');setError('Unable to read saved model profiles; reopen storage before sending.');setProfileStore(null)}})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const editCustomization=()=>{
    if(!selectedProfile||!profileStore||busy||active.current||reopening.current)return
    reopening.current=true;setBusy(true);setCustomizationStatus('')
    const run=(async()=>{
      const source=await profileStore.resolve(selectedProfile)
      if(mounted.current){setCustomHeaders(JSON.stringify(source.customHeaders??{},null,2));setCustomBody(JSON.stringify(source.customBody??{},null,2));setProfileName('');setCustomizingProfile(selectedProfile)}
    })().catch(()=>{if(mounted.current)setCustomizationStatus('Unable to read selected profile.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const confirmRemoval=(id:string,name:string)=>Alert.alert('Remove model profile', 'Remove the saved connection and its credential for '+name+'? Conversation history is not deleted.',[
    {text:'Cancel',style:'cancel'},
    {text:'Remove',style:'destructive',onPress:()=>changeProfile('remove',id)}
  ])

  const checkCatalog=()=>{
    if(!profileStore||busy||active.current||reopening.current||customizingProfile||(selectedProfile?!profileInfo:!baseUrl.trim()))return
    const controller=new AbortController()
    active.current=controller
    let timedOut=false
    const timer=setTimeout(()=>{timedOut=true;controller.abort()},15000)
    setBusy(true);setError('');clearCatalog();setCatalogStatus('Checking model catalog…')
    const run=(async()=>{
      const connection=selectedProfile ? await profileStore.resolve(selectedProfile) :
        unsavedConnection()
      const ids=await listModels({...connection,signal:controller.signal},fetcher)
      if(mounted.current){
        setCatalog(ids)
        const selected=connection.model.trim()
        setCatalogStatus('Catalog reachable · '+ids.length+' model(s). '+(selected
          ? (ids.includes(selected)?'Current model is listed. ':'Current model is not listed. ')
          : '')+'Generation not tested.')
      }
    })().catch(error=>{
      if(!mounted.current)return
      setCatalogStatus(timedOut?'Catalog query timed out.':
        error instanceof DirectChatError?error.message+' Manual model entry is still available.':
        'Model configuration or catalog is unavailable. Manual model entry is still available.')
    }).finally(()=>{clearTimeout(timer);active.current=null;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const materialAction=(action:'pick'|'camera'|'observe-node'|'note'|'answer'|'preview'|'share'|'remove'|'play'|'personal',id?:string,prepareForRequest=false)=>{
    if(!materialStore||!conversationId||busy||active.current||reopening.current)return
    reopening.current=true
    setBusy(true);setMaterialStatus('');setError('')
    const run=(async()=>{
      await voicePort?.stopPlayback()
      if(action==='pick'){
        const picked=await DocumentPicker.getDocumentAsync({copyToCacheDirectory:true,multiple:false})
        if(picked.canceled)return
        const asset=picked.assets[0]!
        const bytes=await boundedRead(new File(asset.uri))
        let mimeType=asset.mimeType??'application/octet-stream'
        let name=asset.name
        try {
          const image=detectSupportedImage(bytes)
          mimeType=image.mimeType
          const dot=name.lastIndexOf('.')
          name=(dot>0?name.slice(0,dot):name)+'.'+image.extension
        } catch { /* Non-image files retain the picker type and name. */ }
        await materialStore.importPersonal(Crypto.randomUUID(),name,mimeType,bytes)
        setMaterialStatus('Local copy saved to your personal space and verified.')
        if(prepareForRequest){setQuickCapture(false);setPage('server')}
      }else if(action==='camera'){
        if(Platform.OS!=='android')return
         const result=await captureCameraMaterial({port:nativeCameraPort,store:materialStore,importPersonal:materialStore.importPersonal,conversationId,id:Crypto.randomUUID()})
        if(result.kind==='denied'){setMaterialStatus('Camera permission not granted. Enable it in system settings to take a photo.');return}
        if(result.kind==='canceled'){setMaterialStatus(result.cleanupPending?'Camera canceled. No material saved; temporary camera cache cleanup pending.':'Camera canceled. No material saved.');return}
        setPreview({id:result.row.id,uri:materialFile(result.row.id,result.row.name).uri})
        setMaterialStatus(result.cleanupPending?'Photo saved to your personal space and verified; temporary camera cache cleanup pending. No model request.':'Photo saved to your personal space and verified. No model request.')
        if(prepareForRequest){setQuickCapture(false);setPage('server')}
      }else if(action==='observe-node'){
        if(!nodeObservationPort||AppState.currentState!=='active')return
        const row=await saveNodeObservation({port:nodeObservationPort,store:materialStore,conversationId,id:Crypto.randomUUID()})
        const {bytes}=await materialStore.verify(conversationId,row.id)
        setPreview({id:row.id,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)})
        setMaterialStatus('Local device observation saved and verified. No remote execution or model request.')
      }else if(action==='personal'){
        if(!id)throw new Error('Personal file is unavailable')
        const verified=await materialStore.verifyPersonal(id)
        if(!canIncludeMaterial(verified.row))throw new Error('This personal file cannot be used as current model input')
        if(isImageMime(verified.row.mimeType))validateImageBytes(verified.bytes,verified.row.mimeType)
        const added=await materialStore.importFile(Crypto.randomUUID(),conversationId,verified.row.name,verified.row.mimeType,verified.bytes)
        const rows=await materialStore.list(conversationId)
        if(mounted.current){
          setMaterials(rows)
          setSelectedMaterialIds(ids=>{
            const current=rows.filter(row=>ids.includes(row.id))
            return selectionWithinLimits([...current,added])?[...ids,added.id]:ids
          })
          setMaterialStatus('Added to the current conversation as a local copy. Nothing uploaded.')
        }
      }else if(action==='note'){
        if(!materialText.trim())return
        await materialStore.importFile(Crypto.randomUUID(),conversationId,'Material.txt','text/plain',new TextEncoder().encode(materialText))
        setMaterialText('');setMaterialStatus('Text saved locally. Links have not been fetched.')
      }else if(action==='answer'){
        await materialStore.saveAnswer(Crypto.randomUUID(),conversationId,id!)
        setMaterialStatus('Markdown answer saved as a separate file.')
      }else if(action==='remove'){
        if((await nativeServerConnection.capturedReceive())?.sourceId===id)throw new Error('原材料仍用于待确认的组织保存。')
        await materialStore.remove(conversationId,id!)
        if(revisionDraft?.sourceId===id)clearRevision()
        setRevisionCheck(null)
        setSelectedMaterialIds(ids=>ids.filter(value=>value!==id))
        setPreview(null);setMaterialStatus('Local copy removed. Original source and chat remain.')
      }else{
        const {row,bytes}=await materialStore.verify(conversationId,id!)
        if(action==='play'){
          if(!voicePort||row.mimeType!==VOICE_MIME)throw new Error('Voice playback unavailable')
          validateVoiceBytes(bytes)
          await voicePort.play(materialFile(row.id,row.name).uri)
          setMaterialStatus('Local voice playback started. Use Stop playback to stop it.')
        }else if(action==='preview'){
          if(isImageMime(row.mimeType)){
            validateImageBytes(bytes,row.mimeType)
            setPreview({id:row.id,uri:materialFile(row.id,row.name).uri})
          }else{
            if(!row.mimeType.startsWith('text/')||bytes.byteLength>64000)throw new Error('Preview unavailable')
            setPreview({id:row.id,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)})
          }
          setMaterialStatus('Saved file verified.')
        }else{
          if(!await Sharing.isAvailableAsync())throw new Error('Sharing unavailable')
          await Sharing.shareAsync(materialFile(row.id,row.name).uri,{mimeType:row.mimeType,dialogTitle:'Share saved file'})
          setMaterialStatus('Share sheet closed. Delivery to another app is not verified.')
        }
      }
    })().catch(error=>{if(mounted.current)setMaterialStatus(error instanceof CameraMaterialError?error.message:action==='camera'?'Camera operation did not finish. Check saved materials before trying again.':action==='observe-node'?'Local observation did not finish. Check saved materials before retrying.':'File operation failed. Check file availability, size, or pending cleanup.')})
      .then(async()=>{const rows=await materialStore.list(conversationId),personalRows=await materialStore.listPersonal();if(mounted.current){setMaterials(rows);setPersonalMaterials(personalRows)}})
      .catch(()=>{if(mounted.current)setMaterialStatus('Unable to read local file list; reopen storage.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const revisionAction=(action:'prepare'|'save'|'source',row:MaterialRow)=>{
    if(!materialStore||!conversationId||busy||active.current||reopening.current||row.conversationId!==conversationId)return
    if(action==='save'&&(!revisionDraft||revisionDraft.sourceId!==row.id||revisionDraft.sourceSha256!==row.sha256))return
    reopening.current=true;setBusy(true);setError('');setMaterialStatus('')
    const run=(async()=>{
      await voicePort?.stopPlayback()
      if(action==='prepare'){
        const draft=await materialStore.prepareRevision(conversationId,row.id)
        if(mounted.current){setRevisionDraft(draft);setRevisionText(draft.text);setRevisionReason('')}
      }else if(action==='source'){
        const source=await materialStore.revisionSource(conversationId,row.id)
        if(mounted.current)setRevisionCheck(source.status==='verified'
          ?{id:row.id,message:'Direct source verified: '+source.row.name,text:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(source.bytes)}
          :{id:row.id,message:source.status==='missing'?'Direct source is no longer available. The recorded ID and hash remain.':'Direct source integrity does not match the recorded hash.'})
      }else{
        const result=await materialStore.saveRevision({id:Crypto.randomUUID(),conversationId,sourceId:row.id,sourceSha256:revisionDraft!.sourceSha256,text:revisionText,reason:revisionReason})
        const verified=await materialStore.verify(conversationId,result.id)
        const rows=await materialStore.list(conversationId)
        if(mounted.current){setMaterials(rows);clearRevision();setRevisionCheck(null);setPreview({id:result.id,text:new TextDecoder('utf-8',{fatal:true}).decode(verified.bytes)});setMaterialStatus('Revision saved as a separate material. Original unchanged. Nothing sent to a model.')}
      }
    })().catch(()=>{if(mounted.current)setMaterialStatus('Revision operation failed. Check source integrity, changed text, reason and the 64000-byte limit.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const readSavedPage=(sourceId:string,url:string)=>{
    if(!materialStore||!conversationId||busy||active.current||reopening.current)return
    const controller=new AbortController()
    active.current=controller
    reopening.current=true
    const timer=setTimeout(()=>controller.abort(),15000)
    setBusy(true);setMaterialStatus('Reading web page…');setError('')
    const run=(async()=>{
      const result=await saveWebReading({store:materialStore,conversationId,sourceId,id:Crypto.randomUUID(),confirmedUrl:url,signal:controller.signal,fetcher,allowLoopback:__DEV__})
      if(mounted.current){
        setPreview(null)
        setMaterialStatus(result.truncated?'Web text saved with source; extraction truncated.':'Web text saved with source. No model request.')
      }
    })().catch(error=>{
      if(mounted.current)setMaterialStatus(error instanceof WebReadError?error.message:'Unable to verify source or save web text.')
    }).then(async()=>{
      const rows=await materialStore.list(conversationId)
      if(mounted.current)setMaterials(rows)
    }).catch(()=>{if(mounted.current)setMaterialStatus('Unable to read saved materials. Reopen storage.')})
      .finally(()=>{clearTimeout(timer);active.current=null;reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const transcribeSavedVoice=(row:MaterialRow,target:TranscriptionTarget)=>{
    if(!materialStore||!conversationId||busy||active.current||reopening.current||row.conversationId!==conversationId)return
    const controller=new AbortController()
    active.current=controller;reopening.current=true
    const timer=setTimeout(()=>controller.abort(),60000)
    const foreground=AppState.addEventListener('change',state=>{if(state==='background')controller.abort()})
    setBusy(true);setMaterialStatus('Transcribing selected audio…');setError('');setTranscribeKey('');setTranscribeId(null)
    Keyboard.dismiss()
    const run=(async()=>{
      await voicePort?.stopPlayback()
      const result=await saveVoiceTranscription({store:materialStore,conversationId,sourceId:row.id,sourceSha256:row.sha256,id:Crypto.randomUUID(),target,signal:controller.signal,fetcher,allowLoopback:__DEV__})
      const verified=await materialStore.verify(conversationId,result.saved.id)
      if(mounted.current){
        setPreview({id:result.saved.id,text:new TextDecoder('utf-8',{fatal:true}).decode(verified.bytes)})
        setMaterialStatus('Unreviewed transcript saved with its audio source. Original audio unchanged. Select the text explicitly for a chat request.')
      }
    })().catch(error=>{
      if(mounted.current)setMaterialStatus(error instanceof TranscriptionError?error.message:'Unable to verify source or save transcript. Check local materials before retrying.')
    }).then(async()=>{
      const rows=await materialStore.list(conversationId)
      if(mounted.current)setMaterials(rows)
    }).catch(()=>{if(mounted.current)setMaterialStatus('Unable to read saved materials. Reopen storage.')})
      .finally(()=>{foreground.remove();clearTimeout(timer);active.current=null;reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const confirmTranscription=(row:MaterialRow)=>{
    if(busy||active.current||reopening.current)return
    let target:TranscriptionTarget
    try{target=transcriptionTarget({endpoint:transcribeEndpoint,model:transcribeModel,apiKey:transcribeKey},__DEV__)}
    catch(error){setMaterialStatus(error instanceof TranscriptionError?error.message:'Invalid transcription target.');return}
    Alert.alert('Send this audio for transcription?',row.name+' · '+row.size+' bytes\n\n'+target.endpoint+'\nModel: '+target.model+'\n\nThe service receives this audio and the configured credential, if any. Provider charges and retention may apply. No chat history or other materials are sent. Obtain consent before sending. The returned transcript may contain errors.',[
      {text:'Cancel',style:'cancel'},
      {text:'Send audio',onPress:()=>transcribeSavedVoice(row,target)}
    ])
  }
  const removeMaterial=(row:MaterialRow)=>Alert.alert('Remove local copy','Remove '+row.name+' from this conversation? The original external source and chat are unchanged. Saved revisions remain, but their direct source may become unavailable.',[
    {text:'Cancel',style:'cancel'},{text:'Remove',style:'destructive',onPress:()=>materialAction('remove',row.id)}
  ])

  const toggleMaterial=(row:MaterialRow)=>{
    if(busy||active.current||reopening.current||!canIncludeMaterial(row))return
    if(selectedMaterialIds.includes(row.id)){setSelectedMaterialIds(ids=>ids.filter(id=>id!==row.id));return}
    if(!selectionWithinLimits([...selectedMaterials,row])){
      setMaterialStatus(MATERIAL_LIMIT_NOTE);return
    }
    setSelectedMaterialIds(ids=>[...ids,row.id]);setMaterialStatus('')
  }
  const changeCompression=(action:'save'|'clear'|'compact')=>{
    if(!store||!profileStore||!conversationId||!compressionState||active.current||reopening.current||busy||customizingProfile)return
    if(action==='compact'&&(!selection||!connectionReady||!includeHistory))return
    const controller=new AbortController()
    if(action==='compact')active.current=controller
    else reopening.current=true
    setBusy(true);setError('');setCompressionStatus('')
    const changed=()=>{if(mounted.current)setCompressionRevision(v=>v+1)}
    const run=(async()=>{
      if(action==='save'){
        const settings=compressionSettingsSchema.parse({enabled:compressionEnabled,triggerTokens:Number(compressionTrigger),recentRawTokens:Number(compressionRecent),modelSource:summarySource,summaryPrompt:summaryPromptDraft})
        if(settings.modelSource?.kind==='profile')await profileStore.resolve(settings.modelSource.profileId)
        await store.setCompressionSettings(conversationId,settings)
        if(JSON.stringify((await store.compressionState(conversationId)).settings)!==JSON.stringify(settings))throw new Error('Settings not confirmed')
        if(mounted.current)setCompressionStatus('Compression settings saved.')
      }else if(action==='clear'){
        await store.clearCompression(conversationId)
        if(mounted.current)setCompressionStatus('Summary retired. Next history-enabled send uses full history unless automatic compression is enabled.')
      }else{
        const fresh=await verifyScopedSelection(store,profileStore,conversationId,selection!)
        const connection=fresh.connection??unsavedConnection()
        const readHistory=async()=>turnHistory(await store.list(conversationId))
        const previous=(await store.compressionState(conversationId)).active?.id
        const result=await prepareCompressedHistory({store,conversationId,history:await readHistory(),prompt:'',connection:{...connection,signal:controller.signal},profileId:fresh.choice.profileId,digest:digestHistory,id:Crypto.randomUUID(),force:true,expectedSettings:compressionState.settings,resolveSummaryProfile,fetcher,readHistory,onChanged:changed})
        if(mounted.current)setCompressionStatus(result.summaryId&&result.summaryId!==previous?'Context summary saved and verified. Original history retained.':'No additional eligible earlier turns to compress. Existing history retained.')
      }
    })().catch(error=>{
      if(mounted.current)setCompressionStatus(error instanceof Error&&/^(Context compression|Saved context summary|Context summary adoption)/u.test(error.message)?error.message:'Context change was not confirmed. Review saved settings, history and model connection.')
    }).finally(()=>{active.current=null;reopening.current=false;pending.current=null;changed();if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const send=()=>{
    if(!store||!profileStore||!materialStore||!conversationId||active.current||reopening.current||customizingProfile||!prompt.trim()||!connectionReady||!selection||(includeHistory&&!compressionState)||(readOnlyTools&&!toolModeAvailable))return
    const controller=new AbortController()
    active.current=controller
    setBusy(true);setError('')
    const text=prompt
    const toolMode=readOnlyTools
    const remote=remoteSelection?.conversationId===conversationId?remoteSelection:null
    if(remote&&(toolMode||selectedMaterialIds.length)){active.current=null;setBusy(false);setError('Choose only one workspace scope.');return}
    let remoteWorkspace:RemoteReadWorkspace|undefined
    const requestId=Crypto.randomUUID()
    followLatest.current=true;Keyboard.dismiss();setScopeExpanded(false)
    const run=(async()=>{
      // Fresh SQLite membership, global choice and secure envelope must match the displayed selection.
      let fresh:ScopedSelection
      try{fresh=await verifyScopedSelection(store,profileStore,conversationId,selection)}catch(error){
        if(mounted.current){setLayerRevision(v=>v+1);setLayerStatus('Model destination changed or is unavailable. Review the destination and send again.')}
        throw error
      }
      const connection=fresh.connection??unsavedConnection()
      if(controller.signal.aborted)return
      if(remote){
        // Consume the explicit scope before the connection attempt; never
        // restore credentials or silently repeat a failed attach.
        setRemoteSelection(null);remoteActive.current=true
        const assertHostCurrent=remote.managedHost?()=>store.managedHosts.assertCurrent(remote.managedHost!,remote.config):undefined
        await assertHostCurrent?.()
        if(controller.signal.aborted)return
        const stream=await openNativeAgentSsh(remote.config,{password:remote.password,privateKey:remote.privateKey},requestId,controller.signal,assertHostCurrent?{assertHostCurrent,digest:digestHistory}:undefined)
        remoteWorkspace=await prepareRemoteReadWorkspace({stream,config:remote.config,requestId,nonce:Crypto.randomUUID(),prompt:text,signal:controller.signal,newCallId:Crypto.randomUUID,...(remote.managedHost?{managedHost:remote.managedHost,assertHostCurrent,registryInspection:stream.registryInspection}:{})})
      }
      if(mounted.current){setPrompt('');setSelectedMaterialIds([]);setReadOnlyTools(false)}
      drafts.current.delete(conversationId)
      await runStoredChat({
        store,conversationId,id:requestId,prompt:text,remoteWorkspace,
        connection:{...connection,signal:controller.signal},
        materials:{store:materialStore,ids:selectedMaterialIds},includeHistory,readOnlyTools:toolMode,modelSelection:{source:fresh.choice.source,profileId:fresh.choice.profileId},
        compression:{digest:digestHistory,id:Crypto.randomUUID(),postId:Crypto.randomUUID(),onPostIssue:()=>{if(mounted.current)setError('Answer saved. Post-answer compression receipt not confirmed; reopen storage before retrying compression.')},expectedSettings:compressionState?.settings,resolveSummaryProfile,onChanged:()=>{if(mounted.current)setCompressionRevision(v=>v+1)}},
        fetcher,onCommitted:rows=>{if(mounted.current)setTurns(rows)}
      })
      const list=await store.conversations()
      if(mounted.current)setConversations(list)
    })().catch(error=>{if(mounted.current){setError(remote?'Remote connection or chat preparation was not confirmed. Check the pinned SSH host, installed Agent identity, workspace and connection; configure again explicitly.':error instanceof Error&&['Model destination changed','Model selection requires repair'].includes(error.message)?'Model destination changed or is unavailable. Review the active connection and send again.':error instanceof Error&&/^(Context compression|Saved context summary|Context summary adoption)/u.test(error.message)?error.message:'Chat preparation failed. Check model configuration, selected file format, size and integrity; reopen storage if needed.');setPrompt(text);setSelectedMaterialIds(selectedMaterialIds);setReadOnlyTools(toolMode)}})
      .finally(async()=>{try{await remoteWorkspace?.close()}catch{if(mounted.current)setError('Remote workspace close was not confirmed; SSH connection was closed.')}finally{remoteActive.current=false;active.current=null;pending.current=null;if(mounted.current)setBusy(false)}})
    pending.current=run
  }

  const connectionReady=!customizingProfile&&!!selection&&(selection.status==='ready'||(selection.status==='unsaved'&&!!baseUrl.trim()&&!!model.trim()))
  let destination='Reading model selection…'
  if(customizingProfile)destination='Save or cancel request-field edits before sending'
  else if(selection?.status==='repair-required')destination='Model selection requires repair · '+selection.choice.ignored?.layer+' · '+selection.choice.ignored?.reason
  else if(selection?.status==='unavailable')destination='Saved '+selection.choice.source+' connection unavailable'
  else if(selection?.connection){const c=selection.connection;destination=selection.choice.source+' · '+(profiles.find(p=>p.id===selection.choice.profileId)?.name??'Saved connection')+' · '+new URL(c.baseUrl).origin+' · '+c.model+' · '+protocolLabel(c.protocol)}
  else if(selection?.status==='unsaved'){
    destination='Choose a model connection'
    if(connectionReady)try{destination='global · '+new URL(baseUrl).origin+' · '+model.trim()+' · '+protocolLabel(modelProtocol)}catch{destination='Invalid model URL'}
  }
  const toolModeAvailable=!!selectedMaterialIds.length&&selectedMaterials.length===selectedMaterialIds.length&&selectedMaterials.every(m=>m.mimeType.startsWith('text/'))
  const configuredWindow=selection?.connection?.contextWindowTokens??(selection?.status==='unsaved'&&contextWindowDraft.trim()?Number(contextWindowDraft):undefined)
  const roughInput=!busy&&prompt.trim()&&selectedMaterialIds.length===0?estimateContextInputTokens({history:includeHistory?turnHistory(turns):[],prompt:prompt.trim()}):undefined
  const previewUrl=preview&&'text' in preview?readablePageUrl(preview.text,__DEV__):null
  const currentTitle=conversations.find(c=>c.id===conversationId)?.title??'Opening local workspace…'
  return <KeyboardAvoidingView style={styles.workspace} behavior={Platform.OS==='ios'?'padding':'height'}>
    <View style={[styles.main,page!=='server'&&{display:'none'}]}>
       <ConnectionPanel hidden={page!=='server'} onTakePhoto={()=>{setQuickCapture(true);void materialAction('camera',undefined,true)}} onPickLocalFile={()=>{setQuickCapture(true);void materialAction('pick',undefined,true)}} localMaterials={personalMaterials} onUseLocalMaterial={async id=>{
         if(!materialStore)return null
         const verified=await materialStore.verifyPersonal(id)
         if(!verified.row.mimeType.startsWith('text/')||verified.bytes.length>64_000)return null
         const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(verified.bytes)
         if(!text.trim()||text.includes('\u0000'))return null
         return {id:verified.row.id,name:verified.row.name,mimeType:verified.row.mimeType,size:verified.row.size,sha256:verified.row.sha256,source:'local-file' as const,scope:'current-request' as const,text}
       }} onUploadLocalMaterial={async (id, projectId) => {
         if (!materialStore || !projectId) throw new Error('请选择项目空间后再上传。')
         const verified = await materialStore.verifyPersonal(id)
         if (!verified.bytes.length) throw new Error('空文件不能上传。')
         await nativeServerConnection.receiveResource(projectId, Crypto.randomUUID(), verified.row.name, verified.bytes, verified.row.sha256)
       }} onOpenLocalWorkspace={()=>{setQuickCapture(false);navigate('chat')}}/>
    </View>
    {page!=='server'&&<>
    <View style={styles.topbar}>
      <View style={{flex:1,minWidth:0,gap:3}}>
        <Text style={styles.brand}>{quickCapture?'添加材料':'GoodBuddy · 本地'}</Text>
        <Text style={styles.subtitle} numberOfLines={1}>{currentProject?currentProject.name+' · ':''}{currentTitle}</Text>
      </View>
      {!quickCapture&&<Pressable accessibilityRole="button" accessibilityLabel="Open diagnostics" style={styles.smallButton} onPress={()=>navigate('diagnostics')}><Text style={styles.navText}>Diagnostics</Text></Pressable>}
      <Pressable accessibilityRole="button" accessibilityLabel="返回组织工作空间" disabled={!!recording} style={styles.smallButton} onPress={()=>{setQuickCapture(false);navigate('server')}}><Text style={styles.navText}>返回</Text></Pressable>
    </View>
    <View style={[styles.layout,wide&&styles.layoutWide]}>
      {!quickCapture&&<View accessibilityRole="tablist" style={[styles.navigation,wide&&styles.navigationWide]}>
        {pages.map(item=><NavigationButton key={item.id} label={item.label} wide={wide} selected={page===item.id} onPress={()=>navigate(item.id)}/>)}
      </View>}
      <View style={styles.main}>
        {incoming.kind!=='empty'&&page!=='incoming'&&<View style={styles.activity}>
          <Text style={styles.note}>Incoming share · not saved</Text>
          <Pressable accessibilityRole="button" disabled={busy} style={styles.smallButton} onPress={()=>navigate('incoming')}><Text>Review incoming share</Text></Pressable>
        </View>}
        {busy&&<View style={styles.activity}>
          <Text style={styles.note}>Working…</Text>
          {!!active.current&&<Pressable accessibilityRole="button" style={styles.smallButton} onPress={()=>active.current?.abort()}><Text style={styles.navText}>Cancel request</Text></Pressable>}
        </View>}
        {!!error&&<View style={styles.notice}><Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text><Pressable accessibilityRole="button" style={styles.smallButton} disabled={busy} onPress={reopen}><Text style={styles.navText}>Reopen storage</Text></Pressable></View>}
        <ScrollView key={page==='chat'?'chat-'+conversationId:page} ref={scroll}
          style={styles.scroll} contentContainerStyle={styles.pageContent}
          keyboardShouldPersistTaps="handled" nestedScrollEnabled
          onScroll={event=>{if(page==='chat'){const {contentOffset,contentSize,layoutMeasurement}=event.nativeEvent;followLatest.current=contentSize.height-layoutMeasurement.height-contentOffset.y<100}}}
          scrollEventThrottle={32}
          onContentSizeChange={()=>{if(page==='chat'&&followLatest.current)scroll.current?.scrollToEnd({animated:false})}}>
          {page==='conversations'&&<>
    <Text style={styles.heading}>Conversations</Text>
    <Pressable accessibilityRole="button" accessibilityLabel="Manage projects" style={styles.secondary} onPress={()=>navigate('projects')}><Text>Projects · {projects.length}</Text></Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel="Open matters" style={styles.secondary} onPress={()=>navigate('matters')}><Text>Matters · {matters.length}</Text></Pressable>
    <View style={styles.scopeRow}>
      <Pressable accessibilityRole="button" accessibilityState={{selected:projectFilter.kind==='all'}} disabled={busy} style={[styles.smallButton,projectFilter.kind==='all'&&styles.selected]} onPress={()=>setProjectFilter({kind:'all'})}><Text>All chats</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityState={{selected:projectFilter.kind==='independent'}} disabled={busy} style={[styles.smallButton,projectFilter.kind==='independent'&&styles.selected]} onPress={()=>setProjectFilter({kind:'independent'})}><Text>Independent</Text></Pressable>
    </View>
    {filteredProject&&<View style={styles.turn}><Text style={styles.heading}>{filteredProject.name}</Text><Text style={styles.note}>{filteredProject.status} · {filteredProject.conversationCount} conversation(s)</Text><Text selectable style={styles.note}>{filteredProject.description}</Text></View>}
    <Pressable accessibilityRole="button" disabled={busy||!store||(projectFilter.kind==='project'&&filteredProject?.status!=='active')} style={styles.secondary} onPress={()=>changeConversation('new')}><Text>{filteredProject?'New conversation in project':'New conversation'}</Text></Pressable>
    {!visibleConversations.length&&<Text style={styles.note}>No conversations in this view.</Text>}
    {visibleConversations.map(c=><Pressable key={c.id} accessibilityRole="button" accessibilityState={{selected:c.id===conversationId,disabled:busy}} disabled={busy} style={[styles.secondary,c.id===conversationId&&styles.selected]} onPress={()=>changeConversation('select',c.id)}><Text>{c.title} · {c.turnCount} turn(s)</Text>{c.projectId&&<Text style={styles.note}>{projects.find(p=>p.id===c.projectId)?.name??'Project unavailable'}</Text>}</Pressable>)}
    {!!conversationId&&<View style={styles.rename}>
      <TextInput accessibilityLabel="Conversation title" style={[styles.input,{flex:1}]} maxLength={120} value={title} onChangeText={setTitle} editable={!busy}/>
      <Pressable accessibilityRole="button" disabled={busy||!title.trim()} style={styles.secondary} onPress={()=>changeConversation('rename')}><Text>Rename</Text></Pressable>
    </View>}
          </>}
          {page==='incoming'&&<>
            <Text style={styles.heading}>Incoming share</Text>
            <Text style={styles.note}>Nothing is sent to a model. Links are kept as text without opening them. Shared files are read only after you confirm save, up to 8 MiB. A pending system share is temporary.</Text>
            {incoming.kind==='ready'&&<>
              {incoming.share.kind==='file'
                ? <Text selectable style={styles.prompt}>Shared file · {incoming.share.mimeType} · filename and size checked on save</Text>
                : <><Text style={styles.prompt}>{incoming.share.kind==='url'?'Shared link':'Shared text'} · {incoming.share.size} bytes</Text><Text selectable style={styles.answer}>{incoming.share.text}</Text></>}
              <View style={styles.turn}>
                <Text style={styles.heading}>Save to current conversation</Text>
                <Text selectable>{currentProject?currentProject.name+' · ':''}{currentTitle}</Text>
                <Pressable accessibilityRole="button" disabled={busy||!materialStore||!conversationId||savedIncomingToken.current===incoming.token} style={styles.secondary} onPress={()=>handleIncoming(true)}><Text>{incoming.share.kind==='file'?'Save shared file here':'Save shared text here'}</Text></Pressable>
                <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>navigate('conversations')}><Text>Choose another conversation</Text></Pressable>
              </View>
            </>}
            {incoming.kind==='unsupported'&&<Text style={styles.note}>Unsupported share. Use a single plain text, link, image, PDF or supported document with a read grant.</Text>}
            {incoming.kind!=='empty'&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>handleIncoming(false)}><Text>Discard incoming share</Text></Pressable>}
            {incoming.kind==='empty'&&<Text style={styles.note}>No pending share.</Text>}
            {!!incomingStatus&&<Text accessibilityLiveRegion="polite" style={styles.note}>{incomingStatus}</Text>}
          </>}
          {page==='projects'&&<>
            <Text style={styles.heading}>Projects</Text>
            <Text style={styles.note}>Organize conversations around a purpose. Project membership does not share history or send other conversations' materials to the model.</Text>
            <Text style={styles.prompt}>{editingProject?'Edit project':'Create project'}</Text>
            <TextInput accessibilityLabel="Project name" style={styles.input} value={projectName} onChangeText={setProjectName} maxLength={120} placeholder="Project name" editable={!busy}/>
            <TextInput accessibilityLabel="Project description" style={[styles.input,{minHeight:70}]} multiline value={projectDescription} onChangeText={setProjectDescription} maxLength={2000} placeholder="What are you trying to accomplish?" editable={!busy}/>
            <Pressable accessibilityRole="button" disabled={busy||!store||!projectName.trim()} style={styles.secondary} onPress={()=>changeProject('save')}><Text>{editingProject?'Save project changes':'Create project'}</Text></Pressable>
            {!!editingProject&&<Pressable accessibilityRole="button" disabled={busy} style={styles.smallButton} onPress={resetProjectForm}><Text>Cancel editing</Text></Pressable>}
            {!!projectStatus&&<Text accessibilityLiveRegion="polite" style={styles.note}>{projectStatus}</Text>}
            <View style={styles.turn}>
              <Text style={styles.heading}>Current conversation</Text>
              <Text selectable style={styles.prompt}>{currentTitle}</Text>
              <Text style={styles.note}>{currentProject?currentProject.name+' · '+currentProject.status:'Independent conversation'}</Text>
              {!!currentProject&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>changeProject('move',null)}><Text>Remove from project</Text></Pressable>}
            </View>
            {projects.map(project=><View key={project.id} style={styles.turn}>
              <Text selectable style={styles.heading}>{project.name}</Text>
              <Text style={styles.note}>{project.status} · {project.conversationCount} conversation(s)</Text>
              {!!project.description&&<Text selectable style={styles.answer}>{project.description}</Text>}
              <Pressable accessibilityRole="button" accessibilityLabel={'Open project '+project.name} disabled={busy} style={styles.secondary} onPress={()=>{setProjectFilter({kind:'project',id:project.id});navigate('conversations')}}><Text>Open project</Text></Pressable>
              {project.status==='active'&&currentProject?.id!==project.id&&!!conversationId&&<Pressable accessibilityRole="button" accessibilityLabel={'Move current conversation to '+project.name} disabled={busy} style={styles.secondary} onPress={()=>changeProject('move',project.id)}><Text>Move current conversation here</Text></Pressable>}
              <View style={styles.scopeRow}>
                <Pressable accessibilityRole="button" accessibilityLabel={'Edit project '+project.name} disabled={busy} style={styles.smallButton} onPress={()=>editProject(project)}><Text>Edit</Text></Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={(project.status==='active'?'Archive project ':'Restore project ')+project.name} disabled={busy} style={styles.smallButton} onPress={()=>changeProject(project.status==='active'?'archive':'restore',project.id)}><Text>{project.status==='active'?'Archive':'Restore'}</Text></Pressable>
              </View>
            </View>)}
          </>}
          {page==='matters'&&<>
    <Text style={styles.heading}>Matters</Text>
    <Text style={styles.note}>Keep working on the same concrete matter across conversations. Local records only; no automatic model context, task execution or proof of completion.</Text>
    {!!matterStatus&&<Text accessibilityLiveRegion="polite" style={styles.note}>{matterStatus}</Text>}
    <TextInput accessibilityLabel="Matter title" value={matterTitle} onChangeText={setMatterTitle} maxLength={120} editable={!busy} style={styles.input} placeholder="What is the matter?"/>
    <TextInput accessibilityLabel="Matter intent" value={matterIntent} onChangeText={setMatterIntent} maxLength={2000} editable={!busy} multiline style={[styles.input,{minHeight:70}]} placeholder="What are we trying to achieve?"/>
    <Pressable accessibilityRole="button" disabled={busy||!matterStore||!matterTitle.trim()||!matterIntent.trim()} style={styles.secondary} onPress={()=>matterAction('create')}><Text>Create matter</Text></Pressable>
    {matters.map(m=><Pressable key={m.id} accessibilityRole="button" accessibilityLabel={'Open matter '+m.title} accessibilityState={{selected:m.id===matterId}} disabled={busy} style={[styles.secondary,m.id===matterId&&styles.selected]} onPress={()=>matterAction('open',m.id)}><Text>{m.title}</Text></Pressable>)}
    {currentMatter&&<View style={styles.turn}>
      <Text selectable style={styles.heading}>{currentMatter.title}</Text>
      <Text selectable style={styles.answer}>{currentMatter.intent}</Text>
      <Text style={styles.note}>Linked conversations · {matterChats.length}</Text>
      {matterChats.map(c=><Pressable key={c.id} accessibilityRole="button" accessibilityLabel={'Open linked conversation '+c.title} disabled={busy} style={styles.secondary} onPress={()=>{if(c.id===conversationId)navigate('chat');else changeConversation('select',c.id)}}><Text>{c.title}{c.id===conversationId?' · current':''}</Text></Pressable>)}
      {!matterChats.some(c=>c.id===conversationId)?<Pressable accessibilityRole="button" disabled={busy||!conversationId} style={styles.secondary} onPress={()=>matterAction('link')}><Text>Link current conversation</Text></Pressable>:<>
        <Text style={styles.note}>Record a new entry from this conversation. A result is a recorded observation, not an independently verified outcome.</Text>
        <View style={styles.scopeRow}>{MATTER_ENTRY_KINDS.map(k=><Pressable key={k} accessibilityRole="button" accessibilityState={{selected:k===matterKind}} disabled={busy} style={[styles.smallButton,k===matterKind&&styles.selected]} onPress={()=>setMatterKind(k)}><Text>{k}</Text></Pressable>)}</View>
        <TextInput accessibilityLabel="Matter entry text" value={matterText} onChangeText={setMatterText} multiline maxLength={4000} editable={!busy} style={[styles.input,{minHeight:100}]} placeholder="What did we learn, decide, do or observe?"/>
        <Text style={styles.note}>Optional source from the current conversation (verified at save). Does not prove the claim in the entry.</Text>
        {materials.filter(m=>m.state==='ready').map(m=><Pressable key={m.id} accessibilityRole="checkbox" accessibilityLabel={'Link source '+m.name} accessibilityState={{checked:matterSource?.id===m.id}} disabled={busy} style={[styles.secondary,matterSource?.id===m.id&&styles.selected]} onPress={()=>setMatterSource(matterSource?.id===m.id?null:{id:m.id,sha256:m.sha256})}><Text>{m.name}</Text></Pressable>)}
        <Pressable accessibilityRole="button" disabled={busy||!matterText.trim()} style={styles.secondary} onPress={()=>matterAction('append')}><Text>Save matter entry</Text></Pressable>
      </>}
      <Text style={styles.heading}>History</Text>
      {matterChats.some(c=>c.id===conversationId)&&<>
        <Text style={styles.note}>Choose up to {MAX_MATTER_CONTEXT_ENTRIES} history entries for a local context snapshot in this linked conversation. Title, initial intent, selected records and their source references are included. Source text is copied only if separately selected and verified. No other chat messages, audio or images are copied. Maximum 64000 bytes. Review before sending.</Text>
        <Pressable accessibilityRole="button" disabled={busy||!matterContextIds.length} style={styles.secondary} onPress={saveMatterContext}><Text>Save context snapshot · {matterContextIds.length} selected</Text></Pressable>
      </>}
      {matterEntries.map(e=><View key={e.id} style={styles.turn}>
        <Text style={styles.note}>{e.kind} · {new Date(e.createdAt).toLocaleString()} · {matterChats.find(c=>c.id===e.conversationId)?.title??e.conversationId}</Text>
        <Text selectable style={styles.answer}>{e.text}</Text>
        {matterChats.some(c=>c.id===conversationId)&&<Pressable accessibilityRole="checkbox" accessibilityLabel={'Include entry '+e.id} accessibilityState={{checked:matterContextIds.includes(e.id)}} disabled={busy||(!matterContextIds.includes(e.id)&&matterContextIds.length>=MAX_MATTER_CONTEXT_ENTRIES)} style={[styles.secondary,matterContextIds.includes(e.id)&&styles.selected]} onPress={()=>{
          if(matterContextIds.includes(e.id)){setMatterContextIds(ids=>ids.filter(id=>id!==e.id));setMatterContextSources(ids=>ids.filter(id=>id!==e.id))}
          else setMatterContextIds(ids=>[...ids,e.id])
        }}><Text>{matterContextIds.includes(e.id)?'Entry included':'Include entry in snapshot'}</Text></Pressable>}
        {!!e.materialId&&<>
          <Text selectable style={styles.note}>Source: {e.materialName} · SHA-256 {e.materialSha256}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={'Check matter source '+e.id} disabled={busy} style={styles.secondary} onPress={()=>matterAction('check',e.id)}><Text>Check source</Text></Pressable>
          {matterCheck?.id===e.id&&<Text style={styles.note}>Source integrity: {matterCheck.status}. This does not verify the entry's claim.</Text>}
          {matterContextIds.includes(e.id)&&<Pressable accessibilityRole="checkbox" accessibilityLabel={'Include text source '+e.id} accessibilityState={{checked:matterContextSources.includes(e.id)}} disabled={busy} style={[styles.secondary,matterContextSources.includes(e.id)&&styles.selected]} onPress={()=>setMatterContextSources(ids=>ids.includes(e.id)?ids.filter(id=>id!==e.id):[...ids,e.id])}><Text>{matterContextSources.includes(e.id)?'Source text included':'Include source text if readable'}</Text></Pressable>}
        </>}
      </View>)}
    </View>}
          </>}
          {page==='materials'&&quickCapture&&<>
             <CaptureActions disabled={busy||!materialStore||!conversationId} onPickFile={()=>materialAction('pick')} onTakePhoto={Platform.OS==='android'?()=>materialAction('camera'):undefined} onPickRemoteFile={()=>{setQuickCapture(false);navigate('server')}}/>
            {!!materialStatus&&<Text accessibilityLiveRegion="polite" style={styles.note}>{materialStatus}</Text>}
          </>}
          {page==='materials'&&!quickCapture&&<>
    <Text style={styles.heading}>Local materials and saved answers</Text>
    {!!materialStatus&&<Text accessibilityLiveRegion="polite" style={styles.note}>{materialStatus}</Text>}
    <Text style={styles.note}>To read a web page, save a single HTTPS URL, preview it, then choose Read web page.</Text>
    <Text style={styles.note}>Private app copies, up to 8 MiB per file. Not automatically sent to a model or uploaded. Selected UTF-8 text and PNG/JPEG images can enter the next request. Images require a vision-capable model; original metadata is included. Device backup policy may apply.</Text>
    <Text style={styles.heading}>本机个人空间</Text>
    <Text style={styles.note}>拍照或选择本机文件后会保存在这里，并跨会话保留。加入当前对话只会创建本机副本，不会上传到组织或项目空间。</Text>
    {!personalMaterials.some(row=>row.state==='ready')&&<Text style={styles.note}>还没有本机文件。</Text>}
    {personalMaterials.filter(row=>row.state==='ready').map(row=>{
      const ready=canIncludeMaterial(row)
      const added=materials.some(item=>item.state==='ready'&&item.kind==='material'&&item.name===row.name&&item.mimeType===row.mimeType&&item.sha256===row.sha256)
      return <View key={'personal:'+row.id} style={styles.turn}>
        <Text selectable style={styles.prompt}>{row.name}</Text>
        <Text style={styles.note}>本机个人空间 · {row.mimeType} · {row.size} bytes</Text>
        {!ready&&<Text style={styles.note}>{row.mimeType.startsWith('image/')?(row.mimeType==='image/webp'?'已保存在本机。当前模型输入仅支持 PNG/JPEG，WebP 可继续保留或上传到项目空间。':isImageMime(row.mimeType)?'已保存在本机。当前模型输入仅支持 4 MiB 以内的 PNG/JPEG 图片。':'已保存在本机。当前模型输入不支持此图片格式。'):'已保存在本机。当前对话仅支持 64000 字节以内的 UTF-8 文字；可上传到项目空间后使用。'}</Text>}
        {ready&&<Pressable accessibilityRole="button" accessibilityLabel={'Add '+row.name+' to current conversation'} disabled={busy||added} style={styles.secondary} onPress={()=>materialAction('personal',row.id)}><Text>{added?'Added to current conversation':'Add to current conversation'}</Text></Pressable>}
      </View>
    })}
    <Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('pick')}><Text>Import local file</Text></Pressable>
    {Platform.OS==='android'&&<Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('camera')}><Text>Take photo</Text></Pressable>}
    {nodeObservationPort&&<><Text style={styles.note}>Save a point-in-time observation of this Android device: battery, power source, interactive state and uptime. No remote reachability check or upload.</Text><Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('observe-node')}><Text>Observe this device</Text></Pressable></>}
    {voicePort&&<View style={styles.turn}>
      <Text style={styles.note}>Voice note: up to 120 seconds / 2 MiB. Record only with consent. Local recording and playback; no automatic transcription or model request. Leaving the foreground or reaching the limit discards an unfinished recording.</Text>
      {recording?<><Text accessibilityLiveRegion="polite" style={styles.prompt}>Recording · {recordingSeconds} / 120 s</Text>
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={()=>finishVoice(true)}><Text>Stop and save recording</Text></Pressable>
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={()=>finishVoice(false)}><Text>Discard recording</Text></Pressable>
      </>:<Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={startVoice}><Text>Record voice note</Text></Pressable>}
      {!recording&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>{void voicePort.stopPlayback().then(()=>setMaterialStatus('Local playback stopped.')).catch(()=>setMaterialStatus('Unable to stop playback.'))}}><Text>Stop playback</Text></Pressable>}
    </View>}
    <Pressable accessibilityRole="checkbox" accessibilityLabel="Read selected text with tools" accessibilityState={{checked:readOnlyTools}} disabled={busy||(!toolModeAvailable&&!readOnlyTools)} style={[styles.secondary,readOnlyTools&&styles.selected]} onPress={()=>setReadOnlyTools(v=>!v)}><Text>{readOnlyTools?'Read-only workspace tools enabled for next request':'Use read-only workspace tools (selected text)'}</Text></Pressable>
    {readOnlyTools&&<Text style={styles.note}>Only the selected text files are available. File names, hashes and model-requested pages go to the current model. Up to four reads, no shell or writes.</Text>}
    <TextInput accessibilityLabel="Material text or link" value={materialText} onChangeText={setMaterialText} style={[styles.input,{minHeight:60}]} multiline maxLength={64000} placeholder="Save text or link without fetching" editable={!busy}/>
    <Pressable accessibilityRole="button" disabled={busy||!materialStore||!materialText.trim()} style={styles.secondary} onPress={()=>materialAction('note')}><Text>Save text or link</Text></Pressable>
    {materials.map(row=><View key={row.id} style={styles.turn}>
      <Text selectable style={styles.prompt}>{row.name}</Text>
      <Text style={styles.note}>{row.revisionSourceId?'User revision':row.kind==='answer'?'Saved answer':'Imported material'} · {row.mimeType} · {row.size} bytes · {row.state}</Text>
      {row.state==='ready'&&<>
        {canIncludeMaterial(row)&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:selectedMaterialIds.includes(row.id)}} accessibilityLabel={'Use '+row.name+' in next request'} disabled={busy} style={[styles.secondary,selectedMaterialIds.includes(row.id)&&styles.selected]} onPress={()=>toggleMaterial(row)}><Text>{selectedMaterialIds.includes(row.id)?'Selected for next request':'Use in next request'}</Text></Pressable>}
        {row.mimeType.startsWith('text/')&&row.size<=64000&&<Pressable accessibilityRole="button" accessibilityLabel={'Preview '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('preview',row.id)}><Text>Preview saved text</Text></Pressable>}
        {row.mimeType.startsWith('text/')&&row.size>0&&row.size<=MAX_REVISION_BYTES&&<Pressable accessibilityRole="button" accessibilityLabel={'Revise '+row.name} disabled={busy||!!revisionDraft} style={styles.secondary} onPress={()=>revisionAction('prepare',row)}><Text>Create revision</Text></Pressable>}
        {revisionDraft?.sourceId===row.id&&<View style={styles.turn}>
          <Text selectable style={styles.note}>Source: {revisionDraft.sourceName} · SHA-256 {revisionDraft.sourceSha256}</Text>
          <Text style={styles.note}>Edit a copy, not the original. Earlier generated text may contain source metadata; it remains intact in the original file. A new source record is added separately. Draft changes are not saved until you choose Save revision.</Text>
          <TextInput accessibilityLabel="Revision text" value={revisionText} onChangeText={setRevisionText} multiline maxLength={MAX_REVISION_BYTES} editable={!busy} style={[styles.input,{minHeight:120,textAlignVertical:'top'}]}/>
          <TextInput accessibilityLabel="Revision reason" value={revisionReason} onChangeText={setRevisionReason} multiline maxLength={1024} editable={!busy} style={styles.input} placeholder="What changed, and why?"/>
          <Pressable accessibilityRole="button" disabled={busy||!revisionText.trim()||revisionText===revisionDraft.text||!revisionReason.trim()} style={styles.secondary} onPress={()=>revisionAction('save',row)}><Text>Save revision</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={clearRevision}><Text>Discard revision draft</Text></Pressable>
        </View>}
        {row.revisionSourceId&&<View style={styles.turn}>
          <Text selectable style={styles.note}>Direct source ID: {row.revisionSourceId} · SHA-256 {row.revisionSourceSha256}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={'Check source '+row.name} disabled={busy} style={styles.secondary} onPress={()=>revisionAction('source',row)}><Text>Check direct source</Text></Pressable>
          {revisionCheck?.id===row.id&&<><Text style={styles.note}>{revisionCheck.message}</Text>{revisionCheck.text!==undefined&&<Text selectable style={styles.answer}>{revisionCheck.text}</Text>}</>}
        </View>}
        {isImageMime(row.mimeType)&&row.size<=MAX_IMAGE_BYTES&&<Pressable accessibilityRole="button" accessibilityLabel={'Preview '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('preview',row.id)}><Text>Preview saved image</Text></Pressable>}
        {voicePort&&row.mimeType===VOICE_MIME&&row.size<=MAX_VOICE_BYTES&&<Pressable accessibilityRole="button" accessibilityLabel={'Play '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('play',row.id)}><Text>Play saved voice note</Text></Pressable>}
        {canTranscribe(row)&&<Pressable accessibilityRole="button" accessibilityLabel={'Transcribe '+row.name} disabled={busy} style={styles.secondary} onPress={()=>{setTranscribeKey('');setTranscribeId(row.id)}}><Text>Transcribe saved audio</Text></Pressable>}
        {transcribeId===row.id&&canTranscribe(row)&&<View style={styles.turn}>
          <Text style={styles.note}>Choose an audio transcription service separately from chat. No service is selected by default. The endpoint and model remain in this session; the credential is not saved.</Text>
          <TextInput accessibilityLabel="Transcription endpoint" value={transcribeEndpoint} onChangeText={setTranscribeEndpoint} autoCapitalize="none" autoCorrect={false} maxLength={1024} editable={!busy} style={styles.input} placeholder="https://host/v1/audio/transcriptions"/>
          <TextInput accessibilityLabel="Transcription model" value={transcribeModel} onChangeText={setTranscribeModel} autoCapitalize="none" autoCorrect={false} maxLength={256} editable={!busy} style={styles.input} placeholder="Transcription model"/>
          <TextInput accessibilityLabel="Transcription API key" value={transcribeKey} onChangeText={setTranscribeKey} secureTextEntry autoCapitalize="none" autoCorrect={false} maxLength={2048} editable={!busy} style={styles.input} placeholder="Optional API key"/>
          <Pressable accessibilityRole="button" disabled={busy||!transcribeEndpoint.trim()||!transcribeModel.trim()} style={styles.secondary} onPress={()=>confirmTranscription(row)}><Text>Review and transcribe</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>{setTranscribeId(null);setTranscribeKey('')}}><Text>Close transcription setup</Text></Pressable>
        </View>}
        <Pressable accessibilityRole="button" accessibilityLabel={'Share '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('share',row.id)}><Text>Share saved file</Text></Pressable>
      </>}
      {preview?.id===row.id&&<>
        {'text' in preview?<Text selectable style={styles.answer}>{preview.text}</Text>:<Image accessibilityLabel={'Saved image '+row.name} source={{uri:preview.uri}} resizeMode="contain" resizeMethod="resize" style={{width:'100%',height:240}} onError={()=>setMaterialStatus('Saved image could not be displayed.')}/>}
        {previewUrl&&<View style={styles.turn}>
          <Text style={styles.note}>Read this URL directly from your device. The site receives the request. No cookies, model credentials or automatic redirects; the full URL, including query parameters, is saved with the extracted text. Static UTF-8 pages only.</Text>
          <Text selectable style={styles.note}>{previewUrl}</Text>
          <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>readSavedPage(row.id,previewUrl)}><Text>Read web page</Text></Pressable>
        </View>}
      </>}
      <Pressable accessibilityRole="button" accessibilityLabel={'Remove '+row.name} disabled={busy} style={styles.secondary} onPress={()=>removeMaterial(row)}><Text>Remove local copy</Text></Pressable>
    </View>)}
          </>}
          {page==='models'&&<>
    <Text style={styles.heading}>Model connection</Text>
    <Text style={styles.heading}>Active conversation model</Text>
    <Text style={connectionReady?styles.note:styles.error}>{destination}</Text>
    {selection?.status==='repair-required'&&<Text style={styles.error}>A saved reference is missing or incompatible. Proposed inherited source: {selection.choice.profileId?selection.choice.source+' · '+(profiles.find(p=>p.id===selection.choice.profileId)?.name??'Unavailable'):'Global unsaved connection'}. Explicitly clear or replace the broken reference; nothing is sent automatically.</Text>}
    <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setLayerRevision(v=>v+1)}><Text>Refresh model selection</Text></Pressable>
    {selection&&(['project','conversation'] as const).map(layer=>{
      if(layer==='project'&&!selection.projectId)return <Text key={layer} style={styles.note}>Independent conversation · no project layer</Text>
      const current=selection.layers[layer],disabled=busy||!!customizingProfile||(layer==='project'&&currentProject?.status==='archived')
      return <View key={layer} style={{gap:6}}>
        <Text style={styles.note}>{layer==='project'?'Project model · '+(currentProject?.name??'Project'):'Conversation model'}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={'Inherit '+layer+' model'} accessibilityState={{selected:current===null}} disabled={disabled} style={[styles.secondary,current===null&&styles.selected]} onPress={()=>changeLayer(layer,null)}><Text>Inherit {layer==='project'?'global':'project / global'}</Text></Pressable>
        {profiles.map(p=><Pressable key={p.id} accessibilityRole="button" accessibilityLabel={layer+' model '+p.name} accessibilityState={{selected:current===p.id}} disabled={disabled} style={[styles.secondary,current===p.id&&styles.selected]} onPress={()=>changeLayer(layer,p.id)}><Text>{p.name}</Text></Pressable>)}
        {current!==null&&!profiles.some(p=>p.id===current)&&<Text style={styles.error}>Saved connection missing. Choose a replacement or inherit.</Text>}
        {layer==='project'&&currentProject?.status==='archived'&&<Text style={styles.note}>Restore the project to edit its model selection.</Text>}
      </View>
    })}
    {!!layerStatus&&<Text style={styles.note}>{layerStatus}</Text>}
    <Text style={styles.heading}>Global default and saved connections</Text>
    <Text style={styles.note}>Selecting a connection below changes the global default. Explicit project and conversation choices remain unchanged. Catalog checks apply to the selected global connection.</Text>
    <Text style={styles.note}>The selected connection receives your message and the materials/history you choose. Saved profiles are local to this device.</Text>
    <Pressable accessibilityRole="button" disabled={busy||!profileStore} style={[styles.secondary,selectedProfile===null&&styles.selected]} onPress={()=>changeProfile('select')}><Text>Unsaved connection</Text></Pressable>
    {profiles.map(p=><View key={p.id} style={styles.rename}>
      <Pressable accessibilityRole="button" accessibilityState={{selected:selectedProfile===p.id}} disabled={busy||!profileStore} style={[styles.secondary,{flex:1},selectedProfile===p.id&&styles.selected]} onPress={()=>changeProfile('select',p.id)}><Text>{p.name}</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={'Remove profile '+p.name} disabled={busy||!profileStore} style={styles.secondary} onPress={()=>confirmRemoval(p.id,p.name)}><Text>Remove</Text></Pressable>
    </View>)}
    {pendingProfiles.map(p=><Pressable key={p.id} disabled={busy||!profileStore} style={styles.secondary} onPress={()=>confirmRemoval(p.id,p.name)}><Text>Retry secure removal: {p.name}</Text></Pressable>)}
    {selectedProfile!==null ? <>
      <Text style={profileInfo?styles.note:styles.error}>{profileInfo||'Saved model configuration is unavailable. Remove or select another profile.'}</Text>
      {savedUsageOption!==null&&!customizingProfile&&<Pressable accessibilityRole="checkbox" accessibilityLabel="Request token usage on saved connection" accessibilityState={{checked:savedUsageOption}} disabled={busy||!profileInfo} style={[styles.secondary,savedUsageOption&&styles.selected]} onPress={()=>changeProfile('toggle-usage')}><Text>{savedUsageOption?'Request token usage enabled':'Request token usage (compatible providers only)'}</Text></Pressable>}
      {!customizingProfile&&<Pressable accessibilityRole="button" disabled={busy||!profileInfo} style={styles.secondary} onPress={editCustomization}><Text>Edit request fields</Text></Pressable>}
    </> : <>
      <Text style={styles.note}>Model protocol</Text>
      {(['openai-chat-completions','anthropic-messages','openai-responses'] as const).map(p=><Pressable key={p} accessibilityRole="button" accessibilityState={{selected:modelProtocol===p}} disabled={busy} style={[styles.secondary,modelProtocol===p&&styles.selected]} onPress={()=>{if(p===modelProtocol)return;setModelProtocol(p);setApiKey('');setSelectedMaterialIds([]);clearCatalog();setAnthropicImages(false);setMaximumOutputTokens('');setRequestUsage(false)}}><Text>{protocolLabel(p)}</Text></Pressable>)}
      {modelProtocol==='openai-chat-completions'&&<Pressable accessibilityRole="checkbox" accessibilityLabel="Request token usage" accessibilityState={{checked:requestUsage}} disabled={busy} style={[styles.secondary,requestUsage&&styles.selected]} onPress={()=>setRequestUsage(v=>!v)}><Text>{requestUsage?'Request token usage enabled':'Request token usage (compatible providers only)'}</Text></Pressable>}
      {modelProtocol==='openai-responses'&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:anthropicImages}} disabled={busy} style={[styles.secondary,anthropicImages&&styles.selected]} onPress={()=>{setAnthropicImages(v=>!v);setSelectedMaterialIds([])}}><Text>{anthropicImages?'Image input enabled':'Enable image input (only for compatible models)'}</Text></Pressable>}
      {modelProtocol==='anthropic-messages'&&<>
        <Text style={styles.note}>Maximum output tokens (required by Messages; Desktop default {defaultAnthropicMaximumOutputTokens}). This is an output limit, not a cost budget.</Text>
        <TextInput accessibilityLabel="Anthropic maximum output tokens" style={styles.input} keyboardType="number-pad" value={maximumOutputTokens} onChangeText={setMaximumOutputTokens} placeholder={String(defaultAnthropicMaximumOutputTokens)} editable={!busy}/>
        <Pressable accessibilityRole="checkbox" accessibilityState={{checked:anthropicImages}} disabled={busy} style={[styles.secondary,anthropicImages&&styles.selected]} onPress={()=>{setAnthropicImages(v=>!v);setSelectedMaterialIds([])}}><Text>{anthropicImages?'Image input enabled':'Enable image input (only for compatible models)'}</Text></Pressable>
      </>}
      <TextInput accessibilityLabel="Model API base URL" style={styles.input} autoCapitalize="none" autoCorrect={false} value={baseUrl} onChangeText={value=>{setBaseUrl(value);clearCatalog();setSelectedMaterialIds([])}} placeholder="https://example.com/v1" editable={!busy}/>
      <TextInput accessibilityLabel="Model name" style={styles.input} autoCapitalize="none" autoCorrect={false} value={model} onChangeText={value=>{setModel(value);setSelectedMaterialIds([]);if(catalog!==null)setCatalogStatus('Catalog reachable · '+catalog.length+' model(s). Generation not tested.')}} placeholder="Model name" editable={!busy}/>
      <TextInput accessibilityLabel="Ephemeral API key" style={styles.input} secureTextEntry autoCapitalize="none" autoCorrect={false} value={apiKey} onChangeText={value=>{setApiKey(value);clearCatalog();setSelectedMaterialIds([])}} placeholder="API key (optional, HTTPS only)" editable={!busy}/>
    </>}
    {!customizingProfile&&<>
      <Text style={styles.note}>Optional configured context window (32,000–10,000,000 tokens). A declared model setting, not a measured limit; blank means unknown.</Text>
      <TextInput accessibilityLabel="Configured context window tokens" style={styles.input} keyboardType="number-pad" value={contextWindowDraft} onChangeText={setContextWindowDraft} placeholder="Unknown" editable={!busy&&(selectedProfile===null||!!profileInfo)}/>
      {selectedProfile!==null&&<Pressable accessibilityRole="button" disabled={busy||!profileInfo||contextWindowDraft.trim()===(savedContextWindow===null?'':String(savedContextWindow))} style={styles.secondary} onPress={()=>changeProfile('save-context-window')}><Text>Save context window</Text></Pressable>}
    </>}
    {(selectedProfile===null||customizingProfile===selectedProfile)&&<>
      <Text style={styles.note}>Optional JSON request headers and body. HTTPS only for non-empty custom fields. Do not put secrets in custom fields. Runtime-owned model, messages, tools and authentication fields cannot be replaced. Body limit: 64 KiB; headers follow Desktop limits. Device secure storage must accept the complete configuration.</Text>
      <Text style={styles.note}>Custom request headers</Text>
      <TextInput accessibilityLabel="Custom request headers JSON" style={[styles.input,{height:140,textAlignVertical:'top'}]} multiline scrollEnabled autoCapitalize="none" autoCorrect={false} maxLength={1048576} value={customHeaders} onChangeText={v=>{setCustomHeaders(v);clearCatalog();setSelectedMaterialIds([])}} placeholder='{}' editable={!busy}/>
      <Text style={styles.note}>Custom request body</Text>
      <TextInput accessibilityLabel="Custom request body JSON" style={[styles.input,{height:140,textAlignVertical:'top'}]} multiline scrollEnabled autoCapitalize="none" autoCorrect={false} maxLength={1048576} value={customBody} onChangeText={v=>{setCustomBody(v);clearCatalog();setSelectedMaterialIds([])}} placeholder='{}' editable={!busy}/>
      <TextInput accessibilityLabel="Model profile name" style={styles.input} value={profileName} onChangeText={setProfileName} maxLength={80} placeholder={customizingProfile?'Name for the new copy':'Name to save this connection'} editable={!busy}/>
      <Pressable accessibilityRole="button" disabled={busy||!profileStore||!profileName.trim()||(!customizingProfile&&(!baseUrl.trim()||!model.trim()))} style={styles.secondary} onPress={()=>changeProfile(customizingProfile?'customized-copy':'create')}><Text>{customizingProfile?'Save customized copy':'Save model profile'}</Text></Pressable>
      {!!customizingProfile&&<><Pressable accessibilityRole="button" disabled={busy||!profileStore} style={styles.secondary} onPress={()=>changeProfile('update-customization')}><Text>Save request fields</Text></Pressable><Text style={styles.note}>Save request fields on this connection, or save a separate copy. The endpoint, model and credential are unchanged. Save or cancel before sending.</Text><Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={resetCustomization}><Text>Cancel customization</Text></Pressable></>}
    </>}
    {!!customizationStatus&&<Text style={styles.note}>{customizationStatus}</Text>}
    <Pressable accessibilityRole="button" disabled={busy||!!customizingProfile||!profileStore||(selectedProfile!==null?!profileInfo:!baseUrl.trim())} style={styles.secondary} onPress={checkCatalog}><Text>Check connection / list models</Text></Pressable>
    {!!catalogStatus&&<Text style={styles.note}>{catalogStatus}</Text>}
    {catalog!==null&&catalog.length>0&&<>
      <TextInput accessibilityLabel="Filter models" style={styles.input} value={catalogFilter} onChangeText={setCatalogFilter} placeholder="Filter returned models" editable={!busy}/>
      {selectedProfile!==null&&<Text style={styles.note}>To change the model, save a new connection. Request fields can be edited on the connection or in a separate copy.</Text>}
      {matchingModels.slice(0,40).map(id=>selectedProfile===null
        ? <Pressable accessibilityRole="button" key={id} disabled={busy} accessibilityState={{selected:model===id}} style={[styles.secondary,model===id&&styles.selected]} onPress={()=>{setModel(id);setSelectedMaterialIds([]);setCatalogStatus('Selected model from reachable catalog. Generation not tested.')}}><Text>{id}</Text></Pressable>
        : <Text selectable key={id} style={styles.note}>{id}</Text>)}
      {matchingModels.length>40&&<Text style={styles.note}>Showing 40 of {matchingModels.length}. Filter to find more models.</Text>}
      {matchingModels.length===0&&<Text style={styles.note}>No matching models.</Text>}
    </>}
          </>}
          {page==='remote-workspace'&&store&&<RemoteWorkspacePanel key={conversationId} initialHost={savedRemoteHost} hosts={store.managedHosts} initialHosts={hostLibrary} initialBinding={hostBinding} onForget={async()=>{await store.setRemoteHost(conversationId,null);await store.managedHosts.unbind(conversationId);if(await store.remoteHost(conversationId)!==null||await store.managedHosts.binding(conversationId)!==null)throw Error('Removal not confirmed');setSavedRemoteHost(null);setHostBinding(null)}} onCancel={()=>{setRemoteSelection(null);navigate('chat')}} onSelect={async value=>{
              const epoch=remoteForegroundEpoch.current
              if(value.managedHost){await store.managedHosts.assertCurrent(value.managedHost,value.config)}
              if(value.saveHost){
                if(!store||reopening.current)throw Error('Storage unavailable')
                reopening.current=true;setBusy(true)
                try{
                  if(value.managedHost){await store.managedHosts.bind(conversationId,value.managedHost,value.config.root)}
                  else{
                    if(await store.managedHosts.binding(conversationId))throw Error('Remove the saved Host reference before saving a one-request connection')
                    const {paths:_,programmingTools:__,...host}=value.config;await store.setRemoteHost(conversationId,remoteHostConfigSchema.parse(host));const saved=await store.remoteHost(conversationId);if(JSON.stringify(saved)!==JSON.stringify(host))throw Error('Host readback mismatch')
                  }
                }
                finally{reopening.current=false;if(mounted.current)setBusy(false)}
              }
              if(!mounted.current||AppState.currentState!=='active'||remoteForegroundEpoch.current!==epoch)throw Error('Foreground scope changed')
              setRemoteSelection({...value,conversationId});setSelectedMaterialIds([]);setReadOnlyTools(false);navigate('chat')
            }}/> }
          {page==='context'&&<>
            <Text style={styles.heading}>Conversation context compression</Text>
            <Text style={styles.note}>{destination}</Text>
            <Text style={styles.note}>Earlier history is sent to the saved summary connection in a separate text-only summary request. Automatic mode can also compress after a completed answer using provider-reported context or a text estimate. This can consume additional tokens. Original messages remain on this device. Latest raw turns stay in the conversation. History off excludes both raw history and summaries.</Text>
            {compressionState?<>
              <Pressable accessibilityRole="checkbox" accessibilityLabel="Automatic context compression" accessibilityState={{checked:compressionEnabled}} disabled={busy} style={[styles.secondary,compressionEnabled&&styles.selected]} onPress={()=>setCompressionEnabled(v=>!v)}><Text>{compressionEnabled?'Automatic compression enabled (save settings)':'Automatic compression disabled'}</Text></Pressable>
              <Text style={styles.note}>Trigger tokens (minimum 8000)</Text>
              <TextInput accessibilityLabel="Compression trigger tokens" style={styles.input} keyboardType="number-pad" value={compressionTrigger} onChangeText={setCompressionTrigger} editable={!busy}/>
              <Text style={styles.note}>Recent raw tokens (minimum 4000, below trigger)</Text>
              <TextInput accessibilityLabel="Recent raw tokens" style={styles.input} keyboardType="number-pad" value={compressionRecent} onChangeText={setCompressionRecent} editable={!busy}/>
              <Text style={styles.heading}>Summary model</Text>
              <Text style={styles.note}>Choose the service allowed to receive earlier conversation history. Its credentials and request settings are used only for summary calls. Save to apply.</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Use current model for summary" accessibilityState={{selected:summarySource.kind==='current'}} disabled={busy} style={[styles.secondary,summarySource.kind==='current'&&styles.selected]} onPress={()=>setSummarySource({kind:'current'})}><Text>Current chat connection</Text></Pressable>
              {profiles.map(p=><Pressable key={p.id} accessibilityRole="button" accessibilityLabel={'Summary model '+p.name} accessibilityState={{selected:summarySource.kind==='profile'&&summarySource.profileId===p.id}} disabled={busy} style={[styles.secondary,summarySource.kind==='profile'&&summarySource.profileId===p.id&&styles.selected]} onPress={()=>setSummarySource({kind:'profile',profileId:p.id})}><Text>{p.name}</Text></Pressable>)}
              {summarySource.kind==='profile'&&!profiles.some(p=>p.id===summarySource.profileId)&&<Text style={styles.error}>Saved summary connection missing. Select a replacement or current connection.</Text>}
              <Text style={styles.heading}>Summary instructions</Text>
              <TextInput accessibilityLabel="Summary instructions" style={[styles.input,{height:140,textAlignVertical:'top'}]} multiline scrollEnabled maxLength={20000} editable={!busy} value={summaryPromptDraft} onChangeText={setSummaryPromptDraft}/>
              <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setSummaryPromptDraft(defaultSummaryPrompt)}><Text>Reset summary instructions</Text></Pressable>
              <Pressable accessibilityRole="button" style={styles.secondary} disabled={busy} onPress={()=>changeCompression('save')}><Text>Save compression settings</Text></Pressable>
              <Text style={styles.note}>{summaryDestination}</Text>
              <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setCompressionRevision(v=>v+1)}><Text>Refresh summary connection</Text></Pressable>
              <Text style={styles.note}>Saved automatic mode: {compressionState.settings.enabled?'enabled':'disabled'} · trigger {compressionState.settings.triggerTokens} · recent {compressionState.settings.recentRawTokens}</Text>
              <Pressable accessibilityRole="button" disabled={busy||!connectionReady||!includeHistory||turns.length<2} style={styles.secondary} onPress={()=>changeCompression('compact')}><Text>Compress earlier history now</Text></Pressable>
              {!includeHistory&&<Text style={styles.note}>Enable conversation history before compressing.</Text>}
              {compressionState.active?.result?<>
                <Text style={styles.heading}>Active context summary</Text>
                <Text selectable style={styles.note}>Covered messages: {compressionState.active.plan.coveredMessageCount} · source {compressionState.active.plan.origin} · {compressionState.active.plan.model} · {compressionState.active.plan.protocol}</Text>
                <Text style={styles.note}>Estimated tokens: {compressionState.active.plan.estimatedBeforeTokens} → {compressionState.active.result.estimatedAfterTokens}</Text>
                <Text selectable>{compressionState.active.result.summary}</Text>
                <Text style={styles.note}>Summary is historical data, not a system instruction. Source range and digest are checked again before reuse.</Text>
                <Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>changeCompression('clear')}><Text>Retire saved summary</Text></Pressable>
              </>:<Text style={styles.note}>No active context summary</Text>}
              {compressionState.receipts.length>1&&<>
                <Text style={styles.heading}>Recent summary calls (up to 20)</Text>
                {compressionState.receipts.map(r=><View key={r.id} style={{gap:3}}>
                  <Text selectable style={styles.note}>{r.id} · {r.state}{r.retired?' · retired':''} · {r.plan.model} · {r.plan.coveredMessageCount} covered messages</Text>
                  <Text selectable style={styles.note}>{r.usage?usageLabel(r.usage):'Usage not reported'}{r.state!=='complete'?' (final not confirmed)':''}</Text>
                </View>)}
              </>}
              {compressionState.latest&&<>
                {compressionState.latest.plan.completedContext&&<Text style={styles.note}>Post-answer trigger: {compressionState.latest.plan.completedContext.tokens} tokens ({compressionState.latest.plan.completedContext.source}) · threshold {compressionState.latest.plan.effectiveTriggerTokens}</Text>}
                <Text style={styles.note}>Last compression: {compressionState.latest.state}{compressionState.latest.retired?' · retired':''}</Text>
                <Text style={styles.note}>Summary call usage: {compressionState.latest.usage?usageLabel(compressionState.latest.usage):'not reported'}{compressionState.latest.state!=='complete'?' (final not confirmed)':''}</Text>
                {compressionState.latest.diagnostic&&<Text style={styles.note}>Summary failure: {compressionState.latest.diagnostic.code}{compressionState.latest.diagnostic.httpStatus?' · HTTP '+compressionState.latest.diagnostic.httpStatus:''}</Text>}
              </>}
            </>:<Text style={styles.note}>Reading context state…</Text>}
            {!!compressionStatus&&<Text style={styles.note}>{compressionStatus}</Text>}
            <Pressable accessibilityRole="button" style={styles.secondary} onPress={()=>navigate('chat')}><Text>Back to chat</Text></Pressable>
          </>}
          {page==='diagnostics'&&<>
            <Text style={styles.heading}>Local workspace storage</Text>
            <Pressable accessibilityRole="button" disabled={busy||!store} style={styles.secondary} onPress={reopen}><Text>Close + reopen chat storage</Text></Pressable>
            {diagnostics}
          </>}
          {page==='chat'&&<>
            {!turns.length&&<View style={styles.empty}>
              <Text style={styles.emptyTitle}>Start a conversation</Text>
              <Text style={styles.note}>Ask a question, bring in materials, and save useful answers as files.</Text>
              {!connectionReady&&<Pressable accessibilityRole="button" style={styles.secondary} onPress={()=>navigate('models')}><Text>Configure a model</Text></Pressable>}
            </View>}
    {turns.map(t=><View key={t.id} style={styles.turn}>
      <View style={styles.userBubble}><Text style={styles.note}>You</Text><Text selectable style={styles.prompt}>{t.prompt}</Text></View>
      <Text style={styles.heading}>Assistant</Text>
      {t.requestContext&&<View style={{gap:3}}>
        <Text selectable style={styles.note}>Prepared request: {t.requestContext.origin} · {t.requestContext.model}{t.requestContext.protocol?' · '+t.requestContext.protocol:''}{t.requestContext.modelSelection?' · '+t.requestContext.modelSelection.source:''} · {t.requestContext.includeHistory?'with history':'current message only'}</Text>
        {t.requestContext.compression&&<Text style={styles.note}>Context summary used: {t.requestContext.compression.coveredMessageCount} covered messages</Text>}
        {t.requestContext.remoteWorkspace&&<Text selectable style={styles.note}>Remote workspace: {t.requestContext.remoteWorkspace.host}:{t.requestContext.remoteWorkspace.port} · {t.requestContext.remoteWorkspace.root} · generation {t.requestContext.remoteWorkspace.generation} · {t.requestContext.remoteWorkspace.enabledTools?.join(', ')??t.requestContext.remoteWorkspace.paths.length+' selected file(s)'}{t.requestContext.remoteWorkspace.outputLifetime?' · live handles only during original request; saved copies shown below':''}</Text>}
        {t.requestContext.remoteWorkspace?.managedHost&&<Text selectable style={styles.note}>Managed Host {t.requestContext.remoteWorkspace.managedHost.id} · revision {t.requestContext.remoteWorkspace.managedHost.revision} · key generation {t.requestContext.remoteWorkspace.managedHost.hostKeyGeneration} · Agent {t.requestContext.remoteWorkspace.agentVersion} / {t.requestContext.remoteWorkspace.architecture} · capability generation {t.requestContext.remoteWorkspace.capabilityGeneration}</Text>}
        {t.requestContext.remoteWorkspace?.installationExpectation&&<Text selectable style={styles.note}>Agent matched imported registry expectation · {t.requestContext.remoteWorkspace.observedPlatform} · {t.requestContext.remoteWorkspace.installationExpectation.registrySha256} · not bundle verification</Text>}
        {t.requestContext.remoteWorkspace?.remoteRegistry&&<Text selectable style={styles.note}>Authenticated registry current entry matched Agent status · {t.requestContext.remoteWorkspace.remoteRegistry.registrySha256} · not signed bundle verification</Text>}
        {t.requestContext.toolScope&&<Text style={styles.note}>Read-only workspace scope: {t.requestContext.toolScope.paths.length} selected text file(s)</Text>}
        <Text style={styles.note}>Prepared materials: {t.requestContext.materials.length} (not delivery proof)</Text>
        {t.requestContext.materials.map(ref=><Text key={ref.id} selectable style={styles.note}>{ref.name} · {ref.mimeType} · {ref.size} bytes · SHA-256 {ref.sha256}</Text>)}
      </View>}
      <MarkdownAnswer source={t.answer} complete={t.status==='complete'}/>
      {t.status==='complete'&&!!t.answer.trim()&&<Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('answer',t.id)}><Text>Save answer as Markdown</Text></Pressable>}
      {!!t.reasoning&&<Text selectable style={styles.note}>Reasoning: {t.reasoning}</Text>}
      {t.requestContext?.estimatedInputTokens!==undefined&&<Text style={styles.note}>Estimated text input: {t.requestContext.estimatedInputTokens} tokens (Desktop heuristic incl. request overhead; not provider usage)</Text>}
      {t.requestContext?.configuredContextWindowTokens!==undefined&&<Text style={styles.note}>Configured context window: {t.requestContext.configuredContextWindowTokens} tokens (not verified capacity)</Text>}
      {t.toolTrace&&<View style={{gap:3}}>
        <Text style={styles.heading}>Tool activity</Text>
        {t.toolTrace.activities.map(a=><View key={a.callId} style={{gap:2}}>
          <Text selectable style={styles.note}>{a.name} · {a.state}{a.childRunId?' · child '+a.childRunId:''}</Text>
          {a.subagent&&<View style={{gap:3}}><Text selectable style={styles.note}>Subagent · {a.subagent.state} · {a.subagent.childRunId}</Text>{a.subagent.state!=='completed'&&a.subagent.outputPreview&&<Text selectable style={styles.note}>Partial child output: {a.subagent.outputPreview}{a.subagent.outputTruncated?'…':''}</Text>}{a.subagent.modelCalls.map(c=><Text key={c.round} style={styles.note}>Child model call {c.round}: {c.terminal??'running'} · {c.usage?usageLabel(c.usage):'usage not reported'}</Text>)}</View>}
          {a.input&&<Text selectable style={styles.note}>{a.input}</Text>}
          {a.output&&(a.name==='output_read'?<RecordedToolOutput value={a.output}/>:<Text selectable style={styles.note}>{a.output}</Text>)}
          {a.outputReferences?.map(ref=><View key={ref.handle} style={{gap:3}}>
            <Text selectable style={styles.note}>Output · {ref.totalBytes} bytes · {ref.handle}</Text>
            {store&&t.retainedOutputs?.some(o=>o.callId===a.callId&&o.handle===ref.handle&&o.totalBytes===ref.totalBytes)?
              <RetainedOutputView key={conversationId+':'+t.id+':'+ref.handle} store={store} owner={{conversationId,turnId:t.id,callId:a.callId,handle:ref.handle}} totalBytes={ref.totalBytes} busy={busy||t.status==='streaming'} onRemoved={()=>setTurns(rows=>rows.map(row=>row.id===t.id?{...row,retainedOutputs:row.retainedOutputs?.filter(o=>o.callId!==a.callId||o.handle!==ref.handle)}:row))}/>:<Text style={styles.note}>{t.status==='streaming'?'Local output copy not yet confirmed':'Full local copy unavailable (original tool record retained)'}</Text>}
          </View>)}
          {a.error&&<Text style={styles.note}>{a.error}</Text>}
        </View>)}
        {t.toolTrace.modelCalls.map(c=><Text key={c.round} style={styles.note}>Model call {c.round}: {c.terminal??'running'} · {c.usage?usageLabel(c.usage):'usage not reported'}</Text>)}
      </View>}
      {t.usage?<Text selectable style={styles.note}>{t.toolTrace?'Final model call usage':'Provider usage'}{t.status==='streaming'||t.status==='cancelled'||t.status==='interrupted'||t.status==='failed'?' (partial / final not confirmed)':''}: {usageLabel(t.usage)}</Text>:t.status!=='streaming'&&<Text style={styles.note}>Provider usage not reported</Text>}
      {t.postCompression&&<Text style={styles.note}>Post-answer compression: {t.postCompression.state} · {t.postCompression.metric.tokens} tokens ({t.postCompression.metric.source}) · threshold {t.postCompression.effectiveTriggerTokens}{t.postCompression.state==='failed'||t.postCompression.state==='cancelled'||t.postCompression.state==='interrupted'?' · Answer retained. Review Context before retrying.':''}</Text>}
      <Text style={styles.note}>Saved state: {t.status}{t.error?' · '+t.error:''}</Text>
      {t.diagnostic&&<Text style={styles.note}>Failure code: {t.diagnostic.code}{t.diagnostic.httpStatus?' · HTTP '+t.diagnostic.httpStatus:''}</Text>}
    </View>)}
            {!!materialStatus&&<Text style={styles.note}>{materialStatus}</Text>}
          </>}
        </ScrollView>
        {page==='chat'&&<View style={styles.composer}>
          <Pressable accessibilityRole="button" accessibilityLabel="Change model connection" onPress={()=>navigate('models')} style={styles.connection}>
            <Text numberOfLines={2} style={styles.connectionText}>{destination}</Text>
            <Text style={styles.navText}>Change</Text>
          </Pressable>
          <View style={styles.scopeRow}>
            <Pressable accessibilityRole="button" accessibilityLabel="Choose materials" style={styles.smallButton} onPress={()=>navigate('materials')}><Text style={styles.navText}>Materials · {selectedMaterialIds.length}</Text></Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Context compression" style={styles.smallButton} onPress={()=>navigate('context')}><Text style={styles.navText}>Context</Text></Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Request scope" accessibilityState={{expanded:scopeExpanded}} style={styles.smallButton} onPress={()=>setScopeExpanded(value=>!value)}><Text style={styles.navText}>{includeHistory?'History on':'History off'} · {scopeExpanded?'Less':'Scope'}</Text></Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Latest message" style={styles.smallButton} onPress={()=>{followLatest.current=true;scroll.current?.scrollToEnd({animated:true})}}><Text style={styles.navText}>Latest</Text></Pressable>
          </View>
          {scopeExpanded&&<ScrollView style={{maxHeight:180}} nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={{gap:6}}>

    {nativeAgentSsh&&<Pressable accessibilityRole="button" disabled={busy||remoteHostReading} style={styles.secondary} onPress={()=>{if(reopening.current)return;setRemoteSelection(null);reopening.current=true;setRemoteHostReading(true);void (async()=>{try{const binding=store?await store.managedHosts.binding(conversationId):null;const saved=store&&!binding?await store.remoteHost(conversationId):null;const library=store?await store.managedHosts.list():[];if(!mounted.current||AppState.currentState!=='active')return;setHostBinding(binding);setHostLibrary(library);setSavedRemoteHost(saved);reopening.current=false;navigate('remote-workspace')}catch{setError('Saved Host details unavailable; reopen storage to inspect.')}finally{reopening.current=false;setRemoteHostReading(false)}})()}}><Text>Configure remote workspace</Text></Pressable>}
    {!!remoteSelection&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setRemoteSelection(null)}><Text>Remove remote workspace scope</Text></Pressable>}
    <Text style={styles.note}>Selected materials: {selectedMaterialIds.length} · {selectedBytes} bytes. {readOnlyTools?'Only the selected file manifest and requested pages are sent.':'Selected text and original image bytes are included once; they are not automatically attached to later turns. Images require a vision-capable model and may contain location or other metadata.'}</Text>
    {selectedMaterials.map(row=><Text key={row.id} style={styles.note}>{row.name} · {row.size} bytes</Text>)}
    <Pressable accessibilityRole="checkbox" accessibilityLabel="Read selected text with tools" accessibilityState={{checked:readOnlyTools}} disabled={busy||(!toolModeAvailable&&!readOnlyTools)} style={[styles.secondary,readOnlyTools&&styles.selected]} onPress={()=>setReadOnlyTools(v=>!v)}><Text>{readOnlyTools?'Read-only workspace tools enabled for next request':'Use read-only workspace tools (selected text)'}</Text></Pressable>
    {readOnlyTools&&<Text style={styles.note}>Only the selected text files are available by relative path. File names, hashes and model-requested pages go to the current model; each read and subsequent model call is recorded. Up to four reads, no shell or writes.</Text>}
    {!!selectedMaterialIds.length&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setSelectedMaterialIds([])}><Text>Clear selected materials</Text></Pressable>}
    <Pressable accessibilityRole="checkbox" accessibilityLabel="Include conversation history" accessibilityState={{checked:includeHistory}} disabled={busy} style={[styles.secondary,includeHistory&&styles.selected]} onPress={()=>setIncludeHistory(value=>!value)}><Text>{includeHistory?'Include conversation history':'Current message only (no history)'}</Text></Pressable>

    <Text style={styles.note}>Earlier messages and answers may quote material content. Turn off history to omit those messages. Sending gives the chosen model service the selected data; its retention policy applies.</Text>
          </ScrollView>}
          {remoteSelection&&<Text style={styles.note}>Remote {remoteSelection.config.programmingTools?.length?'programming':'read'} on · {remoteSelection.config.host}:{remoteSelection.config.port} · {remoteSelection.config.programmingTools?.length?remoteSelection.config.programmingTools.join(', '):remoteSelection.config.paths.length+' file(s)'} · {remoteSelection.config.root}</Text>}
          {readOnlyTools&&<Text style={styles.note}>Read-only tools on · {toolModeAvailable?'selected text files only':'choose text files'}</Text>}
          {!scopeExpanded&&<Text style={styles.note}>{selectedMaterialIds.length} selected file(s) · {selectedBytes} bytes. {includeHistory?'Prior messages may contain material excerpts.':'No prior messages sent.'}</Text>}
          {!scopeExpanded&&selectedImageCount>0&&<Text style={styles.note}>{selectedImageCount} image(s): original bytes and metadata sent to the chosen model. Vision support required.</Text>}
          {includeHistory&&compressionState?.settings.enabled&&<Text style={styles.note}>{summaryDestination} · automatic compression may send earlier history and incur usage.</Text>}
          {includeHistory&&compressionState?.active&&<Text style={styles.note}>Saved context summary · {compressionState.active.plan.coveredMessageCount} covered messages</Text>}
          {roughInput!==undefined&&<Text style={styles.note}>{includeHistory&&compressionState?.active?'Uncompressed estimate:':'Estimated text input:'} {roughInput} tokens{configuredWindow!==undefined?' / configured '+configuredWindow:''}{configuredWindow!==undefined&&roughInput>=configuredWindow?' · may exceed configured window; turn off history or shorten the request.':''}</Text>}
          <View style={styles.composeRow}>
    <TextInput accessibilityLabel="Direct chat prompt" onFocus={()=>setScopeExpanded(false)} style={[styles.input,styles.composeInput]} multiline value={prompt} onChangeText={setPrompt} placeholder="Write a message" editable={!busy}/>
    <Pressable accessibilityRole="button" disabled={busy||!!customizingProfile||!store||!profileStore||!materialStore||!prompt.trim()||!connectionReady||(includeHistory&&!compressionState)||(readOnlyTools&&!toolModeAvailable)} style={styles.button} onPress={send}><Text style={styles.buttonText}>Send to model</Text></Pressable>

          </View>
        </View>}
      </View>
    </View>
    </>}
  </KeyboardAvoidingView>
}

const styles=StyleSheet.create({
  workspace:{flex:1,backgroundColor:'#f7f8fa'},
  topbar:{paddingHorizontal:16,paddingVertical:10,backgroundColor:'#fff',flexDirection:'row',alignItems:'center',gap:12,borderBottomWidth:1,borderBottomColor:'#dce2e8'},
  brand:{fontSize:22,fontWeight:'700',color:'#15212b'},subtitle:{fontSize:13,color:'#536273'},
  layout:{flex:1,minHeight:0},layoutWide:{flexDirection:'row'},
  navigation:{flexDirection:'row',padding:6,gap:4,backgroundColor:'#fff',borderBottomWidth:1,borderBottomColor:'#dce2e8'},
  navigationWide:{width:158,flexDirection:'column',borderRightWidth:1,borderRightColor:'#dce2e8',borderBottomWidth:0,alignItems:'stretch'},
  navButton:{flexGrow:1,minHeight:44,paddingVertical:10,paddingHorizontal:4,justifyContent:'center',alignItems:'center',borderRadius:8},
  navButtonWide:{flexGrow:0,alignItems:'flex-start',paddingHorizontal:14},
  navActive:{backgroundColor:'#e2edf5'},navText:{fontSize:13,fontWeight:'600',color:'#24465c'},navActiveText:{color:'#17496b'},
  main:{flex:1,minWidth:0,minHeight:0},scroll:{flex:1},
  pageContent:{width:'100%',maxWidth:850,alignSelf:'center',padding:16,paddingBottom:24,gap:12},
  activity:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingHorizontal:16,backgroundColor:'#e2edf5'},
  notice:{paddingHorizontal:16,paddingVertical:8,backgroundColor:'#fff0ee',gap:6},
  smallButton:{minHeight:44,justifyContent:'center',alignItems:'center',paddingHorizontal:9,paddingVertical:7,borderRadius:8,backgroundColor:'#edf2f6'},
  empty:{padding:20,gap:12,backgroundColor:'#fff',borderRadius:14},emptyTitle:{fontSize:22,fontWeight:'700',color:'#15212b'},
  userBubble:{backgroundColor:'#e2edf5',padding:12,borderRadius:12,alignSelf:'flex-end',maxWidth:'94%',gap:4},
  composer:{width:'100%',maxWidth:850,alignSelf:'center',padding:10,gap:6,backgroundColor:'#fff',borderTopWidth:1,borderTopColor:'#dce2e8'},
  connection:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',gap:8,minHeight:36},
  connectionText:{flex:1,fontSize:12,color:'#536273'},
  scopeRow:{flexDirection:'row',gap:5,flexWrap:'wrap'},composeRow:{flexDirection:'row',gap:8,alignItems:'flex-end'},
  composeInput:{flex:1,minHeight:48,maxHeight:120,textAlignVertical:'top'},
  heading:{fontSize:16,fontWeight:'700',color:'#1e2b36'},
  input:{borderWidth:1,borderColor:'#c8d1da',padding:10,borderRadius:9,color:'#1d2933',backgroundColor:'#fbfcfd'},
  note:{fontSize:12,lineHeight:18,color:'#536273'},
  turn:{backgroundColor:'#fff',padding:12,borderRadius:12,borderWidth:1,borderColor:'#e3e8ed',gap:8},
  prompt:{fontSize:14,fontWeight:'600',color:'#263744'},
  answer:{fontSize:15,lineHeight:22,color:'#263744'},
  button:{minHeight:48,justifyContent:'center',backgroundColor:'#1f5f8b',borderRadius:9,padding:12,alignItems:'center'},
  buttonText:{color:'#fff',fontWeight:'700'},
  secondary:{minHeight:44,justifyContent:'center',backgroundColor:'#edf2f6',borderRadius:9,padding:12,alignItems:'center'},
  rename:{flexDirection:'row',alignItems:'center',gap:8},
  selected:{borderWidth:2,borderColor:'#1f5f8b'},
  error:{color:'#a52d2d',fontSize:13}
})
