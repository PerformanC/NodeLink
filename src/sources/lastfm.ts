import type {
  SourceInstance,
  SourceResult,
  TrackData,
  TrackInfo,
  TrackStreamResult,
  TrackUrlResult,
  WorkerNodeLink
} from '../typings/sources/source.types.ts'
import type {
  SourceTestCase,
  SourceTestStreamSpec,
  SourceTestVariant,
  SourceTestVariantResult,
  SourceVariantHandler
} from '../typings/sources/test.types.ts'
import type {
  BestMatchCandidate,
  BestMatchTrackInfo
} from '../typings/utils.types.ts'
import {
  encodeTrack,
  getBestMatch,
  http1makeRequest,
  logger
} from '../utils.ts'

const DEFAULT_LASTFM_API_KEY = 'b25b959554ed76058ac220b7b2e0a026'
const LASTFM_API_BASE = 'https://ws.audioscrobbler.com/2.0/'

const LASTFM_PATTERNS = [
  /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?music(?:\/.*)?$/i,
  /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?tag\/[^/?#]+/i,
  /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?user\/[^/?#]+/i,
  /^https?:\/\/(?:www\.)?last\.fm\/(?:[a-z]{2}\/)?charts(?:\/.*)?$/i
]

interface LastFMConfig {
  apiKey?: string
}

/**
 * Extracts the highest quality image URL from a Last.fm image array.
 */
function extractArtworkUrl(images: unknown): string | null {
  if (!Array.isArray(images) || images.length === 0) return null
  for (let i = images.length - 1; i >= 0; i--) {
    const img = images[i]
    const text = img?.['#text'] || img?.text || img?.url
    if (typeof text === 'string' && text.length > 0) {
      return text
    }
  }
  return null
}

/**
 * Decodes URL path parameter, replacing '+' with space and unescaping percent encoding.
 */
function sanitizeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' ')).trim()
  } catch {
    return raw.replace(/\+/g, ' ').trim()
  }
}

/**
 * Last.fm source implementation.
 *
 * Resolves music metadata from Last.fm tracks, albums, artists, tags,
 * user loved tracks, and charts, delegating audio streaming to the default
 * mirror playback source.
 *
 * @public
 */
