import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  enableCompileCache,
  flushCompileCache,
  getCompileCacheDir
} from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import type { StreamTransportConfig } from '../typings/config/config.types.ts'
import type { SourceRuntimeSnapshot } from '../typings/sources/source.types.ts'
import type { SourceHealthMetricPayload } from '../typings/sources/sourceHealth.types.ts'
import type { LoadStreamPayload } from '../typings/workers/worker.types.ts'
import { logger } from '../utils.ts'
import {
  MAX_SOURCE_METADATA_BYTES,
  parsePositiveInt,
  readSourceFrames,
  SourceFrame,
  writeSourceFrame
} from '../workers/sourceProtocol.ts'
import { LoadStreamTransport } from './loadStreamTransport.ts'
import { splitWorkerExecArgv } from './workerExecArgv.ts'

const __dirname = import.meta.dirname

/**
 * Minimal NodeLink context consumed by SourceWorkerManager.
 */
interface SourceWorkerManagerContext {
  options: {
    cluster?: {
      streamTransport?: StreamTransportConfig
      runtime?: {
        sourceWorkerMaxOldSpaceMb?: unknown
        sourceWorkerExposeGc?: unknown
        sourceWorkerExecArgv?: unknown
      }
      specializedSourceWorker?: {
        count?: number
        scaleUpThreshold?: number
        scaleCooldownMs?: number
        maxConcurrentTasks?: number
        maxConcurrentStreams?: number
        maxQueuedTasks?: number
        tasksPerWorker?: number
      }
    }
  }
  sourceHealthManager?: import('./sourceHealthManager.ts').default | null
}

/**
 * Source process slot and its current generation.
 */
interface SourceClusterWorker {
  id: number
  token: string
  generation: number
  process: ChildProcess
  healthSources: Set<string>
  warmSources: Set<string>
  snapshot?: SourceRuntimeSnapshot
  readyAt?: number
  lastActiveAt: number
  draining?: boolean
  isConnected(): boolean
}

type SourceTaskType =
  | 'resolve'
  | 'search'
  | 'unifiedSearch'
  | 'loadLyrics'
  | 'loadMeaning'
  | 'loadChapters'
  | 'loadStream'
  | 'loadLiveChat'
  | 'cancelLiveChat'
  | 'sourceHealthProbe'
  | 'profilerCommand'
  | 'getTrackUrl'
  | 'renewTrackUrl'
  | 'startStreamTransport'
  | 'startLoadStreamTransport'
  | 'cancelStreamTransport'

/**
 * HTTP-like request shape accepted by delegate methods.
 */
interface DelegatedRequest {
  url?: string
}

/**
 * HTTP-like response shape accepted by delegate methods.
 */
interface DelegatedResponse {
  headersSent: boolean
  setHeader?(name: string, value: string): void
  writeHead(statusCode: number, headers?: Record<string, string>): void
  write(chunk: Buffer): void
  end(chunk?: string | Buffer): void
  send?(chunk: Buffer): void
  on?(event: 'close', listener: () => void): void
}

/**
 * Delegation options for HTTP/websocket behavior.
 */
interface DelegateOptions {
  statusCode?: number
  headers?: Record<string, string>
  isWebSocket?: boolean
}

/**
 * Internal options used by execute-on-worker helpers.
 */
interface ExecuteOptions extends DelegateOptions {
  signal?: AbortSignal
  timeoutMs?: number
  parseJson?: boolean
}

interface RpcRequestState {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  parseJson: boolean
  chunks: Buffer[]
}

/**
 * Tracked request state while a source task is active.
 */
interface SourceRequestEntry {
  req?: IncomingMessage | DelegatedRequest
  res?: ServerResponse | DelegatedResponse
  rpc?: RpcRequestState
  task: SourceTaskType | string
  timeout: NodeJS.Timeout | null
  workerId: number
  options: DelegateOptions
  cleaned: boolean
  detachAbort?: () => void
  detachDrain?: () => void
  detachClose?: () => void
}

class SourceWorkerExitedError extends Error {}
class SourceWorkerBusyError extends Error {}

const EMPTY_FRAME = Buffer.alloc(0)
const REQUEST_ID = /^[0-9a-f]{32}$/

function isSourceList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === 'string')
}

function sourceForTask(task: string, payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return
  const input = payload as {
    source?: unknown
    sourceName?: unknown
    sourceTerm?: unknown
    track?: { sourceName?: unknown }
    decodedTrackInfo?: { sourceName?: unknown }
  }
  const source =
    task === 'search'
      ? (input.sourceTerm ?? input.source ?? input.sourceName)
      : (input.track?.sourceName ??
        input.decodedTrackInfo?.sourceName ??
        input.sourceName)
  return typeof source === 'string' ? source : undefined
}

type ExecuteAllResultEntry =
  | { clusterId: number; pid: number | null; response: unknown }
  | { clusterId: number; pid: number | null; error: string }

const hasSocketSend = (
  res: ServerResponse | DelegatedResponse
): res is DelegatedResponse & { send: (chunk: Buffer) => void } =>
  !!(res as DelegatedResponse).send

