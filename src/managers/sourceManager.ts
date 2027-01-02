import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import path from 'node:path'
import { finished } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parentPort } from 'node:worker_threads'
import { StreamTransportServer } from '../playback/streamTransport.ts'
import { resolveStreamTransportRoute } from '../playback/streamTransportRouter.ts'
import {
  SourceLifecycle,
  type SourceLifecycleOptions
} from './sourceLifecycle.ts'

export type { SourceLifecycleOptions }

import type {
  NodelinkConfig,
  SourcesRegistry
} from '../typings/config/config.types.ts'
import type {
  SourceManagerLike,
  TrackFormat,
  TrackInfoExtended
} from '../typings/playback/player.types.ts'
import type {
  PlaylistData,
  SourceHealthMetricMessage,
  SourceHealthMetricPayload,
  SourceInstance,
  SourceResult,
  SourceStreamCapabilities,
  TrackCacheManager,
  TrackData,
  TrackInfo,
  TrackStreamResult,
  TrackUrlRejection,
  TrackUrlResult
} from '../typings/sources/source.types.ts'
import type {
  SourceTestCase,
  SourceTestMatcher
} from '../typings/sources/test.types.ts'
import { normalizePlaylistResult } from '../utils/playlistNormalizer.ts'
import { getBestMatch, logger } from '../utils.ts'

/**
 * Context object required by the SourcesManager for operation.
 * @public
 */
export interface SourcesManagerContext {
  /** Global NodeLink configuration options. */
  options: NodelinkConfig
  /** Global statistics manager for metric recording. */
  statsManager?: {
    /** Increments success counter for a specific source. */
    incrementSourceSuccess?: (source: string) => void
    /** Increments failure counter for a specific source. */
    incrementSourceFailure?: (source: string) => void
    /** Records an occurrences of a playback event. */
    incrementPlaybackEvent?: (event: string) => void
  }
  /** Global credential manager for token persistence. */
  credentialManager?: {
    /** Retrieves a stored credential. */
    get: <T = unknown>(key: string) => T | null
    /** Stores a credential with an optional TTL. */
    set: (key: string, value: unknown, ttlMs?: number) => void
  } | null
  /** Optional disk-backed track cache. */
  trackCacheManager?: TrackCacheManager | null
  /** Optional route planner for outbound IP rotation. */
  routePlanner?: {
    /** Returns an available local IP address. */
    getIP?: () => string | null | undefined
  }
  /** Opaque worker manager reference. */
  workerManager?: unknown
  /** Opaque specialized source worker manager reference. */
  sourceWorkerManager?: unknown
  /** Global plugin manager for hook execution. */
  pluginManager?: import('./pluginManager.ts').default | null
  /** Global source health and observability manager. */
  sourceHealthManager?: import('./sourceHealthManager.ts').default | null
  sourceLifecycle?: SourceLifecycleOptions
  onSourceAvailability?: (probeSources: string[]) => void
  reportSourceHealth?: (payload: SourceHealthMetricPayload) => void
}

/**
 * Local interface for dynamically imported source modules.
 * @internal
 */
interface SourceModule {
  /** The default class constructor for the source. */
  default?: new (
    ctx: SourcesManagerContext
  ) => SourceInstance
}

interface SourceTestProvider {
  readonly _TESTS?: readonly SourceTestCase[]
}

/**
 * Central manager for audio source providers.
 * Handles source discovery, dynamic loading, and request routing based on URL patterns or aliases.
 * @public
 */
export default class SourcesManager implements SourceManagerLike {
  /** Source instances active in the current track URL resolution chain. */
  private readonly resolvingSources = new AsyncLocalStorage<
    ReadonlySet<SourceInstance>
  >()
  /** Reverse lookup of registered source instances to their primary key. */
  private readonly instanceKeys = new WeakMap<SourceInstance, string>()
  /** The parent NodeLink instance context. */
  public nodelink: SourcesManagerContext
  /** Map of primary source instances keyed by their unique identifier. */
  public sources: Map<string, SourceInstance>
  /** Unified map of all source aliases and identifiers. */
  public sourceMap: Map<string, SourceInstance>
  /** Map of search-specific aliases (e.g., 'ytsearch'). */
  public searchAliasMap: Map<string, SourceInstance>
  /** Prioritized list of URL patterns for routing. */
  public patternMap: PatternEntry[]
  private transportServer: StreamTransportServer | null = null
  private transportServerPromise: Promise<StreamTransportServer> | null = null
  private activeTransportCount = 0
  private lifecycle?: SourceLifecycle
  private catalogGeneration = 0
  private readonly catalogNames = new Map<string, string>()
  private readonly catalogSearch = new Map<string, string>()
  private readonly taskSignal = new AsyncLocalStorage<AbortSignal>()

  /**
   * Constructs a new SourcesManager.
   * @param nodelink - The NodeLink server/worker context.
   */
  constructor(nodelink: SourcesManagerContext) {
    this.nodelink = nodelink
    this.sources = new Map()
    this.sourceMap = new Map()
    this.searchAliasMap = new Map()
    this.patternMap = []
  }

  /**
   * Returns the shared `StreamTransportServer` for this process, starting it
   * on first use.
   */
  public async getTransportServer(
    maxGlobalReserveBytes?: number,
    handshakeTimeoutMs?: number
  ): Promise<StreamTransportServer> {
    if (this.transportServer?.isListening) return this.transportServer
    if (this.transportServerPromise) return this.transportServerPromise

    const init = (async () => {
      const server = new StreamTransportServer({
        globalReserveBudgetBytes: maxGlobalReserveBytes,
        authTimeoutMs: handshakeTimeoutMs
      })
      await server.start()
      this.transportServer = server
      return server
    })()
    this.transportServerPromise = init
    try {
      return await init
    } finally {
      this.transportServerPromise = null
    }
  }

  /**
   * Scans the sources directory and dynamically loads all enabled providers.
   * Clears existing state before loading.
   * @returns A promise resolving when loading is complete.
   * @public
   */
  public async loadFolder(): Promise<void> {
    const sourcesDir = fileURLToPath(new URL('../sources/', import.meta.url))
    const generation = ++this.catalogGeneration
    await this.closeSourceLifecycle()
    if (generation !== this.catalogGeneration) return
    if (this.sources.size > 0) {
      const remaining = [...this.sources.values()]
      this.sources.clear()
      await Promise.allSettled(
        remaining.map((instance) => instance.dispose?.())
      )
      if (generation !== this.catalogGeneration) return
    }
    this.sourceMap.clear()
    this.searchAliasMap.clear()
    this.catalogNames.clear()
    this.catalogSearch.clear()
    this.patternMap = []

    const options = this.nodelink.sourceLifecycle
    this.lifecycle =
      options &&
      new SourceLifecycle(
        options,
        (name, instance) => {
          if (generation !== this.catalogGeneration) return
          if (instance) this.publishSource(name, instance)
          else this.unpublishSource(name)
          this.nodelink.onSourceAvailability?.(this.getHealthProbeSources())
        },
        this.reportSourceProblem
      )
    const configured = this.nodelink.options.sources
    const enabled = [
      ...new Set(
        Object.entries(configured)
          .filter(([, config]) => config?.enabled)
          .map(([source]) => source.toLowerCase())
      )
    ]
    const eager: Promise<void>[] = []

    for (const name of enabled) {
      const create = async (): Promise<SourceInstance> => {
        const stem = name === 'youtube' ? 'youtube/YouTube' : name
        const candidates = [
          path.join(sourcesDir, `${stem}.ts`),
          path.join(sourcesDir, `${stem}.js`)
        ]
        let file: string | undefined
        for (const candidate of candidates) {
          try {
            await fs.access(candidate)
            file = candidate
            break
          } catch {}
        }
        if (!file) throw new Error('Enabled source has no provider entry')
        const { default: Provider } = (await import(
          pathToFileURL(file).href
        )) as SourceModule
        if (!Provider) throw new Error('Invalid source module export')
        const instance = new Provider(this.nodelink)
        try {
          if (!instance.setup || !(await instance.setup()))
            throw new Error('Source setup did not succeed')
          return instance
        } catch (error) {
          try {
            await instance.dispose?.()
          } catch (cleanupError) {
            this.reportSourceProblem(name, cleanupError)
          }
          throw error
        }
      }
      const descriptor = Object.hasOwn(sourceCatalog, name)
        ? sourceCatalog[name]
        : undefined
      if (this.lifecycle && descriptor) {
        this.catalogNames.set(name, name)
        for (const alias of descriptor.aliases)
          this.catalogNames.set(alias, name)
        for (const term of [
          ...descriptor.searchTerms,
          ...descriptor.recommendationTerms
        ]) {
          this.catalogSearch.set(term, name)
        }
        this.addPatterns(name, descriptor.patterns, descriptor.priority)
        this.lifecycle.register(name, create)
      } else {
        eager.push(
          create()
            .then(async (instance) => {
              if (generation === this.catalogGeneration)
                this.publishSource(name, instance)
              else await instance.dispose?.()
            })
            .catch((error: unknown) => this.reportSourceProblem(name, error))
        )
      }
    }
    await Promise.all(eager)
    if (generation === this.catalogGeneration) {
      this.patternMap.sort((a, b) => b.priority - a.priority)
    }
  }

