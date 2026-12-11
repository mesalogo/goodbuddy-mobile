import {observeRemoteRegistry,type RemoteRegistryObservation} from './installation-expectation'
import type {ManagedHost} from './managed-host'
import type {RemoteHostConfig} from './remote-workspace'

// Session is owned by the existing pinned foreground transport. This helper
// cannot select another host, installation or path, and never retries.
export async function inspectAndAttachManaged(input:{
 config:RemoteHostConfig;signal:AbortSignal;assertHostCurrent:()=>Promise<ManagedHost>
 readRegistry:()=>Promise<Uint8Array>;attach:()=>Promise<boolean>;digest:(raw:string)=>Promise<string>
}):Promise<{initial:RemoteRegistryObservation;recheck:()=>Promise<RemoteRegistryObservation>}>{
 const check=()=>{if(input.signal.aborted)throw Error('Managed Agent preparation cancelled')}
 const read=async()=>{
   check();const host=await input.assertHostCurrent();check()
   const result=await observeRemoteRegistry(await input.readRegistry(),input.digest,input.config,host.installationExpectation)
   check();await input.assertHostCurrent();check()
   return result
 }
 const initial=await read()
 if(!await input.attach())throw Error('Managed Agent attach unavailable')
 check()
 return {initial,recheck:async()=>{
   const actual=await read()
   if(JSON.stringify(initial)!==JSON.stringify(actual))throw Error('Remote registry changed during attach')
   return actual
 }}
}
