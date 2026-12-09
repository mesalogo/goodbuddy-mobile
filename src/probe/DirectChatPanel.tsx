import { useEffect, useRef, useState } from 'react'
import { View, Text, TextInput, Pressable, StyleSheet } from 'react-native'
import { fetch as expoFetch } from 'expo/fetch'
import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import { openChatStore, runStoredChat, type ChatStore, type ChatTurn, type Conversation } from './direct-chat-store'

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
      await next.recoverAll()
      let list=await next.conversations()
      if(!list.length){
        await next.createConversation(Crypto.randomUUID(),'New conversation')
        list=await next.conversations()
      }
      const selected=await next.selectedConversation() ?? list[0]!.id
      await next.selectConversation(selected)
      const rows=await next.list(selected)
      if(!isAlive()){await db.closeAsync();return}
      database.current=db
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

  const changeConversation=(action:'new'|'select'|'rename',id?:string)=>{
    if(!store||busy||active.current||reopening.current)return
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
      if(mounted.current){
        setConversations(list);setConversationId(selected)
        setTitle(list.find(c=>c.id===selected)!.title)
        setTurns(rows);setPrompt(drafts.current.get(selected) ?? '')
      }
    })().catch(()=>{if(mounted.current)setError('Unable to change conversation; reopen storage to read the saved state')})
      .finally(()=>{reopening.current=false;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  const send=()=>{
    if(!store||!conversationId||active.current||reopening.current||!prompt.trim())return
    const controller=new AbortController()
    active.current=controller
    setBusy(true);setError('')
    const text=prompt
    setPrompt('');drafts.current.delete(conversationId)
    const run=runStoredChat({
      store,conversationId,id:Crypto.randomUUID(),prompt:text,
      connection:{baseUrl,model,authentication:apiKey?'api-key':'none',
        ...(apiKey?{apiKey}:{}),signal:controller.signal},
      fetcher,onCommitted:rows=>{if(mounted.current)setTurns(rows)}
    }).then(async()=>{const list=await store.conversations();if(mounted.current)setConversations(list)})
      .catch(()=>{if(mounted.current){setError('Chat or local storage failed; reopen storage to read the actual saved state');setPrompt(text)}})
      .finally(()=>{active.current=null;pending.current=null;if(mounted.current)setBusy(false)})
    pending.current=run
  }

  return <View style={styles.panel}>
    <Text style={styles.heading}>Direct model · local conversation</Text>
    <Text style={styles.note}>Foreground text chat using Expo fetch. API keys stay in memory; this probe does not save connection settings or keys. No remote task ownership.</Text>
    <Text style={styles.heading}>Conversations</Text>
    <Pressable accessibilityRole="button" disabled={busy||!store} style={styles.secondary} onPress={()=>changeConversation('new')}><Text>New conversation</Text></Pressable>
    {conversations.map(c=><Pressable key={c.id} accessibilityRole="button" accessibilityState={{selected:c.id===conversationId,disabled:busy}} disabled={busy} style={[styles.secondary,c.id===conversationId&&styles.selected]} onPress={()=>changeConversation('select',c.id)}><Text>{c.title} · {c.turnCount} turn(s)</Text></Pressable>)}
    {!!conversationId&&<View style={styles.rename}>
      <TextInput accessibilityLabel="Conversation title" style={[styles.input,{flex:1}]} maxLength={120} value={title} onChangeText={setTitle} editable={!busy}/>
      <Pressable accessibilityRole="button" disabled={busy||!title.trim()} style={styles.secondary} onPress={()=>changeConversation('rename')}><Text>Rename</Text></Pressable>
    </View>}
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
  rename:{flexDirection:'row',alignItems:'center',gap:8},
  selected:{borderWidth:2,borderColor:'#1f5f8b'},
  error:{color:'#a52d2d',fontSize:13}
})
