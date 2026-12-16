import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import discordVoice from '@performanc/voice';
import { EndReasons, GatewayEvents } from '../constants.js';
import { activeLyricsIndices, buildPlaybackLyrics, hasCompleteLyricsTiming, nextLyricsExpiry } from '../modules/playbackLyrics.js';
import { YOUTUBE_WEBM_ITAGS } from '../sources/youtube/common.js';
import { logger } from '../utils.js';
import { latestIcyMetadata } from './icyMetadata.js';
import { AutoMixRegistry } from './processing/AutoMixRegistry.js';
import { resolveAudioProcessingMode } from './processing/audioContract.js';
import { DuckingController } from './processing/DuckingController.js';
import { TransitionProfileCache } from './processing/MusicalAnalyzer.js';
let createAudioResource = null;
let createSeekeableAudioResource = null;
const trackFinishMemoryTraceEnabled = process.env.NODELINK_TRACK_FINISH_MEMORY_TRACE?.toLowerCase() === 'true';
const SEEK_CROSSFADE_SAFETY_MS = 15000;
const MIN_CROSSFADE_SELECTION_MS = 6000;
const MAX_CROSSFADE_SELECTION_MS = 21000;
/**
 * True for YouTube/ytmusic streams served as WebM/opus. Those must skip
 * the generic seekable path: it keeps downloading the rest of the file
 * into RAM while voice plays in realtime (measured: a 180MB file cost
 * 2.8GB across 19 players). Unknown formats default to WebM, since
 * itag 251 dominates and itag is always present in practice.
 */
function isWebmYouTubePlayback(sourceName, data) {
    if (sourceName !== 'youtube' && sourceName !== 'ytmusic')
        return false;
    const itag = data?.additionalData?.itag;
    if (typeof itag === 'number')
        return YOUTUBE_WEBM_ITAGS.has(itag);
    const format = data?.format;
    if (typeof format === 'string')
        return format.toLowerCase().includes('webm');
    if (typeof format?.itag === 'number')
        return YOUTUBE_WEBM_ITAGS.has(format.itag);
    return true;
}
function getCrossfadeSelectionWindowMs(durationMs) {
    return Math.min(MAX_CROSSFADE_SELECTION_MS, Math.max(MIN_CROSSFADE_SELECTION_MS, durationMs * 4.2));
}
async function getStreamProcessor() {
    if (createAudioResource && createSeekeableAudioResource)
        return;
    const processor = await import('./processing/streamProcessor.js');
    createAudioResource = processor.createAudioResource;
    createSeekeableAudioResource =
        processor.createSeekeableAudioResource;
}
function isObjectRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Core audio player responsible for voice connection management, stream handling,
 * filter application, fading, lyrics synchronization, mix layers, and stuck-track recovery.
 *
 * @remarks
 * - Establishes and monitors the Discord voice connection via @performanc/voice.
 * - Fetches stream URLs from sources, builds audio resources, and handles gapless playback.
 * - Applies filters, fading, loudness normalization, and PCM mixing through AudioMixer.
 * - Manages lyrics subscription, timing, and drift correction for synced events.
 * - Emits gateway events for all lifecycle transitions (start, end, pause, seek, exceptions).
 */