  private readonly reportSourceProblem = (
    name: string,
    error: unknown
  ): void => {
    logger(
      'warn',
      'Sources',
      `Source "${name}": ${error instanceof Error ? error.message : String(error)}`
    )
  }

  private addPatterns(
    name: string,
    patterns: RegExp[] | undefined,
    priority: number
  ): void {
    for (const regex of patterns ?? []) {
      if (regex instanceof RegExp)
        this.patternMap.push({ regex, sourceName: name, priority })
    }
  }

  private publishSource(name: string, instance: SourceInstance): void {
    this.sources.set(name, instance)
    this.sourceMap.set(name, instance)
    this.instanceKeys.set(instance, name)
    for (const alias of instance.additionalsSourceName ?? [])
      this.sourceMap.set(alias, instance)
    for (const term of [
      ...(instance.searchTerms ?? []),
      ...(instance.recommendationTerm ?? [])
    ]) {
      this.searchAliasMap.set(term, instance)
    }
    if (!this.catalogNames.has(name))
      this.addPatterns(name, instance.patterns, instance.priority ?? 0)
    this.nodelink.sourceHealthManager?.registerSource(name)
    logger('info', 'Sources', `Loaded source: ${name}`)
  }

  private unpublishSource(name: string): void {
    const instance = this.sources.get(name)
    if (!instance) return
    this.sources.delete(name)
    for (const mappings of [this.sourceMap, this.searchAliasMap]) {
      for (const [key, value] of mappings) {
        if (value === instance) mappings.delete(key)
      }
    }
  }

  public startSourceLifecycle(): void {
    this.lifecycle?.start()
  }

  public async closeSourceLifecycle(): Promise<void> {
    await this.lifecycle?.close()
  }

  public getSourceLifecycleSnapshot() {
    return (
      this.lifecycle?.snapshot() ?? {
        sources: [],
        preparing: 0,
        pending: 0,
        skippedProbes: 0
      }
    )
  }

  public getWarmSourceNames(): string[] {
    const warm = new Set([
      ...this.sourceMap.keys(),
      ...this.searchAliasMap.keys()
    ])
    for (const [alias, source] of this.catalogNames) {
      if (!this.sources.has(source)) warm.delete(alias)
    }
    for (const [alias, source] of this.catalogSearch) {
      if (!this.sources.has(source)) warm.delete(alias)
    }
    return [...warm]
  }

  public getSourceCapabilities(
    name: string
  ): SourceStreamCapabilities | undefined {
    return (
      this.getSource(name)?.streamCapabilities ??
      sourceCatalog[this.canonicalName(name)]?.streamCapabilities
    )
  }

  public hasSource(name: string): boolean {
    return this.sourceMap.has(name) || this.catalogNames.has(name)
  }

  private canonicalName(name: string): string {
    return this.catalogNames.get(name) ?? name
  }

  public async prepareSource(
    name: string,
    signal = this.taskSignal.getStore()
  ): Promise<SourceInstance | undefined> {
    signal?.throwIfAborted()
    return (
      (await this.lifecycle?.prepare(this.canonicalName(name), signal)) ??
      this.sourceMap.get(name)
    )
  }

  public runWithSourceSignal<T>(
    signal: AbortSignal,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.taskSignal.run(signal, operation)
  }

  public async withSourceLease<T>(
    name: string,
    operation: () => Promise<T>,
    stream = false
  ): Promise<T> {
    const lifecycle = this.lifecycle
    if (!lifecycle) return operation()
    const canonical = this.canonicalName(name)
    const instance = await this.prepareSource(name)
    const release = lifecycle.lease(canonical, false, stream)
    if (instance && lifecycle.has(canonical) && !release) {
      throw new Error(`Source ${canonical} is busy`)
    }
    let isStream = false
    try {
      this.taskSignal.getStore()?.throwIfAborted()
      const result = await operation()
      const output = stream
        ? (result as TrackStreamResult | undefined)?.stream
        : undefined
      if (release && output && !output.destroyed && !output.readableEnded) {
        isStream = true
        finished(output, () => release())
      }
      return result
    } finally {
      if (!isStream) release?.()
    }
  }

  /** Runs one bounded, declarative source test without downloading or decoding audio. */
  public async runHealthProbe(sourceName: string): Promise<undefined | false> {
    const instance = this.sources.get(sourceName)
    if (!instance) {
      this.lifecycle?.skipProbe()
      return false
    }

    const cases = (instance.constructor as SourceTestProvider)._TESTS ?? []
    const testCase = cases.find(
      (candidate) =>
        !candidate.skip &&
        !candidate.matrix &&
        !candidate.expect.stream?.required
    )
    if (!testCase)
      throw new Error(
        `Source "${sourceName}" has no lightweight declarative test`
      )

    const operation = async (): Promise<SourceResult> => {
      if (testCase.input.type === 'search') {
        if (!instance.search)
          throw new Error('Test requires unsupported search operation')
        return instance.search(
          testCase.input.value,
          sourceName,
          testCase.input.searchType
        )
      }
      if (!instance.resolve)
        throw new Error('Test requires unsupported resolve operation')
      return instance.resolve(testCase.input.value)
    }

    const release = this.lifecycle?.lease(sourceName, true)
    if (this.lifecycle?.has(sourceName) && !release) return false
    const timeoutSignal = AbortSignal.timeout(5000)
    const result = await this.runWithSourceSignal(timeoutSignal, () =>
      Promise.race([
        operation().finally(release),
        new Promise<never>((_, reject) => {
          timeoutSignal.addEventListener(
            'abort',
            () => reject(new Error('Declarative source check timed out')),
            { once: true }
          )
        })
      ])
    )
    if (result.loadType === 'error') throw new Error(result.exception.message)
    if (result.loadType === 'empty') throw new Error('Test returned empty')

    const expected = testCase.expect.result.type
    const actual =
      result.loadType === 'track' || result.loadType === 'episode'
        ? 'track'
        : result.loadType === 'search'
          ? 'search'
          : 'playlist'
    if (expected !== actual) {
      throw new Error(`Declarative test expected ${expected}, got ${actual}`)
    }

    const minimum = testCase.expect.collection?.minItems ?? 1
    const count =
      result.loadType === 'search'
        ? result.data.length
        : result.loadType === 'track' || result.loadType === 'episode'
          ? 1
          : (result.data as PlaylistData).tracks.length
    if (count < minimum)
      throw new Error(
        `Test returned ${count} items; expected at least ${minimum}`
      )

    const primaryTrack =
      result.loadType === 'track' || result.loadType === 'episode'
        ? result.data.info
        : result.loadType === 'search'
          ? result.data[0]?.info
          : (result.data as PlaylistData).tracks[0]?.info
    if (testCase.expect.metadata && !primaryTrack) {
      throw new Error('Test returned no track metadata to validate')
    }
    for (const [key, matcher] of Object.entries(
      testCase.expect.metadata ?? {}
    ) as [keyof TrackInfo, SourceTestMatcher][]) {
      const actual = primaryTrack?.[key]
      if (!this.matchesSourceTestValue(matcher, actual)) {
        throw new Error(
          `Test metadata assertion failed for "${key}" (got ${String(actual)})`
        )
      }
    }
  }

  private matchesSourceTestValue(
    matcher: SourceTestMatcher,
    actual: unknown
  ): boolean {
    switch (matcher.op) {
      case 'equals':
        return actual === matcher.value
      case 'not-equals':
        return actual !== matcher.value
      case 'matches':
      case 'not-matches': {
        const regex =
          matcher.value instanceof RegExp
            ? matcher.value
            : new RegExp(String(matcher.value), 'i')
        const matches = regex.test(String(actual ?? ''))
        return matcher.op === 'matches' ? matches : !matches
      }
      case 'between': {
        const value = Number(actual)
        return value >= matcher.min && value <= matcher.max
      }
      case 'at-least':
        return Number(actual) >= matcher.value
      case 'at-most':
        return Number(actual) <= matcher.value
      case 'exists': {
        const exists = actual !== undefined && actual !== null && actual !== ''
        return exists === matcher.value
      }
    }
  }

  /** Returns enabled providers with a declarative case suitable for a lightweight check. */
  public getHealthProbeSources(): string[] {
    return Array.from(this.sources.entries())
      .filter(([, instance]) =>
        (instance.constructor as SourceTestProvider)._TESTS?.some(
          (testCase) =>
            !testCase.skip &&
            !testCase.matrix &&
            !testCase.expect.stream?.required
        )
      )
      .map(([name]) => name)
  }

