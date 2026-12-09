import type { ChatSqlite } from './direct-chat-store.ts'
import type { LocalMaterials } from './local-materials.ts'

export const MATTER_ENTRY_KINDS=['understanding','question','decision','action','result'] as const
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
    conversations:(matterId:string)=>db.getAllAsync<MatterConversation>(`SELECT c.id,c.title FROM local_matter_conversations l
      JOIN direct_chat_conversations c ON c.id=l.conversation_id WHERE l.matter_id=? ORDER BY c.created_at,c.rowid`,matterId),
    entries:(matterId:string)=>db.getAllAsync<MatterEntry>('SELECT '+entryColumns+' FROM local_matter_entries WHERE matter_id=? ORDER BY sequence',matterId),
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
