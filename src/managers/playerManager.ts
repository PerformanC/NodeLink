import type { Player as PlaybackPlayer } from '../playback/player.ts'
import type { AudioProcessingMode } from '../playback/processing/audioContract.ts'
import type { Session } from '../typings/index.types.ts'
import type {
  CrossfadeConfig,
  FadingConfig,
  FiltersState,
  NodeLink as PlaybackNodeLink,
  Session as PlaybackSession,
  PlayerSponsorBlockState,
  PlayerStateJSON,
  PlayerTrack,
  PlayerVoiceState,
  PlayPayload,
  SponsorBlockSegment,
  TapeConfig
} from '../typings/playback/player.types.ts'
import { logger } from '../utils.ts'

type WorkerManagerLike = import('./workerManager.ts').default

/**
 * Action names used by player interceptors.
 * @public
 */
export type PlayerInterceptorAction =
  | 'play'
  | 'preload'
  | 'clearNextTrack'
  | 'stop'
  | 'pause'
  | 'seek'
  | 'volume'
  | 'setFilters'
  | 'setFading'
  | 'setCrossfade'
  | 'setTape'
  | 'updateVoice'

/**
 * Interceptor signature for player command hooks.
 * @public
 */
export type PlayerInterceptor = (
  action: PlayerInterceptorAction,
  guildId: string,
  args: readonly unknown[]
) => unknown | Promise<unknown>

/**
 * Minimal NodeLink runtime context consumed by player manager.
 * @public
 */
interface PlayerManagerNodelinkContext {
  options: import('../typings/config/config.types.ts').NodelinkConfig
  logger: typeof import('../utils.ts').logger
  statsManager: import('./statsManager.ts').default
  sources: import('./sourceManager.ts').default | null
  lyrics: import('./lyricsManager.ts').default | null
  sessions: {
    get: (id: string) => Session | undefined
  }
  statistics: {
    players: number
  }
  admissionManager?: import('./admissionManager.ts').default | null
  workerManager: WorkerManagerLike | null
  pluginManager?: import('./pluginManager.ts').default | null
  extensions?: {
    playerInterceptors?: PlayerInterceptor[]
  }
}

/**
 * Lightweight player entry stored when running in cluster mode.
 * @public
 */
interface ClusterPlayerSnapshot {
  guildId: string
  userId: string | undefined
  sessionId: string
  track: null
  isPaused: false
  connection: null
  connStatus: 'disconnected'
  _lastStreamDataTime: number
  _sendUpdate: () => boolean
  emitEvent: (event: string, data?: Record<string, unknown>) => void
  destroy: () => void
}

/**
 * Result payload for remote player creation commands.
 * @public
 */
interface CreatePlayerResult {
  created?: boolean
  reason?: string
}

/**
 * Generic player command response payload for cluster commands.
 * @public
 */
export interface PlayerCommandResponse extends Record<string, unknown> {
  /** HTTP-like status code. */
  status?: number
  /** Success/failure message or error details. */
  message?: string
  playerNotFound?: boolean
}

/**
 * Interceptor execution result wrapper.
 * @internal
 */
interface InterceptorResult {
  handled: true
  result: unknown
}

/**
 * Mix creation result payload.
 * @public
 */
interface MixAddResult {
  id: string
  track: PlayerTrack
  volume: number
}

/**
 * Runtime mix state payload.
 * @public
 */
interface MixState {
  id: string
  track: PlayerTrack
  volume: number
  position: number
  startTime: number
}

/**
 * Internal union for locally managed players and cluster snapshots.
 * @public
 */
export type ManagedPlayer = PlaybackPlayer | ClusterPlayerSnapshot

/**
 * Session-scoped manager that controls player lifecycle and player commands.
 *
 * @remarks
 * - In single-process mode, this manager directly calls {@link PlaybackPlayer} methods.
 * - In cluster mode, it forwards commands to the worker responsible for the player.
 * - Player entries are scoped by `{sessionId}:{guildId}` keys to prevent collisions.
 */
export default class PlayerManager {
  private readonly nodelink: PlayerManagerNodelinkContext
  private readonly sessionId: string

  public readonly players: Map<string, ManagedPlayer>

  private readonly isCluster: boolean
  private readonly pendingCreates: Map<string, Promise<ManagedPlayer>>

