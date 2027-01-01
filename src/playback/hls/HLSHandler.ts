import type { Readable } from 'node:stream'
import { PassThrough } from 'node:stream'
import type {
  HLSFetchStrategy,
  HLSHandlerOptions,
  HLSMediaPlaylist,
  HLSPlaylist,
  HLSSegment,
  HLSSegmentFetchResult,
  HLSVariant
} from '../../typings/playback/hls.types.ts'
import { http1makeRequest, logger } from '../../utils.ts'
import { parse as parsePlaylist } from './PlaylistParser.ts'
import SegmentFetcher from './SegmentFetcher.ts'

const MAX_HISTORY = 200
const MAX_GAP = 30
const MASTER_REFRESH_INTERVAL = 3
const LIVE_PRE_ROLL_SEGMENTS = 12
const STUCK_THRESHOLD = 10

/**
 * Handler for HLS (HTTP Live Streaming) playback.
 * Extends PassThrough to provide a unified stream of audio data.
 *
 * @public
 */
export default class HLSHandler extends PassThrough {
  private readonly masterUrl: string
  private readonly selectVariant: HLSHandlerOptions['selectVariant']
  private currentUrl: string
  private readonly headers: Record<string, string>
  private readonly localAddress: string | null
  private readonly proxy: {
    url: string
    username?: string
    password?: string
  } | null
  private readonly onResolveUrl:
    | ((url: string) => Promise<string | null>)
    | null
  private readonly strategy: HLSFetchStrategy
  private startTime: number
  private readonly fetcher: SegmentFetcher
  private readonly requests = new AbortController()
  private readonly processedSegments: Set<string | number>
  private readonly processedOrder: Array<string | number>
  private segmentQueue: HLSSegment[]
  private readonly maxParallelFetches: number
  private isFetching: boolean
  private stop: boolean
  private lastMapUri: string | null
  private isLive: boolean
  private playlistTimer: NodeJS.Timeout | null
  private readonly activeSegmentStreams = new Set<Readable>()
  private lastMediaSequence: number
  private highestSequence: number
  private stuckCount: number
  private preRolled: boolean
  private hasMedia = false
  private justResynced: boolean
  private masterRefreshCounter: number

  /**
   * Creates a new HLSHandler.
   *
   * @param url - The master playlist URL.
   * @param options - Configuration options for the handler.
   */
  constructor(url: string, options: HLSHandlerOptions = {}) {
    super({ highWaterMark: options.highWaterMark ?? 256 * 1024 })

    this.masterUrl = url
    this.selectVariant = options.selectVariant
    this.currentUrl = url
    this.headers = options.headers ?? {}
    this.localAddress = options.localAddress ?? null
    this.proxy = options.network?.proxy ?? options.proxy ?? null
    this.onResolveUrl = options.onResolveUrl ?? null
    this.strategy =
      options.strategy ??
      (options.type?.includes('fmp4') ? 'segmented' : 'streaming')
    this.startTime = (options.startTime ?? 0) / 1000

    this.fetcher = new SegmentFetcher(
      {
        headers: this.headers,
        localAddress: this.localAddress,
        proxy: this.proxy ?? undefined,
        onResolveUrl: this.onResolveUrl ?? undefined
      },
      this.requests.signal
    )

    this.processedSegments = new Set<string | number>()
    this.processedOrder = []
    this.segmentQueue = []
    this.maxParallelFetches =
      this.strategy === 'segmented' ? 3 : this.strategy === 'streaming' ? 2 : 1
    this.isFetching = false
    this.stop = false
    this.lastMapUri = null
    this.isLive = false
    this.playlistTimer = null
    this.lastMediaSequence = -1
    this.highestSequence = -1
    this.stuckCount = 0
    this.preRolled = false
    this.justResynced = false
    this.masterRefreshCounter = 0

    this.on('error', (err: Error) => {
      this.destroy(err)
    })

    this._start().catch((err: Error) => {
      logger('error', 'HLSHandler', `Failed to start: ${err.message}`)
      this.destroy(err)
    })
  }

