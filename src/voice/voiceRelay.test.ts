import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { type TestContext, test } from 'node:test'
import type { VoiceConnection } from '@performanc/voice'
import * as voiceModule from '@performanc/voice'
import { VOICE_FRAME_OPS } from './voiceFrames.ts'
import { createVoiceRelay } from './voiceRelay.ts'

type ParsedFrame = {
  op: number
  userId: string
}

type DiscordVoiceDefault = {
  getSpeakStream: (ssrc: number, guildId: string) => FakeSpeakStream | null
}

const GUILD_ID = '123456789012345678'

class FakeSpeakStream extends EventEmitter {
  emitData(chunk: Buffer): void {
    this.emit('data', chunk)
  }

  finish(): void {
    this.emit('end')
    this.emit('close')
  }
}

const parseFrame = (frame: Buffer): ParsedFrame => {
  let offset = 0
  const op = frame.readUInt8(offset++)
  offset += 1 // format
  const guildLength = frame.readUInt8(offset++)
  offset += guildLength
  const userLength = frame.readUInt8(offset++)

  return {
    op,
    userId: frame.subarray(offset, offset + userLength).toString('utf8')
  }
}

const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve))

const waitUntil = async (
  condition: () => boolean,
  timeoutMs = 5000
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs

  while (!condition() && Date.now() < deadline) {
    await tick()
  }

  return condition()
}

const getDiscordVoice = (): DiscordVoiceDefault =>
  (voiceModule as unknown as { default: DiscordVoiceDefault }).default

const setupRelay = async (t: TestContext) => {
  const discordVoice = getDiscordVoice()
  const originalGetSpeakStream = discordVoice.getSpeakStream
  let stream: FakeSpeakStream | null = null
  let speakStreamCalls = 0

  discordVoice.getSpeakStream = () => {
    speakStreamCalls += 1
    if (!stream) stream = new FakeSpeakStream()
    return stream
  }

  t.after(() => {
    discordVoice.getSpeakStream = originalGetSpeakStream
  })

  const frames: ParsedFrame[] = []
  const relay = createVoiceRelay({
    enabled: true,
    format: 'opus',
    sendFrame: (frame) => frames.push(parseFrame(frame)),
    logger: () => {}
  })
  if (!relay) throw new Error('expected the relay to be created')

  const conn = new EventEmitter()
  relay.attach(conn as unknown as VoiceConnection, GUILD_ID)
  t.after(() => relay.detach(conn as unknown as VoiceConnection))

  return {
    frames,
    conn,
    ready: relay.ready,
    stream: (): FakeSpeakStream | null => stream,
    speakStreamCalls: (): number => speakStreamCalls
  }
}

test('phantom stop without a start is not sent', async (t) => {
  const { frames, conn } = await setupRelay(t)

  conn.emit('speakEnd', 'user-1', 100)

  assert.equal(frames.length, 0)
})

test('duplicate ends emit exactly one stop frame', async (t) => {
  const { frames, conn, stream } = await setupRelay(t)

  conn.emit('speakStart', 'user-1', 100)
  const streamReady = await waitUntil(() => stream() !== null)
  assert.equal(streamReady, true, 'relay never opened the speak stream')

  stream()?.emitData(Buffer.from([1, 2, 3]))
  stream()?.finish()
  conn.emit('speakEnd', 'user-1', 100)

  const starts = frames.filter((frame) => frame.op === VOICE_FRAME_OPS.start)
  const stops = frames.filter((frame) => frame.op === VOICE_FRAME_OPS.stop)
  const datas = frames.filter((frame) => frame.op === VOICE_FRAME_OPS.data)

  assert.equal(starts.length, 1)
  assert.equal(datas.length, 1)
  assert.equal(stops.length, 1)
  assert.equal(frames[0]?.op, VOICE_FRAME_OPS.start)
  assert.equal(frames[frames.length - 1]?.op, VOICE_FRAME_OPS.stop)
})

test('speakEnd cancels a pending start', async (t) => {
  const { frames, conn, ready, stream, speakStreamCalls } = await setupRelay(t)

  conn.emit('speakStart', 'user-1', 100)
  conn.emit('speakEnd', 'user-1', 100)
  await ready
  await tick()

  assert.equal(
    speakStreamCalls(),
    0,
    'getSpeakStream ran for a cancelled start'
  )
  assert.equal(frames.length, 0)
  assert.equal(stream(), null)
})