  /**
   * Creates a new session-scoped player manager.
   * @param nodelink - NodeLink runtime context.
   * @param sessionId - Owning session id.
   */
  constructor(nodelink: PlayerManagerNodelinkContext, sessionId: string) {
    this.nodelink = nodelink
    this.sessionId = sessionId
    this.players = new Map()
    this.isCluster = nodelink.workerManager !== null
    this.pendingCreates = new Map()
  }

  /**
   * Builds the internal player key for a guild/session pair.
   * @param guildId - Discord guild id.
   * @internal
   */
  private getPlayerKey(guildId: string): string {
    return `${this.sessionId}:${guildId}`
  }

  /**
   * Resolves the owning session or throws when missing.
   * @internal
   */
  private getSessionOrThrow(): Session {
    const session = this.nodelink.sessions.get(this.sessionId)
    if (!session) {
      throw new Error(`Session ${this.sessionId} was not found.`)
    }
    return session
  }

  /**
   * Resolves a normalized session user id.
   * @param session - Source session.
   * @internal
   */
  private getSessionUserId(session: Session): string | undefined {
    if (Array.isArray(session.userId)) {
      return session.userId[0]
    }
    return session.userId
  }

  /**
   * Returns the worker manager instance when cluster mode is enabled.
   * @internal
   */
  private getWorkerManagerOrThrow(): WorkerManagerLike {
    if (!this.nodelink.workerManager) {
      throw new Error('Worker manager is not available in this context.')
    }
    return this.nodelink.workerManager
  }

  /**
   * Type guard for cluster snapshot entries.
   * @param player - Player map entry.
   * @internal
   */
  private isClusterPlayerSnapshot(
    player: ManagedPlayer
  ): player is ClusterPlayerSnapshot {
    return !('play' in player)
  }

  /**
   * Resolves a local playback player or throws when unavailable.
   * @param playerKey - Internal player key.
   * @internal
   */
  private getLocalPlayerOrThrow(playerKey: string): PlaybackPlayer {
    const player = this.players.get(playerKey)
    if (!player || this.isClusterPlayerSnapshot(player)) {
      throw new Error('Player not found locally.')
    }
    return player
  }

  /**
   * Executes a player command on the assigned worker.
   * @param guildId - Target guild id.
   * @param command - Command name.
   * @param args - Command argument list.
   * @param repairMissing - Recreates a missing worker player and retries once.
   * @internal
   */
  private async runClusterPlayerCommand(
    guildId: string,
    command: string,
    args: readonly unknown[],
    repairMissing = false
  ): Promise<PlayerCommandResponse> {
    const session = this.getSessionOrThrow()
    const playerKey = this.getPlayerKey(guildId)
    const workerManager = this.getWorkerManagerOrThrow()
    const worker = workerManager.getWorkerForGuild(playerKey)
    let missingMessage = 'Player not assigned to a worker.'

    if (worker) {
      const result = await workerManager.execute<PlayerCommandResponse>(
        worker,
        'playerCommand',
        {
          sessionId: this.sessionId,
          guildId,
          userId: this.getSessionUserId(session),
          command,
          args: [...args]
        }
      )

      if (!result?.playerNotFound) {
        return result
      }
      missingMessage = 'Player not found.'
    }

    workerManager.unassignGuild(playerKey)
    this.players.delete(playerKey)

    if (!repairMissing) {
      throw new Error(missingMessage)
    }

    logger(
      'warn',
      'PlayerManager',
      `Repairing missing cluster player for guild ${guildId} (session: ${this.sessionId})`
    )
    await this.create(guildId)
    return this.runClusterPlayerCommand(guildId, command, args)
  }

  /**
   * Executes a mutating player command and repairs missing worker state once.
   * @param guildId - Target guild id.
   * @param command - Command name.
   * @param args - Command argument list.
   * @internal
   */
  private runClusterMutation(
    guildId: string,
    command: string,
    args: readonly unknown[]
  ): Promise<PlayerCommandResponse> {
    return this.runClusterPlayerCommand(guildId, command, args, true)
  }

  /**
   * Runs configured player interceptors for the given action.
   * @param action - Interceptor action id.
   * @param guildId - Target guild id.
   * @param args - Action arguments.
   * @internal
   */
  async _runInterceptors(
    action: PlayerInterceptorAction,
    guildId: string,
    ...args: unknown[]
  ): Promise<InterceptorResult | null> {
    const interceptors = this.nodelink.extensions?.playerInterceptors
    if (!interceptors || interceptors.length === 0) return null

    for (const interceptor of interceptors) {
      if (typeof interceptor !== 'function') continue

      try {
        const result = await interceptor(action, guildId, args)
        if (result !== null && result !== undefined && result !== false) {
          return { handled: true, result }
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error)
        logger(
          'error',
          'PlayerManager',
          `Interceptor error for ${action}: ${errorMessage}`
        )
      }
    }

    return null
  }

