import type {
  EndpointCounters,
  SourceStatsEntry,
  StatsMetricsPayload,
  StatsSnapshot,
  WorkerMetricsPayload
} from '../typings/api/stats.types.ts'
import type { NodelinkConfig } from '../typings/config/config.types.ts'
import { logger } from '../utils.ts'
import MetricsRegistry, {
  type MetricsCounter,
  type MetricsGauge
} from './metricsRegistry.ts'
import type SourceWorkerManager from './sourceWorkerManager.ts'

export type StatsManagerContext = {
  options: NodelinkConfig
  sourceWorkerManager?: Pick<SourceWorkerManager, 'getRuntimeSnapshots'> | null
}

const MAX_ENDPOINT_ENTRIES = 500
const MAX_ENDPOINT_LENGTH = 200

const safeNumber = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

/**
 * Aggregates runtime statistics and Prometheus metrics for NodeLink.
 * @example
 * ```ts
 * const statsManager = new StatsManager(nodelink)
 * await statsManager.initialize()
 * statsManager.incrementApiRequest('/v4/stats')
 * ```
 * @public
 */
export default class StatsManager {
  [key: string]: unknown
  private readonly nodelink: StatsManagerContext
  private readonly stats: StatsSnapshot
  private initialized: boolean
  private workers: WorkerMetricsPayload = {}

  /**
   * Prometheus registry (available when metrics are enabled).
   */
  public promRegister?: MetricsRegistry

  private promPlayers?: MetricsGauge
  private promPlayingPlayers?: MetricsGauge
  private promUptime?: MetricsGauge
  private promMemoryFree?: MetricsGauge
  private promMemoryUsed?: MetricsGauge
  private promMemoryAllocated?: MetricsGauge
  private promMemoryReservable?: MetricsGauge
  private promCpuCores?: MetricsGauge
  private promCpuSystemLoad?: MetricsGauge
  private promCpuNodelinkLoad?: MetricsGauge
  private promFramesSent?: MetricsGauge
  private promFramesNulled?: MetricsGauge
  private promFramesDeficit?: MetricsGauge
  private promFramesExpected?: MetricsGauge
  private promTotalWorkers?: MetricsGauge
  private promWorkerRestarts?: MetricsCounter
  private promWorkerFailures?: MetricsCounter
  private promCommandQueueSize?: MetricsGauge
  private promCommandExecutionTime?: MetricsGauge
  private promCommandTimeouts?: MetricsCounter
  private promCommandRetries?: MetricsCounter
  private promPlayerRestorations?: MetricsCounter
  private promPlayerDestructions?: MetricsCounter
  private promTrackLoads?: MetricsCounter
  private promTrackLoadDuration?: MetricsGauge
  private promStreamErrors?: MetricsCounter
  private promPlayerStuck?: MetricsCounter
  private promVoiceConnections?: MetricsGauge
  private promVoiceConnectionErrors?: MetricsCounter
  private promWebsocketConnections?: MetricsGauge
  private promWebsocketMessages?: MetricsCounter
  private promSessionResumes?: MetricsCounter
  private promRoutePlannerIps?: MetricsGauge
  private promRoutePlannerBannedIps?: MetricsGauge
  private promLyricsRequests?: MetricsCounter
  private promFilterUsage?: MetricsCounter
  private promHttpRequestDuration?: MetricsGauge
  private promRateLimitHits?: MetricsCounter
  private promDosProtectionBlocks?: MetricsCounter

  /**
   * Creates a new stats manager instance.
   * @param nodelink - NodeLink runtime context.
   */
  constructor(nodelink: StatsManagerContext) {
    this.nodelink = nodelink
    this.stats = {
      api: {
        requests: {},
        errors: {}
      },
      sources: {},
      playback: {
        events: {}
      }
    }
    this.initialized = false

    logger('info', 'StatsManager', 'Initialized.')
  }

