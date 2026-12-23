import { z } from 'zod'
import type { ServerWorkspace, WorkspaceRead } from './connection'
import { remoteRelativePathSchema } from '../shared/portable/remote-workspace-contracts'

const filePathSchema = remoteRelativePathSchema.refine(path => path.length > 0 && path.length <= 512)

const pendingReadSchema = z.object({
  requestId: z.string().uuid(),
  providerId: z.string().min(1),
  relativePath: filePathSchema,
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/)
}).strict()

export type PendingWorkspaceRead = z.infer<typeof pendingReadSchema>
type Digest = (bytes: Uint8Array) => Promise<string>

export function decodePendingWorkspaceRead(value: string): PendingWorkspaceRead {
  return pendingReadSchema.parse(JSON.parse(value))
}

export function workspaceReadStorageKey(deviceId: string, conversationId: string) {
  return `goodbuddy-workspace-read.${z.uuid().parse(deviceId)}.${z.uuid().parse(conversationId)}`
}

export async function prepareWorkspaceRead(requestId: string, providerId: string, workspace: ServerWorkspace, relativePath: string, digest: Digest): Promise<PendingWorkspaceRead> {
  if (!filePathSchema.safeParse(relativePath).success || !workspace.paths.includes(relativePath)) throw new Error('请选择工作区授权的相对路径。')
  return pendingReadSchema.parse({
    requestId, providerId, relativePath,
    bindingDigest: await digest(new TextEncoder().encode(JSON.stringify(workspace)))
  })
}

/** Recovery consumes an authorized conversation receipt only; it never submits a new read. */
export async function recoverWorkspaceRead(pending: PendingWorkspaceRead, reads: WorkspaceRead[], digest: Digest): Promise<WorkspaceRead | null> {
  const receipt = reads.find(row => row.requestId === pending.requestId)
  if (!receipt) return null
  if (receipt.providerId !== pending.providerId || receipt.relativePath !== pending.relativePath || !receipt.workspace.paths.includes(receipt.relativePath) ||
      await digest(new TextEncoder().encode(JSON.stringify(receipt.workspace))) !== pending.bindingDigest) {
    throw new Error('原工作区读取身份不匹配。')
  }
  const bytes = new TextEncoder().encode(receipt.content)
  if (!receipt.closed || receipt.size !== bytes.length || receipt.digest !== 'sha256:' + await digest(bytes)) {
    throw new Error('原工作区文件校验失败。')
  }
  return receipt
}
