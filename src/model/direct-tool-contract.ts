import {z} from 'zod'
import {modelDiagnosticSchema} from './model-diagnostics.ts'
import {modelUsageSchema} from './model-usage.ts'

// One explicitly scoped read capability. Desktop tool name and argument contract,
// not a second runtime or a shell/file-system permission.
export const workspaceReadTextTool={
  type:'function' as const,
  function:{name:'workspace_read_text',description:'Read a selected UTF-8 file in the current read-only workspace. Use offset and limit for line pages, or offsetBytes to continue raw byte pages including long lines. Only paths in the current request manifest are available.',
    parameters:{type:'object',properties:{path:{type:'string',description:'Relative workspace path from the request manifest'},offset:{type:'integer',minimum:1,default:1},limit:{type:'integer',minimum:1,default:200},offsetBytes:{type:'integer',minimum:0}},required:['path'],additionalProperties:false}}
}
export const readTextInputSchema=z.object({
  path:z.string().min(1).max(512).refine(v=>!v.startsWith('/')&&!v.includes('\\')&&!v.includes('\0')&&v.split('/').every(p=>p!==''&&p!=='.'&&p!=='..')),
  offset:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(1),
  limit:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(200),
  offsetBytes:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
}).strict()
export const maxToolCalls=4
export const maxRemoteToolCalls=12
export type DirectToolDefinition={type:'function';function:{name:string;description:string;parameters:Record<string,unknown>}}
export const directToolDefinitionSchema=z.object({type:z.literal('function'),function:z.object({name:z.enum(['workspace_read_text','workspace_rg','workspace_apply_patch','process_execute','output_read','subagent_delegate']),description:z.string().max(4000),parameters:z.record(z.string(),z.unknown())}).strict()}).strict()
export type DirectToolScope={definitions:readonly DirectToolDefinition[];maxCalls:number}
export const toolOutputReferenceSchema=z.object({handle:z.string().min(1).max(256),nextCursor:z.number().int().nonnegative(),totalBytes:z.number().int().nonnegative()}).strict().refine(r=>r.nextCursor<=r.totalBytes)
export type ToolOutputReference=z.infer<typeof toolOutputReferenceSchema>
export const toolCallSchema=z.object({id:z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u),name:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),arguments:z.string().max(4096)}).strict()
export type ToolCall=z.infer<typeof toolCallSchema>
const resultSchema=z.string().max(32_768)
export const toolExchangeSchema=z.object({call:toolCallSchema,text:z.string().max(32768),reasoning:z.string().max(32768),result:resultSchema,isError:z.boolean().optional(),replay:z.object({protocol:z.enum(['anthropic-messages','openai-responses']),items:z.array(z.record(z.string(),z.unknown())).max(64)}).strict().optional()}).strict()
export type ToolExchange=z.infer<typeof toolExchangeSchema>
// The same pending/running/completed/failed/recoverable projection as Desktop AgentEvent.
export const modelCallReceiptSchema=z.object({round:z.number().int().min(1).max(maxRemoteToolCalls+1),usage:modelUsageSchema.nullable(),terminal:z.enum(['tool_calls','stop','length','content_filter','interrupted','failed','cancelled']).optional()}).strict()
export const subagentReceiptSchema=z.object({childRunId:z.string().uuid(),conversationId:z.string().min(1).max(160),state:z.enum(['running','completed','failed','cancelled','interrupted']),modelCalls:z.array(modelCallReceiptSchema).max(5),outputPreview:z.string().max(4000).optional(),outputTruncated:z.boolean().optional()}).strict()
export const subagentInputSchema=z.object({task:z.string().trim().min(1).max(100000)}).strict()
export const subagentDelegateTool:DirectToolDefinition={type:'function',function:{name:'subagent_delegate',description:'Delegate one focused programming task to a temporary child using this same model, workspace and authorized tools. Wait for its result. No nested delegation. Read the returned output reference with output_read when needed.',parameters:{type:'object',properties:{task:{type:'string',minLength:1,maxLength:100000}},required:['task'],additionalProperties:false}}}
export const toolActivitySchema=z.object({requestId:z.string().uuid(),type:z.literal('tool'),callId:z.string().min(1).max(128),name:z.string().min(1).max(128),
  state:z.enum(['running','completed','failed','recoverable']),summary:z.string().max(256),input:z.string().max(4096).optional(),output:resultSchema.optional(),outputReferences:z.array(toolOutputReferenceSchema).max(2).optional(),error:z.string().max(256).optional(),childRunId:z.string().uuid().optional(),providerCallId:z.string().max(128).optional(),subagent:subagentReceiptSchema.optional()}).strict()
