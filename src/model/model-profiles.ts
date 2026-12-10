import { z } from 'zod'
import type { ChatSqlite } from '../probe/direct-chat-store.ts'
import type { DirectChatRequest } from './direct-chat.ts'
import {modelRequestHeadersSchema,modelRequestBodySchema} from './model-request-customization.ts'
import {checkedCustomization} from './request-customization.ts'
import {supportedTextProtocolSchema,checkedProtocolSettings,contextWindowTokensSchema} from './model-protocol.ts'

export class ModelProfileProtocolError extends Error {}

type Connection = Omit<DirectChatRequest,'messages'|'signal'|'allowInsecureHttp'>
type Profile = {id:string; name:string}
type ProfileRow = Profile & {state:'staging'|'active'|'deleting'}
export interface ProfileSecrets {
  get(key:string):Promise<string|null>
  set(key:string,value:string):Promise<void>
  remove(key:string):Promise<void>
}

const connectionSchema=z.object({
  baseUrl:z.string().trim().min(1),
  model:z.string().trim().min(1).max(256),
  authentication:z.enum(['none','api-key']),
  apiKey:z.string().min(1).optional(),
  protocol:supportedTextProtocolSchema.optional(),
  supportsImageInput:z.boolean().optional(),
  maximumOutputTokens:z.number().int().positive().optional(),
  requestUsage:z.boolean().optional(),
  contextWindowTokens:contextWindowTokensSchema.optional(),
  customHeaders:modelRequestHeadersSchema.optional(),
  customBody:modelRequestBodySchema.optional()
}).strict()

function connection(value:unknown):Connection {
  // Do not expose Zod input, URL or native error text; all may contain credentials.
  const parsed=connectionSchema.safeParse(value)
  if(!parsed.success) throw new Error('Invalid model connection')
  const c=parsed.data
  let url:URL
  try{url=new URL(c.baseUrl)}catch{throw new Error('Invalid model API base URL')}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hash)
    throw new Error('Use an HTTP(S) API URL without embedded user credentials or fragment')
  if(c.authentication==='api-key'){
    if(url.protocol!=='https:'||!c.apiKey?.trim()||/[\r\n]/u.test(c.apiKey))
      throw new Error('A valid API key and HTTPS are required')
  }else if(c.apiKey!==undefined||(url.protocol==='http:'&&url.search)){
    throw new Error('No credentials or query parameters over unauthenticated HTTP')
  }
  checkedProtocolSettings(c)
  checkedCustomization(c,url.protocol)
  return c
}

// Keep the original connection bound; customization has its own upstream limits.
// Worst-case JSON for 64 Latin-1/escaped header values plus a 64 KiB body fits
// below this envelope limit. SecureStore remains the only payload owner.
function serializedConnection(value:unknown):string {
  const c=connection(value)
  const {customHeaders,customBody,...base}=c
  const bytes=(s:string)=>new TextEncoder().encode(s).byteLength
  if(bytes(JSON.stringify(base))>1800)throw new Error('Base model configuration exceeds secure storage size limit')
  const serialized=JSON.stringify(c)
  if(bytes(serialized)>1024*1024)throw new Error('Model configuration exceeds secure storage size limit')
  return serialized
}

const secretKey=(id:string)=>{
  if(!/^[A-Za-z0-9-]{1,80}$/u.test(id))throw new Error('Invalid model profile ID')
  return 'model-profile.'+id
}

/**
 * SQLite owns the profile list and lifecycle; device secure storage owns the
 * complete connection envelope (including URL query strings).
 * Reserve -> write -> read back -> activate. Pending rows never permit calls.
 * Delete -> erase -> read back -> forget. Interrupted cleanup is retried on open.
 */