  /** @internal */
  private async _start(): Promise<void> {
    await this._playlistLoop()
  }

  /**
   * Destroys the handler and cleans up all resources.
   *
   * @param err - Optional error that caused the destruction.
   * @returns This instance.
   */
  override destroy(err?: Error | null): this {
    if (this.stop) return this

    this.stop = true
    this.requests.abort()

    if (this.playlistTimer) {
      clearTimeout(this.playlistTimer)
      this.playlistTimer = null
    }

    for (const stream of this.activeSegmentStreams.values()) {
      stream.destroy()
    }
    this.activeSegmentStreams.clear()

    this.segmentQueue = []
    this.processedSegments.clear()
    this.processedOrder.length = 0
    this.lastMediaSequence = -1
    this.highestSequence = -1

    if (!this.destroyed) {
      super.destroy(err ?? undefined)
    }

    return this
  }

  /** @internal */
  private _rememberSegment(key: string | number): boolean {
    if (this.processedSegments.has(key)) return false

    this.processedSegments.add(key)
    this.processedOrder.push(key)

    if (this.processedOrder.length > MAX_HISTORY) {
      const oldest = this.processedOrder.shift()
      if (oldest !== undefined) {
        this.processedSegments.delete(oldest)
      }
    }

    return true
  }

  /** @internal */
  private async _playlistLoop(): Promise<void> {
    if (this.stop) return

    try {
      const response = await http1makeRequest(this.currentUrl, {
        headers: this.headers,
        method: 'GET',
        localAddress: this.localAddress ?? undefined,
        proxy: this.proxy ?? undefined,
        signal: this.requests.signal
      })

      const { body: playlistContent, error, statusCode } = response
      if (this.stop) return

      if (error || statusCode !== 200) {
        if (statusCode === 403 || statusCode === 410) {
          if (this.currentUrl !== this.masterUrl) {
            this.currentUrl = this.masterUrl
            this.justResynced = true
            setImmediate(() => this._playlistLoop())
            return
          }
        }
        throw new Error(`Playlist fetch failed: ${statusCode}`)
      }

      let parsed: HLSPlaylist
      try {
        parsed = parsePlaylist(playlistContent as string, this.currentUrl, {
          maxLiveSegments: 32
        })
      } catch (e) {
        if (this.currentUrl !== this.masterUrl) {
          this.currentUrl = this.masterUrl
          this.justResynced = true
          setImmediate(() => this._playlistLoop())
          return
        }
        throw e
      }

      if (parsed.isMaster) {
        await this._handleMasterPlaylist(parsed)
        return
      }

      await this._handleMediaPlaylist(parsed, playlistContent as string)
    } catch (err) {
      if (this.stop) return
      const error = err as Error
      if (!this.isLive) {
        this.destroy(error)
        return
      }
      logger(
        'warn',
        'HLSHandler',
        `Playlist error (retrying): ${error.message}`
      )
      this.playlistTimer = setTimeout(() => this._playlistLoop(), 3000)
      this.playlistTimer.unref?.()
    }
  }

  /** @internal */
  private async _handleMasterPlaylist(parsed: HLSPlaylist): Promise<void> {
    if (!parsed.isMaster) return
    const sortedVariants = parsed.variants.sort(
      (a: HLSVariant, b: HLSVariant) => b.bandwidth - a.bandwidth
    )

    const bestVariant =
      this.selectVariant?.(parsed) ??
      sortedVariants.find(
        (v: HLSVariant) =>
          (v.codecs?.includes('mp4a') || v.codecs?.includes('opus')) &&
          !v.codecs?.includes('avc1')
      ) ??
      sortedVariants.find(
        (v: HLSVariant) =>
          v.codecs?.includes('mp4a') || v.codecs?.includes('opus')
      ) ??
      sortedVariants[0]

    if (!bestVariant) {
      throw new Error('No suitable variant found in master playlist')
    }

    logger(
      'debug',
      'HLSHandler',
      `Selected variant bandwidth: ${bestVariant.bandwidth}, codecs: ${bestVariant.codecs}`
    )

    const renditions =
      bestVariant.audio && parsed.audioGroups[bestVariant.audio]
    if (renditions) {
      const group = renditions.filter((r) => r.uri)
      const audioRendition =
        group.find((r) => r.default === 'YES') ??
        group.find((r) => r.autoselect === 'YES') ??
        group[0]

      if (audioRendition?.uri) {
        this.currentUrl = audioRendition.uri
        setImmediate(() => this._playlistLoop())
        return
      }
    }

    this.currentUrl = bestVariant.url
    setImmediate(() => this._playlistLoop())
  }