  private registerSourceRuntimeMetrics(registry: MetricsRegistry): void {
    type WorkerSnapshot = ReturnType<
      SourceWorkerManager['getRuntimeSnapshots']
    >[number]
    type Sample = readonly [Record<string, string>, number]
    const expose = (
      name: string,
      help: string,
      type: 'counter' | 'gauge',
      samples: (entry: WorkerSnapshot, worker: string) => Sample[]
    ) => {
      registry.snapshot(
        { name, help },
        type,
        () =>
          this.nodelink.sourceWorkerManager
            ?.getRuntimeSnapshots()
            .flatMap((entry) => samples(entry, String(entry.workerId))) ?? []
      )
    }
    expose(
      'nodelink_source_runtime_memory_bytes',
      'Source process memory by kind',
      'gauge',
      ({ snapshot }, worker) =>
        Object.entries(snapshot.memory).map(([kind, bytes]) => [
          { worker, kind },
          bytes
        ])
    )
    expose(
      'nodelink_source_runtime_cpu_seconds_total',
      'CPU time used by the source process',
      'counter',
      ({ snapshot }, worker) => [
        [{ worker, mode: 'user' }, snapshot.cpuUserMs / 1000],
        [{ worker, mode: 'system' }, snapshot.cpuSystemMs / 1000]
      ]
    )
    expose(
      'nodelink_source_runtime_event_loop_utilization',
      'Source event loop utilization',
      'gauge',
      ({ snapshot }, worker) => [[{ worker }, snapshot.eventLoopUtilization]]
    )
    expose(
      'nodelink_source_runtime_event_loop_delay_seconds',
      'P99 source event loop delay in the last reporting window',
      'gauge',
      ({ snapshot }, worker) => [
        [{ worker, quantile: '0.99' }, snapshot.eventLoopDelayP99Ms / 1000]
      ]
    )
    expose(
      'nodelink_source_runtime_operations',
      'Active and queued source work',
      'gauge',
      ({ snapshot }, worker) => [
        [{ worker, kind: 'active' }, snapshot.activeTasks],
        [{ worker, kind: 'queued' }, snapshot.queuedTasks],
        [{ worker, kind: 'stream' }, snapshot.streams],
        [{ worker, kind: 'preparing' }, snapshot.lifecycle.preparing],
        [{ worker, kind: 'pending_preparation' }, snapshot.lifecycle.pending]
      ]
    )
    expose(
      'nodelink_source_runtime_restarts_total',
      'Source process restart count',
      'counter',
      ({ generation }, worker) => [[{ worker }, generation - 1]]
    )
    expose(
      'nodelink_source_runtime_probes_skipped_total',
      'Probes skipped by the source runtime',
      'counter',
      ({ snapshot }, worker) => [[{ worker }, snapshot.lifecycle.skippedProbes]]
    )
    expose(
      'nodelink_source_lifecycle_state',
      'Current lifecycle state of a configured source',
      'gauge',
      ({ snapshot }, worker) =>
        snapshot.lifecycle.sources.map(({ name, state }) => [
          { worker, source: name, state },
          1
        ])
    )
    expose(
      'nodelink_source_lifecycle_events_total',
      'Source setup and disposal events',
      'counter',
      ({ snapshot }, worker) =>
        snapshot.lifecycle.sources.flatMap((source) => {
          const labels = { worker, source: source.name }
          return [
            [{ ...labels, event: 'setup' }, source.setupCount],
            [{ ...labels, event: 'setup_failure' }, source.setupFailures],
            [{ ...labels, event: 'prewarm' }, source.prewarmCount],
            [{ ...labels, event: 'disposal' }, source.disposalCount]
          ]
        })
    )
    expose(
      'nodelink_source_preparation_duration_seconds',
      'Most recent provider preparation duration',
      'gauge',
      ({ snapshot }, worker) =>
        snapshot.lifecycle.sources.flatMap((source) => {
          const labels = { worker, source: source.name }
          return [
            [{ ...labels, stage: 'setup' }, source.setupDurationMs / 1000],
            [
              { ...labels, stage: 'demand' },
              source.lastDemandPreparationMs / 1000
            ]
          ]
        })
    )
    expose(
      'nodelink_source_task_duration_seconds',
      'Source task queue and execution timings',
      'gauge',
      ({ snapshot }, worker) =>
        Object.entries(snapshot.taskTimings).flatMap(([task, timing]) => [
          [
            { worker, task, stage: 'queue', statistic: 'mean' },
            timing.queueMeanMs / 1000
          ],
          [
            { worker, task, stage: 'queue', statistic: 'p99' },
            timing.queueP99Ms / 1000
          ],
          [
            { worker, task, stage: 'execution', statistic: 'mean' },
            timing.executionMeanMs / 1000
          ],
          [
            { worker, task, stage: 'execution', statistic: 'p99' },
            timing.executionP99Ms / 1000
          ]
        ])
    )
  }

