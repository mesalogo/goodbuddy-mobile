import assert from 'node:assert/strict'
import test from 'node:test'
import {parseMarkdownDocument} from '../src/probe/markdown-document.ts'

function all(nodes){return nodes.flatMap(node=>[node,...all(node.children)])}
function parsed(source){
  const doc=parseMarkdownDocument(source)
  assert.equal(doc.mode,'formatted')
  return doc.nodes
}
test('structured Markdown preserves heading, Chinese text, emoji, emphasis, code and table cells',()=>{
  const nodes=parsed('# 标题 🙂\n\n**粗体** *斜体* ~~删除~~ `a < b`\n\n| 名称 | 结果 |\n|---|---|\n| Alpha | OK |\n\n```ts\nconst x = "<tag>";\n```')
  assert.deepEqual(nodes.map(n=>n.kind),['heading','paragraph','table','code'])
  assert.equal(nodes[0].level,1)
  const flat=all(nodes)
  for(const kind of ['strong','em','s','code_inline','thead','tbody','tr','th','td'])assert.ok(flat.some(n=>n.kind===kind),kind)
  assert.equal(nodes[3].language,'ts')
  assert.equal(nodes[3].text,'const x = "<tag>";\n')
  for(const value of ['标题 🙂','粗体','斜体','删除','a < b','名称','结果','Alpha','OK'])assert.ok(flat.some(n=>n.text===value),value)
})
test('ordered list start, nested list, quotes and hard breaks survive projection',()=>{
  const nodes=parsed('> line 1  \n> line 2\n\n3. first\n   - nested\n4. second\n\n---')
  assert.deepEqual(nodes.map(n=>n.kind),['blockquote','ordered_list','hr'])
  assert.equal(nodes[1].start,3)
  assert.equal(nodes[1].children.length,2)
  assert.ok(all(nodes).some(n=>n.kind==='bullet_list'))
  assert.ok(all(nodes).some(n=>n.text==='\n'))
})
test('HTML and action URLs are not executed or turned into navigation, images only metadata',()=>{
  const source='<script>alert(1)</script>\n\n<img src="https://example.invalid/track">\n\n[click](javascript:alert%281%29)\n\n[read](https://example.invalid/info)\n\n![alt](https://example.invalid/p.png)'
  const nodes=all(parsed(source))
  assert.equal(nodes.filter(n=>n.kind==='link').length,1)
  assert.equal(nodes.find(n=>n.kind==='link').destination,'https://example.invalid/info')
  assert.equal(nodes.find(n=>n.kind==='image').destination,'https://example.invalid/p.png')
  assert.ok(nodes.filter(n=>n.kind==='text').map(n=>n.text).join('').includes('<script>alert(1)</script>'))
  assert.ok(nodes.filter(n=>n.kind==='text').map(n=>n.text).join('').includes('javascript:'))
})
test('formula and Mermaid syntax remain available as text rather than interpreted code',()=>{
  const nodes=parsed('Formula: $x^2$\n\n```mermaid\ngraph TD; A-->B\n```')
  assert.ok(all(nodes).some(n=>n.text?.includes('$x^2$')))
  assert.equal(nodes[1].language,'mermaid')
  assert.equal(nodes[1].text,'graph TD; A-->B\n')
})
test('bounded formatting falls back without modifying original source',()=>{
  const long='x'.repeat(64001)
  assert.deepEqual(parseMarkdownDocument(long),{mode:'plain',reason:'size'})
  const many=Array.from({length:1000},(_,i)=>'# line '+i).join('\n\n')
  assert.deepEqual(parseMarkdownDocument(many),{mode:'plain',reason:'unsupported'})
})
