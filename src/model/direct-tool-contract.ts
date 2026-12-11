import {z} from 'zod'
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
export const directToolDefinitionSchema=z.object({type:z.literal('function'),function:z.object({name:z.enum(['workspace_read_text','workspace_rg','workspace_apply_patch','process_execute','output_read']),description:z.string().max(4000),parameters:z.record(z.string(),z.unknown())}).strict()}).strict()
export type DirectToolScope={definitions:readonly DirectToolDefinition[];maxCalls:number}
export const toolOutputReferenceSchema=z.object({handle:z.string().min(1).max(256),nextCursor:z.number().int().nonnegative(),totalBytes:z.number().int().nonnegative()}).strict().refine(r=>r.nextCursor<=r.totalBytes)
export type ToolOutputReference=z.infer<typeof toolOutputReferenceSchema>
export const toolCallSchema=z.object({id:z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u),name:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),arguments:z.string().max(4096)}).strict()
export type ToolCall=z.infer<typeof toolCallSchema>
const resultSchema=z.string().max(32_768)
export const toolExchangeSchema=z.object({call:toolCallSchema,text:z.string().max(32768),reasoning:z.string().max(32768),result:resultSchema,isError:z.boolean().optional(),replay:z.object({protocol:z.enum(['anthropic-messages','openai-responses']),items:z.array(z.record(z.string(),z.unknown())).max(64)}).strict().optional()}).strict()
export type ToolExchange=z.infer<typeof toolExchangeSchema>
// The same pending/running/completed/failed/recoverable projection as Desktop AgentEvent.
export const toolActivitySchema=z.object({requestId:z.string().uuid(),type:z.literal('tool'),callId:z.string().min(1).max(128),name:z.string().min(1).max(128),
  state:z.enum(['running','completed','failed','recoverable']),summary:z.string().max(256),input:z.string().max(4096).optional(),output:resultSchema.optional(),outputReferences:z.array(toolOutputReferenceSchema).max(2).optional(),error:z.string().max(256).optional()}).strict()
export type ToolActivity=z.infer<typeof toolActivitySchema>
export const toolTraceSchema=z.object({activities:z.array(toolActivitySchema).max(maxRemoteToolCalls),
  modelCalls:z.array(z.object({round:z.number().int().min(1).max(maxRemoteToolCalls+1),usage:modelUsageSchema.nullable(),terminal:z.enum(['tool_calls','stop','length','content_filter','interrupted','failed','cancelled']).optional()}).strict()).max(maxRemoteToolCalls+1)
}).strict()
export type ToolTrace=z.infer<typeof toolTraceSchema>
