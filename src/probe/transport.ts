import {
  remoteOwnedPromptAttachRequestSchema,
  remoteOwnedPromptStartRequestSchema,
  remoteOwnedPromptStartResultSchema,
  remoteSemanticTranscriptAckRequestSchema,
  remoteSemanticTranscriptAckResultSchema,
  remoteSemanticTranscriptPageRequestSchema,
  remoteSemanticTranscriptPageResultSchema,
  type RemoteOwnedPromptAttachRequest,
  type RemoteOwnedPromptStartRequest,
  type RemoteSemanticTranscriptAckRequest,
  type RemoteSemanticTranscriptPageRequest
} from './contracts'

export class RemoteTransportError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'RemoteTransportError'
  }
}

export function createHttpRemotePromptTransport(baseUrl: string) {
  const root = baseUrl.replace(/\/$/u, '')
  async function post<T>(path: string, body: unknown, schema: { parse(value: unknown): T }): Promise<T> {
    const response = await fetch(`${root}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    const payload: unknown = await response.json().catch(() => ({}))
    if (!response.ok) {
      const message = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error : `Remote request failed (${response.status})`
      throw new RemoteTransportError(message, response.status)
    }
    return schema.parse(payload)
  }
  return {
    start(request: RemoteOwnedPromptStartRequest) {
      return post('/runtime/startPrompt', remoteOwnedPromptStartRequestSchema.parse(request), remoteOwnedPromptStartResultSchema)
    },
    attach(request: RemoteOwnedPromptAttachRequest) {
      return post('/runtime/attachPrompt', remoteOwnedPromptAttachRequestSchema.parse(request), remoteOwnedPromptStartResultSchema)
    },
    page(request: RemoteSemanticTranscriptPageRequest) {
      return post('/runtime/pagePromptTranscript', remoteSemanticTranscriptPageRequestSchema.parse(request), remoteSemanticTranscriptPageResultSchema)
    },
    ack(request: RemoteSemanticTranscriptAckRequest) {
      return post('/runtime/ackPromptTranscript', remoteSemanticTranscriptAckRequestSchema.parse(request), remoteSemanticTranscriptAckResultSchema)
    }
  }
}
export type RemotePromptTransport = ReturnType<typeof createHttpRemotePromptTransport>
