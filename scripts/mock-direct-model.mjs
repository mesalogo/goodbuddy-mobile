// Deterministic local fixture, not a model provider. No account or API key.
import { createServer } from 'node:http'

const port = Number(process.env.MOCK_MODEL_PORT ?? 8788)
const host = '127.0.0.1'
const maxBodyBytes = 1024 * 1024
const frame = (delta, finish_reason = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, fixture: true }))
  }
  if (req.method === 'GET' && new URL(req.url, 'http://localhost').pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    return res.end(JSON.stringify({ object: 'list', data: [{id:'probe-model'}, {id:'probe-model-secondary'}] }))
  }
  if (req.method !== 'POST' || new URL(req.url, 'http://localhost').pathname !== '/v1/chat/completions') {
    res.writeHead(404).end()
    return
  }
  try {
    const parts = []
    let size = 0
    for await (const part of req) {
      size += part.length
      if (size > maxBodyBytes) { res.writeHead(413).end(); return }
      parts.push(part)
    }
    const request = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (!Array.isArray(request.messages) || !request.messages.length || request.stream !== true) {
      res.writeHead(400).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
    res.write(frame({ role: 'assistant' }))
    res.write(frame({ content: '本地测试夹具（非真实模型）。' }))
    res.end(frame({ content: '已收到 ' + request.messages.length + ' 条历史与当前消息。' }) +
      frame({}, 'stop') + 'data: [DONE]\n\n')
  } catch {
    if (!res.headersSent) res.writeHead(400)
    res.end()
  }
})
server.listen(port, host, () => process.stdout.write('MOCK_DIRECT_MODEL_LISTENING http://' + host + ':' + server.address().port + '/v1\n'))
