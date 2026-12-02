import 'dotenv/config'
import express, { type Request } from 'express'
import cors from 'cors'
import { prices } from './prices.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type CacheEntry = { expiresAt: number; value: unknown }

function apiCachePath() {
  return process.env.VERCEL ? join('/tmp', 'priced-in-cache-data.json') : join(process.cwd(), 'server', 'cache-data.json')
}

function loadCache(path: string): Record<string, CacheEntry> {
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, CacheEntry>
      : {}
  } catch {
    return {}
  }
}

const cachePath = apiCachePath()
const cache: Record<string, CacheEntry> = loadCache(cachePath)

const now = () => new Date().toISOString()
const envelope = <T>(data: T, source: string, status: 'fresh' | 'cached' | 'unavailable', message?: string) => ({ data, source, status, retrievedAt: now(), ...(message ? { message } : {}) })
function readCache<T>(key: string): T | undefined { const entry = cache[key]; return entry && entry.expiresAt > Date.now() ? entry.value as T : undefined }
function saveCache(key: string, value: unknown, ttlMs: number) {
  cache[key] = { value, expiresAt: Date.now() + ttlMs }
  try { writeFileSync(cachePath, JSON.stringify(cache)) } catch { /* ephemeral serverless cache */ }
}
async function fetchJson(url: string) { const response = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Priced-In comparison app' } }); if (!response.ok) throw new Error(`Provider returned ${response.status}`); return response.json() as Promise<unknown> }

export function isAllowedOrigin(origin: string): boolean {
  const configured = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (configured.includes(origin)) return true
  if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) return true
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL && origin === `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) return true
  try {
    const parsed = new URL(origin)
    if (parsed.origin !== origin) return false
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true
    }
    if (
      parsed.protocol === 'https:' &&
      /^priced-in(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(parsed.hostname)
    ) {
      return true
    }
  } catch {
    return false
  }
  return false
}

export function createSlidingWindowLimiter(maxRequests: number, windowMs: number, maxKeys = 1000) {
  const buckets = new Map<string, number[]>()
  return {
    allow(key: string, nowMs = Date.now()): boolean {
      const cutoff = nowMs - windowMs
      const existing = buckets.get(key)?.filter((ts) => ts > cutoff) ?? []
      if (existing.length >= maxRequests) {
        buckets.set(key, existing)
        return false
      }
      if (!buckets.has(key) && buckets.size >= maxKeys) {
        for (const [entryKey, timestamps] of buckets) {
          const active = timestamps.filter((ts) => ts > cutoff)
          if (active.length === 0) buckets.delete(entryKey)
          else buckets.set(entryKey, active)
        }
        if (buckets.size >= maxKeys) {
          const oldestKey = buckets.keys().next().value
          if (oldestKey !== undefined) buckets.delete(oldestKey)
        }
      }
      existing.push(nowMs)
      buckets.delete(key)
      buckets.set(key, existing)
      return true
    },
    size(): number {
      return buckets.size
    },
  }
}

function getClientIp(request: Request): string {
  if (process.env.VERCEL) {
    const vercelIp = request.headers['x-vercel-forwarded-for'] ?? request.headers['x-real-ip'] ?? request.headers['x-forwarded-for']
    const raw = Array.isArray(vercelIp) ? vercelIp[0] : vercelIp
    if (typeof raw === 'string' && raw.trim()) return raw.split(',')[0].trim().slice(0, 64)
  }
  const socketAddr = (request.socket as { remoteAddress?: string } | undefined)?.remoteAddress
  if (typeof socketAddr === 'string' && socketAddr.trim()) return socketAddr.trim().slice(0, 64)
  const forwarded = request.headers['x-forwarded-for']
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded
  if (typeof raw === 'string' && raw.trim()) return raw.split(',')[0].trim().slice(0, 64)
  return 'unknown'
}

const BTC_MIN_MONTH = '2010-07'
const BTC_MAX_MONTHS = 60
const CPI_MIN_YEAR = 1913
const STOCK_IP_MAX_PER_HOUR = 10
const STOCK_IP_WINDOW_MS = 60 * 60 * 1000
const STOCK_IP_MAX_KEYS = 1000

export function createApp() {
  const app = express()
  const stockIpLimiter = createSlidingWindowLimiter(STOCK_IP_MAX_PER_HOUR, STOCK_IP_WINDOW_MS, STOCK_IP_MAX_KEYS)

  app.use(cors({
    origin(origin, callback) {
      if (!origin || isAllowedOrigin(origin)) return callback(null, true)
      return callback(null, false)
    },
  }))
  app.use('/api/prices', prices)

  app.get('/api/status', (_request, response) => response.json(envelope({ alphaVantageConfigured: Boolean(process.env.ALPHA_VANTAGE_API_KEY), providers: { cpi: 'BLS public API', bitcoin: 'Coinbase Exchange', stocks: process.env.ALPHA_VANTAGE_API_KEY ? 'Alpha Vantage configured' : 'Alpha Vantage key required' } }, 'Local provider status', 'fresh')))

  app.get('/api/btc/spot', async (_request, response) => {
    try {
      const payload = await fetchJson('https://api.exchange.coinbase.com/products/BTC-USD/ticker') as { price: string; open_24h?: string }
      const price = Number(payload.price); const open = Number(payload.open_24h)
      if (!Number.isFinite(price)) throw new Error('Malformed BTC ticker')
      response.json(envelope({ price, change24h: Number.isFinite(open) && open ? (price - open) / open * 100 : undefined }, 'Coinbase Exchange BTC-USD ticker', 'fresh'))
    } catch (error) { response.status(503).json(envelope({ price: 0 }, 'Coinbase Exchange BTC-USD ticker', 'unavailable', error instanceof Error ? error.message : 'BTC spot unavailable')) }
  })

  function dateAtMonthEnd(month: string) { const [year, monthNumber] = month.split('-').map(Number); return new Date(Date.UTC(year, monthNumber, 0, 23, 59, 59)) }
  function monthRange(start: string, end: string) { const output: string[] = []; const date = new Date(`${start}-01T00:00:00Z`); const last = new Date(`${end}-01T00:00:00Z`); while (date <= last) { output.push(date.toISOString().slice(0, 7)); date.setUTCMonth(date.getUTCMonth() + 1) } return output }

  app.get('/api/btc/history', async (request, response) => {
    const start = typeof request.query.start === 'string' ? request.query.start : ''
    const end = typeof request.query.end === 'string' ? request.query.end : ''
    const currentMonth = new Date().toISOString().slice(0, 7)
    if (
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(start) ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(end) ||
      start < BTC_MIN_MONTH ||
      end > currentMonth ||
      start > end
    ) {
      return response.status(400).json(envelope([], 'Coinbase Exchange', 'unavailable', `Use valid start and end months between ${BTC_MIN_MONTH} and ${currentMonth}.`))
    }
    const months = monthRange(start, end)
    if (months.length > BTC_MAX_MONTHS) {
      return response.status(400).json(envelope([], 'Coinbase Exchange', 'unavailable', `Requested range exceeds the ${BTC_MAX_MONTHS}-month maximum.`))
    }
    const key = `btc:${start}:${end}`; const cached = readCache<{ date: string; close: number }[]>(key)
    if (cached) return response.json(envelope(cached, 'Coinbase Exchange BTC-USD daily candles', 'cached'))
    try {
      const candles: [number, number, number, number, number, number][] = []
      const finalDate = dateAtMonthEnd(end)
      for (let beginning = new Date(`${start}-01T00:00:00Z`); beginning <= finalDate;) {
        const next = new Date(Math.min(finalDate.getTime(), beginning.getTime() + 280 * 24 * 60 * 60 * 1000))
        const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${beginning.toISOString()}&end=${next.toISOString()}`
        const batch = await fetchJson(url) as [number, number, number, number, number, number][]
        if (!Array.isArray(batch)) throw new Error('Malformed BTC candle response')
        candles.push(...batch)
        beginning = new Date(next.getTime() + 1000)
      }
      const byMonth = new Map<string, { date: string; close: number }>()
      candles.forEach((candle) => { const date = new Date(candle[0] * 1000).toISOString().slice(0, 10); const month = date.slice(0, 7); const existing = byMonth.get(month); if (!existing || date > existing.date) byMonth.set(month, { date, close: Number(candle[4]) }) })
      const output = months.map((month) => byMonth.get(month)).filter((item): item is { date: string; close: number } => Boolean(item && Number.isFinite(item.close)))
      saveCache(key, output, 24 * 60 * 60 * 1000)
      response.json(envelope(output, 'Coinbase Exchange BTC-USD daily candles; monthly last available close', 'fresh'))
    } catch (error) { response.status(503).json(envelope([], 'Coinbase Exchange', 'unavailable', error instanceof Error ? error.message : 'BTC history unavailable')) }
  })

  const cpiIds = ['CUUR0000SEHA', 'CUUR0000SAF11', 'CUUR0000SAT', 'CUUR0000SAH2', 'CUUR0000SA0']
  app.get('/api/cpi/history', async (request, response) => {
    const startYear = Number(request.query.startYear); const endYear = Number(request.query.endYear)
    const currentYear = new Date().getUTCFullYear()
    if (
      !Number.isInteger(startYear) ||
      !Number.isInteger(endYear) ||
      startYear < CPI_MIN_YEAR ||
      endYear > currentYear ||
      startYear > endYear ||
      endYear - startYear > 9
    ) {
      return response.status(400).json(envelope([], 'BLS CPI', 'unavailable', `Use valid calendar years between ${CPI_MIN_YEAR} and ${currentYear} spanning at most ten years.`))
    }
    const key = `cpi:${startYear}:${endYear}`; const cached = readCache<{ month: string; series: string; value: number }[]>(key)
    if (cached) return response.json(envelope(cached, 'BLS CPI public API', 'cached'))
    try {
      const source = await fetch('https://api.bls.gov/publicAPI/v2/timeseries/data/', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seriesid: cpiIds, startyear: String(startYear), endyear: String(endYear) }) })
      if (!source.ok) throw new Error(`BLS returned ${source.status}`)
      const payload = await source.json() as { status?: string; Results?: { series?: { seriesID: string; data: { year: string; period: string; value: string }[] }[] } }
      if (payload.status !== 'REQUEST_SUCCEEDED') throw new Error('BLS did not return requested CPI series')
      const output = (payload.Results?.series ?? []).flatMap((series) => series.data.filter((item) => /^M\d{2}$/.test(item.period)).map((item) => ({ month: `${item.year}-${item.period.slice(1)}`, series: series.seriesID, value: Number(item.value) }))).filter((item) => Number.isFinite(item.value))
      saveCache(key, output, 24 * 60 * 60 * 1000)
      response.json(envelope(output, 'BLS CPI U.S. city average, not seasonally adjusted', 'fresh'))
    } catch (error) { response.status(503).json(envelope([], 'BLS CPI', 'unavailable', error instanceof Error ? error.message : 'CPI history unavailable')) }
  })

  app.get('/api/stocks/:ticker', async (request, response) => {
    const rawTicker = typeof request.params.ticker === 'string' ? request.params.ticker : ''
    const ticker = rawTicker.toUpperCase().replace(/[^A-Z.\-]/g, '')
    if (!ticker || ticker.length > 10 || !/^[A-Z][A-Z.\-]{0,9}$/.test(ticker)) {
      return response.status(400).json(envelope([], 'Alpha Vantage', 'unavailable', 'Enter a valid U.S. ticker (1-10 characters).'))
    }
    if (!process.env.ALPHA_VANTAGE_API_KEY) return response.status(424).json(envelope([], 'Alpha Vantage', 'unavailable', 'Add ALPHA_VANTAGE_API_KEY to the deployment environment.'))
    const key = `stock-dated:${ticker}`; const cached = readCache<{ month: string; date: string; adjustedClose: number; close: number }[]>(key)
    if (cached) return response.json(envelope(cached, `Alpha Vantage ${ticker} monthly adjusted`, 'cached'))
    if (!stockIpLimiter.allow(getClientIp(request))) {
      return response.status(429).json(envelope([], 'Alpha Vantage', 'unavailable', 'Too many uncached stock requests from this address. Cached tickers remain available; try again later.'))
    }
    const budgetKey = `alpha-budget:${new Date().toISOString().slice(0, 10)}`
    const used = readCache<number>(budgetKey) ?? 0
    if (used >= 20) return response.status(429).json(envelope([], 'Alpha Vantage', 'unavailable', 'The daily request budget has been reached. Cached tickers remain available; try again tomorrow.'))
    saveCache(budgetKey, used + 1, 48 * 60 * 60 * 1000)
    try {
      const url = `https://www.alphavantage.co/query?function=TIME_SERIES_MONTHLY_ADJUSTED&symbol=${encodeURIComponent(ticker)}&apikey=${encodeURIComponent(process.env.ALPHA_VANTAGE_API_KEY)}`
      const payload = await fetchJson(url) as Record<string, unknown>
      const series = payload['Monthly Adjusted Time Series'] as Record<string, Record<string, string>> | undefined
      if (!series) throw new Error(typeof payload.Note === 'string' ? payload.Note : 'Ticker unavailable or malformed provider response')
      const output = Object.entries(series).map(([month, item]) => ({ month: month.slice(0, 7), date: month, adjustedClose: Number(item['5. adjusted close']), close: Number(item['4. close']) })).filter((item) => Number.isFinite(item.adjustedClose) && Number.isFinite(item.close)).sort((a, b) => a.month.localeCompare(b.month))
      if (!output.length) throw new Error('No usable adjusted-close observations returned')
      saveCache(key, output, 24 * 60 * 60 * 1000)
      response.json(envelope(output, `Alpha Vantage ${ticker} monthly adjusted`, 'fresh'))
    } catch (error) { response.status(503).json(envelope([], 'Alpha Vantage', 'unavailable', error instanceof Error ? error.message : 'Stock history unavailable')) }
  })

  return app
}