  /**
   * Reports an execution metric to the SourceHealthManager or forwards it via IPC.
   * @param sourceName - Source identifier.
   * @param success - Whether the call succeeded.
   * @param duration - Call duration in milliseconds.
   * @param error - Optional error message or object.
   * @param httpStatus - Optional HTTP status code.
   * @private
   */
  private _reportHealthMetric(
    sourceName: string,
    success: boolean,
    duration: number,
    error?: unknown,
    httpStatus?: number | null
  ): void {
    const healthSourceName = sourceName === 'ytmusic' ? 'youtube' : sourceName
    const healthManager = this.nodelink.sourceHealthManager
    if (healthManager) {
      if (success) {
        healthManager.recordSuccess(healthSourceName, duration)
      } else {
        healthManager.recordFailure(healthSourceName, duration, error)
      }
      return
    }

    const errorMsg =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : error
            ? String(error)
            : undefined

    const payload: SourceHealthMetricPayload = {
      sourceName: healthSourceName,
      success,
      duration,
      error: errorMsg,
      httpStatus
    }

    if (this.nodelink.reportSourceHealth) {
      this.nodelink.reportSourceHealth(payload)
      return
    }

    if (parentPort) {
      const msg: SourceHealthMetricMessage = {
        type: 'sourceHealthMetric',
        payload
      }
      parentPort.postMessage(msg)
      return
    }

    process.send?.({
      type: 'sourceHealthMetric',
      payload
    })
  }

  /**
   * Executes a source method with metric tracking and error handling.
   * @param sourceName - The identifier of the source to call.
   * @param method - The method name.
   * @param args - Arguments to pass to the method.
   * @returns A promise resolving to the SourceResult.
   * @internal
   */
  private async _instrumentedSourceCall(
    sourceName: string,
    method: 'search' | 'resolve' | 'getChapters' | 'loadStream',
    ...args: unknown[]
  ): Promise<SourceResult> {
    return this.withSourceLease(sourceName, async () => {
      const instance = this.getSource(sourceName)
      if (
        !instance ||
        typeof (instance as Record<string, unknown>)[method] !== 'function'
      ) {
        this.nodelink.statsManager?.incrementSourceFailure?.(
          sourceName || 'unknown'
        )
        throw new Error(
          `Source ${sourceName} not found or does not support ${method}`
        )
      }

      const start = performance.now()

      try {
        const fn = (instance as Record<string, unknown>)[method] as
          | ((...a: unknown[]) => Promise<SourceResult>)
          | undefined
        if (!fn) {
          throw new Error(`Method ${method} not found on source ${sourceName}`)
        }
        const result = await fn.apply(instance, args)
        const duration = Math.round(performance.now() - start)

        if (
          result.loadType === 'playlist' ||
          (result.loadType !== 'empty' &&
            result.loadType !== 'error' &&
            result.data &&
            typeof result.data === 'object' &&
            'tracks' in result.data &&
            'info' in result.data)
        ) {
          normalizePlaylistResult(result, {
            sourceName,
            url:
              method === 'resolve' && typeof args[0] === 'string'
                ? args[0]
                : undefined
          })
        } else if (result.loadType === 'search') {
          for (const track of result.data) track.userData ??= {}
        } else if (
          result.loadType === 'track' ||
          result.loadType === 'episode'
        ) {
          result.data.userData ??= {}
        } else if (
          result.loadType !== 'empty' &&
          result.loadType !== 'error' &&
          'tracks' in result.data
        ) {
          for (const track of result.data.tracks) track.userData ??= {}
        }

        if (result.loadType === 'error') {
          this.nodelink.statsManager?.incrementSourceFailure?.(sourceName)
          this._reportHealthMetric(
            sourceName,
            false,
            duration,
            result.exception?.message ?? 'Source returned error loadType'
          )
        } else {
          this.nodelink.statsManager?.incrementSourceSuccess?.(sourceName)
          this._reportHealthMetric(sourceName, true, duration)
        }
        return result
      } catch (e) {
        const duration = Math.round(performance.now() - start)
        this.nodelink.statsManager?.incrementSourceFailure?.(sourceName)
        this._reportHealthMetric(sourceName, false, duration, e)
        throw e
      }
    })
  }

  /**
   * Performs a search using a specific source or alias.
   * @param sourceTerm - The source name or alias (e.g., 'ytsearch').
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async search(
    sourceTerm: string,
    query: string
  ): Promise<SourceResult> {
    const sourceName = sourceTerm
    const instance =
      this.searchAliasMap.get(sourceTerm) ?? this.sourceMap.get(sourceTerm)
    const name =
      this.catalogSearch.get(sourceTerm) ??
      this.catalogNames.get(sourceTerm) ??
      (instance && this.instanceKeys.get(instance))
    if (!name)
      throw new Error(`Source or search alias not found for: ${sourceTerm}`)

    let searchType = 'track'
    let searchQuery = query.replace(/\r?\n+/g, ' ').trim()

    if (query.includes(':')) {
      const parts = query.split(':')
      const possibleType = (parts[0] ?? '').toLowerCase()
      const types = ['playlist', 'artist', 'album', 'channel', 'track']

      if (types.includes(possibleType)) {
        searchType = possibleType
        searchQuery = parts.slice(1).join(':')
      }
    }

    logger(
      'debug',
      'Sources',
      `Searching on ${name} (${searchType}) for: "${searchQuery}"`
    )

    this.nodelink.pluginManager?.callHook(
      'onSearch',
      searchQuery,
      sourceName,
      searchType
    )

    return this._instrumentedSourceCall(
      name,
      'search',
      searchQuery,
      sourceName,
      searchType
    )
  }

  /**
   * Searches using the configured default source(s) until results are found.
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async searchWithDefault(query: string): Promise<SourceResult> {
    const configuredDefaultSource = this.nodelink.options.search.defaultSource
    const defaultSources = Array.isArray(configuredDefaultSource)
      ? configuredDefaultSource
      : [configuredDefaultSource]
    const activeSources = this.resolvingSources.getStore()

    for (const source of defaultSources) {
      const instance =
        activeSources &&
        (this.searchAliasMap.get(source) ?? this.sourceMap.get(source))
      if (instance && activeSources.has(instance)) continue

      try {
        const result = await this.search(source as string, query)
        if (
          result.loadType === 'search' &&
          Array.isArray(result.data) &&
          result.data.length > 0
        ) {
          return result
        }
      } catch (e) {
        logger(
          'warn',
          'Sources',
          `Default source search failed for ${source}: ${(e as Error).message}`
        )
      }
    }

    return { loadType: 'empty', data: {} }
  }

  /**
   * Performs a concurrent search across multiple sources and consolidates the results into a playlist.
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async unifiedSearch(query: string): Promise<SourceResult> {
    const searchSources = this.nodelink.options.search.unifiedSources
    logger(
      'debug',
      'Sources',
      `Performing unified search for "${query}" on [${searchSources.join(', ')}]`
    )

    const searchPromises = searchSources.map((sourceName: string) =>
      this._instrumentedSourceCall(sourceName, 'search', query).catch((e) => {
        logger(
          'warn',
          'Sources',
          `A source (${sourceName}) failed during unified search: ${(e as Error).message}`
        )
        return {
          loadType: 'error',
          exception: { message: (e as Error).message, severity: 'common' }
        } as SourceResult
      })
    )

    const results = await Promise.all(searchPromises)

    const allTracks: TrackData[] = []
    for (const result of results) {
      if (result.loadType === 'search' && Array.isArray(result.data)) {
        allTracks.push(...result.data)
      }
    }

    if (allTracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    const playlistData: PlaylistData = {
      info: {
        name: `Search results for: ${query}`,
        selectedTrack: -1
      },
      pluginInfo: {},
      tracks: allTracks
    }

    return normalizePlaylistResult({
      loadType: 'playlist',
      data: playlistData
    })
  }

  /**
   * Resolves a URL to a resource using the prioritized pattern map.
   * @param url - The resource URL.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  /**
   * Checks whether any registered source pattern matches the value.
   *
   * @param value - Identifier or URL to test.
   * @returns True when at least one source claims the value.
   * @public
   */
  public matchesPattern(value: string): boolean {
    for (const entry of this.patternMap) {
      entry.regex.lastIndex = 0
      if (entry.regex.test(value)) return true
    }
    return false
  }

  public async resolve(url: string): Promise<SourceResult> {
    const candidates = new Set<string>()
    for (const entry of this.patternMap) {
      entry.regex.lastIndex = 0
      if (entry.regex.test(url)) candidates.add(entry.sourceName)
    }

    if (url.startsWith('https://') || url.startsWith('http://')) {
      candidates.add('http')
    }

    for (const sourceName of candidates) {
      if (!this.hasSource(sourceName)) continue
      if (!this.getSource(sourceName)) {
        try {
          if (!(await this.prepareSource(sourceName))) continue
        } catch (error) {
          this.taskSignal.getStore()?.throwIfAborted()
          this.reportSourceProblem(sourceName, error)
          continue
        }
      }
      logger('debug', 'Sources', `Resolving with ${sourceName} for: ${url}`)
      this.nodelink.pluginManager?.callHook('onResolve', url, sourceName)
      return this._instrumentedSourceCall(sourceName, 'resolve', url)
    }

    logger('warn', 'Sources', `No source found for URL: ${url}`)
    return {
      loadType: 'error',
      exception: {
        message: 'No source found for URL',
        severity: 'fault',
        cause: 'Unknown'
      }
    }
  }

  /**
   * Reloads the source definitions from the file system.
   * @returns A promise resolving when reloading is complete.
   * @public
   */
  public async reload(): Promise<void> {
    await this.loadFolder()
  }

