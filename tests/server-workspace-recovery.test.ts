import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { ServerConnectionClient, type ServerWorkspace, type WorkspaceRead } from '../src/server/connection.ts'
import { decodePendingWorkspaceRead, prepareWorkspaceRead, recoverWorkspaceRead, workspaceReadStorageKey } from '../src/server/workspace-read-recovery.ts'

const requestId = 'c0e0e0b0-d954-433f-afe2-6af86f83096c'
const deviceId = '3ea8384a-700c-458c-b093-e6fd98857355'
const conversationId = '46474795-e3f1-4ae4-ac2c-d5b6df53e311'
const workspace: ServerWorkspace = {
  id: 'workspace-1', name: 'Research space', host: 'Test host', hostKey: 'SHA256:test-pin',
  agentInstallationId: 'agent-1', agentBinaryDigest: 'sha256:' + 'b'.repeat(64),
  workspaceIdentity: 'workspace-binding', generation: 1, paths: ['docs/README.md'], access: 'read-only', state: 'ready'
}
const digest = async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function fixture() {
  const pending = await prepareWorkspaceRead(requestId, 'provider-1', workspace, 'docs/README.md', digest)
  const content = '真实字节\n'
  const bytes = new TextEncoder().encode(content)
  const receipt: WorkspaceRead = {
    requestId, providerId: pending.providerId, workspace, relativePath: pending.relativePath,
    content, size: bytes.length, digest: 'sha256:' + await digest(bytes), closed: true
  }
  return { pending, receipt }
}

test('workspace recovery retains the original request across serialization, and validates UTF-8 bytes', async () => {
  const { pending, receipt } = await fixture()
  const restored = decodePendingWorkspaceRead(JSON.stringify(pending))
  assert.deepEqual(restored, pending)
  assert.deepEqual(await recoverWorkspaceRead(restored, [receipt], digest), receipt)
  assert.equal(await recoverWorkspaceRead(restored, [], digest), null)
  assert.equal(await recoverWorkspaceRead(restored, [{ ...receipt, requestId: conversationId }], digest), null)
})

test('workspace recovery refuses a changed binding, other provider, path or corrupt content', async () => {
  const { pending, receipt } = await fixture()
  for (const changed of [
    { ...receipt, providerId: 'other-provider' },
    { ...receipt, relativePath: 'another.md' },
    { ...receipt, workspace: { ...workspace, generation: 2 } },
    { ...receipt, workspace: { ...workspace, hostKey: 'SHA256:other-pin' } },
    { ...receipt, content: 'changed' },
    { ...receipt, size: receipt.size - 1 },
    { ...receipt, digest: 'sha256:' + 'a'.repeat(64) }
  ]) {
    await assert.rejects(recoverWorkspaceRead(pending, [changed], digest))
  }
})

test('workspace requests use only explicitly listed relative paths, and recovery keys are device- and conversation-specific', async () => {
  await assert.rejects(prepareWorkspaceRead(requestId, 'provider-1', workspace, '../README.md', digest), /授权/)
  await assert.rejects(prepareWorkspaceRead(requestId, 'provider-1', { ...workspace, paths: ['../README.md'] }, '../README.md', digest), /授权/)
  assert.notEqual(workspaceReadStorageKey(deviceId, conversationId), workspaceReadStorageKey(deviceId, requestId))
  assert.notEqual(workspaceReadStorageKey(deviceId, conversationId), workspaceReadStorageKey(requestId, conversationId))
  assert.throws(() => workspaceReadStorageKey('arbitrary-key', conversationId))
})

test('recovering the original authorized conversation receipt only queries history, including after a lost response', async () => {
  const { pending, receipt } = await fixture()
  const member = { id: 'member-1', username: 'test-member', displayName: 'Test' }
  const connection = { endpoint: 'https://server.example', deviceId, proof: 'a'.repeat(64), username: member.username, memberId: member.id }
  const projectId = requestId
  let visible = true
  const calls: string[] = []
  const client = new ServerConnectionClient({ load: async () => connection, save: async () => {} }, async () => { throw new Error('unexpected enrollment') }, async (input, init) => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    calls.push(path)
    assert.equal(init?.method, 'GET')
    if (path === 'status') return Response.json({ id: deviceId, authenticationMode: 'account', registrationStatus: 'approved', member })
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    assert.equal(path, `member/conversations/${conversationId}`)
    return Response.json({ id: conversationId, projectId, title: 'Test conversation', revision: 1, createdAt: '', updatedAt: '', turns: [], workspaceReads: visible ? [receipt] : [] })
  })
  const reopened = decodePendingWorkspaceRead(JSON.stringify(pending))
  const detail = await client.conversation(conversationId, projectId)
  assert.deepEqual(await recoverWorkspaceRead(reopened, detail.workspaceReads ?? [], digest), receipt)
  visible = false
  const afterRevocation = await client.conversation(conversationId, projectId)
  assert.equal(await recoverWorkspaceRead(reopened, afterRevocation.workspaceReads ?? [], digest), null)
  assert.deepEqual(calls, ['status', 'member/session', `member/conversations/${conversationId}`, 'status', 'member/session', `member/conversations/${conversationId}`])
})
