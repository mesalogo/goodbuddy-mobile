import { Parser } from 'htmlparser2'
import type { LocalMaterials } from './local-materials.ts'
import { MAX_CONTEXT_MATERIAL_BYTES } from './material-context.ts'

const MAX_PAGE_BYTES=512*1024
const MAX_URL_LENGTH=2048
const skipTags=new Set(['head','script','style','noscript','template','svg','math','iframe','object','embed','nav','footer','header','aside','form','button','select','textarea'])
const blockTags=new Set(['p','div','main','article','section','h1','h2','h3','h4','h5','h6','li','ul','ol','blockquote','pre','br','tr','td','th','hr','figure','figcaption'])
export class WebReadError extends Error {}

export function readablePageUrl(value:string,allowLoopback=false):string|null{
  const text=value.trim()
  if(!text||text.includes('\\')||text.length>MAX_URL_LENGTH||/\s|[\u0000-\u001f\u007f]/u.test(text)||!/^https?:\/\//iu.test(text))return null
  try{
    const url=new URL(text)
    if(url.username||url.password||!url.hostname)return null
    if(url.protocol!=='https:'&&!(allowLoopback&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))return null
    url.hash=''
    return url.href.length<=MAX_URL_LENGTH?url.href:null
  }catch{return null}
}
function clean(text:string){return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu,' ').replace(/[^\S\n]+/gu,' ').replace(/ *\n */gu,'\n').replace(/\n{3,}/gu,'\n\n').trim()}

/** Static text projection, not a browser or a guarantee of article completeness. */
export function extractPageText(html:string){
  const all:string[]=[],main:string[]=[],titles:string[]=[]
  const stack:{tag:string;skip:boolean;main:boolean;title:boolean}[]=[]
  const add=(text:string)=>{
    const top=stack.at(-1)
    if(top?.title){titles.push(text);return}
    if(top?.skip)return
    all.push(text)
    if(top?.main)main.push(text)
  }
  const parser=new Parser({
    onopentag(tag,attrs){
      if(blockTags.has(tag))add('\n')
      const parent=stack.at(-1)
      stack.push({tag,skip:!!parent?.skip||skipTags.has(tag)||Object.hasOwn(attrs,'hidden')||attrs['aria-hidden']==='true',
        main:!!parent?.main||tag==='main'||tag==='article',title:tag==='title'&&parent?.tag==='head'})
    },
    ontext:add,
    onclosetag(tag){
      // htmlparser2 emits matching implied closes as well.
      const top=stack.at(-1)
      if(top?.tag===tag)stack.pop()
      if(blockTags.has(tag)&&!top?.skip)add('\n')
    }
  },{decodeEntities:true})
  parser.end(html)
  const preferred=clean(main.join(''))
  return {title:clean(titles.join('')).slice(0,500),text:preferred||clean(all.join(''))}
}
function truncateUtf8(value:string,max:number){
  const encoder=new TextEncoder()
  if(encoder.encode(value).length<=max)return value
  let low=0,high=value.length
  while(low<high){
    const mid=Math.ceil((low+high)/2)
    if(encoder.encode(value.slice(0,mid)).length<=max)low=mid
    else high=mid-1
  }
  if(low>0&&/[\uD800-\uDBFF]/u.test(value[low-1]!))low--
  return value.slice(0,low)
}

