import test from 'node:test'
import assert from 'node:assert/strict'
import {saveNodeObservation} from '../src/probe/node-observation.ts'
const sample={observedAtMs:1796810000000,elapsedRealtimeMs:60000,sampleDurationMs:2,androidApi:30,model:'test device',batteryPercent:100,powerSource:'usb',interactive:true}
function fixture(value){
 const calls=[]
 const store={async importFile(id,conversation,name,mime,bytes){calls.push({id,conversation,name,mime,report:JSON.parse(new TextDecoder().decode(bytes))});return {id,state:'ready'}}}
 return {calls,run:()=>saveNodeObservation({port:{observe:async()=>value},store,conversationId:'c',id:'o'})}
}
test('explicit local observation stores scoped source and native timestamp',async()=>{
 const f=fixture(sample)
 assert.equal((await f.run()).state,'ready')
 const [c]=f.calls
 assert.equal(c.name,'Node-observation-o.txt');assert.equal(c.conversation,'c');assert.equal(c.mime,'text/plain')
 assert.equal(c.report.observedAt,new Date(sample.observedAtMs).toISOString())
 assert.equal(c.report.batteryPercent,100);assert.equal(c.report.powerSource,'usb');assert.equal(c.report.interactive,true)
 assert.match(c.report.scope,/No remote reachability/);assert.equal(c.report.elapsedRealtimeMs,60000)
})
test('unknown readings are preserved as null, not inferred',async()=>{
 const f=fixture({...sample,batteryPercent:null,powerSource:null,interactive:null});await f.run()
 for(const k of ['batteryPercent','powerSource','interactive'])assert.equal(f.calls[0].report[k],null)
})
test('invalid or extra native fields fail before save',async()=>{
 for(const v of [{...sample,batteryPercent:101},{...sample,powerSource:'ssh'},{...sample,serial:'secret'},{...sample,sampleDurationMs:60001},{...sample,observedAtMs:0}]){
  const f=fixture(v);await assert.rejects(f.run());assert.equal(f.calls.length,0)
 }
})
