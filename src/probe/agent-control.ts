import {z} from 'zod'
import {AGENT_PROTOCOL_VERSION,frameAcknowledgmentSchema} from '../shared/portable/agent-protocol/contracts'
import {attachPrefaceSchema,attachWelcomeSchema,channelCloseRequestSchema,jsonRpcMessageSchema,type AttachWelcome} from '../shared/portable/agent-protocol/control-contracts'
import {AgentChannelState} from '../shared/portable/agent-protocol/channel-state'
import {AGENT_FRAME_FIXED_HEADER_BYTES,decodeAgentFrame,encodeAgentFrame,inspectAgentFramePrefix} from '../shared/portable/agent-protocol/frame'

// Transport owner must authenticate the SSH peer before providing this byte stream.
// No network credentials or arbitrary command are part of the Agent RPC surface.
export interface AgentByteStream {
  read(maximumBytes:number):Promise<Uint8Array>
  write(bytes:Uint8Array):Promise<void>
  close():Promise<void>
}
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true})
class PacketReader {
  private pending=new Uint8Array(0)
  constructor(private stream:AgentByteStream){}
  async take(n:number){
    while(this.pending.length<n){
      const next=await this.stream.read(Math.min(n-this.pending.length,65536))
      if(!next.length||next.length>n-this.pending.length)throw new Error('Agent stream closed or invalid')
      const bytes=new Uint8Array(this.pending.length+next.length);bytes.set(this.pending);bytes.set(next,this.pending.length);this.pending=bytes
    }
    const result=this.pending.slice(0,n);this.pending=this.pending.slice(n);return result
  }
  async frame(){
    const prefix=await this.take(AGENT_FRAME_FIXED_HEADER_BYTES)
    const {encodedByteLength}=inspectAgentFramePrefix(prefix)
    const bytes=new Uint8Array(encodedByteLength);bytes.set(prefix);bytes.set(await this.take(encodedByteLength-prefix.length),prefix.length)
    return bytes
  }
}
type Pending={channel:AgentChannelState;id:string;schema:z.ZodType;response?:{value:unknown}|{error:true};resolve:(v:any)=>void;reject:(e:unknown)=>void}
// Control-only projection of Desktop AgentProtocolClient. One reader and unique
// channel epochs; close notification, not just response receipt, settles a call.
export class AgentControl {
  private pending=new Map<string,Pending>()
  private next=1
  private closed=false
  private writes:Promise<void>=Promise.resolve()
  private constructor(private stream:AgentByteStream,private reader:PacketReader,readonly welcome:AttachWelcome){void this.receive()}
  static async connect(stream:AgentByteStream,input:{controllerId:string;clientNonce:string;installationId:string;binaryDigest:string;hostRevision?:number;hostKeyGeneration?:number}){
    try{
      const preface=attachPrefaceSchema.parse({type:'goodbuddy-agent-attach',protocol:AGENT_PROTOCOL_VERSION,goodBuddyVersion:'0.1.0-mobile',controllerId:input.controllerId,clientNonce:input.clientNonce,hostRevision:input.hostRevision??1,hostKeyGeneration:input.hostKeyGeneration??1})
      const body=enc.encode(JSON.stringify(preface));const packet=new Uint8Array(4+body.length);new DataView(packet.buffer).setUint32(0,body.length);packet.set(body,4);await stream.write(packet)
      const length=new DataView((await new PacketReader(stream).take(4)).buffer).getUint32(0)
      if(!length||length>4096)throw new Error('Invalid Agent welcome size')
      const reader=new PacketReader(stream)
      const welcome=attachWelcomeSchema.parse(JSON.parse(dec.decode(await reader.take(length))))
      if(welcome.installationId!==input.installationId||welcome.binaryDigest!==input.binaryDigest||welcome.protocol.major!==AGENT_PROTOCOL_VERSION.major||welcome.protocol.minor!==AGENT_PROTOCOL_VERSION.minor)throw new Error('Agent installation identity changed')
      return new AgentControl(stream,reader,welcome)
    }catch(error){await stream.close().catch(()=>undefined);throw error}
  }
  request<T>(method:string,params:unknown,schema:z.ZodType<T>):Promise<T>{
    if(this.closed||this.pending.size>=4||this.next>128)return Promise.reject(new Error('Agent control unavailable or exhausted'))
    const sequence=String(this.next++),channelId='mobile-'+sequence,id='control-'+sequence
    const channel=new AgentChannelState({connectionId:this.welcome.connectionId,generation:this.welcome.generation,channelId,channelEpoch:sequence,inboundDirection:'agent-to-main'})
    const payload=enc.encode(JSON.stringify({jsonrpc:'2.0',id,method,params}))
    const bytes=encodeAgentFrame({header:channel.reserveOutbound({protocolMajor:AGENT_PROTOCOL_VERSION.major,protocolMinor:AGENT_PROTOCOL_VERSION.minor,connectionId:this.welcome.connectionId,generation:this.welcome.generation,channelId,channelEpoch:sequence,direction:'main-to-agent',kind:'control',payloadLength:payload.length}),payload})
    return new Promise<T>((resolve,reject)=>{
      this.pending.set(channelId,{channel,id,schema,resolve,reject})
      this.writes=this.writes.then(()=>this.stream.write(bytes))
      void this.writes.catch(()=>this.close())
    })
  }
  private async receive(){
    try{
      while(!this.closed){
        const frame=decodeAgentFrame(await this.reader.frame(),{protocolMajor:AGENT_PROTOCOL_VERSION.major,maximumProtocolMinor:AGENT_PROTOCOL_VERSION.minor,connectionId:this.welcome.connectionId,generation:this.welcome.generation})
        const p=this.pending.get(frame.header.channelId);if(!p)throw new Error('Unknown Agent channel')
        p.channel.acceptInbound(frame.header)
        const payload=JSON.parse(dec.decode(frame.payload))
        if(frame.header.kind==='ack'){const ack=frameAcknowledgmentSchema.parse(payload);if(ack.acknowledgedSequence!=='1')throw new Error('Unexpected Agent ACK');continue}
        if(frame.header.kind!=='control')throw new Error('Unexpected Agent frame')
        const message=jsonRpcMessageSchema.parse(payload)
        if('method' in message){
          const close=channelCloseRequestSchema.parse(message.params)
          if(message.method!=='channel/close'||'id' in message||close.channelId!==frame.header.channelId||close.channelEpoch!==p.channel.channelEpoch||!p.response)throw new Error('Invalid Agent channel close')
          this.pending.delete(close.channelId);p.channel.close()
          if('error' in p.response)p.reject(new Error('Agent rejected control request'))
          else p.resolve(p.response.value)
        }else{
          if(message.id!==p.id||p.response)throw new Error('Invalid Agent response identity')
          p.response='error' in message?{error:true}:{value:p.schema.parse(message.result)}
        }
      }
    }catch{await this.close()}
  }
  async close(){
    if(this.closed)return
    this.closed=true
    for(const p of this.pending.values())p.reject(new Error('Agent connection closed; result not confirmed'))
    this.pending.clear();await this.stream.close().catch(()=>undefined)
  }
}
