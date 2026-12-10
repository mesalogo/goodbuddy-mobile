import { createOpenAIChatCompletionsUrl,createOpenAIResponsesUrl } from './openai-endpoint.ts'
import {createAnthropicMessagesUrl} from './anthropic-endpoint.ts'
import {checkedProtocolSettings,effectiveProtocol,type ProtocolSettings} from './model-protocol.ts'
import {usageUpdate,mergeUsage,type ModelUsage} from './model-usage.ts'
import type {ModelFailureCode} from './model-diagnostics.ts'
import { checkedUserParts, type UserContentPart } from './image-input.ts'
import { SseDataParser, SseFramingError } from './sse-data.ts'
import {mergeModelRequestBody} from './model-request-customization.ts'
import {assertTextModelRequestPolicy} from './model-request-policy.ts'
import {checkedCustomization,mergedRequestHeaderRecord,type RequestCustomization} from './request-customization.ts'
import {workspaceReadTextTool,toolCallSchema,toolExchangeSchema,maxToolCalls,type ToolCall,type ToolExchange} from './direct-tool-contract.ts'

export type ChatMessage =
  | {role:'system'|'assistant'|'user';content:string}
  | {role:'user';content:readonly UserContentPart[]}

/** Text and explicit inline image input; text output only. A caller owns credentials and history. */
export type DirectChatRequest = RequestCustomization & ProtocolSettings & {
  baseUrl: string
  model: string
  authentication: 'api-key' | 'none'
  apiKey?: string
  /** Explicit opt-in for a trusted local HTTP endpoint with credentials. */
  allowInsecureHttp?: boolean
  messages: readonly ChatMessage[]
  signal?: AbortSignal
}

export type DirectChatEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'finish'; reason: 'stop' | 'length' | 'content_filter' }

type FailureCode = Exclude<ModelFailureCode,'local-execution'>

export class DirectChatError extends Error {
  readonly code: FailureCode
  readonly httpStatus?: number

