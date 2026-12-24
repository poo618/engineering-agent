import { describe, expect, spyOn, test } from 'bun:test'
import { createHealthRoutes } from '../custom-routes'

const healthy = async () => {}
const broken = async () => {
  throw new Error('SQLITE_CANTOPEN: unable to open database file ./prisma/dev.db')
}
const brokenNonError = async () => {
  throw 'driver unavailable'
}

describe('GET /health', () => {
  test('reports ok when the database probe succeeds', async () => {
    const app = createHealthRoutes(healthy)
    const res = await app.request('/health')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.db).toBe('up')
    expect(body.error).toBeUndefined()
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false)
  })

  test('is not cacheable', async () => {
    const app = createHealthRoutes(healthy)
    const res = await app.request('/health')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  test('reports 503 when the database is down', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const app = createHealthRoutes(broken)
      const res = await app.request('/health')

      expect(res.status).toBe(503)
      const body = await res.json()
      expect(body.ok).toBe(false)
      expect(body.db).toBe('down')
      expect(body.error).toBe('database unreachable')
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false)
    } finally {
      log.mockRestore()
    }
  })

  test('does not leak driver internals from the 503 body', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const app = createHealthRoutes(broken)
      const res = await app.request('/health')
      const raw = await res.text()

      expect(raw).not.toContain('SQLITE_CANTOPEN')
      expect(raw).not.toContain('dev.db')
      // The cause still has to reach the operator somewhere.
      expect(log).toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  test('reports 503 when the probe throws a non-Error', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const app = createHealthRoutes(brokenNonError)
      const res = await app.request('/health')

      expect(res.status).toBe(503)
      const body = await res.json()
      expect(body.ok).toBe(false)
      expect(body.db).toBe('down')
    } finally {
      log.mockRestore()
    }
  })

  test('does not answer other paths', async () => {
    const app = createHealthRoutes(healthy)
    const res = await app.request('/nope')
    expect(res.status).toBe(404)
  })
})
