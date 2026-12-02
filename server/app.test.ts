import { describe, expect, it } from 'vitest'
import { createApp, createSlidingWindowLimiter, isAllowedOrigin } from './app.js'

// The sandbox blocks socket binds, so these tests drive the real Express
// stack directly instead of listening on an ephemeral port.
const app = createApp() as unknown as {
  request: object
  response: object
  handle: (req: unknown, res: unknown, done: (error?: unknown) => void) => void
}

type Captured = { status: number; body: string; headers: Record<string, string> }

function get(path: string, reqHeaders: Record<string, string> = {}): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const req = Object.create(app.request)
    const normalizedReqHeaders = Object.fromEntries(
      Object.entries(reqHeaders).map(([key, value]) => [key.toLowerCase(), value]),
    )
    Object.assign(req, { method: 'GET', url: path, originalUrl: path, headers: normalizedReqHeaders })
    const res = Object.create(app.response)
    const headers: Record<string, string> = {}
    let body = ''
    Object.defineProperty(res, 'headersSent', { value: false })
    Object.assign(res, {
      statusCode: 200,
      setHeader: (name: string, value: string | string[]) => {
        headers[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
      },
      getHeader: (name: string) => headers[String(name).toLowerCase()],
      getHeaders: () => ({ ...headers }),
      removeHeader: (name: string) => { delete headers[String(name).toLowerCase()] },
      write: (chunk: unknown) => { body += String(chunk); return true },
      end: (chunk?: unknown) => {
        if (chunk !== undefined) body += String(chunk)
        resolve({ status: res.statusCode as number, body, headers })
        return res
      },
    })
    req.res = res
    res.req = req
    try {
      app.handle(req, res, (error: unknown) => (error ? reject(error) : resolve({ status: 404, body, headers })))
    } catch (error) { reject(error) }
  })
}

describe('api validation', () => {
  it('reports provider status without secrets', async () => {
    const response = await get('/api/status')
    expect(response.status).toBe(200)
    const payload = JSON.parse(response.body) as { data: { alphaVantageConfigured: boolean } }
    expect(typeof payload.data.alphaVantageConfigured).toBe('boolean')
  })

  it('restricts CORS to allowed origins instead of wildcard', async () => {
    const local = await get('/api/status', { Origin: 'http://localhost:4173' })
    expect(local.headers['access-control-allow-origin']).toBe('http://localhost:4173')

    const vercel = await get('/api/status', { Origin: 'https://priced-in.vercel.app' })
    expect(vercel.headers['access-control-allow-origin']).toBe('https://priced-in.vercel.app')

    const blocked = await get('/api/status', { Origin: 'https://evil.example' })
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined()

    expect(isAllowedOrigin('http://127.0.0.1:8787')).toBe(true)
    expect(isAllowedOrigin('https://priced-in-preview-123.vercel.app')).toBe(true)
    expect(isAllowedOrigin('https://priced-in.vercel.app.evil.example')).toBe(false)
    expect(isAllowedOrigin('https://other-app.vercel.app')).toBe(false)
  })

  it('rejects invalid or oversized btc history windows without calling providers', async () => {
    const nextYear = new Date().getUTCFullYear() + 1
    expect((await get('/api/btc/history?start=2025-01&end=2024-01')).status).toBe(400)
    expect((await get('/api/btc/history?start=soon&end=2025-01')).status).toBe(400)
    expect((await get('/api/btc/history?start=2024-13&end=2024-14')).status).toBe(400)
    expect((await get('/api/btc/history?start=2009-01&end=2010-08')).status).toBe(400)
    expect((await get(`/api/btc/history?start=2024-01&end=${nextYear}-01`)).status).toBe(400)
    expect((await get('/api/btc/history?start=2018-01&end=2024-01')).status).toBe(400)
  })

  it('rejects invalid or oversized cpi windows without calling providers', async () => {
    const nextYear = new Date().getUTCFullYear() + 1
    expect((await get('/api/cpi/history?startYear=2000&endYear=2035')).status).toBe(400)
    expect((await get('/api/cpi/history?startYear=1900&endYear=1905')).status).toBe(400)
    expect((await get('/api/cpi/history?startYear=2024&endYear=2020')).status).toBe(400)
    expect((await get(`/api/cpi/history?startYear=2020&endYear=${nextYear}`)).status).toBe(400)
  })

  it('rejects empty, malformed, or overly long tickers without calling providers', async () => {
    expect((await get('/api/stocks/123')).status).toBe(400)
    expect((await get('/api/stocks/ABCDEFGHIJK')).status).toBe(400)
    expect((await get('/api/stocks/...')).status).toBe(400)
  })

  it('enforces sliding-window per-IP rate limiting with bounded map size', () => {
    const limiter = createSlidingWindowLimiter(2, 1000, 2)
    expect(limiter.allow('1.1.1.1', 100)).toBe(true)
    expect(limiter.allow('1.1.1.1', 200)).toBe(true)
    expect(limiter.allow('1.1.1.1', 300)).toBe(false)
    expect(limiter.allow('1.1.1.1', 1101)).toBe(true)

    expect(limiter.allow('2.2.2.2', 1102)).toBe(true)
    expect(limiter.allow('3.3.3.3', 1103)).toBe(true)
    expect(limiter.size()).toBeLessThanOrEqual(2)
  })

  it('rejects invalid price periods without calling providers', async () => {
    expect((await get('/api/prices/btc?period=not-a-date')).status).toBe(400)
  })
})