export async function openModelProfiles(db:ChatSqlite,secrets:ProfileSecrets){
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS model_profiles(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('staging','active','deleting'))
    );
    CREATE TABLE IF NOT EXISTS model_profile_selection(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      profile_id TEXT NOT NULL
    );
  `)
  const one=(r:{changes:number})=>{if(r.changes!==1)throw new Error('Model profile state changed')}
  const find=async(id:string)=>(await db.getAllAsync<ProfileRow>('SELECT id,name,state FROM model_profiles WHERE id=?',id))[0]
  const active=async(id:string)=>{
    const row=await find(id)
    if(row?.state!=='active')throw new Error('Saved model profile is unavailable')
    return row
  }
  const read=async(id:string)=>{
    let value:string|null
    try{value=await secrets.get(secretKey(id))}catch{throw new Error('Secure model configuration is unavailable')}
    if(value===null)throw new Error('Secure model configuration is missing; remove and recreate this profile')
    let parsed:unknown
    try{parsed=JSON.parse(value)}catch{throw new Error('Secure model configuration is invalid')}
    if(parsed!==null&&typeof parsed==='object'&&'protocol' in parsed&&parsed.protocol!==undefined&&!supportedTextProtocolSchema.safeParse(parsed.protocol).success)
      throw new ModelProfileProtocolError('Saved model protocol is incompatible')
    try{return connection(parsed)}catch{throw new Error('Secure model configuration is invalid')}
  }
  const erase=async(id:string)=>{
    try{
      await secrets.remove(secretKey(id))
      if(await secrets.get(secretKey(id))!==null)throw new Error('not erased')
    }catch{throw new Error('Secure profile removal is pending; retry after unlocking the device')}
    await db.runAsync('DELETE FROM model_profile_selection WHERE profile_id=?',id)
    one(await db.runAsync("DELETE FROM model_profiles WHERE id=? AND state IN ('staging','deleting')",id))
  }
  // Single foreground owner. Do not invoke recovery during profile mutation.
  for(const row of await db.getAllAsync<ProfileRow>("SELECT id,name,state FROM model_profiles WHERE state <> 'active'")){
    try{await erase(row.id)}catch{/* Keep non-callable pending row for future retry. */}
  }
  async function replace(id:string,value:unknown){
    const serialized=serializedConnection(value),key=secretKey(id)
    // Same single-item replacement and exact readback contract as request fields.
    try{await secrets.set(key,serialized)}catch{/* verify actual stored state */}
    try{if(await secrets.get(key)===serialized)return}catch{/* unknown outcome */}
    throw new Error('Model configuration update not confirmed; reopen and inspect before retrying')
  }
  return {
    list:()=>db.getAllAsync<Profile>('SELECT id,name FROM model_profiles WHERE state=\'active\' ORDER BY rowid DESC'),
    pending:()=>db.getAllAsync<Profile>("SELECT id,name FROM model_profiles WHERE state <> 'active' ORDER BY rowid DESC"),
    async selected(){
      return (await db.getAllAsync<{id:string}>('SELECT profile_id AS id FROM model_profile_selection WHERE singleton=1'))[0]?.id??null
    },
    async select(id:string|null){
      if(id===null){await db.runAsync('DELETE FROM model_profile_selection WHERE singleton=1');return}
      await active(id)
      // Refuse a missing or invalid secure envelope; never fall back to anonymous.
      await read(id)
      one(await db.runAsync(`INSERT INTO model_profile_selection(singleton,profile_id) VALUES(1,?)
        ON CONFLICT(singleton) DO UPDATE SET profile_id=excluded.profile_id`,id))
    },
    async resolve(id:string):Promise<Connection>{
      await active(id)
      return read(id)
    },
    async create(id:string,name:string,value:unknown){
      const key=secretKey(id)
      const title=name.trim()
      if(!title||title.length>80)throw new Error('Profile name must be 1–80 characters')
      const serialized=serializedConnection(value)
      one(await db.runAsync("INSERT INTO model_profiles(id,name,state) VALUES(?,?,'staging')",id,title))
      try{
        await secrets.set(key,serialized)
        if(await secrets.get(key)!==serialized)throw new Error('readback mismatch')
      }catch{
        try{await erase(id)}catch{/* durable pending cleanup */}
        throw new Error('Unable to securely save model profile')
      }
      // If SQLite activation fails, the staging row survives for cleanup.
      one(await db.runAsync("UPDATE model_profiles SET state='active' WHERE id=? AND state='staging'",id))
    },
    async updateCustomization(id:string,fields:unknown){
      await active(id)
      const previous=await read(id)
      const parsed=z.object({customHeaders:modelRequestHeadersSchema,customBody:modelRequestBodySchema}).strict().safeParse(fields)
      if(!parsed.success)throw new Error('Invalid custom request fields')
      await replace(id,{...previous,...parsed.data})
    },
    async updateUsageReporting(id:string,enabled:boolean){
      await active(id)
      const previous=await read(id)
      if(typeof enabled!=='boolean'||(previous.protocol??'openai-chat-completions')!=='openai-chat-completions')throw new Error('Usage reporting requires a Chat Completions profile')
      await replace(id,{...previous,requestUsage:enabled})
    },
    async updateContextWindow(id:string,tokens:number|null){
      await active(id)
      const previous=await read(id)
      const {contextWindowTokens:_,...rest}=previous
      await replace(id,tokens===null?rest:{...rest,contextWindowTokens:contextWindowTokensSchema.parse(tokens)})
    },
    async remove(id:string){
      const row=await find(id)
      if(!row)throw new Error('Model profile does not exist')
      if(row.state==='active')one(await db.runAsync("UPDATE model_profiles SET state='deleting' WHERE id=? AND state='active'",id))
      await erase(id)
    }
  }
}
export type ModelProfiles=Awaited<ReturnType<typeof openModelProfiles>>
