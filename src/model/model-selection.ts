import {z} from 'zod'
import {ModelProfileProtocolError,type ModelProfiles} from './model-profiles.ts'
import type {ChatStore} from '../probe/direct-chat-store.ts'

// Direct-model subset of Desktop runtime-selection-contracts.ts (8a0bf1c).
// Mobile already owns opaque profile IDs, including legacy non-UUID IDs.
export const profileReferenceSchema=z.string().regex(/^[A-Za-z0-9-]{1,80}$/u)
export type ModelSource='global'|'project'|'conversation'
export type ModelLayers={global:string|null;project:string|null;conversation:string|null}
export type ModelChoice={profileId:string|null;source:ModelSource;ignored?:{layer:ModelSource;reason:'missing'|'incompatible'}}
export type ChoiceStatus='ok'|'missing'|'incompatible'|'unavailable'
/** Same descending model-layer precedence and structural fallback as Desktop.
 * An unavailable credential stays selected; it never falls back to another service.
 * Unlike Desktop, a Mobile structural fallback must be explicitly repaired before sending.
 */
export function resolveModelChoice(layers:ModelLayers,status:(id:string)=>ChoiceStatus):ModelChoice{
  let ignored:ModelChoice['ignored']
  for(const source of ['conversation','project','global'] as const){
    const id=layers[source]
    if(id===null)continue
    const state=profileReferenceSchema.safeParse(id).success?status(id):'incompatible'
    if(state==='ok'||state==='unavailable')return {profileId:id,source,...(ignored?{ignored}:{})}
    ignored??={layer:source,reason:state}
  }
  return {profileId:null,source:'global',...(ignored?{ignored}:{})}
}
export type ScopedConnection=Awaited<ReturnType<ModelProfiles['resolve']>>
export type ScopedSelection={layers:ModelLayers;projectId:string|null;choice:ModelChoice;status:'ready'|'unsaved'|'repair-required'|'unavailable';connection?:ScopedConnection}
export async function readScopedSelection(store:ChatStore,profiles:ModelProfiles,conversationId:string):Promise<ScopedSelection>{
  const [local,global,items]=await Promise.all([store.modelLayers(conversationId),profiles.selected(),profiles.list()])
  const layers={global,project:local.project,conversation:local.conversation}
  const active=new Set(items.map(x=>x.id)),incompatible=new Set<string>()
  for(let attempt=0;attempt<3;attempt++){
    const choice=resolveModelChoice(layers,id=>incompatible.has(id)?'incompatible':active.has(id)?'ok':'missing')
    const base={layers,projectId:local.projectId,choice}
    if(choice.ignored)return {...base,status:'repair-required'}
    if(choice.profileId===null)return {...base,status:'unsaved'}
    try{return {...base,status:'ready',connection:await profiles.resolve(choice.profileId)}}catch(error){
      if(error instanceof ModelProfileProtocolError){incompatible.add(choice.profileId);continue}
      return {...base,status:'unavailable'}
    }
  }
  throw new Error('Model selection resolution did not settle')
}
/** Compare the entire transient connection envelope, not only a visible origin.
 * No secret or fingerprint is persisted, shown, or logged. */
export function sameScopedSelection(a:ScopedSelection,b:ScopedSelection):boolean{
  return a.projectId===b.projectId&&a.status===b.status&&JSON.stringify(a.layers)===JSON.stringify(b.layers)&&JSON.stringify(a.choice)===JSON.stringify(b.choice)&&JSON.stringify(a.connection)===JSON.stringify(b.connection)
}

/** Same guard used by the composer and integration tests. */
export async function verifyScopedSelection(store:ChatStore,profiles:ModelProfiles,conversationId:string,preview:ScopedSelection){
  const fresh=await readScopedSelection(store,profiles,conversationId)
  if(!sameScopedSelection(preview,fresh))throw new Error('Model destination changed')
  if(fresh.status!=='ready'&&fresh.status!=='unsaved')throw new Error('Model selection requires repair')
  return fresh
}
