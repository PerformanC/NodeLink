import assert from 'node:assert/strict'
import test from 'node:test'
import handlerModule from './api/loadTracks.ts'
import type { ApiRequest, ApiResponse } from './typings/api/api.types.ts'

type Captured = {
  resolved: string[]
  searched: Array<{ source?: string; query: string }>
  response: unknown
}

async function runHandler(
  identifier: string,
  captured: Captured,
  nodelink: Record<string, unknown>
): Promise<void> {
  const req = { method: 'GET', headers: {} } as ApiRequest
  const res = {} as ApiResponse
  const parsedUrl = new URL(
    `http://localhost/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`
  )
  await handlerModule.handler(
    nodelink as never,
    req,
    res,
    (_req, _res, data) => {
      captured.response = data
    },
    parsedUrl
  )
}

test('spotify:track URI is resolved instead of searched', async () => {
  const seen: Array<{ source?: string; query: string }> = []
  const captured: Captured = { resolved: [], searched: seen, response: null }
  const nodelink = {
    options: { search: { defaultSource: 'youtube' } },
    sources: {
      matchesPattern: (value: string) => /^spotify:track:/.test(value),
      resolve: async (url: string) => {
        captured.resolved.push(url)
        return { loadType: 'track', data: { identifier: url } }
      },
      unifiedSearch: async (query: string) => {
        seen.push({ query })
        return { loadType: 'search', data: [] }
      },
      search: async (source: string | undefined, query: string) => {
        seen.push({ source, query })
        return { loadType: 'search', data: [] }
      }
    }
  }

  await runHandler('spotify:track:4cOdK2wGLETKBW3PvgPWqT', captured, nodelink)

  assert.deepEqual(captured.resolved, ['spotify:track:4cOdK2wGLETKBW3PvgPWqT'])
  assert.deepEqual(seen, [])
})

test('source:query search still routes to search', async () => {
  const seen: Array<{ source?: string; query: string }> = []
  const captured: Captured = { resolved: [], searched: seen, response: null }
  const nodelink = {
    options: { search: { defaultSource: 'youtube' } },
    sources: {
      matchesPattern: () => false,
      resolve: async (url: string) => {
        captured.resolved.push(url)
        return { loadType: 'track', data: { identifier: url } }
      },
      unifiedSearch: async (query: string) => {
        seen.push({ query })
        return { loadType: 'search', data: [] }
      },
      search: async (source: string | undefined, query: string) => {
        seen.push({ source, query })
        return { loadType: 'search', data: [] }
      }
    }
  }

  await runHandler('youtube:lofi hip hop', captured, nodelink)

  assert.deepEqual(captured.resolved, [])
  assert.deepEqual(seen, [{ source: 'youtube', query: 'lofi hip hop' }])
})