export class Player {
    nodelink;
    session;
    guildId;
    track = null;
    holoTrack = null;
    nextTrack = null;
    nextResource = null;
    _currentResource = null;
    nextStreamInfo = null;
    nextResourceIsCrossfade = false;
    _crossfadeToken = 0;
    _preloadGeneration = 0;
    _crossfadeTimer = null;
    _crossfadePrepareTimer = null;
    _crossfadeCurrentResource = null;
    _crossfadePreparationSafetyMs = 0;
    _audioConsumedBaselineMs = 0;
    _audioTrackBasePositionMs = 0;
    isPaused = false;
    volumePercent;
    filters = {};
    crossfade;
    tape;
    position = 0;
    connStatus = 'disconnected';
    connection = null;
    voice = {
        sessionId: null,
        token: null,
        endpoint: null,
        channelId: null
    };
    _voiceAttempt = null;
    streamInfo = null;
    sponsorBlock;
    profilerStreamStats = {
        downloadedBytes: 0,
        totalBytes: null,
        lastChunkAt: null
    };
    lastManualReconnect = 0;
    audioMixer = null;
    fading;
    loudnessNormalizer;
    _audioProcessingModeOverride;
    duckingController = null;
    _fadeTimers = { trackEnd: null, pause: null, stop: null };
    _isResuming = false;
    _pendingTrackStartFade = false;
    _ignoreIdleStoppedUntil = 0;
    _lyricsBasePosition = 0;
    _lyricsBasePackets = 0;
    _tapeBaseLagMs = 0;
    _lyricsMarkerTimer = null;
    _lyricsRequestRevision = 0;
    _audioMixerInitPromise = null;
    isLyricsSubscribed = false;
    currentLyrics = null;
    lyricsLineIndex = -1;
    skipTrackSource = false;
    emitEvent;
    waitEvent;
    _lastPosition = 0;
    _stuckTime = 0;
    _lastStreamDataTime = 0;
    _isRecovering = false;
    _resumePositionMs = null;
    destroying = false;
    isUpdatingTrack = false;
    _isRestoring = false;
    _playbackOpening;
    _playbackRevision = 0;
    _isSeeking = false;
    _isStopping = false;
    _pausedAtPosition = undefined;
    stuckRecoveryCount = 0;
    _positionAtRecoveryStart = 0;
    static MAX_STUCK_RECOVERY_ATTEMPTS = 3;
    _connStateHandler = () => { };
    _connPlayHandler = () => { };
    _connErrorHandler = () => { };
    _connStuckHandler = () => { };
    _connSpeakStartHandler = () => { };
    constructor(options) {
        if (!options.nodelink ||
            !options.session?.socket ||
            !options.session.userId ||
            !options.guildId) {
            throw new Error('Missing required options');
        }
        this.nodelink = options.nodelink;
        this.session = options.session;
        this.guildId = options.guildId;
        this._audioProcessingModeOverride = options.audioProcessingMode ?? null;
        resolveAudioProcessingMode(this.nodelink.options?.playback?.audio?.processingMode, this._audioProcessingModeOverride);
        this.volumePercent = this.nodelink.options?.defaultVolume ?? 100;
        this.fading = this.nodelink.options?.playback.audio?.fading;
        this.crossfade = this.nodelink.options?.playback.audio?.crossfade;
        this.tape = this.nodelink.options?.playback.audio?.tape;
        this.loudnessNormalizer =
            this.nodelink.options?.playback.audio?.loudnessNormalizer ?? false;
        // Initialize ducking controller from config
        const duckingCfg = this._resolveDuckingConfig();
        if (duckingCfg.enabled) {
            this.duckingController = new DuckingController(this.guildId, duckingCfg);
        }
        this.sponsorBlock = {
            enabled: this.nodelink.options.playback.sponsorblock?.enabled ?? false,
            categories: this.nodelink.options.playback.sponsorblock?.categories ?? [
                'sponsor',
                'selfpromo',
                'interaction',
                'intro',
                'outro',
                'preview',
                'music_offtopic',
                'filler'
            ],
            actionTypes: this.nodelink.options.playback.sponsorblock?.actionTypes ?? [
                'skip'
            ],
            segments: [],
            lastSkippedUuid: null,
            skipMarginMs: this.nodelink.options.playback.sponsorblock?.skipMarginMs ?? 150
        };
        logger('debug', 'Player', `New player created for guild ${this.guildId} in session ${this.session.id}`);
        this.emitEvent = (type, payload = {}) => {
            this.nodelink.statsManager.incrementPlaybackEvent(type);
            const eventData = JSON.stringify({
                op: 'event',
                type,
                guildId: this.guildId,
                ...payload
            });
            if (this.session.isPaused) {
                this.session.eventQueue.push(eventData);
                logger('debug', 'Player', `Queued event ${type} for paused session ${this.session.id}`);
                return;
            }
            try {
                this.session.socket.send(eventData);
            }
            catch { }
        };
        this.emitEvent(GatewayEvents.PLAYER_CREATED, {
            guildId: this.guildId,
            player: this.toJSON()
        });
        this.waitEvent = (event, filter, timeout = this.nodelink.options.playback.eventTimeoutMs ?? 15000, stream, signal) => new Promise((resolve, reject) => {
            signal?.throwIfAborted();
            logger('debug', 'Player', `waitEvent: Started waiting for '${event}' on guild ${this.guildId} (timeout: ${timeout}ms)`);
            const conn = this.connection;
            if (!conn) {
                logger('warn', 'Player', `waitEvent: Aborted waiting for '${event}' on guild ${this.guildId} (no connection)`);
                return reject(new Error('No connection available for waitEvent'));
            }
            if (stream?.errored)
                return reject(stream.errored);
            const onStreamError = (error) => {
                cleanup();
                reject(error);
            };
            const onAbort = () => {
                cleanup();
                reject(signal?.reason);
            };
            const cleanup = () => {
                signal?.removeEventListener('abort', onAbort);
                clearTimeout(timeoutId);
                conn.off(event, handler);
                stream?.off('error', onStreamError);
            };
            const handler = (_, payload) => {
                const typedPayload = payload;
                if (!filter || filter(typedPayload)) {
                    cleanup();
                    logger('debug', 'Player', `waitEvent: Resolved '${event}' for guild ${this.guildId}`);
                    resolve(typedPayload);
                }
            };
            const timeoutId = setTimeout(() => {
                cleanup();
                logger('warn', 'Player', `waitEvent: Timeout waiting for '${event}' on guild ${this.guildId}`);
                reject(new Error(`Event ${event} timed out after ${timeout}ms for guild ${this.guildId}`, event === 'playerStateChange'
                    ? { cause: 'VOICE_STATE_TIMEOUT' }
                    : undefined));
            }, timeout);
            signal?.addEventListener('abort', onAbort, { once: true });
            conn.on(event, handler);
            stream?.once('error', onStreamError);
        });
    }
    _getAudioOptions() {
        return this.nodelink.options.playback.audio;
    }
    /**
     * Resolves the mode that will be used when the next audio resource is built.
     * An explicit per-player override takes precedence over global configuration.
     */
    getAudioProcessingMode(trackInfo) {
        const effectiveTrackInfo = trackInfo ?? this.track?.info;
        const source = effectiveTrackInfo?.sourceName
            ? this.nodelink.sources?.getSource?.(effectiveTrackInfo.sourceName)
            : null;
        if (source?.isVolProtectedSupport === false) {
            return 'legacy';
        }
        return resolveAudioProcessingMode(this.nodelink.options.playback.audio?.processingMode, this._audioProcessingModeOverride);
    }
    _getFilterTransitions() {
        return this._getAudioOptions()?.filterTransitions;
    }
    _getAudioStream() {
        return this.connection?.audioStream ?? null;
    }
    /**
     * Initializes the audio mixer instance used for mix layers and fading.
     */
    async _initAudioMixer() {
        if (this.audioMixer)
            return;
        const { AudioMixer: Mixer } = await import('./processing/AudioMixer.js');
        this.audioMixer = new Mixer(this.nodelink.options?.playback.mix ?? {
            enabled: true,
            defaultVolume: 0.8,
            maxLayersMix: 5,
            autoCleanup: true
        });
        this.audioMixer.on('mixStarted', (data) => {
            this.emitEvent(GatewayEvents.MIX_STARTED, {
                mixId: data.id,
                track: data.track,
                volume: data.volume
            });
        });
        this.audioMixer.on('mixEnded', (data) => {
            this.emitEvent(GatewayEvents.MIX_ENDED, {
                mixId: data.id,
                reason: data.reason
            });
        });
        this.audioMixer.on('mixError', (data) => {
            const errorMessage = data.error ? data.error.message : 'Unknown mix error';
            logger('error', 'Player', `Mix error for ${data.id}: ${errorMessage}`);
        });
    }
    /**
     * Ensures the audio mixer is initialized only once on demand.
     */
    async _ensureAudioMixer() {
        if (this.audioMixer)
            return;
        const currentSource = this.track?.info.sourceName
            ? this.nodelink.sources?.getSource?.(this.track.info.sourceName)
            : null;
        if (currentSource?.isVolProtectedSupport === false)
            return;
        if (!this._audioMixerInitPromise) {
            this._audioMixerInitPromise = this._initAudioMixer()
                .catch((err) => {
                this._audioMixerInitPromise = null;
                throw err;
            })
                .then(() => {
                this._audioMixerInitPromise = null;
            });
        }
        await this._audioMixerInitPromise;
    }
    _destroyAudioMixer() {
        if (this.audioMixer) {
            this.audioMixer.destroy();
            this.audioMixer = null;
        }
        this._audioMixerInitPromise = null;
    }
    _isVoiceReady() {
        return (this.connStatus === 'connected' && !!this.connection?.udpInfo?.secretKey);
    }
    _ensureVoiceConnection() {
        if (this.destroying ||
            this._isVoiceReady() ||
            this.connStatus === 'connecting') {
            return;
        }
        if (!this.voice.sessionId || !this.voice.token || !this.voice.endpoint)
            return;
        try {
            this.updateVoice(this.voice, true);
        }
        catch { }
    }
    /**
     * Establishes the voice connection and attaches event listeners.
     */
    _initConnection() {
        if (this.connection || this.destroying)
            return;
        logger('debug', 'Player', `[Connection] Initializing voice connection for guild ${this.guildId} (Session: ${this.session.id})`);
        const connection = discordVoice.joinVoiceChannel({
            guildId: this.guildId,
            userId: this.session.userId,
            channelId: this.voice.channelId || this.guildId,
            encryption: this.nodelink.options?.playback.audio?.encryption ?? null
        });
        this.connection = connection;
        this.connection.stuckTimeout =
            Math.max(this.nodelink.options.playback.trackStuckThresholdMs ?? 10000, 30000) + 5000;
        this._connStateHandler = (_, s) => {
            if (this.connection !== connection)
                return;
            logger('debug', 'Player', `Voice connection state change for guild ${this.guildId} in session ${this.session.id}: ${s.status}`);
            this._onConn(s);
        };
        this.connection.on('stateChange', this._connStateHandler);
        this._connPlayHandler = (_, s) => this._onPlay(s);
        this.connection.on('playerStateChange', this._connPlayHandler);
        this._connErrorHandler = (err) => {
            const daveRecoveryStarted = err.cause === 'DAVE_RECOVERY_STARTED';
            logger(daveRecoveryStarted ? 'warn' : 'error', 'Player', `Voice connection error for guild ${this.guildId} in session ${this.session.id}:`, err);
            if (daveRecoveryStarted)
                return;
            const attempt = this._voiceAttempt;
            process.nextTick(() => {
                if (this.destroying ||
                    this.connection !== connection ||
                    this._voiceAttempt !== attempt) {
                    return;
                }
                const playerReason = this.connection?.playerState?.reason;
                if (playerReason === 'reconnecting') {
                    logger('warn', 'Player', `Voice connection error for guild ${this.guildId} is a recoverable reconnection (playerState.reason=${playerReason}). Deferring to library.`);
                    return;
                }
                this._onError(err);
            });
        };
        this.connection.on('error', this._connErrorHandler);
        this._connStuckHandler = () => {
            if (this.destroying)
                return;
            logger('warn', 'Player', `Voice library detected stuck stream for guild ${this.guildId}`);
        };
        this.connection.on('stuck', this._connStuckHandler);
        // Automatically drain incoming voice streams to prevent memory leaks
        this._connSpeakStartHandler = (_userId, ssrc) => {
            if (this.destroying || !this.connection)
                return;
            const stream = this.connection.getSpeakStream?.(ssrc);
            if (stream && !stream.destroyed) {
                stream.resume();
            }
        };
        this.connection.on('speakStart', this._connSpeakStartHandler);
        if (this.nodelink.voiceRelay?.attach) {
            this.nodelink.voiceRelay.attach(this.connection, this.guildId);
        }
        // Attach ducking controller to the voice connection
        if (this.duckingController && this.connection) {
            this.duckingController.attach(this.connection);
        }
    }
    /**
     * Tears down a dead voice connection and builds a fresh one.
     *
     * The voice library keeps per-connection reconnect counters, so reusing a
     * connection that hit the circuit breaker would trip it again instantly.
     * A new connection object resets those counters.
     */
    _resetVoiceConnection() {
        const conn = this.connection;
        if (!conn || this.destroying)
            return;
        logger('warn', 'Player', `Resetting dead voice connection for guild ${this.guildId}`);
        try {
            conn.removeListener('stateChange', this._connStateHandler);
            conn.removeListener('playerStateChange', this._connPlayHandler);
            conn.removeListener('error', this._connErrorHandler);
            conn.removeListener('stuck', this._connStuckHandler);
            conn.removeListener('speakStart', this._connSpeakStartHandler);
            if (this.nodelink.voiceRelay?.detach) {
                this.nodelink.voiceRelay.detach(conn);
            }
            conn.destroy();
        }
        catch { }
        this.connection = null;
        this._voiceAttempt = null;
        this.connStatus = 'disconnected';
        this._initConnection();
    }
    /**
     * Handles connection state transitions.
     */
    _onConn(state) {
        if (this.destroying)
            return;
        const previousStatus = this.connStatus;
        this.connStatus = state.status;
        const crossedConnectedBoundary = previousStatus !== state.status &&
            (previousStatus === 'connected' || state.status === 'connected');
        if (crossedConnectedBoundary) {
            this._stuckTime = 0;
            this._positionAtRecoveryStart = this._realPosition();
            if (state.status === 'connected') {
                this._lastStreamDataTime = Date.now();
            }
        }
        if (state.status === 'connected') {
            logger('info', 'Player', `Voice connection established for guild ${this.guildId} in session ${this.session.id}`);
            this.emitEvent(GatewayEvents.PLAYER_CONNECTED, {
                guildId: this.guildId,
                voice: structuredClone(this.voice)
            });
            /* INFO: The connect callback can already have started the packet timer. */
            if (this.track &&
                !this.isPaused &&
                this.connection?.audioStream &&
                this.connection.playerState?.status !== 'playing') {
                this.connection.unpause?.('reconnected');
                logger('debug', 'Player', `Resumed audio transmission on reconnection for guild ${this.guildId}`);
            }
            else if (this.track && this.isPaused && this.connection?.audioStream) {
                this.connection.pause?.('requested');
                logger('debug', 'Player', `Preserved paused state on reconnection for guild ${this.guildId}`);
            }
        }
        else if (state.status === 'connecting') {
            if (previousStatus !== 'disconnected' || this.connection?.audioStream) {
                logger('info', 'Player', `Voice connection is reconnecting for guild ${this.guildId}`);
                this.emitEvent(GatewayEvents.PLAYER_RECONNECTING, {
                    guildId: this.guildId,
                    voice: structuredClone(this.voice)
                });
            }
        }
        else if (state.status === 'disconnected') {
            const reason = state.reason;
            /*
              INFO: The voice library checks socket identity before emitting a remote
                close. A retry within the library still uses this attempt's credentials.
            */
            if (reason === 'closed' && state.code === 4006 && this._voiceAttempt) {
                this._voiceAttempt.rejected = true;
            }
            if (reason === 'reconnect_circuit_breaker') {
                logger('error', 'Player', `Voice connection circuit breaker triggered for guild ${this.guildId}. Too many reconnection attempts.`);
                this.emitEvent(GatewayEvents.TRACK_EXCEPTION, {
                    track: this.track,
                    exception: {
                        message: 'Voice reconnection circuit breaker triggered',
                        severity: 'suspicious', // setting this to fault will make the client recive this as a trackError.
                        cause: 'RECONNECT_CIRCUIT_BREAKER'
                    }
                });
                this._resetVoiceConnection();
            }
            this.emitEvent(GatewayEvents.WEBSOCKET_CLOSED, {
                code: state.code,
                reason: state.closeReason ?? state.reason,
                byRemote: true
            });
        }
        else if (state.status === 'destroyed') {
            logger('warn', 'Player', `Voice connection destroyed for guild ${this.guildId}`);
        }
        this._sendUpdate();
        if (crossedConnectedBoundary)
            this._stuckTime = 0;
    }
    /**
     * Handles player state changes emitted by the voice connection.
     */
    _onPlay(state) {
        if (this.destroying)
            return;
        logger('debug', 'Player', `Player state change for guild ${this.guildId} in session ${this.session.id}: ${state.status} (reason: ${state.reason})`);
        const endReason = state.reason;
        const endingReasons = [
            EndReasons.STOPPED,
            EndReasons.FINISHED,
            EndReasons.LOAD_FAILED
        ];
        if (state.status === 'idle' &&
            endReason === EndReasons.STOPPED &&
            Date.now() < this._ignoreIdleStoppedUntil &&
            this._isResuming) {
            logger('debug', 'Player', `Ignoring internal idle/stopped during stream swap for guild ${this.guildId}`);
            return;
        }
        if (state.status === 'idle' && state.reason === 'stuck') {
            logger('warn', 'Player', `Track became stuck for guild ${this.guildId}. Triggering immediate recovery.`);
            this._stuckTime =
                (this.nodelink.options.playback.trackStuckThresholdMs ?? 0) + 1;
            this._sendUpdate();
            return;
        }
        if (state.status === 'idle' && this.isUpdatingTrack) {
            if (endReason === EndReasons.STOPPED) {
                logger('debug', 'Player', `Processing stop completion during track update for guild ${this.guildId}`);
            }
            else {
                logger('debug', 'Player', `Ignoring idle event during track replacement for guild ${this.guildId}. Reason: ${state.reason}`);
                return;
            }
        }
        if (state.status === 'idle' &&
            this.track &&
            endReason &&
            endingReasons.includes(endReason)) {
            if (state.reason === EndReasons.FINISHED &&
                this.nextResource &&
                this.nextTrack &&
                !this.nextResourceIsCrossfade) {
                const resource = this.nextResource;
                const nextTrack = this.nextTrack;
                const nextStreamInfo = this.nextStreamInfo;
                this._emitTrackEnd(EndReasons.GAPLESS);
                this.track = nextTrack;
                this._isRecovering = false;
                this._isSeeking = false;
                this.nextTrack = null;
                this.nextResource = null;
                this.streamInfo = nextStreamInfo;
                this.nextStreamInfo = null;
                this.position = 0;
                this._resetAudioConsumptionBaseline(0);
                this._lyricsBasePosition = 0;
                this._lyricsBasePackets =
                    this.connection?.statistics?.packetsExpected ?? 0;
                this._tapeBaseLagMs = 0;
                this._fading('trackEndSchedule', { startPosition: 0 });
                const oldStream = this.connection?.play(resource);
                if (oldStream)
                    oldStream.destroy();
                if (this._currentResource && this._currentResource !== resource) {
                    try {
                        this._currentResource.destroy();
                    }
                    catch { }
                }
                this._currentResource = resource;
                if (this.duckingController && this.connection && resource.fadeTo) {
                    this.duckingController.attach(this.connection);
                    this.duckingController.setStreamControl({
                        fadeTo: (volume, durationMs, curve) => resource.fadeTo?.(volume, durationMs, curve)
                    });
                }
                return;
            }
            if ((this.isUpdatingTrack || this._isSeeking) &&
                state.reason === 'finished') {
                logger('debug', 'Player', `Ignoring spurious idle/finished event during track replacement/seek for guild ${this.guildId}.`);
                return;
            }
            logger('debug', 'Player', `Track ended for guild ${this.guildId}. Reason: ${state.reason}. Current position: ${this._realPosition()}`);
            this._traceTrackFinishMemory('before-cleanup');
            this._cleanupCurrentAudioStream('track-end');
            this._emitTrackEnd(endReason);
            this._resetTrack();
            this._traceTrackFinishMemory('after-reset');
        }
        else if (state.status === 'playing' &&
            this.track &&
            !this._isSeeking &&
            (['requested', 'reconnected', 'unpaused'].includes(state.reason ?? '') ||
                this._pendingTrackStartFade)) {
            if (this.isPaused) {
                this.connection?.pause?.('requested');
                if (state.reason === 'requested' &&
                    !this._isRestoring &&
                    !this._isResuming) {
                    this._lyricsBasePackets =
                        this.connection?.statistics?.packetsExpected ?? 0;
                    this._emitTrackStart().catch((err) => this._onError(err));
                }
                return;
            }
            const wasResuming = this._isResuming;
            this._isResuming = false;
            this.isPaused = false;
            this._lastStreamDataTime = Date.now();
            if (wasResuming) {
                this._fading('trackEndSchedule', {
                    startPosition: this._pausedAtPosition ?? this._realPosition()
                });
                this._pausedAtPosition = undefined;
            }
            else if (!this._isRestoring && state.reason !== 'reconnected') {
                this._lyricsBasePackets =
                    this.connection?.statistics?.packetsExpected ?? 0;
                this._fading('trackStart');
                this._emitTrackStart().catch((err) => this._onError(err));
            }
        }
        else if (state.status === 'idle' &&
            (state.reason === 'paused' || state.reason === 'requested')) {
            this.isPaused = true;
        }
        else if (state.status === 'idle' && state.reason === 'reconnecting') {
            logger('info', 'Player', `Voice library reports reconnecting for guild ${this.guildId}`);
            this.emitEvent(GatewayEvents.PLAYER_RECONNECTING, {
                guildId: this.guildId,
                voice: structuredClone(this.voice)
            });
        }
    }
    /**
     * Handles playback errors and emits exception events.
     */
    _onError(error) {
        if (this.destroying)
            return;
        if (this.track) {
            let severity = 'fault';
            let cause = 'UNKNOWN_ERROR';
            let shouldStop = true;
            logger('debug', 'Player', `Handling player error for guild ${this.guildId}: ${error.message}`);
            if (error.message.includes('ECONNRESET')) {
                const now = Date.now();
                const reconnectCooldown = 5000;
                if (now - (this.lastManualReconnect || 0) < reconnectCooldown) {
                    logger('warn', 'Player', `Voice connection reset for guild ${this.guildId}. Manual reconnect on cooldown. Relying on library.`);
                }
                else {
                    this.lastManualReconnect = now;
                    logger('warn', 'Player', `Voice connection reset for guild ${this.guildId}. Attempting to manually reconnect.`);
                    this.updateVoice(this.voice, true);
                }
                severity = 'suspicious';
                cause = 'VOICE_CONNECTION_RESET';
                shouldStop = false;
            }
            else if (error.cause === 'VOICE_CONNECTION_TIMEOUT' ||
                error.message === 'Voice connection timed out') {
                logger('warn', 'Player', `Voice connection timed out for guild ${this.guildId}. Stopping this playback attempt.`);
                severity = 'suspicious';
                cause = 'VOICE_CONNECTION_TIMEOUT';
            }
            else if (error.cause === 'VOICE_STATE_TIMEOUT') {
                logger('warn', 'Player', `Voice playback state timed out for guild ${this.guildId}. Stopping this playback attempt.`);
                severity = 'suspicious';
                cause = 'VOICE_STATE_TIMEOUT';
            }
            else if (error.message.includes('Voice WS closed with reconnect code')) {
                logger('warn', 'Player', `Voice websocket closed during reconnect burst for guild ${this.guildId}. Preserving track for resume.`);
                severity = 'suspicious';
                cause = 'VOICE_WS_RECONNECT_FAILED';
                shouldStop = false;
                this._resumePositionMs = this._realPosition();
                this.updateVoice(this.voice, true);
            }
            else if (error.message.includes('stream') ||
                error.message.includes('timeout') ||
                error.message.includes('timed out') ||
                error.name === 'AbortError') {
                logger('warn', 'Player', `Stream error detected for guild ${this.guildId}. Stopping playback.`);
                severity = 'common';
                cause = 'STREAM_ERROR';
                shouldStop = true;
            }
            else if (error.name === 'SeekError') {
                logger('error', 'Player', `Seek error for guild ${this.guildId}: ${error.message}. Stopping playback.`);
                severity = 'fault';
                cause = 'SEEK_ERROR';
                shouldStop = true;
            }
            else {
                logger('error', 'Player', `Unhandled player error for guild ${this.guildId}:`, error);
                severity = 'fault';
                cause = `${error.name || 'Error'}: ${error.message}`;
                shouldStop = true;
            }
            this.emitEvent(GatewayEvents.TRACK_EXCEPTION, {
                track: this.track,
                exception: {
                    message: error.message,
                    severity: severity,
                    cause: cause
                }
            });
            this.nodelink.pluginManager?.callHook('onTrackException', this.guildId, this.track, { message: error.message, severity, cause });
            if (shouldStop) {
                this._emitTrackEnd(EndReasons.LOAD_FAILED);
                this.stop();
            }
        }
    }
    /**
     * Resets track and lyric state after a track ends.
     */
    _resetTrack() {
        this._preloadGeneration += 1;
        this._cancelPlaybackOpening();
        this._isStopping = false;
        this._destroyCrossfadeResources();
        this._crossfadePreparationSafetyMs = 0;
        if (this.nextResource) {
            this.nextResource.destroy();
            this.nextResource = null;
            this.nextTrack = null;
            this.nextStreamInfo = null;
        }
        this.nextResourceIsCrossfade = false;
        this.track = null;
        this._isRecovering = false;
        this._isSeeking = false;
        this.holoTrack = null;
        this.isPaused = false;
        this.position = 0;
        this._pausedAtPosition = undefined;
        this._resumePositionMs = null;
        this._lastStreamDataTime = 0;
        this.streamInfo = null;
        this.sponsorBlock.segments = [];
        this._lyricsRequestRevision++;
        this.currentLyrics = null;
        this.lyricsLineIndex = -1;
        this._fading('reset');
        this._destroyAudioMixer();
        this._lyricsBasePosition = 0;
        this._lyricsBasePackets = this.connection?.statistics?.packetsExpected ?? 0;
        this._tapeBaseLagMs = 0;
        if (this._lyricsMarkerTimer) {
            clearTimeout(this._lyricsMarkerTimer);
            this._lyricsMarkerTimer = null;
        }
    }
    /**
     * Logs memory snapshot for track-finish diagnostics when enabled.
     */
    _traceTrackFinishMemory(stage) {
        if (!trackFinishMemoryTraceEnabled)
            return;
        const m = process.memoryUsage();
        const toMB = (value) => (value / 1024 / 1024).toFixed(2);
        logger('debug', 'Player', `[MEM][TrackFinish][${this.guildId}] ${stage} rss=${toMB(m.rss)}MB heapUsed=${toMB(m.heapUsed)}MB heapTotal=${toMB(m.heapTotal)}MB external=${toMB(m.external)}MB arrayBuffers=${toMB(m.arrayBuffers)}MB`);
    }
    /**
     * Destroys and dereferences current audio stream to avoid lingering references.
     */
    _cleanupCurrentAudioStream(context, preserveCrossfade = false) {
        this._destroyCrossfadeResources(preserveCrossfade);
        logger('debug', 'Player', `[Cleanup] Triggering stream cleanup for guild ${this.guildId}. Context: ${context}`);
        const conn = this.connection;
        conn?.cancelPlaybackTimers?.();
        const mls = this.connection?.mlsSession;
        if (mls?._pendingKeyPackage)
            mls._pendingKeyPackage = null;
        const audioStream = conn?.audioStream;
        if (this.duckingController) {
            this.duckingController.setStreamControl(null);
            this.duckingController.detach();
        }
        if (this._currentResource) {
            try {
                this._currentResource.destroy();
            }
            catch (err) {
                logger('debug', 'Player', `Resource destroy failed during ${context} for guild ${this.guildId}: ${err?.message ?? String(err)}`);
            }
            this._currentResource = null;
        }
        if (!audioStream) {
            return;
        }
        try {
            audioStream._cleanupListeners?.();
        }
        catch {
            // Ignore cleanup errors
        }
        if (audioStream.destroyed) {
            if (conn)
                conn.audioStream = null;
            return;
        }
        try {
            audioStream.destroy?.();
            if (Array.isArray(audioStream.pipes)) {
                for (const pipe of audioStream.pipes) {
                    pipe.destroy?.();
                }
            }
            conn?.udp?.flush?.();
        }
        catch (err) {
            logger('debug', 'Player', `Failed to destroy audio stream during ${context} for guild ${this.guildId}: ${err?.message ?? String(err)}`);
        }
        finally {
            if (conn)
                conn.audioStream = null;
        }
    }
    _cleanupSSRCStreams(conn) {
        if (!conn?.ssrcs)
            return;
        for (const entry of conn.ssrcs.values()) {
            const s = entry?.stream;
            if (s && !s.destroyed) {
                s.resume();
                s.destroy?.();
            }
        }
    }
    /**
     * Emits TRACK_START and related events after resolving Holo tracks.
     */
    async _emitTrackStart() {
        const trackToEmit = await this._resolveTrackForEvent(this.track);
        this.holoTrack = trackToEmit;
        const format = this.streamInfo?.format;
        const playingQuality = format && typeof format === 'object' && 'itag' in format
            ? (format.itag ?? null)
            : null;
        this.emitEvent(GatewayEvents.TRACK_START, {
            track: trackToEmit,
            playingQuality
        });
        this.nodelink.pluginManager?.callHook('onTrackStart', this.guildId, trackToEmit);
        if (trackToEmit?.info?.sourceName === 'eternalbox') {
            const info = trackToEmit.info;
            const pluginInfo = (trackToEmit.pluginInfo ?? {});
            const spotify = pluginInfo.spotify;
            const links = {
                jukeboxPage: info.uri,
                analysisUrl: pluginInfo.analysisUrl || null,
                streamUrl: pluginInfo.streamUrl || null,
                ogAudioSource: pluginInfo.ogAudioSource || null,
                spotifyUrl: spotify?.url || info.uri || null
            };
            this.emitEvent(GatewayEvents.ETERNALBOX_INFO, {
                track: trackToEmit,
                eternalbox: {
                    id: info.identifier,
                    service: pluginInfo.service || null,
                    analysisSummary: pluginInfo.analysisSummary || null,
                    spotify: pluginInfo.spotify || null,
                    links
                }
            });
        }
        if (this.isLyricsSubscribed) {
            await this._loadLyrics();
        }
    }
    /**
     * Emits TRACK_END event and cleans up mixer layers.
     */
    _emitTrackEnd(reason, extra = {}) {
        const trackToEmit = this.holoTrack || this.track;
        this.emitEvent(GatewayEvents.TRACK_END, {
            track: trackToEmit,
            reason: reason,
            ...extra
        });
        this.nodelink.pluginManager?.callHook('onTrackEnd', this.guildId, trackToEmit, reason);
        if (this.audioMixer?.autoCleanup) {
            this.audioMixer.clearLayers('MAIN_ENDED');
        }
    }
    /**
     * Resolves optional Holo track data for events.
     */
    async _resolveTrackForEvent(track) {
        if (!track)
            return null;
        if (!this.nodelink.options.experimental.enableHoloTracks) {
            return track;
        }
        try {
            const source = this.nodelink.sources.getSource(track.info.sourceName);
            const resolveHoloTrack = source?.resolveHoloTrack;
            if (resolveHoloTrack) {
                const holoTrack = await resolveHoloTrack.call(source, track, {
                    fetchChannelInfo: this.nodelink.options.search.fetchChannelInfo,
                    resolveExternalLinks: this.nodelink.options.search.resolveExternalLinks
                });
                return holoTrack || track;
            }
        }
        catch (err) {
            const error = err;
            logger('warn', 'Player', `Failed to resolve Holo track: ${error.message}`);
        }
        return track;
    }
    /**
     * Calculates the real playback position considering timescale filters.
     */
    _getTimescale() {
        const filterSettings = this.filters.filters;
        const timescale = filterSettings?.timescale || {};
        return {
            speed: typeof timescale.speed === 'number' ? timescale.speed : 1.0,
            rate: typeof timescale.rate === 'number' ? timescale.rate : 1.0
        };
    }
    _realPosition() {
        const audioStream = this._getAudioStream();
        const packets = this.connection?.statistics?.packetsExpected ?? this._lyricsBasePackets;
        const deltaPackets = Math.max(0, packets - this._lyricsBasePackets);
        const tapeLagDelta = Math.max(0, (audioStream?.getTapeLagMs?.() ?? 0) - this._tapeBaseLagMs);
        const tapeRate = audioStream?.getTapeRate?.() ?? 1.0;
        if (tapeLagDelta > 0 || tapeRate < 0.999) {
            const effectiveOutputMs = Math.max(0, deltaPackets * 20 - tapeLagDelta);
            return (this._lyricsBasePosition + effectiveOutputMs * this._getTimescaleSpeed());
        }
        const playbackSpeed = audioStream?.getEffectiveRate?.() ?? this._getTimescaleSpeed();
        return this._lyricsBasePosition + deltaPackets * 20 * playbackSpeed;
    }
    _getTimescaleSpeed() {
        const settings = (this.filters.filters ?? this.filters);
        const timescale = settings.timescale || {};
        return (timescale.speed ?? 1.0) * (timescale.rate ?? 1.0);
    }
    /**
     * Captures current position and packet count as a new baseline.
     * Call whenever playback speed changes (filters, tape, scratch).
     */
    _snapshotPosition() {
        if (!this.connection?.audioStream)
            return;
        const audioStream = this._getAudioStream();
        this._lyricsBasePosition = this._realPosition();
        this._lyricsBasePackets = this.connection.statistics?.packetsExpected ?? 0;
        this._tapeBaseLagMs = audioStream?.getTapeLagMs?.() ?? 0;
    }
    /**
     * Fetches an audio resource for playback.
     */
    async _fetchResource(info, urlData, startTime, returnPCM = false, float32PCMOutput = false, isBackgroundAnalysis = false, signal) {
        if (this.nodelink.options?.playback.mix?.enabled !== false) {
            await this._ensureAudioMixer();
        }
        await getStreamProcessor();
        const audioResourceFactory = createAudioResource;
        if (!audioResourceFactory) {
            return { exception: { message: 'Stream processor not initialized' } };
        }
        const isAuxiliaryResource = returnPCM || isBackgroundAnalysis;
        const additionalData = {
            ...urlData.additionalData,
            ...(startTime !== undefined ? { startTime, position: startTime } : {}),
            guildId: this.guildId,
            ...(isAuxiliaryResource
                ? {}
                : {
                    positionCallback: (positionMs) => {
                        if (!Number.isFinite(positionMs) || positionMs < 0)
                            return;
                        this.position = positionMs;
                    },
                    // specific to sabr protocol for now
                    playbackPaused: () => this.isPaused
                })
        };
        const resolvedUrlData = {
            ...urlData,
            additionalData
        };
        const track = resolvedUrlData?.newTrack
            ? resolvedUrlData?.newTrack?.info
            : info;
        logger('debug', 'Player', `Fetching stream resource from source for guild ${this.guildId}`, {
            source: track.sourceName,
            url: resolvedUrlData.url
        });
        const extraData = additionalData;
        if (resolvedUrlData.format &&
            typeof resolvedUrlData.format === 'string' &&
            !extraData.__resolvedFormat) {
            extraData.__resolvedFormat = resolvedUrlData.format;
        }
        if (resolvedUrlData.isLive !== undefined &&
            extraData.isLive === undefined) {
            extraData.isLive = resolvedUrlData.isLive;
        }
        if (resolvedUrlData.isEncrypted !== undefined &&
            extraData.isEncrypted === undefined) {
            extraData.isEncrypted = resolvedUrlData.isEncrypted;
        }
        signal?.throwIfAborted();
        if (signal && (extraData.youtubePlayback || track.sourceName === 'deezer'))
            extraData.signal = signal;
        const fetched = await this.nodelink.sources.getTrackStream(track, resolvedUrlData.url, resolvedUrlData.protocol, additionalData);
        if (signal?.aborted) {
            fetched.stream?.destroy();
            signal.throwIfAborted();
        }
        if (fetched.exception) {
            logger('error', 'Player', `Stream resource fetch failed for guild ${this.guildId}`, fetched.exception);
            return fetched;
        }
        logger('debug', 'Player', `Successfully fetched stream resource for guild ${this.guildId}`);
        const fetchedStream = fetched.stream;
        if (fetchedStream.errored) {
            return { exception: { message: fetchedStream.errored.message } };
        }
        const totalBytesRaw = resolvedUrlData.additionalData?.contentLength ?? null;
        const totalBytesNum = Number(totalBytesRaw);
        if (!isAuxiliaryResource) {
            this.profilerStreamStats = {
                downloadedBytes: 0,
                totalBytes: Number.isFinite(totalBytesNum) && totalBytesNum > 0
                    ? totalBytesNum
                    : null,
                lastChunkAt: null
            };
        }
        let streamForResource = fetchedStream;
        if (fetchedStream.on) {
            const eventStream = fetchedStream;
            const profilerTap = new PassThrough({ highWaterMark: 16 * 1024 });
            const profilerHandler = (chunk) => {
                const size = typeof chunk === 'string'
                    ? Buffer.byteLength(chunk)
                    : Number(chunk?.length || 0);
                if (size > 0)
                    this.profilerStreamStats.downloadedBytes += size;
                this.profilerStreamStats.lastChunkAt = Date.now();
            };
            profilerTap.on('data', profilerHandler);
            const forwardSourceError = (error) => profilerTap.destroy(error);
            fetchedStream.on('error', forwardSourceError);
            streamForResource = fetchedStream.pipe(profilerTap);
            profilerTap._sourceStream =
                fetchedStream;
            const seekControl = fetchedStream;
            const beginSeekHandoff = seekControl.beginSeekHandoff;
            if (beginSeekHandoff) {
                ;
                profilerTap.beginSeekHandoff = () => beginSeekHandoff();
            }
            const cancelSeekHandoff = seekControl.cancelSeekHandoff;
            if (cancelSeekHandoff) {
                ;
                profilerTap.cancelSeekHandoff = () => cancelSeekHandoff();
            }
            const eternalboxHandler = (data) => {
                this.emitEvent(GatewayEvents.ETERNALBOX_JUMP, {
                    track: this.holoTrack || this.track,
                    eternalbox: data
                });
            };
            const icyHandler = (data) => {
                if (isAuxiliaryResource || this.track?.info !== info || signal?.aborted)
                    return;
                this.emitEvent(GatewayEvents.STREAM_METADATA, {
                    track: this.holoTrack || this.track,
                    stream: data
                });
            };
            eventStream.on?.('eternalboxJump', eternalboxHandler);
            eventStream.on?.('icyMetadata', icyHandler);
            const currentMetadata = latestIcyMetadata.get(fetchedStream);
            if (currentMetadata)
                icyHandler(currentMetadata);
            let listenersCleaned = false;
            const cleanupListeners = () => {
                if (listenersCleaned)
                    return;
                listenersCleaned = true;
                eventStream.off?.('eternalboxJump', eternalboxHandler);
                eventStream.off?.('icyMetadata', icyHandler);
                fetchedStream.off('error', forwardSourceError);
                profilerTap.off('data', profilerHandler);
                streamForResource.off('close', cleanupListeners);
                streamForResource.off('error', cleanupListeners);
                streamForResource.off('end', cleanupListeners);
                const src = profilerTap
                    ._sourceStream;
                if (src && !src.destroyed) {
                    try {
                        src.destroy();
                    }
                    catch { }
                }
                delete profilerTap._sourceStream;
                if (!profilerTap.destroyed) {
                    try {
                        profilerTap.destroy();
                    }
                    catch { }
                }
            };
            streamForResource.on('close', cleanupListeners);
            streamForResource.on('error', cleanupListeners);
            streamForResource.on('end', cleanupListeners);
            streamForResource._cleanupListeners = cleanupListeners;
        }
        const source = this.nodelink.sources?.getSource?.(info.sourceName);
        const isVolProtectedSupport = source?.isVolProtectedSupport !== false;
        const effectiveProcessingMode = !isVolProtectedSupport
            ? 'legacy'
            : this.getAudioProcessingMode(info);
        const effectiveFloat32Output = !isVolProtectedSupport
            ? false
            : float32PCMOutput;
        const resource = audioResourceFactory(this.guildId, streamForResource, fetched.type || resolvedUrlData.format, this.nodelink, this.filters, returnPCM ? 1 : this.volumePercent / 100, returnPCM || !isVolProtectedSupport ? null : this.audioMixer, returnPCM, returnPCM ? false : this.loudnessNormalizer, !returnPCM && this._getCrossfadeConfig() !== null, effectiveProcessingMode, effectiveFloat32Output, track.sourceName === 'http' ? resolvedUrlData.url : undefined);
        return { stream: resource };
    }
    /**
     * Sends player state updates to the client.
     */
    _sendUpdate() {
        if (!this.connection ||
            (this.isPaused && !this._fadeTimers.pause) ||
            this.connStatus === 'destroyed' ||
            this.destroying)
            return false;
        const position = this._realPosition();
        const threshold = this.nodelink.options.playback.trackStuckThresholdMs ?? 0;
        if (threshold > 0 &&
            !this.isUpdatingTrack &&
            !this._isStopping &&
            this.track &&
            !this._isResuming &&
            !this.isPaused &&
            this.connStatus === 'connected') {
            if (this._lastPosition === position) {
                this._stuckTime +=
                    this.nodelink.options.playback.playerUpdateInterval ?? 0;
                if (this._stuckTime >= threshold && !this._isRecovering) {
                    const stuckTime = this._stuckTime;
                    this._stuckTime = 0;
                    const pipelineStream = this._getAudioStream();
                    if (pipelineStream?.isPipelineFinished?.()) {
                        logger('debug', 'Player', `Player for guild ${this.guildId} is starving but the network stream has finished. Treating as natural trackEnd.`);
                        this.connection.stop(EndReasons.FINISHED);
                        return false;
                    }
                    if (this.streamInfo?.format === 'mp4') {
                        logger('error', 'Player', `Player for guild ${this.guildId} is stuck on an MP4 track. Emitting TRACK_STUCK without recovery.`);
                        this.emitEvent(GatewayEvents.TRACK_STUCK, {
                            guildId: this.guildId,
                            track: this.track,
                            thresholdMs: threshold,
                            reason: 'Playback of MP4 track is stuck'
                        });
                        this.nodelink.pluginManager?.callHook('onTrackStuck', this.guildId, this.track, threshold, 'Playback of MP4 track is stuck');
                        this.stop();
                        return false;
                    }
                    if (!this.track.info.isSeekable) {
                        if (this.profilerStreamStats.lastChunkAt &&
                            Date.now() - this.profilerStreamStats.lastChunkAt < threshold) {
                            this._stuckTime = 0;
                            return true;
                        }
                        logger('warn', 'Player', `Player for guild ${this.guildId} is stuck on a non-seekable track. Stopping track.`);
                        this.emitEvent(GatewayEvents.TRACK_STUCK, {
                            guildId: this.guildId,
                            track: this.track,
                            thresholdMs: threshold,
                            reason: 'Track is not seekable'
                        });
                        this.stop();
                        return false;
                    }
                    // reason for this special check:
                    // monochrome does not send 200ms of the final segment (or tidal, idk) so the player thinks its gonna be a recovery
                    // this fixes it by treating as a natural "trackEnd"
                    // for example: an audio is 200000ms long, it will only play until 199800ms before triggering a recovery
                    const trackLength = this.track.info.length;
                    const audioStream = this._getAudioStream();
                    const playbackSpeed = audioStream?.getEffectiveRate?.() ?? this._getTimescaleSpeed();
                    const endThreshold = playbackSpeed < 1.0 ? 5000 : 2000;
                    if (trackLength > 0 && position >= trackLength - endThreshold) {
                        logger('debug', 'Player', `Player for guild ${this.guildId} is near track end (${position}/${trackLength}ms). Treating as natural finish instead of stuck.`);
                        this.connection.stop(EndReasons.FINISHED);
                        return false;
                    }
                    if (this.stuckRecoveryCount >= Player.MAX_STUCK_RECOVERY_ATTEMPTS) {
                        logger('error', 'Player', `Player for guild ${this.guildId} exceeded max recovery attempts (${Player.MAX_STUCK_RECOVERY_ATTEMPTS}). Stopping track.`);
                        this.emitEvent(GatewayEvents.TRACK_STUCK, {
                            guildId: this.guildId,
                            track: this.track,
                            thresholdMs: threshold,
                            reason: 'Max recovery attempts exceeded'
                        });
                        this.stop();
                        return false;
                    }
                    logger('warn', 'Player', `Player for guild ${this.guildId} is stuck. Attempting to recover... (attempt ${this.stuckRecoveryCount + 1}/${Player.MAX_STUCK_RECOVERY_ATTEMPTS})`, {
                        lastPosition: this._lastPosition,
                        currentPosition: position,
                        stuckTime: stuckTime,
                        threshold: threshold,
                        connStatus: this.connStatus,
                        lastStreamDataTime: this._lastStreamDataTime > 0
                            ? new Date(this._lastStreamDataTime).toISOString()
                            : 'never',
                        statistics: this.connection?.statistics
                    });
                    this._isRecovering = true;
                    this.stuckRecoveryCount++;
                    this._positionAtRecoveryStart = position;
                    if (this.track.info.identifier && this.track.info.sourceName) {
                        this.nodelink.trackCacheManager?.delete(this.track.info.sourceName, this.track.info.identifier);
                    }
                    const isStream = this.track.info.isStream;
                    const recoveryPosition = isStream ? 0 : this._lastPosition;
                    const recoveryTrack = this.track;
                    this.seek(recoveryPosition, this.track.endTime, true)
                        .then((success) => {
                        /* INFO: Recovery belongs to the track that started it, even when the replacement plays the same song. */
                        if (this.destroying || this.track !== recoveryTrack)
                            return;
                        if (success) {
                            logger('info', 'Player', `Player for guild ${this.guildId} recovered successfully.`);
                        }
                        else {
                            logger('error', 'Player', `Player for guild ${this.guildId} recovery failed. Stopping track.`);
                            this.emitEvent(GatewayEvents.TRACK_STUCK, {
                                guildId: this.guildId,
                                track: this.track,
                                thresholdMs: threshold,
                                reason: 'Recovery attempt failed'
                            });
                            this.stop();
                        }
                        this._isRecovering = false;
                    })
                        .catch((err) => {
                        if (this.destroying || this.track !== recoveryTrack)
                            return;
                        logger('error', 'Player', `Player for guild ${this.guildId} recovery attempt threw an error: ${err.message}. Stopping track.`);
                        this.emitEvent(GatewayEvents.TRACK_STUCK, {
                            guildId: this.guildId,
                            track: this.track,
                            thresholdMs: threshold,
                            reason: `Recovery attempt failed: ${err.message}`
                        });
                        this.stop();
                        this._isRecovering = false;
                    });
                }
            }
            else {
                this._stuckTime = 0;
                this._isRecovering = false;
            }
        }
        if (position !== this._lastPosition) {
            this._lastStreamDataTime = Date.now();
            if (this.stuckRecoveryCount > 0) {
                const meaningfulAdvance = 2000;
                if (position - this._positionAtRecoveryStart >= meaningfulAdvance) {
                    this.stuckRecoveryCount = 0;
                }
            }
        }
        this._lastPosition = position;
        this._syncLyrics();
        if (this.sponsorBlock.enabled &&
            !this.isPaused &&
            this.track &&
            !this._isResuming &&
            !this._isRecovering &&
            !this._isSeeking) {
            const segment = this.sponsorBlock.segments.find((s) => this.sponsorBlock.categories.includes(s.category) &&
                this.sponsorBlock.actionTypes.includes(s.actionType) &&
                position + this.sponsorBlock.skipMarginMs >= s.start &&
                position < s.end &&
                this.sponsorBlock.lastSkippedUuid !== s.uuid);
            if (segment) {
                this.sponsorBlock.lastSkippedUuid = segment.uuid;
                const skippedMs = segment.end - position;
                logger('info', 'Player', `[SponsorBlock][${this.guildId}] Skipping segment: uuid=${segment.uuid} category=${segment.category} start=${segment.start}ms end=${segment.end}ms (Skipped: ${skippedMs}ms) for video ${this.track.info.identifier}`);
                this.seek(segment.end)
                    .then((success) => {
                    if (success) {
                        logger('debug', 'Player', `[SponsorBlock][${this.guildId}] Successfully jumped to ${segment.end}ms`);
                        this.emitEvent(GatewayEvents.SPONSORBLOCK_SEGMENT_SKIPPED, {
                            track: this.track,
                            segment
                        });
                    }
                    else {
                        logger('warn', 'Player', `[SponsorBlock][${this.guildId}] Failed to jump to ${segment.end}ms for segment ${segment.uuid}`);
                        // fallback: temporarily mute or un-stick if it fails
                        this.sponsorBlock.lastSkippedUuid = null;
                    }
                })
                    .catch((err) => {
                    logger('error', 'Player', `[SponsorBlock][${this.guildId}] Error while seeking to segment end:`, err);
                    this.sponsorBlock.lastSkippedUuid = null;
                });
                return true;
            }
        }
        if (this._isSeeking)
            return true;
        this.session.socket.send(JSON.stringify({
            op: GatewayEvents.PLAYER_UPDATE,
            guildId: this.guildId,
            state: {
                time: Date.now(),
                position,
                connected: this.connStatus === 'connected',
                ping: this.connection && this.connection.ping >= 0
                    ? this.connection.ping
                    : 0
            }
        }));
        return true;
    }
    /**
     * Starts playback for the current track.
     */
    _cancelPlaybackOpening() {
        this._playbackRevision++;
        this._playbackOpening?.abort();
    }
    async _connectAndPlayStream(urlData, position, cleanupReason, fadingAction, playLogMessage, preserveQueuedCrossfade = false, suppressErrorEvents = false) {
        this._playbackOpening?.abort();
        const opening = new AbortController();
        this._playbackOpening = opening;
        try {
            return await this._openAndPlayStream(opening.signal, urlData, position, cleanupReason, fadingAction, playLogMessage, preserveQueuedCrossfade, suppressErrorEvents);
        }
        catch (error) {
            if (opening.signal.aborted)
                return false;
            throw error;
        }
        finally {
            if (this._playbackOpening === opening)
                this._playbackOpening = undefined;
        }
    }
    async _openAndPlayStream(signal, urlData, position, cleanupReason, fadingAction, playLogMessage, preserveQueuedCrossfade, suppressErrorEvents) {
        if (!this.track)
            return false;
        const playbackTrack = this.track;
        if (!this.connection) {
            this._initConnection();
        }
        if (!this._isVoiceReady()) {
            this._ensureVoiceConnection();
        }
        if (!this._isVoiceReady()) {
            logger('debug', 'Player', `Waiting for voice connection to be ready for guild ${this.guildId}`);
            try {
                await this.waitEvent('stateChange', (s) => s.status === 'connected' && !!this.connection?.udpInfo?.secretKey, undefined, undefined, signal);
            }
            catch (err) {
                if (signal.aborted)
                    return false;
                logger('warn', 'Player', `Timeout or error while waiting for voice connection on guild ${this.guildId}:`, err);
            }
        }
        if (signal.aborted || this.destroying || this.track !== playbackTrack)
            return false;
        if (!this.connection || !this._isVoiceReady()) {
            if (!suppressErrorEvents) {
                this._onError(new Error(`Voice connection timed out for guild ${this.guildId} (missing UDP info).`, { cause: 'VOICE_CONNECTION_TIMEOUT' }));
            }
            return false;
        }
        const resolvedSourceName = urlData.newTrack?.info
            ?.sourceName ?? this.track.info.sourceName;
        const unsupportedSeekSources = ['local', 'deezer'];
        const seekEligible = position > 0 &&
            !!urlData.url &&
            !unsupportedSeekSources.includes(resolvedSourceName) &&
            !isWebmYouTubePlayback(resolvedSourceName, urlData) &&
            urlData.protocol !== 'sabr' &&
            urlData.protocol !== 'hls' &&
            urlData.protocol !== 'dash';
        const seekUrl = seekEligible ? urlData.url : undefined;
        if (seekUrl) {
            await getStreamProcessor();
            if (signal.aborted || this.destroying || this.track !== playbackTrack)
                return false;
        }
        let resource;
        if (seekUrl && createSeekeableAudioResource) {
            logger('debug', 'Player', `Seeking with Seekeable to ${position}ms for guild ${this.guildId}`);
            const source = this.nodelink.sources?.getSource?.(playbackTrack.info.sourceName);
            const isVolProtectedSupport = source?.isVolProtectedSupport !== false;
            const seekResult = await createSeekeableAudioResource(this.guildId, seekUrl, position, this.track?.endTime, this.nodelink, this.filters, this, this.volumePercent / 100, !isVolProtectedSupport ? null : this.audioMixer, false, this.loudnessNormalizer, this._getCrossfadeConfig() !== null, !isVolProtectedSupport
                ? 'legacy'
                : this.getAudioProcessingMode(playbackTrack.info));
            if (signal.aborted || this.destroying || this.track !== playbackTrack) {
                if (!('exception' in seekResult))
                    seekResult.destroy();
                return false;
            }
            if ('exception' in seekResult) {
                logger('error', 'Player', `Seekeable resource creation failed for guild ${this.guildId}: ${seekResult.exception.message}. Falling back to old method.`);
            }
            else {
                resource = seekResult;
            }
        }
        if (!resource) {
            const fetched = await this._fetchResource(this.track.info, urlData, position, false, false, false, signal);
            if (signal.aborted || this.destroying || this.track !== playbackTrack) {
                if (!('exception' in fetched))
                    fetched.stream.destroy();
                return false;
            }
            if ('exception' in fetched) {
                if (!suppressErrorEvents) {
                    const err = new Error(fetched.exception.message);
                    this._onError(err);
                }
                return false;
            }
            resource = fetched.stream;
        }
        this._cleanupCurrentAudioStream(cleanupReason, preserveQueuedCrossfade);
        if (this.volumePercent !== 100) {
            resource.setVolume(this.volumePercent / 100);
        }
        this._fading(fadingAction, { resource });
        this.setFilters(this.filters);
        logger('debug', 'Player', playLogMessage);
        this._currentResource = resource;
        this._resetAudioConsumptionBaseline(position);
        this.connection.play(resource);
        // Connect ducking controller to the new audio stream
        if (this.duckingController && resource.fadeTo) {
            this.duckingController.attach(this.connection);
            this.duckingController.setStreamControl({
                fadeTo: (volume, durationMs, curve) => resource.fadeTo?.(volume, durationMs, curve)
            });
        }
        await this.waitEvent('playerStateChange', (s) => s.status === 'playing', undefined, resource.stream ?? undefined, signal);
        if (signal.aborted || this.destroying || this.track !== playbackTrack)
            return false;
        this._lyricsBasePosition = position;
        this._lyricsBasePackets = this.connection?.statistics?.packetsExpected ?? 0;
        this._tapeBaseLagMs = 0;
        return true;
    }
    async _startPlayback(startTime = 0) {
        if (!this.track)
            return false;
        const playbackTrack = this.track;
        const revision = this._playbackRevision;
        const isStale = () => this.destroying ||
            this.track !== playbackTrack ||
            revision !== this._playbackRevision;
        const trackInfo = {
            ...this.track.info,
            audioTrackId: this.track.audioTrackId
        };
        const urlData = await this.nodelink.sources
            .getTrackUrl(trackInfo, undefined, this._isRecovering)
            .catch((error) => {
            if (isStale())
                return null;
            throw error;
        });
        /* INFO: URL resolution may finish after a replacement track has already started. */
        if (!urlData || isStale())
            return false;
        if (urlData.newTrack?.info &&
            urlData.newTrack.info.identifier !== trackInfo.identifier) {
            this.track.pluginInfo = {
                ...(this.track.pluginInfo || {}),
                mirroredTrack: urlData.newTrack.info
            };
        }
        this.streamInfo = { ...urlData, trackInfo: this.track.info };
        logger('debug', 'Player', `Got track URL for guild ${this.guildId}`, {
            urlData
        });
        if (urlData.exception) {
            const err = new Error(urlData.exception.message);
            this._onError(err);
            return false;
        }
        const result = await this._connectAndPlayStream(urlData, startTime, 'start-playback', 'trackStartArm', `Playing resource for guild ${this.guildId}`, true).catch((error) => {
            if (isStale())
                return false;
            throw error;
        });
        if (isStale() || !result)
            return false;
        this._fading('trackEndSchedule', { startPosition: startTime || 0 });
        this._stuckTime = 0;
        if (this.nextTrack && this.nextResourceIsCrossfade) {
            const audioStream = this._getAudioStream();
            if (audioStream?.hasCrossfade?.() ??
                Boolean(audioStream?.prepareCrossfade)) {
                this._scheduleCrossfadePreparation(startTime || 0);
            }
            else {
                const pendingNext = this.nextTrack;
                this.nextResourceIsCrossfade = false;
                this.nextTrack = null;
                void this.preload(pendingNext);
            }
        }
        if (this.track.info.sourceName === 'youtube' ||
            this.track.info.sourceName === 'ytmusic') {
            this.sponsorBlock.segments = [];
            this.sponsorBlock.lastSkippedUuid = null;
            const videoId = this.track.info.identifier;
            const sbConfig = this.nodelink.options.playback.sponsorblock;
            if (this.sponsorBlock.enabled) {
                logger('debug', 'Player', `[SponsorBlock][${this.guildId}] Initiating segment fetch for video ${videoId}`);
                const { fetchSponsorBlockSegments } = await import('../utils.js');
                if (isStale())
                    return false;
                fetchSponsorBlockSegments(videoId, this.sponsorBlock.categories, this.sponsorBlock.actionTypes, sbConfig?.api)
                    .then((segments) => {
                    if (isStale()) {
                        logger('debug', 'Player', `[SponsorBlock][${this.guildId}] Ignoring fetched segments for ${videoId} (track changed or player destroyed)`);
                        return;
                    }
                    this.sponsorBlock.segments = segments;
                    logger('info', 'Player', `[SponsorBlock][${this.guildId}] Applied ${segments.length} segments for video ${videoId}`);
                    if (segments.length > 0) {
                        this.emitEvent(GatewayEvents.SPONSORBLOCK_SEGMENTS_LOADED, {
                            segments
                        });
                        // Immediate check after load
                        this._sendUpdate();
                    }
                })
                    .catch((err) => {
                    logger('error', 'Player', `[SponsorBlock][${this.guildId}] Error fetching segments for ${videoId}:`, err);
                });
            }
            else {
                logger('debug', 'Player', `[SponsorBlock][${this.guildId}] Auto-skip disabled, skipping segment fetch for ${videoId}`);
            }
        }
        return true;
    }
    /**
     * Starts playback for the provided track payload.
     *
     * @param payload - Track data plus playback options.
     * @param payload.noReplace - When true, keeps the currently loaded track.
     * @param payload.startTime - Initial seek position in milliseconds.
     * @param payload.endTime - Optional end time to truncate playback.
     * @returns True when the request is accepted (actual start is async).
     */
    async play({ encoded, info, userData, audioTrackId, noReplace = false, startTime, endTime = 0 }) {
        logger('debug', 'Player', `[Action: play] Method invoked for guild ${this.guildId} with track ${info.identifier}`);
        /* INFO: replaces even an identical track unless noReplace protects the loaded track, including pending playback. Compatibility reasons. */
        if (noReplace && this.track) {
            logger('debug', 'Player', `play() aborted for guild ${this.guildId} due to noReplace=true and a loaded track`);
            return false;
        }
        return new Promise((resolve) => {
            this.isUpdatingTrack = true;
            try {
                if (this.destroying) {
                    logger('debug', 'Player', `play() aborted for guild ${this.guildId} because player is destroying`);
                    this.isUpdatingTrack = false;
                    return resolve(false);
                }
                logger('debug', 'Player', `play() called for guild ${this.guildId}`, {
                    encoded,
                    noReplace,
                    startTime,
                    endTime,
                    track: info
                });
                this._preloadGeneration += 1;
                this._cancelPlaybackOpening();
                if (this.track) {
                    this._emitTrackEnd(EndReasons.REPLACED);
                    this._cleanupCurrentAudioStream('track-replaced');
                }
                this._lastStreamDataTime = 0;
                /* INFO: New tracks start with their own operation state; stale callbacks no longer reset these flags. */
                this._isRecovering = false;
                this._isSeeking = false;
                this.track = {
                    encoded,
                    info,
                    pluginInfo: {},
                    endTime,
                    userData: userData ?? {},
                    audioTrackId
                };
                this._fading('reset');
                if (!this.voice.endpoint || !this.voice.token) {
                    logger('debug', 'Player', `No voice state for guild ${this.guildId}, track is enqueued and will play when voice state is provided.`);
                    this.isUpdatingTrack = false;
                    return resolve(true);
                }
                const playbackTrack = this.track;
                this._startPlayback(startTime !== undefined
                    ? startTime === 0 && this.position < 1000
                        ? 0
                        : startTime
                    : 0)
                    .catch((err) => this._onError(err))
                    .finally(() => {
                    if (this.track === playbackTrack)
                        this.isUpdatingTrack = false;
                });
                return resolve(true);
            }
            catch (e) {
                this.isUpdatingTrack = false;
                this._onError(e);
                return resolve(false);
            }
        });
    }
    /**
     * Performs a seek operation to the requested position.
     *
     * @param position - Target position in milliseconds. Uses current position when omitted.
     * @param endTime - Optional end time to enforce after the seek.
     * @returns True when the seek succeeds; false otherwise.
     */
    async seek(position, endTime, forceLegacy = false) {
        logger('debug', 'Player', `[Action: seek] Method invoked for guild ${this.guildId} with target position: ${position}ms`);
        if (this.destroying || !this.track) {
            logger('debug', 'Player', `[Action: seek] Aborted for guild ${this.guildId}: destroying=${this.destroying}, hasTrack=${!!this.track}`);
            return false;
        }
        const seekTrack = this.track;
        if (!this.track.info.isSeekable && !this.track.info.isStream)
            return false;
        const streamFormat = typeof this.streamInfo?.format === 'string'
            ? this.streamInfo.format.toLowerCase()
            : '';
        if (streamFormat.includes('flac')) {
            logger('warn', 'Player', `Seeking not supported for FLAC stream on guild ${this.guildId}`);
            return false;
        }
        const seekPosition = position ?? this._realPosition();
        if (seekPosition === 0 &&
            !this._isRecovering &&
            this._realPosition() < 2000) {
            logger('debug', 'Player', 'Ignoring seek to 0 as track has just started.');
            return false;
        }
        if (seekPosition < 0 ||
            (this.track.info.length > 0 && seekPosition > this.track.info.length))
            return false;
        this._cancelFadeTimer('pause');
        this._cancelPlaybackOpening();
        const revision = this._playbackRevision;
        const isStale = () => this.destroying ||
            this.track !== seekTrack ||
            revision !== this._playbackRevision;
        this._isSeeking = true;
        try {
            const sourceName = this.track.info.sourceName;
            const resolvedSourceName = this.streamInfo?.newTrack
                ?.info?.sourceName ?? sourceName;
            const unsupportedSources = ['local', 'deezer'];
            let seekPromise;
            if (!this.streamInfo?.url) {
                logger('debug', 'Player', 'No stream info URL available for seek. awaiting getTrackUrl.');
                await sleep(1600);
                if (isStale())
                    return false;
                if (!this.streamInfo?.url) {
                    logger('debug', 'Player', 'Still no stream info URL available for seek.');
                    if (this.track) {
                        const trackInfo = {
                            ...this.track.info,
                            audioTrackId: this.track.audioTrackId
                        };
                        const urlData = await this.nodelink.sources.getTrackUrl(trackInfo);
                        if (isStale())
                            return false;
                        this.streamInfo = { ...urlData, trackInfo: this.track.info };
                        logger('debug', 'Player', 'Fetched stream info URL for seek after wait.');
                    }
                }
                else {
                    logger('debug', 'Player', 'Stream info URL became available during wait.');
                }
            }
            const source = this.nodelink.sources.getSource(resolvedSourceName);
            const hasSourceLoader = source?.loadStream;
            const canNativeSeek = !!hasSourceLoader &&
                (this.streamInfo?.protocol === 'sabr' ||
                    (sourceName === 'deezer' && resolvedSourceName === 'deezer') ||
                    isWebmYouTubePlayback(resolvedSourceName, this.streamInfo));
            if (forceLegacy) {
                seekPromise = this._legacySeek(seekPosition, endTime === null ? undefined : (endTime ?? this.track.endTime));
            }
            else if (canNativeSeek) {
                seekPromise = this._seekUsingSource(seekPosition, endTime === null ? undefined : (endTime ?? this.track.endTime));
            }
            else if (!unsupportedSources.includes(resolvedSourceName) &&
                this.streamInfo?.url &&
                this.streamInfo.protocol !== 'hls' &&
                this.streamInfo.protocol !== 'dash') {
                seekPromise = this._seekeableSeek(seekPosition, endTime === null ? undefined : (endTime ?? this.track.endTime));
            }
            else {
                seekPromise = this._legacySeek(seekPosition, endTime === null ? undefined : (endTime ?? this.track.endTime));
            }
            const startPosition = this._realPosition();
            const result = await seekPromise;
            if (isStale())
                return false;
            if (result) {
                this.emitEvent(GatewayEvents.SEEK, {
                    position: this.position,
                    duration: this.position - startPosition
                });
                if (this._lyricsMarkerTimer) {
                    clearTimeout(this._lyricsMarkerTimer);
                    this._lyricsMarkerTimer = null;
                }
                if (this.isLyricsSubscribed)
                    this._recalculateLyricsIndex(undefined, undefined, true);
                this._fading('seek');
                this._fading('trackEndSchedule', { startPosition: this.position });
                if (this.nextResourceIsCrossfade) {
                    this._crossfadePreparationSafetyMs = SEEK_CROSSFADE_SAFETY_MS;
                    this._rescheduleCrossfade(this.position);
                    const totalTrackMs = this.track?.endTime && this.track.endTime > 0
                        ? this.track.endTime
                        : this.track?.info.length || 0;
                    const remainingMs = Math.max(0, totalTrackMs - this.position);
                    if (remainingMs <= 40000 && this.track && this.streamInfo) {
                        const currentTrack = this.track;
                        const currentStreamInfo = this.streamInfo;
                        const targetWindowMs = Math.min(25000, Math.max(5000, remainingMs));
                        const windowStartMs = Math.max(0, totalTrackMs - targetWindowMs);
                        const windowDurationMs = Math.min(totalTrackMs - windowStartMs, targetWindowMs + 2000);
                        AutoMixRegistry.getInstance()
                            .requestOutroAnalysis({
                            track: currentTrack,
                            urlData: currentStreamInfo,
                            windowStartMs,
                            windowDurationMs,
                            remainingMs,
                            priority: 'IMMINENT_TRANSITION',
                            triggerSource: `player:${this.guildId}:seekImminent`,
                            fetchResource: (info, uData, wStart, returnPcm) => this._fetchResource(info, uData, wStart, returnPcm, false, true)
                        })
                            .catch(() => { });
                    }
                }
            }
            return result;
        }
        catch (e) {
            if (isStale())
                return false;
            logger('error', 'Player', `Seek failed for guild ${this.guildId}`, e);
            this._onError(e);
            return false;
        }
        finally {
            if (!isStale())
                this._isSeeking = false;
        }
    }
    /**
     * Seeks using source-native capabilities (e.g., SABR/Deezer).
     */
    async _seekUsingSource(position, endTime) {
        if (!this.track)
            return false;
        const seekTrack = this.track;
        const revision = this._playbackRevision;
        const isStale = () => this.destroying ||
            this.track !== seekTrack ||
            revision !== this._playbackRevision;
        logger('debug', 'Player', `Seeking using source (native) to ${position}ms for guild ${this.guildId}`);
        this.position = position;
        this.track.endTime = endTime;
        let reuseUrlData = null;
        let seekHandoff = null;
        if (this.streamInfo?.protocol === 'sabr' && this.connection?.audioStream) {
            const inputStream = this.connection.audioStream?.pipes?.[0];
            const previousSession = await inputStream?.beginSeekHandoff?.();
            if (isStale()) {
                inputStream?.cancelSeekHandoff?.();
                return false;
            }
            if (previousSession) {
                seekHandoff = inputStream?.cancelSeekHandoff
                    ? { cancelSeekHandoff: inputStream.cancelSeekHandoff }
                    : null;
                logger('debug', 'Player', `Extracted SABR session state: rn=${previousSession.requestNumber}, hasCookie=${!!previousSession.nextRequestPolicy?.playbackCookie}`);
                reuseUrlData = {
                    newTrack: this.streamInfo.newTrack,
                    protocol: this.streamInfo.protocol,
                    url: this.streamInfo.url,
                    additionalData: {
                        ...this.streamInfo.additionalData,
                        previousSession,
                        startTime: position
                    }
                };
                logger('debug', 'Player', `Reusing existing SABR streaming URL for seek to maintain session`);
            }
        }
        const trackInfo = {
            ...this.track.info,
            audioTrackId: this.track.audioTrackId
        };
        // Reuse the playing URL when it's a native WebM stream: resolving a
        // fresh URL hits the cipher on every seek. A stale URL just fails
        // here and falls through to the fresh resolve below.
        const seekSourceName = this.streamInfo?.newTrack
            ?.info?.sourceName ?? this.track.info.sourceName;
        if (!reuseUrlData &&
            this.streamInfo?.protocol !== 'sabr' &&
            this.streamInfo?.protocol !== 'hls' &&
            this.streamInfo?.protocol !== 'dash' &&
            isWebmYouTubePlayback(seekSourceName, this.streamInfo) &&
            this.streamInfo?.url) {
            const cachedUrlData = this.streamInfo;
            const cachedResult = await this._connectAndPlayStream(cachedUrlData, position, 'source-seek', 'seekPrepare', `Playing resource for guild ${this.guildId} after source seek (cached URL)`, true, true);
            if (isStale())
                return false;
            if (cachedResult)
                return true;
            logger('debug', 'Player', `Cached URL seek failed for guild ${this.guildId}, resolving fresh URL`);
        }
        const urlData = reuseUrlData || (await this.nodelink.sources.getTrackUrl(trackInfo));
        if (isStale()) {
            seekHandoff?.cancelSeekHandoff();
            return false;
        }
        this.streamInfo = { ...urlData, trackInfo: this.track.info };
        if (urlData.exception) {
            seekHandoff?.cancelSeekHandoff();
            const err = new Error(urlData.exception.message);
            this._onError(err);
            return false;
        }
        try {
            const result = await this._connectAndPlayStream(urlData, position, 'source-seek', 'seekPrepare', `Playing resource for guild ${this.guildId} after source seek`, true);
            if (isStale()) {
                seekHandoff?.cancelSeekHandoff();
                return false;
            }
            if (!result)
                seekHandoff?.cancelSeekHandoff();
            return result;
        }
        catch (error) {
            seekHandoff?.cancelSeekHandoff();
            throw error;
        }
    }
    /**
     * Seeks using seekable-stream helper for compatible sources.
     */
    async _seekeableSeek(position, endTime) {
        if (!this.track)
            return false;
        const seekTrack = this.track;
        if (this.nodelink.options?.playback.mix?.enabled !== false) {
            await this._ensureAudioMixer();
            if (this.destroying || this.track !== seekTrack)
                return false;
        }
        await getStreamProcessor();
        if (this.destroying || this.track !== seekTrack)
            return false;
        const seekResourceFactory = createSeekeableAudioResource;
        if (!seekResourceFactory) {
            return this._legacySeek(position, endTime);
        }
        logger('debug', 'Player', `Seeking with Seekeable to ${position}ms for guild ${this.guildId}`);
        this.position = position;
        try {
            let url = this.streamInfo?.url;
            // Refresh YouTube URL before seek: mid-stream rotation updates
            // _streamChunkedHttp's currentUrl but player.streamInfo stays stale.
            // Re-resolving ensures seekable-stream fetches from the healthy client
            // (example: VisionOs after AndroidVR 403s) at the exact position.
            // Also needs to be the resolvedSourceName because it can be a mirror (spotify -> yt example.)
            const resolvedSourceName = this.streamInfo?.newTrack?.info?.sourceName ||
                this.track?.info?.sourceName;
            const isYouTubeStream = !!url &&
                resolvedSourceName &&
                ['youtube', 'ytmusic'].includes(resolvedSourceName);
            if (isYouTubeStream) {
                try {
                    const youtubeTrackInfo = this.streamInfo?.newTrack?.info
                        ? {
                            ...this.streamInfo.newTrack.info,
                            audioTrackId: this.track?.audioTrackId
                        }
                        : {
                            ...this.track?.info,
                            audioTrackId: this.track?.audioTrackId
                        };
                    const fresh = await this.nodelink.sources.getTrackUrl(youtubeTrackInfo, undefined, true);
                    if (this.destroying || this.track !== seekTrack)
                        return false;
                    if (!fresh.exception && fresh.url && this.track) {
                        const oldUrl = url;
                        this.streamInfo = {
                            ...fresh,
                            trackInfo: this.track.info
                        };
                        url = fresh.url;
                        logger('debug', 'Player', `Refreshed YouTube URL for seek to ${position}ms for guild ${this.guildId} (old c=${oldUrl.match(/[?&]c=([^&]+)/)?.[1] || '?'}, new c=${fresh.url.match(/[?&]c=([^&]+)/)?.[1] || '?'})`);
                    }
                    else if (fresh.exception) {
                        logger('debug', 'Player', `YouTube URL refresh for seek returned exception: ${fresh.exception.message}`);
                    }
                }
                catch (e) {
                    logger('debug', 'Player', `YouTube URL refresh for seek threw: ${e.message}`);
                }
            }
            if (this.destroying || this.track !== seekTrack)
                return false;
            if (!url)
                return false;
            const source = this.nodelink.sources?.getSource?.(seekTrack.info.sourceName);
            const isVolProtectedSupport = source?.isVolProtectedSupport !== false;
            const resourceResult = await seekResourceFactory(this.guildId, url, position, endTime, this.nodelink, this.filters, this, this.volumePercent / 100, !isVolProtectedSupport ? null : this.audioMixer, false, this.loudnessNormalizer, this._getCrossfadeConfig() !== null, !isVolProtectedSupport
                ? 'legacy'
                : this.getAudioProcessingMode(seekTrack.info));
            if (this.destroying || this.track !== seekTrack) {
                if (!('exception' in resourceResult))
                    resourceResult.destroy();
                return false;
            }
            if (resourceResult.exception) {
                const exception = resourceResult.exception;
                logger('error', 'Player', `Seekeable resource creation failed for guild ${this.guildId}: ${exception.message}. Falling back to old method.`);
                this.emitEvent(GatewayEvents.TRACK_EXCEPTION, {
                    track: this.track,
                    exception
                });
                this._emitTrackEnd(EndReasons.LOAD_FAILED);
                return this._legacySeek(position, endTime);
            }
            const resource = resourceResult;
            if (this.volumePercent !== 100) {
                resource.setVolume(this.volumePercent / 100);
            }
            this._fading('seekPrepare', { resource });
            resource.setFilters(this.filters);
            // A seek is a timeline discontinuity: drain neither the old limiter nor
            // queued Opus packets into the new position. Tear down the current PCM /
            // voice stream first, while retaining only the queued track metadata.
            this._cleanupCurrentAudioStream('seekeable-seek', true);
            this._resetAudioConsumptionBaseline(position);
            this.connection?.play(resource);
            await this.waitEvent('playerStateChange', (s) => s.status === 'playing');
            if (this.destroying || this.track !== seekTrack) {
                resource.destroy();
                return false;
            }
            this._currentResource = resource;
            this._lyricsBasePosition = position;
            this._lyricsBasePackets =
                this.connection?.statistics?.packetsExpected ?? 0;
            this._tapeBaseLagMs = 0;
            return true;
        }
        catch (e) {
            /* INFO: A failed seek for the previous track must not start a legacy seek on its replacement. */
            if (this.destroying || this.track !== seekTrack)
                return false;
            const err = e;
            logger('error', 'Player', `An unexpected error occurred during seekeable seek for guild ${this.guildId}: ${err.message}. Falling back to old method.`);
            this.emitEvent(GatewayEvents.TRACK_EXCEPTION, {
                track: this.track,
                exception: {
                    message: err.message,
                    severity: 'fault',
                    cause: 'UNKNOWN_ERROR'
                }
            });
            this._emitTrackEnd(EndReasons.LOAD_FAILED);
            return this._legacySeek(position, endTime);
        }
    }
    /**
     * Seeks using legacy re-fetch strategy.
     */
    async _legacySeek(position, endTime) {
        if (!this.track)
            return false;
        const seekTrack = this.track;
        if (position < 0 ||
            (this.track.info.length > 0 && position > this.track.info.length)) {
            return false;
        }
        logger('debug', 'Player', `Seeking with legacy method to ${position}ms for guild ${this.guildId}`);
        this.position = position;
        this.track.endTime = endTime;
        const trackInfo = {
            ...this.track.info,
            audioTrackId: this.track.audioTrackId
        };
        const urlData = await this.nodelink.sources.getTrackUrl(trackInfo, undefined, this._isRecovering);
        if (this.destroying || this.track !== seekTrack)
            return false;
        this.streamInfo = { ...urlData, trackInfo: this.track.info };
        if (urlData.exception) {
            const err = new Error(urlData.exception.message);
            this._onError(err);
            return false;
        }
        if (!this.connection) {
            this._initConnection();
        }
        if (!this._isVoiceReady()) {
            this._ensureVoiceConnection();
            try {
                await this.waitEvent('stateChange', (s) => s.status === 'connected' && !!this.connection?.udpInfo?.secretKey);
            }
            catch { }
        }
        if (this.destroying || this.track !== seekTrack)
            return false;
        if (!this.connection || !this._isVoiceReady()) {
            this._onError(new Error(`Voice connection timed out for guild ${this.guildId} (missing UDP info).`, { cause: 'VOICE_CONNECTION_TIMEOUT' }));
            return false;
        }
        const fetched = await this._fetchResource(this.track.info, urlData, position);
        /* INFO: A resource fetched for the old track must be released without replacing the current pipeline. */
        if (this.destroying || this.track !== seekTrack) {
            if (!('exception' in fetched))
                fetched.stream.destroy();
            return false;
        }
        if ('exception' in fetched) {
            const err = new Error(fetched.exception.message);
            this._onError(err);
            return false;
        }
        this._cleanupCurrentAudioStream('legacy-seek', true);
        const resource = fetched.stream;
        if (this.volumePercent !== 100) {
            resource.setVolume(this.volumePercent / 100);
        }
        this._fading('seekPrepare', { resource });
        this.setFilters(this.filters);
        logger('debug', 'Player', `Playing resource for guild ${this.guildId} after legacy seek`);
        this._currentResource = resource;
        this._resetAudioConsumptionBaseline(position);
        this.connection.play(resource);
        // Connect ducking controller to the new audio stream
        if (this.duckingController && resource.fadeTo) {
            this.duckingController.attach(this.connection);
            this.duckingController.setStreamControl({
                fadeTo: (volume, durationMs, curve) => resource.fadeTo?.(volume, durationMs, curve)
            });
        }
        await this.waitEvent('playerStateChange', (s) => s.status === 'playing');
        if (this.destroying || this.track !== seekTrack)
            return false;
        this._lyricsBasePosition = position;
        this._lyricsBasePackets = this.connection?.statistics?.packetsExpected ?? 0;
        this._tapeBaseLagMs = 0;
        return true;
    }
    /**
     * Stops playback and emits STOPPED if applicable.
     *
     * @returns True when stop was executed; false when no active track.
     */
    stop() {
        logger('debug', 'Player', `[Action: stop] Executing stop for guild ${this.guildId}`);
        this.isUpdatingTrack = true;
        try {
            if (this.destroying || !this.track) {
                logger('debug', 'Player', `[Action: stop] Aborted for guild ${this.guildId}: destroying=${this.destroying}, hasTrack=${!!this.track}`);
                return false;
            }
            this._preloadGeneration += 1;
            this._cancelFadeTimer('pause');
            this._cancelPlaybackOpening();
            if (this.nextResource || this.nextResourceIsCrossfade) {
                this._discardNextTrack();
            }
            if (this.connection && this.connStatus !== 'destroyed') {
                if (this.connection.audioStream) {
                    this._isStopping = true;
                    if (this._fading('trackStop'))
                        return true;
                    this._isStopping = false;
                    this.connection.stop(EndReasons.STOPPED);
                }
                else {
                    this._emitTrackEnd(EndReasons.STOPPED);
                    this._resetTrack();
                }
            }
            else {
                this._emitTrackEnd(EndReasons.STOPPED);
                this._resetTrack();
            }
            return true;
        }
        finally {
            this.isUpdatingTrack = false;
        }
    }
    /**
     * Preloads the next track for gapless playback.
     *
     * @param payload - Track to prepare in advance.
     * @returns True when preload succeeded.
     */
    async preload(payload) {
        logger('debug', 'Player', `[Action: preload] Method invoked for guild ${this.guildId} with track ${payload.info.identifier}`);
        if (this.destroying) {
            logger('debug', 'Player', `[Action: preload] Aborted for guild ${this.guildId}: player is destroying`);
            return false;
        }
        const generation = ++this._preloadGeneration;
        const sameEncoded = !!payload.encoded &&
            !!this.nextTrack?.encoded &&
            this.nextTrack.encoded === payload.encoded;
        const sameIdentifier = !!payload.info?.identifier &&
            !!this.nextTrack?.info?.identifier &&
            this.nextTrack.info.identifier === payload.info.identifier;
        const isDuplicatePreload = (sameEncoded || sameIdentifier) &&
            (!!this.nextResource || this.nextResourceIsCrossfade);
        if (isDuplicatePreload) {
            logger('debug', 'Player', `Skipping duplicate preload for ${this.guildId}`, {
                identifier: payload.info?.identifier,
                encodedMatch: sameEncoded,
                identifierMatch: sameIdentifier
            });
            if (this.nextResourceIsCrossfade)
                this._rescheduleCrossfade();
            return true;
        }
        this._discardNextTrack();
        try {
            const crossfadeConfig = this._getCrossfadeConfig();
            const audioStream = this._getAudioStream();
            const currentLength = this.track?.endTime || this.track?.info.length || 0;
            const streamSupportsCrossfade = audioStream
                ? (audioStream.hasCrossfade?.() ??
                    Boolean(audioStream.prepareCrossfade))
                : Boolean(this.isUpdatingTrack);
            const shouldCrossfade = !!crossfadeConfig &&
                !!this.track &&
                !this.track.info.isStream &&
                !payload.info.isStream &&
                Number.isFinite(currentLength) &&
                currentLength > 1000 &&
                streamSupportsCrossfade;
            if (shouldCrossfade) {
                this._crossfadeToken += 1;
                this.nextTrack = payload;
                this.nextResourceIsCrossfade = true;
                if (this._fadeTimers.trackEnd) {
                    clearTimeout(this._fadeTimers.trackEnd);
                    this._fadeTimers.trackEnd = null;
                }
                if (audioStream)
                    this._scheduleCrossfadePreparation();
                return true;
            }
            const trackInfo = {
                ...payload.info,
                audioTrackId: payload.audioTrackId
            };
            const urlData = await this.nodelink.sources.getTrackUrl(trackInfo);
            if (urlData.exception || generation !== this._preloadGeneration)
                return false;
            const fetched = await this._fetchResource(payload.info, urlData, 0);
            if ('exception' in fetched)
                return false;
            if (generation !== this._preloadGeneration) {
                fetched.stream.destroy();
                return false;
            }
            this.nextTrack = payload;
            this.nextResource = fetched.stream;
            this.nextStreamInfo = { ...urlData, trackInfo: payload.info };
            this.nextResourceIsCrossfade = false;
            if (this.volumePercent !== 100) {
                this.nextResource.setVolume(this.volumePercent / 100);
            }
            this.nextResource.setFilters(this.filters);
            return true;
        }
        catch (err) {
            const error = err;
            logger('error', 'Player', `Preload failed for guild ${this.guildId}: ${error.message}`);
            return false;
        }
    }
    /**
     * Clears any queued/preloaded next track.
     *
     * @returns True when state was cleared.
     */
    clearNextTrack() {
        logger('debug', 'Player', `[Action: clearNextTrack] Method invoked for guild ${this.guildId}`);
        if (this.destroying)
            return false;
        this._preloadGeneration += 1;
        if (this.nextTrack?.info.identifier) {
            AutoMixRegistry.getInstance().cancelTrackAnalysis(this.nextTrack.info.identifier);
        }
        this._discardNextTrack();
        return true;
    }
    _discardNextTrack() {
        if (this.nextResourceIsCrossfade) {
            this._crossfadeToken += 1;
            this._clearCrossfadeTimer();
            this._getAudioStream()?.clearCrossfade?.();
        }
        this.nextResource?.destroy();
        this.nextResource = null;
        this.nextTrack = null;
        this.nextStreamInfo = null;
        this.nextResourceIsCrossfade = false;
    }
    /**
     * Pauses or resumes playback.
     *
     * @param shouldPause - True to pause, false to resume.
     * @returns True when state changed; false otherwise.
     */
    pause(shouldPause) {
        logger('debug', 'Player', `[Action: pause] Method invoked for guild ${this.guildId} with target: ${shouldPause}`);
        if (this.destroying || this.isPaused === shouldPause) {
            logger('debug', 'Player', `[Action: pause] Aborted for guild ${this.guildId}: destroying=${this.destroying}, alreadyPaused=${this.isPaused === shouldPause}`);
            return false;
        }
        logger('debug', 'Player', `Setting pause to ${shouldPause} for guild ${this.guildId}`);
        if (shouldPause) {
            this._pausedAtPosition = this._realPosition();
            const audioStream = this._getAudioStream();
            this._clearCrossfadeTimer();
            if (this.nextResourceIsCrossfade &&
                !audioStream?.getCrossfadeState?.().active) {
                this._crossfadeToken += 1;
                audioStream?.clearCrossfade?.();
                this.nextResource?.destroy();
                this.nextResource = null;
                this.nextStreamInfo = null;
            }
            if (this._fadeTimers?.trackEnd) {
                clearTimeout(this._fadeTimers.trackEnd);
                this._fadeTimers.trackEnd = null;
            }
            if (this._fading('pause')) {
                this.isPaused = true;
                this.emitEvent(GatewayEvents.PAUSE, { paused: true });
                return true;
            }
            audioStream?.setCrossfadePaused?.(true);
            this.isPaused = true;
            this.connection?.pause?.('requested');
        }
        else {
            this._cancelFadeTimer('pause');
            this.isPaused = false;
            const audioStream = this._getAudioStream();
            this._isResuming = Boolean(audioStream && !this.isUpdatingTrack);
            audioStream?.setCrossfadePaused?.(false);
            this._fading('resume');
            if (audioStream)
                this.connection?.unpause?.('requested');
            this._rescheduleCrossfade(this._realPosition());
        }
        this.emitEvent(GatewayEvents.PAUSE, { paused: this.isPaused });
        return true;
    }
    /**
     * Adjusts playback volume (0-1000).
     *
     * @param level - Volume percentage (0-1000).
     * @returns True when volume was updated.
     */
    volume(level) {
        logger('debug', 'Player', `[Action: volume] Method invoked for guild ${this.guildId} with target: ${level}`);
        if (this.destroying) {
            logger('debug', 'Player', `[Action: volume] Aborted for guild ${this.guildId}: player is destroying`);
            return false;
        }
        logger('debug', 'Player', `Setting volume to ${level} for guild ${this.guildId}`);
        this.volumePercent = Math.max(0, Math.min(1000, level));
        this.connection?.audioStream?.setVolume(this.volumePercent / 100);
        if (!this.nextResourceIsCrossfade) {
            this.nextResource?.setVolume(this.volumePercent / 100);
        }
        this.emitEvent(GatewayEvents.VOLUME_CHANGED, { volume: this.volumePercent });
        return true;
    }
    /**
     * Sets fading configuration.
     *
     * @param config - New fading config; disables fading when undefined.
     * @returns Always true.
     */
    setFading(config) {
        logger('debug', 'Player', `[Action: setFading] Method invoked for guild ${this.guildId}`);
        this.fading = config;
        return true;
    }
    /**
     * Sets tape spin-down/spin-up configuration.
     *
     * @param config - New tape config; disables tape when undefined.
     * @returns Always true.
     */
    setTape(config) {
        logger('debug', 'Player', `[Action: setTape] Method invoked for guild ${this.guildId}`);
        this.tape = config;
        return true;
    }
    /**
     * Toggles loudness normalization.
     *
     * @param enabled - Whether to enable loudness normalization.
     * @returns True when updated.
     */
    setLoudnessNormalizer(enabled) {
        logger('debug', 'Player', `[Action: setLoudnessNormalizer] Method invoked for guild ${this.guildId} to ${enabled}`);
        this.loudnessNormalizer = !!enabled;
        if (this.connection?.audioStream) {
            this.connection.audioStream.setLoudnessNormalizer?.(this.loudnessNormalizer);
        }
        return true;
    }
    /**
     * Resolves the ducking configuration from the fading config or global config.
     *
     * @returns Resolved ducking configuration.
     */
    _resolveDuckingConfig() {
        const fadingDucking = this.fading?.ducking;
        const configDucking = this.nodelink.options?.playback?.audio?.fading?.ducking;
        const source = fadingDucking ?? configDucking;
        return {
            enabled: source?.enabled ?? false,
            duration: source?.duration ?? 500,
            targetVolume: source?.targetVolume ?? 0.15,
            curve: source?.curve ?? 'linear'
        };
    }
    /**
     * Toggles auto-ducking (lowers music volume when users speak).
     *
     * @param enabled - Whether to enable auto-ducking.
     * @returns True when updated.
     */
    setDucking(enabled) {
        logger('debug', 'Player', `[Action: setDucking] Method invoked for guild ${this.guildId} to ${enabled}`);
        if (enabled) {
            const duckingCfg = this._resolveDuckingConfig();
            duckingCfg.enabled = true;
            if (!this.duckingController) {
                this.duckingController = new DuckingController(this.guildId, duckingCfg);
            }
            else {
                this.duckingController.updateConfig(duckingCfg);
            }
            // Attach to current connection if available
            if (this.connection) {
                this.duckingController.attach(this.connection);
            }
            // Connect to current audio stream if available
            if (this.connection?.audioStream?.fadeTo) {
                const stream = this.connection.audioStream;
                this.duckingController.setStreamControl({
                    fadeTo: (volume, durationMs, curve) => stream.fadeTo?.(volume, durationMs, curve)
                });
            }
        }
        else {
            if (this.duckingController) {
                this.duckingController.detach();
                this.duckingController.destroy();
                this.duckingController = null;
            }
        }
        return true;
    }
    /**
     * Stores audio filters and applies them to any active stream.
     *
     * @param filters - Filter payload that replaces the active filter set.
     * @returns True when filters accepted; false if player is being destroyed.
     */
    setFilters(filters) {
        logger('debug', 'Player', `[Action: setFilters] Method invoked for guild ${this.guildId}`);
        if (this.destroying) {
            logger('debug', 'Player', `[Action: setFilters] Aborted for guild ${this.guildId}: player is being destroyed`);
            return false;
        }
        logger('debug', 'Player', `Applying filters for guild ${this.guildId}:`, filters);
        const payload = filters.filters ??
            filters;
        const filterTransitions = this._getFilterTransitions();
        const newFilterSettings = {};
        if (payload && Object.keys(payload).length > 0) {
            for (const key in payload) {
                const value = payload[key];
                if (value === null || value === undefined) {
                    continue;
                }
                if (key === 'equalizer') {
                    if (Array.isArray(value)) {
                        newFilterSettings[key] = { bands: value };
                    }
                    else {
                        newFilterSettings[key] = isObjectRecord(value)
                            ? value
                            : { value };
                    }
                }
                else {
                    const existing = this.filters.filters?.[key];
                    if (existing &&
                        typeof existing === 'object' &&
                        !Array.isArray(existing) &&
                        typeof value === 'object' &&
                        !Array.isArray(value)) {
                        const merged = {
                            ...existing,
                            ...value
                        };
                        const mergedFilter = merged;
                        if (mergedFilter._disabled) {
                            delete mergedFilter._disabled;
                        }
                        newFilterSettings[key] = mergedFilter;
                    }
                    else {
                        newFilterSettings[key] = {
                            ...value
                        };
                        const newFilter = newFilterSettings[key];
                        if (isObjectRecord(newFilter) && newFilter._disabled) {
                            delete newFilter._disabled;
                        }
                    }
                }
                const filterBlock = newFilterSettings[key];
                if (filterBlock &&
                    typeof filterBlock === 'object' &&
                    !filterBlock.transition &&
                    filterTransitions?.enabled) {
                    filterBlock.transition = {
                        durationMs: filterTransitions.durationMs ?? 4000,
                        curve: filterTransitions.curve ?? 'sinusoidal'
                    };
                }
            }
        }
        const oldFilters = this.filters.filters || {};
        for (const key in oldFilters) {
            if (!(key in newFilterSettings)) {
                const existingFilter = oldFilters[key];
                if (existingFilter?._disabled === true)
                    continue;
                newFilterSettings[key] = {
                    _disabled: true,
                    ...(filterTransitions?.enabled
                        ? {
                            transition: {
                                durationMs: filterTransitions.durationMs ?? 4000,
                                curve: filterTransitions.curve ?? 'sinusoidal'
                            }
                        }
                        : {})
                };
            }
        }
        /* INFO: Idle players retain accepted filters so the next audio resource inherits them. */
        const nextFilterState = { ...this.filters, filters: newFilterSettings };
        if (this.getAudioProcessingMode() === 'protected') {
            try {
                this.connection?.audioStream?.setFilters(nextFilterState);
                if (!this.nextResourceIsCrossfade)
                    this.nextResource?.setFilters(nextFilterState);
            }
            catch (error) {
                logger('warn', 'Player', `Rejected Protected filter update for guild ${this.guildId}: ${error instanceof Error ? error.message : String(error)}`);
                return false;
            }
            this.filters = nextFilterState;
        }
        else {
            this.filters = nextFilterState;
        }
        if (this.connection?.audioStream) {
            this._snapshotPosition();
            if (this.getAudioProcessingMode() !== 'protected') {
                this.connection.audioStream.setFilters(this.filters);
            }
            this._fading('trackEndSchedule', { startPosition: this._realPosition() });
        }
        if (!this.nextResourceIsCrossfade &&
            this.getAudioProcessingMode() !== 'protected') {
            this.nextResource?.setFilters(this.filters);
        }
        if (this.nextResourceIsCrossfade)
            this._rescheduleCrossfade();
        const disabledKeys = [];
        for (const key in newFilterSettings) {
            const val = newFilterSettings[key];
            if (val?._disabled === true) {
                disabledKeys.push(key);
            }
        }
        if (disabledKeys.length > 0) {
            const cleanupDisabledFilters = () => {
                const current = { ...(this.filters.filters ?? {}) };
                let changed = false;
                for (const key of disabledKeys) {
                    const entry = current[key];
                    if (entry?._disabled === true) {
                        delete current[key];
                        changed = true;
                    }
                }
                if (changed) {
                    this.filters = { ...this.filters, filters: current };
                }
            };
            const maxTransitionMs = Math.max(...disabledKeys.map((key) => {
                const val = newFilterSettings[key];
                const tr = val?.transition;
                return tr?.durationMs ?? 0;
            }));
            if (maxTransitionMs <= 0) {
                cleanupDisabledFilters();
            }
            else {
                const cleanupTimer = setTimeout(() => {
                    cleanupDisabledFilters();
                }, maxTransitionMs + 500);
                cleanupTimer.unref?.();
            }
        }
        this.emitEvent(GatewayEvents.FILTERS_CHANGED, { filters: this.filters });
        return true;
    }
    /**
     * Updates the voice state for this player.
     *
     * @param voicePayload - Session/token/endpoint/channel updates.
     * @param force - Forces reconnect even when unchanged.
     */
    updateVoice(voicePayload = {}, force = false) {
        logger('debug', 'Player', `[Action: updateVoice] Method invoked for guild ${this.guildId} with force=${force}`);
        if (this.destroying)
            return;
        const { sessionId, token, endpoint, channelId } = voicePayload;
        const attempt = this._voiceAttempt;
        /* INFO: After 4006, retry only on a complete client voice update. */
        if (attempt?.rejected &&
            (force || !sessionId || !token || !endpoint || !channelId)) {
            return;
        }
        const channelChanged = channelId != null &&
            this.voice.channelId != null &&
            this.voice.channelId !== channelId;
        let changed = false;
        let serverChanged = attempt?.rejected ?? false;
        if (sessionId !== undefined && this.voice.sessionId !== sessionId) {
            this.voice.sessionId = sessionId;
            changed = true;
        }
        if (token !== undefined && this.voice.token !== token) {
            this.voice.token = token;
            changed = true;
            serverChanged = true;
        }
        if (endpoint !== undefined && this.voice.endpoint !== endpoint) {
            this.voice.endpoint = endpoint;
            changed = true;
            serverChanged = true;
        }
        if (channelId !== undefined && this.voice.channelId !== channelId) {
            this.voice.channelId = channelId;
            changed = true;
        }
        /*
          INFO: Channel state can arrive before fresh server credentials. Reconnecting
            now would pair the new DAVE group with the previous channel's server.
          SOURCES:
            - https://docs.discord.com/developers/topics/voice-connections#retrieving-voice-server-information
        */
        if (channelChanged && !serverChanged && this.connection && !force) {
            logger('debug', 'Player', `Waiting for updated voice server credentials after channel move for guild ${this.guildId}`);
            return;
        }
        if (this.voice.sessionId && this.voice.token && this.voice.endpoint) {
            // The voice library wipes voiceServer/udpInfo when the connection dies
            // (e.g. reconnect circuit breaker) but keeps matching payload values on
            // our side, so an identical Discord re-send would hit the early return
            // below and never reconnect. Bypass the skip when the connection is
            // down and re-supply state plus an explicit connect instead.
            // Note: `connecting` is deliberately not dead - a handshake is already
            // in flight and re-calling connect() would tear it down and restart it.
            const connectionDead = !this.connection ||
                this.connStatus === 'disconnected' ||
                this.connStatus === 'destroyed' ||
                !this.connection.voiceServer ||
                (this.connStatus === 'connected' && !this.connection.udpInfo?.secretKey);
            if (!changed && !force && !connectionDead) {
                logger('debug', 'Player', `Voice state for guild ${this.guildId} is unchanged. Skipping update.`);
                return;
            }
            // null here means the connection is still connecting, so its not "dead".
            if (connectionDead && this.connection !== null) {
                logger('warn', 'Player', `Voice connection is down for guild ${this.guildId} (status: ${this.connStatus}). Re-supplying voice state and reconnecting.`);
            }
            else {
                logger('debug', 'Player', `Updating voice state for guild ${this.guildId}`);
            }
            if (!this.connection)
                this._initConnection();
            const connection = this.connection;
            if (!connection)
                return;
            connection.voiceStateUpdate({
                session_id: this.voice.sessionId,
                channel_id: this.voice.channelId ?? undefined
            });
            /* INFO: voiceServerUpdate() can start its own handshake. Connect once here with the playback callback. */
            connection.voiceServer = {
                token: this.voice.token,
                endpoint: this.voice.endpoint
            };
            const voiceAttempt = {
                sessionId: this.voice.sessionId,
                token: this.voice.token,
                endpoint: this.voice.endpoint,
                channelId: connection.channelId ?? null,
                rejected: false
            };
            this._voiceAttempt = voiceAttempt;
            connection.connect(async () => {
                if (this.destroying ||
                    this.connection !== connection ||
                    this._voiceAttempt !== voiceAttempt ||
                    voiceAttempt.rejected) {
                    return;
                }
                if (connection.audioStream) {
                    if (!this.isPaused) {
                        connection.unpause?.('reconnected');
                    }
                    else {
                        connection.pause?.('requested');
                    }
                }
                if (this.track && !connection.audioStream && !this.isUpdatingTrack) {
                    logger('debug', 'Player', `Voice state updated for guild ${this.guildId}, starting pending track.`);
                    const resumeAt = this._resumePositionMs;
                    this._resumePositionMs = null;
                    await this._startPlayback(resumeAt ?? 0).catch((err) => {
                        logger('error', 'Player', `Failed to start pending track during voice update for guild ${this.guildId}:`, err);
                    });
                }
            });
        }
        else {
            logger('warn', 'Player', `Incomplete voice update for guild ${this.guildId}. Missing sessionId, token, or endpoint.`);
        }
    }
    /**
     * Destroys the player and cleans up the voice connection.
     *
     * @param emitClose - Whether to emit WEBSOCKET_CLOSED to the client.
     */
    destroy(emitClose = true) {
        logger('debug', 'Player', `[Action: destroy] Method invoked for guild ${this.guildId} with emitClose=${emitClose}`);
        if (this.destroying)
            return;
        this.destroying = true;
        this._voiceAttempt = null;
        this._cancelPlaybackOpening();
        if (this.connection) {
            try {
                this.connection.removeListener('stateChange', this._connStateHandler);
                this.connection.removeListener('playerStateChange', this._connPlayHandler);
                this.connection.removeListener('error', this._connErrorHandler);
                this.connection.removeListener('stuck', this._connStuckHandler);
                this.connection.removeListener('speakStart', this._connSpeakStartHandler);
                if (this.nodelink.voiceRelay?.detach) {
                    this.nodelink.voiceRelay.detach(this.connection);
                }
                if (this.connection.audioStream) {
                    this.connection.stop(EndReasons.CLEANUP);
                    this._cleanupCurrentAudioStream('destroy');
                }
                this._cleanupSSRCStreams(this.connection);
                this.connection.destroy();
                if (this.duckingController) {
                    this.duckingController.destroy();
                    this.duckingController = null;
                }
                this.connection = null;
            }
            catch (err) {
                const error = err;
                logger('error', 'internal', `Failed to destroy connection for guild ${this.guildId}: ${error.message} `);
            }
        }
        if (emitClose) {
            this.emitEvent(GatewayEvents.WEBSOCKET_CLOSED, {
                code: 1000,
                reason: 'destroyed by client',
                byRemote: false
            });
        }
        this.emitEvent(GatewayEvents.PLAYER_DESTROYED, {
            guildId: this.guildId
        });
        this._destroyAudioMixer();
        try {
            const yt = this.nodelink.sources.sources.get('youtube');
            yt?.abortGuildStreams(this.guildId);
        }
        catch { }
        if (this._currentResource) {
            try {
                this._currentResource.destroy();
            }
            catch { }
            this._currentResource = null;
        }
        this._resetTrack();
        this.connStatus = 'destroyed';
        this.volumePercent = this.nodelink.options?.defaultVolume ?? 100;
    }
    /**
     * Adds an additional mix layer over the main stream.
     *
     * @param trackPayload - Track to mix in PCM form.
     * @param volume - Optional mix volume (0-1). Defaults to mix config.
     * @throws Error when no active main stream or mixer limits exceeded.
     */
    async addMix(trackPayload, volume = null) {
        logger('debug', 'Player', `[Action: addMix] Method invoked for guild ${this.guildId}`);
        if (!this.track || this.isPaused) {
            throw new Error('Cannot add mix without an active stream');
        }
        await this._ensureAudioMixer();
        if (!this.audioMixer)
            throw new Error('AudioMixer not initialized');
        const mixConfig = this.nodelink?.options?.playback.mix ?? {
            enabled: true,
            defaultVolume: 0.8,
            maxLayersMix: 5
        };
        if (this.audioMixer.mixLayers.size >= (mixConfig.maxLayersMix ?? 5)) {
            throw new Error(`Maximum number of mix layers(${mixConfig.maxLayersMix}) reached`);
        }
        const mixVolume = volume ?? mixConfig.defaultVolume ?? 0.8;
        const { createAudioResource: createResource } = await import('./processing/streamProcessor.js');
        const urlData = await this.nodelink.sources.getTrackUrl(trackPayload.info);
        if (!urlData?.url) {
            throw new Error('Failed to get stream URL for mix track');
        }
        const mixAdditionalData = {
            ...(urlData.additionalData ?? {})
        };
        if (typeof urlData.format === 'string' &&
            !mixAdditionalData.__resolvedFormat) {
            mixAdditionalData.__resolvedFormat = urlData.format;
        }
        if (urlData.isLive !== undefined &&
            mixAdditionalData.isLive === undefined) {
            mixAdditionalData.isLive = urlData.isLive;
        }
        if (urlData.isEncrypted !== undefined &&
            mixAdditionalData.isEncrypted === undefined) {
            mixAdditionalData.isEncrypted = urlData.isEncrypted;
        }
        const fetched = await this.nodelink.sources.getTrackStream(urlData.newTrack?.info || trackPayload.info, urlData.url, urlData.protocol, mixAdditionalData);
        if (fetched.exception) {
            throw new Error(fetched.exception.message);
        }
        const pcmResource = createResource(this.guildId, fetched.stream, fetched.type || urlData.format || 'unknown', this.nodelink, {}, mixVolume, null, true);
        const mixId = this.audioMixer.addLayer(pcmResource.stream, trackPayload, mixVolume);
        return {
            id: mixId,
            track: trackPayload,
            volume: mixVolume
        };
    }
    /**
     * Removes a mix layer by id.
     *
     * @param mixId - Identifier returned by addMix.
     * @returns True when removed.
     */
    removeMix(mixId) {
        logger('debug', 'Player', `[Action: removeMix] Method invoked for guild ${this.guildId} mixId=${mixId}`);
        if (!this.audioMixer) {
            return false;
        }
        return this.audioMixer.removeLayer(mixId);
    }
    /**
     * Updates the volume of a mix layer.
     *
     * @param mixId - Identifier of the mix layer.
     * @param volume - New volume (0-1).
     * @returns True when updated; false if layer missing.
     */
    updateMix(mixId, volume) {
        logger('debug', 'Player', `[Action: updateMix] Method invoked for guild ${this.guildId} mixId=${mixId} volume=${volume}`);
        if (!this.audioMixer) {
            return false;
        }
        return this.audioMixer.updateLayerVolume(mixId, volume);
    }
    /**
     * Lists active mix layers.
     *
     * @returns Current mix layers with track and volume.
     */
    getMixes() {
        logger('debug', 'Player', `[Action: getMixes] Method invoked for guild ${this.guildId}`);
        if (!this.audioMixer) {
            return [];
        }
        return this.audioMixer.getLayers();
    }
    /**
     * Subscribes to lyrics events for the current track.
     *
     * @param skipTrackSource - When true, skips track source provider before fetching lyrics.
     */
    async subscribeLyrics(skipTrackSource) {
        logger('debug', 'Player', `[Action: subscribeLyrics] Method invoked for guild ${this.guildId}`);
        return new Promise((resolve) => {
            if (this.isLyricsSubscribed) {
                return resolve();
            }
            this.isLyricsSubscribed = true;
            this.skipTrackSource =
                skipTrackSource === 'true' || skipTrackSource === true;
            if (this.track && !this.isPaused) {
                this._loadLyrics().catch((error) => {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    logger('warn', 'Lyrics', `Failed to load lyrics for guild ${this.guildId}: ${errorMessage} `);
                });
            }
            return resolve();
        });
    }
    /**
     * Unsubscribes from lyrics events.
     */
    unsubscribeLyrics() {
        logger('debug', 'Player', `[Action: unsubscribeLyrics] Method invoked for guild ${this.guildId}`);
        return new Promise((resolve) => {
            this.isLyricsSubscribed = false;
            this._lyricsRequestRevision++;
            this.skipTrackSource = false;
            this.currentLyrics = null;
            this.lyricsLineIndex = -1;
            if (this._lyricsMarkerTimer) {
                clearTimeout(this._lyricsMarkerTimer);
                this._lyricsMarkerTimer = null;
            }
            return resolve();
        });
    }
    /**
     * Returns current SponsorBlock state for the player.
     *
     * @returns Current segments and configuration.
     */
    getSponsorBlock() {
        logger('debug', 'Player', `[Action: getSponsorBlock] Method invoked for guild ${this.guildId}`);
        return this.sponsorBlock;
    }
    /**
     * Updates SponsorBlock settings for the player.
     *
     * @param updates - Configuration updates.
     */
    updateSponsorBlock(updates) {
        logger('debug', 'Player', `[Action: updateSponsorBlock] Method invoked for guild ${this.guildId}`);
        if (updates.enabled !== undefined)
            this.sponsorBlock.enabled = updates.enabled;
        if (updates.categories !== undefined)
            this.sponsorBlock.categories = updates.categories;
        if (updates.actionTypes !== undefined)
            this.sponsorBlock.actionTypes = updates.actionTypes;
        if (updates.skipMarginMs !== undefined)
            this.sponsorBlock.skipMarginMs = updates.skipMarginMs;
    }
    /**
     * Overrides SponsorBlock segments for the current track.
     *
     * @param segments - Array of segments to apply.
     */
    setSponsorBlockSegments(segments) {
        logger('debug', 'Player', `[Action: setSponsorBlockSegments] Method invoked for guild ${this.guildId}`);
        this.sponsorBlock.segments = segments;
        this.sponsorBlock.lastSkippedUuid = null;
    }
    /**
     * Clears SponsorBlock state for the player.
     */
    clearSponsorBlock() {
        logger('debug', 'Player', `[Action: clearSponsorBlock] Method invoked for guild ${this.guildId}`);
        this.sponsorBlock.segments = [];
        this.sponsorBlock.lastSkippedUuid = null;
    }
    /**
     * Loads lyrics for the current track and emits events.
     */
    async _loadLyrics() {
        const track = this.track;
        if (!track || !this.isLyricsSubscribed)
            return;
        const revision = ++this._lyricsRequestRevision;
        const lyricsManager = this.nodelink.lyrics ?? (await this.nodelink.getLyricsManager?.());
        if (!lyricsManager)
            return;
        const lyricsData = await lyricsManager.loadLyrics({ info: track.info }, undefined, this.skipTrackSource);
        if (!this.isLyricsSubscribed ||
            this.track !== track ||
            this._lyricsRequestRevision !== revision)
            return;
        if (lyricsData && lyricsData.loadType === 'lyrics') {
            const lines = buildPlaybackLyrics(lyricsData.data);
            const payload = {
                sourceName: track.info.sourceName,
                provider: lyricsData.data.provider,
                synced: hasCompleteLyricsTiming(lyricsData.data),
                text: lines.map((line) => line.line).join('\n'),
                lines,
                plugin: {}
            };
            this.currentLyrics = payload;
            this.lyricsLineIndex = -1;
            this.emitEvent('LyricsFoundEvent', { lyrics: this.currentLyrics });
            if (this._lyricsMarkerTimer) {
                clearTimeout(this._lyricsMarkerTimer);
                this._lyricsMarkerTimer = null;
            }
            this._recalculateLyricsIndex(undefined, undefined, true);
            this._syncLyrics(true);
        }
        else {
            this.currentLyrics = null;
            this.emitEvent('LyricsNotFoundEvent');
        }
    }
    /**
     * Synchronizes lyrics with current playback position.
     */
    _syncLyrics(force = false) {
        if (!this.isLyricsSubscribed ||
            this.isPaused ||
            this.currentLyrics?.synced !== true ||
            !this.currentLyrics.lines)
            return;
        if (this._lyricsMarkerTimer) {
            if (!force)
                return;
            clearTimeout(this._lyricsMarkerTimer);
            this._lyricsMarkerTimer = null;
        }
        const timescale = this._getTimescale();
        const playbackSpeed = timescale.speed * timescale.rate;
        const position = this._getLyricsPosition(playbackSpeed);
        const lines = this.currentLyrics.lines;
        this._recalculateLyricsIndex(position, lines);
        const nextIndex = this.lyricsLineIndex + 1;
        const nextLine = lines[nextIndex];
        if (!Number.isFinite(playbackSpeed) || playbackSpeed <= 0)
            return;
        const lyrics = this.currentLyrics;
        const expiry = nextLyricsExpiry(lines, position);
        if (expiry !== undefined && (!nextLine || expiry < nextLine.timestamp)) {
            const prior = activeLyricsIndices(lines, position);
            this._lyricsMarkerTimer = setTimeout(() => {
                this._lyricsMarkerTimer = null;
                if (!this.isLyricsSubscribed ||
                    this.isPaused ||
                    this.currentLyrics !== lyrics)
                    return;
                const currentPosition = this._getLyricsPosition(playbackSpeed);
                const previousIndex = this.lyricsLineIndex;
                this._recalculateLyricsIndex(currentPosition, lines);
                const active = activeLyricsIndices(lines, currentPosition);
                const line = lines[this.lyricsLineIndex];
                if (line &&
                    previousIndex === this.lyricsLineIndex &&
                    (prior.length !== active.length ||
                        prior.some((value, i) => value !== active[i]))) {
                    this.emitEvent('LyricsLineEvent', {
                        lineIndex: this.lyricsLineIndex,
                        line,
                        skipped: false,
                        activeLineIndices: active
                    });
                }
                this._syncLyrics(true);
            }, Math.max(20, Math.ceil((expiry - position) / playbackSpeed)));
            this._lyricsMarkerTimer.unref?.();
            return;
        }
        if (!nextLine)
            return;
        const nextTimestamp = nextLine.timestamp;
        const delayMs = Math.max(0, (nextTimestamp - position) / playbackSpeed);
        this._lyricsMarkerTimer = setTimeout(() => {
            this._lyricsMarkerTimer = null;
            if (!this.isLyricsSubscribed ||
                this.isPaused ||
                this.currentLyrics !== lyrics)
                return;
            const timedLine = lyrics.lines[nextIndex];
            if (!timedLine)
                return;
            const nowPosition = this._getLyricsPosition(playbackSpeed);
            const drift = nowPosition - nextTimestamp;
            if (drift < -15) {
                const retryDelayMs = Math.max(15, Math.round(-drift / playbackSpeed));
                this._lyricsMarkerTimer = setTimeout(() => {
                    this._syncLyrics(true);
                }, retryDelayMs);
                this._lyricsMarkerTimer.unref?.();
                return;
            }
            if (Math.abs(drift) > 100) {
                this._lyricsBasePosition -= drift * 0.25;
            }
            this.lyricsLineIndex = nextIndex;
            this.emitEvent('LyricsLineEvent', {
                lineIndex: nextIndex,
                line: timedLine,
                skipped: drift > 60,
                activeLineIndices: activeLyricsIndices(lyrics.lines, nowPosition)
            });
            this._syncLyrics(true);
        }, delayMs);
        this._lyricsMarkerTimer.unref?.();
    }
    /**
     * Computes current lyrics position based on packets received.
     */
    _getLyricsPosition(playbackSpeed) {
        const stats = this.connection?.statistics;
        const packets = stats?.packetsExpected ?? this._lyricsBasePackets;
        const deltaPackets = Math.max(0, packets - this._lyricsBasePackets);
        return this._lyricsBasePosition + deltaPackets * 20 * playbackSpeed;
    }
    /**
     * Recalculates the current lyric line index using binary search O(log N).
     */
    _recalculateLyricsIndex(positionOverride, linesOverride, allowBackward = false) {
        if (this.isPaused ||
            this.currentLyrics?.synced !== true ||
            !this.currentLyrics.lines)
            return;
        const lines = linesOverride || this.currentLyrics.lines;
        let position = positionOverride;
        if (position === undefined) {
            const timescale = this._getTimescale();
            const playbackSpeed = timescale.speed * timescale.rate;
            position = this._getLyricsPosition(playbackSpeed);
        }
        let low = allowBackward ? 0 : Math.max(0, this.lyricsLineIndex);
        let high = lines.length - 1;
        let foundIndex = -1;
        while (low <= high) {
            const mid = (low + high) >> 1;
            const line = lines[mid];
            if (line && line.timestamp <= position) {
                foundIndex = mid;
                low = mid + 1;
            }
            else {
                high = mid - 1;
            }
        }
        if (!allowBackward && foundIndex < this.lyricsLineIndex) {
            return;
        }
        if (foundIndex !== this.lyricsLineIndex) {
            const skipped = foundIndex > this.lyricsLineIndex + 1;
            this.lyricsLineIndex = foundIndex;
            if (foundIndex !== -1) {
                const line = lines[foundIndex];
                if (!line)
                    return;
                this.emitEvent('LyricsLineEvent', {
                    lineIndex: foundIndex,
                    line: line,
                    skipped,
                    activeLineIndices: activeLyricsIndices(lines, position)
                });
            }
        }
    }
    /**
     * Serializes player state to JSON-safe object.
     */
    toJSON() {
        logger('debug', 'Player', `[Action: toJSON] Method invoked for guild ${this.guildId}`);
        const visualization = this.track && !this.isPaused
            ? this._getAudioStream()?.getAudioVisualization?.()
            : null;
        return {
            ...(visualization ? { visualization } : {}),
            guildId: this.guildId,
            track: this.track,
            volume: this.volumePercent,
            fading: this.fading,
            crossfade: this.crossfade,
            tape: this.tape,
            loudnessNormalizer: this.loudnessNormalizer,
            paused: this.isPaused,
            filters: this.filters,
            state: {
                time: Date.now(),
                position: this._realPosition(),
                connected: this.connStatus === 'connected',
                ping: this.connection && this.connection.ping >= 0
                    ? this.connection.ping
                    : 0
            },
            voice: structuredClone(this.voice)
        };
    }
    /**
     * Exports live playback state for failover or gradual handoff.
     * @public
     * @param mode - Only periodic IPC may borrow voice and filters until synchronous serialization.
     * @returns A detached snapshot by default, including track and plugin data.
     */
    exportHandoffState(mode) {
        return {
            guildId: this.guildId,
            sessionId: this.session.id,
            userId: this.session.userId,
            track: this.track ? structuredClone(this.track) : null,
            position: this._realPosition(),
            capturedAt: Date.now(),
            isPaused: this.isPaused,
            volume: this.volumePercent,
            filters: mode === 'periodicIpc' ? this.filters : structuredClone(this.filters),
            fading: mode === 'periodicIpc' ? this.fading : structuredClone(this.fading),
            crossfade: mode === 'periodicIpc'
                ? this.crossfade
                : structuredClone(this.crossfade),
            tape: mode === 'periodicIpc' ? this.tape : structuredClone(this.tape),
            voice: mode === 'periodicIpc' ? this.voice : structuredClone(this.voice),
            contentLength: this.profilerStreamStats.totalBytes,
            downloadedBytes: this.profilerStreamStats.downloadedBytes
        };
    }
    _cancelFadeTimer(action) {
        const timers = this._fadeTimers;
        if (action === 'pause' && timers.pause) {
            clearInterval(timers.pause.interval);
            if (timers.pause.timeout)
                clearTimeout(timers.pause.timeout);
        }
        else if (action === 'stop' && timers.stop) {
            clearTimeout(timers.stop);
        }
        timers[action] = null;
    }
    /**
     * Handles fading, tape, and scratch actions for start/stop/seek/pause events.
     */
    _fading(action, payload = {}) {
        logger('debug', 'Player', `[Fading] Executing fading action '${action}' for guild ${this.guildId}`);
        const timers = this._fadeTimers;
        if (!timers)
            return false;
        const currentSource = this.track?.info.sourceName
            ? this.nodelink.sources?.getSource?.(this.track.info.sourceName)
            : null;
        if (currentSource?.isVolProtectedSupport === false && action !== 'reset') {
            return false;
        }
        if (action === 'reset') {
            if (timers.trackEnd)
                clearTimeout(timers.trackEnd);
            timers.trackEnd = null;
            this._cancelFadeTimer('pause');
            this._cancelFadeTimer('stop');
            this._pendingTrackStartFade = false;
            return false;
        }
        if (action === 'trackEndSchedule' && timers.trackEnd) {
            clearTimeout(timers.trackEnd);
            timers.trackEnd = null;
        }
        if (action === 'trackEndSchedule') {
            if (!this.track?.info)
                return false;
            const endTime = this.track.endTime;
            const hasEndTime = endTime !== undefined && endTime > 0;
            const total = hasEndTime ? endTime : this.track.info.length || 0;
            if (!Number.isFinite(total) || total <= 0)
                return false;
            const teSection = this.fading?.trackEnd;
            const hasFade = teSection &&
                Number.isFinite(teSection.duration) &&
                teSection.duration > 0;
            /* INFO: Metadata describes media duration, so let the voice stream drain on ordinary tracks. */
            if (!hasFade && !hasEndTime && !this.track.info.isStream)
                return false;
            const startPosition = payload.startPosition || 0;
            const playbackSpeed = this._getTimescaleSpeed();
            const remaining = Math.max(0, total - startPosition) /
                (playbackSpeed > 0 ? playbackSpeed : 1);
            const fadeDuration = hasFade ? Math.min(teSection.duration, remaining) : 0;
            const fadeType = hasFade ? teSection.type || 'volume' : 'volume';
            const delay = Math.max(0, remaining - fadeDuration);
            const scratchStyle = (hasFade ? teSection.curve : undefined);
            if (fadeType === 'tape' || fadeType === 'scratch') {
                this._snapshotPosition();
            }
            timers.trackEnd = setTimeout(() => {
                const stream = this.connection?.audioStream;
                if (stream) {
                    if (hasFade && teSection) {
                        if (fadeType === 'volume' || fadeType === 'both') {
                            stream.fadeTo?.(0, fadeDuration, teSection.curve);
                        }
                        if (fadeType === 'tape' || fadeType === 'both') {
                            stream.tapeTo?.(fadeDuration, 'stop', teSection.curve);
                        }
                        const effectiveScratchStyle = [
                            'wash',
                            'backspin',
                            'baby',
                            'stop'
                        ].includes(scratchStyle ?? '')
                            ? scratchStyle
                            : 'wash';
                        if (fadeType === 'scratch') {
                            stream.scratchTo?.(fadeDuration, effectiveScratchStyle);
                        }
                    }
                    if (fadeType !== 'volume' && hasFade) {
                        const safetyTimeout = fadeDuration * 2 + 1500;
                        const trackId = this.track?.info.identifier;
                        setTimeout(() => {
                            if (this.track?.info.identifier === trackId &&
                                !this.isUpdatingTrack &&
                                !this._isStopping) {
                                logger('debug', 'Player', `Safety stop triggered for guild ${this.guildId} after long fade-out ramp.`);
                                this.connection?.stop(EndReasons.FINISHED);
                            }
                        }, safetyTimeout).unref?.();
                    }
                    else if (fadeDuration === 0) {
                        if (this.track && !this.isUpdatingTrack && !this._isStopping) {
                            logger('debug', 'Player', `Scheduled track end for guild ${this.guildId} at ${this.track.info.length}ms`);
                            this.connection?.stop(EndReasons.FINISHED);
                        }
                    }
                    else {
                        const trackId = this.track?.info.identifier;
                        setTimeout(() => {
                            if (this.track?.info.identifier === trackId &&
                                !this.isUpdatingTrack &&
                                !this._isStopping) {
                                logger('debug', 'Player', `Track end after volume fade for guild ${this.guildId}`);
                                this.connection?.stop(EndReasons.FINISHED);
                            }
                        }, fadeDuration + 100).unref?.();
                    }
                }
                if (timers.trackEnd) {
                    clearTimeout(timers.trackEnd);
                    timers.trackEnd = null;
                }
            }, delay);
            timers.trackEnd.unref?.();
            return true;
        }
        const tapeConfig = action === 'pause' || action === 'resume' ? this._getTapeConfig() : null;
        if (this.fading?.enabled !== true && !tapeConfig)
            return false;
        let section = null;
        if (this.fading?.enabled === true) {
            if (action === 'trackStart' || action === 'trackStartArm')
                section = this.fading.trackStart;
            else if (action === 'trackStop')
                section = this.fading.trackStop;
            else if (action === 'seek' || action === 'seekPrepare')
                section = this.fading.seek;
            else if (action === 'pause')
                section = this.fading.pause;
            else if (action === 'resume')
                section = this.fading.resume;
            else
                return false;
        }
        else if (tapeConfig && (action === 'pause' || action === 'resume')) {
            section = {
                duration: tapeConfig.duration,
                curve: tapeConfig.curve,
                type: 'tape'
            };
        }
        else {
            return false;
        }
        if (tapeConfig &&
            section &&
            (!Number.isFinite(section.duration) || section.duration <= 0)) {
            section = {
                duration: tapeConfig.duration,
                curve: tapeConfig.curve,
                type: 'tape'
            };
        }
        else if (tapeConfig &&
            !section &&
            (action === 'pause' || action === 'resume')) {
            section = {
                duration: tapeConfig.duration,
                curve: tapeConfig.curve,
                type: 'tape'
            };
        }
        if (!section || !Number.isFinite(section.duration) || section.duration <= 0)
            return false;
        const hasVolumeFade = this.fading?.enabled === true &&
            (section.type === 'volume' ||
                section.type === 'both' ||
                section.type === undefined);
        const hasTapeRamp = Boolean(tapeConfig) || section.type === 'tape' || section.type === 'both';
        const tapeDuration = tapeConfig?.duration ?? section.duration;
        const tapeCurve = tapeConfig?.curve ?? section.curve;
        const fadeType = section.type || 'volume';
        const scratchStyle = section.curve ||
            'random';
        if (hasTapeRamp || fadeType === 'scratch') {
            this._snapshotPosition();
        }
        if (action === 'trackStartArm') {
            const resource = payload.resource;
            if (!resource)
                return false;
            if (fadeType === 'volume' || fadeType === 'both') {
                if (resource.setFadeVolume)
                    resource.setFadeVolume(0);
            }
            if (fadeType === 'tape' || fadeType === 'both') {
                if (resource.tapeTo)
                    resource.tapeTo(0, 'stop');
            }
            if (fadeType === 'scratch') {
                if (resource.scratchTo)
                    resource.scratchTo(0, 'stop');
            }
            this._pendingTrackStartFade = true;
            return true;
        }
        if (action === 'trackStart') {
            if (!this._pendingTrackStartFade)
                return false;
            const stream = payload.resource?.stream ||
                this.connection?.audioStream;
            if (!stream)
                return false;
            this._pendingTrackStartFade = false;
            if (fadeType === 'volume' || fadeType === 'both') {
                const targetVol = this.duckingController?.getTargetVolume(1) ?? 1;
                if (stream.fadeTo)
                    stream.fadeTo?.(targetVol, section.duration, section.curve);
            }
            if (fadeType === 'tape' || fadeType === 'both') {
                if (stream.tapeTo)
                    stream.tapeTo?.(section.duration, 'start', section.curve);
            }
            if (fadeType === 'scratch') {
                if (stream.scratchTo)
                    stream.scratchTo?.(section.duration, scratchStyle);
            }
            return true;
        }
        if (action === 'seekPrepare') {
            const resource = payload.resource;
            if (!resource)
                return false;
            if (fadeType === 'volume' || fadeType === 'both') {
                if (resource.setFadeVolume)
                    resource.setFadeVolume(0);
            }
            if (fadeType === 'tape' || fadeType === 'both') {
                if (resource.tapeTo)
                    resource.tapeTo(0, 'stop');
            }
            if (fadeType === 'scratch') {
                if (resource.scratchTo)
                    resource.scratchTo(0, 'stop');
            }
            return true;
        }
        if (action === 'seek') {
            const stream = this.connection?.audioStream;
            if (!stream)
                return false;
            if (fadeType === 'volume' || fadeType === 'both') {
                const targetVol = this.duckingController?.getTargetVolume(1) ?? 1;
                if (stream.setFadeVolume)
                    stream.setFadeVolume(0);
                stream.fadeTo?.(targetVol, section.duration, section.curve);
            }
            if (fadeType === 'tape' || fadeType === 'both') {
                stream.tapeTo?.(section.duration, 'start', section.curve);
            }
            if (fadeType === 'scratch') {
                stream.scratchTo?.(section.duration, 'start');
            }
            return true;
        }
        if (action === 'pause') {
            const stream = this.connection?.audioStream;
            if (!stream)
                return false;
            logger('debug', 'Player', `Pause fade triggered for guild ${this.guildId}`);
            if (timers.trackEnd) {
                clearTimeout(timers.trackEnd);
                timers.trackEnd = null;
            }
            this._cancelFadeTimer('pause');
            if (hasVolumeFade) {
                stream.fadeTo?.(0, section.duration, section.curve);
            }
            if (hasTapeRamp) {
                stream.tapeTo?.(tapeDuration, 'stop', tapeCurve);
            }
            if (fadeType === 'scratch') {
                const style = ['wash', 'backspin', 'baby', 'stop'].includes(scratchStyle)
                    ? scratchStyle
                    : 'wash';
                stream.scratchTo?.(section.duration, style);
            }
            const targetWaitMs = hasTapeRamp
                ? hasVolumeFade
                    ? Math.max(section.duration, tapeDuration)
                    : tapeDuration
                : section.duration;
            const startTime = Date.now();
            const checkInterval = setInterval(() => {
                if (!this.isPaused || this.destroying) {
                    clearInterval(checkInterval);
                    if (timers.pause?.interval === checkInterval)
                        timers.pause = null;
                    return;
                }
                const elapsed = Date.now() - startTime;
                if (elapsed < targetWaitMs)
                    return;
                const effectsDone = hasTapeRamp
                    ? stream.checkTapeRampCompleted?.() === true
                    : fadeType !== 'scratch' ||
                        stream.checkScratchEffectCompleted?.() === true;
                const isTimeUp = elapsed > targetWaitMs + 500; // Safety timeout
                if (effectsDone || isTimeUp) {
                    clearInterval(checkInterval);
                    const drainDelayMs = hasTapeRamp ? 220 : 750;
                    const drainTimeout = setTimeout(() => {
                        if (!this.isPaused || this.destroying) {
                            if (timers.pause?.timeout === drainTimeout)
                                timers.pause = null;
                            return;
                        }
                        this._pausedAtPosition = this._realPosition();
                        stream.setCrossfadePaused?.(true);
                        this.connection?.pause?.('requested');
                        timers.pause = null;
                    }, drainDelayMs);
                    drainTimeout.unref?.();
                    if (timers.pause)
                        timers.pause.timeout = drainTimeout;
                }
            }, 25);
            checkInterval.unref?.();
            timers.pause = { interval: checkInterval };
            return true;
        }
        if (action === 'resume') {
            const stream = this.connection?.audioStream;
            if (!stream)
                return false;
            logger('debug', 'Player', `Resume fade triggered for guild ${this.guildId}`);
            if (hasVolumeFade) {
                if (stream.setFadeVolume)
                    stream.setFadeVolume(0);
                stream.fadeTo?.(1, section.duration, section.curve);
            }
            if (hasTapeRamp) {
                const currentRate = stream.getTapeRate?.() ?? 1.0;
                if (currentRate >= 0.999) {
                    stream.tapeTo?.(0, 'stop');
                }
                stream.tapeTo?.(tapeDuration, 'start', tapeCurve);
            }
            if (fadeType === 'scratch') {
                stream.scratchTo?.(0, 'stop');
                stream.scratchTo?.(section.duration, 'start');
            }
            return true;
        }
        if (action === 'trackStop') {
            const stream = this.connection?.audioStream;
            if (!stream)
                return false;
            this._cancelFadeTimer('stop');
            if (fadeType === 'volume' || fadeType === 'both') {
                stream.fadeTo?.(0, section.duration, section.curve);
            }
            if (fadeType === 'tape' || fadeType === 'both') {
                stream.tapeTo?.(section.duration, 'stop', section.curve);
            }
            if (fadeType === 'scratch') {
                const style = ['wash', 'backspin', 'baby', 'stop'].includes(scratchStyle)
                    ? scratchStyle
                    : 'stop';
                stream.scratchTo?.(section.duration, style);
            }
            timers.stop = setTimeout(() => {
                timers.stop = setTimeout(() => {
                    timers.stop = null;
                    this._isStopping = false;
                    this.connection?.stop(EndReasons.STOPPED);
                }, 750);
                timers.stop.unref?.();
            }, section.duration);
            timers.stop.unref?.();
            return true;
        }
        return false;
    }
    _getTapeConfig() {
        const config = this.tape;
        if (config?.enabled !== true)
            return null;
        const rawDuration = Number(config.duration);
        const duration = Number.isFinite(rawDuration) && rawDuration > 0
            ? Math.max(100, Math.min(5000, Math.round(rawDuration)))
            : 500;
        const curve = config.curve === 'linear' ||
            config.curve === 'exponential' ||
            config.curve === 's-curve' ||
            config.curve === 'quadratic' ||
            config.curve === 'sine' ||
            config.curve === 'sinusoidal'
            ? config.curve
            : 's-curve';
        return {
            enabled: true,
            duration,
            curve
        };
    }
    _getCrossfadeConfig() {
        const config = this.crossfade;
        if (config?.enabled !== true)
            return null;
        const duration = Number(config?.duration);
        const mode = config.mode === 'stream'
            ? 'stream'
            : config.mode === 'smart'
                ? 'smart'
                : 'preload';
        const boundedDuration = Number.isFinite(duration) && duration > 0
            ? mode === 'smart'
                ? Math.min(30000, Math.round(duration))
                : Math.max(3000, Math.min(10000, Math.round(duration)))
            : 5000;
        const minBufferMs = Math.max(20, Math.min(boundedDuration, Math.round(Number(config.minBufferMs) || 250)));
        const configuredBuffer = Math.round(Number(config.bufferMs) || 0);
        const bufferMs = Math.max(minBufferMs, configuredBuffer > 0
            ? configuredBuffer
            : mode === 'stream'
                ? minBufferMs
                : Math.min(30000, boundedDuration + Math.min(4000, boundedDuration)));
        const curve = config.curve === 'linear' ||
            config.curve === 'exponential' ||
            config.curve === 'logarithmic' ||
            config.curve === 's-curve' ||
            config.curve === 'sine' ||
            config.curve === 'sinusoidal'
            ? config.curve
            : 'sinusoidal';
        return {
            enabled: true,
            duration: boundedDuration,
            curve,
            mode,
            minBufferMs,
            bufferMs
        };
    }
    _clearCrossfadeTimer() {
        if (this._crossfadeTimer)
            clearTimeout(this._crossfadeTimer);
        if (this._crossfadePrepareTimer)
            clearTimeout(this._crossfadePrepareTimer);
        this._crossfadeTimer = null;
        this._crossfadePrepareTimer = null;
    }
    _scheduleCrossfadePreparation(_startPosition) {
        if (this._crossfadePrepareTimer) {
            clearTimeout(this._crossfadePrepareTimer);
            this._crossfadePrepareTimer = null;
        }
        const config = this._getCrossfadeConfig();
        const stream = this._getAudioStream();
        if (!config ||
            !this.track ||
            !this.nextTrack ||
            !this.nextResourceIsCrossfade ||
            this.nextResource ||
            !stream?.prepareCrossfade ||
            this.isPaused) {
            return false;
        }
        let total = this.track.endTime && this.track.endTime > 0
            ? this.track.endTime
            : this.track.info.length;
        if (!Number.isFinite(total) || total <= 0)
            return false;
        const cachedProfile = TransitionProfileCache.get(this.track.info.identifier);
        if (cachedProfile?.outroProfile?.naturalOutroPointMs &&
            cachedProfile.outroProfile.naturalOutroPointMs > 0 &&
            cachedProfile.outroProfile.naturalOutroPointMs < total &&
            !(this.track.endTime && this.track.endTime > 0)) {
            total = cachedProfile.outroProfile.naturalOutroPointMs;
        }
        const currentPosition = _startPosition ?? this._realPosition();
        const remainingMs = Math.max(0, total - currentPosition);
        const crossfadeDurationMs = config.duration || 5000;
        const prepLeadMs = config.mode === 'smart'
            ? Math.min(35000, Math.max(15000, crossfadeDurationMs * 3 + 10000))
            : config.mode === 'stream'
                ? Math.max(3000, crossfadeDurationMs + 2000)
                : Math.max(5000, crossfadeDurationMs + 4000);
        const delay = Math.max(0, remainingMs - prepLeadMs);
        const token = this._crossfadeToken;
        const payload = this.nextTrack;
        logger('debug', 'Crossfade', `Scheduling next track preparation for guild ${this.guildId} in ${Math.round(delay)}ms (${Math.round(remainingMs)}ms remaining, lead: ${prepLeadMs}ms)`);
        this._crossfadePrepareTimer = setTimeout(() => {
            this._crossfadePrepareTimer = null;
            this._prepareCrossfadeResource(token, payload).catch((error) => {
                logger('error', 'Crossfade', `Crossfade preload failed for guild ${this.guildId}: ${error.message}`);
            });
        }, delay);
        this._crossfadePrepareTimer.unref?.();
        return true;
    }
    async _prepareCrossfadeResource(token, payload) {
        const config = this._getCrossfadeConfig();
        const audioStream = this._getAudioStream();
        const currentTrack = this.track;
        if (token !== this._crossfadeToken ||
            !config ||
            !currentTrack ||
            !audioStream?.prepareCrossfade ||
            this.nextTrack !== payload ||
            this.nextResource) {
            return;
        }
        const currentStreamInfo = this.streamInfo;
        let outgoingTailRms;
        if (config.mode === 'smart' &&
            currentStreamInfo &&
            !(currentTrack.endTime && currentTrack.endTime < currentTrack.info.length)) {
            const totalTrackMs = currentTrack.endTime && currentTrack.endTime > 0
                ? currentTrack.endTime
                : currentTrack.info.length;
            const currentPosMs = this._realPosition();
            const remainingMs = Math.max(0, totalTrackMs - currentPosMs);
            const crossfadeDurationMs = config.duration || 6000;
            const minAnalysisWindowMs = Math.max(5000, crossfadeDurationMs + 2000);
            const targetWindowMs = Math.min(25000, Math.max(minAnalysisWindowMs, remainingMs));
            const windowStartMs = Math.max(0, totalTrackMs - targetWindowMs);
            const windowDurationMs = Math.min(totalTrackMs - windowStartMs, targetWindowMs + 2000);
            const priority = remainingMs <= crossfadeDurationMs * 2.5
                ? 'IMMINENT_TRANSITION'
                : 'CURRENT_OUTRO';
            void AutoMixRegistry.getInstance()
                .requestOutroAnalysis({
                track: currentTrack,
                urlData: currentStreamInfo,
                windowStartMs,
                windowDurationMs,
                remainingMs,
                priority,
                triggerSource: `player:${this.guildId}:nextTrack`,
                fetchResource: (info, uData, wStart, returnPcm) => this._fetchResource(info, uData, wStart, returnPcm, false, true)
            })
                .then((profile) => {
                outgoingTailRms = profile?.outroProfile?.sourceEndRms;
                if (profile?.outroProfile?.naturalOutroPointMs && this.nextResource) {
                    this._scheduleCrossfade();
                }
            })
                .catch((error) => {
                logger('error', 'AutoMix', `Outro analysis failed for ${currentTrack.info.identifier}`, error);
            });
        }
        const trackInfo = {
            ...payload.info,
            audioTrackId: payload.audioTrackId
        };
        logger('debug', 'Crossfade', `Preparing ${payload.info.identifier} for guild ${this.guildId}`);
        const urlData = await this.nodelink.sources.getTrackUrl(trackInfo);
        if (urlData.exception || token !== this._crossfadeToken)
            return;
        const fetched = await this._fetchResource(payload.info, urlData, 0, true, this.getAudioProcessingMode() === 'protected');
        if ('exception' in fetched || token !== this._crossfadeToken) {
            if (!('exception' in fetched))
                fetched.stream.destroy();
            return;
        }
        if (!fetched.stream.stream) {
            fetched.stream.destroy();
            return;
        }
        const prepared = (audioStream.hasCrossfade?.() ?? true) &&
            audioStream.prepareCrossfade(fetched.stream.stream, {
                durationMs: config.duration,
                mode: config.mode,
                outgoingTrackId: currentTrack.info.identifier,
                incomingTrackId: payload.info.identifier,
                getOutgoingTailRms: () => TransitionProfileCache.get(currentTrack.info.identifier)
                    ?.outroProfile?.sourceEndRms ?? outgoingTailRms,
                getOutgoingProfile: () => TransitionProfileCache.get(currentTrack.info.identifier) ?? null,
                getIncomingProfile: () => TransitionProfileCache.get(payload.info.identifier) ?? null,
                minBufferMs: config.minBufferMs,
                bufferMs: Math.min(30000, Math.max(config.bufferMs, Math.min(16000, config.duration * 2 + 4000), this._crossfadePreparationSafetyMs + config.minBufferMs))
            }, (consumedMs) => this._completeCrossfade(token, consumedMs));
        if (!prepared || token !== this._crossfadeToken) {
            fetched.stream.destroy();
            if (!(audioStream.hasCrossfade?.() ?? true) &&
                token === this._crossfadeToken) {
                this.nextResourceIsCrossfade = false;
                this.nextTrack = null;
                void this.preload(payload);
            }
            return;
        }
        this.nextResource = fetched.stream;
        this.nextStreamInfo = { ...urlData, trackInfo: payload.info };
        logger('debug', 'Crossfade', `Attached ${payload.info.identifier} to the PCM bridge for guild ${this.guildId}`);
        this._scheduleCrossfade();
    }
    _scheduleCrossfade(startPosition) {
        if (this._crossfadeTimer)
            clearTimeout(this._crossfadeTimer);
        this._crossfadeTimer = null;
        const config = this._getCrossfadeConfig();
        const stream = this._getAudioStream();
        if (!config ||
            !this.track ||
            !this.nextTrack ||
            !this.nextResourceIsCrossfade ||
            !this.nextResource ||
            !stream?.startCrossfade ||
            this.isPaused ||
            this.track.info.isStream) {
            return false;
        }
        let total = this.track.endTime && this.track.endTime > 0
            ? this.track.endTime
            : this.track.info.length;
        if (!Number.isFinite(total) || total <= 0)
            return false;
        const cachedProfile = TransitionProfileCache.get(this.track.info.identifier);
        if (cachedProfile?.outroProfile?.naturalOutroPointMs &&
            cachedProfile.outroProfile.naturalOutroPointMs > 0 &&
            cachedProfile.outroProfile.naturalOutroPointMs < total &&
            !(this.track.endTime && this.track.endTime > 0)) {
            total = cachedProfile.outroProfile.naturalOutroPointMs;
        }
        const position = startPosition ?? this._realPosition();
        const remainingTotal = Math.max(1, total - position);
        const maxShortTrackOverlap = config.mode !== 'smart' &&
            total < config.duration * 1.2 &&
            position < 1000
            ? Math.max(1, Math.floor(total * 0.5))
            : config.duration;
        const duration = Math.min(config.duration, maxShortTrackOverlap, remainingTotal);
        const selectionWindow = config.mode === 'smart' ? getCrossfadeSelectionWindowMs(duration) : 0;
        const transitionWindow = duration + selectionWindow;
        const playbackRate = Math.max(0.01, stream.getEffectiveRate?.() ?? 1);
        const pipelineLead = this._getPipelineLeadMs(stream, position);
        const delay = Math.max(0, (total - position - transitionWindow - pipelineLead) / playbackRate);
        const token = this._crossfadeToken;
        this._crossfadeTimer = setTimeout(() => {
            this._crossfadeTimer = null;
            if (token !== this._crossfadeToken || this.isPaused)
                return;
            const attemptStart = () => {
                if (token !== this._crossfadeToken || this.isPaused)
                    return;
                const currentPosition = this._realPosition();
                const remaining = Math.max(1, total - currentPosition);
                const currentPipelineLead = this._getPipelineLeadMs(stream, currentPosition);
                const sourceRemaining = Math.max(1, remaining - currentPipelineLead);
                const waitMs = sourceRemaining - transitionWindow;
                if (waitMs > 20) {
                    this._crossfadeTimer = setTimeout(attemptStart, Math.min(250, waitMs / playbackRate));
                    this._crossfadeTimer.unref?.();
                    return;
                }
                const started = stream.startCrossfade?.(Math.min(duration, sourceRemaining), config.curve, sourceRemaining, config.mode) ?? false;
                if (started) {
                    logger('debug', 'Crossfade', `Armed musical selection window for guild ${this.guildId} with ${Math.round(sourceRemaining)}ms remaining and ${Math.round(currentPipelineLead)}ms pipeline lead`);
                    return;
                }
                if (sourceRemaining <= 20) {
                    logger('debug', 'Crossfade', `Next track was not ready at the transition point for guild ${this.guildId}`);
                    return;
                }
                this._crossfadeTimer = setTimeout(attemptStart, 20);
                this._crossfadeTimer.unref?.();
            };
            attemptStart();
        }, delay);
        this._crossfadeTimer.unref?.();
        return true;
    }
    _rescheduleCrossfade(startPosition) {
        if (this.nextResourceIsCrossfade && this._fadeTimers.trackEnd) {
            clearTimeout(this._fadeTimers.trackEnd);
            this._fadeTimers.trackEnd = null;
        }
        if (this._getAudioStream()?.getCrossfadeState?.().active)
            return true;
        return this.nextResource
            ? this._scheduleCrossfade(startPosition)
            : this._scheduleCrossfadePreparation(startPosition);
    }
    _completeCrossfade(token, consumedMs) {
        if (token !== this._crossfadeToken ||
            !this.track ||
            !this.nextTrack ||
            !this.nextResource ||
            !this.nextResourceIsCrossfade) {
            return;
        }
        const previousTrack = this.track;
        const promotedTrack = this.nextTrack;
        const promotedResource = this.nextResource;
        const promotedStreamInfo = this.nextStreamInfo;
        this._clearCrossfadeTimer();
        this._emitTrackEnd(EndReasons.CROSSFADE);
        if (this._crossfadeCurrentResource) {
            this._crossfadeCurrentResource.destroy();
        }
        this.track = promotedTrack;
        this._isRecovering = false;
        this._isSeeking = false;
        this.nextTrack = null;
        this.nextResource = null;
        this.nextStreamInfo = null;
        this.nextResourceIsCrossfade = false;
        this._crossfadePreparationSafetyMs = 0;
        this._crossfadeCurrentResource = promotedResource;
        this.streamInfo = promotedStreamInfo;
        this._resetAudioConsumptionBaseline(consumedMs, this._getAudioStream()?.getConsumedMs?.() ?? 0);
        this.position = consumedMs;
        this._lyricsBasePosition = consumedMs;
        this._lyricsBasePackets =
            this.connection?.statistics?.packetsExpected ?? this._lyricsBasePackets;
        this._tapeBaseLagMs = this._getAudioStream()?.getTapeLagMs?.() ?? 0;
        this._lastPosition = consumedMs;
        this.sponsorBlock.segments = [];
        this.sponsorBlock.lastSkippedUuid = null;
        logger('info', 'Crossfade', `Transitioned ${previousTrack.info.identifier} to ${promotedTrack.info.identifier} for guild ${this.guildId}`);
        this._emitTrackStart().catch((error) => this._onError(error));
        this._fading('trackEndSchedule', { startPosition: consumedMs });
    }
    _destroyCrossfadeResources(preserveQueuedTrack = false) {
        if (this.nextTrack?.info.identifier) {
            AutoMixRegistry.getInstance().cancelTrackAnalysis(this.nextTrack.info.identifier);
        }
        const keepQueuedTrack = preserveQueuedTrack &&
            this.nextResourceIsCrossfade &&
            this.nextTrack !== null;
        this._clearCrossfadeTimer();
        this._crossfadeToken += 1;
        this._getAudioStream()?.clearCrossfade?.();
        if (this._crossfadeCurrentResource) {
            this._crossfadeCurrentResource.destroy();
            this._crossfadeCurrentResource = null;
        }
        if (this.nextResourceIsCrossfade && this.nextResource) {
            this.nextResource.destroy();
        }
        if (this.nextResourceIsCrossfade) {
            this.nextResource = null;
            this.nextStreamInfo = null;
            if (!keepQueuedTrack)
                this.nextTrack = null;
        }
        this.nextResourceIsCrossfade = keepQueuedTrack;
    }
    setCrossfade(config) {
        logger('debug', 'Player', `[Action: setCrossfade] Method invoked for guild ${this.guildId}`);
        this.crossfade = config;
        this._clearCrossfadeTimer();
        const resolved = this._getCrossfadeConfig();
        if (this.nextResourceIsCrossfade && !resolved) {
            const pendingNext = this.nextTrack;
            const isActiveTransition = Boolean(this._getAudioStream()?.getCrossfadeState?.().active);
            this.clearNextTrack();
            if (!isActiveTransition && pendingNext) {
                void this.preload(pendingNext);
            }
            this._fading('trackEndSchedule', { startPosition: this._realPosition() });
        }
        else if (this.nextResourceIsCrossfade) {
            this._rescheduleCrossfade();
        }
        else if (resolved &&
            this.nextTrack &&
            (this._getAudioStream()?.hasCrossfade?.() ?? false)) {
            const pendingNext = this.nextTrack;
            void this.preload(pendingNext);
        }
        return true;
    }
    _resetAudioConsumptionBaseline(position, consumedMs = 0) {
        this._audioTrackBasePositionMs = Math.max(0, position);
        this._audioConsumedBaselineMs = Math.max(0, consumedMs);
    }
    _getPipelineLeadMs(stream, playbackPosition) {
        const consumedMs = stream.getConsumedMs?.();
        if (!Number.isFinite(consumedMs))
            return 0;
        const decodedElapsed = Math.max(0, (consumedMs ?? 0) - this._audioConsumedBaselineMs);
        const playedElapsed = Math.max(0, playbackPosition - this._audioTrackBasePositionMs);
        return Math.min(10000, Math.max(0, decodedElapsed - playedElapsed));
    }
}