interface SourceWorkerEnv {
  NODELINK_SOURCE_WORKER_MAX_OLD_SPACE_MB?: string
  NODELINK_SOURCE_WORKER_EXPOSE_GC?: string
  NODELINK_SOURCE_WORKER_EXEC_ARGV?: string
}

const resolveSourceExecPath = () => {
  const distSourceWorker = path.resolve(__dirname, '../workers/source.js')
  if (fs.existsSync(distSourceWorker)) return distSourceWorker
  return path.resolve(__dirname, '../workers/source.ts')
}

const parseBool = (value: unknown): boolean => {
  if (value === true) return true
  if (value === false) return false
  return (
    typeof value === 'string' &&
    ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
  )
}

const parseExecArgv = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

/** @internal */
export const buildSourceWorkerExecArgv = (
  options: SourceWorkerManagerContext['options'] | null = null
): string[] => {
  const { nodeArgs, launcherArgs } = splitWorkerExecArgv()
  const args = nodeArgs.filter(
    (arg, index, argv) =>
      arg !== '--input-type' &&
      !arg.startsWith('--input-type=') &&
      argv[index - 1] !== '--input-type' &&
      !arg.startsWith('--max-old-space-size=') &&
      arg !== '--expose-gc'
  )
  if (!args.some((arg) => arg.startsWith('--dns-result-order'))) {
    args.push('--dns-result-order=ipv4first')
  }
  const runtime = options?.cluster?.runtime || {}
  const env = process.env as NodeJS.ProcessEnv & SourceWorkerEnv

  const maxOldSpaceMb = parsePositiveInt(
    env.NODELINK_SOURCE_WORKER_MAX_OLD_SPACE_MB ??
      runtime.sourceWorkerMaxOldSpaceMb ??
      0
  )
  if (maxOldSpaceMb > 0) {
    args.push(`--max-old-space-size=${maxOldSpaceMb}`)
  }

  const exposeGc =
    parseBool(env.NODELINK_SOURCE_WORKER_EXPOSE_GC) ||
    parseBool(runtime.sourceWorkerExposeGc)
  if (exposeGc) {
    args.push('--expose-gc')
  }

  return [
    ...args,
    ...parseExecArgv(runtime.sourceWorkerExecArgv),
    ...parseExecArgv(env.NODELINK_SOURCE_WORKER_EXEC_ARGV),
    ...launcherArgs
  ]
}

class SourceWorkerManager {
  private nodelink: SourceWorkerManagerContext
  private workers: SourceClusterWorker[]
  private requests: Map<string, SourceRequestEntry>
  private workerLoads: Map<number, number>
  private healthProbeSources: string[]
  private maxWorkers: number
  private maxPendingPerWorker: number
  private scaleUpThreshold: number
  private scaleCooldownMs: number
  private lastScaleUpAt: number
  private socketPath: string
  private server: net.Server | null
  private isDestroying: boolean
  private nextWorkerId = 1
  private restartTimers = new Map<number, NodeJS.Timeout>()
  private scaleDownTimer: NodeJS.Timeout | null = null
  private readonly scaleDownIdleMs = 60_000
  private socketDir: string | null = null
  private socketIdentity: fs.Stats | null = null
  private shutdown?: Promise<void>
  private clientSockets: Set<net.Socket>
  private workerSockets: Map<number, net.Socket>
  private workerActiveTransports: Map<number, number>
  private streamTransportOwners: Map<string, number>
  private readonly loadStreamTransport = new LoadStreamTransport()
  private readonly downloadOwners = new Map<
    number,
    Set<(error: Error) => void>
  >()

  constructor(nodelink: SourceWorkerManagerContext) {
    this.nodelink = nodelink
    this.workers = []
    this.requests = new Map()
    this.workerLoads = new Map() // worker.id -> pending count
    this.healthProbeSources = []
    this.maxWorkers = Math.max(
      1,
      nodelink.options.cluster?.specializedSourceWorker?.count || 1
    )
    const concurrency = nodelink.options.cluster?.specializedSourceWorker
    const maxTasks = parsePositiveInt(
      concurrency?.maxConcurrentTasks ?? concurrency?.tasksPerWorker,
      64
    )
    const maxStreams = parsePositiveInt(concurrency?.maxConcurrentStreams, 32)
    const maxQueue = parsePositiveInt(concurrency?.maxQueuedTasks, 512)
    this.maxPendingPerWorker = maxTasks + maxStreams + maxQueue
    this.scaleUpThreshold = parsePositiveInt(
      nodelink.options.cluster?.specializedSourceWorker?.scaleUpThreshold,
      24
    )
    this.scaleCooldownMs =
      nodelink.options.cluster?.specializedSourceWorker?.scaleCooldownMs || 1500
    this.lastScaleUpAt = 0
    this.socketPath =
      os.platform() === 'win32'
        ? `\\\\.\\pipe\\nodelink-source-${crypto.randomBytes(8).toString('hex')}`
        : ''
    this.server = null
    this.isDestroying = false
    this.clientSockets = new Set()
    this.workerSockets = new Map()
    this.workerActiveTransports = new Map()
    this.streamTransportOwners = new Map()
  }

