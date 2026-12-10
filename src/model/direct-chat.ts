import { createOpenAIChatCompletionsUrl } from './openai-endpoint.ts'
import { checkedUserParts, type UserContentPart } from './image-input.ts'
import { SseDataParser, SseFramingError } from './sse-data.ts'
import {mergeModelRequestBody} from './model-request-customization.ts'
import {assertTextModelRequestPolicy} from './model-request-policy.ts'
import {checkedCustomization,mergedRequestHeaderRecord,type RequestCustomization} from './request-customization.ts'

export type ChatMessage =
  | {role:'system'|'assistant'|'user';content:string}
  | {role:'user';content:readonly UserContentPart[]}

/** Text and explicit inline image input; text output only. A caller owns credentials and history. */
export type DirectChatRequest = RequestCustomization & {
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
  | { type: 'finish'; reason: 'stop' | 'length' | 'content_filter' }

type FailureCode = 'invalid-request' | 'http' | 'transport' | 'protocol' |
  'provider-error' | 'unsupported-output' | 'interrupted' | 'cancelled'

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
function prepare(request: DirectChatRequest): { url: URL; headers: Record<string, string>; body: string } {
  let url: URL
  try { url = createOpenAIChatCompletionsUrl(request.baseUrl) }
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
    if(m.role!=='user'||index!==request.messages.length-1)invalid('Image input is allowed only in the current user message')
    const parts=checkedUserParts(m.content)
    if(!parts)invalid('Invalid inline image input')
    if(url.protocol!=='https:'&&(url.search||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
      invalid('Image input requires HTTPS except loopback test endpoints')
    return {role:m.role,content:parts}
  })
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' }
  if (request.authentication === 'api-key') {
    if (typeof request.apiKey !== 'string' || !request.apiKey.trim() || /[\r\n]/u.test(request.apiKey)) invalid('A valid API key is required')
    if (url.protocol === 'http:' && !request.allowInsecureHttp) invalid('API keys require HTTPS unless explicitly enabled for a trusted local endpoint')
    headers.authorization = 'Bearer ' + request.apiKey
  } else if (request.authentication !== 'none' || request.apiKey !== undefined) {
    invalid('Invalid authentication configuration')
  }
  try {
    const custom=checkedCustomization(request,url.protocol)
    const body=mergeModelRequestBody(custom.customBody,{model:request.model.trim(),messages,stream:true,n:1})
    // Reuse the Desktop gateway policy at this direct transport boundary.
    // Explicit image input has already been checked; no provider capability is inferred.
    assertTextModelRequestPolicy({protocol:'openai-chat-completions',model:request.model.trim(),supportsImageInput:messages.some(m=>Array.isArray(m.content))},body)
    return {url,headers:mergedRequestHeaderRecord(custom.customHeaders,headers),body:JSON.stringify(body)}
  }catch{return invalid('Invalid custom request fields, request policy or non-HTTPS destination')}
}

type Finish = Extract<DirectChatEvent, { type: 'finish' }>['reason']

function readChunk(data: string, priorFinish?: Finish): { events: DirectChatEvent[]; finish?: Finish } {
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
  if (delta.tool_calls != null || delta.function_call != null || delta.audio != null ||
      (delta.refusal != null && delta.refusal !== '')) {
    throw new DirectChatError('unsupported-output', 'This text adapter does not handle structured model output')
  }
  const events: DirectChatEvent[] = []
  const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
  if (reasoning != null && typeof reasoning !== 'string') return protocol('Invalid reasoning delta')
  if (delta.content != null && typeof delta.content !== 'string') return protocol('Invalid text delta')
  if (priorFinish && (reasoning || delta.content || choice.finish_reason != null)) return protocol('Model emitted a choice after finishing')
  if (typeof reasoning === 'string' && reasoning.length) events.push({ type: 'reasoning', delta: reasoning })
  if (typeof delta.content === 'string' && delta.content.length) events.push({ type: 'text', delta: delta.content })
  let finish = priorFinish
  if (choice.finish_reason != null) {
    const value = choice.finish_reason
    if (value !== 'stop' && value !== 'length' && value !== 'content_filter') {
      throw new DirectChatError('unsupported-output', 'Unsupported model finish reason')
    }
    finish = value
  }
  return { events, finish }
}

/**
 * Foreground OpenAI-compatible text output stream. Inject the platform fetch adapter.
 * An explicit finish reason and [DONE] are required for a terminal event.
 * No retry, durable run ownership, tool execution or persistence is implied.
 */
export async function* streamDirectChat(
  request: DirectChatRequest,
  fetcher: typeof fetch = globalThis.fetch
): AsyncGenerator<DirectChatEvent, void, void> {
  const {url, headers, body} = prepare(request)
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let response: Response | undefined
  try {
    if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
    response = await fetcher(url.toString(), { method: 'POST', headers, body, signal: request.signal, redirect: 'error' })
    if (!response.ok) throw new DirectChatError('http', 'Model endpoint returned HTTP ' + response.status, response.status)
    if (!/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type')?.trim() ?? '')) protocol('Expected an SSE model response')
    if (!response.body) protocol('Model response has no readable stream')
    reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', {fatal: true})
    const parser = new SseDataParser()
    let finish: Finish | undefined
    while (true) {
      const {value, done} = await reader.read()
      if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
      let decoded: string
      try { decoded = done ? decoder.decode() : decoder.decode(value, {stream: true}) }
      catch { return protocol('Invalid UTF-8 in model stream') }
      for (const data of parser.push(decoded)) {
        if (request.signal?.aborted) throw new DirectChatError('cancelled', 'Model request cancelled')
        if (data === '[DONE]') {
          if (!finish) protocol('Model stream ended without a finish reason')
          yield { type: 'finish', reason: finish }
          return
        }
        const result = readChunk(data, finish)
        finish = result.finish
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
