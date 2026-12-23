import { z } from 'zod'
import type { PendingNote, ServerConnection, ServerNoteDetail } from './connection'

const attachmentSchema = z.object({
  resourceId: z.string(), versionId: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), filename: z.string()
})
const identitySchema = z.object({ projectId: z.string().uuid().nullable(), noteId: z.string().uuid() })
const operationSchema = z.discriminatedUnion('kind', [
  identitySchema.extend({ kind: z.literal('create'), title: z.string().min(1).max(120) }),
  identitySchema.extend({ kind: z.literal('append'), entryId: z.string().uuid(), revision: z.number().int().nonnegative(), plainText: z.string().min(1).max(4000), attachment: attachmentSchema.omit({filename:true}).optional() })
])
const draftSchema = z.object({
  noteId: z.string().uuid().nullable(), title: z.string(), text: z.string(),
  attachment: attachmentSchema.optional(), operation: operationSchema.optional()
})
export type NoteDraft = z.infer<typeof draftSchema>
export type NoteDrafts = Record<string, NoteDraft>

export const blankNoteDraft = (noteId: string | null): NoteDraft => ({ noteId, title: '', text: '' })
export const noteDraftId = (noteId: string | null) => noteId ?? 'new'

export function noteDraftStorageKey(connection: Pick<ServerConnection, 'endpoint' | 'deviceId' | 'memberId'>, projectId: string | null) {
  if (!connection.memberId) throw new Error('原成员身份尚未确认。')
  return JSON.stringify([connection.endpoint, connection.deviceId, connection.memberId, projectId])
}

export function decodeNoteDrafts(raw: string, projectId: string | null): NoteDrafts {
  const parsed = z.record(z.string(), draftSchema).parse(JSON.parse(raw))
  for (const [key, draft] of Object.entries(parsed)) {
    if (key !== noteDraftId(draft.noteId) || (draft.operation && (
      draft.operation.projectId !== projectId ||
      (draft.operation.kind === 'create' ? draft.noteId !== null : draft.noteId !== draft.operation.noteId)
    ))) throw new Error('本地笔记草稿范围不匹配。')
  }
  return parsed
}

export function hasNoteDraft(draft: NoteDraft) {
  return !!(draft.title.trim() || draft.text.trim() || draft.attachment || draft.operation)
}

export function noteTitle(draft: NoteDraft) {
  return draft.title.trim() || draft.text.trim().split('\n')[0].slice(0, 120) || '新笔记'
}

export function noteDraftReadyText(draft: NoteDraft) {
  return draft.text.trim() || (draft.attachment ? '附件记录' : '')
}

export function matchesSavedNote(note: ServerNoteDetail, operation: PendingNote) {
  if (note.id !== operation.noteId || note.projectId !== operation.projectId) return false
  if (operation.kind === 'create') return note.title === operation.title
  const entry = note.entries.find(row => row.id === operation.entryId)
  if (!entry) return false
  if (operation.kind === 'capture') return entry.source?.conversationId === operation.source.conversationId && entry.source.requestId === operation.source.requestId && entry.source.part === operation.source.part
  if (entry.plainText !== operation.plainText || entry.source) return false
  if (!operation.attachment) return !entry.attachment
  return entry.attachment?.state === 'unavailable' || (entry.attachment?.state === 'ready' &&
    entry.attachment.resourceId === operation.attachment.resourceId &&
    entry.attachment.versionId === operation.attachment.versionId && entry.attachment.sha256 === operation.attachment.sha256)
}

export function sameNoteOperation(left: PendingNote, right: PendingNote) {
  if (left.kind !== right.kind || left.projectId !== right.projectId || left.noteId !== right.noteId) return false
  if (left.kind === 'create' && right.kind === 'create') return left.title === right.title
  if (left.kind === 'append' && right.kind === 'append') return left.entryId === right.entryId && left.revision === right.revision && left.plainText === right.plainText &&
    left.attachment?.resourceId === right.attachment?.resourceId && left.attachment?.versionId === right.attachment?.versionId && left.attachment?.sha256 === right.attachment?.sha256
  if (left.kind === 'capture' && right.kind === 'capture') return left.entryId === right.entryId && left.revision === right.revision && left.source.conversationId === right.source.conversationId && left.source.requestId === right.source.requestId && left.source.part === right.source.part
  return false
}

export function settleNoteDraft(drafts: NoteDrafts, operation: PendingNote, saved: ServerNoteDetail): NoteDrafts {
  if (!matchesSavedNote(saved, operation)) throw new Error('原笔记保存还未确认。')
  const key = noteDraftId(operation.kind === 'create' ? null : operation.noteId)
  const draft = drafts[key]
  // A capture from Chat or a material receipt is independent of unsaved text here.
  if (!draft?.operation || !sameNoteOperation(draft.operation, operation)) return drafts
  const next = { ...drafts }
  delete next[key]
  if (operation.kind === 'create' && (draft.text.trim() || draft.attachment)) {
    next[saved.id] = { noteId: saved.id, title: '', text: draft.text, attachment: draft.attachment }
  }
  return next
}
