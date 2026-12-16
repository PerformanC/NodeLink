import {
  finished,
  pipeline,
  type Readable,
  Transform,
  type TransformCallback
} from 'node:stream'
import type {
  AudioMixer,
  FiltersState,
  NodeLink
} from '../../typings/playback/player.types.ts'
import type { ScratchStyle } from '../../typings/playback/processing.types.ts'
import { Decoder as OpusDecoder, Encoder as OpusEncoder } from '../opus/Opus.ts'
import { FlowController } from './FlowController.ts'
import { FiltersManager } from './filtersManager.ts'
import { VolumeTransformer } from './VolumeTransformer.ts'

const SILK_FRAME_MS = [10, 20, 40, 60] as const
const HYBRID_FRAME_MS = [10, 20] as const
const CELT_FRAME_MS = [2.5, 5, 10, 20] as const

export function getOpusPacketDurationMs(packet: Buffer): number {
  if (!packet?.length) return 20
  const toc = packet[0]!
  const config = toc >> 3
  const code = toc & 3
  const frames =
    code === 0 ? 1 : code < 3 ? 2 : packet.length >= 2 ? packet[1]! & 0x3f : 1
  const frameMs =
    config < 12
      ? SILK_FRAME_MS[config & 3]!
      : config < 16
        ? HYBRID_FRAME_MS[config & 1]!
        : CELT_FRAME_MS[config & 3]!
  return frameMs * Math.max(1, frames)
}

export function hasActiveFilterState(filters?: FiltersState): boolean {
  if (!filters || typeof filters !== 'object') return false
  const payload =
    'filters' in filters && filters.filters && typeof filters.filters === 'object'
      ? (filters.filters as Record<string, unknown>)
      : (filters as Record<string, unknown>)
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'volume') continue
    if (value === null || value === undefined || value === false) continue
    if (Array.isArray(value) && value.length === 0) continue
    if (typeof value === 'object' && Object.keys(value).length === 0) continue
    return true
  }
  return false
}

export interface OpusPassthroughEligibility {
  isWebmOpus: boolean
  returnPCM: boolean
  isProtectedMode: boolean
  enableCrossfade: boolean
  enableAGC: boolean
  hasSeekOrTrim: boolean
  volume: number
  initialFilters?: FiltersState
  audioMixer: AudioMixer | null
  nodelink: NodeLink
}

export function canPassthroughWebmOpus(
  ctx: OpusPassthroughEligibility
): boolean {
  if (!ctx.isWebmOpus || ctx.returnPCM || ctx.isProtectedMode) return false
  if (ctx.enableCrossfade || ctx.enableAGC || ctx.hasSeekOrTrim) return false
  if (ctx.volume !== 1.0 || hasActiveFilterState(ctx.initialFilters))
    return false

  const audio = ctx.nodelink.options.playback.audio
  if (audio?.visualization === true || audio?.automix?.enabled) return false
  if (ctx.nodelink.extensions?.audioInterceptors?.length) return false
  if (ctx.audioMixer?.enabled !== false && ctx.audioMixer?.hasActiveLayers())
    return false

  return true
}

interface PcmChain {
  decoder: OpusDecoder
  filters: FiltersManager
  flowController: FlowController
  encoder: OpusEncoder
}

export class OpusPassthroughTransform extends Transform {
  private readonly nodelink: NodeLink
  private readonly audioMixer: AudioMixer | null
  private readonly sampleRate: number
  private readonly channels: number
  private volume = 1.0
  private enableAGC = false
  private currentFilters: FiltersState = {}
  private consumedMs = 0
  private pcmChain: PcmChain | null = null

  constructor(
    nodelink: NodeLink,
    audioMixer: AudioMixer | null,
    sampleRate = 48000,
    channels = 2
  ) {
    /*
      INFO: Object-mode reads preserve the one-Opus-packet-per-RTP-payload boundary.
      SOURCES:
        - https://nodejs.org/api/stream.html#readablereadsize
        - https://www.rfc-editor.org/rfc/rfc7587.html#section-4.2
    */
    super({ readableObjectMode: true, writableHighWaterMark: 16 * 1024 })
    this.nodelink = nodelink
    this.audioMixer = audioMixer
    this.sampleRate = sampleRate
    this.channels = channels
  }