  /**
   * Retrieves a playable URL for a specific track.
   * @param track - The normalized track metadata.
   * @param itag - Optional YouTube-specific itag override.
   * @param isRecovering - Whether this is a recovery attempt.
   * @param isUpscaling - Whether this is an upscale attempt.
   * @returns A promise resolving to the URL result.
   * @public
   */
  public async getTrackUrl(
    track: TrackInfo | TrackInfoExtended,
    itag?: number,
    isRecovering?: boolean,
    isUpscaling?: boolean
  ): Promise<
    TrackUrlResult & {
      protocol?: string
      format?: TrackFormat
      trackInfo?: TrackInfoExtended
      additionalData?: Record<string, unknown>
    }
  > {
    const swm = this.nodelink.sourceWorkerManager as
      | {
          execute?: <T>(task: string, payload: unknown) => Promise<T>
          hasAvailableWorkers?: boolean
        }
      | undefined

    if (swm?.execute && swm.hasAvailableWorkers) {
      try {
        const start = performance.now()
        const workerResult = await swm.execute<
          TrackUrlResult & {
            protocol?: string
            format?: TrackFormat
            trackInfo?: TrackInfoExtended
            additionalData?: Record<string, unknown>
          }
        >('getTrackUrl', {
          track,
          itag,
          isRecovering,
          isUpscaling
        })
        if (workerResult) {
          const duration = (performance.now() - start).toFixed(1)
          logger(
            'debug',
            'Sources',
            `Resolved getTrackUrl for '${track.sourceName}' via SourceWorker in ${duration}ms (${track.title || track.identifier || 'unknown'})`
          )
          return workerResult
        }
      } catch (err) {
        logger(
          'warn',
          'Sources',
          `Source worker getTrackUrl failed for ${track.sourceName}, falling back to local: ${(err as Error).message}`
        )
      }
    }

    return this.withSourceLease(track.sourceName, async () => {
      const instance = this.getSource(track.sourceName)
      if (!instance?.getTrackUrl) {
        throw new Error(
          `Source ${track.sourceName} not found or does not support getTrackUrl`
        )
      }
      const sourceGetTrackUrl = instance.getTrackUrl

      const activeSources = this.resolvingSources.getStore()
      if (activeSources?.has(instance)) {
        return {
          exception: {
            message: `Circular track URL resolution detected for source ${track.sourceName}.`,
            severity: 'fault'
          }
        }
      }

      const nextActiveSources = new Set(activeSources).add(instance)

      return this.resolvingSources.run(nextActiveSources, async () => {
        // ISRC Upscale: If track has ISRC and is from YouTube, try high-quality sources first.
        if (
          track.isrc &&
          !isUpscaling &&
          !isRecovering &&
          (track.sourceName === 'youtube' || track.sourceName === 'ytmusic')
        ) {
          const hqSources = ['tidal', 'qobuz', 'applemusic', 'deezer']
          for (const source of hqSources) {
            const hqSource = this.sources.get(source)
            if (
              !this.hasSource(source) ||
              (hqSource && nextActiveSources.has(hqSource))
            )
              continue

            try {
              const searchResult = await this.search(source, track.isrc)
              if (
                searchResult.loadType === 'search' &&
                Array.isArray(searchResult.data) &&
                searchResult.data.length > 0
              ) {
                const match = getBestMatch(searchResult.data, track)
                if (match) {
                  logger(
                    'info',
                    'Sources',
                    `ISRC Upscale: found match for ${track.isrc} on ${source}. Using high-quality source.`
                  )
                  return await this.getTrackUrl(
                    match.info,
                    undefined,
                    false,
                    true
                  )
                }
              }
            } catch (e) {
              logger(
                'debug',
                'Sources',
                `ISRC Upscale attempt failed for ${source}: ${(e as Error).message}`
              )
            }
          }
        }

        const trackStart = performance.now()
        try {
          const urlResult = (await sourceGetTrackUrl.call(
            instance,
            track,
            itag,
            isRecovering
          )) as TrackUrlResult & {
            protocol?: string
            format?: TrackFormat
            trackInfo?: TrackInfoExtended
            additionalData?: Record<string, unknown>
          }
          const trackDuration = Math.round(performance.now() - trackStart)
          if (urlResult.exception) {
            this._reportHealthMetric(
              track.sourceName,
              false,
              trackDuration,
              urlResult.exception.message
            )
          } else {
            this._reportHealthMetric(track.sourceName, true, trackDuration)
          }
          return urlResult
        } catch (err) {
          const trackDuration = Math.round(performance.now() - trackStart)
          this._reportHealthMetric(track.sourceName, false, trackDuration, err)
          throw err
        }
      })
    })
  }

  /**
   * Renews a previously resolved track URL after an upstream rejection (e.g. 403/404/410).
   * Delegates to the source's `renewTrackUrl` hook when present, otherwise falls back
   * to `getTrackUrl(..., true)`.
   * @param track - The track metadata.
   * @param rejection - Rejection details including the failed URL and status.
   * @returns A promise resolving to the renewed URL result.
   * @public
   */
  public async renewTrackUrl(
    track: TrackInfo | TrackInfoExtended,
    rejection: TrackUrlRejection
  ): Promise<
    TrackUrlResult & {
      protocol?: string
      format?: TrackFormat
      trackInfo?: TrackInfoExtended
      additionalData?: Record<string, unknown>
    }
  > {
    const swm = this.nodelink.sourceWorkerManager as
      | {
          execute?: <T>(task: string, payload: unknown) => Promise<T>
          hasAvailableWorkers?: boolean
        }
      | undefined

    if (swm?.execute && swm.hasAvailableWorkers) {
      try {
        const start = performance.now()
        const workerResult = await swm.execute<
          TrackUrlResult & {
            protocol?: string
            format?: TrackFormat
            trackInfo?: TrackInfoExtended
            additionalData?: Record<string, unknown>
          }
        >('renewTrackUrl', {
          track,
          rejection
        })
        if (workerResult) {
          const duration = (performance.now() - start).toFixed(1)
          logger(
            'debug',
            'Sources',
            `Renewed track URL for '${track.sourceName}' via SourceWorker in ${duration}ms (${track.title || track.identifier || 'unknown'})`
          )
          return workerResult
        }
      } catch (err) {
        logger(
          'warn',
          'Sources',
          `Source worker renewTrackUrl failed for ${track.sourceName}, falling back to local: ${(err as Error).message}`
        )
      }
    }

    return this.withSourceLease(track.sourceName, async () => {
      const instance = this.getSource(track.sourceName)
      if (!instance?.renewTrackUrl) {
        return await this.getTrackUrl(track, rejection.itag, true)
      }
      const sourceRenewTrackUrl = instance.renewTrackUrl
      const trackStart = performance.now()
      try {
        const urlResult = (await sourceRenewTrackUrl.call(
          instance,
          track,
          rejection
        )) as TrackUrlResult & {
          protocol?: string
          format?: TrackFormat
          trackInfo?: TrackInfoExtended
          additionalData?: Record<string, unknown>
        }
        const trackDuration = Math.round(performance.now() - trackStart)
        if (urlResult.exception) {
          this._reportHealthMetric(
            track.sourceName,
            false,
            trackDuration,
            urlResult.exception.message
          )
        } else {
          this._reportHealthMetric(track.sourceName, true, trackDuration)
        }
        return urlResult
      } catch (err) {
        const trackDuration = Math.round(performance.now() - trackStart)
        this._reportHealthMetric(track.sourceName, false, trackDuration, err)
        throw err
      }
    })
  }

