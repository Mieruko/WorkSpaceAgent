import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import type { RequestListener } from 'node:http'
import { join } from 'node:path'
import type { McpToolResult } from './mcp-tools'

const MAX_REQUEST_BYTES = 4 * 1024 * 1024
interface Connection { token: string; info: string; config: string }
type Dispatch = (pane: string, name: string, args: Record<string, unknown>) => Promise<McpToolResult>

function erase(path: string) {
  try { unlinkSync(path) } catch { /* Revocation in memory takes effect even if the file is locked. */ }
}

/** A credential only grants access to its issuing process's pane and expires on restart. */
export class PaneBridge {
  private panes = new Map<string, Connection>()
  private tokens = new Map<string, string>()

  constructor(private dir: string) {
    mkdirSync(dir, { mode: 0o700, recursive: true })
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid bridge directory')
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    for (const file of readdirSync(dir)) {
      if (/^[0-9a-f-]{36}\.(info|config)\.json$/.test(file)) erase(join(dir, file))
    }
  }

  issue(pane: string, port: number): Connection {
    this.revoke(pane)
    const base = join(this.dir, randomUUID())
    const connection = { token: randomBytes(32).toString('hex'), info: base + '.info.json', config: base + '.config.json' }
    writeFileSync(connection.info, JSON.stringify({ paneId: pane, port, token: connection.token }), { mode: 0o600, flag: 'wx' })
    this.panes.set(pane, connection)
    this.tokens.set(connection.token, pane)
    return connection
  }

  revoke(pane: string): void {
    const connection = this.panes.get(pane)
    if (!connection) return
    this.tokens.delete(connection.token)
    this.panes.delete(pane)
    erase(connection.info)
    erase(connection.config)
  }

  close(): void {
    for (const pane of this.panes.keys()) this.revoke(pane)
  }

  listener(dispatch: Dispatch): RequestListener {
    return (request, response) => {
      const reject = (status: number) => {
        request.resume()
        response.writeHead(status, { connection: 'close' }).end()
      }
      if (request.method !== 'POST' || request.url !== '/call') return reject(404)
      const token = request.headers['x-wsa-token']
      if (typeof token !== 'string' || request.headers.origin !== undefined) return reject(403)
      const pane = this.tokens.get(token)
      if (!pane) return reject(403)
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return reject(415)
      if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) return reject(413)
      const chunks: Buffer[] = []
      let size = 0
      request.on('error', () => response.destroy())
      request.on('data', (chunk: Buffer) => {
        if (response.writableEnded) return
        size += chunk.length
        if (size > MAX_REQUEST_BYTES) return reject(413)
        chunks.push(chunk)
      })
      request.on('end', async () => {
        if (response.writableEnded || response.destroyed) return
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reject(400) }
        if (this.tokens.get(token) !== pane || body?.paneId !== pane) return reject(403)
        const args = body.arguments ?? {}
        if (typeof body.name !== 'string' || !body.name || typeof args !== 'object' || Array.isArray(args)) return reject(400)
        try {
          const result = await dispatch(pane, body.name, args)
          if (this.tokens.get(token) !== pane) return reject(403)
          const payload = Buffer.from(JSON.stringify(result))
          response.writeHead(200, { 'content-type': 'application/json', 'content-length': payload.length }).end(payload)
        } catch {
          if (!response.headersSent) reject(500)
        }
      })
    }
  }
}
