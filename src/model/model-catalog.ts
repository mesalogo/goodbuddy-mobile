import { createOpenAIModelsUrl } from './openai-endpoint.ts'
import {createAnthropicApiBaseUrl} from './anthropic-endpoint.ts'
import {effectiveProtocol} from './model-protocol.ts'
import { DirectChatError, type DirectChatRequest } from './direct-chat.ts'
import {checkedCustomization,mergedRequestHeaderRecord} from './request-customization.ts'

type CatalogConnection=Pick<DirectChatRequest,'baseUrl'|'authentication'|'apiKey'|'signal'|'customHeaders'|'customBody'|'protocol'>
const maxBytes=1024*1024
const maxModels=2000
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
  let response:Response|undefined
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined
  const checkCancelled=()=>{if(input.signal?.aborted)throw new DirectChatError('cancelled','Model catalog query cancelled')}
  const invalid=()=>new DirectChatError('protocol','Invalid or unsupported model catalog response')
  try{
    checkCancelled()
    response=await fetcher(url.toString(),{method:'GET',headers:requestHeaders,signal:input.signal,redirect:'error'})
    checkCancelled()
    if(response.redirected)throw invalid()
    if(!response.ok)throw new DirectChatError('http','Model catalog endpoint returned HTTP '+response.status,response.status)
    if(!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type')?.trim()??'')||!response.body)throw invalid()
    const declared=response.headers.get('content-length')
    if(declared!==null&&Number(declared)>maxBytes)throw invalid()
    reader=response.body.getReader()
    const decoder=new TextDecoder('utf-8',{fatal:true})
    let size=0,text=''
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
    if(!record(data)||data.error!=null||!Array.isArray(data.data)||data.data.length>maxModels)throw invalid()
    // Do not report a partial Anthropic catalog as complete. Pagination is not yet implemented.
    if(anthropic&&data.has_more===true)throw invalid()
    const ids=new Set<string>()
    for(const model of data.data){
      if(!record(model)||typeof model.id!=='string'||model.id!==model.id.trim()||!model.id||model.id.length>256||/[\u0000-\u001f\u007f]/u.test(model.id))throw invalid()
      ids.add(model.id)
    }
    // Catalog metadata is untrusted. Return only exact model identifiers, never
    // provider error payloads, credential fields or arbitrary descriptions.
    return Array.from(ids)
  }catch(error){
    if(input.signal?.aborted)throw new DirectChatError('cancelled','Model catalog query cancelled')
    if(error instanceof DirectChatError)throw error
    throw new DirectChatError('transport','Model catalog request failed')
  }finally{
    if(reader){try{await reader.cancel()}catch{}reader.releaseLock()}
    else if(response?.body){try{await response.body.cancel()}catch{}}
  }
}
