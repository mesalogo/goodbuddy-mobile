import { ServerConnectionError, type ServerConnectionClient, type ServerConversationDetail } from './connection'

type ConversationClient = Pick<ServerConnectionClient, 'rememberConversation' | 'clearPendingConversation' | 'createConversation' | 'conversation' | 'startConversationRequest'>
export type PendingChatRequest = { id: string; requestId?: string }

export function conversationTitle(prompt: string): string {
  return Array.from(prompt.trim().replace(/\s+/gu, ' ')).slice(0, 60).join('').trim() || '新会话'
}

export function confirmsPendingChat(detail: ServerConversationDetail, pending: PendingChatRequest): boolean {
  return detail.id === pending.id && (!pending.requestId || detail.turns.some(turn => turn.requestId === pending.requestId))
}

/** A 408 is not proof that the server rejected the mutation. */
export function definitelyRejected(error: unknown): boolean {
  return error instanceof ServerConnectionError && error.status >= 400 && error.status < 500 && error.status !== 408
}

/** Persist each mutation's identity before dispatch. Never replay a mutation on error. */
async function dispatch<T>(client: ConversationClient, projectId: string | null, pending: PendingChatRequest, onPending: (pending: PendingChatRequest | null) => void, action: () => Promise<T>): Promise<T> {
  await client.rememberConversation(projectId, pending.id, pending.requestId)
  onPending(pending)
  let result: T
  try {
    result = await action()
  } catch (error) {
    if (definitelyRejected(error)) {
      await client.clearPendingConversation(pending.id, pending.requestId)
      onPending(null)
    }
    throw error
  }
  await client.clearPendingConversation(pending.id, pending.requestId)
  onPending(null)
  return result
}

export async function createChatConversation(client: ConversationClient, projectId: string | null, id: string, title: string, onPending: (pending: PendingChatRequest | null) => void) {
  return dispatch(client, projectId, { id }, onPending, () => client.createConversation(id, projectId, title))
}

export async function submitChatTurn(client: ConversationClient, projectId: string | null, id: string, input: Parameters<ServerConnectionClient['startConversationRequest']>[1], onPending: (pending: PendingChatRequest | null) => void) {
  return dispatch(client, projectId, { id, requestId: input.requestId }, onPending, () => client.startConversationRequest(id, input))
}
