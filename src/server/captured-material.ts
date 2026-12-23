import { isImageMime, validateImageBytes } from '../model/image-input'
import type { CapturedReceive } from './connection'

export type CapturedMaterial = {
  operationId: string
  sourceId: string
  filename: string
  mimeType: string
  sha256: string
  bytes: Uint8Array
}

export type CapturePreview =
  | { kind: 'text'; text: string }
  | { kind: 'image'; message: string }
  | { kind: 'file'; message: string }

/** Server text material is a lossless UTF-8 round trip, never an OCR or transcription. */
export function capturedPreview(material: CapturedMaterial): CapturePreview {
  const { bytes, mimeType } = material
  if (!bytes.length) return { kind: 'file', message: '这是空文件，无法接收或用于请求。手机原件仍保留。' }
  if (/^text\/[a-z0-9.+-]{1,80}$/i.test(mimeType)) {
    if (bytes.length > 64_000) return { kind: 'file', message: '文字超过单次请求的 64 KB 上限，仍可保存原文件。' }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      const encoded = new TextEncoder().encode(text)
      if (text.trim() && !text.includes('\u0000') && encoded.length === bytes.length && encoded.every((value, i) => value === bytes[i])) return { kind: 'text', text }
    } catch { /* The original bytes can still be saved as a file. */ }
    return { kind: 'file', message: '文字无法完整解析为 UTF-8，仍可保存原文件。' }
  }
  if (isImageMime(mimeType)) {
    try { validateImageBytes(bytes, mimeType) }
    catch { return { kind: 'file', message: '照片格式无法预览或超过 4 MiB，仍可保存原文件。' } }
    return { kind: 'image', message: '已核对照片原件。组织助手目前只支持当次文字材料。' }
  }
  if (mimeType.startsWith('audio/')) return { kind: 'file', message: '录音原件可保存到文件或笔记；尚未转写为文字。' }
  return { kind: 'file', message: '此文件尚未解析。可保存原件，暂不能用于组织助手当前请求。' }
}

export function matchesCapturedSource(value: CapturedReceive, material: CapturedMaterial) {
  return value.sourceId === material.sourceId && value.filename === material.filename &&
    value.size === material.bytes.length && value.sha256 === material.sha256
}
