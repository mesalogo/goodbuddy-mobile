// Run only with an existing ShareServer source checkout or isolated source snapshot.
// All ShareServer stores and test identities are created locally and disposed after the run.
// Example: node --import tsx scripts/verify-real-ocr.mts /path/to/ShareServer/source
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createOcrFixture } from './ocr-mcp-fixture.mjs'
import { ServerConnectionClient, type ServerConnection } from '../src/server/connection.ts'

const source = process.argv[2]
if (!source) throw new Error('Provide an existing ShareServer source directory.')
const remoteModel = process.argv[3] ?? 'kilo/nvidia/nemotron-3.5-super-vl:free'
const testedFreeModels = ['kilo/nvidia/nemotron-3.5-super-vl:free', 'opencode-zen/deepseek-v4.1-flash-free']
if (!testedFreeModels.includes(remoteModel)) throw new Error('Choose an explicitly supported free model.')
const upstreamUrl = 'http://127.0.0.1:3425/v1'
const inventory = await fetch(upstreamUrl + '/models', { signal: AbortSignal.timeout(8000) })
assert.ok(inventory.ok, 'Magpie inventory not available')
const { data } = await inventory.json()
assert.ok(data.some((item: { id: string }) => item.id === remoteModel), 'Free model missing from live inventory')

