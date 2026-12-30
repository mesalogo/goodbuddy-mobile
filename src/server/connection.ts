import { z } from 'zod'

const memberSchema = z.object({ id: z.string().min(1), username: z.string().min(1), displayName: z.string() })
const pendingConversationSchema = z.object({ id: z.string().uuid(), requestId: z.string().uuid().optional(), projectId: z.string().nullable() })
const pendingRevisionSchema = z.object({ projectId: z.string().nullable(), resourceId: z.string(), baseVersionId: z.string(), operationId: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const pendingReceiveSchema = z.object({ projectId: z.string().nullable(), operationId: z.string().uuid(), filename: z.string(), size: z.number().int().positive().max(10 * 1024 * 1024), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const receiveReceiptSchema = z.object({ resourceId: z.string().uuid(), projectId: z.string().nullable(), versionId: z.string(), filename: z.string(), size: z.number(), sha256: z.string() })
const capturedReceiveSchema = z.object({sourceId:z.string().uuid(),operationId:z.string().uuid(),projectId:z.string().nullable(),filename:z.string(),size:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/),target:z.enum(['resource','note']),receipt:receiveReceiptSchema.optional(),noteOperation:z.object({noteId:z.string().uuid(),entryId:z.string().uuid(),revision:z.number().int().nonnegative(),plainText:z.string().min(1).max(4000)}).optional()})
export type CapturedReceive = z.infer<typeof capturedReceiveSchema>
const requestMaterialRefSchema = z.object({id:z.string().uuid(),name:z.string(),mimeType:z.string(),size:z.number().int().positive().max(64_000),sha256:z.string().regex(/^[a-f0-9]{64}$/),source:z.literal('local-file'),scope:z.literal('current-request')})
export type CurrentRequestMaterial = z.infer<typeof requestMaterialRefSchema> & {text:string}
const workspaceProviderSchema=z.object({id:z.string(),name:z.string()})
const workspaceDescriptorSchema=z.object({id:z.string(),name:z.string(),host:z.string(),hostKey:z.string(),agentInstallationId:z.string(),agentBinaryDigest:z.string(),workspaceIdentity:z.string(),generation:z.number().int().positive(),paths:z.array(z.string()),access:z.literal('read-only'),state:z.literal('ready')})
const workspaceReadSchema=z.object({requestId:z.string(),providerId:z.string(),workspace:workspaceDescriptorSchema,relativePath:z.string(),content:z.string(),size:z.number().int().nonnegative().max(32_000),digest:z.string().regex(/^sha256:[a-f0-9]{64}$/),closed:z.literal(true)})
export type WorkspaceProvider=z.infer<typeof workspaceProviderSchema>
export type ServerWorkspace=z.infer<typeof workspaceDescriptorSchema>
export type WorkspaceRead=z.infer<typeof workspaceReadSchema>
const taskArtifactSchema=z.object({resourceId:z.string(),versionId:z.string(),sha256:z.string(),filename:z.string(),size:z.number().int().nonnegative()})
const taskSchema=z.object({id:z.string().uuid(),conversationId:z.string().uuid(),projectId:z.string().nullable(),title:z.string(),instructions:z.string(),origin:z.literal('user'),provider:z.literal('server-assistant'),requestId:z.string().uuid(),jobId:z.string().uuid(),runId:z.string().uuid(),status:z.enum(['running','waiting_user','waiting_approval','completed','failed','cancelled','interrupted']),createdAt:z.string(),updatedAt:z.string(),artifactOperationId:z.string().uuid(),artifact:taskArtifactSchema.optional(),error:z.string().nullable()})
export type ServerTask=z.infer<typeof taskSchema>
const taskAttentionSchema=taskSchema.extend({conversationTitle:z.string()})
export type TaskAttention=z.infer<typeof taskAttentionSchema>
const selectedSourceSchema = z.object({ resourceId: z.string(), versionId: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
export type SelectedServerSource = z.infer<typeof selectedSourceSchema>
export type PendingResourceReceive = z.infer<typeof pendingReceiveSchema>
const noteScopeSchema = z.string().uuid().nullable()
const noteIdSchema = z.string().uuid()
const selectedNoteSchema = z.object({noteId:noteIdSchema,entryId:noteIdSchema,revision:z.number().int().positive()})
export type SelectedServerNote = z.infer<typeof selectedNoteSchema>
const noteSourceSelectionSchema = z.object({conversationId:noteIdSchema,requestId:noteIdSchema,part:z.enum(['prompt','answer'])})
const noteSourceSchema = noteSourceSelectionSchema.extend({conversationTitle:z.string(),capturedAt:z.string()})
const noteLinkSchema = z.object({noteId:noteIdSchema,entryId:noteIdSchema,title:z.string(),source:noteSourceSchema})
export type NoteSourceSelection = z.infer<typeof noteSourceSelectionSchema>
export type NoteLink = z.infer<typeof noteLinkSchema>
const noteAttachmentSchema = z.discriminatedUnion('state',[z.object({state:z.literal('unavailable')}),selectedSourceSchema.extend({state:z.literal('ready'),version:z.object({resourceId:z.string(),id:z.string(),filename:z.string(),size:z.number().int().nonnegative().max(10*1024*1024),sha256:z.string(),createdAt:z.string(),download:z.boolean()})})])
const noteEntrySchema = z.object({ id:noteIdSchema,noteId:noteIdSchema,authorId:z.string(),plainText:z.string(),source:noteSourceSchema.optional(),attachment:noteAttachmentSchema.optional(),revision:z.number().int().positive(),createdAt:z.string(),updatedAt:z.string() })
const noteSummarySchema = z.object({ id:noteIdSchema,ownerId:z.string(),projectId:noteScopeSchema,title:z.string(),revision:z.number().int().nonnegative(),createdAt:z.string(),updatedAt:z.string(),preview:z.string(),entryCount:z.number().int().nonnegative() })
const noteDetailSchema = noteSummarySchema.extend({ entries:z.array(noteEntrySchema) })
const pendingNoteSchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('create'),projectId:noteScopeSchema,noteId:noteIdSchema,title:z.string().min(1).max(120)}),
  z.object({kind:z.literal('append'),projectId:noteScopeSchema,noteId:noteIdSchema,entryId:noteIdSchema,revision:z.number().int().nonnegative(),plainText:z.string().min(1).max(4000),attachment:selectedSourceSchema.optional()}),
  z.object({kind:z.literal('capture'),projectId:noteScopeSchema,noteId:noteIdSchema,entryId:noteIdSchema,revision:z.number().int().nonnegative(),source:noteSourceSelectionSchema})
])
export type ServerNote = z.infer<typeof noteSummarySchema>
export type ServerNoteDetail = z.infer<typeof noteDetailSchema>
export type PendingNote = z.infer<typeof pendingNoteSchema>
function matchesNoteOperation(note: ServerNoteDetail, operation: PendingNote) {
  if (operation.kind === 'create') return note.title === operation.title
  const entry = note.entries.find(row => row.id === operation.entryId)
  if (!entry) return false
  if (operation.kind === 'capture') return entry.source?.conversationId === operation.source.conversationId && entry.source.requestId === operation.source.requestId && entry.source.part === operation.source.part
  if (entry.plainText !== operation.plainText) return false
  if (!operation.attachment) return !entry.attachment
  const ref = entry.attachment
  return ref?.state === 'unavailable' || (ref?.state === 'ready' && ref.resourceId === operation.attachment.resourceId && ref.versionId === operation.attachment.versionId && ref.sha256 === operation.attachment.sha256)
}
const connectionSchema = z.object({
  endpoint: z.string(), deviceId: z.string().uuid(), proof: z.string().regex(/^[a-f0-9]{64}$/),
  username: z.string().min(1), memberId: z.string().min(1).optional(), preferredProjectId: z.string().min(1).nullable().optional(), pendingConversations: z.array(pendingConversationSchema).optional(), preferredModel: z.string().min(1).max(200).optional(), pendingRevision: pendingRevisionSchema.optional(), pendingReceive: pendingReceiveSchema.optional(), pendingNote: pendingNoteSchema.optional(), capturedReceive:capturedReceiveSchema.optional()
}).strict()
const statusSchema = z.object({
  id: z.string(), authenticationMode: z.literal('account'), member: memberSchema,
  registrationStatus: z.enum(['approved', 'pending', 'disabled', 'rejected'])
})
const sessionSchema = z.object({ authenticated: z.literal(true), deviceId: z.string(), member: memberSchema })
const projectSchema = z.object({ id: z.string().min(1), name: z.string(), description: z.string(), ownerId: z.string(), updatedAt: z.string() })
const resourceSchema = z.object({ id: z.string().min(1), name: z.string(), kind: z.enum(['document', 'knowledge', 'capability']), version: z.number(), updatedAt: z.string() })
const resourceVersionSchema = z.object({ id: z.string(), filename: z.string(), size: z.number().int().nonnegative().max(10 * 1024 * 1024), sha256: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.string() })
const resourceDetailsSchema = z.object({ resource: resourceSchema, permissions: z.array(z.enum(['discover','read','download','edit','answer'])), current: resourceVersionSchema.nullable() })
const resourcePreviewSchema = z.object({ resourceId: z.string(), versionId: z.string(), text: z.string(), truncated: z.boolean(), textEditable: z.boolean() })
const revisionReceiptSchema = resourceVersionSchema.omit({ createdAt: true }).extend({ resourceId: z.string() })
export type ServerResourceDetail = z.infer<typeof resourceDetailsSchema>
export type ServerResourceVersion = z.infer<typeof resourceVersionSchema>
export type ServerResourcePreview = z.infer<typeof resourcePreviewSchema>
export type PendingResourceRevision = z.infer<typeof pendingRevisionSchema>
const officeDocumentSchema = z.object({ id:z.string().regex(/^[a-f0-9]{32}$/), name:z.string(), revision:z.number().int().positive(), size:z.number().int().nonnegative(), digest:z.string().regex(/^[a-f0-9]{64}$/), state:z.string(), owner:z.object({kind:z.string(),id:z.string()}).optional(), permissions:z.object({read:z.boolean(),edit:z.boolean(),manage:z.boolean()}) })
const officePreviewSchema = z.object({id:z.string(),revision:z.number().int(),digest:z.string(),text:z.string(),truncated:z.boolean()})
export type ServerOfficeDocument = z.infer<typeof officeDocumentSchema>
export type ServerOfficePreview = z.infer<typeof officePreviewSchema>
const assistantSkillSchema = z.object({ versionId: z.string(), name: z.string(), version: z.string() })
const assistantCatalogSchema = z.object({ canReceiveTaskArtifact:z.boolean().optional(), models: z.array(z.object({ alias: z.string(), name: z.string(), available: z.boolean() })), defaultModel: z.string().nullable(), modelIssue: z.string().nullable(), skills: z.array(assistantSkillSchema.extend({ description: z.string() })).optional(), tools: z.array(z.object({ name: z.string(), label: z.string().optional(), action: z.enum(['read', 'write', 'execute']) })) })
const assistantAnswerSchema = z.object({ answer: z.string(), question:z.object({id:z.string().uuid(),text:z.string()}).optional(), model: z.string(), projectId: z.string().nullable(), sources: z.array(z.object({ id: z.string(), name: z.string(), filename: z.string(), versionId: z.string(), sha256: z.string().optional() })), skillRefs: z.array(assistantSkillSchema).optional(), noteRefs:z.array(selectedNoteSchema).optional(),materialRefs:z.array(requestMaterialRefSchema).optional(), activity: z.array(z.object({ name: z.string(), status: z.enum(['completed', 'denied', 'failed']) })), requestIds: z.array(z.string()) })
const conversationSummarySchema = z.object({ id: z.string().uuid(), projectId: z.string().nullable(), title: z.string(), createdAt: z.string(), updatedAt: z.string(), revision: z.number().int().nonnegative() })
const turnStateSchema = z.enum(['running', 'completed', 'failed', 'cancelled', 'unknown'])
const conversationDetailSchema = conversationSummarySchema.extend({ workspaceReads:z.array(workspaceReadSchema).optional(),tasks:z.array(taskSchema).optional(), turns: z.array(z.object({ requestId: z.string().uuid(),taskId:z.string().uuid().optional(),taskRunId:z.string().uuid().optional(),taskContinuation:z.boolean().optional(),answeredQuestionId:z.string().uuid().optional(), prompt: z.string(), model: z.string().optional(), selectedSources: z.array(selectedSourceSchema).optional(), selectedNotes:z.array(selectedNoteSchema).optional(),materials:z.array(requestMaterialRefSchema).optional(), state: turnStateSchema, createdAt: z.string(), updatedAt: z.string(), preview: z.string().optional(), result: assistantAnswerSchema.nullable(), error: z.string().nullable() })) })
const requestReceiptSchema = z.object({ requestId: z.string().uuid(), state: turnStateSchema, revision: z.number().optional() })
export type ServerConversation = z.infer<typeof conversationSummarySchema>
export type ServerConversationDetail = z.infer<typeof conversationDetailSchema>
export type ServerAssistantCatalog = z.infer<typeof assistantCatalogSchema>
export type ServerAssistantAnswer = z.infer<typeof assistantAnswerSchema>
export type ServerProject = z.infer<typeof projectSchema>
export type ServerResource = z.infer<typeof resourceSchema>

export type ServerConnection = z.infer<typeof connectionSchema>
export type ServerMember = z.infer<typeof memberSchema>
export type ServerReadiness = { state: 'pending' | 'disabled' | 'rejected' | 'ready'; member: ServerMember }

export function serverEndpoint(input: string): string {
  let url: URL
  try { url = new URL(input.trim()) } catch { throw new Error('请输入有效的 Server 地址和端口。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('请输入 Server 的 HTTP(S) 地址和端口，不含路径或账号凭据。')
  }
  return url.origin
}

export function parseMobilePairing(value: string) {
  let raw: unknown
  try { raw = JSON.parse(value) } catch { throw new Error('二维码不是有效的 GoodBuddy 接入码。') }
  const fields = { kind: z.literal('goodbuddy-mobile-enrollment'), endpoint: z.string(), code: z.string().regex(/^[a-f0-9]{32}$/), expiresAt: z.string() }
  const parsed = z.discriminatedUnion('version', [
    z.object({ version: z.literal(1), ...fields }).strict(),
    z.object({ version: z.literal(2), ...fields, member: memberSchema.strict() }).strict()
  ]).safeParse(raw)
  if (!parsed.success || !Number.isFinite(Date.parse(parsed.data.expiresAt)) || Date.parse(parsed.data.expiresAt) <= Date.now()) {
    throw new Error('GoodBuddy 接入码无效或已过期。')
  }
  const pairing = { endpoint: serverEndpoint(parsed.data.endpoint), code: parsed.data.code }
  return parsed.data.version === 2 ? { ...pairing, member: parsed.data.member } : pairing
}

export function decodeConnection(value: string): ServerConnection {
  let raw: unknown
  try { raw = JSON.parse(value) } catch { throw new Error('保存的 Server 接入信息不可用。') }
  const parsed = connectionSchema.safeParse(raw)
  if (!parsed.success) throw new Error('保存的 Server 接入信息不可用。')
  return { ...parsed.data, endpoint: serverEndpoint(parsed.data.endpoint) }
}

export class ServerConnectionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

export interface ServerConnectionStorage {
  load(): Promise<ServerConnection | null>
  save(connection: ServerConnection): Promise<void>
  clear?(): Promise<void>
}

type Credentials = { username: string; password: string; pairingCode?: string }
type DeviceIdentity = { deviceId: string; proof: string; name: string; platform: string; appVersion: string }

export class ServerConnectionClient {
  private operation: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: ServerConnectionStorage, private readonly newDevice: () => Promise<DeviceIdentity>, private readonly fetcher: typeof fetch = fetch) {}

  async stored() { await this.operation; return this.storage.load() }

  forgetConnection(): Promise<void> {
    return this.serialize(async () => {
      const saved = await this.storage.load()
      if (!saved) return
      if (saved.pendingConversations?.length || saved.pendingRevision || saved.pendingReceive || saved.pendingNote || saved.capturedReceive) {
        throw new Error('请先核对原 Server 尚未确认的操作结果。')
      }
      if (!this.storage.clear) throw new Error('设备安全存储不支持移除接入信息。')
      await this.storage.clear()
    })
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.operation.then(action)
    this.operation = result.catch(() => undefined)
    return result
  }

  private async request(connection: ServerConnection, path: string, body?: unknown, timeoutMs = 15_000, method = body === undefined ? 'GET' : 'POST') {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try { return await this.requestOnce(connection, path, body, controller.signal, method) }
    finally { clearTimeout(timeout) }
  }

  private async requestOnce(connection: ServerConnection, path: string, body: unknown, signal: AbortSignal, method: string) {
    let response: Response
    try {
      response = await this.fetcher(connection.endpoint + '/api/v1/device-sharing/' + path, {
        method, redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + connection.proof, 'X-Device-Id': connection.deviceId, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch { throw new ServerConnectionError(0, 'RESULT_UNKNOWN', path === 'member/assistant/answer' || path.includes('/requests') || path.endsWith('/revise-text') ? '请求结果未知，请勿自动重发。' : '连接中断，请先刷新原设备状态。') }
    if (response.redirected) throw new ServerConnectionError(0, 'REDIRECT', 'Server 地址发生重定向，请重新确认。')
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null
      const code = typeof error?.code === 'string' ? error.code : 'SERVER_ERROR'
      const messages: Record<string, string> = {
        ACCOUNT_AUTHENTICATION_FAILED: '成员账号或密码错误，或成员已停用。',
        DEVICE_PENDING: '等待管理员批准。', DEVICE_DISABLED: '设备已停用。', DEVICE_REJECTED: '设备申请已拒绝。',
        DEVICE_ACCOUNT_UNAVAILABLE: '成员绑定已改变或停用，请重新确认身份。',
        DEVICE_ACCOUNT_REQUIRED: '请使用原成员账号重新注册设备。',
        DEVICE_CREDENTIAL_INVALID: '设备尚未注册或凭据已失效，请重新认证。',
        PAIRING_INVALID: '接入码无效、已过期或已使用，请先刷新原设备状态。',
        PAIRING_IDENTITY_MISMATCH: '请使用发起配对的成员账号。'
      }
      throw new ServerConnectionError(response.status, code, Object.hasOwn(messages, code) ? messages[code] : (path.startsWith('member/assistant') || path.startsWith('member/conversations') || path.startsWith('member/resources') || path.startsWith('member/projects') || path.startsWith('member/office') || path.startsWith('member/notes') || path.startsWith('member/workspaces') || path.startsWith('member/tasks')) && typeof error?.message === 'string' ? error.message : 'Server 返回 ' + response.status + '，请检查接入状态。')
    }
    try { return await response.json() as unknown } catch { throw new ServerConnectionError(0, 'INVALID_RESPONSE', 'Server 返回无法识别的结果，请刷新设备状态。') }
  }

  connect(endpointInput: string, credentials: Credentials, confirmHttp: boolean): Promise<ServerReadiness> {
    return this.serialize(() => this.enroll(endpointInput, credentials, confirmHttp))
  }

  connectWithPairing(endpointInput: string, code: string, member: ServerMember, confirmHttp: boolean): Promise<ServerReadiness> {
    return this.serialize(async () => {
      const endpoint = serverEndpoint(endpointInput)
      if (endpoint.startsWith('http:') && !confirmHttp) throw new Error('请确认当前内网地址的信任方式后再接入。')
      if (!/^[a-f0-9]{32}$/.test(code)) throw new Error('接入码无效，请重新扫描。')
      const previous = await this.storage.load()
      if (previous && (previous.endpoint !== endpoint || previous.username.toLowerCase() !== member.username.toLowerCase() || (previous.memberId && previous.memberId !== member.id))) {
        throw new Error('已有其他账号或组织接入信息，请先完成原连接接续。')
      }
      const fresh = await this.newDevice()
      const connection = { ...(previous ?? { endpoint, deviceId: fresh.deviceId, proof: fresh.proof }), username: member.username, memberId: member.id }
      // The QR is short-lived; retain the device identity, never the sign-in code.
      await this.storage.save(connection)
      const registration = statusSchema.parse(await this.request(connection, 'devices/register', {
        id: connection.deviceId, name: fresh.name, platform: fresh.platform, appVersion: fresh.appVersion,
        authentication: { mode: 'mobile-pairing', code, memberId: member.id }
      }))
      if (registration.id !== connection.deviceId || registration.member.id !== member.id || registration.member.username.toLowerCase() !== member.username.toLowerCase()) {
        throw new Error('Server 返回的设备或成员身份不匹配。')
      }
      await this.storage.save({ ...connection, username: registration.member.username })
      return this.readStatus()
    })
  }

  private async enroll(endpointInput: string, credentials: Credentials, confirmHttp: boolean): Promise<ServerReadiness> {
    const endpoint = serverEndpoint(endpointInput)
    if (endpoint.startsWith('http:') && !confirmHttp) throw new Error('请确认当前内网地址的信任方式后再接入。')
    const previous = await this.storage.load()
    if (previous && previous.endpoint !== endpoint) throw new Error('已有 Server 接入信息，请先完成原连接的接续。')
    if (previous && previous.username.toLowerCase() !== credentials.username.toLowerCase()) throw new Error('请使用当前设备原账号接续。')
    const fresh = await this.newDevice()
    const connection: ServerConnection = previous ?? { endpoint, deviceId: fresh.deviceId, proof: fresh.proof, username: credentials.username }
    // Persist the operation identity before sending an enrollment that can succeed remotely.
    await this.storage.save(connection)
    const registration = statusSchema.parse(await this.request(connection, 'devices/register', {
      id: connection.deviceId, name: fresh.name, platform: fresh.platform, appVersion: fresh.appVersion,
      authentication: { mode: 'account', username: credentials.username, password: credentials.password },
      ...(credentials.pairingCode ? { mobileEnrollmentCode: credentials.pairingCode } : {})
    }))
    if (registration.id !== connection.deviceId || registration.member.username.toLowerCase() !== credentials.username.toLowerCase() || (connection.memberId && connection.memberId !== registration.member.id)) {
      throw new Error('Server 返回的设备或成员身份不匹配。')
    }
    await this.storage.save({ ...connection, username: registration.member.username, memberId: registration.member.id })
    return this.readStatus()
  }

  refresh(): Promise<ServerReadiness> {
    return this.serialize(() => this.readStatus())
  }

  private async readyConnection() {
    const readiness = await this.readStatus()
    if (readiness.state !== 'ready') throw new Error('需要已获批准的成员身份。')
    const connection = await this.storage.load()
    if (!connection || connection.memberId !== readiness.member.id) throw new Error('Server 成员身份不匹配。')
    return connection
  }

  projects(): Promise<ServerProject[]> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      return z.object({ projects: z.array(projectSchema) }).parse(await this.request(connection, 'member/projects')).projects
    })
  }

  setPreferredProject(projectId: string | null): Promise<void> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      if (projectId !== null) {
        const { projects } = z.object({ projects: z.array(projectSchema) }).parse(await this.request(connection,'member/projects'))
        if (!projects.some(project=>project.id===projectId)) throw new Error('此项目当前不可访问。')
      }
      await this.storage.save({...connection,preferredProjectId:projectId})
    })
  }

  projectResources(projectId: string | null): Promise<ServerResource[]> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const path = projectId === null ? 'member/resources' : 'member/projects/' + encodeURIComponent(projectId) + '/resources'
      return z.object({ resources: z.array(resourceSchema) }).parse(await this.request(connection, path)).resources
    })
  }

  private resourcePath(projectId: string | null, id: string) {
    return (projectId === null ? 'member/resources/' : 'member/projects/' + encodeURIComponent(projectId) + '/resources/') + encodeURIComponent(id)
  }
  resourceDetails(projectId: string | null, id: string): Promise<ServerResourceDetail> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const detail = resourceDetailsSchema.parse(await this.request(connection, this.resourcePath(projectId,id) + '/details'))
      if (detail.resource.id !== id) throw new Error('Server 资料身份不匹配。')
      return detail
    })
  }
  resourcePreview(projectId: string | null, id: string, versionId: string): Promise<ServerResourcePreview> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const result = resourcePreviewSchema.parse(await this.request(connection, this.resourcePath(projectId,id) + '/preview?version=' + encodeURIComponent(versionId)))
      if (result.resourceId !== id || result.versionId !== versionId) throw new Error('Server 预览版本不匹配。')
      return result
    })
  }
  resourceBytes(projectId: string | null, id: string, version: ServerResourceVersion, digest: (bytes: Uint8Array) => Promise<string>): Promise<Uint8Array> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(),60_000)
      try {
        const response = await this.fetcher(connection.endpoint + '/api/v1/device-sharing/' + this.resourcePath(projectId,id) + '/content?version=' + encodeURIComponent(version.id), { redirect: 'error', signal: controller.signal, headers: { Authorization: 'Bearer ' + connection.proof, 'X-Device-Id': connection.deviceId } })
        if (!response.ok || response.redirected) throw new ServerConnectionError(response.status, 'RESOURCE_DOWNLOAD_FAILED', '资料获取失败，请核对下载权限。')
        if (response.headers.get('x-resource-version') !== version.id || response.headers.get('x-content-sha256') !== version.sha256) throw new Error('Server 文件版本或校验值不匹配。')
        let bytes: Uint8Array
        const reader = response.body?.getReader()
        if (reader) {
          bytes = new Uint8Array(version.size)
          let offset = 0
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (offset + value.byteLength > bytes.length) throw new Error('文件大小与版本不匹配。')
              bytes.set(value, offset); offset += value.byteLength
            }
          } finally { await reader.cancel().catch(() => undefined) }
          if (offset !== bytes.length) throw new Error('文件大小与版本不匹配。')
        } else {
          const fallback = new Uint8Array(await response.arrayBuffer())
          if (fallback.byteLength !== version.size) throw new Error('文件大小与版本不匹配。')
          bytes = fallback
        }
        if (await digest(bytes) !== version.sha256) throw new Error('文件内容校验失败。')
        return bytes
      } finally { clearTimeout(timeout) }
    })
  }
  officeDocuments(projectId: string | null) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const query = projectId === null ? '' : '?projectId=' + encodeURIComponent(projectId)
      return z.object({enabled:z.boolean(),documents:z.array(officeDocumentSchema)}).parse(await this.request(connection,'member/office'+query))
    })
  }
  attachOfficeDocument(projectId:string,documentId:string) {
    return this.serialize(async () => {
      const connection=await this.readyConnection()
      const row=z.object({projectId:z.string(),documentId:z.string()}).parse(await this.request(connection,'member/projects/'+encodeURIComponent(projectId)+'/office/'+encodeURIComponent(documentId),{}))
      if(row.projectId!==projectId||row.documentId!==documentId)throw new Error('Office 项目引用不匹配。')
      return row
    })
  }
  detachOfficeDocument(projectId: string, documentId: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const path = 'member/projects/' + encodeURIComponent(projectId) + '/office/' + encodeURIComponent(documentId)
      const row = z.object({projectId:z.string(),documentId:z.string(),included:z.literal(false)}).parse(await this.request(connection,path,undefined,15_000,'DELETE'))
      if (row.projectId !== projectId || row.documentId !== documentId) throw new Error('Office 项目引用不匹配。')
      return row
    })
  }
  private officePath(projectId:string|null,document:ServerOfficeDocument,kind:'preview'|'content') {
    return 'member/office/'+encodeURIComponent(document.id)+'/'+kind+'?'+new URLSearchParams({revision:String(document.revision),...(projectId===null?{}:{projectId})})
  }
  officePreview(projectId:string|null,document:ServerOfficeDocument) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(), row=officePreviewSchema.parse(await this.request(connection,this.officePath(projectId,document,'preview'),undefined,60_000))
      if(row.id!==document.id||row.revision!==document.revision||row.digest!==document.digest)throw new Error('Office 预览版本不匹配。')
      return row
    })
  }
  officeBytes(projectId:string|null,document:ServerOfficeDocument,digest:(bytes:Uint8Array)=>Promise<string>) {
    return this.serialize(async()=>{
      if(document.size>20*1024*1024)throw new Error('手机获取 Office 文稿最大 20 MiB。')
      const connection=await this.readyConnection(), controller=new AbortController(), timer=setTimeout(()=>controller.abort(),60_000)
      try {
        const response=await this.fetcher(connection.endpoint+'/api/v1/device-sharing/'+this.officePath(projectId,document,'content'),{redirect:'error',signal:controller.signal,headers:{Authorization:'Bearer '+connection.proof,'X-Device-Id':connection.deviceId}})
        if(!response.ok||response.redirected)throw new ServerConnectionError(response.status,'OFFICE_DOWNLOAD_FAILED','Office 文稿获取失败，请核对权限。')
        if(response.headers.get('x-office-revision')!==String(document.revision)||response.headers.get('x-content-sha256')!==document.digest)throw new Error('Office 文件版本不匹配。')
        const reader=response.body?.getReader();if(!reader)throw new Error('Server 未返回文稿。')
        const bytes=new Uint8Array(document.size);let offset=0
        try { while(true){const {done,value}=await reader.read();if(done)break;if(offset+value.length>bytes.length)throw new Error('文稿大小不匹配。');bytes.set(value,offset);offset+=value.length} } finally {await reader.cancel().catch(()=>undefined)}
        if(offset!==bytes.length||await digest(bytes)!==document.digest)throw new Error('Office 内容校验失败。')
        return bytes
      } finally {clearTimeout(timer)}
    })
  }
  private receivePath(projectId: string | null) {
    return (projectId === null ? 'member' : 'member/projects/' + encodeURIComponent(projectId)) + '/receive-resource'
  }
  clearUnacceptedCapturedReceive(operationId:string) {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), value=connection.capturedReceive
      if(!value || value.operationId!==operationId || value.receipt || connection.pendingReceive?.operationId===operationId)throw new Error('原文件接收结果尚未确认。')
      await this.storage.save({...connection,capturedReceive:undefined})
    })
  }
  async capturedReceive() { return (await this.stored())?.capturedReceive }
  rememberCapturedReceive(input: CapturedReceive) {
    return this.serialize(async () => {
      const connection = await this.readyConnection(), value = capturedReceiveSchema.parse(input)
      const existing = connection.capturedReceive
      if (existing && JSON.stringify(existing)!==JSON.stringify(value)) throw new Error('请先接续原现场材料。')
      await this.storage.save({...connection,capturedReceive:value})
    })
  }
  rememberCapturedNote(operationId:string, noteOperation:NonNullable<CapturedReceive['noteOperation']>) {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), value=connection.capturedReceive
      if(!value || value.operationId!==operationId || !value.receipt)throw new Error('原文件接收未确认。')
      if(value.noteOperation && JSON.stringify(value.noteOperation)!==JSON.stringify(noteOperation))throw new Error('请先核对原笔记操作。')
      await this.storage.save({...connection,capturedReceive:capturedReceiveSchema.parse({...value,noteOperation})})
    })
  }
  clearUnacceptedCapturedNote(operationId:string,entryId:string) {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), value=connection.capturedReceive
      if(!value || value.operationId!==operationId || value.noteOperation?.entryId!==entryId || connection.pendingNote)throw new Error('原记录结果尚未确认。')
      await this.storage.save({...connection,capturedReceive:{...value,noteOperation:undefined}})
    })
  }
  resolveCapturedNote() {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), value=connection.capturedReceive
      if(!value?.noteOperation || !value.receipt)throw new Error('暂无待核对笔记。')
      const op=value.noteOperation
      const note=this.checkedNote(await this.request(connection,this.notePath(value.projectId,'/'+encodeURIComponent(op.noteId))),value.projectId,op.noteId)
      const selection={kind:'append' as const,projectId:value.projectId,noteId:op.noteId,entryId:op.entryId,revision:op.revision,plainText:op.plainText,attachment:{resourceId:value.receipt.resourceId,versionId:value.receipt.versionId,sha256:value.receipt.sha256}}
      if(!matchesNoteOperation(note,selection))throw new Error('原记录尚未确认，请按原身份接续。')
      await this.storage.save({...connection,capturedReceive:undefined,...(connection.pendingNote?.kind==='append'&&connection.pendingNote.entryId===op.entryId?{pendingNote:undefined}:{})})
      return note
    })
  }
  finishCapturedReceive(operationId: string) {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), existing=connection.capturedReceive
      if (!existing || existing.operationId!==operationId || !existing.receipt || existing.noteOperation) throw new Error('请先核对原现场材料接收。')
      await this.storage.save({...connection,capturedReceive:undefined})
    })
  }
  readCapturedReceipt(projectId:string|null,operationId:string) {
    return this.serialize(async () => {
      const connection=await this.readyConnection(), value=connection.capturedReceive
      if (!value || value.projectId!==projectId || value.operationId!==operationId) throw new Error('原现场材料操作不匹配。')
      const result=receiveReceiptSchema.parse(await this.request(connection,this.receivePath(projectId)+'/'+encodeURIComponent(operationId)))
      if(result.resourceId!==operationId||result.sha256!==value.sha256||result.filename!==value.filename||result.size!==value.size||result.projectId!==projectId)throw new Error('原现场材料接收回执不匹配。')
      await this.storage.save({...connection,capturedReceive:{...value,receipt:result},...(connection.pendingReceive?.operationId===operationId?{pendingReceive:undefined}:{})})
      return result
    })
  }
  async pendingResourceReceive() { return (await this.stored())?.pendingReceive }
  private async acceptReceive(connection: ServerConnection, pending: PendingResourceReceive, raw: unknown) {
    const result = receiveReceiptSchema.parse(raw)
    if (result.resourceId !== pending.operationId || result.projectId !== pending.projectId || result.filename !== pending.filename || result.size !== pending.size || result.sha256 !== pending.sha256) throw new Error('原资料接收回执不匹配。')
    await this.storage.save({ ...connection, pendingReceive: undefined, ...(connection.capturedReceive?.operationId===pending.operationId?{capturedReceive:{...connection.capturedReceive,receipt:result}}:{}) })
    return result
  }
  receiveResource(projectId: string | null, operationId: string, filename: string, bytes: Uint8Array, sha256: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const pending = pendingReceiveSchema.parse({ projectId, operationId, filename, size: bytes.byteLength, sha256 })
      if (connection.pendingReceive && JSON.stringify(connection.pendingReceive) !== JSON.stringify(pending)) throw new Error('请先核对原资料接收。')
      const previous = connection.pendingReceive
      await this.storage.save({ ...connection, pendingReceive: pending })
      const path = this.receivePath(projectId) + '?' + new URLSearchParams({ operationId, filename, sha256 })
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(),60_000)
      try {
        let response: Response
        try {
          response = await this.fetcher(connection.endpoint + '/api/v1/device-sharing/' + path, { method:'POST', redirect:'error', signal:controller.signal, headers:{ Authorization:'Bearer ' + connection.proof, 'X-Device-Id':connection.deviceId, 'Content-Type':'application/octet-stream' }, body: new Uint8Array(bytes).buffer })
        } catch { throw new ServerConnectionError(0,'RESULT_UNKNOWN','资料接收结果未知，请核对原操作。') }
        if (response.redirected) throw new ServerConnectionError(0,'RESULT_UNKNOWN','资料接收地址发生变化，请核对原操作。')
        if (!response.ok) {
          const error = await response.json().catch(() => null) as {message?:string}|null
          if (!previous && response.status < 500) await this.storage.save({ ...connection, pendingReceive: undefined })
          throw new ServerConnectionError(response.status,'RESOURCE_RECEIVE_FAILED',error?.message ?? '资料接收失败。')
        }
        return await this.acceptReceive(connection,pending,await response.json())
      } finally { clearTimeout(timeout) }
    })
  }
  resolveResourceReceive(resume = false) {
    return this.serialize(async () => {
      const connection = await this.readyConnection(), pending = connection.pendingReceive
      if (!pending) return undefined
      const path = this.receivePath(pending.projectId) + '/' + encodeURIComponent(pending.operationId)
      const result = await this.request(connection,resume ? path + '/resume' : path,resume ? {} : undefined)
      return this.acceptReceive(connection,pending,result)
    })
  }
  async pendingResourceRevision() { return (await this.stored())?.pendingRevision }
  reviseResource(projectId: string | null, id: string, baseVersionId: string, operationId: string, value: string, sha256: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const pending = pendingRevisionSchema.parse({ projectId, resourceId: id, operationId, baseVersionId, sha256 })
      if (connection.pendingRevision) throw new Error('请先核对原文稿修改结果。')
      await this.storage.save({ ...connection, pendingRevision: pending })
      try {
        const receipt = revisionReceiptSchema.parse(await this.request(connection, this.resourcePath(projectId,id) + '/revise-text', { operationId, baseVersionId, text: value }))
        if (receipt.id !== operationId || receipt.resourceId !== id || receipt.sha256 !== sha256) throw new Error('保存回执不匹配，请核对原版本。')
        await this.storage.save({ ...connection, pendingRevision: undefined })
        return receipt
      } catch (error) {
        if (error instanceof ServerConnectionError && error.status > 0 && error.status < 500) await this.storage.save({ ...connection, pendingRevision: undefined })
        throw error
      }
    })
  }
  resolveResourceRevision() {
    return this.serialize(async () => {
      const connection = await this.readyConnection(), pending = connection.pendingRevision
      if (!pending) return undefined
      const path = this.resourcePath(pending.projectId,pending.resourceId)
      const result = revisionReceiptSchema.parse(await this.request(connection, path + '/revision-receipt?operationId=' + encodeURIComponent(pending.operationId)))
      if (result.id !== pending.operationId || result.resourceId !== pending.resourceId || result.sha256 !== pending.sha256) throw new Error('原文稿版本尚未核对。')
      await this.storage.save({ ...connection, pendingRevision: undefined })
      return result
    })
  }
  private async readAssistantCatalog(connection: ServerConnection, projectId: string | null) {
    const path = 'member/assistant' + (projectId === null ? '' : '?projectId=' + encodeURIComponent(projectId))
    return assistantCatalogSchema.parse(await this.request(connection, path))
  }

  assistantCatalog(projectId: string | null): Promise<ServerAssistantCatalog> {
    return this.serialize(async () => this.readAssistantCatalog(await this.readyConnection(), projectId))
  }

  async preferredModel() {
    return (await this.stored())?.preferredModel
  }

  setPreferredModel(projectId: string | null, model: string | undefined) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      if (model) {
        const catalog = await this.readAssistantCatalog(connection, projectId)
        if (!catalog.models.some(option => option.alias === model && option.available)) throw new Error('所选模型未获当前授权或不可用。')
      }
      await this.storage.save({ ...connection, preferredModel: model })
    })
  }

  assistantAnswer(projectId: string | null, prompt: string, model?: string): Promise<ServerAssistantAnswer> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const result = assistantAnswerSchema.parse(await this.request(connection, 'member/assistant/answer', { projectId, prompt, ...(model ? { model } : {}) }, 300_000))
      if (result.projectId !== projectId || (model && result.model !== model)) throw new Error('Server 返回的请求范围或模型不匹配。')
      return result
    })
  }

  pendingConversation(projectId: string | null) {
    return this.serialize(async () => {
      const saved = await this.storage.load()
      return saved?.pendingConversations?.find(row => row.projectId === projectId)
    })
  }
  rememberConversation(projectId: string | null, id: string, requestId?: string) {
    return this.serialize(async () => {
      const saved = await this.storage.load()
      if (!saved) throw new Error('请先连接 Server。')
      const existing = saved.pendingConversations?.find(row => row.projectId === projectId)
      if (existing && (existing.id !== id || existing.requestId !== requestId)) throw new Error('请先核对原请求。')
      await this.storage.save({ ...saved, pendingConversations: [...(saved.pendingConversations ?? []).filter(row => row.projectId !== projectId), pendingConversationSchema.parse({ projectId, id, requestId })] })
    })
  }
  clearPendingConversation(id: string, requestId?: string) {
    return this.serialize(async () => {
      const saved = await this.storage.load()
      if (!saved?.pendingConversations?.some(row => row.id === id && row.requestId === requestId)) return
      await this.storage.save({ ...saved, pendingConversations: saved.pendingConversations.filter(row => row.id !== id || row.requestId !== requestId) })
    })
  }

  workspaceProviders(projectId:string|null) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(), query=projectId===null?'':'?projectId='+encodeURIComponent(projectId)
      return z.object({providers:z.array(workspaceProviderSchema)}).parse(await this.request(connection,'member/workspaces'+query)).providers
    })
  }
  workspaces(projectId:string|null,providerId:string) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(),query=projectId===null?'':'?projectId='+encodeURIComponent(projectId)
      return z.object({workspaces:z.array(workspaceDescriptorSchema)}).parse(await this.request(connection,'member/workspaces/'+encodeURIComponent(providerId)+query,undefined,60_000)).workspaces
    })
  }
  readWorkspace(projectId:string|null,providerId:string,workspace:ServerWorkspace,relativePath:string,requestId:string,digest:(bytes:Uint8Array)=>Promise<string>,conversationId?:string) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(),query=projectId===null?'':'?projectId='+encodeURIComponent(projectId)
      const prefix=conversationId?'member/conversations/'+encodeURIComponent(conversationId)+'/workspaces/':'member/workspaces/'
      const row=workspaceReadSchema.parse(await this.request(connection,prefix+encodeURIComponent(providerId)+'/read'+(conversationId?'':query),{requestId,workspace,relativePath},90_000))
      if(row.providerId!==providerId||row.requestId!==requestId||row.relativePath!==relativePath||JSON.stringify(row.workspace)!==JSON.stringify(workspace))throw new Error('原工作区读取身份不匹配。')
      const bytes=new TextEncoder().encode(row.content)
      if(bytes.length!==row.size||'sha256:'+await digest(bytes)!==row.digest)throw new Error('原工作区文件校验失败。')
      return row
    })
  }
  private notePath(projectId: string | null, tail = '', search?: string) {
    const query = new URLSearchParams()
    if (projectId !== null) query.set('projectId',projectId)
    if (search) query.set('query',search)
    return 'member/notes' + tail + (query.toString() ? '?' + query.toString() : '')
  }
  private checkedNote(data: unknown, projectId: string | null, noteId: string) {
    const note = noteDetailSchema.parse(data)
    if (note.id !== noteId || note.projectId !== projectId || note.entryCount !== note.entries.length || note.entries.some(entry => entry.noteId !== noteId)) throw new Error('Server 笔记身份或范围不匹配。')
    return note
  }
  notes(projectId: string | null, query = '') {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const rows = z.object({notes:z.array(noteSummarySchema)}).parse(await this.request(connection,this.notePath(projectId,'',query))).notes
      if (rows.some(row => row.projectId !== projectId)) throw new Error('Server 笔记范围不匹配。')
      return rows
    })
  }
  note(projectId: string | null, noteId: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      return this.checkedNote(await this.request(connection,this.notePath(projectId,'/'+encodeURIComponent(noteId))),projectId,noteId)
    })
  }
  pendingNote() { return this.serialize(async () => (await this.storage.load())?.pendingNote) }
  saveNote(input: PendingNote) {
    return this.serialize(async () => {
      const operation = pendingNoteSchema.parse(input), connection = await this.readyConnection()
      if (connection.pendingNote && JSON.stringify(connection.pendingNote) !== JSON.stringify(operation)) throw new Error('请先核对原笔记操作。')
      const saved = {...connection,pendingNote:operation}
      await this.storage.save(saved)
      const tail = operation.kind === 'create' ? '' : '/'+encodeURIComponent(operation.noteId)+'/entries'
      const body = operation.kind === 'create' ? {id:operation.noteId,title:operation.title} : {id:operation.entryId,revision:operation.revision,...(operation.kind === 'capture' ? {source:operation.source} : {plainText:operation.plainText,...(operation.attachment?{attachment:operation.attachment}:{})})}
      try {
        const note = this.checkedNote(await this.request(connection,this.notePath(operation.projectId,tail),body),operation.projectId,operation.noteId)
        if (!matchesNoteOperation(note,operation)) throw new Error('原笔记操作尚未确认，请核对后按原身份接续。')
        await this.storage.save({...saved,pendingNote:undefined})
        return note
      } catch (error) {
        if (!connection.pendingNote && error instanceof ServerConnectionError && error.status >= 400 && error.status < 500 && error.status !== 408) await this.storage.save({...saved,pendingNote:undefined})
        throw error
      }
    })
  }
  resolveNote() {
    return this.serialize(async () => {
      const connection = await this.readyConnection(), operation = connection.pendingNote
      if (!operation) return null
      const note = this.checkedNote(await this.request(connection,this.notePath(operation.projectId,'/'+encodeURIComponent(operation.noteId))),operation.projectId,operation.noteId)
      if (!matchesNoteOperation(note,operation)) throw new Error('原笔记操作尚未确认，请核对后按原身份接续。')
      await this.storage.save({...connection,pendingNote:undefined})
      return note
    })
  }
  noteLinks(conversationId: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const rows = z.object({links:z.array(noteLinkSchema)}).parse(await this.request(connection,'member/conversations/'+encodeURIComponent(conversationId)+'/note-links')).links
      if (rows.some(row => row.source.conversationId !== conversationId)) throw new Error('原会话引用不匹配。')
      return rows
    })
  }
  conversations(projectId: string | null): Promise<ServerConversation[]> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const path = 'member/conversations' + (projectId === null ? '' : '?projectId=' + encodeURIComponent(projectId))
      const rows = z.object({ conversations: z.array(conversationSummarySchema) }).parse(await this.request(connection, path)).conversations
      if (rows.some(row => row.projectId !== projectId)) throw new Error('Server 会话范围不匹配。')
      return rows
    })
  }
  createConversation(id: string, projectId: string | null, title: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const row = conversationSummarySchema.parse(await this.request(connection, 'member/conversations', { id, projectId, title }))
      if (row.id !== id || row.projectId !== projectId) throw new Error('Server 会话身份不匹配。')
      return row
    })
  }
  conversation(id: string, projectId: string | null): Promise<ServerConversationDetail> {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const row = conversationDetailSchema.parse(await this.request(connection, 'member/conversations/' + encodeURIComponent(id)))
      if (row.id !== id || row.projectId !== projectId || row.turns.some(turn => turn.result && turn.result.projectId !== projectId)) throw new Error('Server 会话身份或范围不匹配。')
      return row
    })
  }
  startConversationRequest(id: string, input: { requestId: string; revision: number; prompt: string; model?: string; selectedSources?: SelectedServerSource[]; selectedNotes?: SelectedServerNote[]; materials?:CurrentRequestMaterial[];task?:{id:string;title:string;continue?:true;questionId?:string} }) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const row = requestReceiptSchema.parse(await this.request(connection, 'member/conversations/' + encodeURIComponent(id) + '/requests', input))
      if (row.requestId !== input.requestId) throw new Error('Server 请求身份不匹配。')
      return row
    })
  }
  attentionTasks(projectId:string|null) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(),query=projectId===null?'':'?projectId='+encodeURIComponent(projectId)
      const rows=z.object({tasks:z.array(taskAttentionSchema)}).parse(await this.request(connection,'member/tasks/attention'+query)).tasks
      if(rows.some(row=>row.projectId!==projectId))throw new Error('任务空间不匹配。')
      return rows
    })
  }
  cancelTask(conversationId:string,taskId:string,projectId:string|null) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(),row=taskSchema.parse(await this.request(connection,'member/conversations/'+encodeURIComponent(conversationId)+'/tasks/'+encodeURIComponent(taskId)+'/cancel',{}))
      if(row.id!==taskId||row.conversationId!==conversationId||row.projectId!==projectId)throw new Error('原任务身份不匹配。')
      return row
    })
  }
  acceptTaskArtifact(conversationId:string,taskId:string,projectId:string|null,requestId?:string) {
    return this.serialize(async()=>{
      const connection=await this.readyConnection(),row=taskSchema.parse(await this.request(connection,'member/conversations/'+encodeURIComponent(conversationId)+'/tasks/'+encodeURIComponent(taskId)+'/accept-artifact',requestId?{requestId}:{},60_000))
      if(row.id!==taskId||row.conversationId!==conversationId||row.projectId!==projectId)throw new Error('原任务身份不匹配。')
      return row
    })
  }
  cancelConversationRequest(id: string, requestId: string) {
    return this.serialize(async () => {
      const connection = await this.readyConnection()
      const row = requestReceiptSchema.parse(await this.request(connection, 'member/conversations/' + encodeURIComponent(id) + '/requests/' + encodeURIComponent(requestId) + '/cancel', {}))
      if (row.requestId !== requestId) throw new Error('Server 请求身份不匹配。')
      return row
    })
  }

  private async readStatus(): Promise<ServerReadiness> {
    const connection = await this.storage.load()
    if (!connection) throw new Error('请先连接 Server。')
    const status = statusSchema.parse(await this.request(connection, 'status'))
    if (status.id !== connection.deviceId || status.member.username.toLowerCase() !== connection.username.toLowerCase() || (connection.memberId && status.member.id !== connection.memberId)) throw new Error('Server 成员或设备身份已变化，请重新认证。')
    if (status.registrationStatus !== 'approved') {
      await this.storage.save({ ...connection, username: status.member.username, memberId: status.member.id })
      return { state: status.registrationStatus, member: status.member }
    }
    const session = sessionSchema.parse(await this.request(connection, 'member/session'))
    if (session.deviceId !== connection.deviceId || session.member.id !== status.member.id) throw new Error('Server 成员会话身份不匹配。')
    await this.storage.save({ ...connection, username: session.member.username, memberId: session.member.id })
    return { state: 'ready', member: session.member }
  }
}
