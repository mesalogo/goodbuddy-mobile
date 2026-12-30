import { MAX_IMAGE_BYTES,validateImageBytes } from '../model/image-input.ts'
import { detectSupportedImage } from '../shared/portable/image-media-type.ts'
import type { LocalMaterials } from './local-materials.ts'

export type CameraAsset={uri:string;type?:string|null}
export interface CameraPort{
  requestPermission():Promise<boolean>
  capture():Promise<{canceled:true}|{canceled:false;assets:CameraAsset[]}>
  // Only accept this camera adapter's own private cache files.
  open(asset:CameraAsset):{read():Promise<Uint8Array>}
  cleanup():Promise<void>
}
export class CameraMaterialError extends Error{}

/** Capture is foreground and bound to the conversation at initiation. No automatic request. */
export async function captureCameraMaterial(input:{
  port:CameraPort;store:Pick<LocalMaterials,'importFile'>;importPersonal?:LocalMaterials['importPersonal'];conversationId:string;id:string
}){
  const {port,store,conversationId,id}=input
  if(!await port.requestPermission())return {kind:'denied'} as const
  let outcome:{kind:'canceled'}|{kind:'saved';row:Awaited<ReturnType<LocalMaterials['importFile']>>}
  let cleanupPending=false
  try{
    const result=await port.capture()
    if(result.canceled)outcome={kind:'canceled'}
    else{
      if(result.assets.length!==1)throw new CameraMaterialError('Expected one camera photo. Take the photo again.')
      const asset=result.assets[0]!
      if(asset.type&&asset.type!=='image')throw new CameraMaterialError('Camera did not return a still image.')
      const bytes=await port.open(asset).read()
      if(bytes.byteLength>MAX_IMAGE_BYTES)throw new CameraMaterialError('Photo exceeds the 4 MiB image limit. Try a smaller photo or import a file.')
      let mime:string
      try{mime=detectSupportedImage(bytes).mimeType;validateImageBytes(bytes,mime)}catch{throw new CameraMaterialError('Camera photo is not a supported complete PNG, JPEG, or WebP image. Take it again.')}
       const filename='Photo-'+id+(mime==='image/png'?'.png':mime==='image/webp'?'.webp':'.jpg')
       const row=input.importPersonal
         ? await input.importPersonal(id,filename,mime,bytes)
         : await store.importFile(id,conversationId,filename,mime,bytes)
      outcome={kind:'saved',row}
    }
  }finally{
    try{await port.cleanup()}catch{cleanupPending=true}
  }
  return {...outcome,cleanupPending}
}

/** Limit access to a single generated file, never an arbitrary path or provider URI. */
export function cameraCacheFileName(cacheUri:string,uri:string):string|null{
  const prefix=cacheUri.replace(/\/+$/u,'')+'/ImagePicker/'
  if(!uri.startsWith(prefix))return null
  const name=uri.slice(prefix.length)
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:jpe?g|png|webp)$/iu.test(name)?name:null
}
