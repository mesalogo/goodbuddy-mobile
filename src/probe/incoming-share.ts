import type { LocalMaterials } from './local-materials.ts'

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
