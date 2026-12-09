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
