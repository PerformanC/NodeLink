import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'

import type NodelinkServer from '../index.ts'
import AdmissionManager from '../managers/admissionManager.ts'
import type { AdmissionConfig } from '../typings/admission/admission.types.ts'
import {
  type BunServerContext,
  type BunSocketWrapper,
  createBunServer
} from './bunServer.ts'
import { setupWebSocketEvents } from './wsRouter.ts'

/* INFO: Bun-only regression; run with `bun test src/server/bunServer.test.ts` */
const skip = typeof Bun === 'undefined' ? 'requires the Bun runtime' : false

const PASSWORD = 'test-password'

async function startBunServer(
  config: Partial<AdmissionConfig>,
  getRequestHandler: Parameters<typeof createBunServer>[1] = () =>
    Promise.reject(new Error('REST is not used in this test')),
  overrides: Record<string, unknown> = {}
) {
  const options = {
    server: { host: '127.0.0.1', port: 0, password: PASSWORD },
    playback: { voiceReceive: { enabled: false } },
    cluster: {}
  }
  const admission = new AdmissionManager(
    { options } as unknown as ConstructorParameters<typeof AdmissionManager>[0],
    config
  )
  const socketBus = new EventEmitter()
  const context = {
    options,
    admissionManager: admission,
    socket: socketBus,
    sessions: { isResumable: () => false },
    pluginManager: { callHook: () => {} },
    ...overrides
  } as unknown as BunServerContext

  const server = createBunServer(context, getRequestHandler)

  return {
    context,
    baseUrl: `http://127.0.0.1:${server.port}`,
    url: `ws://127.0.0.1:${server.port}/v4/websocket`,
    socketBus,
    close: async () => {
      admission.destroy()
      await server.stop(true)
    }
  }
}

test('Bun sends delegated live chat as text and binary frames', {
  skip
}, async (t) => {
  const harness = await startBunServer({}, undefined, {
    sourceWorkerManager: {
      delegate: (
        _req: unknown,
        stream: {
          send: (data: string) => void
          write: (data: Buffer) => void
          end: () => void
        }
      ) => {
        stream.send('chat')
        stream.write(Buffer.from([0, 255]))
        stream.end()
      }
    }
  })
  t.after(harness.close)
  setupWebSocketEvents(harness.context as NodelinkServer)

  const ws = new WebSocket(
    harness.url.replace(/\/websocket$/, '/websocket/youtube/live/video'),
    {
      headers: {
        Authorization: PASSWORD,
        'Client-Name': 'bun-release-test/1.0.0',
        'User-Id': '123456789012345678'
      }
    } as unknown as string[]
  )
  ws.binaryType = 'arraybuffer'
  const messages: Array<string | Buffer> = []
  ws.addEventListener('message', ({ data }) => {
    messages.push(typeof data === 'string' ? data : Buffer.from(data))
  })
  const closed = await new Promise<CloseEvent>((resolve, reject) => {
    ws.addEventListener('close', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  assert.equal(closed.code, 1000)
  assert.deepEqual(messages, ['chat', Buffer.from([0, 255])])
})

test('Bun forwards WebSocket errors and forcibly releases a session', {
  skip,
  timeout: 3000
}, async (t) => {
  const harness = await startBunServer({
    ip: { maxConcurrentSockets: 1 } as AdmissionConfig['ip']
  })
  t.after(harness.close)

  const expected = new Error('route listener failed')
  const error = new Promise<Error>((resolve) => {
    harness.socketBus.once('/v4/websocket', (socket: BunSocketWrapper) => {
      socket.on('error', resolve)
      setTimeout(() => socket.destroy?.(), 50)
      throw expected
    })
  })

  const ws = await connect(harness.url)
  assert.ok(ws)
  const closed = new Promise<CloseEvent>((resolve) => {
    ws.addEventListener('close', resolve, { once: true })
  })
  assert.equal(await error, expected)
  assert.equal((await closed).code, 1006)
  const next = await connect(harness.url)
  assert.ok(next, 'forced close releases capacity')
  await closeAll([next])
})

test('Bun runs the REST hook and honors a response ended by a plugin', {
  skip
}, async (t) => {
  let routed = false
  const harness = await startBunServer(
    {},
    async () => async (_context, _req, res) => {
      routed = true
      res.end('route')
    },
    {
      pluginManager: {
        callHook(
          name: string,
          _req: unknown,
          res: { end: (body: string) => void }
        ) {
          if (name === 'onRESTRequest') res.end('plugin')
        }
      }
    }
  )
  t.after(harness.close)

  const response = await fetch(harness.baseUrl)
  assert.equal(await response.text(), 'plugin')
  assert.equal(routed, false)
})

test('Bun passes a fragmented request body to the REST handler', {
  skip,
  timeout: 3000
}, async (t) => {
  let acknowledge: () => void = () => {}
  const firstChunk = new Promise<void>((resolve) => {
    acknowledge = resolve
  })
  const harness = await startBunServer(
    {},
    async () => async (_context, req, res) => {
      assert.ok(req instanceof Readable)
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        acknowledge()
      })
      req.on('end', () => res.end(Buffer.concat(chunks)))
    }
  )
  t.after(harness.close)

  const client = request(harness.baseUrl, {
    method: 'POST',
    headers: { 'Transfer-Encoding': 'chunked' }
  })
  t.after(() => client.destroy())
  const response = new Promise<string>((resolve, reject) => {
    client.on('error', reject)
    client.on('response', async (incoming) => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(chunk)
        resolve(Buffer.concat(chunks).toString())
      } catch (error) {
        reject(error)
      }
    })
  })
  client.write('first ')
  await Promise.race([firstChunk, response])
  client.end('second')
  assert.equal(await response, 'first second')
})

