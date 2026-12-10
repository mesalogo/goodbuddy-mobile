import {modelRequestHeadersSchema,modelRequestBodySchema,mergeModelRequestHeaders,type ModelRequestHeaders,type ModelRequestBody} from './model-request-customization.ts'

export type RequestCustomization={customHeaders?:ModelRequestHeaders;customBody?:ModelRequestBody}

// Mobile adapter: retain upstream validation/precedence, require HTTPS for all
// non-empty customization. Arbitrary metadata can contain sensitive values.
export function checkedCustomization(input:RequestCustomization,protocol:string){
  const h=modelRequestHeadersSchema.safeParse(input.customHeaders===undefined?{}:input.customHeaders)
  const b=modelRequestBodySchema.safeParse(input.customBody===undefined?{}:input.customBody)
  if(!h.success||!b.success)throw new Error('Invalid custom request fields: use bounded JSON objects without reserved fields')
  if(protocol!=='https:'&&(Object.keys(h.data).length||Object.keys(b.data).length))throw new Error('Custom request fields require HTTPS')
  return {customHeaders:h.data,customBody:b.data}
}

export function parseCustomizationDraft(headers:string,body:string,baseUrl:string){
  let protocol:string
  try{protocol=new URL(baseUrl).protocol}catch{throw new Error('Invalid model API base URL')}
  // Bound raw text before parsing. Empty input is an empty object.
  const parse=(text:string)=>{
    // Raw editor whitespace/escaping is not the upstream serialized-body limit.
    // The shared schema below enforces the actual semantic/header/body bounds.
    if(new TextEncoder().encode(text).byteLength>1024*1024)throw new Error('Custom JSON input exceeds 1 MiB')
    try{return text.trim()?JSON.parse(text):{}}catch{throw new Error('Custom request fields must be JSON objects')}
  }
  return checkedCustomization({customHeaders:parse(headers),customBody:parse(body)},protocol)
}

export function mergedRequestHeaderRecord(custom:ModelRequestHeaders,runtime:Record<string,string>):Record<string,string>{
  return Object.fromEntries(mergeModelRequestHeaders(custom,runtime).entries())
}
