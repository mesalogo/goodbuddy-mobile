import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import * as Crypto from 'expo-crypto'
import { nativeServerConnection as client } from './native-connection'
import { nativeMaterialFiles } from '../probe/native-material-files'
import type { ServerWorkspace, WorkspaceProvider, WorkspaceRead } from './connection'

export function ServerWorkspacePanel({projectId,conversationId,disabled,onRead}:{projectId:string|null;conversationId:string;disabled:boolean;onRead:()=>Promise<unknown>}) {
  const [providers,setProviders]=useState<WorkspaceProvider[]|null>(null)
  const [provider,setProvider]=useState<WorkspaceProvider|null>(null)
  const [workspaces,setWorkspaces]=useState<ServerWorkspace[]>([])
  const [workspace,setWorkspace]=useState<ServerWorkspace|null>(null)
  const [result,setResult]=useState<WorkspaceRead|null>(null)
  const [notice,setNotice]=useState('')
  const [unconfirmed,setUnconfirmed]=useState<string|null>(null)
  const [busy,setBusy]=useState(false)
  const active=useRef(true),pending=useRef(false)
  useEffect(()=>{active.current=true;return()=>{active.current=false}},[])
  const run=async(action:()=>Promise<void>)=>{
    if(pending.current)return
    pending.current=true;setBusy(true);setNotice('');setResult(null)
    try{await action()}catch(error){if(active.current){setNotice(error instanceof Error?error.message:'工作区结果未确认。');setWorkspace(null);setWorkspaces([])}}finally{pending.current=false;if(active.current)setBusy(false)}
  }
  const blocked=disabled||busy
  return <View style={styles.panel}>
    <Pressable accessibilityRole="button" disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{setProvider(null);setWorkspaces([]);setWorkspace(null);const rows=await client.workspaceProviders(projectId);if(active.current){setProviders(rows);if(!rows.length)setNotice('当前空间暂无已授权只读工作区。')}})}><Text>发现已授权远程工作区</Text></Pressable>
    {providers?.map(row=><Pressable accessibilityRole="button" disabled={blocked} key={row.id} style={styles.row} onPress={()=>void run(async()=>{setProvider(row);setWorkspace(null);setWorkspaces([]);const rows=await client.workspaces(projectId,row.id);if(active.current){setWorkspaces(rows);if(!rows.length)setNotice('提供端尚未准备工作区。')}})}><Text>{row.name}</Text></Pressable>)}
    {workspaces.map(row=><Pressable accessibilityRole="button" disabled={blocked} key={row.id} style={styles.row} onPress={()=>{setWorkspace(row);setResult(null)}}><Text>{row.name} · 只读 · 就绪</Text></Pressable>)}
    {workspace&&provider&&<View style={styles.panel}><Text selectable>Host {workspace.host} · {workspace.hostKey}</Text><Text selectable>Agent {workspace.agentInstallationId} · {workspace.agentBinaryDigest}</Text><Text selectable>Workspace {workspace.workspaceIdentity} · generation {workspace.generation}</Text><Text>允许读取的相对路径</Text>{workspace.paths.map(path=><Pressable accessibilityRole="button" key={path} disabled={blocked} style={styles.row} onPress={()=>void run(async()=>{const requestId=Crypto.randomUUID();setUnconfirmed(requestId);setNotice('正在读取 '+requestId);const row=await client.readWorkspace(projectId,provider.id,workspace,path,requestId,nativeMaterialFiles.digest,conversationId);if(active.current){setResult(row);setUnconfirmed(null);setNotice('已核对原文件字节与读取身份。');setWorkspace(null);await onRead()}})}><Text>读取 {path}</Text></Pressable>)}</View>}
    {unconfirmed&&<Text selectable>待核对读取 {unconfirmed}。刷新原会话查找已接收记录，重新读取需要明确操作。</Text>}
    {result&&<View style={styles.panel}><Text selectable>{result.relativePath} · {result.size} B · {result.digest}</Text><Text selectable>请求 {result.requestId}</Text><Text selectable>{result.content}</Text></View>}
    {!!notice&&<Text accessibilityLiveRegion="polite">{notice}</Text>}
  </View>
}
const styles=StyleSheet.create({panel:{gap:8,paddingTop:8},row:{minHeight:44,backgroundColor:'#edf2f6',padding:10,borderRadius:8,justifyContent:'center'}})
