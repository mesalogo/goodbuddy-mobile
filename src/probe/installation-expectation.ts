import {z} from 'zod'
import {installationRegistryEntrySchema,parseInstallationRegistryState} from '../shared/portable/agent-installation-registry'
import {AGENT_PROTOCOL_VERSION} from '../shared/portable/agent-protocol/contracts'
import type {DaemonStatus} from '../shared/portable/agent-protocol/control-contracts'

// A user-provided registry is a declaration, NOT an authenticated remote
// registry read, release signature, payload hash verification or install receipt.
export const installationExpectationSchema=z.object({
 source:z.literal('user-imported-registry'),
 registrySha256:z.string().regex(/^[a-f0-9]{64}$/u),
 current:installationRegistryEntrySchema
}).strict().superRefine((v,ctx)=>{
 if(v.current.installationId!=='agent-'+v.current.manifestSha256)ctx.addIssue({code:'custom',message:'Installation ID must identify the current manifest'})
 const p=v.current.protocol
 if(!p||p.major!==AGENT_PROTOCOL_VERSION.major||p.minor!==AGENT_PROTOCOL_VERSION.minor)ctx.addIssue({code:'custom',message:'Current installation must declare the supported protocol'})
})
export type InstallationExpectation=z.infer<typeof installationExpectationSchema>
export async function readInstallationExpectation(raw:string,digest:(raw:string)=>Promise<string>):Promise<InstallationExpectation>{
 const bytes=new TextEncoder().encode(raw)
 if(!bytes.length||bytes.length>1024*1024)throw Error('Registry is empty or exceeds 1 MiB')
 const state=parseInstallationRegistryState(JSON.parse(raw))
 if(!state.current)throw Error('Registry has no current installation')
 return installationExpectationSchema.parse({source:'user-imported-registry',registrySha256:await digest(raw),current:state.current})
}
export function assertInstallationIdentity(expectation:InstallationExpectation,identity:{installationId:string;binaryDigest:string}){
 const e=installationExpectationSchema.parse(expectation)
 if(e.current.installationId!==identity.installationId||'sha256:'+e.current.manifestSha256!==identity.binaryDigest)throw Error('Registry expectation differs from declared Host installation')
}
export function assertInstallationObservation(expectation:InstallationExpectation,status:DaemonStatus){
 assertInstallationIdentity(expectation,status)
 const e=expectation.current
 if(e.agentVersion!==status.agentVersion||e.arch!==status.architecture||e.protocol?.major!==status.protocol.major||e.protocol?.minor!==status.protocol.minor)throw Error('Observed Agent differs from imported registry expectation')
}

// Authenticated remote registry bytes are distinct from the pasted text.
// Hash exact bytes, reject invalid UTF-8, and require the same current entry.
export const remoteRegistryObservationSchema=z.object({
 source:z.literal('authenticated-sftp-registry'),
 registrySha256:z.string().regex(/^[a-f0-9]{64}$/u),
 current:installationRegistryEntrySchema
}).strict()
export type RemoteRegistryObservation=z.infer<typeof remoteRegistryObservationSchema>
export async function observeRemoteRegistry(bytes:Uint8Array,digest:(raw:string)=>Promise<string>,identity:{installationId:string;binaryDigest:string},expectation?:InstallationExpectation):Promise<RemoteRegistryObservation>{
 if(!bytes.length||bytes.length>1024*1024)throw Error('Remote registry size invalid')
 const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
 const roundtrip=new TextEncoder().encode(raw)
 if(roundtrip.length!==bytes.length||!roundtrip.every((v,i)=>v===bytes[i]))throw Error('Remote registry UTF-8 differs')
 const parsed=await readInstallationExpectation(raw,digest)
 assertInstallationIdentity(parsed,identity)
 if(expectation){
   assertInstallationIdentity(expectation,identity)
   if(JSON.stringify(expectation.current)!==JSON.stringify(parsed.current))throw Error('Remote current entry differs from imported expectation')
 }
 return remoteRegistryObservationSchema.parse({...parsed,source:'authenticated-sftp-registry'})
}
export function assertRegistryObservation(observation:RemoteRegistryObservation,status:DaemonStatus){
 assertInstallationObservation({...observation,source:'user-imported-registry'},status)
}
