import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { Transform } from 'node:stream'
import type {
  OpusApplication,
  OpusDecoderInstance,
  OpusEncoderInstance,
  OpusInstanceResult,
  OpusLibrary
} from '../../typings/playback/opus.types.ts'
import { bufferPool } from '../structs/BufferPool.ts'

const require = createRequire(import.meta.url)

const OPUS_MAX_PACKET_SIZE = 4000
const OPUS_MAX_PACKET_DURATION_MS = 120
const PCM_SAMPLE_BYTES = 2
const PCM_QUEUE_FRAMES = 2
const OPUS_FRAMES_PER_SECOND = 50

/*
  INFO: encodeInto and decodeInto run synchronously. Copy each result before
    push() can re-enter the pipeline and overwrite the shared scratch buffer.
*/
const encodedScratch = Buffer.allocUnsafeSlow(OPUS_MAX_PACKET_SIZE)
let pcmScratch: Buffer = Buffer.alloc(0)

const OPUS_CTL = {
  BITRATE: 4002,
  COMPLEXITY: 4010,
  FEC: 4012,
  PLP: 4014,
  DTX: 4016
}

let ACTIVE_LIB: OpusLibrary | null = null

const _getLib = (): OpusLibrary => {
  if (ACTIVE_LIB) return ACTIVE_LIB
  const primary = '@toddynnn/voice-opus'
  const libs: Array<{
    name: string
    pick: (mod: Record<string, unknown>) => unknown
  }> = [
    // biome-ignore lint: TypeScript requires bracket access for index signatures
    { name: primary, pick: (m) => m['OpusEncoder'] },
    // biome-ignore lint: TypeScript requires bracket access for index signatures
    { name: 'toddy-mediaplex', pick: (m) => m['OpusEncoder'] },
    // biome-ignore lint: TypeScript requires bracket access for index signatures
    { name: '@discordjs/opus', pick: (m) => m['OpusEncoder'] },
    { name: 'opusscript', pick: (m) => m }
  ]

  for (const l of libs) {
    try {
      /* INFO: Bun AOT needs a constant require path to embed the encoder. */
      const mod = (
        l.name === primary ? require(primary) : require(l.name)
      ) as Record<string, unknown>
      const Encoder = l.pick(mod) as OpusLibrary['Encoder']
      if (Encoder) {
        ACTIVE_LIB = { name: l.name, Encoder }
        return ACTIVE_LIB
      }
    } catch (e: unknown) {
      if (
        e instanceof Error &&
        // biome-ignore lint/complexity/useLiteralKeys: index signature requires bracket access
        (e as unknown as Record<string, unknown>)['code'] !== 'MODULE_NOT_FOUND'
      )
        throw e
    }
  }
  throw new Error('No compatible Opus library found.')
}

const _createInstance = (
  rate: number,
  channels: number,
  app: OpusApplication | number | string
): OpusInstanceResult => {
  const lib = _getLib()
  const { name, Encoder } = lib

  let type: number | string = app
  if (name === 'opusscript' && typeof app === 'string') {
    type =
      Encoder.Application[app.toUpperCase()] ??
      // biome-ignore lint/complexity/useLiteralKeys: index signature requires bracket access
      Encoder.Application['VOIP'] ??
      2048
  }

  return { instance: new Encoder(rate, channels, type), lib }
}

const _applyCtl = (
  enc: OpusEncoderInstance,
  _libName: string,
  id: number,
  val: number
): void => {
  if (!enc) throw new Error('Encoder not ready.')

  if (id === OPUS_CTL.BITRATE) {
    enc.setBitrate(val)
    return
  }

  const fn = enc.applyEncoderCTL || enc.applyEncoderCtl || enc.encoderCTL
  fn?.call(enc, id, val)
}

export class Encoder extends Transform {
  private enc: OpusEncoderInstance | null
  private lib: OpusLibrary
  private frameSize: number
  private frameBytes: number
  private leftover: Buffer | null
  private leftoverStorage: Buffer | null

  constructor({
    rate = 48000,
    channels = 2,
    frameSize = 960,
    application = 'audio',
    complexity
  }: {
    rate?: number
    channels?: number
    frameSize?: number
    application?: OpusApplication | number | string
    complexity?: number
  } = {}) {
    const frameBytes = frameSize * channels * PCM_SAMPLE_BYTES
    super({
      readableObjectMode: true,
      writableHighWaterMark: frameBytes * PCM_QUEUE_FRAMES
    })

    const { instance, lib } = _createInstance(rate, channels, application)
    this.enc = instance as OpusEncoderInstance
    this.lib = lib
    this.frameSize = frameSize
    this.frameBytes = frameBytes
    this.leftover = null
    this.leftoverStorage = null
    /* INFO: An omitted complexity preserves the selected codec library's default. */
    if (complexity !== undefined) {
      _applyCtl(this.enc, this.lib.name, OPUS_CTL.COMPLEXITY, complexity)
    }
  }

