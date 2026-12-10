import { createOpenAIModelsUrl } from './openai-endpoint.ts'
import {createAnthropicApiBaseUrl} from './anthropic-endpoint.ts'
import {effectiveProtocol} from './model-protocol.ts'
import { DirectChatError, type DirectChatRequest } from './direct-chat.ts'
import {checkedCustomization,mergedRequestHeaderRecord} from './request-customization.ts'

type CatalogConnection=Pick<DirectChatRequest,'baseUrl'|'authentication'|'apiKey'|'signal'|'customHeaders'|'customBody'|'protocol'>
const maxBytes=1024*1024
const maxModels=2000
const maxPages=100
const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)

/** Read the configured provider's catalog only. No conversation or generation request. */
export async function listModels(input:CatalogConnection,fetcher:typeof fetch=globalThis.fetch):Promise<string[]>{
  let url:URL
  let anthropic:boolean
  try{anthropic=effectiveProtocol(input.protocol)==='anthropic-messages';url=createOpenAIModelsUrl(anthropic?createAnthropicApiBaseUrl(input.baseUrl):input.baseUrl)}catch{throw new DirectChatError('invalid-request','Invalid model API base URL')}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)
    throw new DirectChatError('invalid-request','Use an HTTP(S) model API URL without embedded credentials')
  const headers:Record<string,string>={accept:'application/json'}
  if(anthropic)headers['anthropic-version']='2023-06-01'
  if(input.authentication==='api-key'){
    if(url.protocol!=='https:'||!input.apiKey?.trim()||/[\r\n]/u.test(input.apiKey))
      throw new DirectChatError('invalid-request','A valid API key and HTTPS are required')
    if(anthropic)headers['x-api-key']=input.apiKey
    else headers.authorization='Bearer '+input.apiKey
  }else if(input.authentication!=='none'||input.apiKey!==undefined||(url.protocol==='http:'&&url.search)){
    throw new DirectChatError('invalid-request','No credentials or query parameters over unauthenticated HTTP')
  }
  let requestHeaders:Record<string,string>
  try{requestHeaders=mergedRequestHeaderRecord(checkedCustomization(input,url.protocol).customHeaders,headers)}catch{throw new DirectChatError('invalid-request','Invalid custom request fields or non-HTTPS destination')}
  const checkCancelled=()=>{if(input.signal?.aborted)throw new DirectChatError('cancelled','Model catalog query cancelled')}
  const invalid=()=>new DirectChatError('protocol','Invalid or unsupported model catalog response')
  const ids=new Set<string>(), cursors=new Set<string>()
  let size=0,count=0
  const validId=(id:unknown):id is string=>typeof id==='string'&&id===id.trim()&&id.length>0&&id.length<=256&&!/[\u0000-\u001f\u007f]/u.test(id)
  // Pagination always uses the same endpoint and headers. No response-provided URLs.
  if(anthropic&&(url.searchParams.has('after_id')||url.searchParams.has('before_id')))throw invalid()
  try{
    for(let page=0;page<maxPages;page++){
      let response:Response|undefined,reader:ReadableStreamDefaultReader<Uint8Array>|undefined
      try{
        checkCancelled()
        response=await fetcher(url.toString(),{method:'GET',headers:requestHeaders,signal:input.signal,redirect:'error'})
        checkCancelled()
        if(response.redirected)throw invalid()
        if(!response.ok)throw new DirectChatError('http','Model catalog endpoint returned HTTP '+response.status,response.status)
        if(!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type')?.trim()??'')||!response.body)throw invalid()
        const declared=response.headers.get('content-length')
        if(declared!==null&&Number(declared)>maxBytes-size)throw invalid()
        reader=response.body.getReader()
        const decoder=new TextDecoder('utf-8',{fatal:true})
        let text=''
        while(true){
          const {value,done}=await reader.read()
          checkCancelled()
          try{
            if(done){text+=decoder.decode();break}
            size+=value.byteLength
            if(size>maxBytes)throw invalid()
            text+=decoder.decode(value,{stream:true})
          }catch{throw invalid()}
        }
        let data:unknown
        try{data=JSON.parse(text)}catch{throw invalid()}
        if(!record(data)||data.error!=null||!Array.isArray(data.data))throw invalid()
        count+=data.data.length
        if(count>maxModels)throw invalid()
        const pageIds:string[]=[]
        for(const model of data.data){
          if(!record(model)||!validId(model.id))throw invalid()
          if(anthropic&&ids.has(model.id))throw invalid()
          ids.add(model.id);pageIds.push(model.id)
        }
        if(!anthropic)return Array.from(ids)
        if((page>0||data.has_more!==undefined)&&typeof data.has_more!=='boolean')throw invalid()
        if(data.has_more!==true)return Array.from(ids)
        // Anthropic Models API: last_id is the cursor for after_id.
        if(!validId(data.last_id)||data.last_id!==pageIds.at(-1)||cursors.has(data.last_id))throw invalid()
        cursors.add(data.last_id);url.searchParams.set('after_id',data.last_id)
      }finally{
        if(reader){try{await reader.cancel()}catch{}reader.releaseLock()}
        else if(response?.body){try{await response.body.cancel()}catch{}}
      }
    }
    throw invalid()
  }catch(error){
    if(input.signal?.aborted)throw new DirectChatError('cancelled','Model catalog query cancelled')
    if(error instanceof DirectChatError)throw error
    throw new DirectChatError('transport','Model catalog request failed')
  }
}
