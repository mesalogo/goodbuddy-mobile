import { z } from 'zod'
import {toolOutputReferenceSchema} from '../model/direct-tool-contract'

// Narrow mobile slice of GoodBuddy's shared AgentRequest contract.
// Source: mesalogo/goodbuddy/src/shared/contracts.ts (AgentRequest).
export const mobileAgentRequestSchema = z.object({
  requestId: z.string().uuid(),
  conversationId: z.string().min(1).max(128),
  prompt: z.string().trim().min(1).max(100_000)
}).strict()
export type MobileAgentRequest = z.infer<typeof mobileAgentRequestSchema>

// AgentEvent is a TypeScript union in Desktop, not a runtime Zod schema.
// This probe validates only the events it can render and persist.
export const mobileAgentEventSchema = z.discriminatedUnion('type', [
  z.object({ requestId: z.string().uuid(), type: z.literal('status'), message: z.string() }).strict(),
  z.object({ requestId: z.string().uuid(), type: z.literal('text'), delta: z.string() }).strict(),
  z.object({ requestId: z.string().uuid(), type: z.literal('reasoning'), delta: z.string() }).strict(),
  z.object({
    requestId: z.string().uuid(), type: z.literal('tool'), callId: z.string(), name: z.string(),
    state: z.enum(['pending', 'running', 'completed', 'failed', 'recoverable']),
    summary: z.string(), input: z.string().optional(), output: z.string().optional(), outputReferences:z.array(toolOutputReferenceSchema).max(2).optional(), error: z.string().optional()
  }).strict(),
  z.object({ requestId: z.string().uuid(), type: z.literal('done'), sessionId: z.string().optional() }).strict(),
  z.object({ requestId: z.string().uuid(), type: z.literal('error'), status: z.enum(['failed', 'cancelled']), message: z.string() }).strict()
])
export type MobileAgentEvent = z.infer<typeof mobileAgentEventSchema>

// Desktop ba9de2ac: agent-protocol/contracts.ts and remote-agent-contracts.ts.
const identifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u)
const promptBytes = 16 * 1024 * 1024
const eventBytes = 512 * 1024
const pageBytes = 768 * 1024
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength
const sequenceSchema = z.string().regex(/^(0|[1-9][0-9]{0,15})$/).refine(value => BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER))
const positiveSequenceSchema = sequenceSchema.refine(value => value !== '0')
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(),
  z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)
]))
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const promptBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().max(promptBytes).refine(value => utf8Bytes(value) <= promptBytes, 'Remote prompt text exceeds byte limit') }).strict(),
  z.object({
    type: z.literal('image'),
    data: z.string().min(1).max(Math.ceil(promptBytes / 3) * 4).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
    mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/u).max(128)
  }).strict()
])

export const remoteOwnedPromptStartRequestSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  requestId: z.string().uuid(),
  acpSessionId: identifierSchema.optional(),
  prompt: z.array(promptBlockSchema).min(1).max(256)
}).strict().superRefine((request, context) => {
  if (request.operationId !== request.requestId) {
    context.addIssue({ code: 'custom', path: ['requestId'], message: 'operationId must equal requestId' })
  }
  if (utf8Bytes(JSON.stringify(request.prompt)) > promptBytes) {
    context.addIssue({code:'custom',path:['prompt'],message:'Remote prompt exceeds total byte limit'})
  }
})
export type RemoteOwnedPromptStartRequest = z.infer<typeof remoteOwnedPromptStartRequestSchema>

export const remoteOwnedPromptAttachRequestSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  requestId: z.string().uuid()
}).strict()
export type RemoteOwnedPromptAttachRequest = z.infer<typeof remoteOwnedPromptAttachRequestSchema>

export const remotePromptStateSchema = z.enum(['starting', 'running', 'completed', 'failed', 'cancelled', 'outcome-unknown'])
export type RemotePromptState = z.infer<typeof remotePromptStateSchema>

export const remoteOwnedPromptStartResultSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  requestId: z.string().uuid(),
  sessionId: identifierSchema,
  state: remotePromptStateSchema,
  latestSemanticSequence: sequenceSchema
}).strict()
export type RemoteOwnedPromptStartResult = z.infer<typeof remoteOwnedPromptStartResultSchema>

export const remoteSemanticTranscriptEventSchema = z.object({
  sequence: positiveSequenceSchema,
  kind: z.enum(['session-update', 'permission-decision', 'prompt-terminal']),
  payload: jsonValueSchema.refine(value => utf8Bytes(JSON.stringify(value)) <= eventBytes, 'Remote event exceeds payload byte limit'),
  createdAt: z.number().int().nonnegative().safe()
}).strict()
export type RemoteSemanticTranscriptEvent = z.infer<typeof remoteSemanticTranscriptEventSchema>

export const remoteSemanticTranscriptPageRequestSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  afterSequence: sequenceSchema,
  limit: z.number().int().min(1).max(256)
}).strict()
export type RemoteSemanticTranscriptPageRequest = z.infer<typeof remoteSemanticTranscriptPageRequestSchema>

export const remoteSemanticTranscriptPageResultSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  events: z.array(remoteSemanticTranscriptEventSchema).max(256),
  latestSequence: sequenceSchema,
  acknowledgedSequence: sequenceSchema,
  state: remotePromptStateSchema,
  sessionId: identifierSchema.optional(),
  pendingQuestions: z.array(jsonValueSchema).optional(),
  hasMore: z.boolean()
}).strict().refine(page => page.events.reduce((bytes,event) => bytes + utf8Bytes(JSON.stringify(event.payload)) + 1024,1024) <= pageBytes, 'Remote transcript page exceeds byte limit')
export type RemoteSemanticTranscriptPageResult = z.infer<typeof remoteSemanticTranscriptPageResultSchema>

export const remoteSemanticTranscriptAckRequestSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  acknowledgedSequence: sequenceSchema
}).strict()
export type RemoteSemanticTranscriptAckRequest = z.infer<typeof remoteSemanticTranscriptAckRequestSchema>

export const remoteSemanticTranscriptAckResultSchema = z.object({
  bindingId: identifierSchema,
  operationId: identifierSchema,
  acknowledgedSequence: sequenceSchema
}).strict()
export type RemoteSemanticTranscriptAckResult = z.infer<typeof remoteSemanticTranscriptAckResultSchema>

export function toRemoteStartRequest(request: MobileAgentRequest, bindingId: string): RemoteOwnedPromptStartRequest {
  return remoteOwnedPromptStartRequestSchema.parse({
    bindingId,
    operationId: request.requestId,
    requestId: request.requestId,
    prompt: [{ type: 'text', text: request.prompt }]
  })
}

function boundedJson(value: unknown, maximum = 4_000): string | undefined {
  if (value === undefined) return undefined
  let serialized: string
  try { serialized = typeof value === 'string' ? value : JSON.stringify(value) }
  catch { serialized = '[unserializable]' }
  return serialized.length > maximum ? `${serialized.slice(0, maximum)}…` : serialized
}

export function mapRemoteSemanticEvent(
  input: RemoteSemanticTranscriptEvent,
  requestId: string,
  sessionId: string
): MobileAgentEvent[] {
  const event = remoteSemanticTranscriptEventSchema.parse(input)
  if (event.kind === 'session-update') {
    const payload = z.object({ sessionId: identifierSchema, update: z.record(z.string(), z.unknown()) }).passthrough().parse(event.payload)
    if (payload.sessionId !== sessionId) throw new Error('Remote session update belongs to another session')
    const update = payload.update
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      const content = z.object({ type: z.literal('text'), text: z.string() }).passthrough().parse(update.content)
      return [mobileAgentEventSchema.parse({
        requestId,
        type: update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning',
        delta: content.text
      })]
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const callId = z.string().min(1).parse(update.toolCallId)
      const name = typeof update.title === 'string' ? update.title : typeof update.kind === 'string' ? update.kind : 'Remote tool'
      const rawState = update.status
      const state = rawState === 'pending' || rawState === 'completed' || rawState === 'failed'
        ? rawState : rawState === 'in_progress' ? 'running' : 'pending'
      const output = boundedJson(update.content ?? update.rawOutput)
      return [mobileAgentEventSchema.parse({
        requestId, type: 'tool', callId, name, state, summary: name,
        input: boundedJson(update.rawInput), output,
        ...(state === 'failed' && output ? { error: output } : {})
      })]
    }
    throw new Error(`Unsupported remote session update: ${String(update.sessionUpdate ?? 'unknown')}`)
  }
  if (event.kind === 'permission-decision') {
    throw new Error('Remote permission decision requires an explicit approval UI; it is not ACKed by this probe')
  }
  const terminal = z.object({
    status: z.enum(['completed','failed','cancelled','outcome-unknown']),
    error: z.object({ message: z.string() }).passthrough().optional()
  }).passthrough().parse(event.payload)
  if (terminal.status === 'completed') {
    return [mobileAgentEventSchema.parse({ requestId, type: 'done', sessionId })]
  }
  const status = terminal.status === 'cancelled' ? 'cancelled' : 'failed'
  const message = terminal.error?.message ?? (terminal.status === 'outcome-unknown'
    ? 'Remote Agent outcome is unknown; do not replay the prompt automatically'
    : terminal.status === 'cancelled' ? 'Remote Agent prompt was cancelled' : 'Remote Agent prompt failed')
  return [mobileAgentEventSchema.parse({ requestId, type: 'error', status, message })]
}
