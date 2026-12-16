import { Transform, type TransformCallback } from 'node:stream'
import type { AudioMixer } from '../../typings/playback/player.types.ts'
import type {
  IFadeTransformer,
  IScratchTransformer,
  ITapeTransformer,
  IVolumeTransformer,
  ScratchStyle
} from '../../typings/playback/processing.types.ts'
import type { AudioProcessingMode } from './audioContract.ts'
import { FadeTransformer } from './FadeTransformer.ts'
import { Float32AudioMixer } from './Float32AudioMixer.ts'
import { int16PcmToFloat32Pcm } from './float32Pcm.ts'
import { ScratchTransformer } from './ScratchTransformer.ts'
import { TapeTransformer } from './TapeTransformer.ts'

const FRAME_SIZE = 3840
const EMPTY_BUFFER = Buffer.alloc(0)
const PROTECTED_FRAME_SIZE = FRAME_SIZE * 2
const DEFAULT_SAMPLE_RATE = 48000
const DEFAULT_CHANNELS = 2

type Float32Processor = { processFloat32?: (pcm: Buffer) => Buffer }

/**
 * Controller that coordinates filters, volume, fading, scratching, and mixing in a single stream.
 * @public
 */
export class FlowController extends Transform {
  private readonly volume: IVolumeTransformer
  private fade: IFadeTransformer | null
  private readonly createFade: () => IFadeTransformer
  private tape: ITapeTransformer | null
  private readonly createTape: () => ITapeTransformer
  private scratch: IScratchTransformer | null
  private readonly createScratch: () => IScratchTransformer
  private readonly audioMixer: AudioMixer | null
  private pendingBuffer: Buffer | null
  private pendingLength: number
  private readonly processingMode: AudioProcessingMode
  private readonly frameSize: number
  private readonly float32Mixer: Float32AudioMixer | null

  constructor(
    volume: IVolumeTransformer,
    fade?: IFadeTransformer | (() => IFadeTransformer),
    tape?: ITapeTransformer | (() => ITapeTransformer),
    scratch?: IScratchTransformer | (() => IScratchTransformer),
    audioMixer: AudioMixer | null = null,
    processingMode: AudioProcessingMode = 'legacy'
  ) {
    super({
      highWaterMark:
        (processingMode === 'protected' ? PROTECTED_FRAME_SIZE : FRAME_SIZE) * 4
    })

    this.volume = volume
    this.fade = typeof fade === 'function' || !fade ? null : fade
    this.createFade =
      typeof fade === 'function'
        ? fade
        : () =>
            new FadeTransformer({
              type: 's16le',
              volume: 1.0,
              sampleRate: DEFAULT_SAMPLE_RATE,
              channels: DEFAULT_CHANNELS
            })
    this.tape = typeof tape === 'function' || !tape ? null : tape
    this.createTape =
      typeof tape === 'function'
        ? tape
        : () =>
            new TapeTransformer({
              sampleRate: DEFAULT_SAMPLE_RATE,
              channels: DEFAULT_CHANNELS
            })
    this.scratch = typeof scratch === 'function' || !scratch ? null : scratch
    this.createScratch =
      typeof scratch === 'function'
        ? scratch
        : () =>
            new ScratchTransformer({
              sampleRate: DEFAULT_SAMPLE_RATE,
              channels: DEFAULT_CHANNELS
            })
    this.audioMixer = audioMixer
    this.processingMode = processingMode
    this.frameSize =
      processingMode === 'protected' ? PROTECTED_FRAME_SIZE : FRAME_SIZE
    this.float32Mixer =
      processingMode === 'protected' ? new Float32AudioMixer() : null
    this.pendingBuffer = EMPTY_BUFFER
    this.pendingLength = 0
  }