  /**
   * Initializes Prometheus metrics collectors.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return

    const metricsEnabled = this.nodelink.options.api.metrics?.enabled ?? false
    if (!metricsEnabled) {
      this.initialized = true
      return
    }

    const registry = new MetricsRegistry()
    this.promRegister = registry
    registry.collectRuntime()
    this.registerSourceRuntimeMetrics(registry)
    const endpointCounter = (
      name: string,
      help: string,
      counts: EndpointCounters
    ) =>
      registry.snapshot({ name, help }, 'counter', () =>
        Object.entries(counts).map(([endpoint, value]) => [
          { endpoint },
          value ?? 0
        ])
      )
    endpointCounter(
      'nodelink_api_requests_total',
      'Total number of API requests',
      this.stats.api.requests
    )
    endpointCounter(
      'nodelink_api_errors_total',
      'Total number of API errors',
      this.stats.api.errors
    )
    this.promRegister.snapshot(
      {
        name: 'nodelink_source_requests_total',
        help: 'Total number of source requests'
      },
      'counter',
      () =>
        Object.entries(this.stats.sources).flatMap(([source, entry]) =>
          (['success', 'failure'] as const).flatMap((status) =>
            entry[status] ? [[{ source, status }, entry[status]] as const] : []
          )
        )
    )
    this.promRegister.snapshot(
      {
        name: 'nodelink_playback_events_total',
        help: 'Total number of playback events'
      },
      'counter',
      () =>
        Object.entries(this.stats.playback.events).map(
          ([event_type, value]) => [{ event_type }, value]
        )
    )

    this.promPlayers = this.promRegister.gauge({
      name: 'nodelink_players',
      help: 'Total number of players'
    })

    this.promPlayingPlayers = this.promRegister.gauge({
      name: 'nodelink_playing_players',
      help: 'Number of currently playing players'
    })

    this.promUptime = this.promRegister.gauge({
      name: 'nodelink_uptime_ms',
      help: 'Server uptime in milliseconds'
    })

    this.promMemoryFree = this.promRegister.gauge({
      name: 'nodelink_memory_free_bytes',
      help: 'Free system memory in bytes'
    })

    this.promMemoryUsed = this.promRegister.gauge({
      name: 'nodelink_memory_used_bytes',
      help: 'Used memory in bytes'
    })

    this.promMemoryAllocated = this.promRegister.gauge({
      name: 'nodelink_memory_allocated_bytes',
      help: 'Allocated memory in bytes'
    })

    this.promMemoryReservable = this.promRegister.gauge({
      name: 'nodelink_memory_reservable_bytes',
      help: 'Reservable memory in bytes'
    })

    this.promCpuCores = this.promRegister.gauge({
      name: 'nodelink_cpu_cores',
      help: 'Number of CPU cores'
    })

    this.promCpuSystemLoad = this.promRegister.gauge({
      name: 'nodelink_cpu_system_load',
      help: 'System CPU utilization from 0 to 1'
    })

    this.promCpuNodelinkLoad = this.promRegister.gauge({
      name: 'nodelink_cpu_nodelink_load',
      help: 'NodeLink CPU load'
    })

    this.promFramesSent = this.promRegister.gauge({
      name: 'nodelink_frames_sent',
      help: 'Total number of audio frames sent'
    })

    this.promFramesNulled = this.promRegister.gauge({
      name: 'nodelink_frames_nulled',
      help: 'Total number of nulled audio frames'
    })

    this.promFramesDeficit = this.promRegister.gauge({
      name: 'nodelink_frames_deficit',
      help: 'Audio frame deficit'
    })

    this.promFramesExpected = this.promRegister.gauge({
      name: 'nodelink_frames_expected',
      help: 'Total number of expected audio frames'
    })

    const workerGauge = (
      name: string,
      help: string,
      read: (worker: WorkerMetricsPayload[string]) => number | undefined
    ) =>
      registry.snapshot({ name, help }, 'gauge', () =>
        Object.entries(this.workers).flatMap(([worker_id, worker]) => {
          const value = read(worker)
          return value === undefined
            ? []
            : [
                [
                  { worker_id, worker_pid: String(worker.pid ?? '') },
                  safeNumber(value)
                ] as const
              ]
        })
      )
    workerGauge(
      'nodelink_worker_players',
      'Number of players per worker',
      ({ stats }) => stats.players ?? 0
    )
    workerGauge(
      'nodelink_worker_playing_players',
      'Number of playing players per worker',
      ({ stats }) => stats.playingPlayers ?? 0
    )
    workerGauge(
      'nodelink_worker_memory_used_bytes',
      'Worker memory used in bytes',
      ({ stats }) => stats.memory && (stats.memory.used ?? 0)
    )
    workerGauge(
      'nodelink_worker_memory_allocated_bytes',
      'Worker memory allocated in bytes',
      ({ stats }) => stats.memory && (stats.memory.allocated ?? 0)
    )
    workerGauge(
      'nodelink_worker_cpu_load',
      'Worker CPU load',
      ({ stats }) => stats.cpu && (stats.cpu.nodelinkLoad ?? 0)
    )
    workerGauge(
      'nodelink_worker_event_loop_lag_ms',
      'Worker event loop lag in milliseconds',
      ({ stats }) => stats.eventLoopLag
    )
    workerGauge(
      'nodelink_worker_command_queue_length',
      'Worker command queue length',
      ({ stats }) => stats.commandQueueLength
    )
    workerGauge(
      'nodelink_worker_frames_sent',
      'Audio frames sent by worker',
      ({ stats }) => stats.frameStats && (stats.frameStats.sent ?? 0)
    )
    workerGauge(
      'nodelink_worker_frames_nulled',
      'Audio frames nulled by worker',
      ({ stats }) => stats.frameStats && (stats.frameStats.nulled ?? 0)
    )
    workerGauge(
      'nodelink_worker_frames_deficit',
      'Audio frame deficit by worker',
      ({ stats }) => stats.frameStats && (stats.frameStats.deficit ?? 0)
    )
    workerGauge(
      'nodelink_worker_frames_expected',
      'Audio frames expected by worker',
      ({ stats }) => stats.frameStats && (stats.frameStats.expected ?? 0)
    )
    workerGauge(
      'nodelink_worker_uptime_seconds',
      'Worker uptime in seconds',
      ({ uptime }) => uptime
    )
    workerGauge(
      'nodelink_worker_health',
      'Worker health status (1 = healthy, 0 = unhealthy)',
      ({ health }) => (health === undefined ? undefined : Number(health))
    )

    this.promTotalWorkers = this.promRegister.gauge({
      name: 'nodelink_total_workers',
      help: 'Total number of active workers'
    })

    this.promWorkerRestarts = this.promRegister.counter({
      name: 'nodelink_worker_restarts_total',
      help: 'Total number of worker restarts',
      labelNames: ['worker_id']
    })

    this.promWorkerFailures = this.promRegister.counter({
      name: 'nodelink_worker_failures_total',
      help: 'Total number of worker failures',
      labelNames: ['worker_id', 'exit_code']
    })

    this.promCommandQueueSize = this.promRegister.gauge({
      name: 'nodelink_command_queue_size',
      help: 'Total size of command queue across all workers'
    })

    this.promCommandExecutionTime = this.promRegister.gauge({
      name: 'nodelink_command_execution_time_ms',
      help: 'Command execution time in milliseconds',
      labelNames: ['command_type', 'worker_id']
    })

    this.promCommandTimeouts = this.promRegister.counter({
      name: 'nodelink_command_timeouts_total',
      help: 'Total number of command timeouts',
      labelNames: ['command_type']
    })

    this.promCommandRetries = this.promRegister.counter({
      name: 'nodelink_command_retries_total',
      help: 'Total number of command retries',
      labelNames: ['command_type']
    })

    this.promPlayerRestorations = this.promRegister.counter({
      name: 'nodelink_player_restorations_total',
      help: 'Total number of player restorations',
      labelNames: ['worker_id']
    })

    this.promPlayerDestructions = this.promRegister.counter({
      name: 'nodelink_player_destructions_total',
      help: 'Total number of player destructions',
      labelNames: ['session_id', 'reason']
    })

    this.promTrackLoads = this.promRegister.counter({
      name: 'nodelink_track_loads_total',
      help: 'Total number of track loads',
      labelNames: ['source', 'status']
    })

    this.promTrackLoadDuration = this.promRegister.gauge({
      name: 'nodelink_track_load_duration_ms',
      help: 'Track load duration in milliseconds',
      labelNames: ['source']
    })

    this.promStreamErrors = this.promRegister.counter({
      name: 'nodelink_stream_errors_total',
      help: 'Total number of stream errors',
      labelNames: ['error_type', 'source']
    })

    this.promPlayerStuck = this.promRegister.counter({
      name: 'nodelink_player_stuck_total',
      help: 'Total number of stuck players',
      labelNames: ['guild_id', 'reason']
    })

    this.promVoiceConnections = this.promRegister.gauge({
      name: 'nodelink_voice_connections',
      help: 'Number of active voice connections'
    })

    this.promVoiceConnectionErrors = this.promRegister.counter({
      name: 'nodelink_voice_connection_errors_total',
      help: 'Total number of voice connection errors',
      labelNames: ['error_type']
    })

    this.promWebsocketConnections = this.promRegister.gauge({
      name: 'nodelink_websocket_connections',
      help: 'Number of active WebSocket connections'
    })

    this.promWebsocketMessages = this.promRegister.counter({
      name: 'nodelink_websocket_messages_total',
      help: 'Total number of WebSocket messages',
      labelNames: ['direction', 'op_type']
    })

    this.promSessionResumes = this.promRegister.counter({
      name: 'nodelink_session_resumes_total',
      help: 'Total number of session resumes',
      labelNames: ['client_name', 'success']
    })

    this.promRoutePlannerIps = this.promRegister.gauge({
      name: 'nodelink_route_planner_ips',
      help: 'Number of available IPs in route planner'
    })

    this.promRoutePlannerBannedIps = this.promRegister.gauge({
      name: 'nodelink_route_planner_banned_ips',
      help: 'Number of banned IPs in route planner'
    })

    this.promLyricsRequests = this.promRegister.counter({
      name: 'nodelink_lyrics_requests_total',
      help: 'Total number of lyrics requests',
      labelNames: ['provider', 'status']
    })

    this.promFilterUsage = this.promRegister.counter({
      name: 'nodelink_filter_usage_total',
      help: 'Total number of filter usage',
      labelNames: ['filter_type']
    })

    this.promHttpRequestDuration = this.promRegister.gauge({
      name: 'nodelink_http_request_duration_ms',
      help: 'HTTP request duration in milliseconds',
      labelNames: ['endpoint', 'method', 'status_code']
    })

    this.promRateLimitHits = this.promRegister.counter({
      name: 'nodelink_rate_limit_hits_total',
      help: 'Total number of rate limit hits',
      labelNames: ['endpoint', 'ip']
    })

    this.promDosProtectionBlocks = this.promRegister.counter({
      name: 'nodelink_dos_protection_blocks_total',
      help: 'Total number of DoS protection blocks',
      labelNames: ['ip', 'reason']
    })

    this.initialized = true
    logger('info', 'StatsManager', 'Prometheus metrics initialized.')
  }

  /**
   * Returns the Prometheus registry for custom metric registration.
   * @public
   */
  public getRegistry(): MetricsRegistry | undefined {
    return this.promRegister
  }

