import {z} from 'zod'
import {minimumModelContextWindowTokens,maximumModelContextWindowTokens} from '../shared/portable/context-window.ts'

// Narrow supported subset of Desktop modelProtocolSchema (8a0bf1c).
// Do not map unsupported/unknown values to the old Chat Completions default.
export const supportedTextProtocolSchema=z.enum(['openai-chat-completions','anthropic-messages','openai-responses'])
export type SupportedTextProtocol=z.infer<typeof supportedTextProtocolSchema>
export const defaultAnthropicMaximumOutputTokens=32_000 // Desktop contracts.ts
export type ProtocolSettings={protocol?:SupportedTextProtocol;supportsImageInput?:boolean;maximumOutputTokens?:number;requestUsage?:boolean;contextWindowTokens?:number}
export function effectiveProtocol(value:unknown):SupportedTextProtocol {
  return supportedTextProtocolSchema.parse(value===undefined?'openai-chat-completions':value)
}
export const contextWindowTokensSchema=z.number().int().min(minimumModelContextWindowTokens).max(maximumModelContextWindowTokens)
export function checkedProtocolSettings(input:ProtocolSettings){
  const protocol=effectiveProtocol(input.protocol)
  if(input.supportsImageInput!==undefined&&typeof input.supportsImageInput!=='boolean')throw new Error('Invalid image input capability')
  if(input.maximumOutputTokens!==undefined&&(protocol!=='anthropic-messages'||!Number.isSafeInteger(input.maximumOutputTokens)||input.maximumOutputTokens<1))throw new Error('Invalid maximum output tokens')
  if(input.requestUsage!==undefined&&(protocol!=='openai-chat-completions'||typeof input.requestUsage!=='boolean'))throw new Error('Invalid usage reporting option')
  if(input.contextWindowTokens!==undefined)contextWindowTokensSchema.parse(input.contextWindowTokens)
  return {protocol,requestUsage:input.requestUsage===true,supportsImageInput:input.supportsImageInput??(protocol==='openai-chat-completions'),maximumOutputTokens:input.maximumOutputTokens??defaultAnthropicMaximumOutputTokens}
}
export function protocolLabel(value:unknown){return ({'anthropic-messages':'Anthropic Messages','openai-chat-completions':'OpenAI Chat Completions','openai-responses':'OpenAI Responses'} as const)[effectiveProtocol(value)]}