  /** @internal */
  private async _handleMediaPlaylist(
    parsed: HLSMediaPlaylist,
    playlistContent: string
  ): Promise<void> {
    this.isLive = parsed.isLive

    logger(
      'debug',
      'HLSHandler',
      `Processing playlist. Live: ${this.isLive}, Segments: ${parsed.segments.length}, startTime: ${this.startTime}s`
    )

    if (
      this.startTime > 0 &&
      !this.isLive &&
      this.processedSegments.size === 0
    ) {
      this._handleStartTime(parsed)
    }

    if (
      this.lastMediaSequence !== -1 &&
      (parsed.mediaSequence < this.lastMediaSequence ||
        parsed.mediaSequence > this.lastMediaSequence + MAX_GAP)
    ) {
      if (this.isLive) {
        logger(
          'warn',
          'HLSHandler',
          `Playlist sequence discontinuity (${this.lastMediaSequence} -> ${parsed.mediaSequence}). Resetting to live edge.`
        )
        this.segmentQueue = []
        this.processedSegments.clear()
        this.processedOrder.length = 0
        this.highestSequence = -1
        this.preRolled = false
        this.justResynced = true
      }
    }
    this.lastMediaSequence = parsed.mediaSequence

    if (this.isLive && ++this.masterRefreshCounter >= MASTER_REFRESH_INTERVAL) {
      this.masterRefreshCounter = 0
      this.currentUrl = this.masterUrl
      setImmediate(() => this._playlistLoop())
      return
    }

    this._handleLivePreRoll(parsed)

    const newSegments = parsed.segments.filter((s: HLSSegment) => {
      if (s.sequence !== -1 && s.sequence <= this.highestSequence) return false
      const key = s.sequence !== -1 ? s.sequence : s.url
      return !this.processedSegments.has(key)
    })

    if (newSegments.length > 0) {
      this.stuckCount = 0
      for (const segment of newSegments) {
        /* INFO: Leave deferred live sequences eligible for the next poll. */
        if (this.isLive && this.segmentQueue.length >= LIVE_PRE_ROLL_SEGMENTS)
          break
        if (segment.discontinuity && this.isLive) {
          logger(
            'debug',
            'HLSHandler',
            'Discontinuity detected in segment. Clearing queue and re-syncing.'
          )
          this.segmentQueue = []
          this.processedSegments.clear()
          this.processedOrder.length = 0
          this.highestSequence = -1
          this.preRolled = false
          this.justResynced = true
          setImmediate(() => this._playlistLoop())
          return
        }

        /* INFO: A URL slice can otherwise retain the entire DVR playlist. */
        if (this.isLive) segment.url = Buffer.from(segment.url).toString()
        const key = segment.sequence !== -1 ? segment.sequence : segment.url
        this._rememberSegment(key)
        this.segmentQueue.push(segment)
        if (
          segment.sequence !== -1 &&
          segment.sequence > this.highestSequence
        ) {
          this.highestSequence = segment.sequence
        }
      }
    } else if (this.isLive) {
      if (++this.stuckCount >= STUCK_THRESHOLD) {
        logger(
          'warn',
          'HLSHandler',
          'No new segments for 10 reloads. Refreshing master playlist.'
        )
        this.stuckCount = 0
        this.currentUrl = this.masterUrl
        this.justResynced = true
        setImmediate(() => this._playlistLoop())
        return
      }
    }

    if (this.segmentQueue.length > 0 && !this.isFetching) {
      this._fetchSegments().catch((err: Error) => {
        logger('error', 'HLSHandler', `Segment fetch error: ${err.message}`)
      })
    }

    if (
      !this.isLive &&
      this.segmentQueue.length === 0 &&
      !this.isFetching &&
      !this.stop &&
      !this.destroyed
    ) {
      /* INFO: Seeking to the end can leave no segments to fetch. */
      this.end()
      return
    }

    if (this.isLive && !playlistContent.includes('#EXT-X-ENDLIST')) {
      this._scheduleNextTick(parsed.targetDuration)
    }
  }

