import assert from 'node:assert/strict'
import test from 'node:test'
import { selectResourceVersion, mayEditResourceVersion, referenceResourceVersion } from '../src/server/resource-versions'
import type { ServerResourceDetail, ServerResourceVersion, ServerResourcePreview } from '../src/server/connection'

const original: ServerResourceVersion = { id: 'original', filename: 'report.md', size: 10, sha256: 'a'.repeat(64), createdAt: 'original time' }
const newer: ServerResourceVersion = { id: 'newer', filename: 'report.md', size: 20, sha256: 'b'.repeat(64), createdAt: 'new time' }
const detail: ServerResourceDetail = {
  resource: { id: 'report', name: 'Report', kind: 'document', version: 3, updatedAt: 'new time' },
  permissions: ['discover', 'read', 'download', 'edit', 'answer'],
  current: newer
}
const preview: ServerResourcePreview = { resourceId: 'report', versionId: newer.id, text: 'report body', truncated: false, textEditable: true }

test('a saved operation continues to display its exact version even when another version has arrived', () => {
  const { createdAt: _, ...receipt } = original
  assert.deepEqual(selectResourceVersion(detail, receipt), { ...receipt, createdAt: '' })
  assert.equal(selectResourceVersion(detail), newer)
  assert.equal(selectResourceVersion(detail, newer), newer)
  assert.throws(() => selectResourceVersion(detail, { ...newer, sha256: original.sha256 }), /不匹配/)
  assert.throws(() => selectResourceVersion(detail, { ...newer, size: 21 }), /不匹配/)
  assert.equal(selectResourceVersion({ ...detail, current: null, permissions: ['discover'] }, receipt), null)
})

test('light edit requires the current, full, editable preview and actual edit grant', () => {
  assert.equal(mayEditResourceVersion(detail, newer, preview), true)
  assert.equal(mayEditResourceVersion(detail, original, { ...preview, versionId: original.id }), false)
  assert.equal(mayEditResourceVersion(detail, newer, { ...preview, truncated: true }), false)
  assert.equal(mayEditResourceVersion(detail, newer, { ...preview, textEditable: false }), false)
  assert.equal(mayEditResourceVersion(detail, newer, { ...preview, resourceId: 'another' }), false)
  assert.equal(mayEditResourceVersion(detail, newer, { ...preview, versionId: original.id }), false)
  assert.equal(mayEditResourceVersion({ ...detail, permissions: ['discover', 'read', 'download'] }, newer, preview), false)
  assert.equal(mayEditResourceVersion({ ...detail, resource: { ...detail.resource, kind: 'knowledge' } }, newer, preview), false)
})

test('a reference to a confirmed original version retains its digest and requires its own answer grant', () => {
  assert.deepEqual(referenceResourceVersion(detail, original), { resourceId: 'report', versionId: original.id, sha256: original.sha256, name: 'Report', filename: original.filename })
  assert.equal(referenceResourceVersion({ ...detail, permissions: ['discover', 'read', 'download'] }, original), null)
  assert.equal(referenceResourceVersion({ ...detail, current: null, permissions: ['discover'] }, original), null)
})
