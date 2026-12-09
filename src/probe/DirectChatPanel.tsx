import { useEffect, useRef, useState } from 'react'
import { View, Text, TextInput, Pressable, StyleSheet, Alert } from 'react-native'
import { fetch as expoFetch } from 'expo/fetch'
import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import * as DocumentPicker from 'expo-document-picker'
import * as Sharing from 'expo-sharing'
import { File } from 'expo-file-system'
import { openChatStore, runStoredChat, type ChatStore, type ChatTurn, type Conversation } from './direct-chat-store'

import { openModelProfiles, type ModelProfiles } from '../model/model-profiles'
import { nativeProfileSecrets } from '../model/native-profile-secrets'
import { listModels } from '../model/model-catalog'
import { DirectChatError } from '../model/direct-chat'
import { MarkdownAnswer } from './MarkdownAnswer'
import { openLocalMaterials, type LocalMaterials, type MaterialRow } from './local-materials'
import { boundedRead, materialFile, nativeMaterialFiles } from './native-material-files'
import { canIncludeMaterial, MAX_CONTEXT_MATERIAL_BYTES, MAX_CONTEXT_MATERIAL_COUNT } from './material-context'

const fetcher: typeof fetch = (url,init) => expoFetch(String(url),init)

export function DirectChatPanel() {
  const [store,setStore]=useState<ChatStore|null>(null)
  const [conversations,setConversations]=useState<Conversation[]>([])
  const [conversationId,setConversationId]=useState('')
  const [title,setTitle]=useState('')
  const drafts=useRef(new Map<string,string>())
  const [turns,setTurns]=useState<ChatTurn[]>([])
  const [baseUrl,setBaseUrl]=useState(process.env.EXPO_PUBLIC_DIRECT_CHAT_BASE_URL ?? '')
  const [model,setModel]=useState('probe-model')
  const [apiKey,setApiKey]=useState('')
  const [profileStore,setProfileStore]=useState<ModelProfiles|null>(null)
  const [profiles,setProfiles]=useState<{id:string;name:string}[]>([])
  const [pendingProfiles,setPendingProfiles]=useState<{id:string;name:string}[]>([])
  const [selectedProfile,setSelectedProfile]=useState<string|null>(null)
  const [profileInfo,setProfileInfo]=useState('')
  const [profileName,setProfileName]=useState('')
  const [catalog,setCatalog]=useState<string[]|null>(null)
  const [catalogStatus,setCatalogStatus]=useState('')
  const [catalogFilter,setCatalogFilter]=useState('')
  const clearCatalog=()=>{setCatalog(null);setCatalogStatus('');setCatalogFilter('')}
  const matchingModels=catalog?.filter(id=>id.toLowerCase().includes(catalogFilter.trim().toLowerCase()))??[]
  const [materialStore,setMaterialStore]=useState<LocalMaterials|null>(null)
  const [materials,setMaterials]=useState<MaterialRow[]>([])
  const [selectedMaterialIds,setSelectedMaterialIds]=useState<string[]>([])
  const [includeHistory,setIncludeHistory]=useState(true)
  const selectedMaterials=materials.filter(row=>selectedMaterialIds.includes(row.id))
  const selectedBytes=selectedMaterials.reduce((sum,row)=>sum+row.size,0)
  const [materialText,setMaterialText]=useState('')
  const [materialStatus,setMaterialStatus]=useState('')
  const [preview,setPreview]=useState<{id:string;text:string}|null>(null)
  const [prompt,setPrompt]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const database=useRef<SQLite.SQLiteDatabase|null>(null)
  const initialization=useRef<Promise<void>|null>(null)
  const reopening=useRef(false)
  const active=useRef<AbortController|null>(null)
  const mounted=useRef(false)
  const pending=useRef<Promise<unknown>|null>(null)

  async function refreshProfiles(next:ModelProfiles,isAlive:()=>boolean) {
    const [items,pending,selected]=await Promise.all([next.list(),next.pending(),next.selected()])
    let info=''
    if(selected){
      try{
        const c=await next.resolve(selected)
        info=new URL(c.baseUrl).origin+' · '+c.model+' · '+(c.authentication==='api-key'?'API key':'No authentication')
      }catch{ /* Never fall back to the ad hoc fields on missing credentials. */ }
    }
    if(!isAlive())return
    clearCatalog();setSelectedMaterialIds([])
    setProfiles(items);setPendingProfiles(pending);setSelectedProfile(selected);setProfileInfo(info)
    if(selected){setApiKey('');setBaseUrl('');setModel('')}
  }

  async function loadStorage(isAlive:()=>boolean) {
    const db=await SQLite.openDatabaseAsync('goodbuddy-mobile-direct-chat-probe.db',{useNewConnection:true})
    try {
      const next=await openChatStore(db)
      const models=await openModelProfiles(db,nativeProfileSecrets)
      const localFiles=await openLocalMaterials(db,nativeMaterialFiles)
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
      await refreshProfiles(models,isAlive)
      if(!isAlive()){await db.closeAsync();return}
      database.current=db
      setProfileStore(models);setMaterialStore(localFiles);setMaterials(files);setSelectedMaterialIds([]);setIncludeHistory(true);setPreview(null);setMaterialText('');setMaterialStatus('')
      setConversations(list);setConversationId(selected)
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
    setBusy(true);setStore(null);setProfileStore(null);setMaterialStore(null);setError('')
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
    if(action==='select'&&id===conversationId)return
    reopening.current=true
    setBusy(true);setError('')
    drafts.current.set(conversationId,prompt)
    const run=(async()=>{
      let selected=conversationId
      if(action==='new'){
        selected=Crypto.randomUUID()
        await store.createConversation(selected,'New conversation')
      } else if(action==='select'){
        selected=id!
      } else {
        await store.renameConversation(selected,title)
      }
      await store.selectConversation(selected)
      const list=await store.conversations()
      const rows=await store.list(selected)
      const files=await materialStore.list(selected)
      if(mounted.current){
        setConversations(list);setConversationId(selected)
        setTitle(list.find(c=>c.id===selected)!.title)
        setTurns(rows);setMaterials(files);setSelectedMaterialIds([]);setIncludeHistory(true);setPreview(null);setMaterialText('');setMaterialStatus('');setPrompt(drafts.current.get(selected) ?? '')
      }
    })().catch(()=>{if(mounted.current)setError('Unable to change conversation; reopen storage to read the saved state')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const changeProfile=(action:'create'|'select'|'remove',id:string|null=null)=>{
    if(!profileStore||busy||active.current||reopening.current)return
    reopening.current=true
    setBusy(true);setError('')
    const run=(async()=>{
      try{
        if(action==='create'){
          const newId=Crypto.randomUUID()
          await profileStore.create(newId,profileName,{baseUrl,model,authentication:apiKey?'api-key':'none',...(apiKey?{apiKey}:{})})
          await profileStore.select(newId)
          if(mounted.current)setProfileName('')
        }else if(action==='select'){
          await profileStore.select(id)
        }else if(id){
          await profileStore.remove(id)
        }
      }catch{
        if(mounted.current)setError('Model profile change failed. Check connection fields or secure storage; retry pending removals.')
      }
      await refreshProfiles(profileStore,()=>mounted.current)
    })().catch(()=>{if(mounted.current){setProfileInfo('');setError('Unable to read saved model profiles; reopen storage before sending.');setProfileStore(null)}})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const confirmRemoval=(id:string,name:string)=>Alert.alert('Remove model profile', 'Remove the saved connection and its credential for '+name+'? Conversation history is not deleted.',[
    {text:'Cancel',style:'cancel'},
    {text:'Remove',style:'destructive',onPress:()=>changeProfile('remove',id)}
  ])

  const checkCatalog=()=>{
    if(!profileStore||busy||active.current||reopening.current||(selectedProfile?!profileInfo:!baseUrl.trim()))return
    const controller=new AbortController()
    active.current=controller
    let timedOut=false
    const timer=setTimeout(()=>{timedOut=true;controller.abort()},15000)
    setBusy(true);setError('');clearCatalog();setCatalogStatus('Checking model catalog…')
    const run=(async()=>{
      const connection=selectedProfile ? await profileStore.resolve(selectedProfile) :
        {baseUrl,model,authentication:apiKey?'api-key' as const:'none' as const,...(apiKey?{apiKey}:{})}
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

  const materialAction=(action:'pick'|'note'|'answer'|'preview'|'share'|'remove',id?:string)=>{
    if(!materialStore||!conversationId||busy||active.current||reopening.current)return
    reopening.current=true
    setBusy(true);setMaterialStatus('');setError('')
    const run=(async()=>{
      if(action==='pick'){
        const picked=await DocumentPicker.getDocumentAsync({copyToCacheDirectory:true,multiple:false})
        if(picked.canceled)return
        const asset=picked.assets[0]!
        const bytes=await boundedRead(new File(asset.uri))
        await materialStore.importFile(Crypto.randomUUID(),conversationId,asset.name,asset.mimeType??'application/octet-stream',bytes)
        setMaterialStatus('Local copy saved and verified.')
      }else if(action==='note'){
        if(!materialText.trim())return
        await materialStore.importFile(Crypto.randomUUID(),conversationId,'Material.txt','text/plain',new TextEncoder().encode(materialText))
        setMaterialText('');setMaterialStatus('Text saved locally. Links have not been fetched.')
      }else if(action==='answer'){
        await materialStore.saveAnswer(Crypto.randomUUID(),conversationId,id!)
        setMaterialStatus('Markdown answer saved as a separate file.')
      }else if(action==='remove'){
        await materialStore.remove(conversationId,id!)
        setSelectedMaterialIds(ids=>ids.filter(value=>value!==id))
        setPreview(null);setMaterialStatus('Local copy removed. Original source and chat remain.')
      }else{
        const {row,bytes}=await materialStore.verify(conversationId,id!)
        if(action==='preview'){
          if(!row.mimeType.startsWith('text/')||bytes.byteLength>64000)throw new Error('Preview unavailable')
          setPreview({id:row.id,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)})
          setMaterialStatus('Saved file verified.')
        }else{
          if(!await Sharing.isAvailableAsync())throw new Error('Sharing unavailable')
          await Sharing.shareAsync(materialFile(row.id,row.name).uri,{mimeType:row.mimeType,dialogTitle:'Share saved file'})
          setMaterialStatus('Share sheet closed. Delivery to another app is not verified.')
        }
      }
    })().catch(()=>{if(mounted.current)setMaterialStatus('File operation failed. Check file availability, size, or pending cleanup.')})
      .then(async()=>{const rows=await materialStore.list(conversationId);if(mounted.current)setMaterials(rows)})
      .catch(()=>{if(mounted.current)setMaterialStatus('Unable to read local file list; reopen storage.')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }
  const removeMaterial=(row:MaterialRow)=>Alert.alert('Remove local copy','Remove '+row.name+' from this conversation? The original source and chat are unchanged.',[
    {text:'Cancel',style:'cancel'},{text:'Remove',style:'destructive',onPress:()=>materialAction('remove',row.id)}
  ])

  const toggleMaterial=(row:MaterialRow)=>{
    if(busy||active.current||reopening.current||!canIncludeMaterial(row))return
    if(selectedMaterialIds.includes(row.id)){setSelectedMaterialIds(ids=>ids.filter(id=>id!==row.id));return}
    if(selectedMaterialIds.length>=MAX_CONTEXT_MATERIAL_COUNT||selectedBytes+row.size>MAX_CONTEXT_MATERIAL_BYTES){
      setMaterialStatus('Select at most 8 text files and 64000 bytes total.');return
    }
    setSelectedMaterialIds(ids=>[...ids,row.id]);setMaterialStatus('')
  }
  const send=()=>{
    if(!store||!profileStore||!materialStore||!conversationId||active.current||reopening.current||!prompt.trim()||(selectedProfile&&!profileInfo))return
    const controller=new AbortController()
    active.current=controller
    setBusy(true);setError('')
    const text=prompt
    const run=(async()=>{
      // Resolve the selected credential immediately before the explicit user send.
      // Never use an ad hoc key or endpoint as a fallback for a saved profile.
      const connection=selectedProfile ? await profileStore.resolve(selectedProfile) :
        {baseUrl,model,authentication:apiKey?'api-key' as const:'none' as const,...(apiKey?{apiKey}:{})}
      if(controller.signal.aborted)return
      if(mounted.current){setPrompt('');setSelectedMaterialIds([])}
      drafts.current.delete(conversationId)
      await runStoredChat({
        store,conversationId,id:Crypto.randomUUID(),prompt:text,
        connection:{...connection,signal:controller.signal},
        materials:{store:materialStore,ids:selectedMaterialIds},includeHistory,
        fetcher,onCommitted:rows=>{if(mounted.current)setTurns(rows)}
      })
      const list=await store.conversations()
      if(mounted.current)setConversations(list)
    })().catch(()=>{if(mounted.current){setError('Chat, model configuration or local storage failed; reopen storage to read the saved state');setPrompt(text);setSelectedMaterialIds(selectedMaterialIds)}})
      .finally(()=>{active.current=null;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  return <View style={styles.panel}>
    <Text style={styles.heading}>Direct model · local conversation</Text>
    <Text style={styles.note}>Foreground text chat. Saved model configurations use device secure storage. Unstored connection fields stay in memory. No remote task ownership.</Text>
    <Text style={styles.heading}>Conversations</Text>
    <Pressable accessibilityRole="button" disabled={busy||!store} style={styles.secondary} onPress={()=>changeConversation('new')}><Text>New conversation</Text></Pressable>
    {conversations.map(c=><Pressable key={c.id} accessibilityRole="button" accessibilityState={{selected:c.id===conversationId,disabled:busy}} disabled={busy} style={[styles.secondary,c.id===conversationId&&styles.selected]} onPress={()=>changeConversation('select',c.id)}><Text>{c.title} · {c.turnCount} turn(s)</Text></Pressable>)}
    {!!conversationId&&<View style={styles.rename}>
      <TextInput accessibilityLabel="Conversation title" style={[styles.input,{flex:1}]} maxLength={120} value={title} onChangeText={setTitle} editable={!busy}/>
      <Pressable accessibilityRole="button" disabled={busy||!title.trim()} style={styles.secondary} onPress={()=>changeConversation('rename')}><Text>Rename</Text></Pressable>
    </View>}
    <Text style={styles.heading}>Local materials and saved answers</Text>
    <Text style={styles.note}>Private app copies, up to 8 MiB per file. Not automatically sent to a model or uploaded. Only selected UTF-8 text files enter the next request. Device backup policy may apply.</Text>
    <Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('pick')}><Text>Import local file</Text></Pressable>
    <TextInput accessibilityLabel="Material text or link" value={materialText} onChangeText={setMaterialText} style={[styles.input,{minHeight:60}]} multiline maxLength={64000} placeholder="Save text or link without fetching" editable={!busy}/>
    <Pressable accessibilityRole="button" disabled={busy||!materialStore||!materialText.trim()} style={styles.secondary} onPress={()=>materialAction('note')}><Text>Save text or link</Text></Pressable>
    {materials.map(row=><View key={row.id} style={styles.turn}>
      <Text selectable style={styles.prompt}>{row.name}</Text>
      <Text style={styles.note}>{row.kind==='answer'?'Saved answer':'Imported material'} · {row.size} bytes · {row.state}</Text>
      {row.state==='ready'&&<>
        {canIncludeMaterial(row)&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:selectedMaterialIds.includes(row.id)}} accessibilityLabel={'Use '+row.name+' in next request'} disabled={busy} style={[styles.secondary,selectedMaterialIds.includes(row.id)&&styles.selected]} onPress={()=>toggleMaterial(row)}><Text>{selectedMaterialIds.includes(row.id)?'Selected for next request':'Use in next request'}</Text></Pressable>}
        {row.mimeType.startsWith('text/')&&row.size<=64000&&<Pressable accessibilityRole="button" accessibilityLabel={'Preview '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('preview',row.id)}><Text>Preview saved text</Text></Pressable>}
        <Pressable accessibilityRole="button" accessibilityLabel={'Share '+row.name} disabled={busy} style={styles.secondary} onPress={()=>materialAction('share',row.id)}><Text>Share saved file</Text></Pressable>
      </>}
      {preview?.id===row.id&&<Text selectable style={styles.answer}>{preview.text}</Text>}
      <Pressable accessibilityRole="button" accessibilityLabel={'Remove '+row.name} disabled={busy} style={styles.secondary} onPress={()=>removeMaterial(row)}><Text>Remove local copy</Text></Pressable>
    </View>)}
    {!!materialStatus&&<Text style={styles.note}>{materialStatus}</Text>}
    <Text style={styles.heading}>Model connection</Text>
    <Text style={styles.note}>The selected connection receives the current conversation history when you send. Saved profiles are local to this device.</Text>
    <Pressable accessibilityRole="button" disabled={busy||!profileStore} style={[styles.secondary,selectedProfile===null&&styles.selected]} onPress={()=>changeProfile('select')}><Text>Unsaved connection</Text></Pressable>
    {profiles.map(p=><View key={p.id} style={styles.rename}>
      <Pressable accessibilityRole="button" accessibilityState={{selected:selectedProfile===p.id}} disabled={busy||!profileStore} style={[styles.secondary,{flex:1},selectedProfile===p.id&&styles.selected]} onPress={()=>changeProfile('select',p.id)}><Text>{p.name}</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={'Remove profile '+p.name} disabled={busy||!profileStore} style={styles.secondary} onPress={()=>confirmRemoval(p.id,p.name)}><Text>Remove</Text></Pressable>
    </View>)}
    {pendingProfiles.map(p=><Pressable key={p.id} disabled={busy||!profileStore} style={styles.secondary} onPress={()=>confirmRemoval(p.id,p.name)}><Text>Retry secure removal: {p.name}</Text></Pressable>)}
    {selectedProfile!==null ? <Text style={profileInfo?styles.note:styles.error}>{profileInfo||'Saved model configuration is unavailable. Remove or select another profile.'}</Text> : <>
      <TextInput accessibilityLabel="Model API base URL" style={styles.input} autoCapitalize="none" autoCorrect={false} value={baseUrl} onChangeText={value=>{setBaseUrl(value);clearCatalog();setSelectedMaterialIds([])}} placeholder="https://example.com/v1" editable={!busy}/>
      <TextInput accessibilityLabel="Model name" style={styles.input} autoCapitalize="none" autoCorrect={false} value={model} onChangeText={value=>{setModel(value);setSelectedMaterialIds([]);if(catalog!==null)setCatalogStatus('Catalog reachable · '+catalog.length+' model(s). Generation not tested.')}} placeholder="Model name" editable={!busy}/>
      <TextInput accessibilityLabel="Ephemeral API key" style={styles.input} secureTextEntry autoCapitalize="none" autoCorrect={false} value={apiKey} onChangeText={value=>{setApiKey(value);clearCatalog();setSelectedMaterialIds([])}} placeholder="API key (optional, HTTPS only)" editable={!busy}/>
      <TextInput accessibilityLabel="Model profile name" style={styles.input} value={profileName} onChangeText={setProfileName} maxLength={80} placeholder="Name to save this connection" editable={!busy}/>
      <Pressable accessibilityRole="button" disabled={busy||!profileStore||!profileName.trim()||!baseUrl.trim()||!model.trim()} style={styles.secondary} onPress={()=>changeProfile('create')}><Text>Save model profile</Text></Pressable>
    </>}
    <Pressable accessibilityRole="button" disabled={busy||!profileStore||(selectedProfile!==null?!profileInfo:!baseUrl.trim())} style={styles.secondary} onPress={checkCatalog}><Text>Check connection / list models</Text></Pressable>
    {!!catalogStatus&&<Text style={styles.note}>{catalogStatus}</Text>}
    {catalog!==null&&catalog.length>0&&<>
      <TextInput accessibilityLabel="Filter models" style={styles.input} value={catalogFilter} onChangeText={setCatalogFilter} placeholder="Filter returned models" editable={!busy}/>
      {selectedProfile!==null&&<Text style={styles.note}>Saved profiles are read-only here. Use an unsaved connection to choose another model.</Text>}
      {matchingModels.slice(0,40).map(id=>selectedProfile===null
        ? <Pressable accessibilityRole="button" key={id} disabled={busy} accessibilityState={{selected:model===id}} style={[styles.secondary,model===id&&styles.selected]} onPress={()=>{setModel(id);setSelectedMaterialIds([]);setCatalogStatus('Selected model from reachable catalog. Generation not tested.')}}><Text>{id}</Text></Pressable>
        : <Text selectable key={id} style={styles.note}>{id}</Text>)}
      {matchingModels.length>40&&<Text style={styles.note}>Showing 40 of {matchingModels.length}. Filter to find more models.</Text>}
      {matchingModels.length===0&&<Text style={styles.note}>No matching models.</Text>}
    </>}
    {turns.map(t=><View key={t.id} style={styles.turn}>
      <Text selectable style={styles.prompt}>{t.prompt}</Text>
      {t.requestContext&&<View style={{gap:3}}>
        <Text selectable style={styles.note}>Prepared request: {t.requestContext.origin} · {t.requestContext.model} · {t.requestContext.includeHistory?'with history':'current message only'}</Text>
        <Text style={styles.note}>Prepared materials: {t.requestContext.materials.length} (not delivery proof)</Text>
        {t.requestContext.materials.map(ref=><Text key={ref.id} selectable style={styles.note}>{ref.name} · {ref.size} bytes · SHA-256 {ref.sha256}</Text>)}
      </View>}
      <MarkdownAnswer source={t.answer} complete={t.status==='complete'}/>
      {t.status==='complete'&&!!t.answer.trim()&&<Pressable accessibilityRole="button" disabled={busy||!materialStore} style={styles.secondary} onPress={()=>materialAction('answer',t.id)}><Text>Save answer as Markdown</Text></Pressable>}
      {!!t.reasoning&&<Text selectable style={styles.note}>Reasoning: {t.reasoning}</Text>}
      <Text style={styles.note}>Saved state: {t.status}{t.error?' · '+t.error:''}</Text>
    </View>)}
    <Text style={styles.heading}>Next request scope</Text>
    <Text style={styles.note}>Selected materials: {selectedMaterialIds.length} · {selectedBytes} bytes. Full text of selected files is included once; it is not automatically attached to later turns.</Text>
    {selectedMaterials.map(row=><Text key={row.id} style={styles.note}>{row.name} · {row.size} bytes</Text>)}
    {!!selectedMaterialIds.length&&<Pressable accessibilityRole="button" disabled={busy} style={styles.secondary} onPress={()=>setSelectedMaterialIds([])}><Text>Clear selected materials</Text></Pressable>}
    <Pressable accessibilityRole="checkbox" accessibilityLabel="Include conversation history" accessibilityState={{checked:includeHistory}} disabled={busy} style={[styles.secondary,includeHistory&&styles.selected]} onPress={()=>setIncludeHistory(value=>!value)}><Text>{includeHistory?'Include conversation history':'Current message only (no history)'}</Text></Pressable>
    <Text style={styles.note}>Earlier messages and answers may quote material content. Turn off history to omit those messages. Sending gives the chosen model service the selected data; its retention policy applies.</Text>
    <TextInput accessibilityLabel="Direct chat prompt" style={[styles.input,{minHeight:76}]} multiline value={prompt} onChangeText={setPrompt} placeholder="Write a message" editable={!busy}/>
    <Pressable accessibilityRole="button" disabled={busy||!store||!profileStore||!materialStore||!prompt.trim()||(selectedProfile!==null?!profileInfo:!baseUrl.trim()||!model.trim())} style={styles.button} onPress={send}><Text style={styles.buttonText}>Send to model</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={!busy} style={styles.secondary} onPress={()=>active.current?.abort()}><Text>Cancel request</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={busy||!store} style={styles.secondary} onPress={reopen}><Text>Close + reopen chat storage</Text></Pressable>
    {!!error&&<Text style={styles.error}>{error}</Text>}
  </View>
}
const styles=StyleSheet.create({
  panel:{backgroundColor:'#fff',padding:16,borderRadius:14,gap:12,borderWidth:1,borderColor:'#dce2e8'},
  heading:{fontSize:16,fontWeight:'700',color:'#1e2b36'},
  input:{borderWidth:1,borderColor:'#c8d1da',padding:10,borderRadius:9,color:'#1d2933',backgroundColor:'#fbfcfd'},
  note:{fontSize:12,lineHeight:18,color:'#536273'},
  turn:{borderTopWidth:1,borderTopColor:'#e3e8ed',paddingTop:8,gap:5},
  prompt:{fontSize:14,fontWeight:'600',color:'#263744'},
  answer:{fontSize:15,lineHeight:22,color:'#263744'},
  button:{backgroundColor:'#1f5f8b',borderRadius:9,padding:12,alignItems:'center'},
  buttonText:{color:'#fff',fontWeight:'700'},
  secondary:{backgroundColor:'#edf2f6',borderRadius:9,padding:12,alignItems:'center'},
  rename:{flexDirection:'row',alignItems:'center',gap:8},
  selected:{borderWidth:2,borderColor:'#1f5f8b'},
  error:{color:'#a52d2d',fontSize:13}
})
