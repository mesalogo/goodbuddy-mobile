import type { ServerResourceDetail, ServerResourceVersion, ServerResourcePreview, SelectedServerSource } from './connection'

export type ResourceVersionReceipt = Pick<ServerResourceVersion, 'id' | 'filename' | 'size' | 'sha256'>

// A later write can arrive between the operation receipt and the detail request.
// Keep the confirmed operation's version, using only the currently granted permissions.
export function selectResourceVersion(detail: ServerResourceDetail, receipt?: ResourceVersionReceipt): ServerResourceVersion | null {
  const current = detail.current
  if (!current || !receipt) return current
  if (current.id !== receipt.id) return { ...receipt, createdAt: '' }
  if (current.sha256 !== receipt.sha256 || current.filename !== receipt.filename || current.size !== receipt.size) {
    throw new Error('保存回执与 Server 版本不匹配。')
  }
  return current
}

export function mayEditResourceVersion(detail: ServerResourceDetail, version: ServerResourceVersion | null, preview: ServerResourcePreview | null) {
  return !!version && version.id === detail.current?.id && detail.resource.kind === 'document' && detail.permissions.includes('edit') &&
    !!preview && preview.resourceId === detail.resource.id && preview.versionId === version.id && preview.textEditable && !preview.truncated
}

export function referenceResourceVersion(detail: ServerResourceDetail, version: ServerResourceVersion): (SelectedServerSource & { name: string; filename: string }) | null {
  if (!detail.current || !detail.permissions.includes('answer')) return null
  return { resourceId: detail.resource.id, versionId: version.id, sha256: version.sha256, name: detail.resource.name, filename: version.filename }
}
