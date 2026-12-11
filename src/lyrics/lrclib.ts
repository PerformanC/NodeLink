import type { NodelinkConfig } from '../typings/config/config.types.ts'
import type {
  LyricsLine,
  LyricsResult,
  TrackInfo
} from '../typings/lyrics/musixmatch.types.ts'
import type { HttpProxyConfig } from '../typings/utils.types.ts'
import { logger, makeRequest } from '../utils.ts'

const CLEAN_PATTERNS = [
  /\s*\([^)]*(?:official|lyrics?|video|audio|mv|visualizer|color\s*coded|hd|4k|prod\.)[^)]*\)/gi,
  /\s*\[[^\]]*(?:official|lyrics?|video|audio|mv|visualizer|color\s*coded|hd|4k|prod\.)[^\]]*\]/gi,
  /\s*-\s*Topic$/i,
  /VEVO$/i
] as const

const FEAT_PATTERN = /\s*[([]\s*(?:ft\.?|feat\.?|featuring)\s+[^)\]]+[)\]]/gi
const TIME_TAG_PATTERN = /\[(\d+):(\d{2})(?:\.(\d{2,3}))?\]/g
const SEPARATORS = [' - ', ' – ', ' — '] as const

/**
 * JSON-compatible scalar or nested value used for payload narrowing.
 */
type JsonValue = JsonRecord | JsonValue[] | string | number | boolean | null

/**
 * Object-like JSON record used to safely inspect HTTP payloads.
 */
interface JsonRecord {
  [key: string]: JsonValue | undefined
}

/**
 * Minimal LRCLIB search item used by this provider.
 */
interface LRCLibSearchItem {
  id?: number
  /**
   * Track title returned by LRCLIB.
   */
  trackName: string

  /**
   * Primary artist returned by LRCLIB.
   */
  artistName: string

  /**
   * Whether LRCLIB marked the entry as instrumental.
   */
  instrumental: boolean

  /**
   * Time-synced lyrics in LRC format when available.
   */
  syncedLyrics: string | null

  /**
   * Plain unsynced lyrics when available.
   */
  plainLyrics: string | null

  /** Raw Lyricsfile payload containing word timings, when available. */
  lyricsfile: string | null
}

/**
 * Track title split into artist and title components when possible.
 */
interface ParsedTrackQuery {
  /**
   * Artist extracted from the combined title, or `null` when unavailable.
   */
  artist: string | null

  /**
   * Sanitized track title fragment.
   */
  title: string
}

/**
 * Minimal runtime shape accepted by the LRCLIB provider.
 */
type LRCLibNodeLink = {
  options?: { lyrics?: Pick<NodelinkConfig['lyrics'], 'lrclib'> }
  proxyManager?: {
    getBestProxy: (
      sourceName: string
    ) => { target?: HttpProxyConfig } | undefined
    report?: (url: string, success: boolean, statusCode: number) => void
  }
}

/**
 * Removes common video, lyrics, and marketing fragments from titles/authors.
 *
 * @param text - Raw title or artist text.
 * @param removeFeaturing - Whether featuring segments should also be removed.
 * @returns Sanitized text used for search and comparison.
 */
function cleanMetadata(text: string, removeFeaturing = false): string {
  let result = text

  for (const pattern of CLEAN_PATTERNS) {
    result = result.replace(pattern, '')
  }

  if (removeFeaturing) {
    result = result.replace(FEAT_PATTERN, '')
  }

  return result.trim()
}

/**
 * Splits a combined `artist - title` string into separate searchable parts.
 *
 * @param query - User-facing track title that may contain an artist prefix.
 * @returns Parsed artist/title pair used for LRCLIB lookup.
 */
function parseTrackQuery(query: string): ParsedTrackQuery {
  const cleaned = cleanMetadata(query, true)

  for (const separator of SEPARATORS) {
    const index = cleaned.indexOf(separator)

    if (index > 0 && index < cleaned.length - separator.length) {
      const artist = cleaned.slice(0, index).trim()
      const title = cleaned.slice(index + separator.length).trim()

      if (artist.length > 0 && title.length > 0) {
        return { artist, title }
      }
    }
  }

  return { artist: null, title: cleaned }
}

/**
 * Normalizes text for strict comparisons between LRCLIB results and input.
 *
 * @param text - Text fragment that should be compared case-insensitively.
 * @param removeFeaturing - Whether featuring tags should be stripped.
 * @returns Lowercased comparable text.
 */
function normalizeComparableText(
  text: string,
  removeFeaturing = false
): string {
  return cleanMetadata(text, removeFeaturing).toLowerCase()
}