export async function readWebPage(input:{url:string;signal:AbortSignal;fetcher:typeof fetch;allowLoopback?:boolean}){
  const url=readablePageUrl(input.url,input.allowLoopback)
  if(!url)throw new WebReadError('Use a single HTTPS URL without embedded credentials.')
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined
  let response:Response|undefined
  try{
    if(input.signal.aborted)throw new WebReadError('Web read cancelled.')
    response=await input.fetcher(url,{method:'GET',credentials:'omit',redirect:'error',headers:{accept:'text/html, text/plain'},signal:input.signal})
    if(response.redirected||(response.url&&readablePageUrl(response.url,input.allowLoopback)!==url))throw new WebReadError('Redirects are not followed. Save the final URL instead.')
    if(!response.ok)throw new WebReadError('Page returned HTTP '+response.status+'.')
    const mime=(response.headers.get('content-type')??'').toLowerCase()
    if(!/^text\/(html|plain)(?:\s*;|$)/u.test(mime)||(/charset\s*=/u.test(mime)&&! /charset\s*=\s*["']?utf-?8(?:["';\s]|$)/u.test(mime)))
      throw new WebReadError('Only UTF-8 HTML or plain text pages are supported.')
    const length=response.headers.get('content-length')
    if(length!==null&&Number(length)>MAX_PAGE_BYTES)throw new WebReadError('Page exceeds the 512 KiB read limit.')
    if(!response.body)throw new WebReadError('Page has no readable body.')
    reader=response.body.getReader()
    const decoder=new TextDecoder('utf-8',{fatal:true})
    const chunks:string[]=[]
    let size=0
    while(true){
      const {done,value}=await reader.read()
      if(input.signal.aborted)throw new WebReadError('Web read cancelled.')
      if(done)break
      size+=value.byteLength
      if(size>MAX_PAGE_BYTES)throw new WebReadError('Page exceeds the 512 KiB read limit.')
      chunks.push(decoder.decode(value,{stream:true}))
    }
    chunks.push(decoder.decode())
    const raw=chunks.join('')
    const result=mime.startsWith('text/html')?extractPageText(raw):{title:'',text:clean(raw)}
    if(!result.text.trim())throw new WebReadError('No readable static page text found.')
    return {...result,url,readAt:new Date().toISOString(),sourceBytes:size}
  }catch(error){
    if(input.signal.aborted)throw new WebReadError('Web read cancelled or timed out.')
    if(error instanceof WebReadError)throw error
    throw new WebReadError('Unable to read this page. Check network, redirects and UTF-8 encoding.')
  }finally{
    if(reader){try{void reader.cancel().catch(()=>undefined)}catch{}reader.releaseLock()}
    else if(response?.body){try{void response.body.cancel().catch(()=>undefined)}catch{}}
  }
}

export async function saveWebReading(input:{store:LocalMaterials;conversationId:string;sourceId:string;id:string;confirmedUrl:string;signal:AbortSignal;fetcher:typeof fetch;allowLoopback?:boolean}){
  const {row,bytes}=await input.store.verify(input.conversationId,input.sourceId)
  if(!row.mimeType.startsWith('text/')||bytes.byteLength>MAX_URL_LENGTH*4)throw new WebReadError('Select a saved single URL.')
  const url=readablePageUrl(new TextDecoder('utf-8',{fatal:true}).decode(bytes),input.allowLoopback)
  if(!url||url!==input.confirmedUrl)throw new WebReadError('Source changed. Preview and confirm it again.')
  const page=await readWebPage({url,signal:input.signal,fetcher:input.fetcher,allowLoopback:input.allowLoopback})
  const header=JSON.stringify({sourceUrl:page.url,readAt:page.readAt,sourceMaterialId:row.id,sourceMaterialSha256:row.sha256,title:page.title,sourceBytes:page.sourceBytes,method:'static-text-extraction'},null,2)+'\n\n'
  const suffix='\n\n[Extracted text truncated to material limit.]'
  const encoder=new TextEncoder()
  const max=MAX_CONTEXT_MATERIAL_BYTES-encoder.encode(header).length
  const truncated=encoder.encode(page.text).length>max
  const body=truncated?truncateUtf8(page.text,max-encoder.encode(suffix).length)+suffix:page.text
  if(input.signal.aborted)throw new WebReadError('Web read cancelled before save.')
  const saved=await input.store.importFile(input.id,input.conversationId,'Web-'+input.id+'.txt','text/plain',encoder.encode(header+body))
  return {saved,truncated}
}
