import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ServerConnectionClient, ServerConnectionError, parseMobilePairing, type ServerConnection } from '../src/server/connection.ts'

const endpoint = 'https://server.example'
const member = { id: 'member-one', username: 'member-one', displayName: 'Member One' }
const deviceId = '4066e1d0-3704-4a2d-a29f-78b0c8b7b2c1'
const device = { deviceId, proof: 'a'.repeat(64), name: 'Phone', platform: 'android', appVersion: 'test' }
const credentials = { username: member.username, password: 'fixture-only-1234', pairingCode: 'b'.repeat(32) }
const status = (registrationStatus: string) => ({ id: deviceId, authenticationMode: 'account', member, registrationStatus })

test('removes only the saved connection and preserves unconfirmed operation identities', async () => {
  const original: ServerConnection = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  let saved: ServerConnection | null = { ...original, pendingConversations: [{ id: randomUUID(), requestId: randomUUID(), projectId: null }] }
  const client = new ServerConnectionClient({ load: async () => saved, save: async connection => { saved = connection }, clear: async () => { saved = null } }, async () => device, async () => { throw new Error('forget must not call the Server') })
  const pending = structuredClone(saved)
  await assert.rejects(client.forgetConnection(), /尚未确认/)
  assert.deepEqual(saved, pending)
  saved = original
  await client.forgetConnection()
  assert.equal(await client.stored(), null)
  await client.forgetConnection()
})

test('preserves device identity before registration, recovers a lost reply and reopens the same member', async () => {
  let saved: ServerConnection | null = null
  let calls = 0
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const transport: typeof fetch = async (input, init) => {
    calls++
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer '+device.proof)
    assert.equal(init?.redirect, 'error')
    assert.equal(saved?.deviceId, deviceId)
    if (String(input).endsWith('/devices/register')) {
      assert.equal(JSON.parse(String(init?.body)).mobileEnrollmentCode, credentials.pairingCode)
      throw new Error('lost response')
    }
    if (String(input).endsWith('/status')) return Response.json(status('approved'))
    return Response.json({ authenticated: true, deviceId, member })
  }
  const client = new ServerConnectionClient(storage, async () => device, transport)
  await assert.rejects(client.connect(endpoint, credentials, false), (error: unknown) => error instanceof ServerConnectionError && error.code === 'RESULT_UNKNOWN')
  assert.equal(calls, 1)
  assert.equal(JSON.stringify(await storage.load()).includes(credentials.password), false)
  const reopened = new ServerConnectionClient(storage, async () => { throw new Error('unexpected new identity') }, transport)
  assert.deepEqual(await reopened.refresh(), { state: 'ready', member })
  assert.equal(calls, 3)
  assert.equal((await storage.load())?.memberId, member.id)
  await assert.rejects(reopened.connect('https://different.example', credentials, false))
  assert.equal(calls, 3)
})

test('pending status stays distinct from a ready member session, then observes disablement', async () => {
  let saved: ServerConnection | null = null
  let current = 'pending'
  let sessionCalls = 0
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = connection } }
  const client = new ServerConnectionClient(storage, async () => device, async input => {
    if (String(input).endsWith('/member/session')) {
      sessionCalls++
      return Response.json({ authenticated: true, deviceId, member })
    }
    return Response.json(status(current))
  })
  assert.deepEqual(await client.connect(endpoint, credentials, false), { state: 'pending', member })
  assert.equal(sessionCalls, 0)
  current = 'approved'
  assert.equal((await client.refresh()).state, 'ready')
  current = 'disabled'
  assert.equal((await client.refresh()).state, 'disabled')
  assert.equal(sessionCalls, 1)
})

test('accepts the server canonical account casing after enrollment and lost-response recovery', async () => {
  let saved: ServerConnection | null = null
  let loseReply = true
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const client = new ServerConnectionClient(storage, async () => device, async input => {
    if (String(input).endsWith('/devices/register') && loseReply) throw new Error('lost response')
    if (String(input).endsWith('/member/session')) return Response.json({ authenticated: true, deviceId, member })
    return Response.json(status('approved'))
  })
  await assert.rejects(client.connect(endpoint, { ...credentials, username: member.username.toUpperCase() }, false))
  assert.equal((await client.refresh()).member.id, member.id)
  assert.equal((await storage.load())?.username, member.username)
  loseReply = false
  assert.equal((await client.connect(endpoint, { ...credentials, username: member.username.toUpperCase(), pairingCode: undefined }, false)).state, 'ready')
})