export default class LastFMSource
  implements SourceInstance, SourceVariantHandler
{
  /**
   * Declarative test suite for validating Last.fm source behavior.
   */
  public static readonly _TESTS: SourceTestCase[] = [
    {
      id: 'lastfm.track.resolve',
      name: 'Last.fm track resolution (/music/Artist/_/Track)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/music/Radiohead/_/Creep'
      },
      expect: {
        result: { type: 'track' },
        metadata: {
          title: {
            op: 'matches',
            value: 'Creep'
          },
          author: {
            op: 'matches',
            value: 'Radiohead'
          },
          sourceName: {
            op: 'equals',
            value: 'lastfm'
          }
        }
      }
    },
    {
      id: 'lastfm.album.resolve',
      name: 'Last.fm album resolution (/music/Artist/Album)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/music/Radiohead/OK+Computer'
      },
      expect: {
        result: { type: 'playlist' },
        collection: { minItems: 12 }
      }
    },
    {
      id: 'lastfm.artist.resolve',
      name: 'Last.fm artist top tracks resolution (/music/Artist)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/music/Radiohead'
      },
      expect: {
        result: { type: 'playlist' },
        collection: { minItems: 5 }
      }
    },
    {
      id: 'lastfm.tag.resolve',
      name: 'Last.fm tag top tracks resolution (/tag/Tag)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/tag/rock'
      },
      expect: {
        result: { type: 'playlist' },
        collection: { minItems: 5 }
      }
    },
    {
      id: 'lastfm.user.loved',
      name: 'Last.fm user loved tracks resolution (/user/Username/loved)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/user/RJ/loved'
      },
      expect: {
        result: { type: 'playlist' },
        collection: { minItems: 5 }
      }
    },
    {
      id: 'lastfm.charts.resolve',
      name: 'Last.fm global charts resolution (/charts)',
      input: {
        type: 'resolve',
        value: 'https://www.last.fm/charts'
      },
      expect: {
        result: { type: 'playlist' },
        collection: { minItems: 5 }
      }
    },
    {
      id: 'lastfm.search.query',
      name: 'Last.fm search query (lfsearch)',
      input: {
        type: 'search',
        value: 'Radiohead Creep',
        searchType: 'lfsearch'
      },
      expect: {
        result: { type: 'search' },
        collection: { minItems: 1 }
      }
    }
  ]

  public readonly nodelink: WorkerNodeLink
  public readonly config: LastFMConfig
  public readonly patterns: RegExp[]
  public readonly priority: number
  public readonly searchTerms: string[]
  public readonly maxSearchResults: number
  public readonly apiKey: string
  private proApiWarned = false

  public constructor(nodelink: WorkerNodeLink) {
    this.nodelink = nodelink
    this.config = this.getConfig()
    this.patterns = LASTFM_PATTERNS
    this.priority = 40
    this.searchTerms = ['lfsearch', 'lastfm']
    this.maxSearchResults = this.getMaxSearchResults()
    this.apiKey = this.config.apiKey ?? DEFAULT_LASTFM_API_KEY
    this.streamCapabilities = { isMirror: true }
  }

  public readonly streamCapabilities: import('../typings/sources/source.types.ts').SourceStreamCapabilities

  private getConfig(): LastFMConfig {
    const options = this.nodelink?.options as
      | { sources?: { lastfm?: { enabled?: boolean; apiKey?: string } } }
      | undefined
    const config = options?.sources?.lastfm
    return {
      apiKey:
        typeof config?.apiKey === 'string' && config.apiKey.length > 0
          ? config.apiKey
          : undefined
    }
  }

  private getMaxSearchResults(): number {
    const options = this.nodelink?.options as
      | { search?: { maxResults?: number }; maxSearchResults?: number }
      | undefined
    const limit = options?.search?.maxResults ?? options?.maxSearchResults
    return typeof limit === 'number' && Number.isInteger(limit) && limit > 0
      ? limit
      : 10
  }

  public async setup(): Promise<boolean> {
    logger('info', 'Sources', 'Loaded Last.fm source.')
    return true
  }

  public isLinkMatch(link: string): boolean {
    return this.patterns.some((pattern) => pattern.test(link))
  }

  /**
   * Calls the Last.fm AudioScrobbler 2.0 API.
   */
  private async callApi(
    method: string,
    params: Record<string, string | number> = {}
  ): Promise<Record<string, unknown> | null> {
    const query = new URLSearchParams({
      method,
      api_key: this.apiKey,
      format: 'json'
    })

    for (const [key, value] of Object.entries(params)) {
      query.set(key, String(value))
    }

    const url = `${LASTFM_API_BASE}?${query.toString()}`
    const response = await http1makeRequest(url, { method: 'GET' })

    if (response.error || response.statusCode !== 200) {
      if (response.statusCode === 403 && !this.proApiWarned) {
        const bodyText =
          typeof response.body === 'string'
            ? response.body
            : JSON.stringify(response.body ?? '')
        if (
          bodyText.includes('"error":33') ||
          bodyText.includes('"error": 33') ||
          bodyText.includes('Pro Required')
        ) {
          this.proApiWarned = true
          logger(
            'warn',
            'LastFM',
            'Last.fm API returned 403 (Pro Required, error 33). Configure a Last.fm Pro apiKey in sources.lastfm.apiKey to enable full API support.'
          )
        }
      }
      return null
    }

    const body = response.body
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
      return body as Record<string, unknown>
    }

    if (typeof body === 'string') {
      try {
        return JSON.parse(body) as Record<string, unknown>
      } catch {
        return null
      }
    }

    return null
  }

  /**
   * Searches Last.fm catalog for tracks, albums, or artists.
   */
  public async search(
    query: string,
    _sourceTerm?: string,
    searchType = 'track'
  ): Promise<SourceResult> {
    try {
      const typeMap: Record<string, { method: string; param: string }> = {
        track: { method: 'track.search', param: 'track' },
        album: { method: 'album.search', param: 'album' },
        artist: { method: 'artist.search', param: 'artist' }
      }

      const selected = typeMap[searchType] || {
        method: 'track.search',
        param: 'track'
      }
      const payload = await this.callApi(selected.method, {
        [selected.param]: query,
        limit: this.maxSearchResults
      })

      if (!payload) {
        return { loadType: 'empty', data: {} }
      }

      const results = this.mapApiResults(payload, searchType)
      return results.length > 0
        ? { loadType: 'search', data: results }
        : { loadType: 'empty', data: {} }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger('error', 'LastFM', `Search failed: ${message}`)
      return { loadType: 'empty', data: {} }
    }
  }

  /**
   * Resolves a Last.fm URL into a track or playlist.
   */
  public async resolve(url: string): Promise<SourceResult> {
    const parsed = this.parsePath(url)
    if (!parsed) {
      return { loadType: 'empty', data: {} }
    }

    const { segments } = parsed

    try {
      // 1. Music routes: /music/...
      if (segments[0] === 'music') {
        // /music (discovery / overview -> global top tracks)
        if (segments.length === 1 || segments[1] === '+free-music-downloads') {
          return this.resolveChartTracks()
        }

        const artist = sanitizeSegment(segments[1] ?? '')

        // /music/{artist}/_/{track}
        if (segments.length >= 4 && segments[2] === '_') {
          const trackTitle = sanitizeSegment(segments[3] ?? '')
          return this.resolveTrackPage(artist, trackTitle, url)
        }

        // /music/{artist}/{album}
        if (segments.length >= 3) {
          const albumTitle = sanitizeSegment(
            (segments[2] ?? '').replace(/^\+/, '')
          )
          return this.resolveAlbumPage(artist, albumTitle, url)
        }

        // /music/{artist}
        return this.resolveArtistPage(artist, url)
      }

      // 2. Tag routes: /tag/{tag}
      if (segments[0] === 'tag') {
        const tag = sanitizeSegment(segments[1] ?? '')
        return this.resolveTagTracks(tag, url)
      }

      // 3. User routes: /user/{username}/...
      if (segments[0] === 'user') {
        const username = sanitizeSegment(segments[1] ?? '')
        const subRoute = segments[2]?.toLowerCase()

        if (subRoute === 'loved') {
          return this.resolveUserLovedTracks(username, url)
        }

        return this.resolveUserTopTracks(username, url)
      }

      // 4. Charts routes: /charts
      if (segments[0] === 'charts') {
        return this.resolveChartTracks()
      }

      return { loadType: 'empty', data: {} }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger('error', 'LastFM', `Exception during resolve: ${message}`)
      return { loadType: 'error', exception: { message, severity: 'fault' } }
    }
  }

  private async resolveTrackPage(
    artist: string,
    trackTitle: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('track.getInfo', {
      artist,
      track: trackTitle
    })
    const trackObj = (payload?.track as Record<string, unknown>) ?? null

    const title = (trackObj?.name as string) || trackTitle
    const author =
      ((trackObj?.artist as Record<string, unknown>)?.name as string) || artist
    const duration = Number(trackObj?.duration) || 0
    const artworkUrl = extractArtworkUrl(
      (trackObj?.album as Record<string, unknown>)?.image || trackObj?.image
    )

    const trackInfo: TrackInfo = {
      identifier: url,
      isSeekable: true,
      author,
      length: duration,
      isStream: false,
      position: 0,
      title,
      uri: url,
      artworkUrl,
      isrc: null,
      sourceName: 'lastfm'
    }

    return {
      loadType: 'track',
      data: {
        encoded: encodeTrack({ ...trackInfo, details: [] }),
        info: trackInfo,
        pluginInfo: {
          artist,
          track: title
        }
      }
    }
  }

  private async resolveAlbumPage(
    artist: string,
    albumTitle: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('album.getInfo', {
      artist,
      album: albumTitle
    })
    const albumObj = (payload?.album as Record<string, unknown>) ?? null

    if (!albumObj) {
      return { loadType: 'empty', data: {} }
    }

    const title = (albumObj.name as string) || albumTitle
    const author = (albumObj.artist as string) || artist
    const artworkUrl = extractArtworkUrl(albumObj.image)

    const rawTracks =
      ((albumObj.tracks as Record<string, unknown>)?.track as unknown[]) || []
    const trackList = Array.isArray(rawTracks) ? rawTracks : [rawTracks]

    const tracks: TrackData[] = []
    for (const raw of trackList) {
      const item = raw as Record<string, unknown>
      if (!item || typeof item.name !== 'string') continue

      const itemDuration = Number(item.duration) || 0
      const trackAuthor =
        ((item.artist as Record<string, unknown>)?.name as string) || author
      const itemUrl = (item.url as string) || url

      const info: TrackInfo = {
        identifier: itemUrl,
        isSeekable: true,
        author: trackAuthor,
        length: itemDuration > 0 ? itemDuration * 1000 : 0,
        isStream: false,
        position: 0,
        title: item.name,
        uri: itemUrl,
        artworkUrl,
        isrc: null,
        sourceName: 'lastfm'
      }

      tracks.push({
        encoded: encodeTrack({ ...info, details: [] }),
        info,
        pluginInfo: { artist: trackAuthor, track: item.name }
      })
    }

    if (tracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    return {
      loadType: 'playlist',
      data: {
        info: {
          name: `${title} - ${author}`,
          selectedTrack: 0
        },
        pluginInfo: {
          type: 'album',
          url,
          artworkUrl,
          author,
          totalTracks: tracks.length
        },
        tracks
      }
    }
  }

  private async resolveArtistPage(
    artist: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('artist.getTopTracks', {
      artist,
      limit: this.maxSearchResults
    })
    const rawTracks =
      ((payload?.toptracks as Record<string, unknown>)?.track as unknown[]) ||
      []
    const trackList = Array.isArray(rawTracks) ? rawTracks : [rawTracks]

    let tracks = this.buildTrackList(trackList, artist)
    if (tracks.length === 0) {
      tracks = await this.resolveArtistFromHtml(artist, url)
    }
    if (tracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    return {
      loadType: 'playlist',
      data: {
        info: {
          name: `${artist}'s Top Tracks`,
          selectedTrack: 0
        },
        pluginInfo: {
          type: 'artist',
          url,
          author: artist,
          totalTracks: tracks.length
        },
        tracks
      }
    }
  }

  private async resolveArtistFromHtml(
    artist: string,
    url: string
  ): Promise<TrackData[]> {
    try {
      const res = await http1makeRequest(url, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      })

      if (
        res.error ||
        res.statusCode !== 200 ||
        typeof res.body !== 'string' ||
        res.body.includes('<title>Client Challenge</title>')
      ) {
        return []
      }

      const seen = new Set<string>()
      const rawTracks: Array<{ name: string; artist: string; url: string }> = []
      const regex = /href="(\/music\/([^"/?#]+)\/_\/([^"?#]+))"/g

      for (const match of res.body.matchAll(regex)) {
        const trackPath = match[1]
        const rawArtist = match[2]
        const rawTitle = match[3]
        if (!trackPath || !rawTitle) continue

        const key = trackPath.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)

        rawTracks.push({
          name: sanitizeSegment(rawTitle),
          artist: rawArtist ? sanitizeSegment(rawArtist) : artist,
          url: `https://www.last.fm${trackPath}`
        })

        if (rawTracks.length >= this.maxSearchResults) break
      }

      return this.buildTrackList(rawTracks, artist)
    } catch {
      return []
    }
  }

  private async resolveTagTracks(
    tag: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('tag.getTopTracks', {
      tag,
      limit: this.maxSearchResults
    })
    return this.topTracksPlaylist(payload, `Top Tracks for #${tag}`, 'tag', url)
  }

  private async resolveUserLovedTracks(
    username: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('user.getLovedTracks', {
      user: username,
      limit: this.maxSearchResults
    })
    const rawTracks =
      ((payload?.lovedtracks as Record<string, unknown>)?.track as unknown[]) ||
      []
    const trackList = Array.isArray(rawTracks) ? rawTracks : [rawTracks]

    const tracks = this.buildTrackList(trackList)
    if (tracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    return {
      loadType: 'playlist',
      data: {
        info: {
          name: `${username}'s Loved Tracks`,
          selectedTrack: 0
        },
        pluginInfo: {
          type: 'loved',
          url,
          author: username,
          totalTracks: tracks.length
        },
        tracks
      }
    }
  }

  private async resolveUserTopTracks(
    username: string,
    url: string
  ): Promise<SourceResult> {
    const payload = await this.callApi('user.getTopTracks', {
      user: username,
      limit: this.maxSearchResults
    })
    const rawTracks =
      ((payload?.toptracks as Record<string, unknown>)?.track as unknown[]) ||
      []
    const trackList = Array.isArray(rawTracks) ? rawTracks : [rawTracks]

    const tracks = this.buildTrackList(trackList)
    if (tracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    return {
      loadType: 'playlist',
      data: {
        info: {
          name: `${username}'s Top Tracks`,
          selectedTrack: 0
        },
        pluginInfo: {
          type: 'user',
          url,
          author: username,
          totalTracks: tracks.length
        },
        tracks
      }
    }
  }

  private async resolveChartTracks(): Promise<SourceResult> {
    const payload = await this.callApi('chart.getTopTracks', {
      limit: this.maxSearchResults
    })
    return this.topTracksPlaylist(
      payload,
      'Last.fm Global Charts',
      'charts',
      'https://www.last.fm/charts'
    )
  }

  private topTracksPlaylist(
    payload: Record<string, unknown> | null,
    name: string,
    type: 'tag' | 'charts',
    url: string
  ): SourceResult {
    const container = payload?.tracks as Record<string, unknown> | undefined
    const rawTracks = container?.track || []
    const tracks = this.buildTrackList(
      Array.isArray(rawTracks) ? rawTracks : [rawTracks]
    )
    if (!tracks.length) return { loadType: 'empty', data: {} }
    return {
      loadType: 'playlist',
      data: {
        info: { name, selectedTrack: 0 },
        pluginInfo: { type, url, totalTracks: tracks.length },
        tracks
      }
    }
  }

  private buildTrackList(
    rawTracks: unknown[],
    defaultAuthor = 'Unknown'
  ): TrackData[] {
    const tracks: TrackData[] = []
    for (const raw of rawTracks) {
      const item = raw as Record<string, unknown>
      if (!item || typeof item.name !== 'string') continue

      const artistName =
        (typeof item.artist === 'string'
          ? item.artist
          : ((item.artist as Record<string, unknown>)?.name as string)) ||
        defaultAuthor
      const durationSeconds = Number(item.duration) || 0
      const artworkUrl = extractArtworkUrl(item.image)
      const trackUrl =
        (item.url as string) ||
        `https://www.last.fm/music/${encodeURIComponent(artistName)}/_/${encodeURIComponent(item.name)}`

      const info: TrackInfo = {
        identifier: trackUrl,
        isSeekable: true,
        author: artistName,
        length: durationSeconds > 0 ? durationSeconds * 1000 : 0,
        isStream: false,
        position: 0,
        title: item.name,
        uri: trackUrl,
        artworkUrl,
        isrc: null,
        sourceName: 'lastfm'
      }

      tracks.push({
        encoded: encodeTrack({ ...info, details: [] }),
        info,
        pluginInfo: {
          artist: artistName,
          track: item.name
        }
      })
    }
    return tracks
  }

  /**
   * Resolves playback stream via the default playback source mirror.
   */
  public async getTrackUrl(
    decodedTrack: TrackInfo,
    _itag?: number,
    _isRecovering?: boolean
  ): Promise<TrackUrlResult> {
    const sourceManager = (this.nodelink as WorkerNodeLink)?.sources
    if (!sourceManager) {
      throw new Error('Source manager is not available for Last.fm resolution.')
    }

    const query = `${decodedTrack.title} ${decodedTrack.author}`.trim()
    const searchResult = await sourceManager.searchWithDefault(query)
    if (
      searchResult.loadType !== 'search' ||
      !Array.isArray(searchResult.data) ||
      searchResult.data.length === 0
    ) {
      throw new Error(`No matching track found on default source for: ${query}`)
    }

    const candidates = searchResult.data as TrackData[]
    const bestMatch =
      (getBestMatch(
        candidates as unknown as BestMatchCandidate[],
        decodedTrack as unknown as BestMatchTrackInfo
      ) as TrackData | undefined) || candidates[0]

    if (!bestMatch?.info) {
      throw new Error(
        `No suitable alternative found after filtering for: ${query}`
      )
    }

    const streamInfo = await sourceManager.getTrackUrl(
      bestMatch.info as TrackInfo
    )
    return {
      ...streamInfo,
      newTrack: {
        info: bestMatch.info as TrackInfo
      }
    }
  }

  /**
   * Delegates stream reading to the matched source.
   */
  public async loadStream(
    track: TrackInfo,
    url: string,
    protocol?: string,
    additionalData?: Record<string, unknown>
  ): Promise<TrackStreamResult> {
    const sourceManager = (this.nodelink as WorkerNodeLink)?.sources
    if (!sourceManager) {
      throw new Error('Source manager is not available for Last.fm streaming')
    }
    return sourceManager.getTrackStream(track, url, protocol, additionalData)
  }

  /**
   * Executes a test variant against the Last.fm source.
   */
  public async executeVariant(
    variant: SourceTestVariant,
    track: TrackInfo,
    streamSpec?: SourceTestStreamSpec
  ): Promise<SourceTestVariantResult> {
    let urlData: TrackUrlResult
    try {
      urlData = await this.getTrackUrl(track)
    } catch (err) {
      return {
        variant: variant.id,
        resolved: false,
        error:
          err instanceof Error
            ? err.message
            : 'Failed to resolve track streaming URL'
      }
    }

    if (!urlData.url) {
      return {
        variant: variant.id,
        resolved: false,
        error: 'Failed to resolve track streaming URL'
      }
    }

    const container = 'mp4'
    const codec = 'aac'

    if (!streamSpec?.required) {
      return {
        variant: variant.id,
        resolved: true,
        track: urlData.newTrack?.info || track,
        container,
        codec
      }
    }

    let streamResult: TrackStreamResult
    try {
      streamResult = await this.loadStream(
        track,
        urlData.url,
        urlData.protocol,
        urlData.additionalData as Record<string, unknown>
      )
    } catch (err) {
      return {
        variant: variant.id,
        resolved: true,
        error:
          err instanceof Error ? err.message : 'Failed to load audio stream'
      }
    }

    if (!streamResult.stream) {
      return {
        variant: variant.id,
        resolved: true,
        error: 'Failed to load audio stream'
      }
    }

    return {
      variant: variant.id,
      resolved: true,
      track: urlData.newTrack?.info || track,
      stream: streamResult.stream,
      container,
      codec,
      httpStatus: 200
    }
  }

  private parsePath(url: string): { segments: string[] } | null {
    try {
      const urlObject = new URL(url)
      const segments = urlObject.pathname.split('/').filter(Boolean)

      // Strip optional 2-char language prefix, e.g. /pt/music/...
      if (
        segments.length > 1 &&
        segments[0]?.length === 2 &&
        ['music', 'tag', 'user', 'charts'].includes(segments[1] ?? '')
      ) {
        segments.shift()
      }

      return segments.length > 0 ? { segments } : null
    } catch {
      return null
    }
  }

  private mapApiResults(
    body: Record<string, unknown>,
    searchType: string
  ): TrackData[] {
    const results = body.results as Record<string, unknown> | undefined
    if (!results) return []

    if (searchType === 'album') {
      const albumMatches = results.albummatches as
        | Record<string, unknown>
        | undefined
      const rawAlbums = albumMatches?.album
      const albums = Array.isArray(rawAlbums)
        ? rawAlbums
        : rawAlbums
          ? [rawAlbums]
          : []
      return albums
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) &&
            typeof item.name === 'string' &&
            typeof item.artist === 'string'
        )
        .map((item) => {
          const artworkUrl = extractArtworkUrl(item.image)
          const info: TrackInfo = {
            identifier: (item.url as string) || (item.name as string),
            isSeekable: false,
            author: item.artist as string,
            length: 0,
            isStream: false,
            position: 0,
            title: item.name as string,
            uri: (item.url as string) || '',
            artworkUrl,
            isrc: null,
            sourceName: 'lastfm'
          }
          return {
            encoded: encodeTrack({ ...info, details: [] }),
            info,
            pluginInfo: { type: 'album' }
          }
        })
    }

    if (searchType === 'artist') {
      const artistMatches = results.artistmatches as
        | Record<string, unknown>
        | undefined
      const rawArtists = artistMatches?.artist
      const artists = Array.isArray(rawArtists)
        ? rawArtists
        : rawArtists
          ? [rawArtists]
          : []
      return artists
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item.name === 'string'
        )
        .map((item) => {
          const artworkUrl = extractArtworkUrl(item.image)
          const info: TrackInfo = {
            identifier: (item.url as string) || (item.name as string),
            isSeekable: false,
            author: 'Last.fm',
            length: 0,
            isStream: false,
            position: 0,
            title: item.name as string,
            uri: (item.url as string) || '',
            artworkUrl,
            isrc: null,
            sourceName: 'lastfm'
          }
          return {
            encoded: encodeTrack({ ...info, details: [] }),
            info,
            pluginInfo: { type: 'artist' }
          }
        })
    }

    const trackMatches = results.trackmatches as
      | Record<string, unknown>
      | undefined
    const rawTracks = trackMatches?.track
    const tracks = Array.isArray(rawTracks)
      ? rawTracks
      : rawTracks
        ? [rawTracks]
        : []

    return this.buildTrackList(tracks)
  }
}
