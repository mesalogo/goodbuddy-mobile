import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ServerConnectionClient, type PendingNote, type ServerConnection, type ServerNoteDetail } from '../src/server/connection.ts'
import { decodeNoteDrafts, noteDraftStorageKey, noteDraftReadyText, noteTitle, settleNoteDraft, type NoteDrafts } from '../src/server/note-drafts.ts'

const projectId = randomUUID()
const member = { id:'alice', username:'alice', displayName:'Alice' }
const connection: ServerConnection = {endpoint:'https://test.example',deviceId:randomUUID(),proof:'a'.repeat(64),username:member.username,memberId:member.id}
const noteId = randomUUID()
const now = '2026-12-23T00:00:00Z'
const emptyNote: ServerNoteDetail = {id:noteId,ownerId:member.id,projectId,title:'Field visit',revision:0,createdAt:now,updatedAt:now,preview:'',entryCount:0,entries:[]}

test('local drafts belong to one endpoint, device, member and project and round-trip attachment identities', () => {
  const key = noteDraftStorageKey(connection,projectId)
  for (const other of [
    {...connection,endpoint:'https://other.example'}, {...connection,deviceId:randomUUID()}, {...connection,memberId:'bob'}
  ]) assert.notEqual(key,noteDraftStorageKey(other,projectId))
  assert.notEqual(key,noteDraftStorageKey(connection,null))
  const drafts: NoteDrafts = {new:{noteId:null,title:'',text:'Field visit\nAdditional thoughts',attachment:{resourceId:'file',versionId:'v1',sha256:'b'.repeat(64),filename:'photo.jpg'}}}
  const reopened = decodeNoteDrafts(JSON.stringify(drafts),projectId)
  assert.deepEqual(reopened,drafts)
  assert.equal(noteTitle(reopened.new),'Field visit')
  assert.equal(noteDraftReadyText({...reopened.new,text:''}),'附件记录')
  const create: PendingNote = {kind:'create',projectId,noteId,title:'Field visit'}
  assert.throws(() => decodeNoteDrafts(JSON.stringify({new:{...drafts.new,operation:create}}),null),/范围不匹配/)
})

test('quick-note create/append identities survive both lost receipts without duplicate writes', async () => {
  let saved = structuredClone(connection)
  let note: ServerNoteDetail | undefined
  let writes = 0
  const storage = {load: async () => saved, save: async (value: ServerConnection) => { saved = structuredClone(value) }}
  const attachment = {resourceId:randomUUID(),versionId:randomUUID(),sha256:'b'.repeat(64)}
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.split('/api/v1/device-sharing/')[1]
    if (path === 'status') return Response.json({id:connection.deviceId,authenticationMode:'account',registrationStatus:'approved',member})
    if (path === 'member/session') return Response.json({authenticated:true,deviceId:connection.deviceId,member})
    assert.equal(url.searchParams.get('projectId'),projectId)
    if (init?.method === 'POST') {
      writes++
      const body = JSON.parse(String(init.body))
      if (path === 'member/notes') {
        assert.deepEqual(body,{id:noteId,title:'Field visit'})
        assert.equal(saved.pendingNote?.noteId,noteId)
        note = structuredClone(emptyNote)
      } else {
        assert.equal(path,`member/notes/${noteId}/entries`)
        assert.equal(body.revision,0)
        assert.deepEqual(body.attachment,attachment)
        note = {...emptyNote,revision:1,entryCount:1,preview:body.plainText,entries:[{
          id:body.id,noteId,authorId:member.id,plainText:body.plainText,revision:1,createdAt:now,updatedAt:now,
          attachment:{state:'ready',...attachment,version:{resourceId:attachment.resourceId,id:attachment.versionId,sha256:attachment.sha256,filename:'photo.jpg',createdAt:now,size:20,download:true}}
        }]}
      }
      throw new Error('test fixture: response lost after commit')
    }
    assert.equal(path,`member/notes/${noteId}`)
    return Response.json(note)
  }
  const client = () => new ServerConnectionClient(storage,async () => { throw new Error('unexpected enrollment') },transport)
  const create: PendingNote = {kind:'create',projectId,noteId,title:'Field visit'}
  let drafts: NoteDrafts = {new:{noteId:null,title:'',text:'Field visit\nFollow-up',attachment:{...attachment,filename:'photo.jpg'},operation:create}}
  await assert.rejects(client().saveNote(create))
  drafts = decodeNoteDrafts(JSON.stringify(drafts),projectId)
  assert.deepEqual(await client().pendingNote(),create)
  drafts = settleNoteDraft(drafts,create,(await client().resolveNote())!)
  assert.equal(drafts.new,undefined)
  assert.equal(drafts[noteId].text,'Field visit\nFollow-up')
  const append: PendingNote = {kind:'append',projectId,noteId,entryId:randomUUID(),revision:0,plainText:drafts[noteId].text,attachment}
  drafts[noteId].operation = append
  await assert.rejects(client().saveNote(append))
  drafts = decodeNoteDrafts(JSON.stringify(drafts),projectId)
  assert.deepEqual(await client().pendingNote(),append)
  const result = await client().resolveNote()
  drafts = settleNoteDraft(drafts,append,result!)
  assert.deepEqual(drafts,{})
  assert.equal(writes,2)
  assert.equal(result?.entries[0].id,append.entryId)
  assert.equal(await client().pendingNote(),undefined)
})

test('resolving another source capture or material receipt does not discard an unrelated draft', () => {
  const source = {conversationId:randomUUID(),requestId:randomUUID(),part:'answer' as const}
  const capture: PendingNote = {kind:'capture',projectId,noteId,entryId:randomUUID(),revision:0,source}
  const draft: NoteDrafts = {[noteId]:{noteId,title:'',text:'Independent unsaved draft'}}
  const note: ServerNoteDetail = {...emptyNote,revision:1,entryCount:1,entries:[{
    id:capture.entryId,noteId,authorId:member.id,revision:1,plainText:'Captured answer',createdAt:now,updatedAt:now,source:{...source,conversationTitle:'Original chat',capturedAt:now}
  }]}
  assert.equal(settleNoteDraft(draft,capture,note),draft)
  assert.throws(() => settleNoteDraft(draft,capture,{...note,projectId:null}),/还未确认/)
})
