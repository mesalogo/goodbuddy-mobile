import {z} from 'zod'
import type {SupportedTextProtocol} from './model-protocol.ts'

// Numeric subset of Desktop model-runtime.ts getUsageUpdate/applyUsageUpdate.
// A cumulative provider snapshot, not a delta and not a billing receipt.
// Missing fields remain absent rather than becoming invented zero counts.
const count=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const modelUsageSchema=z.object({
  inputTokens:count.optional(),outputTokens:count.optional(),
  cacheReadTokens:count.optional(),cacheWriteTokens:count.optional(),
  reportedTotalTokens:count.optional()
}).strict()
export type ModelUsage=z.infer<typeof modelUsageSchema>
const fields=['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','reportedTotalTokens'] as const
const record=(v:unknown):Record<string,unknown>|undefined=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined
export function usageUpdate(value:unknown,protocol:SupportedTextProtocol):ModelUsage{
  const event=record(value)
  if(!event)return {}
  const anthropic=protocol==='anthropic-messages'
  // Only recognized usage-bearing frames. Do not treat arbitrary error fields as receipts.
  const meta=anthropic&&event.type==='message_start'?record(event.message):
    protocol==='openai-responses'&&['response.completed','response.incomplete'].includes(String(event.type))?record(event.response):
    anthropic&&event.type==='message_delta'||protocol==='openai-chat-completions'?event:undefined
  const u=record(meta?.usage)
  if(!u)return {}
  const details=record(u.prompt_tokens_details??u.input_tokens_details)
  const candidates={
    inputTokens:anthropic?u.input_tokens:u.prompt_tokens??u.input_tokens,
    outputTokens:anthropic?u.output_tokens:u.completion_tokens??u.output_tokens,
    cacheReadTokens:anthropic?u.cache_read_input_tokens:u.cache_read_tokens??details?.cached_tokens,
    cacheWriteTokens:anthropic?u.cache_creation_input_tokens:u.cache_write_tokens,
    reportedTotalTokens:u.total_tokens
  }
  const update:ModelUsage={}
  for(const key of fields){const n=count.safeParse(candidates[key]);if(n.success)update[key]=n.data}
  return update
}
export function mergeUsage(previous:ModelUsage,update:ModelUsage):ModelUsage{
  return {...previous,...modelUsageSchema.parse(update)}
}
export function usageLabel(usage:ModelUsage):string{
  return fields.filter(k=>usage[k]!==undefined).map(k=>({inputTokens:'input',outputTokens:'output',cacheReadTokens:'cache read',cacheWriteTokens:'cache write',reportedTotalTokens:'reported total'}[k])+': '+usage[k]).join(' · ')
}

// Desktop getReportedContextTokens: Anthropic cache counts are additional
// input, OpenAI cached input is already included. A partial snapshot without
// a total is insufficient for a completed-context metric on Mobile.
export function reportedContextTokens(protocol:SupportedTextProtocol,usage:ModelUsage|undefined):number|undefined{
  if(!usage)return undefined
  if(usage.inputTokens!==undefined&&usage.outputTokens!==undefined){
    const total=usage.inputTokens+usage.outputTokens+(protocol==='anthropic-messages'?(usage.cacheReadTokens??0)+(usage.cacheWriteTokens??0):0)
    if(Number.isSafeInteger(total)&&total>0)return total
  }
  return usage.reportedTotalTokens
}
