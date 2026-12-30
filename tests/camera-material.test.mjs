import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cameraCacheFileName,captureCameraMaterial } from '../src/probe/camera-material.ts'
import { MAX_IMAGE_BYTES } from '../src/model/image-input.ts'

const png=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64'))
const uri='file:///private/cache/ImagePicker/01234567-0123-4567-89ab-0123456789ab.png'
function fixture(overrides={}){
  const calls=[]
  const asset={uri,type:'image'}
  const port={
    async requestPermission(){calls.push('permission');return true},
    async capture(){calls.push('capture');return {canceled:false,assets:[asset]}},
    open(input){calls.push('open');assert.equal(input,asset);return {async read(){calls.push('read');return png}}},
    async cleanup(){calls.push('cleanup')},
    ...overrides,
  }
  const store={async importFile(id,conversationId,name,mime,bytes){
    calls.push('save');assert.equal(id,'photo-id');assert.equal(conversationId,'current-conversation')
    assert.equal(name,'Photo-photo-id.png');assert.equal(mime,'image/png');assert.deepEqual(bytes,png)
    return {id,conversationId,name,mimeType:mime,state:'ready'}
  }}
  return {calls,store,port,asset,run:()=>captureCameraMaterial({port,store,conversationId:'current-conversation',id:'photo-id'})}
}
test('camera material saves exact returned PNG bytes to the captured conversation and cleans cache',async()=>{
  const f=fixture();const result=await f.run()
  assert.equal(result.kind,'saved');assert.equal(result.row.state,'ready');assert.equal(result.cleanupPending,false)
  assert.deepEqual(f.calls,['permission','capture','open','read','save','cleanup'])
})
test('denied permission does not launch the camera or save data',async()=>{
  const f=fixture({async requestPermission(){return false}})
  assert.deepEqual(await f.run(),{kind:'denied'})
  assert.deepEqual(f.calls,[])
})
test('canceled capture does not read or save a material and cleans private cache',async()=>{
  const f=fixture({async capture(){return {canceled:true}}})
  assert.deepEqual(await f.run(),{kind:'canceled',cleanupPending:false})
  assert.deepEqual(f.calls,['permission','cleanup'])
})
test('reject invalid, truncated or oversized photos without saving and attempt cleanup',async()=>{
  for(const bytes of [new Uint8Array(),png.subarray(0,30),new Uint8Array(MAX_IMAGE_BYTES+1)]){
    const f=fixture({open(){return {async read(){return bytes}}}})
    await assert.rejects(f.run(),/supported complete|4 MiB/)
    assert.ok(!f.calls.includes('save'));assert.equal(f.calls.at(-1),'cleanup')
  }
})
test('reject multiple assets, video, and camera failure without saving',async()=>{
  for(const capture of [
    async()=>({canceled:false,assets:[]}),
    async()=>({canceled:false,assets:[{uri,type:'image'},{uri,type:'image'}]}),
    async()=>({canceled:false,assets:[{uri,type:'video'}]}),
    async()=>{throw new Error('native camera failed')},
  ]){
    const f=fixture({capture})
    await assert.rejects(f.run())
    assert.deepEqual(f.calls,['permission','cleanup'])
  }
})
test('save failure still cleans cache; cleanup failure does not undo a verified saved photo',async()=>{
  const f=fixture();f.store.importFile=async()=>{throw new Error('save failed')}
  await assert.rejects(f.run(),/save failed/);assert.equal(f.calls.at(-1),'cleanup')
  const g=fixture({async cleanup(){throw new Error('cache unavailable')}})
  assert.equal((await g.run()).cleanupPending,true)
  const h=fixture({async capture(){return {canceled:true}},async cleanup(){throw new Error('cache unavailable')}})
  assert.deepEqual(await h.run(),{kind:'canceled',cleanupPending:true})
})
test('accept only one UUID-named image in the private ImagePicker cache',()=>{
  const cache='file:///private/cache/'
  assert.equal(cameraCacheFileName(cache,uri),'01234567-0123-4567-89ab-0123456789ab.png')
  assert.equal(cameraCacheFileName(cache,uri.replace('.png','.webp')),'01234567-0123-4567-89ab-0123456789ab.webp')
  for(const bad of [uri.replace('file:///private','content:///private'),uri.replace('ImagePicker/','ImagePicker/../'),uri+'?x=1',uri.replace('.png','.mp4'),uri.replace('private','other'),uri.replace('ImagePicker/','ImagePicker/%2e%2e/'),uri.replace('01234567-0123-4567-89ab-0123456789ab','unowned')]){
    assert.equal(cameraCacheFileName(cache,bad),null)
  }
})

test('camera can save directly to personal space without conversation material rows, including WebP',async()=>{
  const payload=Uint8Array.of(1,2,3,4)
  const webp=new Uint8Array(12+8+payload.length)
  webp.set(Buffer.from('RIFF'),0); new DataView(webp.buffer).setUint32(4,webp.length-8,true)
  webp.set(Buffer.from('WEBP'),8); webp.set(Buffer.from('VP8 '),12)
  new DataView(webp.buffer).setUint32(16,payload.length,true); webp.set(payload,20)
  const saved=[]
  const result=await captureCameraMaterial({
    port:{async requestPermission(){return true},async capture(){return {canceled:false,assets:[{uri,type:'image'}]}},open(){return {async read(){return webp}}},async cleanup(){}},
    store:{async importFile(){throw new Error('conversation import must not be used')}},
    importPersonal:async(id,name,mime,bytes)=>{saved.push({id,name,mime,bytes});return {id,name,mimeType:mime,state:'ready'}},
    conversationId:'current-conversation',id:'photo-id'
  })
  assert.equal(result.kind,'saved');assert.equal(result.cleanupPending,false)
  assert.deepEqual(saved,[{id:'photo-id',name:'Photo-photo-id.webp',mime:'image/webp',bytes:webp}])
  await assert.rejects(captureCameraMaterial({
    port:{async requestPermission(){return true},async capture(){return {canceled:false,assets:[{uri,type:'image'}]}},open(){return {async read(){return webp.subarray(0,-1)}}},async cleanup(){}},
    store:{async importFile(){throw new Error('conversation import must not be used')}},
    importPersonal:async()=>assert.fail('damaged photo must not be saved'),
    conversationId:'current-conversation',id:'photo-id'
  }),/PNG, JPEG, or WebP/)
})