/**
 * Extracts a record from a JSON-compatible value.
 *
 * @param value - Candidate JSON value.
 * @returns Record view when the value is object-like, otherwise `null`.
 */
function getRecordFromValue(value: JsonValue | undefined): JsonRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }

  return value
}

/**
 * Reads a named property from a JSON record while preserving index-signature
 * compatibility with the project's strict compiler settings.
 *
 * @param record - JSON object previously narrowed by {@link getRecordFromValue}.
 * @param key - Property name to retrieve.
 * @returns Raw JSON value stored under the requested key, if present.
 */
function getRecordValue(
  record: JsonRecord | null,
  key: string
): JsonValue | undefined {
  return record?.[key]
}

/**
 * Extracts a string from a JSON-compatible value.
 *
 * @param value - Candidate JSON value.
 * @returns String value when present, otherwise `null`.
 */
function getString(value: JsonValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * Extracts a boolean from a JSON-compatible value.
 *
 * @param value - Candidate JSON value.
 * @returns Boolean value when present, otherwise `null`.
 */
function getBoolean(value: JsonValue | undefined): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/**
 * Narrows a JSON payload into the LRCLIB result shape used by this source.
 *
 * @param body - Parsed or raw HTTP body returned by the request helper.
 * @returns Valid LRCLIB search entries only.
 */
function parseSearchResults(
  body: string | JsonValue | JsonValue[] | null | undefined
): LRCLibSearchItem[] {
  const payload =
    typeof body === 'string' ? (JSON.parse(body) as JsonValue) : body

  if (!Array.isArray(payload)) {
    return []
  }

  const results: LRCLibSearchItem[] = []

  for (const entry of payload) {
    const record = getRecordFromValue(entry)
    const trackName = getString(getRecordValue(record, 'trackName'))
    const artistName = getString(getRecordValue(record, 'artistName'))

    if (!trackName || !artistName) {
      continue
    }

    results.push({
      id:
        typeof getRecordValue(record, 'id') === 'number'
          ? (getRecordValue(record, 'id') as number)
          : undefined,
      trackName,
      artistName,
      instrumental: getBoolean(getRecordValue(record, 'instrumental')) ?? false,
      syncedLyrics: getString(getRecordValue(record, 'syncedLyrics')),
      plainLyrics: getString(getRecordValue(record, 'plainLyrics')),
      lyricsfile: getString(getRecordValue(record, 'lyricsfile'))
    })
  }

  return results
}

/**
 * Converts a caught failure into a log-safe message.
 *
 * @param error - Caught runtime failure or helper error text.
 * @returns Human-readable message for logs and API errors.
 */
function getErrorMessage(error: Error | string): string {
  return error instanceof Error ? error.message : error
}

/**
 * LRCLIB lyrics provider.
 */
export default class LRCLIBLyrics {
  /**
   * Runtime container passed by the lyrics manager.
   */
  public readonly nodelink: LRCLibNodeLink
  private proxyIndex = 0

  /**
   * Creates a new LRCLIB lyrics provider instance.
   *
   * @param nodelink - Runtime container passed by the lyrics manager.
   */
  public constructor(nodelink: LRCLibNodeLink) {
    this.nodelink = nodelink
  }

  /**
   * Initializes the LRCLIB provider.
   *
   * LRCLIB does not require boot-time authentication or cache warmup.
   *
   * @returns `true` because the provider is immediately ready.
   */
  public async setup(): Promise<boolean> {
    return true
  }

  private getProxy(): HttpProxyConfig | undefined {
    const sourceConfig = this.nodelink.options?.lyrics?.lrclib
    const custom =
      typeof sourceConfig === 'object' && sourceConfig !== null
        ? (
            sourceConfig as {
              proxy?: HttpProxyConfig | string | Array<HttpProxyConfig | string>
            }
          ).proxy
        : undefined
    if (Array.isArray(custom)) {
      if (custom.length === 0) return undefined
      const selected = custom[this.proxyIndex % custom.length]
      this.proxyIndex = (this.proxyIndex + 1) % custom.length
      return typeof selected === 'string' ? { url: selected } : selected
    }
    if (typeof custom === 'string') return { url: custom }
    if (custom) return custom
    return this.nodelink.proxyManager?.getBestProxy('lrclib')?.target
  }

  private reportProxy(
    proxy: HttpProxyConfig | undefined,
    success: boolean,
    statusCode: number
  ): void {
    if (proxy?.url)
      this.nodelink.proxyManager?.report?.(proxy.url, success, statusCode)
  }

  /**
   * Parses synced LRCLIB lyrics in LRC format into timed lyric lines.
   *
   * This keeps all timestamps attached to a line and derives each line
   * duration from the next timestamp so consumers receive more useful timing
   * data than the legacy JavaScript implementation.
   *
   * @param lrc - Raw LRCLIB `syncedLyrics` payload.
   * @returns Sorted lyric lines with millisecond timestamps.
   */
  private parseLrc(lrc: string): LyricsLine[] {
    const lines: LyricsLine[] = []
    const rawLines = lrc.split('\n')

    for (const rawLine of rawLines) {
      const timestamps: number[] = []
      let match = TIME_TAG_PATTERN.exec(rawLine)

      while (match) {
        const minutes = Number.parseInt(match[1] ?? '0', 10)
        const seconds = Number.parseInt(match[2] ?? '0', 10)
        const millisecondsText = (match[3] ?? '0').padEnd(3, '0').slice(0, 3)
        const milliseconds = Number.parseInt(millisecondsText, 10)

        timestamps.push(minutes * 60_000 + seconds * 1_000 + milliseconds)
        match = TIME_TAG_PATTERN.exec(rawLine)
      }

      TIME_TAG_PATTERN.lastIndex = 0

      if (timestamps.length === 0) {
        continue
      }

      const text = rawLine.replace(TIME_TAG_PATTERN, '').trim()
      const isInstrumental =
        text.length > 0 &&
        /^(?:\.{2,}|•{2,}|♪+|\[(?:instrumental|music|interlude|solo|break|intro|outro)\]|end\s+of\s+lyrics?)$/i.test(
          text
        )

      for (const time of timestamps) {
        lines.push({
          text,
          time,
          duration: 0,
          ...(isInstrumental ? { kind: 'instrumental' as const } : {})
        })
      }
    }

    return this.applyLineDurations(lines)
  }

  /**
   * Converts plain unsynced lyrics into the unified line structure.
   *
   * @param lyrics - Raw plain-text lyrics returned by LRCLIB.
   * @returns Non-empty lyric lines with zeroed timing metadata.
   */
  private parsePlainLyrics(lyrics: string): LyricsLine[] {
    return lyrics
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(
        (text): LyricsLine => ({
          text,
          time: 0,
          duration: 0
        })
      )
  }

  /**
   * Applies durations to timed lyric lines based on the next timestamp.
   *
   * @param lines - Timed lyrics that may still have zero durations.
   * @returns Sorted lyric lines with best-effort durations.
   */
  private applyLineDurations(lines: LyricsLine[]): LyricsLine[] {
    const sortedLines = [...lines].sort((left, right) => left.time - right.time)

    return sortedLines
      .map((line, index) => {
        const nextLine = sortedLines[index + 1]

        return {
          ...line,
          duration:
            nextLine && nextLine.time > line.time
              ? nextLine.time - line.time
              : 0
        }
      })
      .filter((line) => line.text.length > 0)
  }

  /**
   * Selects the most relevant LRCLIB result for the requested track.
   *
   * The matching order is:
   * 1. exact title + exact artist
   * 2. exact title
   * 3. first non-instrumental result
   *
   * @param results - Candidate LRCLIB search results.
   * @param title - Sanitized target title.
   * @param artist - Sanitized target artist.
   * @returns Best matching LRCLIB entry or `null` when none fit.
   */
  private selectBestMatch(
    results: LRCLibSearchItem[],
    title: string,
    artist: string
  ): LRCLibSearchItem | null {
    const normalizedTitle = normalizeComparableText(title, true)
    const normalizedArtist = normalizeComparableText(artist, false)

    const exactTrackAndArtist =
      results.find(
        (result) =>
          !result.instrumental &&
          normalizeComparableText(result.trackName, true) === normalizedTitle &&
          normalizeComparableText(result.artistName, false) === normalizedArtist
      ) ?? null

    if (exactTrackAndArtist) {
      return exactTrackAndArtist
    }

    const exactTrack =
      results.find(
        (result) =>
          !result.instrumental &&
          normalizeComparableText(result.trackName, true) === normalizedTitle
      ) ?? null

    if (exactTrack) {
      return exactTrack
    }

    return results.find((result) => !result.instrumental) ?? null
  }

  /**
   * Converts the selected LRCLIB item into the unified lyrics payload.
   *
   * @param match - Chosen LRCLIB search item.
   * @returns Lyrics result or an empty payload when the item has no lyrics.
   */
  private buildLyricsResult(match: LRCLibSearchItem): LyricsResult {
    const lyricsfile =
      this.nodelink.options?.lyrics?.lrclib?.enableWordSync === true
        ? match.lyricsfile
        : null
    const data = {
      name: match.trackName,
      ...(lyricsfile ? { lyricsfile } : {})
    }
    const syncedLines = match.syncedLyrics
      ? this.parseLrc(match.syncedLyrics)
      : []

    if (syncedLines.length > 0) {
      return {
        loadType: 'lyrics',
        data: { ...data, synced: true, lines: syncedLines }
      }
    }

    const plainLines = match.plainLyrics
      ? this.parsePlainLyrics(match.plainLyrics)
      : []
    if (plainLines.length > 0 || lyricsfile) {
      return {
        loadType: 'lyrics',
        data: { ...data, synced: false, lines: plainLines }
      }
    }

    return { loadType: 'empty', data: {} }
  }

  /**
   * Fetches lyrics for a decoded track using LRCLIB's search API.
   *
   * The provider first normalizes the incoming title/artist, then searches
   * LRCLIB, selects the best non-instrumental match, and finally converts
   * either synced or plain lyrics into the manager's unified format.
   *
   * @param trackInfo - Minimal decoded track metadata from the player.
   * @returns Lyrics payload, empty result, or structured error response.
   */
  public async getLyrics(trackInfo: TrackInfo): Promise<LyricsResult> {
    const parsedTrack = parseTrackQuery(trackInfo.title)
    const sanitizedAuthor = cleanMetadata(trackInfo.author, false)
    const artist = parsedTrack.artist ?? sanitizedAuthor
    const title = parsedTrack.artist
      ? parsedTrack.title
      : cleanMetadata(trackInfo.title, true)
    const query = `${title} ${artist}`.trim()

    logger('debug', 'Lyrics', `Searching LRCLIB for: ${query}`)

    try {
      const proxy = this.getProxy()
      const headers = {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin'
      }
      const request = async (url: string, referer = 'https://lrclib.net/') =>
        makeRequest(url, {
          method: 'GET',
          headers: { ...headers, Referer: referer },
          proxy,
          network: proxy ? { proxy } : undefined
        })
      let response: Awaited<ReturnType<typeof makeRequest>>
      const id = trackInfo.uri?.match(
        /lrclib\.net\/(?:tracks\/|api\/get\/)(\d+)/i
      )?.[1]
      if (id) {
        response = await request(
          `https://lrclib.net/api/get/${id}`,
          `https://lrclib.net/tracks/${id}`
        )
      } else {
        const params = new URLSearchParams({
          track_name: title,
          artist_name: artist
        })
        if (trackInfo.albumName) params.set('album_name', trackInfo.albumName)
        if (trackInfo.length)
          params.set('duration', String(Math.round(trackInfo.length / 1000)))
        response = await request(`https://lrclib.net/api/get?${params}`)
      }

      if (response?.statusCode === 200 && !response.error) {
        this.reportProxy(proxy, true, response.statusCode)
        const directBody =
          typeof response.body === 'string'
            ? (JSON.parse(response.body) as JsonValue)
            : (response.body as JsonValue)
        const direct = parseSearchResults([directBody])[0]
        if (direct) {
          const directResult = this.buildLyricsResult(direct)
          if (directResult.loadType === 'lyrics') return directResult
        }
      }
      const searchResponse = await makeRequest(
        `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
        {
          method: 'GET',
          headers,
          proxy,
          network: proxy ? { proxy } : undefined
        }
      )

      if (searchResponse.error) {
        throw new Error(searchResponse.error)
      }

      if (searchResponse.statusCode !== 200) {
        throw new Error(
          `Unexpected LRCLIB status code: ${searchResponse.statusCode}`
        )
      }

      this.reportProxy(proxy, true, searchResponse.statusCode)
      const results = parseSearchResults(
        searchResponse.body as
          | string
          | JsonValue
          | JsonValue[]
          | null
          | undefined
      )

      if (results.length === 0) {
        return { loadType: 'empty', data: {} }
      }

      const bestMatch = this.selectBestMatch(results, title, artist)

      if (!bestMatch) {
        return { loadType: 'empty', data: {} }
      }

      return this.buildLyricsResult(bestMatch)
    } catch (error) {
      const message = getErrorMessage(
        error instanceof Error ? error : String(error)
      )

      logger(
        'error',
        'Lyrics',
        `Failed to fetch lyrics from LRCLIB: ${message}`
      )

      return {
        loadType: 'error',
        data: {
          message,
          severity: 'fault'
        }
      }
    }
  }
}
