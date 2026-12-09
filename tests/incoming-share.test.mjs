import assert from 'node:assert/strict'
import test from 'node:test'
import {parseIncomingShare,equalIncomingShare,saveIncomingShare,MAX_SHARED_TEXT_BYTES} from '../src/probe/incoming-share.ts'
const text=(value,shareType='text',mimeType='text/plain')=>({value,shareType,mimeType})

test('raw shared text and link retain exact source without network resolution',()=>{
  const value=' https://example.invalid/path?token=fixture\n中文🙂 '
  const a=parseIncomingShare([text(value)])
  assert.deepEqual(a,{kind:'ready',share:{kind:'text',text:value,size:new TextEncoder().encode(value).length}})
  const link='https://example.invalid/source'
  assert.deepEqual(parseIncomingShare([text(link,'url')]),{kind:'ready',share:{kind:'url',text:link,size:link.length}})
  assert.equal(equalIncomingShare(a,parseIncomingShare([text(value)])),true)
  assert.equal(equalIncomingShare(a,parseIncomingShare([text(link,'url')])),false)
  assert.equal(equalIncomingShare(a,{kind:'empty'}),false)
})

test('only one nonempty bounded text/plain payload accepted; no file URI reads',()=>{
  assert.deepEqual(parseIncomingShare([]),{kind:'empty'})
  for(const payloads of [[text('')],[text('  ')],[text('a\u0000b')],[text('x'.repeat(MAX_SHARED_TEXT_BYTES+1))],[text('中'.repeat(22000))],[text('content://fixture/file','file','application/pdf')],[text('content://fixture/file','text','text/csv')],[text('a'),text('b')],[null],[{value:123,mimeType:'text/plain',shareType:'text'}]]){
    assert.deepEqual(parseIncomingShare(payloads),{kind:'unsupported'})
  }
  assert.equal(parseIncomingShare([text('a'.repeat(MAX_SHARED_TEXT_BYTES))]).kind,'ready')
})

test('explicit save passes exact bytes, destination and safe filename to existing material store',async()=>{
  const calls=[]
  const store={async importFile(...args){calls.push(args);return {id:args[0]}}}
  const share=parseIncomingShare([text('https://example.invalid/source','url')]).share
  assert.equal((await saveIncomingShare(store,'chosen-conversation','new-id',share)).id,'new-id')
  assert.deepEqual(calls,[['new-id','chosen-conversation','Shared-link.txt','text/plain',new TextEncoder().encode(share.text)]])
  await assert.rejects(saveIncomingShare(store,'chosen-conversation','bad',{...share,size:0}))
  assert.equal(calls.length,1)
})

test('native snapshots preserve distinct intent tokens, reject malformed state and keep files as metadata',async()=>{
  const {parseNativeShare}=await import('../src/probe/incoming-share.ts')
  const a='11111111-1111-1111-1111-111111111111',b='22222222-2222-2222-2222-222222222222'
  assert.deepEqual(parseNativeShare({kind:'file',token:a,mimeType:'image/png'}),{kind:'ready',token:a,share:{kind:'file',mimeType:'image/png'}})
  assert.notDeepEqual(parseNativeShare({kind:'text',token:a,text:'same'}),parseNativeShare({kind:'text',token:b,text:'same'}))
  assert.deepEqual(parseNativeShare({kind:'unsupported',token:a}),{kind:'unsupported',token:a})
  assert.throws(()=>parseNativeShare({kind:'file',token:'bad',mimeType:'image/png'}))
})

test('file saving accepts bounded native bytes only and never reads arbitrary paths or network URLs',async()=>{
  const {parseNativeShare,saveNativeShare}=await import('../src/probe/incoming-share.ts')
  const token='11111111-1111-1111-1111-111111111111'
  const selected=parseNativeShare({kind:'file',token,mimeType:'image/png'})
  const calls=[]
  const store={async importFile(...args){calls.push(args);return {id:args[0]}}}
  const payload={name:'fixture.png',mimeType:'image/png',size:4,base64:'AP+AAg=='}
  const port={async readFile(id){assert.equal(id,token);return payload}}
  await saveNativeShare(store,port,'chosen','id',selected)
  assert.deepEqual(calls,[['id','chosen','fixture.png','image/png',Uint8Array.of(0,255,128,2)]])
  for(const bad of [{...payload,size:8388609},{...payload,size:5},{...payload,mimeType:'text/plain'},{...payload,base64:'not base64'}]){
    await assert.rejects(saveNativeShare(store,{async readFile(){return bad}},'chosen','bad',selected))
  }
  assert.equal(calls.length,1)
})