  /**
   * Returns a deep-copied snapshot of internal counters.
   */
  getSnapshot(): StatsSnapshot {
    return JSON.parse(JSON.stringify(this.stats)) as StatsSnapshot
  }

  /**
   * Increments the API request counter for an endpoint.
   * @param endpoint - Request path.
   */
  incrementApiRequest(endpoint: string): void {
    const sanitized = this._sanitizeEndpoint(endpoint)
    this._incrementEndpointCounter(this.stats.api.requests, sanitized)
  }

  /**
   * Increments the API error counter for an endpoint.
   * @param endpoint - Request path.
   */
  incrementApiError(endpoint: string): void {
    const sanitized = this._sanitizeEndpoint(endpoint)
    this._incrementEndpointCounter(this.stats.api.errors, sanitized)
  }

  /**
   * Increments the success counter for a source.
   * @param source - Source identifier.
   */
  incrementSourceSuccess(source: string): void {
    const sourceKey = source || 'unknown'
    const entry = this._initSource(sourceKey)
    entry.success++
  }

  /**
   * Increments the failure counter for a source.
   * @param source - Source identifier.
   */
  incrementSourceFailure(source: string): void {
    const sourceKey = source || 'unknown'
    const entry = this._initSource(sourceKey)
    entry.failure++
  }

