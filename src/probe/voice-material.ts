import type { LocalMaterials } from './local-materials.ts'

export const MAX_VOICE_BYTES=2*1024*1024
export const MAX_VOICE_DURATION_MS=120000
export const VOICE_MIME='audio/mp4'
export class VoiceMaterialError extends Error{}
export type VoicePort={
  start(token:string):Promise<void>
  isRecording(token:string):Promise<boolean>
  finish(token:string):Promise<{uri:string;durationMs:number}>
  discard(token:string):Promise<void>
  play(uri:string):Promise<void>
  stopPlayback():Promise<void>
}

export function voiceCacheFileName(cacheUri:string,uri:string,token:string):string|null{
  if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(token))return null
  const name=token+'.m4a'
  return uri===cacheUri.replace(/\/+$/u,'')+'/GoodBuddyVoice/'+name?name:null
}

/** Basic top-level ISO BMFF bounds; the native recorder also checks audio track and duration. */
export function validateVoiceBytes(bytes:Uint8Array){
  if(!bytes.length||bytes.length>MAX_VOICE_BYTES)throw new VoiceMaterialError('Recording exceeds 2 MiB or is empty.')
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let offset=0,ftyp=false,moov=false,mdat=false
  while(offset+8<=bytes.length){
    let size=view.getUint32(offset),header=8
    const type=view.getUint32(offset+4)
    // Android MPEG4Writer can use a 64-bit extended mdat length even for small recordings.
    if(size===1){
      if(offset+16>bytes.length||view.getUint32(offset+8)!==0)throw new VoiceMaterialError('Invalid extended recording box.')
      size=view.getUint32(offset+12);header=16
    }
    if(size<header||offset+size>bytes.length)throw new VoiceMaterialError('Invalid recording container.')
    if(offset===0&&type!==0x66747970)throw new VoiceMaterialError('Recording has no MP4 file type.')
    if(type===0x66747970&&size>=header+8)ftyp=true
    if(type===0x6d6f6f76&&size>header)moov=true
    if(type===0x6d646174&&size>header)mdat=true
    offset+=size
  }
  if(offset!==bytes.length||!ftyp||!moov||!mdat)throw new VoiceMaterialError('Incomplete recording container.')
}

export async function saveVoiceMaterial(input:{
  port:Pick<VoicePort,'finish'|'discard'>;store:Pick<LocalMaterials,'importFile'>;
  conversationId:string;token:string;read:(uri:string,token:string)=>Promise<Uint8Array>
}){
  let cleanupPending=false
  let row:Awaited<ReturnType<LocalMaterials['importFile']>>
  let durationMs:number
  try{
    let result:Awaited<ReturnType<VoicePort['finish']>>
    try{result=await input.port.finish(input.token)}catch{throw new VoiceMaterialError('Recording could not be finalized as a local audio track.')}
    durationMs=result.durationMs
    if(!Number.isSafeInteger(durationMs)||durationMs<=0||durationMs>MAX_VOICE_DURATION_MS+1000)
      throw new VoiceMaterialError('Invalid recording duration.')
    let bytes:Uint8Array
    try{bytes=await input.read(result.uri,input.token)}catch{throw new VoiceMaterialError('Unable to read the owned recording cache.')}
    validateVoiceBytes(bytes)
    row=await input.store.importFile(input.token,input.conversationId,'Voice-'+input.token+'.m4a',VOICE_MIME,bytes)
  }finally{
    try{await input.port.discard(input.token)}catch{cleanupPending=true}
  }
  return {row,durationMs,cleanupPending}
}