  constructor(code: FailureCode, message: string, httpStatus?: number) {
    super(message)
    this.name = 'DirectChatError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

function invalid(message: string): never {
  throw new DirectChatError('invalid-request', message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function protocol(message: string): never {
  throw new DirectChatError('protocol', message)
}

/** Reject credentials in URLs and prevent an accidental cleartext API key. */
function prepare(request: DirectChatRequest,exchanges?:readonly ToolExchange[]): { url: URL; headers: Record<string, string>; body: string; anthropic:boolean; responses:boolean } {
  let url: URL
  let config:ReturnType<typeof checkedProtocolSettings>
  try {config=checkedProtocolSettings(request)}catch{return invalid('Unsupported model protocol or settings')}
  const anthropic=config.protocol==='anthropic-messages'
  const responses=config.protocol==='openai-responses'
  if(exchanges&&(anthropic||responses||exchanges.length>maxToolCalls||request.messages.some(m=>typeof m.content!=='string')))invalid('Read-only tools require Chat Completions text input')
  try { url = anthropic?createAnthropicMessagesUrl(request.baseUrl):responses?createOpenAIResponsesUrl(request.baseUrl):createOpenAIChatCompletionsUrl(request.baseUrl) }
  catch { return invalid('Invalid model API base URL') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    invalid('Use an HTTP(S) model API URL without embedded credentials')
  }
  if (typeof request.model !== 'string' || !request.model.trim()) invalid('Model name is required')
  if (!Array.isArray(request.messages) || !request.messages.length ||
      request.messages.some(m => !m || !['system', 'user', 'assistant'].includes(m.role))) {
    invalid('Chat messages are required')
  }
  const messages=request.messages.map((m,index)=>{
    if(typeof m.content==='string')return {role:m.role,content:m.content}
    if(!config.supportsImageInput)invalid('Image input is not enabled for this connection')
    if(m.role!=='user'||index!==request.messages.length-1)invalid('Image input is allowed only in the current user message')
    const parts=checkedUserParts(m.content)
    if(!parts)invalid('Invalid inline image input')
    if(url.protocol!=='https:'&&(url.search||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
      invalid('Image input requires HTTPS except loopback test endpoints')
    return {role:m.role,content:parts}
  })
  if(exchanges&&url.protocol!=='https:'&&(request.authentication!=='none'||url.search||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)))invalid('Read-only workspace tools require HTTPS or unauthenticated loopback')
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if(anthropic)headers['anthropic-version']='2023-06-01'
  if (request.authentication === 'api-key') {
    if (typeof request.apiKey !== 'string' || !request.apiKey.trim() || /[\r\n]/u.test(request.apiKey)) invalid('A valid API key is required')
    if (url.protocol === 'http:' && !request.allowInsecureHttp) invalid('API keys require HTTPS unless explicitly enabled for a trusted local endpoint')
    if(anthropic)headers['x-api-key']=request.apiKey
    else headers.authorization = 'Bearer ' + request.apiKey
  } else if (request.authentication !== 'none' || request.apiKey !== undefined) {
    invalid('Invalid authentication configuration')
  }
  try {
    const custom=checkedCustomization(request,url.protocol)
    const system=messages.filter(m=>m.role==='system').map(m=>m.content).join('\n\n')
    const anthropicMessages=()=>messages.filter(m=>m.role!=='system').map(m=>({role:m.role,content:typeof m.content==='string'?m.content:m.content.map((part:UserContentPart)=>{
      if(part.type==='text')return {type:'text',text:part.text}
      const match=/^data:(image\/(?:png|jpeg));base64,(.+)$/u.exec(part.image_url.url)
      if(!match)return invalid('Invalid inline image input')
      return {type:'image',source:{type:'base64',media_type:match[1],data:match[2]}}
    })}))
    const responsesInput=()=>messages.filter(m=>m.role!=='system').map(m=>({role:m.role,content:typeof m.content==='string'?m.content:m.content.map((part:UserContentPart)=>part.type==='text'?{type:'input_text',text:part.text}:{type:'input_image',image_url:part.image_url.url})}))
    const runtimeBody=responses?{model:request.model.trim(),input:responsesInput(),...(system?{instructions:system}:{}),stream:true}:anthropic?{model:request.model.trim(),messages:anthropicMessages(),...(system?{system}:{}),stream:true,max_tokens:config.maximumOutputTokens}:{model:request.model.trim(),messages,stream:true,n:1,...(config.requestUsage?{stream_options:{include_usage:true}}:{})}
    if((anthropic||responses)&&!messages.some(m=>m.role!=='system'))return invalid('A user or assistant message is required')
    if(exchanges){
      const prior=exchanges.map(e=>toolExchangeSchema.parse(e))
      if(new Set(prior.map(e=>e.call.id)).size!==prior.length)return invalid('Duplicate tool call ID')
      Object.assign(runtimeBody,{tools:[workspaceReadTextTool],tool_choice:'auto',parallel_tool_calls:false,messages:[...messages,...prior.flatMap(e=>[
        {role:'assistant',content:e.text||null,...(e.reasoning?{reasoning_content:e.reasoning}:{}),tool_calls:[{id:e.call.id,type:'function',function:{name:e.call.name,arguments:e.call.arguments}}]},
        {role:'tool',tool_call_id:e.call.id,content:e.result}
      ])]})
    }
    const body=mergeModelRequestBody(custom.customBody,runtimeBody)
    assertTextModelRequestPolicy({protocol:config.protocol,model:request.model.trim(),supportsImageInput:config.supportsImageInput&&messages.some(m=>Array.isArray(m.content))},body)
    // Responses defaults may retain provider state; Mobile owns and explicitly replays history.
    if(responses){body.store=false;body.background=false}
    return {url,headers:mergedRequestHeaderRecord(custom.customHeaders,headers),body:JSON.stringify(body),anthropic,responses}
  }catch{return invalid('Invalid custom request fields, request policy or non-HTTPS destination')}
}

type Finish = Extract<DirectChatEvent, { type: 'finish' }>['reason']
type RoundFinish=Finish|'tool_calls'
export type DirectToolRoundEvent=DirectChatEvent|{type:'tool-call';call:ToolCall}
class ToolDeltaAccumulator {
  private call={id:'',name:'',arguments:''}
  private seen=false
  read(value:unknown){
    if(!Array.isArray(value)||value.length!==1||!isRecord(value[0]))return protocol('Expected one tool call delta')
    const d=value[0],f=d.function
    if(d.index!==0||(d.type!==undefined&&d.type!=='function')||(f!==undefined&&!isRecord(f)))return protocol('Invalid tool call delta')
    this.seen=true
    const field=(key:'id'|'name',v:unknown)=>{if(v===undefined||v==='')return;if(typeof v!=='string'||(this.call[key]&&this.call[key]!==v)||v.length>128)return protocol('Conflicting tool call identity');this.call[key]=v}
    field('id',d.id);field('name',isRecord(f)?f.name:undefined)
    if(isRecord(f)&&f.arguments!==undefined){if(typeof f.arguments!=='string'||this.call.arguments.length+f.arguments.length>4096)return protocol('Tool arguments exceed bound');this.call.arguments+=f.arguments}
  }
  finish(reason:RoundFinish):ToolCall|undefined{
    if(reason!=='tool_calls'){if(this.seen)return protocol('Tool call without tool_calls terminal');return undefined}
    const call=toolCallSchema.safeParse(this.call);if(!this.seen||!call.success)return protocol('Incomplete tool call');return call.data
  }
}

function readChunk(data: string, priorFinish?: RoundFinish,tool?:ToolDeltaAccumulator): { events: DirectChatEvent[]; finish?: RoundFinish } {
  let chunk: unknown
  try { chunk = JSON.parse(data) } catch { return protocol('Invalid JSON in model stream') }
  if (!isRecord(chunk)) return protocol('Invalid model stream payload')
  if (chunk.error != null) throw new DirectChatError('provider-error', 'Model provider returned a stream error')
  if (!Array.isArray(chunk.choices)) return protocol('Missing model stream choices')
  if (chunk.choices.length === 0) return { events: [], finish: priorFinish } // usage-only chunk
  if (chunk.choices.length !== 1 || !isRecord(chunk.choices[0])) return protocol('Expected one model choice')
  const choice = chunk.choices[0]
  if (choice.index !== 0) return protocol('Unexpected model choice index')
  if (!isRecord(choice.delta)) return protocol('Missing model stream delta')
  const delta = choice.delta
  if ((!tool&&delta.tool_calls != null) || delta.function_call != null || delta.audio != null ||
      (delta.refusal != null && delta.refusal !== '')) {
    throw new DirectChatError('unsupported-output', 'This text adapter does not handle structured model output')
  }
  const events: DirectChatEvent[] = []
  const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
  if (reasoning != null && typeof reasoning !== 'string') return protocol('Invalid reasoning delta')
  if (delta.content != null && typeof delta.content !== 'string') return protocol('Invalid text delta')
  if (priorFinish && (reasoning || delta.content || delta.tool_calls != null || choice.finish_reason != null)) return protocol('Model emitted a choice after finishing')
  if(delta.tool_calls!=null)tool!.read(delta.tool_calls)
  if (typeof reasoning === 'string' && reasoning.length) events.push({ type: 'reasoning', delta: reasoning })
  if (typeof delta.content === 'string' && delta.content.length) events.push({ type: 'text', delta: delta.content })
  let finish = priorFinish
  if (choice.finish_reason != null) {
    const value = choice.finish_reason
    if (value !== 'stop' && value !== 'length' && value !== 'content_filter' && !(tool&&value==='tool_calls')) {
      throw new DirectChatError('unsupported-output', 'Unsupported model finish reason')
    }
    finish = value
  }
  return { events, finish }
}

/** Adapt Desktop Anthropic block/event semantics to the existing foreground text-only contract. */
class AnthropicTextStream {
  private started=false
  private blocks=new Map<number,{kind:'text'|'thinking';open:boolean}>()
  private finish?:Finish
  read(data:string):{events:DirectChatEvent[];terminal:boolean}{
    let value:unknown
    try{value=JSON.parse(data)}catch{return protocol('Invalid JSON in Anthropic stream')}
    if(!isRecord(value)||typeof value.type!=='string')return protocol('Invalid Anthropic stream event')
    if(value.type==='error'||value.error!=null)throw new DirectChatError('provider-error','Model provider returned a stream error')
    const events:DirectChatEvent[]=[]
    const index=()=>{if(typeof value.index!=='number'||!Number.isSafeInteger(value.index)||value.index<0||value.index>=4096)return protocol('Invalid Anthropic block index');return value.index}
    const emit=(kind:'text'|'reasoning',delta:unknown)=>{if(typeof delta!=='string')return protocol('Invalid Anthropic text delta');if(delta)events.push({type:kind,delta})}
    if(value.type==='ping')return {events,terminal:false}
    if(value.type==='message_start'){
      if(this.started||!isRecord(value.message)||value.message.role!=='assistant'||!Array.isArray(value.message.content)||value.message.content.length!==0||value.message.stop_reason!=null)return protocol('Invalid Anthropic message start')
      this.started=true
    }else{
      if(!this.started)return protocol('Anthropic stream missing message start')
      if(value.type==='message_stop'){
        if(!this.finish||[...this.blocks.values()].some(b=>b.open))return protocol('Anthropic stream ended without a complete message')
        return {events:[{type:'finish',reason:this.finish}],terminal:true}
      }
      if(this.finish)return protocol('Anthropic event after stop reason')
      if(value.type==='content_block_start'){
        const i=index(),block=value.content_block
        if(!isRecord(block)||this.blocks.has(i))return protocol('Invalid Anthropic content block')
        if(block.type!=='text'&&block.type!=='thinking')throw new DirectChatError('unsupported-output','This text adapter does not handle structured model output')
        this.blocks.set(i,{kind:block.type,open:true});emit(block.type==='text'?'text':'reasoning',block.type==='text'?block.text:block.thinking)
      }else if(value.type==='content_block_delta'){
        const block=this.blocks.get(index()),delta=value.delta
        if(!block?.open||!isRecord(delta))return protocol('Invalid Anthropic content delta')
        if(block.kind==='text'&&delta.type==='text_delta')emit('text',delta.text)
        else if(block.kind==='thinking'&&delta.type==='thinking_delta')emit('reasoning',delta.thinking)
        else if(block.kind==='thinking'&&delta.type==='signature_delta'&&typeof delta.signature==='string'){/* signatures are not replayed as history */}
        else throw new DirectChatError('unsupported-output','Unsupported Anthropic content delta')
      }else if(value.type==='content_block_stop'){
        const block=this.blocks.get(index());if(!block?.open)return protocol('Invalid Anthropic content stop');block.open=false
      }else if(value.type==='message_delta'){
        if(!isRecord(value.delta)||[...this.blocks.values()].some(b=>b.open))return protocol('Invalid Anthropic message delta')
        const reason=value.delta.stop_reason
        if(reason==='end_turn'||reason==='stop_sequence')this.finish='stop'
        else if(reason==='max_tokens'||reason==='model_context_window_exceeded')this.finish='length'
        else if(reason==='refusal')this.finish='content_filter'
        else throw new DirectChatError('unsupported-output','Unsupported Anthropic stop reason')
      }else throw new DirectChatError('unsupported-output','Unsupported Anthropic stream event')
    }
    return {events,terminal:false}
  }
}

/** Desktop Responses text/reasoning event semantics, adapted to explicit Mobile terminal states. */
class ResponsesTextStream {
  private answer=''
  private reasoning=''
  private refusalSeen=false
  read(data:string):{events:DirectChatEvent[];terminal:boolean}{
    let value:unknown
    try{value=JSON.parse(data)}catch{return protocol('Invalid JSON in Responses stream')}
    if(!isRecord(value)||typeof value.type!=='string')return protocol('Invalid Responses stream event')
    const type=value.type, events:DirectChatEvent[]=[]
    const unsupported=()=>{throw new DirectChatError('unsupported-output','This text adapter does not handle structured Responses output')}
    const emit=(kind:'text'|'reasoning',delta:unknown)=>{
      if(typeof delta!=='string')return protocol('Invalid Responses text delta')
      if(delta){if(kind==='text')this.answer+=delta;else this.reasoning+=delta;events.push({type:kind,delta})}
    }
    if(type==='error'||value.error!=null||type==='response.failed')throw new DirectChatError('provider-error','Model provider returned a stream error')
    if(type==='response.output_text.delta')emit('text',value.delta)
    else if(type==='response.reasoning_summary_text.delta'||type==='response.reasoning_text.delta')emit('reasoning',value.delta)
    else if(type==='response.refusal.delta'||type==='response.refusal.done'){
      const refusal=type==='response.refusal.delta'?value.delta:value.refusal
      if(typeof refusal!=='string')return protocol('Invalid Responses refusal')
      this.refusalSeen=true
    }else if(type==='response.output_item.added'||type==='response.output_item.done'){
      if(!isRecord(value.item)||!['message','reasoning'].includes(String(value.item.type)))return unsupported()
    }else if(type==='response.content_part.added'||type==='response.content_part.done'){
      if(!isRecord(value.part)||!['output_text','refusal'].includes(String(value.part.type)))return unsupported()
    }else if(type==='response.completed'||type==='response.incomplete'){
      const r=value.response
      if(!isRecord(r)||r.status!==(type==='response.completed'?'completed':'incomplete')||!Array.isArray(r.output))return protocol('Invalid Responses terminal payload')
      let text='',summary='',refused=false,hasSummary=false
      for(const item of r.output){
        if(!isRecord(item))return protocol('Invalid Responses output')
        if(item.type==='message'){
          if(item.role!=='assistant'||!Array.isArray(item.content))return protocol('Invalid Responses message')
          for(const part of item.content){
            if(!isRecord(part))return protocol('Invalid Responses content')
            if(part.type==='output_text'&&typeof part.text==='string')text+=part.text
            else if(part.type==='refusal'&&typeof part.refusal==='string')refused=true
            else return unsupported()
          }
        }else if(item.type==='reasoning'){
          if(item.summary!==undefined){if(!Array.isArray(item.summary))return protocol('Invalid Responses summary');for(const part of item.summary){if(!isRecord(part)||part.type!=='summary_text'||typeof part.text!=='string')return protocol('Invalid Responses summary');hasSummary=true;summary+=part.text}}
        }else return unsupported()
      }
      if(this.refusalSeen&&!refused)return protocol('Responses refusal missing from terminal result')
      if(!text.startsWith(this.answer))return protocol('Responses streamed text differs from terminal result')
      emit('text',text.slice(this.answer.length))
      if(hasSummary){if(!summary.startsWith(this.reasoning))return protocol('Responses streamed reasoning differs from terminal result');emit('reasoning',summary.slice(this.reasoning.length))}
      let reason:Finish='stop'
      if(type==='response.incomplete'){
        const details=r.incomplete_details
        if(!isRecord(details))return protocol('Missing Responses incomplete reason')
        if(details.reason==='max_output_tokens')reason='length'
        else if(details.reason==='content_filter')reason='content_filter'
        else return unsupported()
      }else if(refused)reason='content_filter'
      events.push({type:'finish',reason});return {events,terminal:true}
    }else if(!['response.created','response.in_progress','response.output_text.done','response.reasoning_summary_part.added','response.reasoning_summary_part.done','response.reasoning_summary_text.done','response.reasoning_text.done'].includes(type))return unsupported()
    return {events,terminal:false}
  }
}

/**
 * Foreground Chat Completions / Anthropic Messages / Responses text output stream. Inject the platform fetch adapter.
 * Explicit finish reason and the protocol-specific terminal event are required.
 * No retry, durable run ownership, tool execution or persistence is implied.
 */
async function* streamModelRound(
  request: DirectChatRequest,fetcher:typeof fetch,exchanges?:readonly ToolExchange[]
): AsyncGenerator<DirectToolRoundEvent,void,void>{
  const {url,headers,body,anthropic,responses}=prepare(request,exchanges)
  const tool=exchanges?new ToolDeltaAccumulator():undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let response: Response | undefined
  try {
    if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
    response = await fetcher(url.toString(), { method: 'POST', headers, body, signal: request.signal, redirect: 'error' })
    if (response.redirected)protocol('Model endpoint redirected')
    if (!response.ok) throw new DirectChatError('http', 'Model endpoint returned HTTP ' + response.status, response.status)
    if (!/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type')?.trim() ?? '')) protocol('Expected an SSE model response')
    if (!response.body) protocol('Model response has no readable stream')
    reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', {fatal: true})
    const parser = new SseDataParser()
    let finish: RoundFinish | undefined
    let usage:ModelUsage={}
    const reportedUsage=(data:string):DirectChatEvent|undefined=>{
      const update=usageUpdate(JSON.parse(data),effectiveProtocol(request.protocol))
      const next=mergeUsage(usage,update)
      if(JSON.stringify(next)===JSON.stringify(usage))return undefined
      usage=next
      return {type:'usage',usage}
    }
    const protocolStream=anthropic?new AnthropicTextStream():responses?new ResponsesTextStream():undefined
    while (true) {
      const {value, done} = await reader.read()
      if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
      let decoded: string
      try { decoded = done ? decoder.decode() : decoder.decode(value, {stream: true}) }
      catch { return protocol('Invalid UTF-8 in model stream') }
      for (const data of parser.push(decoded)) {
        if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
        if(protocolStream){
          const result=protocolStream.read(data)
          const usageEvent=reportedUsage(data)
          if(usageEvent)yield usageEvent
          for(const event of result.events){if(request.signal?.aborted)throw new DirectChatError('cancelled','Model request cancelled');yield event}
          if(result.terminal)return
          continue
        }
        if (data === '[DONE]') {
          if (!finish) protocol('Model stream ended without a finish reason')
          const call=tool?.finish(finish)
          if(call)yield {type:'tool-call',call}
          else if(finish!=='tool_calls')yield { type: 'finish', reason: finish }
          else protocol('Unexpected tool terminal')
          return
        }
        const result = readChunk(data, finish,tool)
        finish = result.finish
        const usageEvent=reportedUsage(data)
        if(usageEvent)yield usageEvent
        for (const event of result.events) {
          if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
          yield event
        }
      }
      if (done) throw new DirectChatError('interrupted', 'Model stream ended before its terminal marker')
    }
  } catch (error) {
    if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
    if (error instanceof DirectChatError) throw error
    if (error instanceof SseFramingError) throw new DirectChatError('protocol', error.message)
    // Do not forward raw provider/network errors; they may contain keys or URL query secrets.
    throw new DirectChatError('transport', 'Model request or stream failed')
  } finally {
    if (reader) {
      try { await reader.cancel() } catch { /* original result is authoritative */ }
      reader.releaseLock()
    } else if (response?.body) {
      try { await response.body.cancel() } catch { /* original result is authoritative */ }
    }
  }
}

// The existing text-only API remains closed to tools (including summary calls).
export async function* streamDirectChat(request:DirectChatRequest,fetcher:typeof fetch=globalThis.fetch):AsyncGenerator<DirectChatEvent,void,void>{
  for await(const event of streamModelRound(request,fetcher)){
    if(event.type==='tool-call')return protocol('Unexpected tool call')
    yield event
  }
}
export function streamDirectToolRound(request:DirectChatRequest,exchanges:readonly ToolExchange[],fetcher:typeof fetch=globalThis.fetch){
  return streamModelRound(request,fetcher,exchanges)
}