  /**
   * Increments the playback event counter.
   * @param eventType - Playback event name.
   */
  incrementPlaybackEvent(eventType: string): void {
    const key = eventType || 'unknown'
    this.stats.playback.events[key] = (this.stats.playback.events[key] || 0) + 1
  }

  /**
   * Updates gauge metrics using the latest stats payloads.
   * @param statsData - Aggregated server stats.
   * @param workerMetrics - Worker metrics payload.
   */
  updateStatsMetrics(
    statsData: StatsMetricsPayload,
    workerMetrics: WorkerMetricsPayload | null = null
  ): void {
    if (!this.promPlayers) return

    try {
      const stats = statsData
      this.promPlayers.set(safeNumber(stats.players))
      this.promPlayingPlayers?.set(safeNumber(stats.playingPlayers))

      this.promUptime?.set(safeNumber(stats.uptime))

      if (stats.memory) {
        this.promMemoryFree?.set(safeNumber(stats.memory.free))
        this.promMemoryUsed?.set(safeNumber(stats.memory.used))
        this.promMemoryAllocated?.set(safeNumber(stats.memory.allocated))
        this.promMemoryReservable?.set(safeNumber(stats.memory.reservable))
      }

      if (stats.cpu) {
        this.promCpuCores?.set(safeNumber(stats.cpu.cores))
        this.promCpuSystemLoad?.set(safeNumber(stats.cpu.systemLoad))
        this.promCpuNodelinkLoad?.set(safeNumber(stats.cpu.nodelinkLoad))
      }

      if (stats.frameStats) {
        this.promFramesSent?.set(safeNumber(stats.frameStats.sent))
        this.promFramesNulled?.set(safeNumber(stats.frameStats.nulled))
        this.promFramesDeficit?.set(safeNumber(stats.frameStats.deficit))
        this.promFramesExpected?.set(safeNumber(stats.frameStats.expected))
      } else {
        this.promFramesSent?.set(0)
        this.promFramesNulled?.set(0)
        this.promFramesDeficit?.set(0)
        this.promFramesExpected?.set(0)
      }

      if (workerMetrics) this._updateWorkerMetrics(workerMetrics)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger(
        'error',
        'StatsManager',
        `Failed to update stats metrics: ${message}`
      )
    }
  }