  /** @internal */
  private _handleStartTime(parsed: HLSMediaPlaylist): void {
    let elapsed = 0
    let skippedCount = 0

    for (const seg of parsed.segments) {
      if (elapsed + seg.duration <= this.startTime) {
        elapsed += seg.duration
        const key = seg.sequence !== -1 ? seg.sequence : seg.url
        this.processedSegments.add(key)
        this.processedOrder.push(key)
        if (seg.sequence !== -1 && seg.sequence > this.highestSequence) {
          this.highestSequence = seg.sequence
        }
        skippedCount++
      } else {
        break
      }
    }

    logger(
      'debug',
      'HLSHandler',
      `Skipped ${skippedCount} segments. New elapsed: ${elapsed}s, Target: ${this.startTime}s`
    )
    this.startTime = 0
  }

  /** @internal */
  private _handleLivePreRoll(parsed: HLSMediaPlaylist): void {
    const isFirstLoad = this.processedSegments.size === 0

    if (this.isLive && (isFirstLoad || this.justResynced)) {
      if (this.justResynced) {
        this.processedSegments.clear()
        this.processedOrder.length = 0
        this.highestSequence = -1
      }

      const startIdx = Math.max(
        0,
        parsed.segments.length - LIVE_PRE_ROLL_SEGMENTS
      )
      /* INFO: The parser numbers segments consecutively from MEDIA-SEQUENCE. */
      const skipped = parsed.segments[startIdx - 1]
      if (skipped) this.highestSequence = skipped.sequence
      this.justResynced = false
    } else {
      this.justResynced = false
    }
  }

  /** @internal */
  private async _fetchWithRetry(
    segment: HLSSegment,
    attempt = 1
  ): Promise<HLSSegmentFetchResult | null> {
    try {
      if (this.strategy === 'segmented') {
        const data = (await this.fetcher.fetchSegment(segment, {
          stream: false
        })) as Buffer
        return { segment, data }
      }
      const stream = (await this.fetcher.fetchSegment(segment, {
        stream: true
      })) as Readable
      if (this.stop) {
        stream.destroy()
        return null
      }
      /* INFO: Prefetched responses also need cancellation before their turn. */
      this.activeSegmentStreams.add(stream)
      return { segment, stream }
    } catch (err) {
      const error = err as Error & { code?: string }
      if (this.stop) return null

      const isRecoverable =
        error.message === 'aborted' ||
        error.code === 'ECONNRESET' ||
        error.code === 'ETIMEDOUT'

      if (isRecoverable && attempt <= 3) {
        const delay = 2 ** attempt * 500
        logger(
          'warn',
          'HLSHandler',
          `Segment fetch failed (attempt ${attempt}/3): ${error.message}. Retrying in ${delay}ms...`
        )
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        return this._fetchWithRetry(segment, attempt + 1)
      }

      logger(
        'error',
        'HLSHandler',
        `Segment fetch permanently failed ${segment.sequence}: ${error.message}`
      )
      return null
    }
  }

  /** @internal */
  private async _waitForDrain(): Promise<void> {
    if (this.destroyed || this.stop) return

    return new Promise((resolve) => {
      const cleanup = (): void => {
        this.removeListener('drain', onDrain)
        this.removeListener('close', onFinish)
        this.removeListener('error', onFinish)
        resolve()
      }

      const onDrain = (): void => cleanup()
      const onFinish = (): void => cleanup()

      this.once('drain', onDrain)
      this.once('close', onFinish)
      this.once('error', onFinish)
    })
  }

