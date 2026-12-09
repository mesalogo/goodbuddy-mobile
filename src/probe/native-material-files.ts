import { Directory,File,Paths } from 'expo-file-system'
import * as Crypto from 'expo-crypto'
import { MAX_LOCAL_FILE_BYTES,safeFileName,type MaterialFiles } from './local-materials'

function directory(id:string){
  if(!/^[a-zA-Z0-9-]{1,80}$/u.test(id))throw new Error('Invalid file ID')
  return new Directory(Paths.document,'goodbuddy-materials',id)
}
export function materialFile(id:string,name:string){
  if(safeFileName(name)!==name)throw new Error('Invalid saved filename')
  return new File(directory(id),name)
}
export async function boundedRead(file:File){
  if(!file.exists||!Number.isSafeInteger(file.size)||file.size>MAX_LOCAL_FILE_BYTES||file.size<0)throw new Error('File is unavailable or exceeds 8 MiB')
  const bytes=await file.bytes()
  if(bytes.byteLength>MAX_LOCAL_FILE_BYTES)throw new Error('File exceeds 8 MiB')
  return bytes
}
export const nativeMaterialFiles:MaterialFiles={
  async write(id,name,bytes){
    directory(id).create({intermediates:true,idempotent:true})
    const file=materialFile(id,name)
    file.create({overwrite:false});file.write(bytes)
  },
  async read(id,name){return boundedRead(materialFile(id,name))},
  async remove(id){
    const dir=directory(id)
    if(dir.exists)dir.delete()
    if(dir.exists)throw new Error('File removal pending')
  },
  async digest(bytes){
    return Array.from(new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256,new Uint8Array(bytes))),b=>b.toString(16).padStart(2,'0')).join('')
  }
}
