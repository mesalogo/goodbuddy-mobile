import { useEffect, useRef, useState } from 'react'
import { View, Text, TextInput, Pressable, StyleSheet } from 'react-native'
import { fetch as expoFetch } from 'expo/fetch'
import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import { openChatStore, runStoredChat, type ChatStore, type ChatTurn } from './direct-chat-store'

const conversationId = 'direct-chat-probe'
const fetcher: typeof fetch = (url,init) => expoFetch(String(url),init)

export function DirectChatPanel() {
  const [store,setStore]=useState<ChatStore|null>(null)
  const [turns,setTurns]=useState<ChatTurn[]>([])
  const [baseUrl,setBaseUrl]=useState(process.env.EXPO_PUBLIC_DIRECT_CHAT_BASE_URL ?? '')
  const [model,setModel]=useState('probe-model')
  const [apiKey,setApiKey]=useState('')
  const [prompt,setPrompt]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const database=useRef<SQLite.SQLiteDatabase|null>(null)
  const initialization=useRef<Promise<void>|null>(null)
  const reopening=useRef(false)
  const active=useRef<AbortController|null>(null)
  const mounted=useRef(false)
  const pending=useRef<Promise<unknown>|null>(null)

  async function loadStorage(isAlive:()=>boolean) {
    const db=await SQLite.openDatabaseAsync('goodbuddy-mobile-direct-chat-probe.db',{useNewConnection:true})
    try {
      const next=await openChatStore(db)
      if(!isAlive()){await db.closeAsync();return}
      await next.recover(conversationId)
      const rows=await next.list(conversationId)
      if(!isAlive()){await db.closeAsync();return}
      database.current=db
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
    setBusy(true);setStore(null);setError('')
    const old=database.current
    database.current=null
    const run=(async()=>{
      if(old)await old.closeAsync()
      await loadStorage(()=>mounted.current)
    })().catch(()=>{if(mounted.current)setError('Unable to reopen local chat storage')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const send=()=>{
    if(!store||active.current||reopening.current||!prompt.trim())return
    const controller=new AbortController()
    active.current=controller
    setBusy(true);setError('')
    const text=prompt
    setPrompt('')
    const run=runStoredChat({
      store,conversationId,id:Crypto.randomUUID(),prompt:text,
      connection:{baseUrl,model,authentication:apiKey?'api-key':'none',
        ...(apiKey?{apiKey}:{}),signal:controller.signal},
      fetcher,onCommitted:rows=>{if(mounted.current)setTurns(rows)}
    }).catch(()=>{if(mounted.current){setError('Chat or local storage failed; reopen storage to read the actual saved state');setPrompt(text)}})
      .finally(()=>{active.current=null;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  return <View style={styles.panel}>
    <Text style={styles.heading}>Direct model · local conversation</Text>
    <Text style={styles.note}>Foreground text chat using Expo fetch. API keys stay in memory; this probe does not save connection settings or keys. No remote task ownership.</Text>
    <TextInput accessibilityLabel="Model API base URL" style={styles.input} autoCapitalize="none" autoCorrect={false} value={baseUrl} onChangeText={setBaseUrl} placeholder="https://example.com/v1" editable={!busy}/>
    <TextInput accessibilityLabel="Model name" style={styles.input} autoCapitalize="none" autoCorrect={false} value={model} onChangeText={setModel} placeholder="Model name" editable={!busy}/>
    <TextInput accessibilityLabel="Ephemeral API key" style={styles.input} secureTextEntry autoCapitalize="none" autoCorrect={false} value={apiKey} onChangeText={setApiKey} placeholder="API key (optional, HTTPS only)" editable={!busy}/>
    {turns.map(t=><View key={t.id} style={styles.turn}>
      <Text selectable style={styles.prompt}>{t.prompt}</Text>
      <Text selectable style={styles.answer}>{t.answer||'—'}</Text>
      {!!t.reasoning&&<Text selectable style={styles.note}>Reasoning: {t.reasoning}</Text>}
      <Text style={styles.note}>Saved state: {t.status}{t.error?' · '+t.error:''}</Text>
    </View>)}
    <TextInput accessibilityLabel="Direct chat prompt" style={[styles.input,{minHeight:76}]} multiline value={prompt} onChangeText={setPrompt} placeholder="Write a message" editable={!busy}/>
    <Pressable accessibilityRole="button" disabled={busy||!store||!baseUrl.trim()||!model.trim()||!prompt.trim()} style={styles.button} onPress={send}><Text style={styles.buttonText}>Send to model</Text></Pressable>
    <Pressable accessibilityRole="button" disabled={!busy} style={styles.secondary} onPress={()=>active.current?.abort()}><Text>Cancel response</Text></Pressable>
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
  error:{color:'#a52d2d',fontSize:13}
})