  /** @internal */
  private async _fetchSegments(): Promise<void> {
    if (this.isFetching || this.stop) return

    this.isFetching = true

    const fetchPool = new Map<
      string | number,
      Promise<HLSSegmentFetchResult | null>
    >()

    const fillPool = (): void => {
      while (
        fetchPool.size < this.maxParallelFetches &&
        this.segmentQueue.length > 0
      ) {
        const seg = this.segmentQueue.shift() as HLSSegment
        const key = seg.sequence !== -1 ? seg.sequence : seg.url
        fetchPool.set(key, this._fetchWithRetry(seg))
      }
    }

    while ((this.segmentQueue.length > 0 || fetchPool.size > 0) && !this.stop) {
      fillPool()

      if (
        this.isLive &&
        fetchPool.size === 0 &&
        this.segmentQueue.length === 0 &&
        !this.preRolled
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 500))
        if (this.segmentQueue.length === 0 && fetchPool.size === 0) break
        continue
      }

      if (fetchPool.size === 0) break

      const nextEntry = fetchPool.entries().next()
      if (!nextEntry.value) continue

      const [key, promise] = nextEntry.value as [
        string | number,
        Promise<HLSSegmentFetchResult | null>
      ]
      fetchPool.delete(key)

      const current = await promise
      if (this.stop) {
        current?.stream?.destroy()
        break
      }
      if (!current) {
        logger('warn', 'HLSHandler', `Skipping failed segment: ${key}`)
        continue
      }

      this.preRolled = true

      try {
        const { segment, data, stream } = current

        /* INFO: Playback opens on the first bytes, so a map must have media to follow it. */
        let needsMap = segment.map && segment.map.uri !== this.lastMapUri
        if (this.strategy === 'segmented') {
          if (!this.stop && data?.length) {
            if (needsMap) {
              await this._writeMap(segment)
              if (this.stop) break
            }
            this.hasMedia = true
            if (!this.write(data)) await this._waitForDrain()
          }
        } else if (stream) {
          for await (const chunk of stream) {
            if (this.stop) break
            if (!chunk.length) continue
            if (needsMap) {
              await this._writeMap(segment)
              if (this.stop) break
              needsMap = false
            }
            this.hasMedia = true
            if (!this.write(chunk as Buffer)) await this._waitForDrain()
          }
        }
      } catch (err) {
        if (this.stop) break
        const error = err as Error
        logger(
          'error',
          'HLSHandler',
          `Segment processing error: ${error.message}`
        )
      } finally {
        if (current.stream) {
          this.activeSegmentStreams.delete(current.stream)
          current.stream.destroy()
        }
      }
    }

    this.isFetching = false

    if (
      !this.isLive &&
      this.segmentQueue.length === 0 &&
      fetchPool.size === 0 &&
      !this.stop &&
      !this.destroyed
    ) {
      if (!this.hasMedia) {
        this.destroy(new Error('HLS playlist ended without media data'))
        return
      }
      this.end()
    }
  }

  private async _writeMap(segment: HLSSegment): Promise<void> {
    const key = segment.key?.iv ? segment.key : null
    const data = await this.fetcher.fetchMap(segment.map, key)
    if (!data || this.stop) return
    if (!this.write(data)) await this._waitForDrain()
    this.lastMapUri = segment.map?.uri ?? null
  }

  /** @internal */
  private _scheduleNextTick(targetDuration: number): void {
    if (this.stop) return

    const delay = Math.max(0.5, targetDuration / 2) * 1000
    this.playlistTimer = setTimeout(() => this._playlistLoop(), delay)
    this.playlistTimer.unref?.()
  }
}

/**
 * Events emitted by the HLSHandler.
 *
 * @public
 */
export interface HLSHandlerEvents {
  /** Emitted when all segments from a non-live playlist have been fetched and buffered. */
  finishBuffering: () => void
  /** Emitted when a chunk of audio data is available. */
  data: (chunk: Buffer) => void
  /** Emitted when an error occurs. */
  error: (err: Error) => void
}
