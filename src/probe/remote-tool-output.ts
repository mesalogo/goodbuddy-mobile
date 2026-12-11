import {z} from 'zod'
import {toolOutputReferenceSchema,type ToolOutputReference} from '../model/direct-tool-contract'
import type {RemoteModelToolsAction,RemoteModelToolsResult} from '../shared/portable/remote-model-tools-contracts'
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true})
const byteLength=(s:string)=>enc.encode(s).length
const MAX_RESULT=17000
const outputReadInputSchema=z.object({handle:z.string().min(1).max(256),cursor:z.number().int().nonnegative().default(0),limitBytes:z.number().int().min(1).max(32768).default(32768)}).strict()
type Owner={callId:string;totalBytes:number;local?:Uint8Array}
type Rpc=(action:RemoteModelToolsAction)=>Promise<RemoteModelToolsResult>
function prefix(bytes:Uint8Array,limit:number){
 let n=Math.min(bytes.length,limit)
 while(n>0&&n<bytes.length&&(bytes[n]!&192)===128)n--
 if(n===0&&bytes.length){n=1;while(n<bytes.length&&(bytes[n]!&192)===128)n++}
 return bytes.slice(0,n)
}
const bad=()=>({state:'recoverable' as const,result:JSON.stringify({ok:false,recoverable:true,error:'Output handle or cursor is unavailable in this request',nextAction:'Use a returned handle and nextCursor in the current request. Do not rerun an already executed command just to recover output.'})})
export class RemoteToolOutput {
 private owners=new Map<string,Owner>()
 private retained=new Set<string>()
 constructor(private rpc:Rpc,private newId:()=>string){}
 // Preserve the actual execution metadata and native output identities. Only
 // reduce previews; retained bytes can be read by the original output_read.
 adopt(callId:string,result:Extract<RemoteModelToolsResult,{kind:'result'}>['result']){
  if(result.outputReferences?.length)this.retained.add(callId)
  if(result.contextBytes!==result.parts.reduce((n,p)=>n+byteLength(p.text),0))throw Error('Remote result byte mismatch')
  if(result.parts.length!==1)throw Error('Expected one native tool result')
  const text=result.parts[0]!.text
  const v=JSON.parse(text)
  if(!v||typeof v!=='object'||Array.isArray(v)||!Number.isInteger(v.exitCode)&&v.exitCode!==null||typeof v.stdout!=='string'||typeof v.stderr!=='string')throw Error('Invalid native search/process result')
  const incoming=(result.outputReferences??[]).map(r=>toolOutputReferenceSchema.parse(r))
  if(incoming.length>2||new Set(incoming.map(r=>r.handle)).size!==incoming.length)throw Error('Invalid remote output references')
  const used=new Set<string>(),refs:ToolOutputReference[]=[]
  for(const key of ['stdout','stderr'] as const){
   const refKey=key+'Reference',truncatedKey=key+'Truncated'
   const ref=v[refKey]===undefined?undefined:toolOutputReferenceSchema.parse(v[refKey])
   if(ref){
    if(!incoming.some(r=>r.handle===ref.handle&&r.totalBytes===ref.totalBytes&&r.nextCursor===ref.nextCursor)||this.owners.has(ref.handle)||used.has(ref.handle))throw Error('Remote output identity mismatch')
    used.add(ref.handle)
    this.owners.set(ref.handle,{callId,totalBytes:ref.totalBytes})
    // A server may bound the original preview further. Start at byte zero,
    // never guess the correspondence between preview and retained output.
    v[key]='';v[truncatedKey]=true;v[refKey]={...ref,nextCursor:0};refs.push(v[refKey])
   }else if(v[truncatedKey])throw Error('Truncated output has no native reference')
   else if(byteLength(v[key])>4000||JSON.stringify(v[key]).length>6000){
    const bytes=enc.encode(v[key]),handle='remote:'+this.newId()
    if(this.owners.has(handle))throw Error('Duplicate local output handle')
    this.owners.set(handle,{callId,totalBytes:bytes.length,local:bytes})
    v[key]='';v[truncatedKey]=true;v[refKey]={handle,nextCursor:0,totalBytes:bytes.length};refs.push(v[refKey])
   }
  }
  if(used.size!==incoming.length)throw Error('Unmatched remote reference')
  const encoded=JSON.stringify(v)
  if(byteLength(encoded)>MAX_RESULT)throw Error('Native tool metadata exceeds result bound')
  return {state:'completed' as const,result:encoded,...(refs.length?{outputReferences:refs}:{})}
 }
 async read(value:unknown){
  const parsed=outputReadInputSchema.safeParse(value)
  if(!parsed.success)return bad()
  const {handle,cursor,limitBytes}=parsed.data,owner=this.owners.get(handle)
  if(!owner||cursor>owner.totalBytes)return bad()
  let bytes:Uint8Array
  if(owner.local){
   if(cursor<owner.local.length&&(owner.local[cursor]!&192)===128)return bad()
   bytes=owner.local.subarray(cursor)
  }else{
   const r=await this.rpc({kind:'read',callId:owner.callId,handle,cursor})
   if(r.kind==='error')return bad()
   if(r.kind!=='page')throw Error('Unexpected remote page')
   const p=r.page
   bytes=enc.encode(p.content)
   if(p.handle!==handle||p.cursor!==cursor||p.totalBytes!==owner.totalBytes||p.nextCursor!==cursor+bytes.length||p.nextCursor>p.totalBytes||p.eof!==(p.nextCursor===p.totalBytes)||(!bytes.length&&cursor!==p.totalBytes))throw Error('Remote output page identity or byte mismatch')
  }
  // Keep JSON within the existing model result bound, accounting for escaping.
  let page=prefix(bytes,Math.min(limitBytes,16000))
  for(;;){
   const nextCursor=cursor+page.length
   const result=JSON.stringify({handle,content:dec.decode(page),cursor,nextCursor,totalBytes:owner.totalBytes,eof:nextCursor===owner.totalBytes})
   if(byteLength(result)<=MAX_RESULT)return {state:'completed' as const,result}
   page=prefix(page,Math.max(1,Math.floor(page.length/2)))
  }
 }
 async release(){
  // Every retained call is released once, while its workspace is still live.
  const ids=[...this.retained];this.retained.clear();this.owners.clear()
  let failed=false
  for(const callId of ids){try{const r=await this.rpc({kind:'release',callId});if(r.kind!=='done')failed=true}catch{failed=true}}
  if(failed)throw Error('Remote output release not confirmed')
 }
}