  private _registerWorkerSocket(
    hello: {
      workerId?: number
      generation?: number
      pid?: number
      token?: string
      version?: number
      sources?: unknown
      warmSources?: unknown
    },
    socket: net.Socket
  ): SourceClusterWorker | undefined {
    const worker = this.workers.find(
      (entry) =>
        entry.process.pid === hello.pid &&
        entry.id === hello.workerId &&
        entry.generation === hello.generation &&
        entry.token === hello.token &&
        hello.version === 1
    )
    const sources = hello.sources
    if (
      !worker ||
      !isSourceList(sources) ||
      !isSourceList(hello.warmSources) ||
      this.workerSockets.has(worker.id)
    ) {
      socket.destroy()
      return
    }
    this.workerSockets.set(worker.id, socket)
    worker.readyAt = Date.now()
    worker.healthSources = new Set(sources)
    worker.warmSources = new Set(hello.warmSources)
    this._refreshHealthSources()
    return worker
  }

  private _dispatchTaskToWorkerSocket(
    workerId: number,
    id: string,
    task: SourceTaskType | string,
    payload: unknown
  ): boolean {
    const socket = this.workerSockets.get(workerId)
    if (!socket) return false
    try {
      return writeSourceFrame(
        socket,
        id,
        SourceFrame.task,
        v8.serialize({ task, payload })
      )
    } catch {
      return false
    }
  }

  private _refreshHealthSources(): void {
    const sources = [
      ...new Set(
        this.workers.flatMap((worker) =>
          worker.isConnected() ? [...worker.healthSources] : []
        )
      )
    ]
    if (
      sources.length === this.healthProbeSources.length &&
      sources.every(
        (source, index) => source === this.healthProbeSources[index]
      )
    )
      return
    this.healthProbeSources = sources
    this.nodelink.sourceHealthManager?.setProbeSources(sources)
  }

  private _safeUnlinkSocketPath(): void {
    if (!this.socketDir) return
    try {
      const observed = fs.lstatSync(this.socketPath)
      if (
        observed.isSocket() &&
        this.socketIdentity?.ino === observed.ino &&
        this.socketIdentity.dev === observed.dev
      )
        fs.unlinkSync(this.socketPath)
    } catch {}
    try {
      fs.rmdirSync(this.socketDir)
    } catch {}
    this.socketDir = null
    this.socketIdentity = null
  }

  async start(): Promise<void> {
    if (os.platform() !== 'win32') {
      this.socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-source-'))
      fs.chmodSync(this.socketDir, 0o700)
      this.socketPath = path.join(this.socketDir, 'source.sock')
    }
    this.server = net.createServer((socket) =>
      this._acceptSourceConnection(socket)
    )
    this.server.maxConnections = this.maxWorkers + 8

    await new Promise<void>((resolve, reject) => {
      const server = this.server
      if (!server) {
        reject(new Error('Source socket server was not initialized'))
        return
      }

      server.on('error', (err: Error) => {
        logger('error', 'SourceCluster', `Server error: ${err.message}`)
        reject(err)
      })
      server.listen({ path: this.socketPath, exclusive: true }, () => {
        try {
          if (this.socketDir)
            this.socketIdentity = fs.lstatSync(this.socketPath)
        } catch (error) {
          server.close()
          reject(error)
          return
        }
        logger(
          'info',
          'SourceCluster',
          `Source server listening at ${this.socketPath}`
        )
        resolve()
      })
    }).catch((error: unknown) => {
      this.server = null
      this._safeUnlinkSocketPath()
      throw error
    })

    enableCompileCache()
    flushCompileCache()
    this._forkWorker()
    if (this.maxWorkers > 1) {
      this.scaleDownTimer = setInterval(
        () => this._tryScaleDown(),
        15_000
      ).unref()
    }
  }