  /**
   * Creates or returns a player for the provided guild.
   * @param guildId - Target guild id.
   * @param voice - Optional initial voice payload.
   */
  async create(
    guildId: string,
    voice?: Partial<PlayerVoiceState>,
    audioProcessingMode?: AudioProcessingMode | null
  ): Promise<ManagedPlayer> {
    const session = this.getSessionOrThrow()
    const playerKey = this.getPlayerKey(guildId)

    const existingPlayer = this.players.get(playerKey)
    if (existingPlayer) {
      logger(
        'debug',
        'PlayerManager',
        `Returning existing player for guild ${guildId} (session: ${this.sessionId})`
      )
      return existingPlayer
    }

    const pendingCreate = this.pendingCreates.get(playerKey)
    if (pendingCreate) {
      return pendingCreate
    }

    const createPromise = this._createInternal(
      session,
      guildId,
      voice,
      playerKey,
      audioProcessingMode
    ).finally(() => {
      this.pendingCreates.delete(playerKey)
    })

    this.pendingCreates.set(playerKey, createPromise)
    return createPromise
  }

  /**
   * Internal player creation routine for local and cluster modes.
   * @internal
   */
  private async _createInternal(
    session: Session,
    guildId: string,
    voice: Partial<PlayerVoiceState> | undefined,
    playerKey: string,
    audioProcessingMode?: AudioProcessingMode | null
  ): Promise<ManagedPlayer> {
    if (this.isCluster) {
      const workerManager = this.getWorkerManagerOrThrow()
      const worker = workerManager.getWorkerForGuild(playerKey)
      if (!worker) {
        throw new Error('No workers available to create a player.')
      }

      let createSucceeded = false

      try {
        logger(
          'debug',
          'PlayerManager',
          `Creating player for guild ${guildId} (session: ${this.sessionId}) on worker ${worker.id}`
        )

        const createResult = await workerManager.execute<CreatePlayerResult>(
          worker,
          'createPlayer',
          {
            sessionId: this.sessionId,
            guildId,
            userId: this.getSessionUserId(session),
            voice,
            audioProcessingMode
          }
        )

        if (
          createResult?.created === false &&
          createResult?.reason !== 'Player already exists'
        ) {
          throw new Error(
            createResult?.reason || 'The player could not be created.'
          )
        }

        createSucceeded = true

        if (!this.players.has(playerKey)) {
          this.players.set(playerKey, {
            guildId,
            userId: this.getSessionUserId(session),
            sessionId: this.sessionId,
            track: null,
            isPaused: false,
            connection: null,
            connStatus: 'disconnected',
            _lastStreamDataTime: 0,
            _sendUpdate: () => true,
            emitEvent: () => {},
            destroy: () => {}
          })
        }

        workerManager.assignGuildToWorker(playerKey, worker)

        const player = this.players.get(playerKey)
        if (!player) {
          throw new Error('Player map did not contain the created entry.')
        }

        this.nodelink.pluginManager?.callHook(
          'onPlayerCreate',
          guildId,
          this.sessionId,
          createResult
        )

        return player
      } catch (error) {
        if (!createSucceeded) {
          workerManager.unassignGuild(playerKey)
          throw new Error('The player could not be created.', { cause: error })
        }

        throw error
      }
    }

    const userId = this.getSessionUserId(session)
    if (!userId) {
      throw new Error(`Session ${this.sessionId} is missing a valid user id.`)
    }
    if (!session.socket) {
      throw new Error(`Session ${this.sessionId} socket is not available.`)
    }

    const localSession: PlaybackSession = {
      id: session.id,
      userId,
      socket: session.socket,
      eventQueue: session.eventQueue,
      isPaused: session.isPaused
    }

    const { Player } = await import('../playback/player.ts')
    logger(
      'debug',
      'PlayerManager',
      `Creating new player for guild ${guildId} (session: ${this.sessionId})`
    )

    const player = new Player({
      nodelink: this.nodelink as PlaybackNodeLink,
      session: localSession,
      guildId,
      audioProcessingMode
    })

    this.players.set(playerKey, player)
    this.nodelink.statistics.players += 1
    this.nodelink.admissionManager?.recordPlayerCreate(this.sessionId)

    this.nodelink.pluginManager?.callHook(
      'onPlayerCreate',
      guildId,
      this.sessionId,
      { created: true }
    )

    return player
  }

