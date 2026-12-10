import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { MatterContextReview, MatterEntryKind } from './local-matters'

const labels:Record<MatterEntryKind,string>={understanding:'Understanding',question:'Question',decision:'Decision',action:'Action',result:'Recorded result'}
function Disclosure({label,children}:{label:string;children:React.ReactNode}){
  const [expanded,setExpanded]=useState(false)
  return <View style={styles.disclosure}>
    <Pressable accessibilityRole="button" accessibilityState={{expanded}} accessibilityLabel={label} onPress={()=>setExpanded(v=>!v)} style={styles.toggle}>
      <Text style={styles.link}>{expanded?'Hide':'Show'} {label}</Text><Text style={styles.link}>{expanded?'−':'+'}</Text>
    </Pressable>
    {expanded&&children}
  </View>
}
/** Reading projection only: never edits, rebuilds or sends the verified file. */
export function MatterContextReader({review}:{review:MatterContextReview}){
  const d=review.document
  const included=d.entries.filter(e=>e.source?.inclusion==='verified-text-at-snapshot').length
  const references=d.entries.filter(e=>e.source?.inclusion==='reference-only').length
  return <>
    <View style={styles.card}>
      <Text style={styles.meta}>Matter</Text>
      <Text selectable style={styles.title}>{d.title}</Text>
      <Text style={styles.label}>Initial intent</Text>
      <Text selectable style={styles.body}>{d.initialIntent}</Text>
      <Text style={styles.meta}>{d.entries.length} selected record(s) · {included} included source text(s) · {references} reference(s) only</Text>
      <Text selectable style={styles.meta}>Captured {d.capturedAt}</Text>
      <Text style={styles.meta}>{d.notice}</Text>
    </View>
    <Text style={styles.label}>Selected records</Text>
    {d.entries.map((entry,index)=><View key={entry.id} style={styles.card}>
      <Text style={styles.label}>{index+1}. {labels[entry.kind]}</Text>
      <Text selectable style={styles.meta}>{new Date(entry.createdAt).toISOString()}</Text>
      <Text selectable style={styles.body}>{entry.text}</Text>
      {entry.source?<View style={styles.source}>
        <Text selectable style={styles.label}>{entry.source.name}</Text>
        <Text style={styles.meta}>{entry.source.inclusion==='verified-text-at-snapshot'?'Source text included; bytes checked at capture.':'Reference only; source text not included.'}</Text>
        {entry.source.inclusion==='verified-text-at-snapshot'&&<Disclosure label={'source text '+(index+1)}><Text selectable style={styles.body}>{entry.source.content}</Text></Disclosure>}
        <Disclosure label={'source details '+(index+1)}><Text selectable style={styles.meta}>Source ID: {entry.source.id}{'\n'}SHA-256: {entry.source.sha256}</Text></Disclosure>
      </View>:<Text style={styles.meta}>No source reference</Text>}
      <Disclosure label={'record details '+(index+1)}><Text selectable style={styles.meta}>Record ID: {entry.id}{'\n'}Conversation ID: {entry.conversationId}</Text></Disclosure>
    </View>)}
    <View style={styles.card}>
      <Text style={styles.label}>Exact saved snapshot</Text>
      <Text selectable style={styles.meta}>{review.name} · {review.size} bytes</Text>
      <Text selectable style={styles.meta}>SHA-256 {review.sha256}</Text>
      <Disclosure label="raw snapshot"><Text selectable style={styles.body}>{review.text}</Text></Disclosure>
    </View>
  </>
}
const styles=StyleSheet.create({
  card:{backgroundColor:'#fff',borderRadius:12,borderColor:'#e3e8ed',borderWidth:1,padding:14,gap:9},
  title:{fontSize:20,fontWeight:'700',color:'#1e2b36',lineHeight:28},
  label:{fontSize:15,fontWeight:'600',color:'#263744'},
  body:{fontSize:15,lineHeight:23,color:'#263744'},
  meta:{fontSize:12,lineHeight:19,color:'#536273'},
  source:{backgroundColor:'#f5f7fa',borderRadius:8,padding:10,gap:7},
  disclosure:{gap:6},toggle:{minHeight:44,flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},
  link:{fontSize:14,fontWeight:'600',color:'#1f5f8b',flexShrink:1}
})