  /**
   * Increments the worker restart counter.
   * @param workerId - Worker identifier.
   */
  incrementWorkerRestart(workerId: number | string): void {
    if (this.promWorkerRestarts && workerId) {
      this.promWorkerRestarts.inc({ worker_id: String(workerId) })
    }
  }

  /**
   * Increments the worker failure counter.
   * @param workerId - Worker identifier.
   * @param exitCode - Exit code or error string.
   */
  incrementWorkerFailure(
    workerId: number | string,
    exitCode?: number | string
  ): void {
    if (this.promWorkerFailures && workerId) {
      this.promWorkerFailures.inc({
        worker_id: String(workerId),
        exit_code: String(exitCode || 'unknown')
      })
    }
  }

  /**
   * Records the execution time of a worker command.
   * @param commandType - Command identifier.
   * @param workerId - Worker identifier.
   * @param durationMs - Execution time in milliseconds.
   */
  recordCommandExecutionTime(
    commandType: string,
    workerId: number | string,
    durationMs: number
  ): void {
    if (
      this.promCommandExecutionTime &&
      commandType &&
      workerId &&
      Number.isFinite(durationMs)
    ) {
      this.promCommandExecutionTime.set(
        { command_type: commandType, worker_id: String(workerId) },
        durationMs
      )
    }
  }

  /**
   * Increments the command timeout counter.
   * @param commandType - Command identifier.
   */
  incrementCommandTimeout(commandType: string): void {
    if (this.promCommandTimeouts && commandType) {
      this.promCommandTimeouts.inc({ command_type: commandType })
    }
  }

  /**
   * Increments the command retry counter.
   * @param commandType - Command identifier.
   */
  incrementCommandRetry(commandType: string): void {
    if (this.promCommandRetries && commandType) {
      this.promCommandRetries.inc({ command_type: commandType })
    }
  }

  /**
   * Increments the player restoration counter.
   * @param workerId - Worker identifier.
   */
  incrementPlayerRestoration(workerId: number | string): void {
    if (this.promPlayerRestorations && workerId) {
      this.promPlayerRestorations.inc({ worker_id: String(workerId) })
    }
  }

  /**
   * Increments the player destruction counter.
   * @param sessionId - Session identifier.
   * @param reason - Destruction reason.
   */
  incrementPlayerDestruction(sessionId: string, reason?: string): void {
    if (this.promPlayerDestructions && sessionId) {
      const sanitizedSessionId = `session_${sessionId.substring(0, 4)}...`
      this.promPlayerDestructions.inc({
        session_id: sanitizedSessionId,
        reason: reason || 'unknown'
      })
    }
  }

  /**
   * Increments the track load counter.
   * @param source - Source identifier.
   * @param status - Status label.
   */
  incrementTrackLoad(source: string, status: string): void {
    if (this.promTrackLoads && source && status) {
      this.promTrackLoads.inc({ source, status })
    }
  }

  /**
   * Records the track load duration.
   * @param source - Source identifier.
   * @param durationMs - Duration in milliseconds.
   */
  recordTrackLoadDuration(source: string, durationMs: number): void {
    if (this.promTrackLoadDuration && source && Number.isFinite(durationMs)) {
      this.promTrackLoadDuration.set({ source }, durationMs)
    }
  }

