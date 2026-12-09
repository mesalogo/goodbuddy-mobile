import {test} from 'node:test'
import assert from 'node:assert/strict'
import {MAX_VOICE_BYTES,VOICE_MIME,voiceCacheFileName,validateVoiceBytes,saveVoiceMaterial} from '../src/probe/voice-material.ts'
import {canIncludeMaterial} from '../src/probe/material-context.ts'

// Synthetic container structure, not a decodable recording.
const box=(type,content)=>{const h=Buffer.alloc(8);h.writeUInt32BE(8+content.length);h.write(type,4,'ascii');return Buffer.concat([h,Buffer.from(content)])}
const sample=Buffer.concat([box('ftyp','M4A 0000'),box('mdat','synthetic'),box('moov','tracks')])
const token='01234567-0123-4567-89ab-0123456789ab'
const uri='file:///private/cache/GoodBuddyVoice/'+token+'.m4a'
function fixture(){
  const calls=[]
  const port={async finish(t){assert.equal(t,token);calls.push('finish');return {uri,durationMs:1500}},async discard(t){assert.equal(t,token);calls.push('discard')}}
  const store={async importFile(id,conversationId,name,mimeType,bytes){calls.push('save');assert.equal(id,token);assert.equal(conversationId,'original');assert.equal(name,'Voice-'+token+'.m4a');assert.equal(mimeType,VOICE_MIME);assert.deepEqual(bytes,sample);return {id,conversationId,name,mimeType,size:bytes.length,state:'ready'}}}
  const input={port,store,conversationId:'original',token,read:async(path,t)=>{calls.push('read');assert.equal(path,uri);assert.equal(t,token);return sample}}
  return {calls,port,store,input,run:()=>saveVoiceMaterial(input)}
}
test('recording stays local and is never eligible as an implicit chat input',async()=>{
  const f=fixture(),r=await f.run()
  assert.deepEqual(f.calls,['finish','read','save','discard']);assert.equal(r.durationMs,1500);assert.equal(r.cleanupPending,false)
  assert.equal(canIncludeMaterial(r.row),false)
})
test('invalid or interrupted recordings do not save and still attempt cleanup',async()=>{
  const cases=[
    f=>{f.port.finish=async()=>{throw new Error('interrupted')}},
    f=>{f.port.finish=async()=>({uri,durationMs:0})},
    f=>{f.port.finish=async()=>({uri,durationMs:200000})},
    f=>{f.input.read=async()=>new Uint8Array(MAX_VOICE_BYTES+1)},
    f=>{f.input.read=async()=>sample.subarray(0,sample.length-1)},
  ]
  for(const change of cases){
    const f=fixture();change(f);await assert.rejects(f.run())
    assert.ok(!f.calls.includes('save'));assert.equal(f.calls.at(-1),'discard')
  }
})
test('verified save remains successful when temporary cleanup is pending',async()=>{
  const f=fixture();f.port.discard=async()=>{throw new Error('cleanup failure')}
  assert.equal((await f.run()).cleanupPending,true)
})
test('voice cache is bound to exact private directory and recording token',()=>{
  const root='file:///private/cache/'
  assert.equal(voiceCacheFileName(root,uri,token),token+'.m4a')
  for(const bad of [uri+'?x=1',uri.replace('GoodBuddyVoice/','GoodBuddyVoice/../'),uri.replace('file:','content:'),uri.replace('private','other'),uri.replace('01234567-','ffffffff-')])assert.equal(voiceCacheFileName(root,bad,token),null)
  assert.equal(voiceCacheFileName(root,uri,'../x'),null)
})
test('container bound rejects empty, wrong magic, missing boxes and truncated boxes',()=>{
  validateVoiceBytes(sample)
  for(const bytes of [Buffer.alloc(0),Buffer.alloc(16),sample.subarray(1),box('ftyp','M4A 0000'),sample.subarray(0,sample.length-1)])assert.throws(()=>validateVoiceBytes(bytes))
})
test('accept a bounded 64-bit MP4 box length, reject oversized or truncated extended headers',()=>{
  const header=Buffer.alloc(16);header.writeUInt32BE(1);header.write('mdat',4,'ascii');header.writeUInt32BE(20,12)
  const before=box('ftyp','M4A 0000'),after=box('moov','tracks')
  validateVoiceBytes(Buffer.concat([before,header,Buffer.from('data'),after]))
  const invalid=Buffer.from(header);invalid.writeUInt32BE(1,8)
  assert.throws(()=>validateVoiceBytes(Buffer.concat([before,invalid,Buffer.from('data'),after])))
  assert.throws(()=>validateVoiceBytes(Buffer.concat([before,header.subarray(0,12)])))
})
