import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { capturedPreview, matchesCapturedSource, type CapturedMaterial } from '../src/server/captured-material.ts'
import { ServerConnectionClient, type CapturedReceive, type ServerConnection } from '../src/server/connection.ts'

const makeMaterial = (bytes: Uint8Array, mimeType = 'text/plain'): CapturedMaterial => ({
  operationId: randomUUID(), sourceId: randomUUID(), filename: 'Material', mimeType, bytes,
  sha256: createHash('sha256').update(bytes).digest('hex'),
})

test('capture preview admits exact readable UTF-8 only; original media and failing files remain separate', () => {
  const text = '\ufeff现场材料 — 原样保存\r\n'
  const original = makeMaterial(new TextEncoder().encode(text))
  assert.deepEqual(capturedPreview(original), { kind: 'text', text })
  assert.equal(capturedPreview(makeMaterial(new Uint8Array([0xff]))).kind, 'file')
  assert.equal(capturedPreview(makeMaterial(new Uint8Array([0x61, 0]))).kind, 'file')
  assert.equal(capturedPreview(makeMaterial(new Uint8Array(64_001).fill(0x61))).kind, 'file')
  assert.equal(capturedPreview(makeMaterial(new Uint8Array())).kind, 'file')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
  assert.equal(capturedPreview(makeMaterial(png, 'image/png')).kind, 'image')
  assert.equal(capturedPreview(makeMaterial(png.subarray(0, -4), 'image/png')).kind, 'file')
  assert.equal(capturedPreview(makeMaterial(png, 'audio/mp4')).kind, 'file')
})

test('secure capture identity preserves the chosen note across lost file and note acknowledgements', async () => {
  const member = { id: 'member-one', username: 'member-one', displayName: 'Member One' }
  const device = { deviceId: randomUUID(), proof: 'a'.repeat(64), name: 'Phone', platform: 'android', appVersion: 'test' }
  const material = makeMaterial(new TextEncoder().encode('Original field material'))
  const projectId = randomUUID(), noteId = randomUUID(), entryId = randomUUID(), versionId = randomUUID()
  const op: CapturedReceive = {
    sourceId: material.sourceId, operationId: material.operationId, projectId, filename: material.filename,
    sha256: material.sha256, size: material.bytes.length, target: 'note',
    noteOperation: { noteId, entryId, revision: 0, plainText: 'Keep this original caption' },
  }
  assert(matchesCapturedSource(op, material))
  assert(!matchesCapturedSource(op, { ...material, sourceId: randomUUID() }))
  assert(!matchesCapturedSource(op, { ...material, sha256: 'b'.repeat(64) }))
  assert(!matchesCapturedSource(op, { ...material, bytes: new Uint8Array(1) }))
  const receipt = { resourceId: op.operationId, versionId, projectId, filename: op.filename, size: op.size, sha256: op.sha256 }
  const note = {
    id: noteId, ownerId: member.id, projectId, title: 'Field note', revision: 1,
    createdAt: 'test', updatedAt: 'test', preview: op.noteOperation!.plainText, entryCount: 1,
    entries: [{ id: entryId, noteId, authorId: member.id, plainText: op.noteOperation!.plainText, revision: 1, createdAt: 'test', updatedAt: 'test',
      attachment: { state: 'ready', resourceId: receipt.resourceId, versionId, sha256: op.sha256, version: { ...receipt, id: versionId, createdAt: 'test', download: true } } }],
  }
  const endpoint = 'https://server.example'
  let saved: ServerConnection = { endpoint, deviceId: device.deviceId, proof: device.proof, username: member.username, memberId: member.id }
  const storage = { load: async () => structuredClone(saved), save: async (value: ServerConnection) => { saved = structuredClone(value) } }
  let fileWrites = 0, noteWrites = 0
  const transport: typeof fetch = async (input, init) => {
    const path = String(input).split('/api/v1/device-sharing/')[1]
    if (path === 'status') return Response.json({ id: device.deviceId, authenticationMode: 'account', member, registrationStatus: 'approved' })
    if (path === 'member/session') return Response.json({ authenticated: true, deviceId: device.deviceId, member })
    if (path.startsWith(`member/projects/${projectId}/receive-resource?`)) {
      fileWrites++
      assert.equal(saved.capturedReceive?.noteOperation?.entryId, entryId)
      assert.deepEqual(new Uint8Array(init?.body as ArrayBuffer), material.bytes)
      throw new Error('lost file acknowledgement')
    }
    if (path === `member/projects/${projectId}/receive-resource/${op.operationId}`) return Response.json(receipt)
    if (path === `member/notes/${noteId}/entries?projectId=${projectId}`) {
      noteWrites++
      const body = JSON.parse(String(init?.body))
      assert.equal(body.id, entryId)
      assert.deepEqual(body.attachment, { resourceId: op.operationId, versionId, sha256: op.sha256 })
      throw new Error('lost note acknowledgement')
    }
    if (path === `member/notes/${noteId}?projectId=${projectId}`) return Response.json(note)
    throw new Error('unexpected path ' + path)
  }
  const open = () => new ServerConnectionClient(storage, async () => device, transport)
  const first = open()
  await first.rememberCapturedReceive(op)
  await assert.rejects(first.receiveResource(projectId, op.operationId, op.filename, material.bytes, op.sha256), /结果未知/)
  const second = open()
  assert.deepEqual(await second.capturedReceive(), op)
  await assert.rejects(second.readCapturedReceipt(randomUUID(), op.operationId), /不匹配/)
  assert.deepEqual(await second.readCapturedReceipt(projectId, op.operationId), receipt)
  assert.deepEqual((await second.capturedReceive())?.noteOperation, op.noteOperation)
  await assert.rejects(second.finishCapturedReceive(op.operationId), /现场材料/)
  await second.rememberCapturedNote(op.operationId, op.noteOperation!)
  await assert.rejects(second.saveNote({ kind: 'append', projectId, ...op.noteOperation!, attachment: { resourceId: op.operationId, versionId, sha256: op.sha256 } }), /连接中断/)
  const third = open()
  assert.equal((await third.resolveCapturedNote()).id, noteId)
  assert.equal(await third.capturedReceive(), undefined)
  assert.equal(await third.pendingNote(), undefined)
  assert.equal(fileWrites, 1)
  assert.equal(noteWrites, 1)
})
