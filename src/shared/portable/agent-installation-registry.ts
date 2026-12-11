// Extracted from Desktop remote-environment-registry-contracts.ts and
// componentVersionSchema in agent-installation-contracts.ts.
import { z } from 'zod'

const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+((?:[0-9a-zA-Z-]+)(?:\.[0-9a-zA-Z-]+)*))?$/u
export const componentVersionSchema = z
  .string()
  .max(128)
  .regex(versionPattern)

export const installationRegistryIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,126}[A-Za-z0-9])?$/u)

export const installationRegistryEntrySchema = z
  .object({
    installationId: installationRegistryIdSchema,
    agentVersion: componentVersionSchema,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    arch: z.enum(['x64', 'arm64']),
    protocol: z
      .object({
        major: z.number().int().min(0).max(65_535),
        minor: z.number().int().min(0).max(65_535)
      })
      .strict()
      .optional()
  })
  .strict()

export type InstallationRegistryEntry = z.infer<
  typeof installationRegistryEntrySchema
>

export const installationRegistryStateSchema = z
  .object({
    formatVersion: z.literal(1),
    current: installationRegistryEntrySchema.optional(),
    candidate: installationRegistryEntrySchema.optional()
  })
  .strict()
  .superRefine((state, context) => {
    const entries = [
      state.current,
      state.candidate
    ].filter((entry): entry is InstallationRegistryEntry =>
      entry !== undefined
    )
    const ids = new Map<string, InstallationRegistryEntry>()
    for (const entry of entries) {
      const existing = ids.get(entry.installationId)
      if (
        existing !== undefined &&
        !installationEntryEquals(existing, entry)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['candidate'],
          message: 'Agent installation identity is inconsistent across roles'
        })
      }
      ids.set(entry.installationId, entry)
    }
    if (
      state.current !== undefined &&
      state.candidate !== undefined &&
      state.current.installationId === state.candidate.installationId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['candidate'],
        message: 'Current Agent installation cannot also be the candidate'
      })
    }
  })

export type InstallationRegistryState = z.infer<
  typeof installationRegistryStateSchema
>

const compatibleInstallationRegistryStateSchema = z
  .object({
    formatVersion: z.literal(1),
    current: installationRegistryEntrySchema
      .passthrough()
      .optional(),
    candidate: installationRegistryEntrySchema
      .passthrough()
      .optional()
  })
  .passthrough()
  .superRefine((state, context) => {
    const legacyEntry = [state.current, state.candidate].some(
      (entry) =>
        entry !== undefined &&
        (
          'releaseSequence' in entry ||
          'productVersion' in entry ||
          'binaryDigest' in entry
        )
    )
    if (
      !legacyEntry &&
      !('minimumTrustedReleaseSequence' in state) &&
      !('draining' in state) &&
      !('rollback' in state)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Agent registry is not a recognized legacy format'
      })
    }
  })

export function parseInstallationRegistryState(
  value: unknown
): InstallationRegistryState {
  const current = installationRegistryStateSchema.safeParse(value)
  if (current.success) {
    return current.data
  }
  const compatible =
    compatibleInstallationRegistryStateSchema.parse(value)
  return installationRegistryStateSchema.parse({
    formatVersion: 1,
    ...(compatible.current === undefined
      ? {}
      : {
          current: canonicalInstallationEntry(compatible.current)
        }),
    ...(compatible.candidate === undefined
      ? {}
      : {
          candidate: canonicalInstallationEntry(
            compatible.candidate
          )
        })
  })
}

function canonicalInstallationEntry(
  entry: z.infer<typeof installationRegistryEntrySchema> &
    Record<string, unknown>
): InstallationRegistryEntry {
  return installationRegistryEntrySchema.parse({
    installationId: entry.installationId,
    agentVersion: entry.agentVersion,
    manifestSha256: entry.manifestSha256,
    arch: entry.arch,
    ...(entry.protocol === undefined
      ? {}
      : { protocol: entry.protocol })
  })
}

function installationEntryEquals(
  left: InstallationRegistryEntry,
  right: InstallationRegistryEntry
): boolean {
  return (
    left.installationId === right.installationId &&
    left.agentVersion === right.agentVersion &&
    left.manifestSha256 === right.manifestSha256 &&
    left.arch === right.arch &&
    JSON.stringify(left.protocol) === JSON.stringify(right.protocol)
  )
}