  /**
   * Returns a managed player entry by guild id.
   * @param guildId - Target guild id.
   */
  get(guildId: string): ManagedPlayer | undefined {
    return this.players.get(this.getPlayerKey(guildId))
  }

  /**
   * Destroys a player for the provided guild.
   * @param guildId - Target guild id.
   */
  async destroy(guildId: string): Promise<void> {
    const playerKey = this.getPlayerKey(guildId)

    if (this.isCluster) {
      const workerManager = this.getWorkerManagerOrThrow()

      if (!workerManager.isGuildAssigned(playerKey)) {
        return
      }

      const worker = workerManager.getWorkerForGuild(playerKey)
      if (worker) {
        await workerManager.execute(worker, 'destroyPlayer', {
          sessionId: this.sessionId,
          guildId
        })
      }

      workerManager.unassignGuild(playerKey)
      this.players.delete(playerKey)
      this.nodelink.admissionManager?.recordPlayerDestroy(this.sessionId)

      this.nodelink.pluginManager?.callHook(
        'onPlayerDestroy',
        guildId,
        this.sessionId
      )

      return
    }

    const player = this.getLocalPlayerOrThrow(playerKey)
    player.destroy()
    this.players.delete(playerKey)
    this.nodelink.statistics.players = Math.max(
      0,
      this.nodelink.statistics.players - 1
    )
    this.nodelink.admissionManager?.recordPlayerDestroy(this.sessionId)

    this.nodelink.pluginManager?.callHook(
      'onPlayerDestroy',
      guildId,
      this.sessionId
    )
  }

