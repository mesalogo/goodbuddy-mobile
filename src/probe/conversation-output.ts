import type {ChatSqlite} from './direct-chat-store'
import {toolTraceSchema,toolOutputReferenceSchema,type ToolOutputReference} from '../model/direct-tool-contract'

export const MAX_RETAINED_OUTPUT_BYTES=1024*1024
const MAX_PAGE=32768
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
export class OutputCursorError extends Error {}
export type OutputPage={handle:string;content:string;cursor:number;nextCursor:number;totalBytes:number;eof:boolean}
export type RetainedOutput={turnId:string;callId:string;handle:string;totalBytes:number}
type Owner={conversationId:string;turnId:string;callId:string;handle:string}
export function validateOutputPage(page:OutputPage,handle:string,cursor:number,total:number){
 const bytes=enc.encode(page.content)
 if(page.handle!==handle||page.cursor!==cursor||page.totalBytes!==total||page.nextCursor!==cursor+bytes.length||page.nextCursor>total||page.eof!==(page.nextCursor===total)||(!bytes.length&&cursor!==total)||bytes.length>MAX_PAGE||dec.decode(bytes)!==page.content)throw Error('Output page identity or UTF-8 bytes differ')
 return bytes
}
export function outputPrefix(bytes:Uint8Array,limit:number){
 let n=Math.min(bytes.length,limit)
 while(n>0&&n<bytes.length&&(bytes[n]!&192)===128)n--
 if(n===0&&bytes.length){n=1;while(n<bytes.length&&(bytes[n]!&192)===128)n++}
 return bytes.slice(0,n)
}
export async function openConversationOutputs(db:ChatSqlite){
 await db.execAsync(`
 CREATE TABLE IF NOT EXISTS conversation_tool_outputs(
   turn_id TEXT NOT NULL REFERENCES direct_chat_turns(id) ON DELETE CASCADE,
   call_id TEXT NOT NULL, handle TEXT NOT NULL, total_bytes INTEGER NOT NULL CHECK(total_bytes>0),
   state TEXT NOT NULL CHECK(state IN ('staging','ready')),
   PRIMARY KEY(turn_id,handle)
 );
 CREATE TABLE IF NOT EXISTS conversation_tool_output_pages(
   turn_id TEXT NOT NULL, handle TEXT NOT NULL, cursor INTEGER NOT NULL,
   next_cursor INTEGER NOT NULL CHECK(next_cursor>cursor), content TEXT NOT NULL,
   PRIMARY KEY(turn_id,handle,cursor),
   FOREIGN KEY(turn_id,handle) REFERENCES conversation_tool_outputs(turn_id,handle) ON DELETE CASCADE
 );
 `)
 // Only the single foreground store owner initializes; interrupted transfers
 // never become readable history. Ready outputs survive interrupted requests.
 await db.runAsync("DELETE FROM conversation_tool_outputs WHERE state='staging'")
 const one=(r:{changes:number})=>{if(r.changes!==1)throw Error('Output storage state changed')}
 const owned=(owner:Owner)=>[owner.conversationId,owner.turnId,owner.callId,owner.handle] as const
 const find=async(owner:Owner)=>(await db.getAllAsync<{totalBytes:number;state:string}>(`SELECT o.total_bytes AS totalBytes,o.state FROM conversation_tool_outputs o
 JOIN direct_chat_turns t ON t.id=o.turn_id WHERE t.conversation_id=? AND o.turn_id=? AND o.call_id=? AND o.handle=?`,...owned(owner)))[0]
 async function read(owner:Owner,cursor=0,limitBytes=MAX_PAGE):Promise<OutputPage>{
   if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isInteger(limitBytes)||limitBytes<1||limitBytes>MAX_PAGE)throw new OutputCursorError('Invalid output page range')
   const entry=await find(owner)
   if(!entry||entry.state!=='ready')throw Error('Retained output unavailable for this conversation and tool call')
   if(cursor>entry.totalBytes)throw new OutputCursorError('Invalid output cursor')
   let nextCursor=cursor,content=''
   if(cursor<entry.totalBytes){
     const page=(await db.getAllAsync<{cursor:number;nextCursor:number;content:string}>(`SELECT cursor,next_cursor AS nextCursor,content FROM conversation_tool_output_pages
       WHERE turn_id=? AND handle=? AND cursor<=? AND next_cursor>? ORDER BY cursor DESC LIMIT 1`,owner.turnId,owner.handle,cursor,cursor))[0]
     if(!page)throw Error('Retained output page missing')
     const bytes=enc.encode(page.content),offset=cursor-page.cursor
     if(bytes.length!==page.nextCursor-page.cursor||page.nextCursor>entry.totalBytes||offset<0||offset>=bytes.length||dec.decode(bytes)!==page.content)throw Error('Stored output page or cursor is invalid')
     if((bytes[offset]!&192)===128)throw new OutputCursorError('Invalid output cursor')
     const slice=outputPrefix(bytes.subarray(offset),limitBytes)
     nextCursor=cursor+slice.length;content=dec.decode(slice)
   }
   return {handle:owner.handle,content,cursor,nextCursor,totalBytes:entry.totalBytes,eof:nextCursor===entry.totalBytes}
 }
 async function capture(owner:Owner,reference:ToolOutputReference,source:(cursor:number)=>Promise<OutputPage>,signal:AbortSignal){
   const ref=toolOutputReferenceSchema.parse(reference)
   if(ref.handle!==owner.handle||ref.totalBytes<1||ref.totalBytes>MAX_RETAINED_OUTPUT_BYTES)throw Error('Output exceeds local retention budget')
   const turn=(await db.getAllAsync<{trace:string|null}>(`SELECT tool_trace AS trace FROM direct_chat_turns WHERE conversation_id=? AND id=? AND status='streaming'`,owner.conversationId,owner.turnId))[0]
   const activity=turn?.trace?toolTraceSchema.parse(JSON.parse(turn.trace)).activities.find(a=>a.callId===owner.callId):undefined
   if(activity?.state!=='completed'||!activity.outputReferences?.some(r=>r.handle===ref.handle&&r.totalBytes===ref.totalBytes))throw Error('Output is not owned by a committed tool result')
   if(signal.aborted)throw Error('Output transfer cancelled')
   // The turn owns the aggregate budget, including any staging rows. No
   // eviction of another conversation or automatic replay of the command.
   one(await db.runAsync(`INSERT INTO conversation_tool_outputs(turn_id,call_id,handle,total_bytes,state)
    SELECT ?,?,?,?,'staging' WHERE ?+(SELECT COALESCE(SUM(total_bytes),0) FROM conversation_tool_outputs WHERE turn_id=?)<=?`,owner.turnId,owner.callId,owner.handle,ref.totalBytes,ref.totalBytes,owner.turnId,MAX_RETAINED_OUTPUT_BYTES))
   try{
     let cursor=0,pages=0
     while(cursor<ref.totalBytes){
       if(signal.aborted||++pages>128)throw Error('Output transfer cancelled or page budget exceeded')
       const page=await source(cursor)
       validateOutputPage(page,ref.handle,cursor,ref.totalBytes)
       if(signal.aborted)throw Error('Output transfer cancelled')
       one(await db.runAsync('INSERT INTO conversation_tool_output_pages(turn_id,handle,cursor,next_cursor,content) VALUES(?,?,?,?,?)',owner.turnId,owner.handle,cursor,page.nextCursor,page.content))
       const actual=(await db.getAllAsync<{nextCursor:number;content:string}>('SELECT next_cursor AS nextCursor,content FROM conversation_tool_output_pages WHERE turn_id=? AND handle=? AND cursor=?',owner.turnId,owner.handle,cursor))[0]
       if(!actual||actual.nextCursor!==page.nextCursor||actual.content!==page.content)throw Error('Output storage readback differs')
       cursor=page.nextCursor
     }
     if(signal.aborted)throw Error('Output transfer cancelled')
     one(await db.runAsync("UPDATE conversation_tool_outputs SET state='ready' WHERE turn_id=? AND call_id=? AND handle=? AND state='staging'",owner.turnId,owner.callId,owner.handle))
     const actual=await find(owner)
     if(actual?.state!=='ready'||actual.totalBytes!==ref.totalBytes)throw Error('Output adoption not confirmed')
   }catch(error){
     await db.runAsync("DELETE FROM conversation_tool_outputs WHERE turn_id=? AND call_id=? AND handle=? AND state='staging'",owner.turnId,owner.callId,owner.handle).catch(()=>undefined)
     throw error
   }
 }
 async function remove(owner:Owner){
   // Keep the original trace. Deleting a retained copy never reruns or
   // changes the outcome of its tool call.
   const entry=await find(owner)
   if(!entry||entry.state!=='ready')throw Error('Retained output unavailable')
   one(await db.runAsync(`DELETE FROM conversation_tool_outputs WHERE turn_id=? AND call_id=? AND handle=? AND state='ready'
     AND EXISTS(SELECT 1 FROM direct_chat_turns WHERE id=? AND conversation_id=? AND status<>'streaming')`,owner.turnId,owner.callId,owner.handle,owner.turnId,owner.conversationId))
   if(await find(owner))throw Error('Output removal not confirmed')
   if((await db.getAllAsync<{n:number}>('SELECT COUNT(*) AS n FROM conversation_tool_output_pages WHERE turn_id=? AND handle=?',owner.turnId,owner.handle))[0]?.n!==0)throw Error('Output pages not released')
 }
 return {capture,read,remove,
   list:(conversationId:string)=>db.getAllAsync<RetainedOutput>(`SELECT o.turn_id AS turnId,o.call_id AS callId,o.handle,o.total_bytes AS totalBytes
      FROM conversation_tool_outputs o JOIN direct_chat_turns t ON t.id=o.turn_id WHERE t.conversation_id=? AND o.state='ready'`,conversationId)}
}