test('reads project resources through the selected scope and rechecks device approval', async () => {
  let saved: ServerConnection | null = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  const project = { id: 'project-a', name: 'Project A', description: '', ownerId: member.id, updatedAt: 'fixture' }
  const resource = { id: 'file-a', name: 'File A', kind: 'document', version: 1, updatedAt: 'fixture' }
  const calls: string[] = []
  let approved = true
  const client = new ServerConnectionClient({ load: async () => saved, save: async connection => { saved = connection } }, async () => device, async input => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    calls.push(path)
    if (path === 'status') return Response.json(status(approved ? 'approved' : 'disabled'))
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    if (path === 'member/projects') return Response.json({ projects: [project] })
    if (path === 'member/projects/project-a/resources') return Response.json({ resources: [resource] })
    if (path === 'member/resources') return Response.json({ resources: [] })
    throw new Error('unexpected path')
  })
  assert.deepEqual(await client.projects(), [project])
  assert.deepEqual(await client.projectResources(project.id), [resource])
  assert.deepEqual(await client.projectResources(null), [])
  assert.deepEqual(calls, ['status', 'member/session', 'member/projects', 'status', 'member/session', 'member/projects/project-a/resources', 'status', 'member/session', 'member/resources'])
  approved = false
  await assert.rejects(client.projectResources(project.id), /批准/)
  assert.equal(calls.at(-1), 'status')
})

test('stores the last selected project only after authoritative scope validation', async () => {
  let saved: ServerConnection | null = {endpoint,deviceId,proof:device.proof,username:member.username,memberId:member.id}
  const project={id:'project-a',name:'Project A',description:'',ownerId:member.id,updatedAt:'fixture'}
  const storage={load:async()=>saved,save:async(connection:ServerConnection)=>{saved=connection}}
  const client=new ServerConnectionClient(storage,async()=>device,async input=>{
    if(String(input).endsWith('/status'))return Response.json(status('approved'))
    if(String(input).endsWith('/member/session'))return Response.json({authenticated:true,deviceId,member})
    if(String(input).endsWith('/member/projects'))return Response.json({projects:[project]})
    throw new Error('unexpected path')
  })
  await client.setPreferredProject(project.id)
  assert.equal((await client.stored())?.preferredProjectId,project.id)
  await assert.rejects(client.setPreferredProject('not-authorized'),/不可访问/)
  assert.equal((await client.stored())?.preferredProjectId,project.id)
  await client.setPreferredProject(null)
  assert.equal((await client.stored())?.preferredProjectId,null)
})

test('requires explicit HTTP address confirmation before sending credentials and rejects invalid pairing payloads', async () => {
  const client = new ServerConnectionClient({ load: async () => null, save: async () => { throw new Error('unexpected save') } }, async () => device, async () => { throw new Error('unexpected request') })
  await assert.rejects(client.connect('http://192.168.1.2:8088', credentials, false), /内网地址/)
  const data = { version: 1, kind: 'goodbuddy-mobile-enrollment', endpoint, code: credentials.pairingCode, expiresAt: new Date(Date.now()+60_000).toISOString() }
  assert.deepEqual(parseMobilePairing(JSON.stringify(data)), { endpoint, code: credentials.pairingCode })
  assert.throws(() => parseMobilePairing(JSON.stringify({ ...data, expiresAt: '2020-01-01T00:00:00Z' })))
  assert.throws(() => parseMobilePairing(JSON.stringify({ ...data, endpoint: 'https://server.example/?secret=1' })))
})

