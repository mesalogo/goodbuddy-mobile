import {useState,useRef} from 'react'
import {View,Text,Pressable,Alert,ScrollView,StyleSheet} from 'react-native'
import type {ChatStore} from './direct-chat-store'
import type {OutputPage} from './conversation-output'

type Owner={conversationId:string;turnId:string;callId:string;handle:string}
export function RetainedOutputView({store,owner,totalBytes,busy,onRemoved}:{store:ChatStore;owner:Owner;totalBytes:number;busy:boolean;onRemoved:()=>void}){
 const [page,setPage]=useState<OutputPage|null>(null)
 const [previous,setPrevious]=useState<number[]>([])
 const [error,setError]=useState('')
 const [removed,setRemoved]=useState(false)
 const [loading,setLoading]=useState(false)
 const locked=useRef(false)
 const read=async(cursor:number,back:number[])=>{
   if(locked.current||removed)return
   locked.current=true;setLoading(true);setError('')
   try{
     const actual=await store.outputs.read(owner,cursor,4096)
     if(actual.totalBytes!==totalBytes)throw Error('Stored output identity changed')
     setPage(actual);setPrevious(back)
   }catch{setPage(null);setError('Saved output could not be read. Do not rerun the original command just to recover it.')}
   finally{locked.current=false;setLoading(false)}
 }
 const remove=()=>Alert.alert('Remove retained output?', 'Remove this full local output copy. The original execution record and any model-visible pages already in the chat remain. No remote command will run.',[
   {text:'Cancel',style:'cancel'},{text:'Remove copy',style:'destructive',onPress:()=>{
     if(locked.current||busy)return
     locked.current=true;setLoading(true);setError('')
     void store.outputs.remove(owner).then(()=>{setRemoved(true);setPage(null);setPrevious([]);onRemoved()}).catch(()=>setError('Output removal was not confirmed.')).finally(()=>{locked.current=false;setLoading(false)})
   }}
 ])
 return <View style={styles.box}>
   <Text style={styles.note}>{removed?'Full local output copy removed':'Full output retained locally · '+totalBytes+' bytes'}</Text>
   {!removed&&<>
     {!page?<Pressable accessibilityRole="button" accessibilityLabel="Read saved tool output" disabled={loading} style={styles.button} onPress={()=>void read(0,[])}><Text>Read saved output</Text></Pressable>:<>
       <Text style={styles.note}>Bytes {page.cursor}–{page.nextCursor} / {page.totalBytes}{page.eof?' · end':''}</Text>
       <View style={styles.row}>
         <Pressable accessibilityRole="button" disabled={loading||!previous.length} style={styles.button} onPress={()=>void read(previous.at(-1)!,previous.slice(0,-1))}><Text>Previous output page</Text></Pressable>
         <Pressable accessibilityRole="button" disabled={loading||page.eof} style={styles.button} onPress={()=>void read(page.nextCursor,[...previous,page.cursor])}><Text>Next output page</Text></Pressable>
         <Pressable accessibilityRole="button" disabled={loading} style={styles.button} onPress={()=>{setPage(null);setPrevious([])}}><Text>Close output</Text></Pressable>
       </View>
       <ScrollView nestedScrollEnabled style={{maxHeight:240}}><Text selectable style={styles.content}>{page.content}</Text></ScrollView>
     </>}
     <Pressable accessibilityRole="button" disabled={busy||loading} style={styles.button} onPress={remove}><Text>Remove saved output</Text></Pressable>
   </>}
   {!!error&&<Text style={styles.note}>{error}</Text>}
 </View>
}
// Older page records remain fully readable even when no retained copy exists.
export function RecordedToolOutput({value}:{value:string}){
 const [expanded,setExpanded]=useState(false)
 return <View style={{gap:3}}><Text selectable style={styles.note}>{expanded||value.length<=1000?value:value.slice(0,1000)+'…'}</Text>
 {value.length>1000&&<Pressable accessibilityRole="button" style={styles.button} onPress={()=>setExpanded(v=>!v)}><Text>{expanded?'Collapse recorded page':'Expand recorded page'}</Text></Pressable>}</View>
}
const styles=StyleSheet.create({box:{gap:6,padding:8,borderWidth:1,borderRadius:8,borderColor:'#cbd5e1'},note:{fontSize:12,color:'#536273'},content:{fontSize:13,color:'#172033',fontFamily:'monospace'},row:{flexDirection:'row',flexWrap:'wrap',gap:6},button:{minHeight:44,padding:8,borderWidth:1,borderRadius:8,borderColor:'#cbd5e1',justifyContent:'center',backgroundColor:'#fff'}})
