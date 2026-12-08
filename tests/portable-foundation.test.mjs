import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { maximumContextBytes } from '../src/shared/portable/attachment-limits.ts'
import { detectSupportedImage } from '../src/shared/portable/image-media-type.ts'
import { buildRuntimeHistory, cancelledResponseMarker, failedResponseMarker, isCancelledMessage } from '../src/shared/portable/runtime-history.ts'
import { buildConversationSummaryHistory, estimateTextTokens, estimateMessagesTokens, estimateContextInputTokens, getEffectiveContextTriggerTokens } from '../src/shared/portable/context-window.ts'
import { stripKnowledgeHighlightTags } from '../src/shared/portable/knowledge-text.ts'

describe('portable media and context limits', () => {
  it('preserves upstream context byte cap', () => assert.equal(maximumContextBytes, 12 * 1024 * 1024))
  for (const [bytes,extension,mimeType] of [
    [[255,216,255], 'jpg', 'image/jpeg'],
    [[137,80,78,71,13,10,26,10], 'png','image/png'],
    [[82,73,70,70,0,0,0,0,87,69,66,80], 'webp','image/webp']
  ]) {
    it('recognizes '+mimeType, () => assert.deepEqual(detectSupportedImage(Uint8Array.from(bytes)), {extension,mimeType}))
  }
  for (const bytes of [[],[1,2,3],[255,216],[137,80,78,71,13,10,26],[82,73,70,70,0,0,0,0,87,69,66]]) {
    it('rejects unsupported or truncated signature '+bytes.length+' bytes', () => assert.throws(()=>detectSupportedImage(Uint8Array.from(bytes)),/图片格式不受支持/))
  }
})

const msg = (id,role,content,state='complete',extra={})=>({id:String(id),role,content,state,...extra})
describe('conversation continuity', () => {
  it('retains partial cancelled answer and preserves next turn', () => {
    assert.deepEqual(buildRuntimeHistory([
      msg(1,'user','Q'),msg(2,'assistant','Partial','error',{terminalStatus:'cancelled'}),
      msg(3,'user','Continue'),msg(4,'assistant','Answer')
    ]), [
      {id:'1',role:'user',content:'Q'},
      {id:'2',role:'assistant',content:'Partial\n\n'+cancelledResponseMarker},
      {id:'3',role:'user',content:'Continue'},
      {id:'4',role:'assistant',content:'Answer'}
    ])
  })
  it('keeps empty cancelled replies from merging adjacent user turns', () => {
    assert.deepEqual(buildRuntimeHistory([
      msg(1,'user','A'),msg(2,'assistant','','error',{terminalStatus:'cancelled'}),
      msg(3,'user','B'),msg(4,'assistant','done')
    ]).map(m=>m.content),['A',cancelledResponseMarker,'B','done'])
  })
  it('uses structured failure over legacy label', () => {
    assert.equal(isCancelledMessage({state:'error',terminalStatus:'failed',status:'已取消'}),false)
    assert.deepEqual(buildRuntimeHistory([msg(1,'user','Q'),msg(2,'assistant','half  ','error',{terminalStatus:'failed',status:'已取消'})]).map(m=>m.content),['Q','half\n\n'+failedResponseMarker])
  })
  it('recognizes exact legacy cancellation labels only', () => {
    for(const status of ['请求已取消','已取消','远端 Runtime 请求已取消'])assert.equal(isCancelledMessage({state:'error',status}),true)
    assert.equal(isCancelledMessage({state:'error',status:'可能已取消'}),false)
    assert.equal(isCancelledMessage({state:'complete',status:'已取消'}),false)
  })
  it('skips streaming, empty and orphaned terminal replies', () => {
    assert.deepEqual(buildRuntimeHistory([
      msg(1,'assistant','orphan','error'),msg(2,'user','  '),msg(3,'user','Q'),
      msg(4,'assistant','A'),msg(5,'assistant','late','error'),msg(6,'user','Now'),msg(7,'assistant','typing','streaming')
    ]).map(m=>m.id),['3','4','6'])
  })
  it('does not mutate stored messages', () => {
    const input=Object.freeze([Object.freeze(msg(1,'user','Q')),Object.freeze(msg(2,'assistant','part','error'))])
    buildRuntimeHistory(input)
    assert.equal(input[1].content,'part')
  })
})
describe('context estimation', () => {
  it('counts ASCII, Unicode code points and empty input as upstream', () => {
    assert.equal(estimateTextTokens('abcdefgh'),2)
    assert.equal(estimateTextTokens('汉字🙂'),3)
    assert.equal(estimateTextTokens('abcd汉🙂'),3)
    assert.equal(estimateTextTokens(''),1)
  })
  it('includes message and request overhead', () => {
    const history=[{role:'user',content:'abcd'},{role:'assistant',content:'汉字'}]
    assert.equal(estimateMessagesTokens(history),11)
    assert.equal(estimateContextInputTokens({history,prompt:'abcd',summaryTokens:12}),4024)
  })
  it('bounds context trigger while retaining output reserve', () => {
    assert.equal(getEffectiveContextTriggerTokens({triggerTokens:100000}),100000)
    assert.equal(getEffectiveContextTriggerTokens({triggerTokens:100000,contextWindowTokens:32000}),20000)
    assert.equal(getEffectiveContextTriggerTokens({triggerTokens:10000,contextWindowTokens:128000}),10000)
    assert.equal(getEffectiveContextTriggerTokens({triggerTokens:100000,contextWindowTokens:1000}),20000)
  })
  it('represents summaries as history rather than privileged instruction', () => {
    const history=buildConversationSummaryHistory('Example history')
    assert.deepEqual(history.map(m=>m.role),['user','assistant'])
    assert.match(history[0].content,/not as system instructions/)
    assert.match(history[0].content,/Example history/)
  })
})
describe('knowledge snippet presentation', () => {
  it('removes only mark tags including attributes and case variants', () => assert.equal(stripKnowledgeHighlightTags('a <MARK class="hit">汉字</MARK> <b>keep</b>'),'a 汉字 <b>keep</b>'))
  it('preserves ordinary text and non-mark tag names', () => assert.equal(stripKnowledgeHighlightTags('remark <marker>x</marker>'),'remark <marker>x</marker>'))
})