  private _acceptSourceConnection(socket: net.Socket): void {
    let worker: SourceClusterWorker | undefined
    this.clientSockets.add(socket)
    const handshake = setTimeout(() => socket.destroy(), 5000)
    handshake.unref()
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      clearTimeout(handshake)
      this.clientSockets.delete(socket)
      if (!worker || this.workerSockets.get(worker.id) !== socket) return
      this.workerSockets.delete(worker.id)
      this._refreshHealthSources()
      if (!this.isDestroying) worker.process.kill()
    })
    readSourceFrames(
      socket,
      (type, idBytes, payloadBytes) => {
        if (!worker)
          return (
            type === SourceFrame.hello &&
            idBytes === 0 &&
            payloadBytes <= MAX_SOURCE_METADATA_BYTES
          )
        if (type === SourceFrame.transportEnd)
          return idBytes === 0 && payloadBytes === 16
        if (
          type === SourceFrame.health ||
          type === SourceFrame.availability ||
          type === SourceFrame.runtime
        ) {
          return idBytes === 0 && payloadBytes <= MAX_SOURCE_METADATA_BYTES
        }
        return (
          idBytes === 32 &&
          type <= SourceFrame.binary &&
          (type !== SourceFrame.end || payloadBytes === 0)
        )
      },
      (type, id, payload) => {
        try {
          if (!worker) {
            worker = this._registerWorkerSocket(v8.deserialize(payload), socket)
            if (worker) clearTimeout(handshake)
            return
          }
          if (this.workerSockets.get(worker.id) !== socket) return
          if (id === '') this._receiveWorkerMetadata(worker, type, payload)
          else if (!REQUEST_ID.test(id)) socket.destroy()
          else this._handleResponse(worker, socket, id, type, payload)
        } catch {
          socket.destroy()
        }
      }
    )
  }

  private _receiveWorkerMetadata(
    worker: SourceClusterWorker,
    type: number,
    payload: Buffer
  ): void {
    if (type === SourceFrame.transportEnd) {
      this._releaseTransport(payload.toString('hex'), worker.id)
      return
    }
    const value: unknown = v8.deserialize(payload)
    if (type === SourceFrame.availability) {
      const state = value as { probeSources?: unknown; warmSources?: unknown }
      if (
        !isSourceList(state?.probeSources) ||
        !isSourceList(state.warmSources)
      ) {
        throw new Error('Invalid source availability')
      }
      worker.healthSources = new Set(state.probeSources)
      worker.warmSources = new Set(state.warmSources)
      this._refreshHealthSources()
      return
    }
    if (type === SourceFrame.runtime) {
      const snapshot = value as SourceRuntimeSnapshot | null
      if (
        !snapshot ||
        ![snapshot.activeTasks, snapshot.queuedTasks, snapshot.streams].every(
          (count) => Number.isSafeInteger(count) && count >= 0
        )
      ) {
        throw new Error('Invalid source runtime snapshot')
      }
      worker.snapshot = snapshot
      return
    }
    const metric = value as SourceHealthMetricPayload
    if (
      typeof metric?.sourceName !== 'string' ||
      !Number.isFinite(metric.duration) ||
      typeof metric.success !== 'boolean'
    )
      throw new Error('Invalid health metric')
    const health = this.nodelink.sourceHealthManager
    if (metric.success)
      health?.recordSuccess(metric.sourceName, metric.duration)
    else health?.recordFailure(metric.sourceName, metric.duration, metric.error)
  }

  private _handleResponse(
    worker: SourceClusterWorker,
    socket: net.Socket,
    id: string,
    type: number,
    payload: Buffer
  ): void {
    const request = this.requests.get(id)
    if (!request || request.workerId !== worker.id || request.cleaned) return
    worker.lastActiveAt = Date.now()

    try {
      if (type === SourceFrame.error) {
        this._failRequest(id, request, new Error(payload.toString('utf8')), 500)
        return
      }
      if (type === SourceFrame.end) {
        if (request.rpc) {
          this._cleanupRequest(id, request)
          const raw = Buffer.concat(request.rpc.chunks).toString('utf8')
          if (!request.rpc.parseJson) {
            request.rpc.resolve(raw)
          } else if (!raw) {
            request.rpc.resolve(null)
          } else {
            try {
              request.rpc.resolve(JSON.parse(raw))
            } catch {
              request.rpc.resolve(raw)
            }
          }
          return
        }
        if (request.task === 'loadStream') this._writeResponseHead(request)
        this._cleanupRequest(id, request)
        request.res?.end()
        return
      }
      if (type === SourceFrame.binary) {
        const data: unknown = v8.deserialize(payload)
        this._cleanupRequest(id, request)
        if (request.rpc) {
          request.rpc.resolve(data)
        } else if (request.res) {
          if (!request.res.headersSent) {
            request.res.setHeader?.('Content-Type', 'application/json')
            request.res.writeHead(200)
          }
          request.res.end(Buffer.from(JSON.stringify(data)))
        }
        return
      }

      if (request.timeout) {
        clearTimeout(request.timeout)
        request.timeout = null
      }
      if (request.rpc) {
        request.rpc.chunks.push(payload)
        return
      }
      const { res, options } = request
      if (!res) return
      if (type === SourceFrame.chat && options.isWebSocket) {
        if (hasSocketSend(res)) res.send(payload)
        else res.write(payload)
        return
      }
      this._writeResponseHead(request)
      const accepted = res.write(payload)
      if (request.task !== 'loadStream') return
      const acknowledge = () => {
        request.detachDrain = undefined
        if (
          !request.cleaned &&
          !writeSourceFrame(socket, id, SourceFrame.credit, EMPTY_FRAME)
        )
          socket.destroy()
      }
      if (accepted === false && 'once' in res) {
        res.once('drain', acknowledge)
        request.detachDrain = () => res.off('drain', acknowledge)
      } else acknowledge()
    } catch (error) {
      this._failRequest(id, request, error as Error, 500, true)
    }
  }

  private _writeResponseHead({ res, options }: SourceRequestEntry): void {
    if (!res || res.headersSent) return
    const headers = options.headers ?? { 'Content-Type': 'application/json' }
    for (const [key, value] of Object.entries(headers))
      res.setHeader?.(key, value)
    res.writeHead(options.statusCode || 200)
  }

  private _forkWorker(
    id = this.nextWorkerId++,
    generation = 1,
    failures = 0
  ): void {
    const token = crypto.randomBytes(24).toString('hex')
    const compileCacheDir = getCompileCacheDir()
    const child = spawn(
      process.execPath,
      [
        ...buildSourceWorkerExecArgv(this.nodelink.options),
        resolveSourceExecPath()
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          /* INFO: The child appends its own runtime version to the cache root. */
          ...(compileCacheDir
            ? { NODE_COMPILE_CACHE: path.dirname(compileCacheDir) }
            : {}),
          WORKER_TYPE: 'source',
          SOURCE_WORKER_ID: String(id),
          SOURCE_WORKER_GENERATION: String(generation),
          SOURCE_SOCKET_PATH: this.socketPath,
          SOURCE_SOCKET_TOKEN: token
        },
        stdio: ['ignore', 'inherit', 'inherit']
      }
    )
    const worker: SourceClusterWorker = {
      id,
      token,
      generation,
      process: child,
      healthSources: new Set(),
      warmSources: new Set(),
      lastActiveAt: Date.now(),
      isConnected: () =>
        !worker.draining &&
        this.workerSockets.has(id) &&
        this.workers.includes(worker)
    }
    const startup = setTimeout(() => {
      if (!worker.isConnected()) child.kill()
    }, 60000)
    startup.unref()
    this.workers.push(worker)
    this.workerLoads.set(id, 0)

    const handleExit = (): void => {
      clearTimeout(startup)
      const index = this.workers.indexOf(worker)
      if (index === -1) return
      this.workers.splice(index, 1)
      const socket = this.workerSockets.get(id)
      this.workerSockets.delete(id)
      socket?.destroy()
      this.workerLoads.delete(id)
      this.workerActiveTransports.delete(id)
      const lost = new SourceWorkerExitedError(`Source worker ${id} exited`)
      for (const [requestId, request] of this.requests) {
        if (request.workerId !== id) continue
        this._failRequest(requestId, request, lost, 503)
      }
      for (const notify of this.downloadOwners.get(id) || []) notify(lost)
      this.downloadOwners.delete(id)
      for (const [streamId, owner] of this.streamTransportOwners) {
        if (owner === id) this.streamTransportOwners.delete(streamId)
      }
      if (this.isDestroying || worker.draining) {
        this._refreshHealthSources()
        return
      }
      const attempt =
        worker.readyAt && Date.now() - worker.readyAt > 60000 ? 0 : failures + 1
      const delay =
        Math.min(30000, 250 * 2 ** Math.min(attempt, 7)) + Math.random() * 250
      this.restartTimers.set(
        id,
        setTimeout(() => {
          this.restartTimers.delete(id)
          if (!this.isDestroying) this._forkWorker(id, generation + 1, attempt)
        }, delay)
      )
      this._refreshHealthSources()
    }
    child.once('exit', handleExit)
    child.on('error', (error) => {
      logger('error', 'SourceCluster', `Source process ${id}: ${error.message}`)
      if (!child.pid) handleExit()
    })
  }

  /** Runs a lightweight declarative health case on an available source worker. */
  getHealthProbeSources(): string[] {
    return [...this.healthProbeSources]
  }

  getRuntimeSnapshots(): Array<{
    workerId: number
    pid: number | null
    generation: number
    snapshot: SourceRuntimeSnapshot
  }> {
    return this.workers.flatMap(
      ({ id, process, generation, snapshot, isConnected }) =>
        snapshot && isConnected()
          ? [{ workerId: id, pid: process.pid ?? null, generation, snapshot }]
          : []
    )
  }

  /** Runs a lightweight declarative health case on an available source worker. */
  async runHealthProbe(sourceName: string): Promise<undefined | false> {
    const worker = this.leastLoadedWorker(
      this.workers.filter((candidate) =>
        candidate.healthSources.has(sourceName)
      )
    )
    if (!worker) return false
    try {
      const result = await this._executeOnWorker(
        worker,
        'sourceHealthProbe',
        { sourceName },
        { timeoutMs: 7000 }
      )
      return result === false ? false : undefined
    } catch (error) {
      if (
        error instanceof SourceWorkerExitedError ||
        error instanceof SourceWorkerBusyError
      )
        return false
      throw error
    }
  }

  private _decrementLoad(workerId: number): void {
    const load = this.workerLoads.get(workerId) || 0
    if (this.workerLoads.has(workerId)) {
      this.workerLoads.set(workerId, Math.max(0, load - 1))
    }
  }

  private _getTotalLoad(): number {
    let total = 0
    for (const load of this.workerLoads.values()) {
      total += load || 0
    }
    for (const load of this.workerActiveTransports.values()) total += load
    for (const streams of this.downloadOwners.values()) total += streams.size
    return total
  }

  private _tryScaleUp(): boolean {
    if (this.isDestroying) return false
    if (this.workers.length + this.restartTimers.size >= this.maxWorkers)
      return false

    const now = Date.now()
    if (now - this.lastScaleUpAt < this.scaleCooldownMs) return false

    const totalLoad = this._getTotalLoad()
    const threshold = this.workers.length * this.scaleUpThreshold
    const underPressure = this.workers.some(
      (worker) =>
        worker.isConnected() &&
        worker.snapshot &&
        (worker.snapshot.queuedTasks > 0 ||
          worker.snapshot.eventLoopDelayP99Ms > 50)
    )

    if (totalLoad <= threshold && !underPressure) return false

    this._forkWorker()
    this.lastScaleUpAt = now

    logger(
      'info',
      'SourceCluster',
      `Scaling up source workers: ${this.workers.length}/${this.maxWorkers} (load=${totalLoad}, threshold=${threshold})`
    )
    return true
  }

  private _tryScaleDown(): void {
    if (this.isDestroying || this.workers.length <= 1) return
    const now = Date.now()
    for (let i = this.workers.length - 1; i >= 1; i--) {
      const worker = this.workers[i]
      if (!worker || worker.draining || !worker.isConnected()) continue
      const pending = this.workerLoads.get(worker.id) || 0
      const transports = this.workerActiveTransports.get(worker.id) || 0
      const downloads = this.downloadOwners.get(worker.id)?.size || 0
      if (
        pending > 0 ||
        transports > 0 ||
        downloads > 0 ||
        now - worker.lastActiveAt < this.scaleDownIdleMs
      ) {
        continue
      }
      worker.draining = true
      const socket = this.workerSockets.get(worker.id)
      logger(
        'info',
        'SourceCluster',
        `Scaling down idle source worker ${worker.id} (pid: ${worker.process.pid ?? 'unknown'})`
      )
      if (
        !socket ||
        !writeSourceFrame(socket, '', SourceFrame.drain, EMPTY_FRAME)
      ) {
        worker.process.kill()
      } else {
        setTimeout(() => {
          if (
            worker.process.exitCode === null &&
            worker.process.signalCode === null
          ) {
            worker.process.kill('SIGKILL')
          }
        }, 6000).unref()
      }
      break
    }
  }

  destroy(): Promise<void> {
    this.shutdown ??= this._destroy()
    return this.shutdown
  }

  private async _destroy(): Promise<void> {
    this.isDestroying = true
    if (this.scaleDownTimer) {
      clearInterval(this.scaleDownTimer)
      this.scaleDownTimer = null
    }
    for (const timer of this.restartTimers.values()) clearTimeout(timer)
    this.restartTimers.clear()

    await Promise.all(
      this.workers.map(async ({ id, process: child }) => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid)
          return
        const socket = this.workerSockets.get(id)
        if (
          !socket ||
          !writeSourceFrame(socket, '', SourceFrame.drain, EMPTY_FRAME)
        ) {
          child.kill()
        }
        try {
          await once(child, 'exit', { signal: AbortSignal.timeout(5000) })
        } catch {
          child.kill('SIGKILL')
        }
      })
    )

    const lost = new SourceWorkerExitedError(
      'Source worker manager shutting down.'
    )
    for (const [id, request] of this.requests)
      this._failRequest(id, request, lost, 503)
    for (const socket of this.clientSockets) socket.destroy()

    const server = this.server
    this.server = null
    await Promise.all([
      this.loadStreamTransport.close(),
      server && new Promise<void>((resolve) => server.close(() => resolve()))
    ])
    this._safeUnlinkSocketPath()
    this.workers = []
    this.workerSockets.clear()
    this.workerLoads.clear()
    this.streamTransportOwners.clear()
    this.workerActiveTransports.clear()
    this.downloadOwners.clear()
    this._refreshHealthSources()
  }

  private _cleanupRequest(
    id: string,
    request: SourceRequestEntry,
    cancel = false
  ): void {
    if (request.cleaned) return
    request.cleaned = true
    this.requests.delete(id)
    this._decrementLoad(request.workerId)
    request.detachAbort?.()
    request.detachDrain?.()
    request.detachClose?.()
    if (request.timeout) clearTimeout(request.timeout)
    if (cancel) {
      const socket = this.workerSockets.get(request.workerId)
      if (
        socket &&
        !writeSourceFrame(socket, id, SourceFrame.cancel, EMPTY_FRAME)
      )
        socket.destroy()
    }
  }

  private _failRequest(
    id: string,
    request: SourceRequestEntry,
    error: Error,
    statusCode: number,
    cancel = false
  ): void {
    if (request.cleaned) return
    this._cleanupRequest(id, request, cancel)
    if (request.rpc) {
      request.rpc.reject(error)
      return
    }
    const { res } = request
    if (!res) return
    try {
      if (res.headersSent) {
        if (request.task === 'loadStream' && 'destroy' in res) res.destroy()
        else res.end()
        return
      }
      const status =
        statusCode === 503
          ? 'Service Unavailable'
          : statusCode === 504
            ? 'Gateway Timeout'
            : 'Worker Error'
      res.writeHead(statusCode, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          timestamp: Date.now(),
          status: statusCode,
          error: status,
          message: error.message,
          path: request.req?.url
        })
      )
    } catch {
      if ('destroy' in res) res.destroy()
    }
  }

  delegate(
    req: IncomingMessage | DelegatedRequest,
    res: ServerResponse | DelegatedResponse,
    task: SourceTaskType | string,
    payload: unknown,
    options: DelegateOptions = {}
  ): boolean {
    const id = crypto.randomBytes(16).toString('hex')
    const worker = this.leastLoadedWorker(
      this.workers,
      sourceForTask(task, payload)
    )
    if (!worker) return false

    const request: SourceRequestEntry = {
      req,
      res,
      task,
      timeout: null,
      workerId: worker.id,
      options,
      cleaned: false
    }
    worker.lastActiveAt = Date.now()
    this.requests.set(id, request)
    this.workerLoads.set(worker.id, (this.workerLoads.get(worker.id) || 0) + 1)
    if (!this._dispatchTaskToWorkerSocket(worker.id, id, task, payload)) {
      this._cleanupRequest(id, request)
      return false
    }
    request.timeout = setTimeout(
      () =>
        this._failRequest(
          id,
          request,
          new Error('Source worker timed out'),
          504,
          true
        ),
      60000
    )
    const onClose = () => this._cleanupRequest(id, request, true)
    res.on?.('close', onClose)
    if ('off' in res) request.detachClose = () => res.off('close', onClose)
    this._tryScaleUp()
    return true
  }

  private _executeOnWorker(
    worker: SourceClusterWorker,
    task: SourceTaskType | string,
    payload: unknown,
    options: ExecuteOptions = {}
  ): Promise<unknown> {
    const id = crypto.randomBytes(16).toString('hex')
    const timeoutMs = parsePositiveInt(options.timeoutMs, 60000)
    const parseJson = options.parseJson !== false

    return new Promise((resolve, reject) => {
      const request: SourceRequestEntry = {
        rpc: { resolve, reject, parseJson, chunks: [] },
        task,
        timeout: null,
        workerId: worker.id,
        options,
        cleaned: false
      }

      const signal = options.signal
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      if (this.isDestroying || !worker.isConnected()) {
        reject(new SourceWorkerExitedError('Source worker disconnected'))
        return
      }
      const currentLoad = this.workerLoads.get(worker.id) || 0
      if (
        currentLoad >= this.maxPendingPerWorker &&
        task !== 'cancelStreamTransport'
      ) {
        reject(new SourceWorkerBusyError('Source worker task limit reached'))
        return
      }
      worker.lastActiveAt = Date.now()
      this.requests.set(id, request)
      this.workerLoads.set(worker.id, currentLoad + 1)
      if (!this._dispatchTaskToWorkerSocket(worker.id, id, task, payload)) {
        const error = worker.isConnected()
          ? new SourceWorkerBusyError(
              'Source worker socket unavailable for task'
            )
          : new SourceWorkerExitedError('Source worker disconnected')
        this._failRequest(id, request, error, 503)
        return
      }
      if (signal) {
        const onAbort = () => {
          if (request.cleaned) return
          this._cleanupRequest(id, request, true)
          reject(signal.reason)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        request.detachAbort = () => signal.removeEventListener('abort', onAbort)
      }
      request.timeout = setTimeout(
        () =>
          this._failRequest(
            id,
            request,
            new Error(`Source worker task ${task} timed out`),
            504,
            true
          ),
        timeoutMs
      )
      if (task !== 'sourceHealthProbe' && task !== 'cancelStreamTransport')
        this._tryScaleUp()
    })
  }

  get hasAvailableWorkers(): boolean {
    return (
      !this.isDestroying && this.workers.some((worker) => worker.isConnected())
    )
  }

  private leastLoadedWorker(
    candidates = this.workers,
    source?: string
  ): SourceClusterWorker | null {
    if (this.isDestroying) return null
    let best: SourceClusterWorker | null = null
    let minimum = Infinity
    let warm = false
    for (const worker of candidates) {
      if (!worker.isConnected()) continue
      const pending = this.workerLoads.get(worker.id) || 0
      if (pending >= this.maxPendingPerWorker) continue
      const snapshot = worker.snapshot
      const load =
        Math.max(
          pending,
          (snapshot?.activeTasks || 0) + (snapshot?.queuedTasks || 0)
        ) +
        Math.max(
          snapshot?.streams || 0,
          (this.workerActiveTransports.get(worker.id) || 0) +
            (this.downloadOwners.get(worker.id)?.size || 0)
        )
      const available = source !== undefined && worker.warmSources.has(source)
      if ((available && !warm) || (available === warm && load < minimum)) {
        best = worker
        minimum = load
        warm = available
      }
    }
    return best
  }

  openLoadStream(payload: LoadStreamPayload, signal: AbortSignal) {
    const candidates = [...this.workers]
    return this.loadStreamTransport.open(
      payload,
      signal,
      this.nodelink.options.cluster?.streamTransport,
      async (credentials, onWorkerLost, attemptSignal) => {
        const worker = this.leastLoadedWorker(
          candidates,
          sourceForTask('loadStream', payload)
        )
        if (!worker || this.isDestroying || attemptSignal.aborted) return false
        candidates.splice(candidates.indexOf(worker), 1)
        const active =
          this.downloadOwners.get(worker.id) ||
          new Set<(error: Error) => void>()
        active.add(onWorkerLost)
        this.downloadOwners.set(worker.id, active)
        attemptSignal.addEventListener(
          'abort',
          () => {
            active.delete(onWorkerLost)
            if (!active.size && this.downloadOwners.get(worker.id) === active)
              this.downloadOwners.delete(worker.id)
          },
          { once: true }
        )
        await this._executeOnWorker(
          worker,
          'startLoadStreamTransport',
          { ...payload, ...credentials },
          { signal: attemptSignal }
        )
        return true
      }
    )
  }

  execute<T = unknown>(
    task: SourceTaskType | string,
    payload: unknown,
    options: ExecuteOptions = {}
  ): Promise<T> {
    let bestWorker: SourceClusterWorker | null = null
    if (task === 'getTrackUrl' || task === 'renewTrackUrl')
      return this.resolveTrackUrlOnWorker<T>(task, payload, options)

    const streamIdHex =
      payload &&
      typeof payload === 'object' &&
      'streamIdHex' in payload &&
      typeof (payload as { streamIdHex?: unknown }).streamIdHex === 'string'
        ? (payload as { streamIdHex: string }).streamIdHex
        : null

    if (task === 'cancelStreamTransport' && streamIdHex) {
      const ownerId = this.streamTransportOwners.get(streamIdHex)
      if (ownerId === undefined) return Promise.resolve(undefined as T)
      bestWorker =
        this.workers.find(
          (worker) => worker.id === ownerId && worker.isConnected()
        ) ?? null
      if (!bestWorker) {
        this._releaseTransport(streamIdHex, ownerId)
        return Promise.resolve(undefined as T)
      }
      const socket = this.workerSockets.get(ownerId)
      this._releaseTransport(streamIdHex, ownerId)
      if (
        !socket ||
        !writeSourceFrame(
          socket,
          streamIdHex,
          SourceFrame.cancelTransport,
          EMPTY_FRAME
        )
      ) {
        socket?.destroy()
        return Promise.reject(
          new SourceWorkerExitedError('Source worker disconnected')
        )
      }
      return Promise.resolve(undefined as T)
    }

    if (!bestWorker) {
      bestWorker = this.leastLoadedWorker(
        this.workers,
        sourceForTask(task, payload)
      )
    }

    if (!bestWorker) {
      return Promise.reject(new Error('No available source workers'))
    }

    let transportKey: string | null = null
    if (
      task === 'startStreamTransport' &&
      payload &&
      typeof payload === 'object' &&
      'streamIdBytes' in payload &&
      (payload as { streamIdBytes?: unknown }).streamIdBytes instanceof
        Uint8Array
    ) {
      transportKey = Buffer.from(
        (payload as { streamIdBytes: Uint8Array }).streamIdBytes
      ).toString('hex')
      this.streamTransportOwners.set(transportKey, bestWorker.id)
      this.workerActiveTransports.set(
        bestWorker.id,
        (this.workerActiveTransports.get(bestWorker.id) || 0) + 1
      )
    }

    logger(
      'debug',
      'SourceCluster',
      `Dispatching task '${task}' to source worker ${bestWorker.id} (pid: ${bestWorker.process?.pid || 'unknown'})`
    )

    const promise = this._executeOnWorker(
      bestWorker,
      task,
      payload,
      options
    ) as Promise<T>

    if (transportKey) {
      const ownerWorkerId = bestWorker.id
      return promise.catch((err) => {
        this._releaseTransport(transportKey, ownerWorkerId)
        throw err
      })
    }

    return promise
  }

  private _releaseTransport(streamId: string, workerId: number): void {
    if (this.streamTransportOwners.get(streamId) !== workerId) return
    this.streamTransportOwners.delete(streamId)
    const active = this.workerActiveTransports.get(workerId) || 0
    if (active > 1) this.workerActiveTransports.set(workerId, active - 1)
    else this.workerActiveTransports.delete(workerId)
  }

  private async resolveTrackUrlOnWorker<T>(
    task: 'getTrackUrl' | 'renewTrackUrl',
    payload: unknown,
    options: ExecuteOptions
  ): Promise<T> {
    const candidates = [...this.workers]
    let lastError: Error = new Error('No available source workers')
    while (!this.isDestroying) {
      const worker = this.leastLoadedWorker(
        candidates,
        sourceForTask(task, payload)
      )
      if (!worker) break
      candidates.splice(candidates.indexOf(worker), 1)
      try {
        return (await this._executeOnWorker(
          worker,
          task,
          payload,
          options
        )) as T
      } catch (error) {
        if (!(error instanceof SourceWorkerExitedError)) throw error
        lastError = error
      }
    }
    throw lastError
  }

  async executeAll(
    task: SourceTaskType | string,
    payload: unknown,
    options: ExecuteOptions = {}
  ): Promise<ExecuteAllResultEntry[]> {
    const targets = this.workers.filter((worker) => worker?.isConnected?.())
    const settled = await Promise.allSettled(
      targets.map((worker) =>
        this._executeOnWorker(worker, task, payload, options).then(
          (response) => ({
            clusterId: worker.id,
            pid: worker.process?.pid || null,
            response
          })
        )
      )
    )

    return settled.map((entry, index) => {
      const worker = targets[index]
      if (!worker) {
        return {
          clusterId: -1,
          pid: null,
          error: 'Unknown source worker'
        }
      }

      if (entry.status === 'fulfilled') return entry.value
      return {
        clusterId: worker.id,
        pid: worker.process?.pid || null,
        error:
          entry.reason instanceof Error
            ? entry.reason.message
            : String(entry.reason)
      }
    })
  }
}

export default SourceWorkerManager
