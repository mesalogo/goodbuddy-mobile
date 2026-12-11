import {requireOptionalNativeModule} from 'expo'
import type {AgentByteStream} from './agent-control'
import {remoteReadConfigSchema,type RemoteReadConfig} from './remote-workspace'
type NativeSsh={open(token:string,host:string,port:number,user:string,pin:string,installation:string,password:string,key:string):Promise<boolean>;read(token:string,maximum:number):Promise<string>;write(token:string,encoded:string):Promise<void>;close(token:string):Promise<void>}
export const nativeAgentSsh=requireOptionalNativeModule<NativeSsh>('GoodBuddyAgentSsh')
export async function openNativeAgentSsh(config:RemoteReadConfig,credential:{password:string;privateKey:string},token:string,signal:AbortSignal):Promise<AgentByteStream>{
 const port=nativeAgentSsh
 if(!port||signal.aborted)throw new Error('Foreground Android SSH unavailable')
 const c=remoteReadConfigSchema.parse(config)
 const abort=()=>{void port.close(token).catch(()=>undefined)}
 signal.addEventListener('abort',abort,{once:true})
 const close=async()=>{signal.removeEventListener('abort',abort);await port.close(token)}
 try{
   if(!await port.open(token,c.host,c.port,c.user,c.hostKey,c.installationId,credential.password,credential.privateKey)||signal.aborted)throw new Error('SSH attach unavailable')
   return {
     async read(n){const s=await port.read(token,n);return Uint8Array.from(atob(s),ch=>ch.charCodeAt(0))},
     async write(bytes){let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));await port.write(token,btoa(binary))},
     close
   }
 }catch(error){await close().catch(()=>undefined);throw error}
}
