import {z} from 'zod'
import {remoteHostConfigSchema,type RemoteHostConfig} from './remote-workspace'
import {installationExpectationSchema,assertInstallationIdentity} from './installation-expectation'
import type {ChatSqlite} from './direct-chat-store'

// Desktop SshHostStore's identity and optimistic revision contract, projected
// to Mobile's existing foreground credential port. Declared pins and digest
// are expectations, not verified installation or authentication records.
const managedHostFields=remoteHostConfigSchema.omit({root:true}).extend({
 name:z.string().trim().min(1).max(120).refine(v=>![...v].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127)),
 installationExpectation:installationExpectationSchema.optional()
}).strict()
const checkExpectation=(host:z.infer<typeof managedHostFields>,ctx:z.RefinementCtx)=>{
 if(host.installationExpectation)try{assertInstallationIdentity(host.installationExpectation,host)}catch{ctx.addIssue({code:'custom',message:'Installation expectation does not match Host identity'})}
}
export const managedHostInputSchema=managedHostFields.superRefine(checkExpectation)
export type ManagedHostInput=z.infer<typeof managedHostInputSchema>
export const managedHostSchema=managedHostFields.extend({
 id:z.string().uuid(),revision:z.number().int().positive().safe(),hostKeyGeneration:z.number().int().positive().safe()
}).strict().superRefine(checkExpectation)
export type ManagedHost=z.infer<typeof managedHostSchema>
export const managedHostSnapshotSchema=z.object({id:z.string().uuid(),revision:z.number().int().positive().safe(),hostKeyGeneration:z.number().int().positive().safe()}).strict()
export type ManagedHostSnapshot=z.infer<typeof managedHostSnapshotSchema>
export const hostInput=(host:ManagedHost):ManagedHostInput=>managedHostInputSchema.parse({
 name:host.name,host:host.host,port:host.port,user:host.user,hostKey:host.hostKey,installationId:host.installationId,binaryDigest:host.binaryDigest,...(host.installationExpectation?{installationExpectation:host.installationExpectation}:{})
})
export const snapshot=(host:ManagedHost):ManagedHostSnapshot=>managedHostSnapshotSchema.parse({id:host.id,revision:host.revision,hostKeyGeneration:host.hostKeyGeneration})
export function assertManagedHostConfig(host:ManagedHost,config:RemoteHostConfig){
 if(host.host!==config.host||host.port!==config.port||host.user!==config.user||host.hostKey!==config.hostKey||host.installationId!==config.installationId||host.binaryDigest!==config.binaryDigest)throw Error('Managed Host identity differs from selected scope')
}
export async function openManagedHosts(db:ChatSqlite){
 await db.execAsync(`
 CREATE TABLE IF NOT EXISTS managed_ssh_hosts (
   id TEXT PRIMARY KEY,
   revision INTEGER NOT NULL CHECK(revision>0),
   host_key_generation INTEGER NOT NULL CHECK(host_key_generation>0),
   identity TEXT NOT NULL,
   retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN(0,1))
 );
 CREATE TABLE IF NOT EXISTS conversation_managed_hosts(
   conversation_id TEXT PRIMARY KEY REFERENCES direct_chat_conversations(id),
   host_id TEXT NOT NULL REFERENCES managed_ssh_hosts(id),
   root TEXT NOT NULL,
   revision INTEGER NOT NULL,
   host_key_generation INTEGER NOT NULL
 );
 `)
 type Row={id:string;revision:number;hostKeyGeneration:number;identity:string}
 const projection='id,revision,host_key_generation AS hostKeyGeneration,identity'
 const decode=(r:Row)=>managedHostSchema.parse({...managedHostInputSchema.parse(JSON.parse(r.identity)),id:r.id,revision:r.revision,hostKeyGeneration:r.hostKeyGeneration})
 const read=async(id:string)=>{
   const row=(await db.getAllAsync<Row>('SELECT '+projection+' FROM managed_ssh_hosts WHERE id=? AND retired=0',id))[0]
   return row?decode(row):null
 }
 const check=(result:{changes:number})=>{if(result.changes!==1)throw Error('Managed Host changed; reopen and review')}
 const assertCurrent=async(expected:ManagedHostSnapshot,config?:RemoteHostConfig)=>{
   const s=managedHostSnapshotSchema.parse(expected),actual=await read(s.id)
   if(!actual||actual.revision!==s.revision||actual.hostKeyGeneration!==s.hostKeyGeneration)throw Error('Managed Host changed; reopen and review')
   if(config)assertManagedHostConfig(actual,config)
   return actual
 }
 const confirm=async(expected:ManagedHost)=>{
   const actual=await assertCurrent(snapshot(expected))
   if(JSON.stringify(actual)!==JSON.stringify(expected))throw Error('Managed Host readback differs')
   return actual
 }
 return {
   read,assertCurrent,
   async list(){return (await db.getAllAsync<Row>('SELECT '+projection+' FROM managed_ssh_hosts WHERE retired=0 ORDER BY id')).map(decode)},
   async create(id:string,value:ManagedHostInput){
     const input=managedHostInputSchema.parse(value),next=managedHostSchema.parse({...input,id,revision:1,hostKeyGeneration:1})
     check(await db.runAsync('INSERT INTO managed_ssh_hosts(id,revision,host_key_generation,identity) VALUES(?,?,?,?)',id,1,1,JSON.stringify(input)))
     return confirm(next)
   },
   async update(expected:ManagedHostSnapshot,value:ManagedHostInput){
     const current=await assertCurrent(expected),input=managedHostInputSchema.parse(value)
     const targetChanged=['host','port','user','hostKey'].some(k=>current[k as keyof ManagedHost]!==input[k as keyof ManagedHostInput])
     const next=managedHostSchema.parse({...input,id:current.id,revision:current.revision+1,hostKeyGeneration:current.hostKeyGeneration+(targetChanged?1:0)})
     check(await db.runAsync('UPDATE managed_ssh_hosts SET revision=?,host_key_generation=?,identity=? WHERE id=? AND revision=? AND host_key_generation=? AND retired=0',next.revision,next.hostKeyGeneration,JSON.stringify(input),current.id,current.revision,current.hostKeyGeneration))
     return confirm(next)
   },
   async remove(expected:ManagedHostSnapshot){
     const current=await assertCurrent(expected)
     // Retire ID rather than allow a deleted identity to reappear at revision 1.
     // Conversation pointers stay as explicit unavailable references, never
     // fall back to the previous manually entered host.
     check(await db.runAsync("UPDATE managed_ssh_hosts SET retired=1,revision=revision+1,identity='{}' WHERE id=? AND revision=? AND host_key_generation=? AND retired=0",current.id,current.revision,current.hostKeyGeneration))
     if(await read(current.id))throw Error('Managed Host removal not confirmed')
   },
   async binding(conversationId:string){
     const row=(await db.getAllAsync<{hostId:string;root:string;revision:number;hostKeyGeneration:number}>('SELECT host_id AS hostId,root,revision,host_key_generation AS hostKeyGeneration FROM conversation_managed_hosts WHERE conversation_id=?',conversationId))[0]
     if(!row)return null
     const host=await read(row.hostId)
     return {...row,host,stale:!host||host.revision!==row.revision||host.hostKeyGeneration!==row.hostKeyGeneration}
   },
   async bind(conversationId:string,expected:ManagedHostSnapshot,root:string){
     const current=await assertCurrent(expected)
     const {name:_,installationExpectation:__,...identity}=hostInput(current)
     const parsed=remoteHostConfigSchema.parse({...identity,root})
     check(await db.runAsync(`INSERT INTO conversation_managed_hosts(conversation_id,host_id,root,revision,host_key_generation)
       SELECT ?,id,?,revision,host_key_generation FROM managed_ssh_hosts WHERE id=? AND revision=? AND host_key_generation=? AND retired=0
       ON CONFLICT(conversation_id) DO UPDATE SET host_id=excluded.host_id,root=excluded.root,revision=excluded.revision,host_key_generation=excluded.host_key_generation`,conversationId,parsed.root,current.id,current.revision,current.hostKeyGeneration))
     const row=(await db.getAllAsync<{hostId:string;root:string;revision:number;hostKeyGeneration:number}>('SELECT host_id AS hostId,root,revision,host_key_generation AS hostKeyGeneration FROM conversation_managed_hosts WHERE conversation_id=?',conversationId))[0]
     if(row?.hostId!==current.id||row.root!==root||row.revision!==current.revision||row.hostKeyGeneration!==current.hostKeyGeneration)throw Error('Host binding readback differs')
     await assertCurrent(expected)
   },
   async unbind(conversationId:string){
     await db.runAsync('DELETE FROM conversation_managed_hosts WHERE conversation_id=?',conversationId)
     if((await db.getAllAsync('SELECT host_id FROM conversation_managed_hosts WHERE conversation_id=?',conversationId)).length)throw Error('Host binding removal not confirmed')
   }
 }
}
