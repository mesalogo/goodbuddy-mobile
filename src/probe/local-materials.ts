import type { ChatSqlite } from './direct-chat-store.ts'

export const MAX_LOCAL_FILE_BYTES=8*1024*1024
export const LOCAL_PERSONAL_SPACE_ID='__goodbuddy_personal_space__'
export type Material={id:string;conversationId:string;name:string;mimeType:string;size:number;sha256:string;kind:'material'|'answer';sourceTurnId:string|null;createdAt:number;revisionSourceId?:string|null;revisionSourceSha256?:string|null}
export type MaterialRow=Material & {state:'staging'|'ready'|'deleting'}
export interface MaterialFiles {
  write(id:string,name:string,bytes:Uint8Array):Promise<void>
  read(id:string,name:string):Promise<Uint8Array>
  remove(id:string):Promise<void>
  digest(bytes:Uint8Array):Promise<string>
}
const columns='id,conversation_id AS conversationId,name,mime_type AS mimeType,size,sha256,kind,source_turn_id AS sourceTurnId,created_at AS createdAt,state,revision_source_id AS revisionSourceId,revision_source_sha256 AS revisionSourceSha256'
export const MAX_REVISION_BYTES=64000
export type RevisionDraft={sourceId:string;sourceSha256:string;sourceName:string;text:string}
const encoder=new TextEncoder()
function revisionText(row:MaterialRow,bytes:Uint8Array){
  if(!row.mimeType.startsWith('text/')||!bytes.length||bytes.length>MAX_REVISION_BYTES)throw new Error('Only bounded UTF-8 text can be revised')
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  if(!text.trim()||text.includes('\u0000'))throw new Error('Source is not readable text')
  if(!row.revisionSourceId)return text
  // Only database-marked revisions have an app-owned header. Imported text
  // resembling a provenance header is still ordinary, untrusted source text.
  const separator=text.indexOf('\n\n')
  if(separator<0)throw new Error('Revision provenance missing')
  const header=JSON.parse(text.slice(0,separator))
  if(header.method!=='user-revision'||header.sourceMaterialId!==row.revisionSourceId||
     header.sourceMaterialSha256!==row.revisionSourceSha256)throw new Error('Revision provenance mismatch')
  return text.slice(separator+2)
}
function validId(id:string){
  if(!/^[a-zA-Z0-9-]{1,80}$/u.test(id))throw new Error('Invalid local file ID')
}
export function safeFileName(name:string){
  const result=Array.from(name.replace(/[\\/\u0000-\u001f\u007f:*?"<>|]/gu,'_').trim().replace(/^\.+/u,'_')).slice(0,100).join('').trim()
  const encoder=new TextEncoder()
  let bounded=result
  while(encoder.encode(bounded).byteLength>180)bounded=Array.from(bounded).slice(0,-1).join('').trim()
  return bounded||'material'
}
function validMime(value:string){
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(value)&&value.length<=100?value:'application/octet-stream'
}
export async function openLocalMaterials(db:ChatSqlite,files:MaterialFiles){
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS local_materials(
      id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,name TEXT NOT NULL,mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,sha256 TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('material','answer')),
      source_turn_id TEXT,created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('staging','ready','deleting'))
    );
    CREATE INDEX IF NOT EXISTS local_material_conversation ON local_materials(conversation_id,created_at);
  `)
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS local_personal_materials(
      id TEXT PRIMARY KEY,name TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('material','answer')),
      created_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('staging','ready','deleting'))
    );
    CREATE INDEX IF NOT EXISTS local_personal_material_created ON local_personal_materials(created_at);
  `)
  // Upgrade existing stores without rewriting old material rows or files.
  const schema=await db.getAllAsync<{name:string}>('PRAGMA table_info(local_materials)')
  if(!schema.some(c=>c.name==='revision_source_id'))await db.execAsync('ALTER TABLE local_materials ADD COLUMN revision_source_id TEXT')
  if(!schema.some(c=>c.name==='revision_source_sha256'))await db.execAsync('ALTER TABLE local_materials ADD COLUMN revision_source_sha256 TEXT')
  const one=(r:{changes:number})=>{if(r.changes!==1)throw new Error('Local material state changed')}
  const find=async(conversationId:string,id:string)=>(await db.getAllAsync<MaterialRow>('SELECT '+columns+' FROM local_materials WHERE conversation_id=? AND id=?',conversationId,id))[0]
  const removePending=async(row:MaterialRow)=>{
    validId(row.id)
    await files.remove(row.id)
    one(await db.runAsync("DELETE FROM local_materials WHERE id=? AND conversation_id=? AND state<>'ready'",row.id,row.conversationId))
  }
  async function removePendingPersonal(row:MaterialRow){
    validId(row.id)
    await files.remove(row.id)
    one(await db.runAsync("DELETE FROM local_personal_materials WHERE id=? AND state<>'ready'",row.id))
  }
  // Only the single foreground owner opens this store, never during a mutation.
  for(const row of await db.getAllAsync<MaterialRow>("SELECT "+columns+" FROM local_materials WHERE state<>'ready'")){
    try{await removePending(row)}catch{/* Keep explicit pending cleanup record. */}
  }
  for(const row of await db.getAllAsync<MaterialRow>("SELECT id,? AS conversationId,name,mime_type AS mimeType,size,sha256,kind,NULL AS sourceTurnId,created_at AS createdAt,state,NULL AS revisionSourceId,NULL AS revisionSourceSha256 FROM local_personal_materials WHERE state<>'ready'",LOCAL_PERSONAL_SPACE_ID)){
    try{await removePendingPersonal(row)}catch{/* Keep explicit pending cleanup record. */}
  }
  async function verify(conversationId:string,id:string){
    const row=await find(conversationId,id)
    if(!row||row.state!=='ready')throw new Error('Local file is unavailable')
    const bytes=await files.read(row.id,row.name)
    if(bytes.byteLength!==row.size||await files.digest(bytes)!==row.sha256)throw new Error('Local file integrity check failed')
    return {row,bytes}
  }
  async function save(input:{id:string;conversationId:string;name:string;mimeType:string;bytes:Uint8Array;kind:'material'|'answer';sourceTurnId:string|null;revisionSourceId?:string;revisionSourceSha256?:string}){
    validId(input.id)
    if(input.bytes.byteLength>MAX_LOCAL_FILE_BYTES)throw new Error('Local file exceeds 8 MiB limit')
    const row:MaterialRow={id:input.id,conversationId:input.conversationId,name:safeFileName(input.name),mimeType:validMime(input.mimeType),size:input.bytes.byteLength,sha256:await files.digest(input.bytes),kind:input.kind,sourceTurnId:input.sourceTurnId,createdAt:Date.now(),state:'staging',revisionSourceId:input.revisionSourceId??null,revisionSourceSha256:input.revisionSourceSha256??null}
    one(await db.runAsync(`INSERT INTO local_materials(id,conversation_id,name,mime_type,size,sha256,kind,source_turn_id,created_at,state,revision_source_id,revision_source_sha256)
      SELECT ?,id,?,?,?,?,?,?,?,'staging',?,? FROM direct_chat_conversations WHERE id=?`,row.id,row.name,row.mimeType,row.size,row.sha256,row.kind,row.sourceTurnId,row.createdAt,row.revisionSourceId??null,row.revisionSourceSha256??null,row.conversationId))
    try{
      await files.write(row.id,row.name,input.bytes)
      const actual=await files.read(row.id,row.name)
      if(actual.byteLength!==row.size||await files.digest(actual)!==row.sha256)throw new Error('Local file readback mismatch')
    }catch{
      try{await removePending(row)}catch{/* Retry pending cleanup on reopen. */}
      throw new Error('Unable to save and verify local file')
    }
    one(await db.runAsync("UPDATE local_materials SET state='ready' WHERE id=? AND state='staging'",row.id))
    return {...row,state:'ready' as const}
  }
  async function savePersonal(input:{id:string;name:string;mimeType:string;bytes:Uint8Array;kind?:'material'|'answer'}){
    validId(input.id)
    if(input.bytes.byteLength>MAX_LOCAL_FILE_BYTES)throw new Error('Local file exceeds 8 MiB limit')
    const row={id:input.id,conversationId:LOCAL_PERSONAL_SPACE_ID,name:safeFileName(input.name),mimeType:validMime(input.mimeType),size:input.bytes.byteLength,sha256:await files.digest(input.bytes),kind:input.kind??'material' as const,sourceTurnId:null,createdAt:Date.now(),state:'staging' as const}
    one(await db.runAsync(`INSERT INTO local_personal_materials(id,name,mime_type,size,sha256,kind,created_at,state) VALUES(?,?,?,?,?,?,?,'staging')`,row.id,row.name,row.mimeType,row.size,row.sha256,row.kind,row.createdAt))
    try{
      await files.write(row.id,row.name,input.bytes)
      const actual=await files.read(row.id,row.name)
      if(actual.byteLength!==row.size||await files.digest(actual)!==row.sha256)throw new Error('Local file readback mismatch')
    }catch{
      try{await removePendingPersonal(row)}catch{/* Retry pending cleanup on reopen. */}
      throw new Error('Unable to save and verify local file')
    }
    one(await db.runAsync("UPDATE local_personal_materials SET state='ready' WHERE id=? AND state='staging'",row.id))
    return {...row,state:'ready' as const}
  }
  async function findPersonal(id:string){return (await db.getAllAsync<MaterialRow>('SELECT id,? AS conversationId,name,mime_type AS mimeType,size,sha256,kind,NULL AS sourceTurnId,created_at AS createdAt,state,NULL AS revisionSourceId,NULL AS revisionSourceSha256 FROM local_personal_materials WHERE id=?',LOCAL_PERSONAL_SPACE_ID,id))[0]}
  async function verifyPersonal(id:string){
    const row=await findPersonal(id)
    if(!row||row.state!=='ready')throw new Error('Local file is unavailable')
    const bytes=await files.read(row.id,row.name)
    if(bytes.byteLength!==row.size||await files.digest(bytes)!==row.sha256)throw new Error('Local file integrity check failed')
    return {row,bytes}
  }
  return {
    list:(conversationId:string)=>db.getAllAsync<MaterialRow>("SELECT "+columns+" FROM local_materials WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC",conversationId),
    importFile:(id:string,conversationId:string,name:string,mimeType:string,bytes:Uint8Array)=>save({id,conversationId,name,mimeType,bytes,kind:'material',sourceTurnId:null}),
    importPersonal:(id:string,name:string,mimeType:string,bytes:Uint8Array)=>savePersonal({id,name,mimeType,bytes}),
    listPersonal:()=>db.getAllAsync<MaterialRow>('SELECT id,? AS conversationId,name,mime_type AS mimeType,size,sha256,kind,NULL AS sourceTurnId,created_at AS createdAt,state,NULL AS revisionSourceId,NULL AS revisionSourceSha256 FROM local_personal_materials WHERE state=\'ready\' ORDER BY created_at DESC',LOCAL_PERSONAL_SPACE_ID),
    verifyPersonal,
    async removePersonal(id:string){
      const row=await findPersonal(id)
      if(!row)throw new Error('Local file does not exist')
      if(row.state==='ready')one(await db.runAsync("UPDATE local_personal_materials SET state='deleting' WHERE id=? AND state='ready'",id))
      await removePendingPersonal(row)
    },
    async saveAnswer(id:string,conversationId:string,turnId:string){
      const turn=(await db.getAllAsync<{answer:string}>("SELECT answer FROM direct_chat_turns WHERE conversation_id=? AND id=? AND status='complete'",conversationId,turnId))[0]
      if(!turn||!turn.answer.trim())throw new Error('No completed answer to save')
      return save({id,conversationId,name:'Answer-'+id+'.md',mimeType:'text/markdown',bytes:new TextEncoder().encode(turn.answer),kind:'answer',sourceTurnId:turnId})
    },
    verify,
    async prepareRevision(conversationId:string,id:string):Promise<RevisionDraft>{
      const {row,bytes}=await verify(conversationId,id)
      return {sourceId:row.id,sourceSha256:row.sha256,sourceName:row.name,text:revisionText(row,bytes)}
    },
    async saveRevision(input:{id:string;conversationId:string;sourceId:string;sourceSha256:string;text:string;reason:string}){
      const {row,bytes}=await verify(input.conversationId,input.sourceId)
      if(row.sha256!==input.sourceSha256)throw new Error('Source changed; reopen revision')
      const original=revisionText(row,bytes)
      const reason=input.reason.trim()
      if(!reason||encoder.encode(reason).length>1024||reason.includes('\u0000'))throw new Error('A bounded revision reason is required')
      if(!input.text.trim()||input.text.includes('\u0000')||input.text===original)throw new Error('Enter changed, readable text')
      const header=JSON.stringify({method:'user-revision',sourceMaterialId:row.id,sourceMaterialName:row.name,
        sourceMaterialSha256:row.sha256,sourceBytes:row.size,reason,revisedAt:new Date().toISOString()},null,2)+'\n\n'
      const output=encoder.encode(header+input.text)
      if(output.length>MAX_REVISION_BYTES)throw new Error('Revision including provenance exceeds 64000 bytes')
      return save({id:input.id,conversationId:input.conversationId,name:'Revision-'+input.id+'.txt',mimeType:'text/plain',
        bytes:output,kind:'material',sourceTurnId:null,revisionSourceId:row.id,revisionSourceSha256:row.sha256})
    },
    async revisionSource(conversationId:string,id:string){
      const child=await find(conversationId,id)
      if(!child||child.state!=='ready'||!child.revisionSourceId||!child.revisionSourceSha256)throw new Error('No saved revision relation')
      const verifiedChild=await verify(conversationId,id)
      revisionText(verifiedChild.row,verifiedChild.bytes)
      const source=await find(conversationId,child.revisionSourceId)
      if(!source||source.state!=='ready')return {status:'missing' as const}
      try{
        const verified=await verify(conversationId,source.id)
        if(verified.row.sha256!==child.revisionSourceSha256)return {status:'mismatch' as const}
        return {status:'verified' as const,...verified}
      }catch{return {status:'mismatch' as const}}
    },
    async remove(conversationId:string,id:string){
      const row=await find(conversationId,id)
      if(!row)throw new Error('Local file does not exist')
      if(row.state==='ready')one(await db.runAsync("UPDATE local_materials SET state='deleting' WHERE id=? AND conversation_id=? AND state='ready'",id,conversationId))
      await removePending(row)
    }
  }
}
export type LocalMaterials=Awaited<ReturnType<typeof openLocalMaterials>>
