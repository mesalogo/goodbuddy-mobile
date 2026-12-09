import { MAX_LOCAL_FILE_BYTES,type LocalMaterials } from './local-materials.ts'

export const MAX_SHARED_TEXT_BYTES=64000
export type IncomingShare={kind:'text'|'url';text:string;size:number}
export type ShareRead={kind:'empty'}|{kind:'unsupported'}|{kind:'ready';share:IncomingShare}

/** Only raw text/plain ACTION_SEND is enabled. No resolver, URI read or HTTP. */
export function parseIncomingShare(payloads:readonly unknown[]):ShareRead{
  if(payloads.length===0)return {kind:'empty'}
  if(payloads.length!==1)return {kind:'unsupported'}
  const payload=payloads[0]
  if(!payload||typeof payload!=='object')return {kind:'unsupported'}
  const row=payload as Record<string,unknown>
  if(row.mimeType!=='text/plain'||(row.shareType!=='text'&&row.shareType!=='url')||
    typeof row.value!=='string'||row.value.length>MAX_SHARED_TEXT_BYTES||!row.value.trim()||row.value.includes('\u0000'))
    return {kind:'unsupported'}
  const size=new TextEncoder().encode(row.value).byteLength
  if(size>MAX_SHARED_TEXT_BYTES)return {kind:'unsupported'}
  return {kind:'ready',share:{kind:row.shareType,text:row.value,size}}
}
export function equalIncomingShare(a:ShareRead,b:ShareRead){
  if(a.kind!==b.kind)return false
  return a.kind!=='ready'||(b.kind==='ready'&&a.share.kind===b.share.kind&&a.share.text===b.share.text)
}
export async function saveIncomingShare(store:LocalMaterials,conversationId:string,id:string,share:IncomingShare){
  // Revalidate even when the UI has already presented the raw payload.
  const checked=parseIncomingShare([{mimeType:'text/plain',shareType:share.kind,value:share.text}])
  if(checked.kind!=='ready'||checked.share.size!==share.size)throw new Error('Shared text is invalid')
  return store.importFile(id,conversationId,share.kind==='url'?'Shared-link.txt':'Shared-text.txt','text/plain',new TextEncoder().encode(share.text))
}

export type NativeShareState={kind:'empty'}|{kind:'unsupported';token:string}|{kind:'ready';token:string;share:IncomingShare|{kind:'file';mimeType:string}}
export interface IncomingSharePort {
  snapshot():Promise<unknown>
  clear(token:string):Promise<boolean>
  readFile(token:string):Promise<unknown>
}
export function parseNativeShare(value:unknown):NativeShareState{
  if(!value||typeof value!=='object')throw new Error('Invalid share state')
  const row=value as Record<string,unknown>
  if(row.kind==='empty')return {kind:'empty'}
  if(typeof row.token!=='string'||!/^[a-f0-9-]{36}$/u.test(row.token))throw new Error('Invalid share token')
  if(row.kind==='file'&&typeof row.mimeType==='string'&&row.mimeType.length<=100)
    return {kind:'ready',token:row.token,share:{kind:'file',mimeType:row.mimeType}}
  const parsed=parseIncomingShare([{mimeType:'text/plain',shareType:row.kind,value:row.text}])
  return parsed.kind==='ready'?{...parsed,token:row.token}:{kind:'unsupported',token:row.token}
}

export async function saveNativeShare(store:LocalMaterials,port:IncomingSharePort,conversationId:string,id:string,snapshot:Extract<NativeShareState,{kind:'ready'}>){
  if(snapshot.share.kind!=='file')return saveIncomingShare(store,conversationId,id,snapshot.share)
  const value=await port.readFile(snapshot.token)
  if(!value||typeof value!=='object')throw new Error('Shared file unavailable')
  const row=value as Record<string,unknown>
  const max=MAX_LOCAL_FILE_BYTES
  if(typeof row.name!=='string'||typeof row.mimeType!=='string'||row.mimeType!==snapshot.share.mimeType||
    typeof row.size!=='number'||!Number.isSafeInteger(row.size)||row.size<0||row.size>max||
    typeof row.base64!=='string'||row.base64.length!==Math.ceil(row.size/3)*4)
    throw new Error('Invalid shared file')
  const decoded=atob(row.base64)
  if(decoded.length!==row.size)throw new Error('Shared file length mismatch')
  const bytes=new Uint8Array(decoded.length)
  for(let i=0;i<decoded.length;i++)bytes[i]=decoded.charCodeAt(i)
  return store.importFile(id,conversationId,row.name,row.mimeType,bytes)
}
