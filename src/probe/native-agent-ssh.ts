import {inspectAndAttachManaged} from './managed-agent-attach'
import type {ManagedHost} from './managed-host'
import type {RemoteRegistryObservation} from './installation-expectation'
import {requireOptionalNativeModule} from 'expo'
import type {AgentByteStream} from './agent-control'
import {remoteReadConfigSchema,type RemoteReadConfig} from './remote-workspace'
type NativeSsh={open(token:string,host:string,port:number,user:string,pin:string,installation:string,password:string,key:string):Promise<boolean>;readInstallationRegistry(token:string):Promise<string>;attach(token:string):Promise<boolean>;read(token:string,maximum:number):Promise<string>;write(token:string,encoded:string):Promise<void>;close(token:string):Promise<void>}
export const nativeAgentSsh=requireOptionalNativeModule<NativeSsh>('GoodBuddyAgentSsh')
export async function openNativeAgentSsh(config:RemoteReadConfig,credential:{password:string;privateKey:string},token:string,signal:AbortSignal,managed?:{assertHostCurrent:()=>Promise<ManagedHost>;digest:(raw:string)=>Promise<string>}):Promise<AgentByteStream & {registryInspection?:{initial:RemoteRegistryObservation;recheck:()=>Promise<RemoteRegistryObservation>}}>{
 const port=nativeAgentSsh
 if(!port||signal.aborted)throw new Error('Foreground Android SSH unavailable')
 const c=remoteReadConfigSchema.parse(config)
 const abort=()=>{void port.close(token).catch(()=>undefined)}
 signal.addEventListener('abort',abort,{once:true})
 const close=async()=>{signal.removeEventListener('abort',abort);await port.close(token)}
 const bounded=async<T>(operation:Promise<T>):Promise<T>=>{
   let timer:ReturnType<typeof setTimeout>|undefined
   try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{abort();reject(Error('SSH preparation timed out'))},15000)})])}
   finally{if(timer!==undefined)clearTimeout(timer)}
 }
 try{
   if(!await port.open(token,c.host,c.port,c.user,c.hostKey,c.installationId,credential.password,credential.privateKey)||signal.aborted)throw new Error('SSH attach unavailable')
   const registryInspection=managed?await inspectAndAttachManaged({config:c,signal,assertHostCurrent:managed.assertHostCurrent,digest:managed.digest,readRegistry:async()=>Uint8Array.from(atob(await bounded(port.readInstallationRegistry(token))),ch=>ch.charCodeAt(0)),attach:()=>bounded(port.attach(token))}):undefined
   if(!managed&&!await bounded(port.attach(token)))throw Error('SSH attach unavailable')
   if(signal.aborted)throw Error('SSH attach cancelled')
   return {
     ...(registryInspection?{registryInspection}:{}),
     async read(n){const s=await port.read(token,n);return Uint8Array.from(atob(s),ch=>ch.charCodeAt(0))},
     async write(bytes){let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));await port.write(token,btoa(binary))},
     close
   }
 }catch(error){await close().catch(()=>undefined);throw error}
}