  private _applyStages(input: Buffer): Buffer {
    let output = input

    if (this.processingMode === 'protected') {
      for (const [name, stage] of [
        ['TapeTransformer', this.tape],
        ['ScratchTransformer', this.scratch]
      ] as const) {
        if (!stage) continue
        const fn = (stage as unknown as Float32Processor).processFloat32
        if (stage.isActive() && !fn)
          throw new Error(`${name} does not support Protected Float32 processing`)
        if (fn) output = fn.call(stage, output)
      }
      const volumeFloat = (this.volume as unknown as Float32Processor)
        .processFloat32
      if (!volumeFloat)
        throw new Error('Protected flow component lacks Float32 support')
      output = volumeFloat.call(this.volume, output)
      if (this.fade) {
        const fadeFloat = (this.fade as unknown as Float32Processor)
          .processFloat32
        if (!fadeFloat)
          throw new Error('Protected flow component lacks Float32 support')
        output = fadeFloat.call(this.fade, output)
      }
      return this._mixProtected(output)
    }

    if (this.tape) output = this.tape.process(output)
    if (this.scratch) output = this.scratch.process(output)
    output = this.volume.process(output)
    if (this.fade) output = this.fade.process(output)

    if (
      this.audioMixer &&
      this.audioMixer.enabled !== false &&
      this.audioMixer.hasActiveLayers()
    ) {
      try {
        const layerChunks = this.audioMixer.readLayerChunks(output.length)
        output = this.audioMixer.mixBuffers(output, layerChunks)
      } catch (_error) {}
    }

    return output
  }

  private _processFrame(frame: Buffer): void {
    const output = this._applyStages(frame)
    if (output.length > 0) this.push(output)
  }

  private _mixProtected(output: Buffer): Buffer {
    if (!this.audioMixer || this.audioMixer.enabled === false) return output
    const layerChunks = this.audioMixer.readLayerChunksAligned(
      output.length / 8
    )
    if (layerChunks.size === 0) return output
    const format = this.float32Mixer!.format
    const sources = [{ data: output, gain: 1, format }]
    for (const layer of layerChunks.values()) {
      sources.push({
        data: int16PcmToFloat32Pcm(layer.buffer),
        gain: layer.volume,
        format
      })
    }
    return this.float32Mixer!.mix(sources)
  }

  /**
   * Sets the volume gain.
   * @param volume - New volume level.
   */
  public setVolume(volume: number): void {
    this.volume.setVolume(volume)
  }

  /**
   * Calculates the combined playback rate of internal effects (tape, scratch).
   */
  public getEffectiveRate(): number {
    return (this.tape?.getRate() ?? 1) * (this.scratch?.getRate() ?? 1)
  }

  /**
   * Sets the fade gain immediately.
   * @param volume - New fade volume.
   */
  public setFadeVolume(volume: number): void {
    ;(this.fade ??= this.createFade()).setGain(volume)
  }

  public fadeTo(volume: number, durationMs: number, curve?: string): void {
    ;(this.fade ??= this.createFade()).fadeTo(volume, durationMs, curve)
  }

  public tapeTo(
    durationMs: number,
    type: 'start' | 'stop',
    curve?: string
  ): void {
    const tape = (this.tape ??= this.createTape())
    if (this.processingMode === 'protected' && !('processFloat32' in tape)) {
      throw new Error(
        'Tape effects are not available in Protected mode until Float32 resampling is supported'
      )
    }
    tape.tapeTo(durationMs, type, curve)
  }

  public scratchTo(durationMs: number, style: ScratchStyle): void {
    const scratch = (this.scratch ??= this.createScratch())
    if (this.processingMode === 'protected' && !('processFloat32' in scratch)) {
      throw new Error(
        'Scratch effects are not available in Protected mode until Float32 resampling is supported'
      )
    }
    scratch.scratchTo(durationMs, style)
  }

  public checkTapeRampCompleted(): boolean {
    return this.tape?.checkRampCompleted() ?? false
  }

  public getTapeRate(): number {
    return this.tape?.getRate() ?? 1.0
  }

  public getTapeLagMs(): number {
    return this.tape?.getLagMs?.() ?? 0
  }

  public checkScratchEffectCompleted(): boolean {
    return this.scratch?.checkEffectCompleted() ?? false
  }

  public setLoudnessNormalizer(enabled: boolean): void {
    if ('setAGCEnabled' in this.volume) {
      ;(
        this.volume as unknown as { setAGCEnabled?: (enabled: boolean) => void }
      ).setAGCEnabled?.(enabled)
    }
  }

