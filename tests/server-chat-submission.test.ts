import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ServerConnectionClient, type ServerConnection, type ServerConversationDetail } from '../src/server/connection.ts'
import { confirmsPendingChat, conversationTitle, createChatConversation, submitChatTurn } from '../src/server/chat-submission.ts'

const member = { id: 'test-member', username: 'test-member', displayName: 'Test Member' }
const deviceId = randomUUID()
const device = { deviceId, proof: 'a'.repeat(64), name: 'Test phone', platform: 'android', appVersion: 'test' }
const endpoint = 'https://server.example'

function fixture({ loseCreate = false, loseRequest = false, reject = 0 } = {}) {
  let saved: ServerConnection = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  let detail: ServerConversationDetail | undefined
  const mutations: string[] = []
  const storage = { load: async () => structuredClone(saved), save: async (value: ServerConnection) => { saved = structuredClone(value) } }
  const transport: typeof fetch = async (input, init) => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    if (path === 'status') return Response.json({ id: deviceId, authenticationMode: 'account', member, registrationStatus: 'approved' })
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    if (path === 'member/conversations' && init?.method === 'POST') {
      const { id, title, projectId } = JSON.parse(String(init.body))
      assert.equal(saved.pendingConversations?.length, 1)
      assert.equal(saved.pendingConversations?.[0].id, id)
      assert.equal(saved.pendingConversations?.[0].projectId, projectId)
      assert.equal(saved.pendingConversations?.[0].requestId, undefined)
      mutations.push('create')
      detail = { id, title, projectId, revision: 0, createdAt: '2026-12-23', updatedAt: '2026-12-23', turns: [] }
      if (loseCreate) throw new Error('lost creation receipt')
      return Response.json(detail)
    }
    if (detail && path === `member/conversations/${detail.id}/requests`) {
      const { requestId, revision, prompt } = JSON.parse(String(init?.body))
      assert.deepEqual(saved.pendingConversations, [{ id: detail.id, projectId: detail.projectId, requestId }])
      assert.equal(revision, detail.revision)
      mutations.push('send')
      if (reject) return Response.json({ message: 'request rejected' }, { status: reject })
      detail.turns.push({ requestId, prompt, state: 'running', createdAt: '2026-12-23', updatedAt: '2026-12-23', result: null, error: null })
      detail.revision++
      if (loseRequest) throw new Error('lost request receipt')
      return Response.json({ requestId, state: 'running', revision: detail.revision })
    }
    if (detail && path === `member/conversations/${detail.id}`) return Response.json(detail)
    throw new Error('Unexpected request: ' + path)
  }
  const reopen = () => new ServerConnectionClient(storage, async () => device, transport)
  return { client: reopen(), reopen, mutations }
}

const noPendingUpdate = () => undefined

test('first send derives a title, persists both identities in order and uses the authoritative revision', async () => {
  const { client, mutations } = fixture()
  const id = randomUUID(), requestId = randomUUID(), projectId = randomUUID()
  const prompt = '  一起整理这份\n  资料  '
  await createChatConversation(client, projectId, id, conversationTitle(prompt), noPendingUpdate)
  const detail = await client.conversation(id, projectId)
  assert.equal(detail.title, '一起整理这份 资料')
  assert.equal(detail.revision, 0)
  await submitChatTurn(client, projectId, id, { requestId, revision: detail.revision, prompt: prompt.trim() }, noPendingUpdate)
  const received = await client.conversation(id, projectId)
  assert.equal(received.turns[0].requestId, requestId)
  assert.deepEqual(mutations, ['create', 'send'])
  assert.equal(await client.pendingConversation(projectId), undefined)
  assert.equal(conversationTitle('🙂'.repeat(70)), '🙂'.repeat(60))
})

test('lost creation receipt requires confirming that original identity before submitting the preserved draft', async () => {
  const { client, reopen, mutations } = fixture({ loseCreate: true })
  const id = randomUUID()
  await assert.rejects(createChatConversation(client, null, id, '新对话', noPendingUpdate))
  const restarted = reopen(), marker = await restarted.pendingConversation(null)
  assert.equal(marker?.id, id)
  assert.equal(marker?.requestId, undefined)
  const detail = await restarted.conversation(id, null)
  assert.equal(confirmsPendingChat(detail, marker!), true)
  await restarted.clearPendingConversation(id)
  assert.deepEqual(mutations, ['create'])
  await submitChatTurn(restarted, null, id, { requestId: randomUUID(), revision: detail.revision, prompt: 'unsent draft' }, noPendingUpdate)
  assert.deepEqual(mutations, ['create', 'send'])
})

test('lost request receipt can reopen and reconcile without sending twice', async () => {
  const { client, reopen, mutations } = fixture({ loseRequest: true })
  const id = randomUUID(), requestId = randomUUID()
  await createChatConversation(client, null, id, '会话', noPendingUpdate)
  await assert.rejects(submitChatTurn(client, null, id, { requestId, revision: 0, prompt: 'one request' }, noPendingUpdate))
  const restarted = reopen(), marker = await restarted.pendingConversation(null)
  assert.equal(marker?.requestId, requestId)
  const detail = await restarted.conversation(id, null)
  assert.equal(confirmsPendingChat(detail, marker!), true)
  assert.equal(confirmsPendingChat(detail, { id, requestId: randomUUID() }), false)
  await restarted.clearPendingConversation(id, requestId)
  assert.deepEqual(mutations, ['create', 'send'])
})

test('explicit rejection releases the pending marker; HTTP timeout preserves it', async () => {
  for (const reject of [409, 408]) {
    const { client, mutations } = fixture({ reject })
    const id = randomUUID(), requestId = randomUUID()
    await createChatConversation(client, null, id, '会话', noPendingUpdate)
    await assert.rejects(submitChatTurn(client, null, id, { requestId, revision: 0, prompt: 'one request' }, noPendingUpdate))
    const pending = await client.pendingConversation(null)
    assert.equal(pending?.requestId, reject === 408 ? requestId : undefined)
    const detail = await client.conversation(id, null)
    assert.equal(confirmsPendingChat(detail, { id, requestId }), false)
    assert.deepEqual(mutations, ['create', 'send'])
  }
})