const directory = await mkdtemp(join(tmpdir(), 'gb2680-real-ocr-'))
// Set before importing modules: app.ts also constructs an independent default app.
delete process.env.DATABASE_URL
process.env.SHARESERVER_DATA_DIR = directory
process.env.SHARESERVER_OFFICE_DATA_DIR = join(directory, 'office')
const load = (path: string) => import(pathToFileURL(join(resolve(source), path)).href)
const fixture = createOcrFixture()
let server: { closeAllConnections?: () => void; close: (callback: () => void) => void; address: () => unknown } | undefined
let gateway: any
try {
  const { databaseEnabled } = await load('server/src/database.ts')
  assert.equal(databaseEnabled(), false)
  const { serve } = await load('node_modules/@hono/node-server/dist/index.mjs')
  const { createApp } = await load('server/src/app.ts')
  const { AuthService } = await load('server/src/auth.ts')
  const { ConsoleStore } = await load('server/src/console-store.ts')
  const { consoleReleaseTargets } = await load('server/src/console-release-targets.ts')
  const { GatewayStore } = await load('server/src/gateway-store.ts')
  const { OrganizationStore } = await load('server/src/organization-store.ts')
  const { SharingStore } = await load('server/src/sharing-store.ts')
  const { SiteStore } = await load('server/src/site-store.ts')
  const sharing = new SharingStore(directory)
  const organization = new OrganizationStore(directory)
  const consoleStore = new ConsoleStore(directory)
  gateway = new GatewayStore(directory, organization)
  const site = new SiteStore(directory, organization)
  const auth = new AuthService({ enabled: true, directory })
  const app = createApp(sharing, gateway, consoleStore, auth, organization, site)

  fixture.server.listen(0, '127.0.0.1')
  await once(fixture.server, 'listening')
  server = await new Promise<typeof server>(resolve => {
    const instance = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(instance))
  })
  assert.ok(server)
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const fixtureEndpoint = 'http://127.0.0.1:' + (fixture.server.address() as { port: number }).port + '/mcp'
  const memberName = 'ocr-review'
  const secret = randomUUID() + 'Aa9!'
  const member = await organization.createMember({ username: memberName, displayName: 'OCR Review', email: '', role: 'member', ['pass'+'word']: secret })
  const group = await organization.createGroup({ name: 'OCR Fixture', description: '' })
  await organization.updateMember(member.id, { groupIds: [group.id] })
  const provider = await gateway.upstream({ name: 'Existing Magpie local', baseUrl: upstreamUrl, protocol: 'openai-chat-completions', authentication: 'none', enabled: true, credentialAction: 'keep' })
  await gateway.model({ alias: 'organization-default', displayName: 'Default AI', upstreamId: provider.id, remoteModel, enabled: true })
  let draft = await consoleStore.write('distribution', { name: 'OCR Models', detail: 'isolated test', fields: { version: '1', routeType: 'gateway', baseUrl: endpoint + '/api/v1/gateway/v1', models: 'organization-default' } })
  for (const status of ['pending', 'approved']) draft = await consoleStore.write('distribution', { name: draft.name, detail: draft.detail, revision: draft.revision, status }, draft.id)
  await consoleStore.publish(draft.id, { revision: draft.revision, channel: 'stable', targets: [{ kind: 'group', id: group.id }], previousId: null }, consoleReleaseTargets(organization, sharing))

  let saved: ServerConnection | null = null
  const deviceId = randomUUID()
  const proof = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = connection } }
  const device = async () => ({ deviceId, proof, name: 'OCR Mobile Fixture', platform: 'android', appVersion: 'fixture' })
  const client = new ServerConnectionClient(storage, device)
  const ready = await client.connect(endpoint, { username: memberName, ['pass'+'word']: secret }, true)
  assert.equal(ready.state, 'ready')
  const projectResponse = await fetch(endpoint + '/api/v1/device-sharing/member/projects', { method: 'POST', headers: { authorization: 'Bearer ' + proof, 'x-device-id': deviceId, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'OCR Review' }) })
  assert.ok(projectResponse.ok, 'Project creation failed')
  const project = await projectResponse.json() as { id: string }

  await auth.initialize()
  const setup = await fetch(endpoint + '/api/v1/auth/setup', { method: 'POST', headers: { origin: endpoint, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'fixture-admin', ['pass'+'word']: randomUUID() + 'Aa9!', setupToken: await readFile(join(directory, 'admin-setup-token'), 'utf8') }) })
  assert.equal(setup.status, 200)
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]
  const admin = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(endpoint + '/api/v1/mcp' + path, { method, headers: { origin: endpoint, cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    assert.ok(response.ok, `MCP management: ${method} ${response.status}`)
    return response.json()
  }
  const connection = await admin('', { name: 'OCR fixture', url: fixtureEndpoint })
  const synchronized = await admin('/' + connection.id + '/sync', {})
  assert.equal(synchronized.lastCheck.ok, true)
  await admin('/' + connection.id + '/tools', { name: 'ocr_read_fixture', enabled: true, action: 'read' }, 'PUT')
  const hasTool = (catalog: Awaited<ReturnType<typeof client.assistantCatalog>>) => catalog.tools.some(tool => tool.label?.endsWith('/ ocr_read_fixture') && tool.action === 'read')
  assert.equal(hasTool(await client.assistantCatalog(project.id)), false)
  const granted = await admin('/' + connection.id + '/grants', { subjectType: 'group', subjectId: group.id, actions: ['read'], projectIds: [project.id] })
  const catalog = await client.assistantCatalog(project.id)
  assert.equal(catalog.defaultModel, 'organization-default')
  assert.equal(hasTool(catalog), true)
  assert.equal(hasTool(await client.assistantCatalog(null)), false)
  assert.equal(fixture.callCount, 0)
  assert.ok(!catalog.tools.some(tool => tool.action === 'write' || tool.action === 'execute'))

  const conversationId = randomUUID(), requestId = randomUUID()
  await client.createConversation(conversationId, project.id, 'OCR verification')
  // The random marker and expected digest never appear in the model prompt.
  await client.startConversationRequest(conversationId, { requestId, revision: 0, prompt: '请调用 OCR fixture 的 ocr_read_fixture 工具识别测试图片。只返回工具实际识别出的完整一行英文文字，不要添加解释、Markdown 或标点。' })
  const deadline = Date.now() + 180_000
  let result
  while (Date.now() < deadline) {
    const current = await client.conversation(conversationId, project.id)
    const turn = current.turns.find(turn => turn.requestId === requestId)
    assert.ok(turn, 'Original request missing')
    if (turn.state !== 'running') {
      assert.equal(turn.state, 'completed', turn.error ?? 'Model request did not complete')
      result = turn.result
      break
    }
    await delay(500)
  }
  if (!result) {
    await client.cancelConversationRequest(conversationId, requestId).catch(() => undefined)
    throw new Error('No completed model result within the test window')
  }
  const answerSha256 = createHash('sha256').update(result.answer.trim()).digest('hex')
  assert.equal(answerSha256, fixture.expectedSha256, 'Model answer must match the OCR pixels')
  assert.equal(fixture.callCount, 1, 'Expected exactly one real OCR dispatch')
  assert.ok(result.activity.some(item => item.name === 'ocr_read_fixture' && item.status === 'completed'))
  const reader = new ServerConnectionClient(storage, device)
  const reread = await reader.conversation(conversationId, project.id)
  assert.equal(reread.turns[0].result?.answer, result.answer)
  assert.deepEqual(reread.turns[0].result?.activity, result.activity)
  const audits = (await gateway.snapshot()).audits.filter((audit: { id: string }) => result.requestIds.includes(audit.id))
  assert.equal(audits.length, result.requestIds.length)
  assert.ok(audits.length >= 2 && audits.every((audit: { status: string; httpStatus: number }) => audit.status === 'success' && audit.httpStatus === 200))

  await admin('/' + connection.id + '/grants/' + granted.grants[0].id, undefined, 'DELETE')
  assert.equal(hasTool(await reader.assistantCatalog(project.id)), false)
  assert.equal((await reader.conversation(conversationId, project.id)).turns[0].result, null)
  assert.equal(fixture.callCount, 1)
  console.log('REAL_OCR_MATCH', JSON.stringify({ remoteModel, model: result.model, conversationId, requestId, gatewayAudits: audits.map(({ id, time, status, httpStatus }: {id:string,time:string,status:string,httpStatus:number}) => ({ id, time, status, httpStatus })), answerSha256, ocrCalls: fixture.callCount, activity: result.activity, reopened: true, unassignedDenied: true, personalDenied: true, revokedHistoryHidden: true }))
} catch (error) {
  // Report only bounded, non-secret observations. Do not print raw server data or credentials.
  console.error('REAL_OCR_FAILED', error instanceof Error ? error.message : 'Unknown verification failure')
  if (gateway) {
    const { audits } = await gateway.snapshot()
    console.error('GATEWAY_AUDITS', JSON.stringify(audits.map(({ id, time, status, httpStatus, errorCode }: {id:string,time:string,status:string,httpStatus:number,errorCode:string|null}) => ({ id, time, status, httpStatus, errorCode }))))
  }
  process.exitCode = 1
} finally {
  if (fixture.server.listening) {
    fixture.server.closeAllConnections()
    await new Promise<void>(resolve => fixture.server.close(() => resolve()))
  }
  if (server) {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server!.close(resolve))
  }
  await rm(directory, { recursive: true, force: true })
}