test('recovers a version two sign-in QR using the original device, without persisting or resending the code', async () => {
  const code = 'c'.repeat(32)
  const data = { version: 2, kind: 'goodbuddy-mobile-enrollment', endpoint, code, expiresAt: new Date(Date.now()+60_000).toISOString(), member }
  assert.deepEqual(parseMobilePairing(JSON.stringify(data)), { endpoint, code, member })
  assert.throws(() => parseMobilePairing(JSON.stringify({...data,version:1})))
  assert.throws(() => parseMobilePairing(JSON.stringify({...data,member:undefined})))
  let saved: ServerConnection | null = null
  let registrations = 0
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const transport: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer '+device.proof)
    if (String(input).endsWith('/devices/register')) {
      registrations++
      assert.equal(saved?.deviceId, deviceId)
      assert.equal(saved?.memberId, member.id)
      assert.deepEqual(JSON.parse(String(init?.body)).authentication, {mode:'mobile-pairing',code,memberId:member.id})
      throw new Error('registration response lost')
    }
    if (String(input).endsWith('/status')) return Response.json(status('approved'))
    return Response.json({ authenticated: true, deviceId, member })
  }
  const client = new ServerConnectionClient(storage, async () => device, transport)
  await assert.rejects(client.connectWithPairing('http://192.168.1.2:8088',code,member,false), /内网地址/)
  assert.equal(saved,null)
  await assert.rejects(client.connectWithPairing(endpoint,code,member,false), error => error instanceof ServerConnectionError && error.code==='RESULT_UNKNOWN')
  assert.equal(JSON.stringify(saved).includes(code),false)
  const reopened = new ServerConnectionClient(storage, async () => { throw new Error('unexpected new identity') }, transport)
  assert.deepEqual(await reopened.refresh(),{state:'ready',member})
  await assert.rejects(reopened.connectWithPairing(endpoint,code,{...member,id:'different-member'},false), /其他账号/)
  assert.equal(registrations,1)
})


test('uses the organization model default and validates returned scope without replaying unknown answers', async () => {
  let saved: ServerConnection | null = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  const calls: string[] = []
  let loseAnswer = false
  const client = new ServerConnectionClient({ load: async () => saved, save: async connection => { saved = connection } }, async () => device, async (input, init) => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    calls.push(path)
    if (path === 'status') return Response.json(status('approved'))
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    if (path === 'member/assistant?projectId=project-a') return Response.json({ models: [{ alias: 'configured', name: 'Configured', available: true }], defaultModel: 'configured', modelIssue: null, tools: [{ name: 'read_source', action: 'read' }] })
    assert.equal(path, 'member/assistant/answer')
    assert.deepEqual(JSON.parse(String(init?.body)), { projectId: 'project-a', prompt: 'Read my file' })
    if (loseAnswer) throw new Error('lost response')
    return Response.json({ answer: 'Actual response', model: 'configured', projectId: 'project-a', sources: [{ id: 'resource', name: 'File', filename: 'file.txt', versionId: 'v1' }], activity: [{ name: 'read_source', status: 'completed' }], requestIds: ['gateway-request'] })
  })
  assert.equal((await client.assistantCatalog('project-a')).defaultModel, 'configured')
  assert.equal((await client.assistantAnswer('project-a', 'Read my file')).sources[0]?.versionId, 'v1')
  loseAnswer = true
  await assert.rejects(client.assistantAnswer('project-a', 'Read my file'), (error: unknown) => error instanceof ServerConnectionError && error.code === 'RESULT_UNKNOWN')
  assert.equal(calls.filter(path => path === 'member/assistant/answer').length, 2)
})

test('remembers an original pending shared request through app reopen and isolates pending scope', async () => {
  let saved: ServerConnection | null = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const id = 'a56ec896-6ed0-40be-b8a7-b965f1185285', requestId = 'cda978cf-8cfe-4f82-94e1-0b1957e47072'
  const client = new ServerConnectionClient(storage, async () => device, async () => { throw new Error('unexpected network') })
  await client.rememberConversation(null, id, requestId)
  const reopened = new ServerConnectionClient(storage, async () => device, async () => { throw new Error('unexpected network') })
  assert.deepEqual(await reopened.pendingConversation(null), { id, requestId, projectId: null })
  assert.equal(await reopened.pendingConversation('project'), undefined)
  await assert.rejects(reopened.rememberConversation(null, id, '2e3b2b60-14c2-48bd-9391-b13114ac3975'))
  await reopened.clearPendingConversation(id, requestId)
  assert.equal(await reopened.pendingConversation(null), undefined)
})