  /**
   * Starts playback for a track payload.
   */
  async play(
    guildId: string,
    trackPayload: PlayPayload
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'play',
      guildId,
      trackPayload
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'play', [trackPayload])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.play(trackPayload)
  }

  /**
   * Preloads a track without starting playback.
   */
  async preload(
    guildId: string,
    trackPayload: PlayerTrack
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'preload',
      guildId,
      trackPayload
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'preload', [trackPayload])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.preload(trackPayload)
  }

  /**
   * Clears any queued/preloaded next track for the guild player.
   */
  async clearNextTrack(
    guildId: string
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors('clearNextTrack', guildId)
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'clearNextTrack', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.clearNextTrack()
  }

  /**
   * Stops playback for the guild player.
   */
  async stop(guildId: string): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors('stop', guildId)
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'stop', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.stop()
  }

  /**
   * Pauses or resumes playback.
   */
  async pause(
    guildId: string,
    shouldPause: boolean
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'pause',
      guildId,
      shouldPause
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'pause', [shouldPause])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.pause(shouldPause)
  }

  /**
   * Seeks current playback to the provided position.
   */
  async seek(
    guildId: string,
    position?: number,
    endTime?: number | null
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'seek',
      guildId,
      position,
      endTime
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'seek', [position, endTime])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.seek(position, endTime)
  }

  /**
   * Updates player output volume.
   */
  async volume(
    guildId: string,
    level: number
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors('volume', guildId, level)
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'volume', [level])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.volume(level)
  }

  /**
   * Applies filter configuration to the player.
   */
  async setFilters(
    guildId: string,
    filtersPayload: FiltersState | Record<string, unknown>
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'setFilters',
      guildId,
      filtersPayload
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setFilters', [filtersPayload])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setFilters(filtersPayload as FiltersState)
  }

  /**
   * Updates fading configuration.
   */
  async setFading(
    guildId: string,
    fadingConfig?: FadingConfig
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'setFading',
      guildId,
      fadingConfig
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setFading', [fadingConfig])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setFading(fadingConfig)
  }

  /**
   * Updates crossfade configuration.
   */
  async setCrossfade(
    guildId: string,
    crossfadeConfig?: CrossfadeConfig
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'setCrossfade',
      guildId,
      crossfadeConfig
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setCrossfade', [crossfadeConfig])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setCrossfade(crossfadeConfig)
  }

  /**
   * Updates tape spin-down/spin-up configuration.
   */
  async setTape(
    guildId: string,
    tapeConfig?: TapeConfig
  ): Promise<boolean | PlayerCommandResponse> {
    const interception = await this._runInterceptors(
      'setTape',
      guildId,
      tapeConfig
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setTape', [tapeConfig])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setTape(tapeConfig)
  }

  /**
   * Enables or disables loudness normalization.
   */
  async setLoudnessNormalizer(
    guildId: string,
    enabled: boolean
  ): Promise<boolean | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setLoudnessNormalizer', [
        enabled
      ])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setLoudnessNormalizer(enabled)
  }

  /**
   * Enables or disables auto-ducking.
   */
  async setDucking(
    guildId: string,
    enabled: boolean
  ): Promise<boolean | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setDucking', [enabled])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.setDucking(enabled)
  }

  /**
   * Applies voice state updates to the player.
   */
  async updateVoice(
    guildId: string,
    voicePayload: Partial<PlayerVoiceState>
  ): Promise<PlayerCommandResponse | undefined> {
    const interception = await this._runInterceptors(
      'updateVoice',
      guildId,
      voicePayload
    )
    if (interception?.handled)
      return interception.result as PlayerCommandResponse

    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'updateVoice', [voicePayload])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    player.updateVoice(voicePayload)
    return undefined
  }

  /**
   * Serializes player state to a JSON-compatible object.
   * @param guildId - Target guild id.
   * @param repairMissing - Recreates a missing worker player before retrying.
   */
  async toJSON(
    guildId: string,
    repairMissing = false
  ): Promise<PlayerStateJSON | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterPlayerCommand(guildId, 'toJSON', [], repairMissing)
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.toJSON()
  }

  /**
   * Adds a mix layer to the player.
   */
  async addMix(
    guildId: string,
    trackPayload: PlayerTrack,
    volume: number | null = null
  ): Promise<MixAddResult | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'addMix', [trackPayload, volume])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.addMix(trackPayload, volume)
  }

  /**
   * Removes a mix layer from the player.
   */
  async removeMix(
    guildId: string,
    mixId: string
  ): Promise<boolean | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'removeMix', [mixId])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.removeMix(mixId)
  }

  /**
   * Updates the volume of an existing mix layer.
   */
  async updateMix(
    guildId: string,
    mixId: string,
    volume: number
  ): Promise<boolean | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'updateMix', [mixId, volume])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.updateMix(mixId, volume)
  }

  /**
   * Returns all active mix layers for the player.
   */
  async getMixes(guildId: string): Promise<MixState[] | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterPlayerCommand(guildId, 'getMixes', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.getMixes()
  }

  /**
   * Subscribes the player to lyrics updates.
   */
  async subscribeLyrics(
    guildId: string,
    skipTrackSource: boolean | string | undefined
  ): Promise<PlayerCommandResponse | undefined> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'subscribeLyrics', [
        skipTrackSource
      ])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    await player.subscribeLyrics(skipTrackSource)
    return undefined
  }

  /**
   * Unsubscribes the player from lyrics updates.
   */
  async unsubscribeLyrics(
    guildId: string
  ): Promise<PlayerCommandResponse | undefined> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'unsubscribeLyrics', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    await player.unsubscribeLyrics()
    return undefined
  }

  /**
   * Returns current SponsorBlock state for a player.
   */
  async getSponsorBlock(
    guildId: string
  ): Promise<PlayerSponsorBlockState | PlayerCommandResponse> {
    if (this.isCluster) {
      return this.runClusterPlayerCommand(guildId, 'getSponsorBlock', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    return player.getSponsorBlock()
  }

  /**
   * Updates SponsorBlock settings for a player.
   */
  async updateSponsorBlock(
    guildId: string,
    updates: Partial<
      Omit<PlayerSponsorBlockState, 'segments' | 'lastSkippedUuid'>
    >
  ): Promise<PlayerCommandResponse | undefined> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'updateSponsorBlock', [updates])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    player.updateSponsorBlock(updates)
    return undefined
  }

  /**
   * Overrides SponsorBlock segments for a player.
   */
  async setSponsorBlockSegments(
    guildId: string,
    segments: SponsorBlockSegment[]
  ): Promise<PlayerCommandResponse | undefined> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'setSponsorBlockSegments', [
        segments
      ])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    player.setSponsorBlockSegments(segments)
    return undefined
  }

  /**
   * Clears SponsorBlock state for a player.
   */
  async clearSponsorBlock(
    guildId: string
  ): Promise<PlayerCommandResponse | undefined> {
    if (this.isCluster) {
      return this.runClusterMutation(guildId, 'clearSponsorBlock', [])
    }

    const player = this.getLocalPlayerOrThrow(this.getPlayerKey(guildId))
    player.clearSponsorBlock()
    return undefined
  }
}