  /**
   * Updates filters in the pipeline via the FlowController.
   * Note: FlowController currently doesn't manage filters itself,
   * this is a no-op placeholder to match the expected interface.
   * @param _filters - The filter settings.
   */
  public setFilters(
    _filters: import('../../typings/playback/player.types.ts').FiltersState
  ): void {
    // This exists to satisfy streamProcessor's type check and avoid 'as any'
  }

  public override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    if (!this.pendingBuffer) {
      callback()
      return
    }

    let offset = 0

    if (this.pendingLength > 0) {
      const needed = this.frameSize - this.pendingLength
      const toCopy = Math.min(needed, chunk.length)
      chunk.copy(this.pendingBuffer, this.pendingLength, 0, toCopy)
      this.pendingLength += toCopy
      offset += toCopy

      if (this.pendingLength === this.frameSize) {
        /* INFO: Downstream may keep the assembled frame while more input arrives. */
        const frame = this.pendingBuffer
        this.pendingBuffer = EMPTY_BUFFER
        this.pendingLength = 0
        this._processFrame(frame)
      }
    }

    const remaining = chunk.length - offset
    const fullFrameBytes = remaining - (remaining % this.frameSize)
    const end = offset + fullFrameBytes

    for (let i = offset; i < end; i += this.frameSize) {
      this._processFrame(chunk.subarray(i, i + this.frameSize))
    }

    if (end < chunk.length) {
      this.pendingLength = chunk.length - end
      /* INFO: A partial frame can outlive the shared buffer pool. */
      this.pendingBuffer = Buffer.allocUnsafeSlow(this.frameSize)
      chunk.copy(this.pendingBuffer, 0, end)
    }

    callback()
  }

  public override _flush(callback: TransformCallback): void {
    let remaining =
      this.pendingLength > 0
        ? (this.pendingBuffer?.subarray(0, this.pendingLength) ?? EMPTY_BUFFER)
        : EMPTY_BUFFER
    this.pendingLength = 0

    if (remaining.length > 0) {
      remaining = this._applyStages(remaining)
      const finalRemainder =
        remaining.length % (this.processingMode === 'protected' ? 8 : 4)
      if (finalRemainder > 0) {
        remaining = remaining.subarray(0, remaining.length - finalRemainder)
      }
      if (remaining.length > 0) this.push(remaining)
    }

    if (this.tape?.isActive()) {
      const drained =
        this.processingMode === 'protected'
          ? (this.tape.flushFloat32?.() ?? EMPTY_BUFFER)
          : this.tape.flush()
      if (drained.length > 0) {
        let out = drained
        if (this.processingMode === 'protected') {
          if (this.scratch) {
            const fn = (this.scratch as unknown as Float32Processor)
              .processFloat32
            if (fn) out = fn.call(this.scratch, out)
          }
          const volumeFloat = (this.volume as unknown as Float32Processor)
            .processFloat32
          if (volumeFloat) out = volumeFloat.call(this.volume, out)
          if (this.fade) {
            const fadeFloat = (this.fade as unknown as Float32Processor)
              .processFloat32
            if (fadeFloat) out = fadeFloat.call(this.fade, out)
          }
          out = this._mixProtected(out)
        } else {
          if (this.scratch) out = this.scratch.process(out)
          out = this.volume.process(out)
          if (this.fade) out = this.fade.process(out)
        }
        const remainder =
          out.length % (this.processingMode === 'protected' ? 8 : 4)
        if (remainder > 0) out = out.subarray(0, out.length - remainder)
        if (out.length > 0) this.push(out)
      }
    }

    if (this.scratch?.isActive()) {
      const silence = Buffer.alloc(this.frameSize, 0)
      let drainLimit = 500
      while (this.scratch?.isActive() && drainLimit-- > 0) {
        this._processFrame(silence)
      }
    }

    callback()
  }

  override _destroy(
    _err: Error | null,
    cb: (error?: Error | null) => void
  ): void {
    this.pendingBuffer = null
    this.tape?.destroy()
    this.scratch?.destroy()
    this.fade?.destroy()
    cb(null)
  }
}