test('remembers a member device model preference and refuses unavailable selections on refresh', async () => {
  let saved: ServerConnection | null = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  let available = true
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const transport: typeof fetch = async input => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    if (path === 'status') return Response.json(status('approved'))
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    assert.equal(path, 'member/assistant?projectId=project-a')
    return Response.json({ models: [{ alias: 'configured', name: 'Configured', available: true }, { alias: 'alternate', name: 'Alternate', available }], defaultModel: 'configured', modelIssue: null, tools: [] })
  }
  const client = new ServerConnectionClient(storage, async () => device, transport)
  assert.equal(await client.preferredModel(), undefined)
  await client.setPreferredModel('project-a', 'alternate')
  const reopened = new ServerConnectionClient(storage, async () => device, transport)
  assert.equal(await reopened.preferredModel(), 'alternate')
  available = false
  await assert.rejects(reopened.setPreferredModel('project-a', 'alternate'), /未获当前授权/)
  assert.equal((await reopened.assistantCatalog('project-a')).defaultModel, 'configured')
  await reopened.setPreferredModel('project-a', undefined)
  assert.equal(await reopened.preferredModel(), undefined)
})


test('verifies authorized file bytes and recovers a known saved revision after losing the response', async () => {
  let saved: ServerConnection | null = { endpoint, deviceId, proof: device.proof, username: member.username, memberId: member.id }
  const storage = { load: async () => saved, save: async (connection: ServerConnection) => { saved = structuredClone(connection) } }
  const resource = { id: 'resource-a', name: 'Draft', kind: 'document', version: 2, updatedAt: 'fixture' }
  const hash = async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const version = { id: randomUUID(), filename: 'draft.md', size: 8, sha256: await hash(new TextEncoder().encode('Original')), createdAt: 'fixture' }
  const operationId = randomUUID(), text = 'Updated', sha256 = await hash(new TextEncoder().encode(text))
  const receipt = { id: operationId, resourceId: resource.id, filename: 'draft.md', size: 7, sha256 }
  let sent = 0, corrupt = false
  const transport: typeof fetch = async (input, init) => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    if (path === 'status') return Response.json(status('approved'))
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId, member })
    assert.ok(path.startsWith('member/projects/project-a/resources/' + resource.id + '/'))
    if (path.endsWith('/details')) return Response.json({ resource, current: version, permissions: ['read','download','edit'] })
    if (path.includes('/preview?')) return Response.json({ resourceId: resource.id, versionId: version.id, text:'Original',truncated:false,textEditable:true })
    if (path.includes('/content?')) {
      const response = new Response(corrupt ? 'Tampered' : 'Original', { headers: { 'x-resource-version':version.id,'x-content-sha256':version.sha256 } })
      if (!corrupt) Object.defineProperty(response, 'body', { value: null })
      return response
    }
    if (path.endsWith('/revise-text')) { sent++; assert.deepEqual(JSON.parse(String(init?.body)), { operationId, baseVersionId:version.id,text }); assert.equal(saved?.pendingRevision?.operationId,operationId); throw new Error('lost receipt') }
    if (path.includes('/revision-receipt?')) return Response.json(receipt)
    throw new Error('unexpected path')
  }
  const client = new ServerConnectionClient(storage, async () => device, transport)
  assert.deepEqual((await client.resourceDetails('project-a',resource.id)).current,version)
  assert.equal((await client.resourcePreview('project-a',resource.id,version.id)).text,'Original')
  assert.equal(new TextDecoder().decode(await client.resourceBytes('project-a',resource.id,version,hash)),'Original')
  corrupt = true
  await assert.rejects(client.resourceBytes('project-a',resource.id,version,hash),/校验失败/)
  await assert.rejects(client.reviseResource('project-a',resource.id,version.id,operationId,text,sha256), /结果未知/)
  const reopened = new ServerConnectionClient(storage, async () => device, transport)
  assert.equal((await reopened.pendingResourceRevision())?.operationId,operationId)
  await assert.rejects(reopened.reviseResource('project-a',resource.id,version.id,randomUUID(),text,sha256), /核对原文稿/)
  assert.deepEqual(await reopened.resolveResourceRevision(),receipt)
  assert.equal(await reopened.pendingResourceRevision(),undefined)
  assert.equal(sent,1)
})


