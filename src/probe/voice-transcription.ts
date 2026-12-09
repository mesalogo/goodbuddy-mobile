import type { LocalMaterials,MaterialRow } from './local-materials.ts'
import { MAX_CONTEXT_MATERIAL_BYTES } from './material-context.ts'
import { MAX_VOICE_BYTES,VOICE_MIME,validateVoiceBytes } from './voice-material.ts'

export class TranscriptionError extends Error{}
export type TranscriptionTarget={endpoint:string;model:string;apiKey:string}
const MAX_RESPONSE=256*1024
const encoder=new TextEncoder()

/** Separate, explicitly chosen transcription endpoint; never use chat credentials by default. */
export function transcriptionTarget(input:TranscriptionTarget,allowLoopback=false):TranscriptionTarget{
  const endpoint=input.endpoint.trim(),model=input.model.trim()
  let url:URL
  try{url=new URL(endpoint)}catch{throw new TranscriptionError('Enter a valid transcription endpoint.')}
  if(endpoint.length>1024||/[\s\\]/u.test(endpoint)||url.username||url.password||url.search||url.hash||
     !url.pathname.endsWith('/audio/transcriptions')||
     (url.protocol!=='https:'&&!(allowLoopback&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!input.apiKey)))
    throw new TranscriptionError('Use a complete HTTPS audio/transcriptions endpoint without embedded credentials or query.')
  if(!model||model.length>256||/[\u0000-\u001f\u007f]/u.test(model))
    throw new TranscriptionError('Enter the transcription model name.')
  if(input.apiKey.length>2048||/[\u0000-\u0020\u007f]/u.test(input.apiKey))
    throw new TranscriptionError('Invalid transcription credential.')
  return {endpoint:url.toString(),model,apiKey:input.apiKey}
}
export function canTranscribe(row:MaterialRow){
  return row.state==='ready'&&row.mimeType===VOICE_MIME&&row.size>0&&row.size<=MAX_VOICE_BYTES
}

/** Bounded exact binary multipart; no file path, source name, conversation or history leaves the device. */
function multipart(bytes:Uint8Array,model:string,id:string){
  if(!/^[0-9a-f-]{36}$/u.test(id))throw new TranscriptionError('Invalid request identifier.')
  const boundary='GoodBuddy-'+id
  const marker=encoder.encode(boundary)
  function contains(haystack:Uint8Array){
    for(let i=0;i<=haystack.length-marker.length;i++){
      if(haystack[i]===marker[0]&&marker.every((b,j)=>haystack[i+j]===b))return true
    }
    return false
  }
  if(contains(bytes)||model.includes(boundary))throw new TranscriptionError('Multipart boundary collision. Retry explicitly.')
  const head=encoder.encode('--'+boundary+'\r\nContent-Disposition: form-data; name="model"\r\n\r\n'+model+'\r\n--'+boundary+'\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="recording.m4a"\r\nContent-Type: audio/mp4\r\n\r\n')
  const tail=encoder.encode('\r\n--'+boundary+'--\r\n')
  const body=new Uint8Array(head.length+bytes.length+tail.length)
  body.set(head);body.set(bytes,head.length);body.set(tail,head.length+bytes.length)
  return {body,contentType:'multipart/form-data; boundary='+boundary}
}

export async function saveVoiceTranscription(input:{
  store:LocalMaterials;conversationId:string;sourceId:string;sourceSha256:string;id:string;
  target:TranscriptionTarget;signal:AbortSignal;fetcher:typeof fetch;allowLoopback?:boolean
}){
  const target=transcriptionTarget(input.target,input.allowLoopback)
  const check=()=>{if(input.signal.aborted)throw new TranscriptionError('Transcription cancelled or timed out.')}
  check()
  const {row,bytes}=await input.store.verify(input.conversationId,input.sourceId)
  if(!canTranscribe(row)||row.sha256!==input.sourceSha256)throw new TranscriptionError('Audio source changed or is unavailable. Confirm it again.')
  try{validateVoiceBytes(bytes)}catch{throw new TranscriptionError('Audio source is not a supported M4A container.')}
  const {body,contentType}=multipart(bytes,target.model,input.id)
  const headers:Record<string,string>={'content-type':contentType,accept:'application/json'}
  if(target.apiKey)headers.authorization='Bearer '+target.apiKey
  let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined
  let text:string
  try{
    check()
    response=await input.fetcher(target.endpoint,{method:'POST',headers,body,credentials:'omit',redirect:'error',signal:input.signal})
    if(response.redirected||(response.url&&response.url!==target.endpoint))throw new TranscriptionError('Transcription redirects are not accepted.')
    if(!response.ok)throw new TranscriptionError('Transcription service returned HTTP '+response.status+'.')
    if(!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type')??'')||!response.body)
      throw new TranscriptionError('Expected a JSON transcription response.')
    if(Number(response.headers.get('content-length'))>MAX_RESPONSE)throw new TranscriptionError('Transcription response exceeds limit.')
    reader=response.body.getReader()
    const decoder=new TextDecoder('utf-8',{fatal:true}),parts:string[]=[]
    let size=0
    while(true){
      const {done,value}=await reader.read();check()
      if(done)break
      size+=value.byteLength
      if(size>MAX_RESPONSE)throw new TranscriptionError('Transcription response exceeds limit.')
      parts.push(decoder.decode(value,{stream:true}))
    }
    parts.push(decoder.decode())
    const result:unknown=JSON.parse(parts.join(''))
    if(!result||typeof result!=='object'||Array.isArray(result)||'error' in result||
       !('text' in result)||typeof result.text!=='string'||!result.text.trim()||result.text.includes('\u0000'))
      throw new TranscriptionError('No usable transcript was returned.')
    text=result.text
    // Reject an unexpectedly echoed credential, never persist it as transcript.
    if(target.apiKey&&text.includes(target.apiKey))throw new TranscriptionError('Transcript contains the configured credential; not saved.')
  }catch(error){
    check()
    if(error instanceof TranscriptionError)throw error
    throw new TranscriptionError('Unable to obtain a valid transcription. Check connection and service support.')
  }finally{
    if(reader){try{void reader.cancel().catch(()=>undefined)}catch{}reader.releaseLock()}
    else if(response?.body){try{void response.body.cancel().catch(()=>undefined)}catch{}}
  }
  const header=JSON.stringify({method:'model-transcription',reviewStatus:'unreviewed',sourceMaterialId:row.id,
    sourceMaterialName:row.name,sourceMaterialSha256:row.sha256,sourceBytes:row.size,
    endpoint:target.endpoint,model:target.model,transcribedAt:new Date().toISOString()},null,2)+'\n\n'
  const output=encoder.encode(header+text)
  if(output.length>MAX_CONTEXT_MATERIAL_BYTES)throw new TranscriptionError('Transcript exceeds the text material limit; not saved.')
  check()
  const saved=await input.store.importFile(input.id,input.conversationId,'Transcript-'+input.id+'.txt','text/plain',output)
  return {saved}
}
