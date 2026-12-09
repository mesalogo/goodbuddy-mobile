import { memo,useMemo,useState } from 'react'
import { Pressable,ScrollView,StyleSheet,Text,View } from 'react-native'
import { parseMarkdownDocument,type MarkdownNode } from './markdown-document'

function Inline({node,index=0}:{node:MarkdownNode;index?:number}){
  const children=node.children.map((child,i)=><Inline key={i} node={child} index={i}/>)
  switch(node.kind){
    case 'text':return <Text>{node.text}</Text>
    case 'strong':return <Text style={styles.strong}>{children}</Text>
    case 'em':return <Text style={styles.em}>{children}</Text>
    case 's':return <Text style={styles.strike}>{children}</Text>
    case 'code_inline':return <Text style={styles.inlineCode}>{node.text}</Text>
    case 'link':return <Text style={styles.link}>{children}{node.destination?' ('+node.destination+')':''}</Text>
    case 'image':return <Text style={styles.note}>{'[Image: '+(node.text||'no description')+']'+(node.destination?' ('+node.destination+')':'')}</Text>
    default:return <Text key={index}>{children}</Text>
  }
}
function Block({node}:{node:MarkdownNode}){
  const children=node.children.map((child,i)=><Block key={i} node={child}/>)
  switch(node.kind){
    case 'paragraph':case 'inline':return <Text selectable style={styles.text}>{node.children.map((child,i)=><Inline key={i} node={child}/>)}</Text>
    case 'heading':return <Text accessibilityRole="header" selectable style={[styles.text,styles.heading,{fontSize:node.level===1?23:node.level===2?20:17}]}>{node.children.map((child,i)=><Inline key={i} node={child}/>)}</Text>
    case 'blockquote':return <View style={styles.quote}>{children}</View>
    case 'bullet_list':case 'ordered_list':return <View style={styles.list}>{node.children.map((item,i)=><View key={i} style={styles.item}><Text style={styles.marker}>{node.kind==='ordered_list'?(node.start??1)+i+'.':'•'}</Text><View style={styles.itemBody}>{item.children.map((child,j)=><Block key={j} node={child}/>)}</View></View>)}</View>
    case 'code':return <View style={styles.code}>
      {!!node.language&&<Text selectable style={styles.note}>{node.language}</Text>}
      <ScrollView horizontal nestedScrollEnabled><Text selectable style={styles.codeText}>{node.text}</Text></ScrollView>
    </View>
    case 'hr':return <View style={styles.rule}/>
    case 'table':return <ScrollView horizontal nestedScrollEnabled><View style={styles.table}>{children}</View></ScrollView>
    case 'thead':case 'tbody':return <View>{children}</View>
    case 'tr':return <View style={styles.tableRow}>{children}</View>
    case 'th':case 'td':return <View style={[styles.cell,node.kind==='th'&&styles.headerCell]}>{children}</View>
    default:return <View>{children}</View>
  }
}

/** Parse completed answers only; the exact original remains selectable and stored. */
export const MarkdownAnswer=memo(function MarkdownAnswer({source,complete}:{source:string;complete:boolean}){
  const [raw,setRaw]=useState(false)
  const document=useMemo(()=>complete&&!raw?parseMarkdownDocument(source):null,[source,complete,raw])
  if(!complete)return <Text selectable style={styles.text}>{source||'—'}</Text>
  return <View style={styles.document}>
    <Pressable accessibilityRole="button" onPress={()=>setRaw(!raw)}><Text style={styles.toggle}>{raw?'Show formatted answer':'Show Markdown source'}</Text></Pressable>
    {document?.mode==='formatted'&&document.nodes.length>0
      ? document.nodes.map((node,i)=><Block key={i} node={node}/>)
      : <View style={styles.document}>
          {!raw&&document?.mode==='plain'&&<Text style={styles.note}>Showing original text; formatted rendering unavailable for this answer.</Text>}
          <Text selectable style={styles.text}>{source||'—'}</Text>
        </View>}
  </View>
})
const styles=StyleSheet.create({
  document:{gap:8},
  text:{fontSize:15,lineHeight:23,color:'#263744'},
  heading:{fontWeight:'700',marginTop:5},
  strong:{fontWeight:'700'},em:{fontStyle:'italic'},strike:{textDecorationLine:'line-through'},
  link:{color:'#1f5f8b',textDecorationLine:'underline'},
  note:{fontSize:12,lineHeight:18,color:'#536273'},
  inlineCode:{fontFamily:'monospace',backgroundColor:'#edf2f6'},
  code:{backgroundColor:'#edf2f6',padding:10,borderRadius:8,gap:5},
  codeText:{fontFamily:'monospace',fontSize:13,lineHeight:20,color:'#263744'},
  quote:{borderLeftWidth:3,borderLeftColor:'#9aa9b6',paddingLeft:10,gap:6},
  list:{gap:5},item:{flexDirection:'row',gap:8},marker:{fontSize:15,color:'#263744'},itemBody:{flex:1,gap:5},
  rule:{height:1,backgroundColor:'#c8d1da',marginVertical:4},
  table:{borderTopWidth:1,borderLeftWidth:1,borderColor:'#c8d1da'},
  tableRow:{flexDirection:'row'},
  cell:{width:156,borderBottomWidth:1,borderRightWidth:1,borderColor:'#c8d1da',padding:8},
  headerCell:{backgroundColor:'#edf2f6'},
  toggle:{color:'#1f5f8b',fontSize:13,textDecorationLine:'underline',paddingVertical:5}
})
