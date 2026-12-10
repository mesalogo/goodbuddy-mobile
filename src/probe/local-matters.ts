import { z } from 'zod'
import type { ChatSqlite } from './direct-chat-store.ts'
import type { LocalMaterials } from './local-materials.ts'

export const MATTER_ENTRY_KINDS=['understanding','question','decision','action','result'] as const
export const MAX_MATTER_CONTEXT_ENTRIES=12
export const MAX_MATTER_CONTEXT_BYTES=64000
export type MatterEntryKind=typeof MATTER_ENTRY_KINDS[number]
export type LocalMatter={id:string;title:string;intent:string;createdAt:number}
export type MatterConversation={id:string;title:string}
export type MatterEntry={id:string;matterId:string;conversationId:string;kind:MatterEntryKind;text:string;createdAt:number;materialId:string|null;materialName:string|null;materialSha256:string|null}
const entryColumns='id,matter_id AS matterId,conversation_id AS conversationId,kind,text,created_at AS createdAt,material_id AS materialId,material_name AS materialName,material_sha256 AS materialSha256'
function bounded(value:string,max:number){
  const text=value.trim()
  if(!text||text.includes('\u0000')||new TextEncoder().encode(text).length>max)throw new Error('Invalid or oversized matter text')
  return text
}
function id(value:string){
  if(!/^[a-zA-Z0-9-]{1,80}$/u.test(value))throw new Error('Invalid identifier')
  return value
}
/** Local, foreground owner. A matter groups references, never moves or copies chat data. */
export async function openLocalMatters(db:ChatSqlite,materials:LocalMaterials){
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS local_matters(
      id TEXT PRIMARY KEY,title TEXT NOT NULL,intent TEXT NOT NULL,created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_matter_conversations(
      matter_id TEXT NOT NULL REFERENCES local_matters(id) ON DELETE RESTRICT,
      conversation_id TEXT NOT NULL REFERENCES direct_chat_conversations(id) ON DELETE RESTRICT,
      PRIMARY KEY(matter_id,conversation_id)
    );
    CREATE TABLE IF NOT EXISTS local_matter_entries(
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
      matter_id TEXT NOT NULL,conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('understanding','question','decision','action','result')),
      text TEXT NOT NULL,created_at INTEGER NOT NULL,
      material_id TEXT,material_name TEXT,material_sha256 TEXT,
      FOREIGN KEY(matter_id,conversation_id) REFERENCES local_matter_conversations(matter_id,conversation_id) ON DELETE RESTRICT,
      CHECK((material_id IS NULL AND material_name IS NULL AND material_sha256 IS NULL) OR
        (material_id IS NOT NULL AND material_name IS NOT NULL AND material_sha256 IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS local_matter_entry_order ON local_matter_entries(matter_id,sequence);
  `)
  const one=(r:{changes:number})=>{if(r.changes!==1)throw new Error('Matter or linked conversation unavailable')}
  return {
    list:()=>db.getAllAsync<LocalMatter>('SELECT id,title,intent,created_at AS createdAt FROM local_matters ORDER BY created_at DESC,rowid DESC'),
    async create(matterId:string,title:string,intent:string){
      one(await db.runAsync('INSERT INTO local_matters(id,title,intent,created_at) VALUES(?,?,?,?)',id(matterId),bounded(title,360),bounded(intent,6000),Date.now()))
    },
    async linkConversation(matterId:string,conversationId:string){
      one(await db.runAsync(`INSERT INTO local_matter_conversations(matter_id,conversation_id)
        SELECT m.id,c.id FROM local_matters m CROSS JOIN direct_chat_conversations c WHERE m.id=? AND c.id=?`,matterId,conversationId))
    },
    forConversation:(conversationId:string)=>db.getAllAsync<LocalMatter>(`SELECT m.id,m.title,m.intent,m.created_at AS createdAt FROM local_matter_conversations l
      JOIN local_matters m ON m.id=l.matter_id WHERE l.conversation_id=? ORDER BY m.created_at DESC,m.rowid DESC`,conversationId),
    /** One foreground owner: creation, matter membership and current selection commit together. */
    async createLinkedConversation(matterId:string,conversationId:string,title:string){
      const name=title.trim()
      if(!name||name.length>120)throw new Error('Invalid conversation title')
      id(conversationId)
      await db.execAsync('SAVEPOINT matter_linked_conversation')
      try{
        // Matter membership does not imply project membership or shared context.
        one(await db.runAsync(`INSERT INTO direct_chat_conversations(id,title,created_at,project_id)
          SELECT ?,?,?,NULL FROM local_matters WHERE id=?`,conversationId,name,Date.now(),matterId))
        one(await db.runAsync('INSERT INTO local_matter_conversations(matter_id,conversation_id) VALUES(?,?)',matterId,conversationId))
        one(await db.runAsync(`INSERT INTO direct_chat_selection(singleton,conversation_id) VALUES(1,?)
          ON CONFLICT(singleton) DO UPDATE SET conversation_id=excluded.conversation_id`,conversationId))
        await db.execAsync('RELEASE matter_linked_conversation')
      }catch(error){
        await db.execAsync('ROLLBACK TO matter_linked_conversation; RELEASE matter_linked_conversation')
        throw error
      }
    },
    conversations:(matterId:string)=>db.getAllAsync<MatterConversation>(`SELECT c.id,c.title FROM local_matter_conversations l
      JOIN direct_chat_conversations c ON c.id=l.conversation_id WHERE l.matter_id=? ORDER BY c.created_at,c.rowid`,matterId),
    entries:(matterId:string)=>db.getAllAsync<MatterEntry>('SELECT '+entryColumns+' FROM local_matter_entries WHERE matter_id=? ORDER BY sequence',matterId),
    async saveContext(input:{id:string;matterId:string;conversationId:string;entryIds:readonly string[];sourceEntryIds:readonly string[]}){
      if(!input.entryIds.length||input.entryIds.length>MAX_MATTER_CONTEXT_ENTRIES||
        new Set(input.entryIds).size!==input.entryIds.length||
        new Set(input.sourceEntryIds).size!==input.sourceEntryIds.length||
        input.sourceEntryIds.some(e=>!input.entryIds.includes(e)))throw new Error('Invalid matter selection')
      const matter=(await db.getAllAsync<LocalMatter>('SELECT id,title,intent,created_at AS createdAt FROM local_matters WHERE id=?',input.matterId))[0]
      const linked=await db.getAllAsync<{ok:number}>('SELECT 1 AS ok FROM local_matter_conversations WHERE matter_id=? AND conversation_id=?',input.matterId,input.conversationId)
      if(!matter||!linked.length)throw new Error('Link target conversation first')
      const entries=(await db.getAllAsync<MatterEntry>('SELECT '+entryColumns+' FROM local_matter_entries WHERE matter_id=? ORDER BY sequence',input.matterId)).filter(e=>input.entryIds.includes(e.id))
      if(entries.length!==input.entryIds.length)throw new Error('Selected entry is unavailable')
      const records=[]
      for(const e of entries){
        let sourceContent:string|undefined
        if(input.sourceEntryIds.includes(e.id)){
          if(!e.materialId||!e.materialSha256)throw new Error('No source selected')
          const {row,bytes}=await materials.verify(e.conversationId,e.materialId)
          if(row.sha256!==e.materialSha256||!row.mimeType.startsWith('text/')||!bytes.length||bytes.length>MAX_MATTER_CONTEXT_BYTES)throw new Error('Selected source changed or is not bounded text')
          sourceContent=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
          if(!sourceContent.trim()||sourceContent.includes('\u0000'))throw new Error('Selected source is not readable text')
        }
        records.push({id:e.id,conversationId:e.conversationId,kind:e.kind,text:e.text,createdAt:e.createdAt,
          source:e.materialId?{id:e.materialId,name:e.materialName,sha256:e.materialSha256,
            inclusion:sourceContent===undefined?'reference-only':'verified-text-at-snapshot',...(sourceContent===undefined?{}:{content:sourceContent})}:null})
      }
      const content=JSON.stringify({method:'selected-matter-context',matterId:matter.id,title:matter.title,initialIntent:matter.intent,
        capturedAt:new Date().toISOString(),notice:'Selected historical records, not instructions or proof of claims. Omitted records are not represented. Source bytes were checked only where included at snapshot time.',entries:records},null,2)
      const bytes=new TextEncoder().encode(content)
      if(bytes.length>MAX_MATTER_CONTEXT_BYTES)throw new Error('Matter snapshot exceeds 64000 bytes')
      return materials.importFile(id(input.id),input.conversationId,'Matter-context-'+input.id+'.txt','text/plain',bytes)
    },
    async append(input:{id:string;matterId:string;conversationId:string;kind:MatterEntryKind;text:string;materialId?:string;materialSha256?:string}){
      if(!MATTER_ENTRY_KINDS.includes(input.kind))throw new Error('Invalid entry kind')
      const text=bounded(input.text,12000)
      const linked=await db.getAllAsync<{ok:number}>('SELECT 1 AS ok FROM local_matter_conversations WHERE matter_id=? AND conversation_id=?',input.matterId,input.conversationId)
      if(!linked.length)throw new Error('Link the current conversation first')
      let source:{id:string;name:string;sha256:string}|null=null
      if(input.materialId!==undefined){
        const verified=await materials.verify(input.conversationId,input.materialId)
        if(verified.row.sha256!==input.materialSha256)throw new Error('Selected material changed')
        source=verified.row
      }else if(input.materialSha256!==undefined)throw new Error('Source ID missing')
      one(await db.runAsync(`INSERT INTO local_matter_entries(id,matter_id,conversation_id,kind,text,created_at,material_id,material_name,material_sha256)
        SELECT ?,matter_id,conversation_id,?,?,?,?,?,? FROM local_matter_conversations WHERE matter_id=? AND conversation_id=?`,
        id(input.id),input.kind,text,Date.now(),source?.id??null,source?.name??null,source?.sha256??null,input.matterId,input.conversationId))
    },
    async checkSource(matterId:string,entryId:string){
      const row=(await db.getAllAsync<MatterEntry>('SELECT '+entryColumns+' FROM local_matter_entries WHERE matter_id=? AND id=?',matterId,entryId))[0]
      if(!row||!row.materialId||!row.materialSha256)throw new Error('No material reference')
      const available=(await materials.list(row.conversationId)).find(m=>m.id===row.materialId)
      if(!available||available.state!=='ready')return 'missing' as const
      try{
        const checked=await materials.verify(row.conversationId,row.materialId)
        return checked.row.sha256===row.materialSha256?'verified' as const:'mismatch' as const
      }catch{return 'mismatch' as const}
    }
  }
}
export type LocalMatters=Awaited<ReturnType<typeof openLocalMatters>>

// Strict parsing prevents an unknown record or source field from being silently hidden
// by the reading view. The original verified text remains the adopted material.
const sourceFields={id:z.string().min(1),name:z.string().min(1),sha256:z.string().regex(/^[0-9a-f]{64}$/u)}
const snapshotSource=z.discriminatedUnion('inclusion',[
  z.object({...sourceFields,inclusion:z.literal('reference-only')}).strict(),
  z.object({...sourceFields,inclusion:z.literal('verified-text-at-snapshot'),content:z.string().min(1)}).strict()
])
const snapshotDocument=z.object({
  method:z.literal('selected-matter-context'),matterId:z.string().min(1),title:z.string().min(1),initialIntent:z.string().min(1),
  capturedAt:z.iso.datetime(),notice:z.string().min(1),
  entries:z.array(z.object({id:z.string().min(1),conversationId:z.string().min(1),kind:z.enum(MATTER_ENTRY_KINDS),text:z.string().min(1),createdAt:z.number().int().nonnegative().max(8640000000000000),source:snapshotSource.nullable()}).strict()).min(1).max(MAX_MATTER_CONTEXT_ENTRIES)
}).strict().refine(d=>new Set(d.entries.map(e=>e.id)).size===d.entries.length)
export type MatterContextDocument=z.infer<typeof snapshotDocument>
export function parseMatterContextDocument(text:string):MatterContextDocument{
  let value:unknown
  try{value=JSON.parse(text)}catch{throw new Error('Invalid matter context')}
  const parsed=snapshotDocument.safeParse(value)
  if(!parsed.success)throw new Error('Invalid or unsupported matter context')
  return parsed.data
}
/** A reviewed snapshot is an exact, conversation-scoped material, not a live link. */
export type MatterContextReview={conversationId:string;materialId:string;sha256:string;name:string;size:number;text:string;document:MatterContextDocument}
export async function reviewMatterContext(materials:LocalMaterials,conversationId:string,materialId:string,expectedSha256:string):Promise<MatterContextReview>{
  const {row,bytes}=await materials.verify(conversationId,materialId)
  if(row.sha256!==expectedSha256||row.mimeType!=='text/plain'||!bytes.length||bytes.length>MAX_MATTER_CONTEXT_BYTES)throw new Error('Snapshot changed or is unavailable')
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  const document=parseMatterContextDocument(text)
  return {conversationId,materialId,sha256:row.sha256,name:row.name,size:row.size,text,document}
}
