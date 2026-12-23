import { createServer } from 'node:http'
import { createHash, randomInt } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const swiftFile = fileURLToPath(new URL('./ocr-fixture.swift', import.meta.url))
const hash = text => createHash('sha256').update(text).digest('hex')
const tool = {
  name: 'ocr_read_fixture',
  description: '对测试用像素图片运行真实本地 OCR，返回图片中的文字。只读取合成测试样本。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
}

export function createOcrFixture() {
  const marker = `MOBILE OCR ${randomInt(100000, 999999)}`
  const expectedSha256 = hash(marker)
  let callCount = 0
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 8192) { res.writeHead(413).end(); return }
    }
    let rpc
    try { rpc = JSON.parse(body) } catch { res.writeHead(400).end(); return }
    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      res.writeHead(400).end()
      return
    }
    const reply = (result, error) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, ...(error ? { error } : { result }) }))
    }
    if (rpc.method === 'initialize') {
      reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'OCR verification fixture', version: '1.0.0' } })
    } else if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end()
    } else if (rpc.method === 'tools/list') {
      reply({ tools: [tool] })
    } else if (rpc.method === 'tools/call' && rpc.params?.name === tool.name && rpc.params.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments) && Object.keys(rpc.params.arguments).length === 0) {
      callCount++
      try {
        const { stdout } = await run('/usr/bin/swift', [swiftFile, marker], { timeout: 60_000, maxBuffer: 64_000 })
        const { text } = JSON.parse(stdout)
        const recognizedSha256 = hash(text)
        const verified = expectedSha256 === recognizedSha256
        console.log(JSON.stringify({ tool: tool.name, verified, recognizedSha256 }))
        reply({ isError: !verified, content: [{ type: 'text', text }] })
      } catch {
        reply({ isError: true, content: [{ type: 'text', text: '真实 OCR 未成功运行。' }] })
      }
    } else {
      reply(undefined, { code: -32602, message: 'Unsupported fixture request' })
    }
  })
  return { server, expectedSha256, get callCount() { return callCount } }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, expectedSha256 } = createOcrFixture()
  server.listen(0, '127.0.0.1', () => {
    console.log(JSON.stringify({ endpoint: `http://127.0.0.1:${server.address().port}/mcp`, expectedSha256 }))
  })
}