  /**
   * Retrieves an audio stream for a resolved track URL.
   * @param track - The track metadata.
   * @param url - The resolved stream URL.
   * @param protocol - The stream protocol.
   * @param additionalData - Optional metadata for the stream.
   * @returns A promise resolving to the stream result.
   * @public
   */
  public async getTrackStream(
    track: TrackInfo | TrackInfoExtended,
    url: string,
    protocol?: string,
    additionalData?: Record<string, unknown>
  ): Promise<
    TrackStreamResult & { type?: string; exception?: { message: string } }
  > {
    const normalizedAdditionalData = {
      ...(additionalData ?? {})
    } as Record<string, unknown> & { startTime?: number; position?: number }

    if (
      typeof normalizedAdditionalData.startTime === 'number' &&
      typeof normalizedAdditionalData.position !== 'number'
    ) {
      normalizedAdditionalData.position = normalizedAdditionalData.startTime
    }

    if (
      typeof normalizedAdditionalData.position === 'number' &&
      typeof normalizedAdditionalData.startTime !== 'number'
    ) {
      normalizedAdditionalData.startTime = normalizedAdditionalData.position
    }

    const transportConfig = this.nodelink.options?.cluster?.streamTransport
    const swm = (
      this.nodelink as unknown as {
        sourceWorkerManager?: {
          hasAvailableWorkers?: boolean
          execute: <T = unknown>(
            task: string,
            payload: unknown,
            options?: { timeoutMs?: number }
          ) => Promise<T>
        }
      }
    ).sourceWorkerManager

    if (
      normalizedAdditionalData.__fromSourceWorkerTransport !== true &&
      normalizedAdditionalData.__disableStreamTransport !== true &&
      swm?.hasAvailableWorkers
    ) {
      const route = resolveStreamTransportRoute(transportConfig, {
        track,
        protocol,
        additionalData: normalizedAdditionalData,
        capabilities: this.getSource(track.sourceName)?.streamCapabilities
      })

      if (route.transport === 'direct' && transportConfig?.enabled) {
        logger(
          'debug',
          'StreamTransport',
          `Direct stream for '${track.title}' (${track.sourceName}) [rule=${route.ruleName}, codec=${route.codec}, protocol=${protocol || 'unknown'}]`
        )
      }

      if (route.transport === 'worker') {
        const maxConcurrent =
          transportConfig?.limits?.maxConcurrentTransports ?? 0
        const onUnavailable =
          transportConfig?.fallback?.onWorkerUnavailable ?? 'direct'

        if (maxConcurrent > 0 && this.activeTransportCount >= maxConcurrent) {
          if (onUnavailable === 'error') {
            return {
              exception: {
                message: `StreamTransport concurrency limit reached (${maxConcurrent}).`
              }
            } as TrackStreamResult & {
              type?: string
              exception?: { message: string }
            }
          }
          logger(
            'warn',
            'StreamTransport',
            `Concurrency limit (${maxConcurrent}) reached for '${track.title}', falling back to direct stream.`
          )
        } else {
          const server = await this.getTransportServer(
            transportConfig?.limits?.maxGlobalReserveBytes,
            transportConfig?.fallback?.handshakeTimeoutMs
          )
          const playerId = String(
            normalizedAdditionalData.guildId ??
              normalizedAdditionalData.playerId ??
              track.identifier
          )
          const session = server.createStreamSession({
            playerId,
            watermarks: {
              lowWatermark: route.watermarks.lowWatermarkBytes,
              targetWatermark: route.watermarks.targetWatermarkBytes,
              highWatermark: route.watermarks.highWatermarkBytes
            }
          })
          const tokenCopy = Buffer.from(session.securityTokenBytes)
          session.securityTokenBytes.fill(0)

          this.activeTransportCount++
          session.stream.once('close', () => {
            this.activeTransportCount = Math.max(
              0,
              this.activeTransportCount - 1
            )
            void swm
              .execute(
                'cancelStreamTransport',
                { streamIdHex: session.streamIdHex },
                { timeoutMs: 3000 }
              )
              .catch(() => {})
          })

          const serializableExtra: Record<string, unknown> = {}
          for (const [key, value] of Object.entries(normalizedAdditionalData)) {
            if (typeof value !== 'function' && !(value instanceof AbortSignal))
              serializableExtra[key] = value
          }
          serializableExtra.__fromSourceWorkerTransport = true

          try {
            const workerRes = await swm.execute<{
              started: boolean
              type?: string
            }>(
              'startStreamTransport',
              {
                track,
                url,
                protocol,
                additionalData: serializableExtra,
                outputMode: route.output,
                transportSocketPath: session.socketPath,
                streamIdBytes: session.streamIdBytes,
                securityTokenBytes: tokenCopy,
                artificialDelayMs:
                  typeof normalizedAdditionalData.artificialDelayMs === 'number'
                    ? normalizedAdditionalData.artificialDelayMs
                    : undefined
              },
              { timeoutMs: 15000 }
            )
            tokenCopy.fill(0)
            logger(
              'debug',
              'StreamTransport',
              `Routed '${track.title}' (${track.sourceName}) via rule '${route.ruleName}' [output=${route.output}, profile=${route.bufferProfile}, streamId=${session.streamIdHex}]`
            )
            return {
              stream: session.stream,
              type: workerRes?.type || protocol
            } as TrackStreamResult & {
              type?: string
              exception?: { message: string }
            }
          } catch (err) {
            tokenCopy.fill(0)
            session.cancel()
            const errMsg = err instanceof Error ? err.message : String(err)
            if (onUnavailable === 'error') {
              return {
                exception: {
                  message: `Source Worker transport failed: ${errMsg}`
                }
              } as TrackStreamResult & {
                type?: string
                exception?: { message: string }
              }
            }
            logger(
              'warn',
              'StreamTransport',
              `Source Worker transport failed for '${track.title}' [streamId=${session.streamIdHex}], falling back to direct stream: ${errMsg}`
            )
          }
        }
      }
    }

    return this.withSourceLease(
      track.sourceName,
      async () => {
        const instance = this.getSource(track.sourceName)
        if (!instance?.loadStream) {
          throw new Error(
            `Source ${track.sourceName} not found or does not support loadStream`
          )
        }

        return (await instance.loadStream(
          track,
          url,
          protocol,
          normalizedAdditionalData
        )) as TrackStreamResult & {
          type?: string
          exception?: { message: string }
        }
      },
      true
    )
  }

  /**
   * Retrieves chapter metadata for a track.
   * @param track - Object containing the track metadata.
   * @returns A promise resolving to an array of chapters.
   * @public
   */
  public async getChapters(track: {
    info?: TrackInfo | TrackInfoExtended
  }): Promise<unknown[]> {
    const sourceName = track.info?.sourceName
    if (!sourceName) return []

    return this.withSourceLease(sourceName, async () => {
      const instance = this.getSource(sourceName)
      if (!instance?.getChapters || !track.info) return []
      return await instance.getChapters(track.info)
    })
  }

  /**
   * Returns a list of all unique source instances.
   * @returns Array of SourceInstance.
   * @public
   */
  public getAllSources(): SourceInstance[] {
    return Array.from(this.sources.values())
  }

  /**
   * Returns a specific source instance by its name.
   * @param name - The source identifier.
   * @returns The instance or null if not found.
   * @public
   */
  public getSource(name: string): SourceInstance | null {
    return (
      this.sources.get(this.canonicalName(name)) ??
      this.sourceMap.get(name) ??
      null
    )
  }

  /**
   * Returns the identifiers of all currently enabled sources.
   * @returns Array of source name strings.
   * @public
   */
  public getEnabledSourceNames(): string[] {
    const enabledNames: string[] = []
    const sources = this.nodelink.options.sources
    if (sources) {
      for (const sourceName in sources) {
        if (sources[sourceName as keyof SourcesRegistry]?.enabled) {
          enabledNames.push(sourceName)
        }
      }
    }
    return enabledNames
  }
}

/**
 * Entry in the prioritized pattern map used for URL-to-source routing.
 * @internal
 */
interface PatternEntry {
  /** Compiled regular expression for matching. */
  regex: RegExp
  /** Unique identifier of the source to route to. */
  sourceName: string
  /** Numeric priority used for sorting (higher values matched first). */
  priority: number
}

// Routing metadata extracted from the provider declarations for cold routing.

interface SourceDescriptor {
  aliases: string[]
  searchTerms: string[]
  recommendationTerms: string[]
  priority: number
  streamCapabilities?: SourceStreamCapabilities
  patterns: RegExp[]
}