  /**
   * Increments stream error counters.
   * @param errorType - Error category.
   * @param source - Source identifier.
   */
  incrementStreamError(errorType: string, source: string): void {
    if (this.promStreamErrors && errorType && source) {
      this.promStreamErrors.inc({ error_type: errorType, source })
    }
  }

  /**
   * Increments the player stuck counter.
   * @param guildId - Guild identifier.
   * @param reason - Stuck reason.
   */
  incrementPlayerStuck(guildId: string, reason: string): void {
    if (this.promPlayerStuck && guildId && reason) {
      const sanitizedGuildId = `guild_${guildId.substring(0, 4)}...`
      this.promPlayerStuck.inc({ guild_id: sanitizedGuildId, reason })
    }
  }

  /**
   * Updates the active voice connection gauge.
   * @param count - Active voice connection count.
   */
  setVoiceConnections(count: number): void {
    if (this.promVoiceConnections && Number.isFinite(count)) {
      this.promVoiceConnections.set(count)
    }
  }

  /**
   * Increments voice connection error counter.
   * @param errorType - Error category.
   */
  incrementVoiceConnectionError(errorType: string): void {
    if (this.promVoiceConnectionErrors && errorType) {
      this.promVoiceConnectionErrors.inc({ error_type: errorType })
    }
  }

  /**
   * Updates the active WebSocket connection gauge.
   * @param count - Active WebSocket connection count.
   */
  setWebsocketConnections(count: number): void {
    if (this.promWebsocketConnections && Number.isFinite(count)) {
      this.promWebsocketConnections.set(count)
    }
  }

  /**
   * Increments the WebSocket message counter.
   * @param direction - Direction label (inbound/outbound).
   * @param opType - Operation type label.
   */
  incrementWebsocketMessage(direction: string, opType: string): void {
    if (this.promWebsocketMessages && direction && opType) {
      this.promWebsocketMessages.inc({ direction, op_type: opType })
    }
  }

  /**
   * Increments session resume counters.
   * @param clientName - Client identifier.
   * @param success - Whether the resume succeeded.
   */
  incrementSessionResume(clientName: string, success: boolean): void {
    if (this.promSessionResumes && clientName) {
      this.promSessionResumes.inc({
        client_name: clientName,
        success: success ? 'true' : 'false'
      })
    }
  }

  /**
   * Updates route planner IP counters.
   * @param available - Available IP count.
   * @param banned - Banned IP count.
   */
  setRoutePlannerIps(available: number, banned: number): void {
    if (this.promRoutePlannerIps && Number.isFinite(available)) {
      this.promRoutePlannerIps.set(available)
    }
    if (this.promRoutePlannerBannedIps && Number.isFinite(banned)) {
      this.promRoutePlannerBannedIps.set(banned)
    }
  }

  /**
   * Increments lyrics provider request counters.
   * @param provider - Provider identifier.
   * @param status - Status label.
   */
  incrementLyricsRequest(provider: string, status: string): void {
    if (this.promLyricsRequests && provider && status) {
      this.promLyricsRequests.inc({ provider, status })
    }
  }

  /**
   * Increments filter usage counters.
   * @param filterType - Filter identifier.
   */
  incrementFilterUsage(filterType: string): void {
    if (this.promFilterUsage && filterType) {
      this.promFilterUsage.inc({ filter_type: filterType })
    }
  }

  /**
   * Records HTTP request duration for metrics.
   * @param endpoint - Request path.
   * @param method - HTTP method.
   * @param statusCode - HTTP status code.
   * @param durationMs - Request duration in milliseconds.
   */
  recordHttpRequestDuration(
    endpoint: string,
    method: string | undefined,
    statusCode: number | undefined,
    durationMs: number
  ): void {
    if (
      this.promHttpRequestDuration &&
      endpoint &&
      method &&
      statusCode &&
      Number.isFinite(durationMs)
    ) {
      const sanitized = this._sanitizeEndpoint(endpoint)
      const requests = this.stats.api.requests
      const label =
        !Object.hasOwn(requests, sanitized) &&
        Object.keys(requests).length >= MAX_ENDPOINT_ENTRIES
          ? 'others'
          : sanitized
      this.promHttpRequestDuration.set(
        { endpoint: label, method, status_code: String(statusCode) },
        durationMs
      )
    }
  }

