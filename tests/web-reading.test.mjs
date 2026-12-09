import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { readablePageUrl,extractPageText,readWebPage,saveWebReading } from '../src/probe/web-reading.ts'

const signal=()=>new AbortController().signal
const fetcher=(body,type='text/html; charset=utf-8',status=200,headers={})=>async()=>new Response(body,{status,headers:{'content-type':type,...headers}})

test('only explicit HTTPS single URLs; credentials and other schemes refused; loopback restricted to opt-in',()=>{
  assert.equal(readablePageUrl(' https://example.invalid/a?q=1#section '),'https://example.invalid/a?q=1')
  for(const v of ['http://example.invalid','file:///tmp/test','content://provider/a','https://user:password@example.invalid','https://example.invalid\nhttps://other.invalid','https://example.invalid/'+ 'a'.repeat(2048),'https://example.invalid/a b','javascript:alert(1)','https://example.invalid\\@other.invalid'])assert.equal(readablePageUrl(v),null,v)
  assert.equal(readablePageUrl('http://127.0.0.1:8794/page'),null)
  assert.equal(readablePageUrl('http://127.0.0.1:8794/page',true),'http://127.0.0.1:8794/page')
  assert.equal(readablePageUrl('http://192.168.1.1/page',true),null)
})
test('static HTML prefers article/main, decodes entities and ignores script style navigation hidden content and subresources',()=>{
  const html='<html><head><title>中文 &amp; test</title><script>head secret</script></head><body><nav>navigation</nav><div>outside</div><main><h1>Field notes</h1><p>Hello &amp; <b>world</b> 🙂</p><script>script secret</script><style>style secret</style><p hidden>hidden secret</p><div aria-hidden="true">hidden2</div><img src="https://example.invalid/tracker"><iframe src="https://example.invalid/frame">frame secret</iframe><p>Next &lt;tag&gt;</p></main><footer>footer</footer></body></html>'
  const result=extractPageText(html)
  assert.equal(result.title,'中文 & test')
  assert.match(result.text,/Field notes\n+Hello & world 🙂/)
  assert.match(result.text,/Next <tag>/)
  for(const v of ['navigation','outside','secret','hidden2','tracker','footer','frame'])assert.ok(!result.text.includes(v),v)
})
test('real HTTP fixture verifies one GET, no credential headers, no redirect or subresource request',async()=>{
  const requests=[]
  const server=createServer((req,res)=>{
    requests.push({path:req.url,method:req.method,cookie:req.headers.cookie,authorization:req.headers.authorization})
    if(req.url==='/redirect'){res.writeHead(302,{location:'/redirect-target'}).end();return}
    if(req.url==='/page'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':'fixture=secret'}).end('<main><h1>Fixture heading</h1><p>Actual page text</p><img src="/tracker"></main>');return}
    res.writeHead(404).end()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const base='http://127.0.0.1:'+server.address().port
  try{
    const page=await readWebPage({url:base+'/page',signal:signal(),allowLoopback:true,fetcher:fetch})
    assert.match(page.text,/Actual page text/)
    assert.equal(page.url,base+'/page')
    assert.ok(!Number.isNaN(Date.parse(page.readAt)))
    await assert.rejects(readWebPage({url:base+'/redirect',signal:signal(),allowLoopback:true,fetcher:fetch}),/Unable to read|Redirect/)
    assert.deepEqual(requests,[{path:'/page',method:'GET',cookie:undefined,authorization:undefined},{path:'/redirect',method:'GET',cookie:undefined,authorization:undefined}])
  }finally{await new Promise(resolve=>server.close(resolve))}
})
test('unsupported MIME, non-UTF8, HTTP error, empty page, body size and cancellation fail closed',async()=>{
  const url='https://example.invalid/'
  const read=(f,s=signal())=>readWebPage({url,signal:s,fetcher:f})
  for(const f of [fetcher('pdf','application/pdf'),fetcher('text','text/plain; charset=gbk'),fetcher('no','text/plain',404),fetcher('<script>only script</script>'),fetcher(new Uint8Array([255]),'text/plain'),fetcher('short','text/plain',200,{'content-length':'524289'}),fetcher(new Uint8Array(524289).fill(65),'text/plain')])await assert.rejects(read(f))
  const controller=new AbortController();controller.abort()
  await assert.rejects(read(async()=>assert.fail('network must not be called'),controller.signal),/cancelled/)
})
test('explicit read binds verified original URL and source hash, bounds extracted file, never saves failed read',async()=>{
  const url='https://example.invalid/article?q=1'
  const bytes=new TextEncoder().encode(url)
  const writes=[]
  const store={async verify(c,id){assert.equal(c,'c');assert.equal(id,'link');return {row:{id:'link',sha256:'a'.repeat(64),mimeType:'text/plain'},bytes}},async importFile(...args){writes.push(args);return {id:args[0]}}}
  const input={store,conversationId:'c',sourceId:'link',id:'read',confirmedUrl:url,signal:signal(),fetcher:fetcher('<title>Test</title><main>'+ '中🙂'.repeat(30000)+'</main>')}
  const result=await saveWebReading(input)
  assert.equal(result.truncated,true)
  assert.equal(writes.length,1)
  assert.deepEqual(writes[0].slice(0,4),['read','c','Web-read.txt','text/plain'])
  assert.ok(writes[0][4].length<=64000)
  const text=new TextDecoder('utf-8',{fatal:true}).decode(writes[0][4])
  const meta=JSON.parse(text.split('\n\n')[0])
  assert.equal(meta.sourceUrl,url)
  assert.equal(meta.sourceMaterialId,'link')
  assert.equal(meta.sourceMaterialSha256,'a'.repeat(64))
  assert.match(text,/Extracted text truncated/)
  await assert.rejects(saveWebReading({...input,confirmedUrl:'https://other.invalid/',fetcher:async()=>assert.fail('changed source must not be read')}))
  await assert.rejects(saveWebReading({...input,fetcher:fetcher('error','text/plain',403)}))
  assert.equal(writes.length,1)
})