  private _ensurePcmChain(): PcmChain {
    if (this.pcmChain) return this.pcmChain

    const decoder = new OpusDecoder({
      rate: this.sampleRate,
      channels: this.channels
    })
    const filters = new FiltersManager(
      this.nodelink,
      this.currentFilters,
      {},
      'legacy'
    )
    const volumeTransformer = new VolumeTransformer({
      type: 's16le',
      volume: this.volume,
      enableAGC: this.enableAGC,
      reuseInputBuffer: true,
      lookaheadMs: this.nodelink.options.playback.audio?.lookaheadMs,
      gateThresholdLUFS: this.nodelink.options.playback.audio?.gateThresholdLUFS
    })
    const flowController = new FlowController(
      volumeTransformer,
      undefined,
      undefined,
      undefined,
      this.audioMixer,
      'legacy'
    )
    const encoder = new OpusEncoder({
      rate: this.sampleRate,
      channels: this.channels,
      complexity: this.nodelink.options.playback.audio?.opusComplexity
    })
    encoder.setDTX(false)

    encoder.on('data', (opusChunk: Buffer) => {
      if (!this.destroyed) this.push(opusChunk)
    })

    pipeline(
      [decoder, filters, flowController, encoder] as unknown as Readable[],
      (err: Error | null) => {
        if (err && !this.destroyed) this.destroy(err)
      }
    )

    this.pcmChain = { decoder, filters, flowController, encoder }
    return this.pcmChain
  }

  getConsumedMs(): number {
    return this.consumedMs
  }

  getEffectiveRate(): number {
    if (!this.pcmChain) return 1.0
    return (
      this.pcmChain.filters.getRate() *
      this.pcmChain.flowController.getEffectiveRate()
    )
  }

  setVolume(volume: number): void {
    this.volume = volume
    if (!this.pcmChain && volume === 1.0) return
    this._ensurePcmChain().flowController.setVolume(volume)
  }

  setFilters(filters: FiltersState): void {
    this.currentFilters = filters
    if (!this.pcmChain && !hasActiveFilterState(filters)) return
    this._ensurePcmChain().filters.update(filters)
  }

  setFadeVolume(volume: number): void {
    if (!this.pcmChain && volume === 1.0) return
    this._ensurePcmChain().flowController.setFadeVolume(volume)
  }

  fadeTo(volume: number, durationMs: number, curve?: string): void {
    this._ensurePcmChain().flowController.fadeTo(volume, durationMs, curve)
  }

  tapeTo(durationMs: number, type: 'start' | 'stop', curve?: string): void {
    this._ensurePcmChain().flowController.tapeTo(durationMs, type, curve)
  }

  scratchTo(durationMs: number, style: ScratchStyle): void {
    this._ensurePcmChain().flowController.scratchTo(durationMs, style)
  }

  checkTapeRampCompleted(): boolean {
    return this.pcmChain?.flowController.checkTapeRampCompleted() ?? false
  }

  getTapeRate(): number {
    return this.pcmChain?.flowController.getTapeRate() ?? 1.0
  }

  getTapeLagMs(): number {
    return this.pcmChain?.flowController.getTapeLagMs() ?? 0
  }

  hasCrossfade(): boolean {
    return false
  }

  checkScratchEffectCompleted(): boolean {
    return this.pcmChain?.flowController.checkScratchEffectCompleted() ?? false
  }

  setLoudnessNormalizer(enabled: boolean): void {
    this.enableAGC = enabled
    if (!this.pcmChain && !enabled) return
    this._ensurePcmChain().flowController.setLoudnessNormalizer(enabled)
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    this.consumedMs += getOpusPacketDurationMs(chunk)

    if (
      !this.pcmChain &&
      this.audioMixer &&
      this.audioMixer.enabled !== false &&
      this.audioMixer.hasActiveLayers()
    ) {
      this._ensurePcmChain()
    }

    if (!this.pcmChain) {
      this.push(chunk)
      callback()
      return
    }

    if (this.pcmChain.decoder.write(chunk)) {
      callback()
    } else {
      this.pcmChain.decoder.once('drain', callback)
    }
  }

  override _flush(callback: TransformCallback): void {
    if (!this.pcmChain) return callback()
    const { decoder, encoder } = this.pcmChain
    if (encoder.readableEnded || encoder.destroyed) return callback()
    finished(encoder, () => callback())
    decoder.end()
  }

  override _destroy(
    err: Error | null,
    callback: (error?: Error | null) => void
  ): void {
    if (this.pcmChain) {
      const { decoder, filters, flowController, encoder } = this.pcmChain
      this.pcmChain = null
      encoder.destroy()
      flowController.destroy()
      filters.destroy()
      decoder.destroy()
    }
    callback(err)
  }
}