  /**
   * Increments rate limit hit counters.
   * @param endpoint - Request path.
   * @param ip - Remote IP address.
   */
  incrementRateLimitHit(endpoint: string, ip?: string): void {
    if (this.promRateLimitHits && endpoint && ip) {
      const sanitized = this._sanitizeEndpoint(endpoint)
      const sanitizedIp = this._maskIp(ip)
      this.promRateLimitHits.inc({ endpoint: sanitized, ip: sanitizedIp })
    }
  }

  /**
   * Increments DoS protection block counters.
   * @param ip - Remote IP address.
   * @param reason - Block reason.
   */
  incrementDosProtectionBlock(ip: string | undefined, reason?: string): void {
    if (this.promDosProtectionBlocks && ip && reason) {
      const sanitizedIp = this._maskIp(ip)
      this.promDosProtectionBlocks.inc({ ip: sanitizedIp, reason })
    }
  }

  /**
   * Ensures a source stats entry exists and returns it.
   * @param source - Source identifier.
   * @returns The mutable stats entry for the source.
   * @internal
   */
  private _initSource(source: string): SourceStatsEntry {
    if (!this.stats.sources[source]) {
      this.stats.sources[source] = { success: 0, failure: 0 }
    }
    return this.stats.sources[source]
  }

  /**
   * Sanitizes an endpoint string to limit cardinality in metrics.
   * @param endpoint - Raw endpoint path.
   * @returns Normalized endpoint label.
   * @internal
   */
  private _sanitizeEndpoint(endpoint: string): string {
    if (!endpoint || typeof endpoint !== 'string') return 'unknown'
    const [path = ''] = endpoint.split(/[?#]/, 1)
    const sanitized = path
      .replace(/\/sessions\/[A-Za-z0-9]+/g, '/sessions/:sessionId')
      .replace(/\/players\/[0-9]+/g, '/players/:guildId')
      .replace(/\/tracks\/[A-Za-z0-9_-]+/g, '/tracks/:identifier')
    return sanitized.length > MAX_ENDPOINT_LENGTH
      ? sanitized.slice(0, MAX_ENDPOINT_LENGTH)
      : sanitized
  }

  /**
   * Increments an endpoint counter with overflow handling.
   * @param counter - Counter map to mutate.
   * @param endpoint - Normalized endpoint label.
   * @internal
   */
  private _incrementEndpointCounter(
    counter: EndpointCounters,
    endpoint: string
  ): void {
    if (
      !Object.hasOwn(counter, endpoint) &&
      Object.keys(counter).length >= MAX_ENDPOINT_ENTRIES
    ) {
      counter.others = (counter.others || 0) + 1
      return
    }
    counter[endpoint] = (counter[endpoint] || 0) + 1
  }

  /**
   * Masks an IP address for use in metrics labels.
   * @param ip - Raw IP address.
   * @returns Masked IP label.
   * @internal
   */
  private _maskIp(ip: string | undefined): string {
    if (!ip) return 'unknown'
    if (ip.includes(':')) return '[IPv6]'
    const parts = ip.split('.')
    if (parts.length < 2) return ip
    return `${parts.slice(0, 2).join('.')}.xxx.xxx`
  }

  /**
   * Updates worker-specific metrics gauges from worker payloads.
   * @param workerMetrics - Metrics payload keyed by worker id.
   * @internal
   */
  private _updateWorkerMetrics(workerMetrics: WorkerMetricsPayload): void {
    const next: WorkerMetricsPayload = {}
    let queueSize = 0
    let voiceConnections = 0
    for (const [id, worker] of Object.entries(workerMetrics)) {
      const { stats } = worker
      queueSize += safeNumber(stats.commandQueueLength)
      voiceConnections += safeNumber(stats.voiceConnections)
      const previous = this.workers[id]
      if (!previous || previous.pid !== worker.pid) {
        next[id] = worker
        continue
      }

      // A worker can omit optional fields while a sampler is unavailable.
      next[id] = {
        ...worker,
        health: worker.health ?? previous.health,
        uptime: worker.uptime ?? previous.uptime,
        stats: {
          ...stats,
          memory: stats.memory ?? previous.stats.memory,
          cpu: stats.cpu ?? previous.stats.cpu,
          eventLoopLag: stats.eventLoopLag ?? previous.stats.eventLoopLag,
          commandQueueLength:
            stats.commandQueueLength ?? previous.stats.commandQueueLength,
          frameStats: stats.frameStats ?? previous.stats.frameStats
        }
      }
    }
    this.workers = next
    this.promCommandQueueSize?.set(queueSize)
    this.promTotalWorkers?.set(Object.keys(next).length)
    this.setVoiceConnections(voiceConnections)
  }
}
