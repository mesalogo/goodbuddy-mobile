/** Incremental SSE framing, independent of network transport and UI. */
const maximumEventCharacters = 1024 * 1024

export class SseFramingError extends Error {
  constructor() {
    super('Model stream event exceeds its size limit')
    this.name = 'SseFramingError'
  }
}

/** Accepts already decoded text; handles CR, LF, CRLF and split CRLF. */
export class SseDataParser {
  private line = ''
  private data: string[] = []
  private dataLength = 0
  private skipLf = false

  push(chunk: string): string[] {
    const events: string[] = []
    let start = 0
    if (this.skipLf && chunk.length) {
      if (chunk[0] === '\n') start = 1
      this.skipLf = false
    }
    for (let i = start; i < chunk.length; i++) {
      const ch = chunk[i]
      if (ch !== '\r' && ch !== '\n') continue
      this.append(chunk.slice(start, i))
      this.endLine(events)
      if (ch === '\r') {
        if (chunk[i + 1] === '\n') i++
        else if (i === chunk.length - 1) this.skipLf = true
      }
      start = i + 1
    }
    this.append(chunk.slice(start))
    return events
  }

  private append(value: string): void {
    if (this.line.length + value.length > maximumEventCharacters) throw new SseFramingError()
    this.line += value
  }

  private endLine(events: string[]): void {
    const line = this.line
    this.line = ''
    if (!line.length) {
      if (this.data.length) events.push(this.data.join('\n'))
      this.data = []
      this.dataLength = 0
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    if (field !== 'data') return
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    this.dataLength += value.length + 1
    if (this.dataLength > maximumEventCharacters) throw new SseFramingError()
    this.data.push(value)
  }
}