function connect(
  url: string,
  forwardedFor?: string
): Promise<WebSocket | null> {
  const headers: Record<string, string> = {
    Authorization: PASSWORD,
    'Client-Name': 'bun-release-test/1.0.0',
    'User-Id': '123456789012345678'
  }
  if (forwardedFor) headers['X-Forwarded-For'] = forwardedFor

  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers } as unknown as string[])
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', () => resolve(null), { once: true })
  })
}

async function closeAll(sockets: Array<WebSocket | null>): Promise<void> {
  await Promise.all(
    sockets.map(
      (ws) =>
        new Promise((resolve) => {
          if (!ws || ws.readyState === WebSocket.CLOSED) return resolve(null)
          ws.addEventListener('close', resolve, { once: true })
          ws.close(1000, 'done')
        })
    )
  )
  /* INFO: The server-side close handler releases capacity after the client sees the close */
  await new Promise((resolve) => setTimeout(resolve, 50))
}

test('Bun caps direct peers and releases slots on close', {
  skip
}, async (t) => {
  const harness = await startBunServer({
    ip: { maxConcurrentSockets: 2 } as AdmissionConfig['ip']
  })
  t.after(() => harness.close())

  for (let round = 0; round < 3; round++) {
    const open = [await connect(harness.url), await connect(harness.url)]
    assert.ok(open[0] && open[1], `round ${round}: both connections open`)
    assert.equal(await connect(harness.url), null, 'third is over the limit')
    await closeAll(open)
  }
})

test('Bun caps proxied clients and the proxy pool, releasing both', {
  skip
}, async (t) => {
  const harness = await startBunServer({
    trustProxy: true,
    trustedProxies: ['127.0.0.1'],
    ip: {
      maxConcurrentSockets: 2,
      maxProxySockets: 3
    } as AdmissionConfig['ip']
  })
  t.after(() => harness.close())

  for (let round = 0; round < 3; round++) {
    const a1 = await connect(harness.url, '198.51.100.1')
    const a2 = await connect(harness.url, '198.51.100.1')
    assert.ok(a1 && a2, `round ${round}: client A gets two sockets`)
    assert.equal(await connect(harness.url, '198.51.100.1'), null)

    const b1 = await connect(harness.url, '198.51.100.2')
    assert.ok(b1, 'client B is unaffected by client A')
    assert.equal(
      await connect(harness.url, '198.51.100.3'),
      null,
      'proxy aggregate pool is full'
    )

    await closeAll([a1, a2, b1])
  }
})

test('Bun releases slots when the server closes the socket', {
  skip
}, async (t) => {
  const harness = await startBunServer({
    ip: { maxConcurrentSockets: 1 } as AdmissionConfig['ip']
  })
  t.after(() => harness.close())

  harness.socketBus.on('/v4/websocket', (wrapper: { close: () => void }) => {
    setTimeout(() => wrapper.close(), 10)
  })

  for (let round = 0; round < 3; round++) {
    const ws = await connect(harness.url)
    assert.ok(ws, `round ${round}: slot available after server close`)
    await new Promise((resolve) =>
      ws.readyState === WebSocket.CLOSED
        ? resolve(null)
        : ws.addEventListener('close', resolve, { once: true })
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
})
