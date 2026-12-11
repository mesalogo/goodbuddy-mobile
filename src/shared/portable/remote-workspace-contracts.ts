import {z} from 'zod'
import {agentIdentifierSchema,utf8ByteLength,utf8StringSchema} from './agent-protocol/contracts'

// Exact Desktop workspace schema subset (dfcf861).
export const REMOTE_WORKSPACE_LIMITS = {
  maximumAbsolutePathBytes: 4096,
  maximumRelativePathBytes: 4096,
  maximumPathSegmentBytes: 255,
  maximumDirectoryEntriesPerPage: 1000,
  maximumReadBytes: 4 * 1024 * 1024,
  maximumWriteBytes: 16 * 1024 * 1024,
  maximumSearchQueryBytes: 4096,
  maximumSearchMatchesPerPage: 1000,
  maximumSearchSnippetBytes: 16 * 1024,
  maximumGitStatusEntries: 10_000,
  maximumGitDiffBytes: 4 * 1024 * 1024,
  maximumChangeSetFiles: 1000,
  maximumChangeSetBytes: 64 * 1024 * 1024
} as const

const workspaceGenerationSchema = z.number().int().min(1).max(0xffff_ffff)

export const remoteAbsolutePathSchema = utf8StringSchema(
  REMOTE_WORKSPACE_LIMITS.maximumAbsolutePathBytes,
  { minimumBytes: 1, label: 'Remote absolute path' }
).superRefine((value, context) => {
  if (value.includes('\0')) {
    context.addIssue({
      code: 'custom',
      message: 'Remote path cannot contain NUL'
    })
  }
  if (!value.startsWith('/')) {
    context.addIssue({
      code: 'custom',
      message: 'Remote path must be an absolute POSIX path'
    })
  }
})

export const remoteRelativePathSchema = utf8StringSchema(
  REMOTE_WORKSPACE_LIMITS.maximumRelativePathBytes,
  { label: 'Workspace-relative path' }
).superRefine((value, context) => {
  if (
    value.includes('\0') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/u.test(value)
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Workspace path must be a relative POSIX path'
    })
    return
  }
  const segments = value.split('/')
  if (
    value !== '' &&
    segments.some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        utf8ByteLength(segment) >
          REMOTE_WORKSPACE_LIMITS.maximumPathSegmentBytes
    )
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Workspace path contains an invalid or oversized segment'
    })
  }
})

export const remoteWorkspaceCapabilitySchema = z.enum([
  'list',
  'stat',
  'read-text',
  'write-text-atomic',
  'apply-change-set',
  'search',
  'git-status',
  'git-diff'
])

export const REMOTE_WORKSPACE_READ_CAPABILITIES = [
  'list',
  'stat',
  'read-text',
  'search'
] as const

export const remoteWorkspaceHandleSchema = z
  .object({
    workspaceId: agentIdentifierSchema,
    workspaceIdentity: agentIdentifierSchema,
    canonicalDisplayPath: remoteAbsolutePathSchema,
    access: z.enum(['read-only', 'read-write']),
    git: z.enum([
      'available',
      'not-a-repository',
      'unavailable'
    ]),
    capabilities: z.array(remoteWorkspaceCapabilitySchema).max(16),
    generation: workspaceGenerationSchema
  })
  .strict()
  .superRefine((handle, context) => {
    if (new Set(handle.capabilities).size !== handle.capabilities.length) {
      context.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'Workspace capabilities must be unique'
      })
    }
    if (
      handle.access === 'read-only' &&
      handle.capabilities.some(
        (capability) =>
          capability === 'write-text-atomic' ||
          capability === 'apply-change-set'
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'Read-only workspace cannot advertise write capabilities'
      })
    }
  })

const remoteWorkspaceReferenceFields = {
  workspaceId: agentIdentifierSchema,
  generation: workspaceGenerationSchema
} as const

const remoteWorkspacePathFields = {
  ...remoteWorkspaceReferenceFields,
  relativePath: remoteRelativePathSchema
} as const

export const remoteWorkspaceValidateRequestSchema = z
  .object({
    remoteRootPath: remoteAbsolutePathSchema,
    requestedAccess: z.enum(['read-only', 'read-write']),
    requiredCapabilities: z
      .array(remoteWorkspaceCapabilitySchema)
      .max(16)
  })
  .strict()
  .superRefine((request, context) => {
    if (
      new Set(request.requiredCapabilities).size !==
      request.requiredCapabilities.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['requiredCapabilities'],
        message: 'Required capabilities must be unique'
      })
    }
  })

export const remoteWorkspaceValidateResultSchema = z
  .object({
    handle: remoteWorkspaceHandleSchema,
    validatedAt: z.string().datetime({ offset: true })
  })
  .strict()

export const remoteWorkspaceOpenRequestSchema = z
  .object({
    workspaceIdentity: agentIdentifierSchema,
    requestedAccess: z.enum(['read-only', 'read-write'])
  })
  .strict()

export const remoteWorkspaceOpenResultSchema =
  remoteWorkspaceHandleSchema

export const remoteWorkspaceResumeRequestSchema = z
  .object({
    ...remoteWorkspaceReferenceFields,
    workspaceIdentity: agentIdentifierSchema
  })
  .strict()

export const remoteWorkspaceResumeResultSchema = z
  .object({
    resumed: z.boolean(),
    handle: remoteWorkspaceHandleSchema
  })
  .strict()

export const remoteWorkspaceCloseRequestSchema = z
  .object(remoteWorkspaceReferenceFields)
  .strict()

export const remoteWorkspaceCloseResultSchema = z
  .object({
    workspaceId: agentIdentifierSchema,
    generation: workspaceGenerationSchema,
    closed: z.literal(true)
  })
  .strict()