test('receives the selected file once, recovers the original receipt and sends version references', async () => {
  let saved: ServerConnection | null = {endpoint,deviceId,proof:device.proof,username:member.username,memberId:member.id}
  const storage = {load:async()=>saved,save:async(connection:ServerConnection)=>{saved=structuredClone(connection)}}
  const bytes=new TextEncoder().encode('Original field material'),sha256=createHash('sha256').update(bytes).digest('hex')
  const projectId='project-a',operationId=randomUUID(),versionId=randomUUID(),requestId=randomUUID(),conversationId=randomUUID()
  const receipt={resourceId:operationId,projectId,versionId,filename:'field.txt',size:bytes.length,sha256}
  let writes=0
  const transport:typeof fetch=async(input,init)=>{
    const path=String(input).split('/api/v1/device-sharing/')[1]
    if(path==='status')return Response.json(status('approved'))
    if(path==='member/session')return Response.json({authenticated:true,deviceId,member})
    if(path.startsWith('member/projects/project-a/receive-resource?')){
      writes++;assert.deepEqual(new Uint8Array(init?.body as ArrayBuffer),bytes);assert.equal(saved?.pendingReceive?.operationId,operationId);throw new Error('lost receipt')
    }
    if(path==='member/projects/project-a/receive-resource/'+operationId)return Response.json(receipt)
    if(path==='member/conversations/'+conversationId+'/requests'){
      assert.deepEqual(JSON.parse(String(init?.body)).selectedSources,[{resourceId:operationId,versionId,sha256}]);return Response.json({requestId,state:'running',revision:1})
    }
    throw new Error('unexpected path '+path)
  }
  const client=new ServerConnectionClient(storage,async()=>device,transport)
  await assert.rejects(client.receiveResource(projectId,operationId,'field.txt',bytes,sha256),/结果未知/)
  const reopened=new ServerConnectionClient(storage,async()=>device,transport)
  assert.equal((await reopened.pendingResourceReceive())?.operationId,operationId)
  await assert.rejects(reopened.receiveResource(projectId,randomUUID(),'field.txt',bytes,sha256),/核对原资料/)
  assert.deepEqual(await reopened.resolveResourceReceive(),receipt)
  assert.equal(await reopened.pendingResourceReceive(),undefined)
  assert.equal(writes,1)
  assert.equal((await reopened.startConversationRequest(conversationId,{requestId,revision:0,prompt:'Read material',selectedSources:[{resourceId:operationId,versionId,sha256}]})).requestId,requestId)
})


test('reads and verifies the Office master version within the selected project',async()=>{
  let saved:ServerConnection|null={endpoint,deviceId,proof:device.proof,username:member.username,memberId:member.id}
  const bytes=new TextEncoder().encode('Office fixture'),digest=async(value:Uint8Array)=>createHash('sha256').update(value).digest('hex')
  const document={id:'a'.repeat(32),name:'master.docx',revision:2,size:bytes.length,digest:await digest(bytes),state:'saved',permissions:{read:true,edit:false,manage:false}}
  const client=new ServerConnectionClient({load:async()=>saved,save:async connection=>{saved=connection}},async()=>device,async(input,init)=>{
    const path=String(input).split('/api/v1/device-sharing/')[1]
    if(path==='status')return Response.json(status('approved'))
    if(path==='member/session')return Response.json({authenticated:true,deviceId,member})
    if(path==='member/office?projectId=project-a')return Response.json({enabled:true,documents:[document]})
    if(path==='member/projects/project-a/office/'+document.id){assert.equal(init?.method,'DELETE');return Response.json({projectId:'project-a',documentId:document.id,included:false})}
    assert.ok(path.startsWith('member/office/'+document.id+'/'));assert.ok(path.includes('revision=2'));assert.ok(path.includes('projectId=project-a'))
    if(path.includes('/preview?'))return Response.json({id:document.id,revision:2,digest:document.digest,text:'Office text',truncated:false})
    return new Response(bytes,{headers:{'x-office-revision':'2','x-content-sha256':document.digest}})
  })
  assert.deepEqual((await client.officeDocuments('project-a')).documents,[document])
  assert.equal((await client.officePreview('project-a',document)).text,'Office text')
  assert.deepEqual(await client.officeBytes('project-a',document,digest),bytes)
  assert.equal((await client.detachOfficeDocument('project-a',document.id)).included,false)
})