export type ToolActivity=z.infer<typeof toolActivitySchema>
const sha=z.string().regex(/^[a-f0-9]{64}$/u)
const tokenCount=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const agentRunCompressionReceiptSchema=z.object({
  count:z.number().int().min(1).max(maxRemoteToolCalls),
  childRunId:z.string().uuid().optional(),
  state:z.enum(['running','complete','failed','cancelled','interrupted']),
  coveredCallIds:z.array(z.string().min(1).max(128)).min(1).max(maxRemoteToolCalls),
  recentCallIds:z.array(z.string().min(1).max(128)).max(maxRemoteToolCalls),
  sourceDigest:sha,coveredTraceDigest:sha,previousSummaryDigest:sha.optional(),summaryPromptDigest:sha,
  estimatedBeforeTokens:tokenCount,effectiveTriggerTokens:tokenCount,recentRawTokens:tokenCount,
  triggerMetric:z.object({tokens:tokenCount,source:z.enum(['provider','estimated','request-estimate'])}).strict(),
  origin:z.string().refine(v=>{try{const u=new URL(v);return ['https:','http:'].includes(u.protocol)&&u.origin===v}catch{return false}}),
  model:z.string().min(1).max(256),protocol:z.enum(['openai-chat-completions','anthropic-messages','openai-responses']),profileId:z.string().max(80).nullable(),
  usage:modelUsageSchema.nullable(),diagnostic:modelDiagnosticSchema.optional(),
  summary:z.string().trim().min(1).max(32768).optional(),summaryDigest:sha.optional(),estimatedAfterTokens:tokenCount.optional(),
}).strict().superRefine((r,ctx)=>{
  const ids=[...r.coveredCallIds,...r.recentCallIds]
  if(new Set(ids).size!==ids.length)ctx.addIssue({code:'custom',message:'Overlapping compression rounds'})
  if(r.state==='complete'?(!r.summary||!r.summaryDigest||r.estimatedAfterTokens===undefined||r.estimatedAfterTokens>=r.estimatedBeforeTokens):(r.summary!==undefined||r.summaryDigest!==undefined||r.estimatedAfterTokens!==undefined))ctx.addIssue({code:'custom',message:'Invalid execution summary outcome'})
  if((r.state==='failed'||r.state==='cancelled'||r.state==='interrupted')!==!!r.diagnostic)ctx.addIssue({code:'custom',message:'Invalid execution summary diagnostic'})
})
export type AgentRunCompressionReceipt=z.infer<typeof agentRunCompressionReceiptSchema>
export const toolTraceSchema=z.object({activities:z.array(toolActivitySchema).max(maxRemoteToolCalls),
  modelCalls:z.array(modelCallReceiptSchema).max(maxRemoteToolCalls+1),compressions:z.array(agentRunCompressionReceiptSchema).max(maxRemoteToolCalls).optional()
}).strict().superRefine((trace,ctx)=>{
 const children=trace.activities.filter(a=>a.subagent)
 if(children.length>1)ctx.addIssue({code:'custom',message:'Only one foreground child is supported'})
 const parent=children[0]
 if(parent&&(!parent.subagent||parent.name!=='subagent_delegate'||parent.childRunId||parent.subagent.conversationId!=='direct-model-subagent:'+parent.requestId+':'+parent.subagent.childRunId))ctx.addIssue({code:'custom',message:'Child identity does not belong to parent'})
 for(const r of trace.compressions??[]){
  if(r.childRunId&&r.childRunId!==parent?.subagent?.childRunId)ctx.addIssue({code:'custom',message:'Compression has no child owner'})
  for(const id of [...r.coveredCallIds,...r.recentCallIds]){
    if(!trace.activities.some(a=>a.callId===id&&a.childRunId===r.childRunId&&(a.state==='completed'||a.state==='recoverable')))ctx.addIssue({code:'custom',message:'Compression source not confirmed'})
  }
 }
 const seen=new Set<string>()
 for(const a of trace.activities){
  if(seen.has(a.callId))ctx.addIssue({code:'custom',message:'Duplicate activity identity'})
  seen.add(a.callId)
  if(a.childRunId!==undefined&&(a.childRunId!==parent?.subagent?.childRunId||!a.providerCallId||!a.callId.startsWith('child:'+a.childRunId+':')))ctx.addIssue({code:'custom',message:'Child tool activity has no matching parent'})
 }
})
export type ToolTrace=z.infer<typeof toolTraceSchema>
