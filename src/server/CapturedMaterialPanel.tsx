import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View, TextInput } from 'react-native'
import * as Crypto from 'expo-crypto'
import { nativeServerConnection as client } from './native-connection'
import { ServerConnectionError, type SelectedServerSource, type ServerNote, type CapturedReceive } from './connection'

export type CapturedMaterial = {operationId:string;sourceId:string;filename:string;mimeType:string;sha256:string;bytes:Uint8Array}
export function CapturedMaterialPanel({material,projectId,scopeName,canReceive,disabled,onDone}:{material:CapturedMaterial;projectId:string|null;scopeName:string;canReceive:boolean;disabled:boolean;onDone:()=>void}) {
  const [saved,setSaved] = useState<CapturedReceive | undefined>()
  const [loaded,setLoaded]=useState(false)
  const [receipt,setReceipt] = useState<{projectId:string|null;ref:SelectedServerSource}|null>(null)
  const [target,setTarget] = useState<'resource'|'note'|null>(null)
  const [notes,setNotes] = useState<ServerNote[]>([])
  const [caption,setCaption] = useState('')
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  const running=useRef(false)
  const run=async(action:()=>Promise<void>)=>{
    if(running.current)return
    running.current=true;setBusy(true);setNotice('')
    try{await action()}catch(error){setNotice(error instanceof Error?error.message:'接收失败，请核对原操作。')}finally{running.current=false;setBusy(false)}
  }
  const refreshSaved=async()=>{
    const value=await client.capturedReceive()
    if(value && (value.sourceId!==material.sourceId || value.sha256!==material.sha256 || value.filename!==material.filename || value.size!==material.bytes.length))throw new Error('请返回原现场材料：'+value.filename)
    setSaved(value);setLoaded(true)
    if(value){setTarget(value.target);if(value.receipt)setReceipt({projectId:value.projectId,ref:{resourceId:value.receipt.resourceId,versionId:value.receipt.versionId,sha256:value.receipt.sha256}})}
  }
  useEffect(()=>{void run(refreshSaved)},[])
  const accept=async(kind:'resource'|'note')=>{
    const pending=await client.pendingResourceReceive()
    if(pending && (pending.filename!==material.filename || pending.sha256!==material.sha256 || pending.size!==material.bytes.length || pending.projectId!==projectId))throw new Error('另有待核对的文件接收，请先核对。')
    if(saved && (saved.projectId!==projectId || saved.target!==kind))throw new Error('请回到已确认的原空间和保存去向。')
    const operationId=saved?.operationId??pending?.operationId??material.operationId
    const operation={sourceId:material.sourceId,operationId,projectId,filename:material.filename,size:material.bytes.length,sha256:material.sha256,target:kind}
    await client.rememberCapturedReceive(operation)
    setSaved(operation);setTarget(kind)
    let result
    try { result=await client.receiveResource(projectId,operationId,material.filename,material.bytes,material.sha256) }
    catch (error) {
      if(error instanceof ServerConnectionError && error.status>=400 && error.status<500 && error.status!==408 && !await client.pendingResourceReceive()) { await client.clearUnacceptedCapturedReceive(operationId);setSaved(undefined) }
      throw error
    }
    setReceipt({projectId,ref:{resourceId:result.resourceId,versionId:result.versionId,sha256:result.sha256}})
    setNotice('原文件已接收并核对。')
    if(kind==='note')setNotes(await client.notes(projectId))
  }
  const recover=async()=>{
    const value=await client.capturedReceive()
    if(!value || value.sourceId!==material.sourceId || value.projectId!==projectId)throw new Error('请回到原接收空间及材料。')
    const result=await client.readCapturedReceipt(projectId,value.operationId)
    setSaved({...value,receipt:result});setReceipt({projectId,ref:{resourceId:result.resourceId,versionId:result.versionId,sha256:result.sha256}})
    setNotice('原文件已核对。')
    if(value.target==='note')setNotes(await client.notes(projectId))
  }
  const finish=async()=>{
    const value=await client.capturedReceive()
    if(!value || value.sourceId!==material.sourceId)throw new Error('原操作不匹配。')
    await client.finishCapturedReceive(value.operationId)
    onDone()
  }
  const append=async(row?:ServerNote)=>{
    const value=await client.capturedReceive()
    if(!value?.receipt || value.projectId!==projectId)throw new Error('请回到原接收空间。')
    const op=value.noteOperation??(row?{noteId:row.id,entryId:Crypto.randomUUID(),revision:row.revision,plainText:caption.trim()||'现场材料：'+material.filename}:undefined)
    if(!op)throw new Error('请选择原笔记。')
    const pending=await client.pendingNote()
    if(pending && (pending.kind!=='append'||pending.entryId!==op.entryId))throw new Error('另有待核对笔记，请先完成原保存。')
    await client.rememberCapturedNote(value.operationId,op)
    setSaved({...value,noteOperation:op})
    try { await client.saveNote({kind:'append',projectId,...op,attachment:{resourceId:value.receipt.resourceId,versionId:value.receipt.versionId,sha256:value.receipt.sha256}}) }
    catch (error) {
      if(error instanceof ServerConnectionError && error.status>=400 && error.status<500 && error.status!==408 && !await client.pendingNote()) {
        await client.clearUnacceptedCapturedNote(value.operationId,op.entryId)
        setSaved({...value,noteOperation:undefined});setCaption(op.plainText);setNotes(await client.notes(projectId))
      }
      throw error
    }
    const result=await client.resolveCapturedNote()
    setNotice('原文件已记入 '+result.title+'。')
    onDone()
  }
  const blocked=disabled||busy||!loaded
  return <View style={styles.panel}>
    <Text style={styles.title}>接收现场材料</Text>
    <Text selectable>{material.filename} · {material.mimeType} · {material.bytes.length} B</Text>
    <Text selectable>原材料 {material.sourceId} · SHA-256 {material.sha256}</Text>
    <Text>当前目标空间 · {scopeName}</Text>
    {saved && <Pressable accessibilityRole="button" disabled={disabled||busy} style={styles.row} onPress={onDone}><Text>暂离接收（保留原操作）</Text></Pressable>
    }
    {saved && saved.projectId!==projectId && <Text>请回到已确认的原接收空间。</Text>}
    {!receipt && <><Pressable accessibilityRole="button" disabled={blocked||!canReceive||!!saved&&(saved.projectId!==projectId||saved.target!=='resource')} style={styles.row} onPress={()=>void run(()=>accept('resource'))}><Text>确认保存到此空间资料</Text></Pressable><Pressable accessibilityRole="button" disabled={blocked||!canReceive||!!saved&&(saved.projectId!==projectId||saved.target!=='note')} style={styles.row} onPress={()=>void run(()=>accept('note'))}><Text>接收原文件并选择魔法笔记</Text></Pressable><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(recover)}><Text>核对原接收结果</Text></Pressable></>}
    {receipt && receipt.projectId!==projectId && <Text>原件已接收至另一空间，请回到该空间继续。</Text>}
    {receipt && receipt.projectId===projectId && <><Text selectable>Server 原版本 {receipt.ref.versionId}</Text><Pressable accessibilityRole="button" disabled={blocked||!!saved?.noteOperation} style={styles.row} onPress={()=>void run(finish)}><Text>完成资料接收</Text></Pressable><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{setTarget('note');setNotes(await client.notes(projectId))})}><Text>选择魔法笔记</Text></Pressable>{target==='note'&&<><TextInput accessibilityLabel="现场材料记录" style={styles.input} placeholder="记录说明（可选）" value={caption} maxLength={4000} onChangeText={setCaption}/>{notes.map(row=><Pressable key={row.id} accessibilityRole="button" disabled={blocked||!!saved?.noteOperation} style={styles.row} onPress={()=>void run(()=>append(row))}><Text>记入 {row.title} · v{row.revision}</Text></Pressable>)}{!notes.length&&<Text>请在当前空间新建笔记，再刷新选择。</Text>}</>}</>}
    {saved?.noteOperation && saved.projectId===projectId && <><Text>原记录已选择，等待权威保存确认。</Text><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{await client.resolveCapturedNote();onDone()})}><Text>核对原笔记接收</Text></Pressable><Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(()=>append())}><Text>按原记录身份接续</Text></Pressable></>}
    {!receipt && !saved && <Pressable accessibilityRole="button" disabled={disabled||busy} style={styles.row} onPress={onDone}><Text>退出接收（保留本地原材料）</Text></Pressable>}
    {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
  </View>
}
const styles=StyleSheet.create({panel:{gap:8,padding:12,borderRadius:8,backgroundColor:'#edf2f6'},title:{fontSize:16,fontWeight:'600'},row:{minHeight:44,padding:10,borderRadius:8,backgroundColor:'#fff',justifyContent:'center'},input:{minHeight:44,padding:10,borderRadius:8,borderWidth:1,borderColor:'#c8d1da'}})
