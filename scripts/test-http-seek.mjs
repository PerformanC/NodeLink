// node --experimental-test-module-mocks --test scripts/test-http-seek.mjs
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { Player } from '../src/playback/player.ts'

const openRange = mock.fn()
mock.module('../src/playback/processing/streamProcessor.ts', {
  namedExports: {
    createAudioResource: mock.fn(),
    createSeekeableAudioResource: openRange
  }
})

function fixture(sourceName = 'http') {
  const urlData = { url: 'http://localhost/song.mp3', protocol: 'http' }
  if (sourceName !== 'http') urlData.newTrack = { info: { sourceName: 'http' } }
  const player = Object.assign(Object.create(Player.prototype), {
    guildId: 'test',
    track: { info: { sourceName, length: 180000 } },
    streamInfo: urlData,
    nodelink: {
      options: { playback: { mix: { enabled: false } } },
      sources: { getTrackUrl: async () => urlData }
    },
    connection: { play: mock.fn() },
    volumePercent: 100,
    _isVoiceReady: () => true,
    _getCrossfadeConfig: () => null,
    getAudioProcessingMode: () => 'legacy',
    _fetchResource: mock.fn(async () => ({ stream: { offset: 0 } })),
    _onError: mock.fn(),
    _emitTrackEnd: mock.fn(),
    emitEvent: mock.fn(),
    _cleanupCurrentAudioStream() {},
    _resetAudioConsumptionBaseline() {},
    _fading() {},
    setFilters() {},
    async waitEvent() {}
  })
  return player
}

test('HTTP recovery opens the requested position and anchors the clock there', async () => {
  const player = fixture()
  openRange.mock.mockImplementation(async (_, _url, offset) => ({ offset }))
  assert.equal(await player._legacySeek(172345), true)
  assert.equal(player.connection.play.mock.calls[0].arguments[0].offset, 172345)
  assert.equal(player._lyricsBasePosition, 172345)
})

test('a successful HTTP fallback does not end the track', async () => {
  const player = fixture('youtube')
  openRange.mock.mockImplementationOnce(async () => ({
    exception: { message: 'expired' }
  }))
  openRange.mock.mockImplementation(async (_, _url, offset) => ({ offset }))
  assert.equal(await player._seekeableSeek(172345), true)
  assert.equal(player._emitTrackEnd.mock.callCount(), 0)
  assert.equal(player.connection.play.mock.calls[0].arguments[0].offset, 172345)
})

test('a failed range never plays byte zero with a nonzero clock', async () => {
  const player = fixture()
  openRange.mock.mockImplementation(async () => ({
    exception: { message: 'range failed' }
  }))
  assert.equal(await player._legacySeek(172345), false)
  assert.equal(player._fetchResource.mock.callCount(), 0)
  assert.equal(player.connection.play.mock.callCount(), 0)
  assert.equal(player._onError.mock.callCount(), 1)
})

test('zero still uses the normal HTTP stream', async () => {
  const player = fixture()
  assert.equal(await player._legacySeek(0), true)
  assert.equal(player._fetchResource.mock.callCount(), 1)
})