const sourceCatalog: Readonly<Partial<Record<string, SourceDescriptor>>> = {
  amazonmusic: {
    aliases: [],
    searchTerms: ['amazonmusic', 'azsearch', 'amsearch'],
    recommendationTerms: [],
    priority: 100,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/music\.amazon\.[a-z.]+\/(?:.*\/)?(track|album|playlist|artist)s?\/([a-z0-9]+)(?:[/?#].*)?$/i,
      /^https?:\/\/(?:www\.)?amazon\.[a-z.]+\/(dp)\/([a-z0-9]+)(?:[/?#].*)?$/i
    ]
  },
  anghami: {
    aliases: [],
    searchTerms: ['agsearch'],
    recommendationTerms: [],
    priority: 80,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:play\.|www\.)?anghami\.com\/(?:song|album|playlist|artist)\/(\d+)/
    ]
  },
  applemusic: {
    aliases: [],
    searchTerms: ['amsearch'],
    recommendationTerms: [],
    priority: 95,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:www\.)?music\.apple\.com\/([a-z]{2})?\/?(album|playlist|artist|song)\/[^/]+\/([a-zA-Z0-9\-.]+)(?:\?i=(\d+))?/
    ]
  },
  audiomack: {
    aliases: [],
    searchTerms: ['admsearch', 'audiomack'],
    recommendationTerms: [],
    priority: 40,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3', 'm4a', 'mp4'],
      codecs: ['mpeg', 'aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?audiomack\.com\/[^/]+\/song\/[^/]+(?:\?.*)?$/i,
      /^https?:\/\/(?:www\.)?audiomack\.com\/[^/]+\/album\/[^/]+(?:\?.*)?$/i,
      /^https?:\/\/(?:www\.)?audiomack\.com\/[^/]+\/playlist\/[^/]+(?:\?.*)?$/i,
      /^https?:\/\/(?:www\.)?audiomack\.com\/[^/]+(?:\/)?(?:\?.*)?$/i,
      /^https?:\/\/(?:www\.)?audiomack\.com\/search(?:\?.*)?$/i
    ]
  },
  audius: {
    aliases: [],
    searchTerms: ['ausearch'],
    recommendationTerms: [],
    priority: 90,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [
      /^https?:\/\/(?:open\.)?audius\.co\/([^/]+)\/([^/?#]+)(?:\?.*)?$/i,
      /^https?:\/\/(?:open\.)?audius\.co\/([^/]+)\/playlist\/([^/?#]+)(?:\?.*)?$/i,
      /^https?:\/\/(?:open\.)?audius\.co\/([^/]+)\/album\/([^/?#]+)(?:\?.*)?$/i,
      /^https?:\/\/(?:open\.)?audius\.co\/([^/?#]+)(?:\?.*)?$/i
    ]
  },
  bandcamp: {
    aliases: [],
    searchTerms: ['bcsearch'],
    recommendationTerms: [],
    priority: 90,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [
      /^https?:\/\/([^/]+)\.bandcamp\.com\/(track|album)\/([^/?]+)/,
      /^https?:\/\/(?:www\.)?bandcamp\.com\/([^/?#]+)\/playlist\/([^/?#]+)/
    ]
  },
  bilibili: {
    aliases: [],
    searchTerms: ['bilisearch', 'bilibili'],
    recommendationTerms: [],
    priority: 100,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['https'],
      formats: ['mp4', 'm4a', 'mp3'],
      codecs: ['aac', 'mpeg']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?video\/(BV[a-zA-Z0-9]+|av\d+)/,
      /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?bangumi\/play\/(ep|ss)(\d+)/,
      /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?audio\/(au|am)(\d+)/,
      /^https?:\/\/live\.bilibili\.com\/(\d+)/,
      /^https?:\/\/space\.bilibili\.com\/(\d+)/,
      /^https?:\/\/(?:www\.)?b23\.tv\/.+/i,
      /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?video\/(\d+|BV[a-zA-Z0-9]+|av\d+)/,
      /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?play\/(\d+)(?:\/(\d+))?/,
      /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?space\/(\d+)/
    ]
  },
  bluesky: {
    aliases: [],
    searchTerms: ['bksearch'],
    recommendationTerms: [],
    priority: 0,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'https'],
      formats: ['mpegts', 'mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?(?:bsky\.app|main\.bsky\.dev)\/profile\/(?<handle>[\w.:%-]+)\/post\/(?<id>\w+)/,
      /^at:\/\/(?<handle>[\w.:%-]+)\/app\.bsky\.feed\.post\/(?<id>\w+)/
    ]
  },
  chzzk: {
    aliases: ['chzzk'],
    searchTerms: ['chsearch', 'chzzksearch'],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'https'],
      formats: ['aac', 'mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/chzzk\.naver\.com\/live\/([a-fA-F0-9]+)/i,
      /^https?:\/\/chzzk\.naver\.com\/video\/(\d+)/i,
      /^https?:\/\/chzzk\.naver\.com\/clips\/([\w-]+)/i,
      /^https?:\/\/chzzk\.naver\.com\/([a-fA-F0-9]{32})(?:[/?#]|$)/i
    ]
  },
  deezer: {
    aliases: [],
    searchTerms: ['dzsearch', 'dzisrc'],
    recommendationTerms: ['dzrec'],
    priority: 80,
    streamCapabilities: {
      encryptedStream: true,
      heavyByDefault: true,
      protocols: ['https'],
      formats: ['mp3', 'flac'],
      codecs: ['mpeg', 'flac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]+(?:-[a-z]+)?\/)?(track|album|playlist|artist)\/(\d+)(?:\?.*)?$/,
      /^https?:\/\/link\.deezer\.com\/s\/([a-zA-Z0-9]+)/
    ]
  },
  eternalbox: {
    aliases: [],
    searchTerms: ['eternalbox', 'ebox', 'jukebox'],
    recommendationTerms: [],
    priority: 60,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['m4a'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?(?:eternalboxmirror\.xyz|eternalbox\.floriegl\.tech|eternal\.floriegl\.tech|forever\.reheated\.org|jukebox\.justdavi\.dev|eternalbox\.dev)\/jukebox_go\.html\?id=([A-Za-z0-9]+)(?:[#&].*)?$/i,
      /^https?:\/\/(?:www\.)?(?:eternalboxmirror\.xyz|eternalbox\.floriegl\.tech|eternal\.floriegl\.tech|forever\.reheated\.org|jukebox\.justdavi\.dev|eternalbox\.dev)\/api\/analysis\/analyse\/([A-Za-z0-9]+)(?:[/?#].*)?$/i,
      /^https?:\/\/(?:www\.)?(?:eternalboxmirror\.xyz|eternalbox\.floriegl\.tech|eternal\.floriegl\.tech|forever\.reheated\.org|jukebox\.justdavi\.dev|eternalbox\.dev)\/api\/audio\/jukebox\/([A-Za-z0-9]+)(?:[/?#].*)?$/i,
      /^https?:\/\/(?:www\.)?(?:eternalboxmirror\.xyz|eternalbox\.floriegl\.tech|eternal\.floriegl\.tech|forever\.reheated\.org|jukebox\.justdavi\.dev|eternalbox\.dev)\/api\/audio\/jukebox\/([A-Za-z0-9]+)\/location(?:[/?#].*)?$/i
    ]
  },
  flowery: {
    aliases: [],
    searchTerms: ['ftts', 'flowery'],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [/^ftts:\/\//]
  },
  gaana: {
    aliases: [],
    searchTerms: ['gnsearch', 'gaanasearch'],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      encryptedStream: true,
      heavyByDefault: true,
      protocols: ['hls'],
      formats: ['mp4', 'mpegts'],
      codecs: ['aac']
    },
    patterns: [
      /^@?(?:https?:\/\/)?(?:(?:www|m)\.)?gaana\.com\/(?:[a-z]{2,10}\/)?(?<type>song|album|playlist|artist)\/(?<seokey>[\w-]+)\/?(?:[?#].*)?$/i
    ]
  },
  genius: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 100,
    streamCapabilities: {
      isMirror: true,
      protocols: ['http'],
      formats: ['arbitrary']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?genius\.com\/(?:(?:videos|a)\/)?(?!(?:videos|a)(?:[/?#]|$))([\w-]+)\/?(?:[?#].*)?$/
    ]
  },
  'google-tts': {
    aliases: [],
    searchTerms: ['gtts', 'speak', 'tts'],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: []
  },
  googledrive: {
    aliases: [],
    searchTerms: ['gdsearch'],
    recommendationTerms: [],
    priority: 90,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp4', 'mp3', 'flac', 'ogg', 'wav'],
      codecs: ['aac', 'mpeg', 'flac', 'vorbis', 'wav']
    },
    patterns: [
      /^https?:\/\/(?:docs|drive|drive\.usercontent)\.google\.com\/(?:(?:uc|open|download)\?.*?id=|file\/d\/)([a-zA-Z0-9_-]{28,})/,
      /^https?:\/\/video\.google\.com\/get_player\?.*?docid=([a-zA-Z0-9_-]{28,})/,
      /^https?:\/\/(?:docs|drive)\.google\.com\/drive\/folders\/([a-zA-Z0-9_-]{28,})/
    ]
  },
  http: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 10,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['arbitrary']
    },
    patterns: []
  },
  iheartradio: {
    aliases: [],
    searchTerms: ['ihsearch', 'iheartradio'],
    recommendationTerms: [],
    priority: 60,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['aac', 'mp3'],
      codecs: ['aac', 'mpeg']
    },
    patterns: [
      /https?:\/\/(?:www\.)?iheart\.com\/live\/(?:[a-zA-Z0-9-]+-)?(\d+)\/?$/
    ]
  },
  instagram: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      protocols: ['https', 'http'],
      formats: ['mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?instagram\.com\/reels\/audio\/(\d+)/,
      /^https?:\/\/(?:www\.)?instagram\.com\/(?:p|tv|share\/p)\/([\w-]+)/,
      /^https?:\/\/(?:www\.)?instagram\.com\/(?:reels?|share\/reel)\/([\w-]+)/
    ]
  },
  jiosaavn: {
    aliases: [],
    searchTerms: ['jssearch'],
    recommendationTerms: ['jsrec'],
    priority: 60,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?jiosaavn\.com\/(?:(?<type>album|featured|song|s\/playlist|artist)\/)(?:[^/]+\/)(?<id>[A-Za-z0-9_,-]+)/
    ]
  },
  kwai: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 60,
    streamCapabilities: {
      protocols: ['https', 'http'],
      formats: ['mp4'],
      codecs: ['aac']
    },
    patterns: [/^https?:\/\/(?:www\.)?kwai\.com\/(?:@[\w-]+\/)?video\/(\d+)/]
  },
  lastfm: {
    aliases: [],
    searchTerms: ['lfsearch', 'lastfm'],
    recommendationTerms: [],
    priority: 40,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?music(?:\/.*)?$/i,
      /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?tag\/[^/?#]+/i,
      /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?user\/[^/?#]+/i,
      /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?charts(?:\/.*)?$/i
    ]
  },
  lazypytts: {
    aliases: [],
    searchTerms: ['lazypytts', 'lazytts'],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['lazypytts'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [/^lazypytts:/i, /^lazytts:/i]
  },
  letrasmus: {
    aliases: [],
    searchTerms: ['lmsearch'],
    recommendationTerms: ['lmrec'],
    priority: 40,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:www\.)?letras\.(?:mus\.br|com)\/[a-z0-9-]+\/[^/]+\/?/i
    ]
  },
  local: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 20,
    streamCapabilities: { protocols: ['local'], formats: ['arbitrary'] },
    patterns: []
  },
  mixcloud: {
    aliases: [],
    searchTerms: ['mcsearch'],
    recommendationTerms: [],
    priority: 90,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'https'],
      formats: ['mpegts', 'm4a'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:(?:www|beta|m)\.)?mixcloud\.com\/(?<user>[^/]+)\/(?!stream|uploads|favorites|listens|playlists)(?<slug>[^/]+)\/?/i,
      /^https?:\/\/(?:(?:www|beta|m)\.)?mixcloud\.com\/(?<user>[^/]+)\/playlists\/(?<playlist>[^/]+)\/?/i,
      /^https?:\/\/(?:(?:www|beta|m)\.)?mixcloud\.com\/(?<id>[^/]+)\/(?<type>uploads|favorites|listens|stream)?\/?/i
    ]
  },
  monochrome: {
    aliases: [],
    searchTerms: ['mcsearch'],
    recommendationTerms: [],
    priority: 100,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['flac', 'm4a', 'mp4'],
      codecs: ['flac', 'aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?(?:monochrome\.(?:st|tf)|tracks\.monochrome\.st)\/(track|tracks|releases?|album|playlist|artist|video)\/([\w-]+)/i,
      /^https?:\/\/(?:www\.)?tidal\.com\/(?:browse\/)?(track|album|playlist|artist|video)\/([\w-]+)/i
    ]
  },
  netease: {
    aliases: [],
    searchTerms: ['ntsearch'],
    recommendationTerms: [],
    priority: 45,
    streamCapabilities: {
      protocols: ['https', 'http'],
      formats: ['flac', 'mp3'],
      codecs: ['flac', 'mpeg']
    },
    patterns: [
      /^https?:\/\/(?:(?:www|y)\.)?music\.163\.com\/(?:m\/)?(?:#\/)?song(?:\/|.*?[?&]id=)(\d+)/i,
      /^https?:\/\/(?:(?:www|y)\.)?music\.163\.com\/(?:m\/)?(?:#\/)?album(?:\/|.*?[?&]id=)(\d+)/i,
      /^https?:\/\/(?:(?:www|y)\.)?music\.163\.com\/(?:m\/)?(?:#\/)?playlist(?:\/|.*?[?&]id=)(\d+)/i,
      /^https?:\/\/(?:(?:www|y)\.)?music\.163\.com\/(?:m\/)?(?:#\/)?artist(?:\/|.*?[?&]id=)(\d+)/i
    ]
  },
  newgrounds: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?newgrounds\.com\/audio\/listen\/(\d+)(?:[/?#]|$)/i
    ]
  },
  nicovideo: {
    aliases: [],
    searchTerms: ['ncsearch', 'nicovideo'],
    recommendationTerms: [],
    priority: 75,
    streamCapabilities: {
      encryptedStream: true,
      heavyByDefault: true,
      protocols: ['hls'],
      formats: ['mpegts', 'aac'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?nicovideo\.jp\/watch\/(\w+)/,
      /^https?:\/\/nico\.ms\/(\w+)/
    ]
  },
  pandora: {
    aliases: [],
    searchTerms: ['pdsearch'],
    recommendationTerms: [],
    priority: 80,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp4', 'm4a', 'mp3'],
      codecs: ['aac', 'mpeg']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?pandora\.com\/(?:playlist|station|podcast|artist)\/.+/
    ]
  },
  pinterest: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 100,
    streamCapabilities: {
      protocols: ['https', 'hls'],
      formats: ['mp4', 'm3u8'],
      codecs: ['aac']
    },
    patterns: [
      /https?:\/\/(?:[^/]+\.)?pinterest\.(?:com|fr|de|ch|jp|cl|ca|it|co\.uk|nz|ru|com\.au|at|pt|co\.kr|es|com\.mx|dk|ph|th|com\.uy|co|nl|info|kr|ie|vn|com\.vn|ec|mx|in|pe|co\.at|hu|co\.in|co\.nz|id|com\.ec|com\.py|tw|be|uk|com\.bo|com\.pe)\/pin\/(?:[\w-]+--)?(\d+)/i
    ]
  },
  pipertts: {
    aliases: [],
    searchTerms: ['pipertts'],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['https', 'http'],
      formats: ['wav'],
      codecs: ['wav']
    },
    patterns: [/^pipertts:/]
  },
  qobuz: {
    aliases: [],
    searchTerms: ['qbsearch', 'qbisrc'],
    recommendationTerms: ['qbrec'],
    priority: 90,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['flac', 'mp3'],
      codecs: ['flac', 'mpeg']
    },
    patterns: [
      /^https?:\/\/(?:www\.|play\.|open\.)?qobuz\.com\/(?:(?:[a-z]{2}-[a-z]{2}\/)?(track|album|playlist|artist)\/(?:.+?\/)?([a-zA-Z0-9]+)|(playlist)\/(\d+))/
    ]
  },
  qqmusic: {
    aliases: ['qqmusic', 'qq'],
    searchTerms: ['qqsearch'],
    recommendationTerms: [],
    priority: 65,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['m4a', 'flac', 'mp3'],
      codecs: ['aac', 'flac', 'mpeg']
    },
    patterns: [
      /^https?:\/\/(?:y|i)\.qq\.com\/(?:n\/ryqq\/songDetail|n\/yqq\/song)\/([0-9a-zA-Z]+)(?:\.html|\?|$)/i,
      /^https?:\/\/(?:i\.)?y\.qq\.com\/v8\/playsong\.html\?.*?\bsongmid=([0-9a-zA-Z]+)/i,
      /^https?:\/\/y\.qq\.com\/(?:n\/ryqq\/albumDetail|n\/yqq\/album)\/([0-9a-zA-Z]+)(?:\.html|\?|$)/i,
      /^https?:\/\/y\.qq\.com\/(?:n\/ryqq\/playlist|n\/yqq\/playlist)\/(\d+)(?:\.html|\?|$)/i,
      /^https?:\/\/y\.qq\.com\/n\/ryqq\/toplist\/(\d+)(?:\.html|\?|$)/i,
      /^https?:\/\/y\.qq\.com\/n\/ryqq\/singer\/([0-9a-zA-Z]+)(?:\.html|\?|$)/i
    ]
  },
  reddit: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 65,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls'],
      formats: ['fmp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:(?:www|old|new|embed)\.)?(?:reddit|redditmedia)\.com\/(?:(?:r|user)\/[^/]+\/)?comments\/[^/?#&]+/i,
      /^https?:\/\/(?:(?:www|old|new)\.)?reddit\.com\/video\/[^/?#&]+/i,
      /^https?:\/\/(?:(?:www|old|new)\.)?reddit\.com\/r\/[^/]+\/s\/[^/?#&]+/i,
      /^https?:\/\/v\.redd\.it\/[^/?#&]+/i
    ]
  },
  rss: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 50,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['mp3', 'm4a', 'ogg'],
      codecs: ['mpeg', 'aac', 'vorbis']
    },
    patterns: [
      /https?:\/\/.+(\.rss|\.rrs)(\?.*)?$/i,
      /https?:\/\/.+\/podcast\/rss(\?.*)?$/i
    ]
  },
  shazam: {
    aliases: [],
    searchTerms: ['shsearch', 'szsearch'],
    recommendationTerms: [],
    priority: 90,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:www\.)?shazam\.com\/(?:song|track)\/\d+(?:\/[^/?#]+)?\/?(?:[?#].*)?$/i
    ]
  },
  songlink: {
    aliases: [],
    searchTerms: ['slsearch'],
    recommendationTerms: [],
    priority: 95,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^https?:\/\/(?:www\.)?(song\.link|album\.link|artist\.link|pods\.link|odesli\.co)\/.+/i
    ]
  },
  soundcloud: {
    aliases: [],
    searchTerms: ['scsearch'],
    recommendationTerms: [],
    priority: 85,
    streamCapabilities: {
      encryptedStream: false,
      isMirror: false,
      heavyByDefault: false,
      protocols: ['hls', 'https', 'http'],
      formats: ['mp3', 'm4a', 'aac_hls', 'opus'],
      codecs: ['mpeg', 'aac', 'opus']
    },
    patterns: [
      /^https?:\/\/(?:www\.|m\.)?soundcloud\.com\/[^/\s]+\/(?:sets\/)?[^/\s?]+(?:\/[^/\s?]+)?(\?.*)?$/,
      /^https?:\/\/(?:www\.|m\.)?soundcloud\.com\/[a-zA-Z0-9-_]+(?:\/(?:tracks|popular-tracks))?\/?(?:\?.*)?$/,
      /^https?:\/\/(?:www\.)?soundcloud\.com\/search(?:\/(sounds|people|albums|sets))?(?:\?|$)/,
      /^https?:\/\/(?:www\.)?on\.soundcloud\.com\/[A-Za-z0-9]+\/?(?:\?.*)?$/,
      /^https?:\/\/(?:w|player|p)\.soundcloud\.com\/(?:player(?:\.swf)?\/?|\?)\??.*url=.+/,
      /^https?:\/\/api(?:-v2)?\.soundcloud\.com\/(?:tracks|playlists)\/[0-9]+/
    ]
  },
  spotify: {
    aliases: [],
    searchTerms: ['spsearch', 'spsuggest'],
    recommendationTerms: ['sprec', 'spsimilar'],
    priority: 95,
    streamCapabilities: { isMirror: true },
    patterns: [
      /^(?:https?:\/\/(?:open\.)?spotify\.com\/(?:(?:intl-[a-zA-Z0-9_-]+|embed)\/)*(?:user\/[^/?#]+\/)?|spotify:(?:user:[^:]+:)?)(track|album|playlist|artist|episode|show|audiobook|chapter|details|all|colors?|similar|collection)(?:\/|:)([a-zA-Z0-9_-]+)/,
      /^(?:https?:\/\/(?:open\.)?spotify\.com\/(?:intl-[a-zA-Z0-9_-]+\/)?local\/|spotify:local:)[^?#]+/,
      /^https?:\/\/(?:spotify\.link|spotify\.app\.link)\/[a-zA-Z0-9]+/
    ]
  },
  telegram: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 80,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:t\.me|telegram\.me|telegram\.dog)\/([^/?#]+)\/(\d+)(?:\/|[?#].*)?$/i
    ]
  },
  tidal: {
    aliases: [],
    searchTerms: ['tdsearch'],
    recommendationTerms: ['tdrec'],
    priority: 90,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['flac', 'm4a', 'mp4'],
      codecs: ['flac', 'aac']
    },
    patterns: [
      /^https?:\/\/(?:(?:listen|www)\.)?tidal\.com\/(?:browse\/)?(?<type>album|track|playlist|mix|artist)\/(?<id>[a-zA-Z0-9-]+)(?:\/[a-zA-Z0-9/_-]*)?(?:\?.*)?$/
    ]
  },
  tiktok: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 60,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?tiktok\.com\/@[\w.-]+\/video\/(\d+)/i,
      /^https?:\/\/(?:www\.)?tiktok\.com\/t\/([\w-]+)/i,
      /^https?:\/\/(?:www\.)?vm\.tiktok\.com\/([\w-]+)/i,
      /^https?:\/\/(?:www\.)?vt\.tiktok\.com\/([\w-]+)/i,
      /^https?:\/\/(?:www\.)?m\.tiktok\.com\/([\w-]+)/i
    ]
  },
  tumblr: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 60,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3', 'mp4'],
      codecs: ['mpeg', 'aac']
    },
    patterns: [
      /^https?:\/\/([^/?#&]+)\.tumblr\.com\/(?:post|video|([a-zA-Z\d-]+))\/(\d+)(?:\/|[?#].*)?$/i,
      /^https?:\/\/(?:www\.)?tumblr\.com\/([^/?#&]+)\/(\d+)(?:\/|[?#].*)?$/i
    ]
  },
  twitch: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'https'],
      formats: ['mpegts', 'mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/clips\.twitch\.tv\/([\w%-_]+)/i,
      /^https?:\/\/(?:www\.|go\.|m\.)?twitch\.tv\/(?:[\w_]+\/clip\/([\w%-_]+)|videos\/(\d+)|([\w_]+))/i
    ]
  },
  twitter: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'https'],
      formats: ['m3u8', 'mp4'],
      codecs: ['aac']
    },
    patterns: [
      /https?:\/\/(?:(?:www|m(?:obile)?)\.)?(?:twitter|x)\.com\/(?:[^/]+)\/status\/(\d+)/i
    ]
  },
  vimeo: {
    aliases: [],
    searchTerms: [],
    recommendationTerms: [],
    priority: 70,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['hls', 'segmented', 'https'],
      formats: ['mpegts', 'mp4'],
      codecs: ['aac']
    },
    patterns: [
      /^https?:\/\/(?:www\.)?vimeo\.com\/(\d+)(?:|[/?#])/i,
      /^https?:\/\/player\.vimeo\.com\/video\/(\d+)(?:|[/?#])/i,
      /^https?:\/\/(?:www\.)?vimeo\.com\/channels\/[^/]+\/(\d+)(?:|[/?#])/i,
      /^https?:\/\/(?:www\.)?vimeo\.com\/groups\/[^/]+\/videos\/(\d+)(?:|[/?#])/i,
      /^https?:\/\/(?:www\.)?vimeo\.com\/album\/\d+\/video\/(\d+)(?:|[/?#])/i,
      /^https?:\/\/(?:www\.)?vimeo\.com\/showcase\/\d+\/video\/(\d+)(?:|[/?#])/i
    ]
  },
  vkmusic: {
    aliases: [],
    searchTerms: ['vksearch'],
    recommendationTerms: ['vkrec'],
    priority: 80,
    streamCapabilities: {
      protocols: ['hls', 'https'],
      formats: ['mpegts', 'mp3'],
      codecs: ['aac', 'mpeg']
    },
    patterns: [
      /^(?:https?:\/\/)?(?:www\.|m\.)?vk\.(?:com|ru)\/.*?[?&]z=audio_playlist(?<owner>-?\d+)_(?<id>\d+)(?:(?:%2F|_|\/|(?:\?|&)access_hash=)(?<hash>[a-z0-9]+))?/i,
      /^(?:https?:\/\/)?(?:www\.|m\.)?vk\.(?:com|ru)\/(?:music\/(?:playlist|album)\/)(?<owner>-?\d+)_(?<id>\d+)(?:(?:%2F|_|\/|(?:\?|&)access_hash=)(?<hash>[a-z0-9]+))?/i,
      /^(?:https?:\/\/)?(?:www\.|m\.)?vk\.(?:com|ru)\/audio(?<owner>-?\d+)_(?<id>\d+)(?:(?:%2F|_|\/)(?<hash>[a-z0-9]+))?/i,
      /^(?:https?:\/\/)?(?:www\.|m\.)?vk\.(?:com|ru)\/artist\/(?<id>[^/?#\s&]+)/i,
      /^(?:https?:\/\/)?(?:www\.|m\.)?vk\.(?:com|ru)\/audios(?<id>-?\d+)/i
    ]
  },
  yandexmusic: {
    aliases: [],
    searchTerms: ['ymsearch'],
    recommendationTerms: ['ymrec'],
    priority: 85,
    streamCapabilities: {
      protocols: ['https'],
      formats: ['mp3', 'flac'],
      codecs: ['mpeg', 'flac']
    },
    patterns: [
      /^(?:https?:\/\/)?music\.yandex\.(?<domain>ru|com|kz|by)\/(?<type1>artist|album|track)\/(?<id1>\d+)(?:\/(?<type2>track)\/(?<id2>\d+))?\/?(?:[?#].*)?$/i,
      /^(?:https?:\/\/)?music\.yandex\.(?<domain>ru|com|kz|by)\/users\/(?<user>[0-9A-Za-z@.-]+)\/playlists\/(?<id>\d+)\/?(?:[?#].*)?$/i,
      /^(?:https?:\/\/)?music\.yandex\.(?<domain>ru|com|kz|by)\/playlists\/(?<uuid>[0-9A-Za-z.-]+)\/?(?:[?#].*)?$/i
    ]
  },
  youtube: {
    aliases: ['ytmusic'],
    searchTerms: ['ytsearch', 'ytmsearch'],
    recommendationTerms: ['ytrec'],
    priority: 100,
    streamCapabilities: {
      heavyByDefault: true,
      protocols: ['sabr', 'hls', 'http', 'https'],
      formats: ['mp4', 'webm', 'mpegts'],
      codecs: ['aac', 'opus']
    },
    patterns: [
      /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=[\w-]+(?:&list=[\w-]+)?|playlist\?(?:[^#]*&)?list=[\w-]+|live\/[\w-]+|results\?(?:[^#]*&)?(?:search_query|q)=[^&#]+|browse\/[\w-]+)|youtu\.be\/[\w-]+)/,
      /^https?:\/\/(?:www\.|m\.)?youtube\.com\/shorts\/[\w-]+/,
      /^https?:\/\/music\.youtube\.com\/(?:watch\?(?:[^#]*&)?v=[\w-]+(?:&list=[\w-]+)?|playlist\?(?:[^#]*&)?list=[\w-]+|search\?(?:[^#]*&)?(?:q|search_query)=[^&#]+|browse\/[\w-]+)/
    ]
  },
  zingmp3: {
    aliases: ['zingmp3', 'zing'],
    searchTerms: ['zmsearch', 'zingsearch'],
    recommendationTerms: [],
    priority: 65,
    streamCapabilities: {
      protocols: ['http', 'https'],
      formats: ['mp3'],
      codecs: ['mpeg']
    },
    patterns: [
      /^https?:\/\/(?:mp3\.zing|zingmp3)\.vn\/(bai-hat|video-clip|embed)\/[^/?#]+\/(\w+)(?:\.html|\?|$)/i,
      /^https?:\/\/(?:mp3\.zing|zingmp3)\.vn\/(album|playlist)\/[^/?#]+\/(\w+)(?:\.html|\?|$)/i
    ]
  }
}