  override _transform(
    chunk: Buffer,
    _encoding: string,
    cb: (err?: Error) => void
  ): void {
    if (!chunk?.length) {
      cb()
      return
    }
    if (!this.enc) {
      cb(new Error('Encoder destroyed.'))
      return
    }

    let buf: Buffer
    let pooledBuf: Buffer | null = null

    if (this.leftover?.length) {
      const totalLen = this.leftover.length + chunk.length
      pooledBuf = bufferPool.acquire(totalLen)
      this.leftover.copy(pooledBuf, 0)
      chunk.copy(pooledBuf, this.leftover.length)
      if (this.leftoverStorage) bufferPool.release(this.leftoverStorage)
      this.leftover = null
      this.leftoverStorage = null
      buf = pooledBuf.subarray(0, totalLen)
    } else {
      buf = chunk
    }

    const frames = Math.floor(buf.length / this.frameBytes)
    const consumed = frames * this.frameBytes

    for (let i = 0; i < frames; i++) {
      const off = i * this.frameBytes
      const frame =
        buf.length === this.frameBytes
          ? buf
          : buf.subarray(off, off + this.frameBytes)

      try {
        let encoded: Buffer
        if (this.enc.encodeInto) {
          const written = this.enc.encodeInto(frame, encodedScratch)
          encoded = Buffer.allocUnsafe(written)
          encodedScratch.copy(encoded, 0, 0, written)
        } else {
          encoded =
            this.lib.name === 'opusscript'
              ? this.enc.encode(frame, this.frameSize)
              : this.enc.encode(frame)
        }

        this.push(encoded)
      } catch (e) {
        this.leftover = null
        this.leftoverStorage = null
        if (pooledBuf) bufferPool.release(pooledBuf)
        cb(e instanceof Error ? e : new Error(String(e)))
        return
      }
    }

    if (consumed < buf.length) {
      const remaining = buf.subarray(consumed)
      this.leftoverStorage = bufferPool.acquire(remaining.length)
      remaining.copy(this.leftoverStorage, 0, 0, remaining.length)
      this.leftover = this.leftoverStorage.subarray(0, remaining.length)
    }

    // Release the temporary concatenation buffer back to the pool
    if (pooledBuf) bufferPool.release(pooledBuf)
    cb()
  }

  override _flush(cb: (err?: Error) => void): void {
    if (this.leftover) {
      if (this.leftoverStorage) bufferPool.release(this.leftoverStorage)
      this.leftover = null
      this.leftoverStorage = null
    }
    cb()
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.lib.name === 'opusscript' && this.enc && this.enc.delete) {
      this.enc.delete()
    }
    this.enc = null
    if (this.leftover) {
      if (this.leftoverStorage) bufferPool.release(this.leftoverStorage)
      this.leftover = null
      this.leftoverStorage = null
    }
    cb(err)
  }

  setBitrate(v: number): void {
    const val = v < 500 ? 500 : Math.min(v, 512000)
    if (this.enc) _applyCtl(this.enc, this.lib.name, OPUS_CTL.BITRATE, val)
  }

  setFEC(enabled = true): void {
    if (this.enc)
      _applyCtl(this.enc, this.lib.name, OPUS_CTL.FEC, enabled ? 1 : 0)
  }

  setPLP(percent: number): void {
    const p = percent <= 1 ? percent * 100 : percent
    const val = p < 0 ? 0 : p > 100 ? 100 : Math.round(p)
    if (this.enc) _applyCtl(this.enc, this.lib.name, OPUS_CTL.PLP, val)
  }

  setDTX(enabled = false): void {
    if (this.enc)
      _applyCtl(this.enc, this.lib.name, OPUS_CTL.DTX, enabled ? 1 : 0)
  }
}

export class Decoder extends Transform {
  private dec: OpusDecoderInstance | null
  private lib: OpusLibrary

  constructor({
    rate = 48000,
    channels = 2
  }: { rate?: number; channels?: number } = {}) {
    const samplesPerFrame = rate / OPUS_FRAMES_PER_SECOND
    const frameBytes = samplesPerFrame * channels * PCM_SAMPLE_BYTES
    super({
      readableHighWaterMark: frameBytes * PCM_QUEUE_FRAMES,
      writableHighWaterMark: 4096
    })
    const { instance, lib } = _createInstance(rate, channels, 'voip')
    this.dec = instance as OpusDecoderInstance
    this.lib = lib
    const maxSamplesPerChannel = Math.ceil(
      (rate * OPUS_MAX_PACKET_DURATION_MS) / 1000
    )
    const bytes = maxSamplesPerChannel * channels * PCM_SAMPLE_BYTES
    if (this.dec.decodeInto && pcmScratch.length < bytes) {
      pcmScratch = Buffer.allocUnsafeSlow(bytes)
    }
  }

  override _transform(
    chunk: Buffer,
    _encoding: string,
    cb: (err?: Error) => void
  ): void {
    try {
      if (!this.dec) throw new Error('Decoder not ready.')
      if (this.dec.decodeInto) {
        const written = this.dec.decodeInto(chunk, pcmScratch)
        const out = Buffer.allocUnsafe(written)
        pcmScratch.copy(out, 0, 0, written)
        this.push(out)
      } else {
        this.push(this.dec.decode(chunk))
      }
      cb()
    } catch (e) {
      cb(e instanceof Error ? e : new Error(String(e)))
    }
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.lib.name === 'opusscript' && this.dec && this.dec.delete) {
      this.dec.delete()
    }
    this.dec = null
    cb(err)
  }
}
