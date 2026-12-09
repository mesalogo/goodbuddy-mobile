import { detectSupportedImage } from '../shared/portable/image-media-type.ts'

export const MAX_IMAGE_BYTES=4*1024*1024
export const MAX_IMAGE_COUNT=4
export type ImageMime='image/png'|'image/jpeg'
export type ImagePart={type:'image_url';image_url:{url:string}}
export type TextPart={type:'text';text:string}
export type UserContentPart=TextPart|ImagePart

export function isImageMime(mime:string):mime is ImageMime{
  return mime==='image/png'||mime==='image/jpeg'
}

// Structural checks, not a pixel decoder. Preserve exact source bytes, including metadata.
function validPng(bytes:Uint8Array):boolean{
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let offset=8, first=true, data=false
  while(offset+12<=bytes.length){
    const length=view.getUint32(offset), type=view.getUint32(offset+4)
    const end=offset+12+length
    if(end>bytes.length)return false
    if(first&&(type!==0x49484452||length!==13||!view.getUint32(offset+8)||!view.getUint32(offset+12)))return false
    if(!first&&type===0x49484452)return false
    let crc=0xffffffff
    for(let i=offset+4;i<end-4;i++){
      crc^=bytes[i]
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)
    }
    if((~crc>>>0)!==view.getUint32(end-4))return false
    if(type===0x49444154&&length>0)data=true
    if(type===0x49454e44)return !first&&data&&length===0&&end===bytes.length
    first=false;offset=end
  }
  return false
}

function validJpeg(bytes:Uint8Array):boolean{
  let offset=2, frame=false, scan=false, entropy=false, scanData=false
  while(offset<bytes.length){
    if(entropy&&bytes[offset]!==0xff){scanData=true;offset++;continue}
    if(bytes[offset++]!==0xff)return false
    while(offset<bytes.length&&bytes[offset]===0xff)offset++
    if(offset>=bytes.length)return false
    const marker=bytes[offset++]
    if(entropy&&(marker===0||marker>=0xd0&&marker<=0xd7)){scanData=true;continue}
    entropy=false
    if(marker===0xd9)return frame&&scan&&scanData&&offset===bytes.length
    if(marker===0||marker===0xd8||marker>=0xd0&&marker<=0xd7||offset+2>bytes.length)return false
    const size=bytes[offset]*256+bytes[offset+1]
    if(size<2||offset+size>bytes.length)return false
    if([0xc0,0xc1,0xc2].includes(marker)){
      if(size<8||!(bytes[offset+3]*256+bytes[offset+4])||!(bytes[offset+5]*256+bytes[offset+6]))return false
      frame=true
    }
    if(marker===0xda){if(!frame||size<6)return false;scan=true;entropy=true}
    offset+=size
  }
  return false
}

export function validateImageBytes(bytes:Uint8Array,mime:string):asserts mime is ImageMime{
  if(!isImageMime(mime)||!bytes.length||bytes.length>MAX_IMAGE_BYTES)throw new Error('Unsupported image type or size')
  const detected=detectSupportedImage(bytes)
  if(detected.mimeType!==mime||!(mime==='image/png'?validPng(bytes):validJpeg(bytes)))
    throw new Error('Image format or structure does not match the saved material')
}

export function verifiedImagePart(bytes:Uint8Array,mime:string):ImagePart{
  validateImageBytes(bytes,mime)
  // Chunks divisible by three keep base64 padding at the end and bound argument count.
  const encoded:string[]=[]
  for(let i=0;i<bytes.length;i+=12288)
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(i,i+12288))))
  return {type:'image_url',image_url:{url:'data:'+mime+';base64,'+encoded.join('')}}
}

/** Only inline PNG/JPEG in the last user message; no remote URLs or arbitrary parts. */
export function checkedUserParts(value:unknown):UserContentPart[]|null{
  if(!Array.isArray(value)||value.length<2||value.length>1+2*MAX_IMAGE_COUNT)return null
  let total=0, count=0
  const parts:UserContentPart[]=[]
  for(let i=0;i<value.length;i++){
    const part=value[i]
    if(!part||typeof part!=='object')return null
    if(i===0){
      if(part.type!=='text'||typeof part.text!=='string'||!part.text.trim())return null
      parts.push({type:'text',text:part.text});continue
    }
    // An initial prompt is followed by a source label and image, in that order.
    if(part.type!=='text'||typeof part.text!=='string'||!part.text.trim())return null
    const image=value[++i]
    if(image?.type!=='image_url'||typeof image.image_url?.url!=='string')return null
    const url=image.image_url.url
    const match=/^data:image\/(?:png|jpeg);base64,/.exec(url)
    if(!match)return null
    const payload=url.slice(match[0].length)
    if(!payload.length||payload.length%4||payload.length>Math.ceil(MAX_IMAGE_BYTES/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(payload))return null
    total+=payload.length/4*3-(payload.endsWith('==')?2:payload.endsWith('=')?1:0)
    if(++count>MAX_IMAGE_COUNT||total>MAX_IMAGE_BYTES)return null
    parts.push({type:'text',text:part.text},{type:'image_url',image_url:{url}})
  }
  return count&&parts.length===1+count*2?parts:null
}
