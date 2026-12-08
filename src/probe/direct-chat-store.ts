import { buildRuntimeHistory, type HistorySourceMessage } from '../shared/portable/runtime-history.ts'
import { streamDirectChat, DirectChatError, type DirectChatRequest, type DirectChatEvent } from '../model/direct-chat.ts'

export type TurnStatus = 'streaming' | 'complete' | 'failed' | 'cancelled' | 'interrupted' | 'truncated' | 'filtered'
export type ChatTurn = { id: string; prompt: string; answer: string; reasoning: string; status: TurnStatus; error: string | null }
type SqlValue = string | number | null
/** Narrow SQLite port. Expo and the disk-backed host test use the same SQL. */
export interface ChatSqlite {
  execAsync(sql: string): Promise<void>
  runAsync(sql: string, ...params: SqlValue[]): Promise<{changes: number}>
  getAllAsync<T>(sql: string, ...params: SqlValue[]): Promise<T[]>
}

export async function openChatStore(db: ChatSqlite) {
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS direct_chat_turns (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      reasoning TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('streaming','complete','failed','cancelled','interrupted','truncated','filtered')),
      error TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS direct_chat_one_active
      ON direct_chat_turns(conversation_id) WHERE status = 'streaming';
  `)
  const requireChange = (result: {changes:number}) => {
    if(result.changes !== 1) throw new Error('Chat turn is absent or no longer active')
  }
  return {
    list: (conversationId: string) => db.getAllAsync<ChatTurn>(
      'SELECT id,prompt,answer,reasoning,status,error FROM direct_chat_turns WHERE conversation_id = ? ORDER BY sequence', conversationId),
    async recover(conversationId:string) {
      // Only the owning foreground session calls this on startup, not during a run.
      await db.runAsync("UPDATE direct_chat_turns SET status = 'interrupted', error = 'Foreground session ended before completion' WHERE conversation_id = ? AND status = 'streaming'",conversationId)
    },
    async begin(conversationId:string,id:string,prompt:string) {
      requireChange(await db.runAsync("INSERT INTO direct_chat_turns(id,conversation_id,prompt,status) VALUES(?,?,?,'streaming')",id,conversationId,prompt))
    },
    async append(conversationId:string,id:string,event:Extract<DirectChatEvent,{type:'text'|'reasoning'}>) {
      const field=event.type==='text'?'answer':'reasoning'
      requireChange(await db.runAsync(`UPDATE direct_chat_turns SET ${field} = ${field} || ? WHERE conversation_id = ? AND id = ? AND status = 'streaming'`,event.delta,conversationId,id))
    },
    async finish(conversationId:string,id:string,status:Exclude<TurnStatus,'streaming'>,error:string|null=null) {
      requireChange(await db.runAsync("UPDATE direct_chat_turns SET status = ?, error = ? WHERE conversation_id = ? AND id = ? AND status = 'streaming'",status,error,conversationId,id))
    }
  }
}
export type ChatStore = Awaited<ReturnType<typeof openChatStore>>

export function turnHistory(turns: readonly ChatTurn[]) {
  const messages: HistorySourceMessage[] = []
  for(const turn of turns) {
    messages.push({id:turn.id+':user',role:'user',content:turn.prompt,state:'complete'})
    messages.push({
      id:turn.id+':assistant',role:'assistant',content:turn.answer,
      state:turn.status==='complete'?'complete':turn.status==='streaming'?'streaming':'error',
      terminalStatus:turn.status==='cancelled'?'cancelled':turn.status==='complete'||turn.status==='streaming'?undefined:'failed'
    })
  }
  return buildRuntimeHistory(messages)
}

/** Foreground execution. Each visible delta follows a successful SQLite write. */
export async function runStoredChat(input:{
  store:ChatStore; conversationId:string; id:string; prompt:string;
  connection:Omit<DirectChatRequest,'messages'>; fetcher?:typeof fetch;
  onCommitted?: (turns:ChatTurn[])=>void
}):Promise<ChatTurn[]> {
  const {store,conversationId,id,connection,fetcher,onCommitted}=input
  const prompt=input.prompt.trim()
  if(!prompt) throw new Error('Prompt is required')
  const prior=await store.list(conversationId)
  if(prior.some(t=>t.status==='streaming')) throw new Error('Conversation already has an active request')
  await store.begin(conversationId,id,prompt)
  const refresh=async()=>{const rows=await store.list(conversationId);onCommitted?.(rows);return rows}
  let status:Exclude<TurnStatus,'streaming'>='failed'
  let failure:string|null='Model stream ended without terminal evidence'
  try {
    await refresh()
    for await(const event of streamDirectChat({...connection,messages:[...turnHistory(prior),{role:'user',content:prompt}]},fetcher)) {
      if(event.type==='finish') {
        status=event.reason==='stop'?'complete':event.reason==='length'?'truncated':'filtered'
        failure=null
      } else {
        await store.append(conversationId,id,event)
        await refresh()
      }
    }
  } catch(error) {
    status=error instanceof DirectChatError && error.code==='cancelled'?'cancelled':
      error instanceof DirectChatError && error.code==='interrupted'?'interrupted':'failed'
    failure=error instanceof DirectChatError?error.message:'Chat execution or local write failed'
  }
  await store.finish(conversationId,id,status,failure)
  return refresh()
}
