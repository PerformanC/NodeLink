import { hash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { IncomingMessage } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import HLSHandler from '../../playback/hls/HLSHandler.js';
import { encodeTrack, getBestMatch, http1makeRequest, logger, makeRequest } from '../../utils.js';
import CipherManager from './CipherManager.js';
import { checkURLType, YOUTUBE_CONSTANTS, YOUTUBE_WEBM_ITAGS } from './common.js';
import YouTubeLiveChat from './LiveChat.js';
import OAuth from './OAuth.js';
import { parsePlaylistMeta } from './playlistMeta.js';
import { SabrStream } from './sabr/sabr.js';
/** Size in bytes of each range-request chunk for direct HTTP streaming. */
const CHUNK_SIZE = 64 * 1024;
/** Maximum consecutive errors before triggering URL recovery. */
const MAX_RETRIES = 3;
/** Maximum number of URL refresh attempts during recovery. */
const MAX_URL_REFRESH = 10;
/** Interval in milliseconds between visitor data refreshes. */
const VISITOR_DATA_INTERVAL = 3_600_000;
/** PassThrough buffer size. 48KB = ~3s of 128kbps Opus, enough to cover reconnect gaps. */
const STREAM_BUFFER_SIZE = 48 * 1024;
const RANGE_TIMEOUT_MS = 30000;
/** WebM Cluster element header bytes (0x1F, 0x43, 0xB6, 0x75). */
const WEBM_CLUSTER_MAGIC = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
/** Header probe windows (bytes) for the Cluster search on seek. Long
 * files carry big Cues/SeekHead sections, so the first Cluster may sit
 * well past 32KB; each window costs one small range request. */
const WEBM_SEEK_PROBE_WINDOWS = [32767, 262143, 1048575];
/** Refresh URL before YouTube's ~6h expiry. */
const URL_MAX_AGE_MS = 4.5 * 60 * 60 * 1000;
/** Recovery base delay with exponential backoff. So 2s, 4s, 8s, etc. */
const RECOVER_BASE_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 8000;
/**
 * Manages a scored pool of proxies with automatic health tracking.
 *
 * Proxies are scored from 0 to 100; failed requests decrease the score and
 * successful ones restore it. When selecting a proxy the top-3 healthiest
 * candidates are picked at random to spread the load.
 */
class YouTubeProxyManager {
    /** Internal pool of proxy entries with health metrics. */
    proxies;
    /**
     * Creates a new proxy manager from raw configuration entries.
     * @param rawProxies - Array of proxy URLs or configuration objects.
     */
    constructor(rawProxies) {
        this.proxies = (rawProxies || []).map((p) => ({
            url: typeof p === 'string' ? p : p.url,
            type: (typeof p === 'string' ? 'forward' : p.type || 'forward'),
            failures: 0,
            lastFailure: 0,
            activeRequests: 0,
            score: 100,
            latency: 0
        }));
    }
    /**
     * Selects the healthiest available proxy from the pool.
     *
     * Filters out proxies that have been recently penalized (score 0 with
     * recent failures), sorts by score then active requests then latency,
     * and randomly picks one of the top-3 candidates to spread load.
     *
     * @returns A shallow copy {@link ProxySnapshot} of the selected proxy, or `undefined` if the pool is empty.
     */
    getBestProxy() {
        if (!this.proxies.length)
            return undefined;
        const now = Date.now();
        const available = this.proxies.filter((p) => {
            if (p.score <= 0)
                return now - p.lastFailure > 600_000;
            if (p.failures > 5)
                return now - p.lastFailure > 60_000;
            return true;
        });
        const list = available.length ? available : this.proxies;
        list.sort((a, b) => {
            if (b.score !== a.score)
                return b.score - a.score;
            if (a.activeRequests !== b.activeRequests)
                return a.activeRequests - b.activeRequests;
            return a.latency - b.latency;
        });
        const topCount = Math.min(3, list.length);
        const selected = list[Math.floor(Math.random() * topCount)];
        if (!selected)
            return undefined;
        selected.activeRequests++;
        return { ...selected };
    }
    /**
     * Reports the outcome of a proxy request for health tracking.
     *
     * Successful requests restore 5 score points; failures apply a penalty
     * proportional to the HTTP status code (403 = 50, 429 = 30, 503 = 20, other = 10).
     * The latency is exponentially smoothed into the proxy's running average.
     *
     * @param proxyUrl - Full URL of the proxy used.
     * @param success - Whether the request succeeded.
     * @param status - HTTP status code of the response.
     * @param latency - Round-trip latency in milliseconds (defaults to 0).
     */
    report(proxyUrl, success, status, latency = 0) {
        const p = this.proxies.find((pr) => pr.url === proxyUrl);
        if (!p)
            return;
        if (p.activeRequests > 0)
            p.activeRequests--;
        if (latency > 0) {
            p.latency = p.latency === 0 ? latency : p.latency * 0.8 + latency * 0.2;
        }
        if (success) {
            p.score = Math.min(100, p.score + 5);
            p.failures = 0;
        }
        else {
            p.failures++;
            p.lastFailure = Date.now();
            let penalty = 10;
            if (status === 403)
                penalty = 50;
            if (status === 429)
                penalty = 30;
            if (status === 503)
                penalty = 20;
            p.score = Math.max(0, p.score - penalty);
        }
    }
}
const playbackEvents = channel('nodelink.youtube.playback_url');
const urlFingerprint = (url) => hash('sha256', url, 'hex');
const PLAYBACK_TTL = 120_000;
const PLAYBACK_LEASE = 60_000;
const FAILING_CLIENT_TTL = 10 * 60_000;
const MAX_FAILING_CLIENT_TRACKS = 256;
const CLIENT_COOLDOWN_WINDOW_MS = 60_000;
const CLIENT_COOLDOWN_THRESHOLD = 3;
const CLIENT_COOLDOWN_MS = 2 * 60_000;
const CLIENT_COOLDOWN_CACHE_KEY = 'client_cooldowns';
function changePlaybackRow(cache, key, change) {
    return cache.updateShared('youtube', key, {}, change, (row) => Math.max(row.expiresAt ?? 0, row.leaseUntil ?? 0, row.rejectedUntil ?? 0, ...Object.values(row.failedClients ?? {}), row.failedLease ? Date.now() + 5_000 : 0));
}
function hasPlayback(row) {
    return !!row.value && !!row.generation && (row.expiresAt ?? 0) > Date.now();
}
function playbackResult(row, key, itag, audioTrackId) {
    if (!hasPlayback(row))
        return;
    const { value } = row;
    return {
        url: value.url,
        protocol: value.protocol,
        format: value.format,
        itag: value.itag,
        isLive: value.isLive,
        additionalData: {
            contentLength: value.contentLength,
            itag: value.itag,
            client: value.client,
            dashUrl: value.dashUrl,
            youtubePlayback: {
                key,
                generation: row.generation,
                expiresAt: row.expiresAt,
                itag,
                audioTrackId,
                format: value.format
            }
        }
    };
}
class RejectedPlaybackUrl extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
function rejectionFrom(error) {
    if (error instanceof RejectedPlaybackUrl)
        return error;
    if (error instanceof Error) {
        const match = /^(?:HTTP status (403|404|410)|Unexpected status: (403|404|410)|Invalid MP4 HTTP Range response \((403|404|410)\)|Playlist fetch failed: (403|404|410))$/.exec(error.message);
        if (match) {
            const status = Number(match[1] ?? match[2] ?? match[3] ?? match[4]);
            return new RejectedPlaybackUrl('YouTube media URL rejected', status);
        }
    }
}
function rejectPlaybackRow(row, generation, hash) {
    if (row.generation && row.generation !== generation)
        return;
    if (!row.value &&
        row.rejected === hash &&
        (row.rejectedUntil ?? 0) > Date.now())
        return;
    if (row.value)
        playbackEvents.publish({ state: 'invalidated' });
    delete row.value;
    row.rejected = hash;
    row.rejectedUntil = Date.now() + PLAYBACK_TTL;
}
function awaitPlayback(work, signal, dispose) {
    if (!signal)
        return work;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted)
            abort();
        void work.then((value) => {
            signal.removeEventListener('abort', abort);
            if (signal.aborted)
                dispose?.(value);
            else
                resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}
/**
 * YouTube source implementation for NodeLink.
 *
 * Provides search, resolve, and stream-loading capabilities using a pool of
 * interchangeable innertube clients (Android, Web, TV, etc.) with automatic
 * fallback, proxy health tracking, and SABR/HLS protocol support.
 *
 * @public
 */
export default class YouTubeSource {
    /**
     * Declarative test suite covering all supported YouTube URL types, client variants,
     * search protocols, recommendations, and playback validation.
     */
    static _TESTS = [
        {
            id: 'youtube.video.standard_film',
            name: 'Full-length open movie standard playback',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=eRsGyueVLvQ'
            },
            matrix: {
                variants: [
                    { id: 'Web', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'Android', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'IOS' },
                    { id: 'TV' },
                    { id: 'AndroidVR_OAUTH' },
                    { id: 'AndroidVR' },
                    { id: 'VisionOs' }
                ]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eRsGyueVLvQ' },
                    title: { op: 'matches', value: 'Sintel' },
                    author: { op: 'matches', value: 'Blender' },
                    length: { op: 'between', min: 850000, max: 950000 }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 1000000,
                    validFormats: [
                        { container: 'webm', codec: 'opus' },
                        { container: 'mp4', codec: 'aac' }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist'],
                metadata: {
                    length: { op: 'at-most', value: 0 }
                }
            }
        },
        {
            id: 'youtube.video.standard_music',
            name: 'Original music video standard playback',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=K4DyBUG242c'
            },
            matrix: {
                variants: [
                    { id: 'Web', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'Android', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'IOS' },
                    { id: 'TV' },
                    { id: 'AndroidVR' },
                    { id: 'VisionOs' }
                ]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'K4DyBUG242c' },
                    title: { op: 'matches', value: 'On & On' },
                    author: { op: 'matches', value: 'NoCopyrightSounds' },
                    length: { op: 'between', min: 200000, max: 230000 }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 1000000,
                    validFormats: [
                        { container: 'webm', codec: 'opus' },
                        { container: 'mp4', codec: 'aac' }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist'],
                metadata: {
                    length: { op: 'at-most', value: 0 }
                }
            }
        },
        {
            id: 'youtube.video.short_url',
            name: 'Shortened URL format resolution (youtu.be)',
            input: {
                type: 'resolve',
                value: 'https://youtu.be/K4DyBUG242c'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'K4DyBUG242c' },
                    title: { op: 'matches', value: 'On & On' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.short_url_alt',
            name: 'Alternative shortened URL format resolution (youtu.be)',
            input: {
                type: 'resolve',
                value: 'https://youtu.be/7-rXQALDv-4'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: '7-rXQALDv-4' },
                    title: { op: 'matches', value: 'Sneaky Snitch' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.short_url_timestamp',
            name: 'Shortened URL with timestamp parameter',
            input: {
                type: 'resolve',
                value: 'https://youtu.be/eRsGyueVLvQ?t=15s'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eRsGyueVLvQ' },
                    title: { op: 'matches', value: 'Sintel' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.complex_query',
            name: 'Video URL with mixed query and tracking parameters',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=41hv2tW5Lc4&t=30s&feature=shared&si=nodelink_test'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: '41hv2tW5Lc4' },
                    title: { op: 'matches', value: 'Tears of Steel' },
                    author: { op: 'matches', value: 'Blender' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.complex_query_alt',
            name: 'Alternative video URL with timestamp and channel parameters',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=eRsGyueVLvQ&t=1m30s&ab_channel=Blender'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eRsGyueVLvQ' },
                    title: { op: 'matches', value: 'Sintel' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.duplicate_param',
            name: 'Multiple video ID parameters (preserve first ID)',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=K4DyBUG242c&v=41hv2tW5Lc4'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'K4DyBUG242c' },
                    title: { op: 'matches', value: 'On & On' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.duplicate_param_alt',
            name: 'Alternative duplicate video ID parameters (preserve first ID)',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=7-rXQALDv-4&v=eRsGyueVLvQ'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: '7-rXQALDv-4' },
                    title: { op: 'matches', value: 'Sneaky Snitch' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.video.shorts',
            name: 'YouTube Shorts playback',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/shorts/SysWMs3zfHg'
            },
            matrix: {
                variants: [
                    { id: 'Web', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'Android', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'IOS' }
                ]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'SysWMs3zfHg' },
                    length: { op: 'at-least', value: 5000 }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 100000,
                    validFormats: [
                        { container: 'webm', codec: 'opus' },
                        { container: 'mp4', codec: 'aac' }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist'],
                metadata: {
                    length: { op: 'at-most', value: 0 }
                }
            }
        },
        {
            id: 'youtube.video.live_route',
            name: 'Live route URL normalization (/live/)',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/live/qVv6vCqciTM'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'qVv6vCqciTM' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.music.track_ncs',
            name: 'YouTube Music track resolution and playback',
            input: {
                type: 'resolve',
                value: 'https://music.youtube.com/watch?v=K4DyBUG242c'
            },
            matrix: {
                variants: [
                    { id: 'Android', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'IOS' }
                ]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: 'K4DyBUG242c' },
                    title: { op: 'matches', value: 'On & On' }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 1000000,
                    validFormats: [
                        { container: 'webm', codec: 'opus' },
                        { container: 'mp4', codec: 'aac' }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.music.track_bgm',
            name: 'YouTube Music background score track resolution',
            input: {
                type: 'resolve',
                value: 'https://music.youtube.com/watch?v=7-rXQALDv-4'
            },
            matrix: {
                variants: [
                    { id: 'Android', skip: { reason: 'SABR streaming skipped for now' } },
                    { id: 'IOS' }
                ]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    identifier: { op: 'equals', value: '7-rXQALDv-4' },
                    title: { op: 'matches', value: 'Sneaky Snitch' }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 500000,
                    validFormats: [
                        { container: 'webm', codec: 'opus' },
                        { container: 'mp4', codec: 'aac' }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'playlist']
            }
        },
        {
            id: 'youtube.playlist.standard',
            name: 'YouTube Playlist collection',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 2,
                    maxItems: 500,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.playlist.selected_track_with_index',
            name: 'YouTube Playlist with selected video ID and index parameter',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=eHKoKmM-IgQ&list=PLKNR-cZEnyGX_yldhMWMAps-4rOSdzTvO&index=2'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 2,
                    maxItems: 50,
                    expectedSelectedTrack: 1
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eHKoKmM-IgQ' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.playlist.music_selected_track',
            name: 'YouTube Music playlist with selected video ID',
            input: {
                type: 'resolve',
                value: 'https://music.youtube.com/watch?v=MMvlxSupSVE&list=PLWmSicW7P1ks'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 20,
                    maxItems: 150,
                    expectedSelectedTrack: { op: 'at-least', value: 0 }
                },
                metadata: {
                    identifier: { op: 'equals', value: 'MMvlxSupSVE' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.playlist.short_url_with_index',
            name: 'Short youtu.be link with playlist and index parameter',
            input: {
                type: 'resolve',
                value: 'https://youtu.be/eHKoKmM-IgQ?list=PLKNR-cZEnyGX_yldhMWMAps-4rOSdzTvO&index=2'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 2,
                    maxItems: 50,
                    expectedSelectedTrack: 1
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eHKoKmM-IgQ' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.playlist.conflict_video_priority',
            name: 'Video ID takes precedence over conflicting index parameter',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/watch?v=eHKoKmM-IgQ&list=PLKNR-cZEnyGX_yldhMWMAps-4rOSdzTvO&index=15'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 2,
                    maxItems: 50,
                    expectedSelectedTrack: 1
                },
                metadata: {
                    identifier: { op: 'equals', value: 'eHKoKmM-IgQ' }
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.playlist.invalid_index_fallback',
            name: 'Out-of-bounds index falls back safely to initial track',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/playlist?list=PLKNR-cZEnyGX_yldhMWMAps-4rOSdzTvO&index=9999'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 2,
                    maxItems: 50,
                    expectedSelectedTrack: 0
                }
            },
            forbid: {
                resultTypes: ['empty', 'track']
            }
        },
        {
            id: 'youtube.search.video_standard',
            name: 'YouTube standard search query (ytsearch)',
            input: {
                type: 'search',
                value: 'blender foundation sintel open movie',
                searchType: 'ytsearch'
            },
            expect: {
                result: {
                    type: 'search'
                },
                collection: {
                    minItems: 1,
                    maxItems: 50,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty']
            }
        },
        {
            id: 'youtube.search.music',
            name: 'YouTube Music search query (ytmsearch)',
            input: {
                type: 'search',
                value: 'kevin macleod sneaky snitch',
                searchType: 'ytmsearch'
            },
            expect: {
                result: {
                    type: 'search'
                },
                collection: {
                    minItems: 1,
                    maxItems: 50,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty']
            }
        },
        {
            id: 'youtube.search.video_ncs',
            name: 'Alternative YouTube standard search query (ytsearch)',
            input: {
                type: 'search',
                value: 'nocopyrightsounds cartoon on & on',
                searchType: 'ytsearch'
            },
            expect: {
                result: {
                    type: 'search'
                },
                collection: {
                    minItems: 1,
                    maxItems: 50,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty']
            }
        },
        {
            id: 'youtube.recommendations_ncs',
            name: 'YouTube track recommendations query for NCS track (ytrec)',
            input: {
                type: 'search',
                value: 'K4DyBUG242c',
                searchType: 'ytrec'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 1,
                    maxItems: 50,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty']
            }
        },
        {
            id: 'youtube.recommendations_bgm',
            name: 'YouTube track recommendations query for BGM track (ytrec)',
            input: {
                type: 'search',
                value: '7-rXQALDv-4',
                searchType: 'ytrec'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 1,
                    maxItems: 50,
                    selectTrackForStream: 'first'
                }
            },
            forbid: {
                resultTypes: ['empty']
            }
        },
        {
            id: 'youtube.url.search_music',
            name: 'YouTube Music browser search URL resolution (/search?q=...)',
            input: {
                type: 'resolve',
                value: 'https://music.youtube.com/search?q=Flua+em+mim+Esther+e+Alexsander+L%C3%BAcio'
            },
            expect: {
                result: {
                    type: 'search'
                },
                collection: {
                    minItems: 1
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'youtube.url.search_standard',
            name: 'YouTube standard browser search URL resolution (/results?search_query=...)',
            input: {
                type: 'resolve',
                value: 'https://www.youtube.com/results?search_query=nocopyrightsounds+cartoon'
            },
            expect: {
                result: {
                    type: 'search'
                },
                collection: {
                    minItems: 1
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'youtube.url.browse_album',
            name: 'YouTube Music browse album URL resolution (/browse/MPREb_...)',
            input: {
                type: 'resolve',
                value: 'https://music.youtube.com/browse/MPREb_9NVCyyrFYjX'
            },
            expect: {
                result: {
                    type: 'playlist'
                },
                collection: {
                    minItems: 1
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        }
    ];
    /** Reference to the global NodeLink context used for configuration, caching, and source delegation. */
    nodelink;
    /** YouTube-specific configuration block from `nodelink.options.sources.youtube`. */
    config;
    /** Scored proxy pool manager with automatic health tracking and load balancing. */
    proxyManager;
    /** Instantiated YouTube innertube client objects keyed by class name (e.g. `Android`, `Web`). */
    // biome-ignore lint/suspicious/noExplicitAny: JS client class instances have heterogeneous method shapes
    clients;
    /** OAuth helper for authenticated client requests, or `null` when not configured. */
    oauth;
    /** OAuth helper for the AndroidVR_OAUTH client, using its own VR refresh tokens. */
    vrOAuth;
    /** Interval handle for periodic visitor data refresh, or `null` when not running. */
    visitorDataInterval;
    visitorDataController = new AbortController();
    /** Interval handle to clear failingClientsByTrack periodically. */
    failingClientsInterval;
    /** Cipher/signature decryption manager shared across all innertube clients. */
    cipherManager;
    /** Live chat connection handler for YouTube live streams. */
    liveChat;
    /** Declarative stream capabilities for transport routing. */
    streamCapabilities;
    /** Map of active download streams keyed by a unique symbol or string, used for cancellation. */
    activeStreams;
    /** SABR streams tracked for guild-aware abort when a player is destroyed. */
    activeSabrStreams = new Map();
    /** Set of fallback-mirror lookup keys currently in flight, used to prevent infinite recursion loops. */
    mirrorFallbackInFlight;
    /** Bounded O(1) LRU cache mapping track IDs to client expiration timestamps. */
    failingClientsByTrack;
    /** O(1) per-client cooldown state (bounded by the small number of configured clients). */
    clientCooldowns;
    /** YouTube innertube request context sent with every API call (device info, locale, visitor data). */
    ytContext;
    /** Dynamic bandwidth estimate in bits per second (starts at 128kbps/16KB/s). */
    bandwidthEstimate = 128_000;
    // -- Public fields consumed by the framework --
    /** Additional source names this source can proxy through (e.g. `['ytmusic']`). */
    additionalsSourceName;
    /** Search term aliases recognized by the framework (e.g. `['ytsearch', 'ytmsearch']`). */
    searchTerms;
    /** Recommendation term aliases recognized by the framework (e.g. `['ytrec']`). */
    recommendationTerm;
    /** URL regex patterns this source can handle (YouTube watch, shorts, live, music URLs). */
    patterns;
    /** Source priority for URL matching (higher = preferred). */
    priority;
    /**
     * Creates a new YouTube source instance.
     * @param nodelink - Runtime NodeLink context providing configuration and utilities.
     */
    constructor(nodelink) {
        this.nodelink = nodelink;
        this.config = nodelink.options.sources
            .youtube;
        this.proxyManager = new YouTubeProxyManager(this.config.proxies || []);
        this.additionalsSourceName = ['ytmusic'];
        this.searchTerms = ['ytsearch', 'ytmsearch'];
        this.recommendationTerm = ['ytrec'];
        this.patterns = [
            /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=[\w-]+(?:&list=[\w-]+)?|playlist\?(?:[^#]*&)?list=[\w-]+|live\/[\w-]+|results\?(?:[^#]*&)?(?:search_query|q)=[^&#]+|browse\/[\w-]+)|youtu\.be\/[\w-]+)/,
            /^https?:\/\/(?:www\.|m\.)?youtube\.com\/shorts\/[\w-]+/,
            /^https?:\/\/music\.youtube\.com\/(?:watch\?(?:[^#]*&)?v=[\w-]+(?:&list=[\w-]+)?|playlist\?(?:[^#]*&)?list=[\w-]+|search\?(?:[^#]*&)?(?:q|search_query)=[^&#]+|browse\/[\w-]+)/
        ];
        this.priority = 100;
        this.streamCapabilities = {
            heavyByDefault: true,
            protocols: ['sabr', 'hls', 'http', 'https'],
            formats: ['mp4', 'webm', 'mpegts'],
            codecs: ['aac', 'opus']
        };
        this.clients = {};
        this.oauth = null;
        this.vrOAuth = null;
        this.visitorDataInterval = null;
        this.failingClientsInterval = null;
        this.cipherManager = new CipherManager(nodelink);
        this.liveChat = new YouTubeLiveChat(nodelink, {
            getProxy: this.getProxy.bind(this),
            getContext: () => this.ytContext
        });
        this.activeStreams = new Map();
        this.mirrorFallbackInFlight = new Set();
        this.failingClientsByTrack = new Map();
        this.clientCooldowns = new Map();
        this.ytContext = {
            client: {
                screenDensityFloat: 1,
                screenHeightPoints: 1080,
                screenPixelDensity: 1,
                screenWidthPoints: 1920,
                hl: 'en',
                gl: 'US',
                visitorData: null
            }
        };
    }
    /**
     * Returns the healthiest available proxy from the managed pool.
     * @param _rotate - Whether to rotate the proxy selection (currently unused, kept for interface compatibility).
     * @returns A {@link ProxySnapshot} of the selected proxy, or `undefined` if no proxies are configured.
     */
    getProxy(_rotate = true) {
        return this.proxyManager.getBestProxy();
    }
    /**
     * Reports the outcome of a proxied request for health tracking.
     * @param proxy - The proxy snapshot used for the request, or `undefined` if no proxy was used.
     * @param success - Whether the request succeeded.
     * @param status - HTTP status code returned.
     * @param latency - Round-trip latency in milliseconds.
     */
    reportProxyStatus(proxy, success, status, latency = 0) {
        if (proxy?.url) {
            this.proxyManager.report(proxy.url, success, status, latency);
        }
    }
    /**
     * Initializes the YouTube source by instantiating innertube clients,
     * fetching visitor data, caching the player script, and starting
     * periodic visitor data refresh.
     * @returns Promise resolving to `true` when setup completes successfully.
     */
    async setup() {
        logger('info', 'YouTube', 'Setting up YouTube source...');
        this.oauth = new OAuth(this.nodelink);
        this.vrOAuth = new OAuth(this.nodelink, 'AndroidVR_OAUTH');
        const [{ default: Android }, { default: AndroidVR }, { default: AndroidVR_OAUTH }, { default: IOS }, { default: IOSProducer }, { default: Music }, { default: WebRemix }, { default: TV }, { default: TV_DOWN }, { default: TVCast }, { default: Web }, { default: WebEmbedded }, { default: VisionOs }] = await Promise.all([
            import('./clients/Android.js'),
            import('./clients/AndroidVR.js'),
            import('./clients/AndroidVR_OAUTH.js'),
            import('./clients/IOS.js'),
            import('./clients/IOSProducer.js'),
            import('./clients/Music.js'),
            import('./clients/Web_Remix.js'),
            import('./clients/TV.js'),
            import('./clients/TV_downgraded.js'),
            import('./clients/TVCast.js'),
            import('./clients/Web.js'),
            import('./clients/WebEmbedded.js'),
            import('./clients/visionOs.js')
        ]);
        const clientClasses = {
            Android,
            AndroidVR,
            IOS,
            IOSProducer,
            Music,
            WebRemix,
            TV,
            TV_DOWN,
            TVCast,
            Web,
            WebEmbedded,
            VisionOs
        };
        for (const clientName of Object.keys(clientClasses)) {
            const ClientCtor = clientClasses[clientName];
            if (!ClientCtor)
                continue;
            this.clients[clientName] = new ClientCtor(this.nodelink, this.oauth);
        }
        this.clients.AndroidVR_OAUTH = new AndroidVR_OAUTH(this.nodelink, this.vrOAuth);
        logger('debug', 'YouTube', `Initialized clients: ${Object.keys(this.clients).join(', ')}`);
        await this._fetchVisitorData();
        await this._loadPlayerScriptWithRetry();
        if (this.visitorDataInterval)
            clearInterval(this.visitorDataInterval);
        this.visitorDataInterval = setInterval(() => this._fetchVisitorData(), VISITOR_DATA_INTERVAL);
        this.visitorDataInterval.unref?.();
        if (this.failingClientsInterval)
            clearInterval(this.failingClientsInterval);
        this.failingClientsInterval = setInterval(() => this._pruneExpiredFailingClients(), FAILING_CLIENT_TTL);
        this.failingClientsInterval.unref?.();
        logger('info', 'YouTube', 'YouTube source setup complete.');
        return true;
    }
    /**
     * Loads the player script with retries, tolerating transient rate limits
     * (HTTP 429) during startup bursts. Failure never blocks source
     * initialization; the script is re-fetched lazily on the next cipher
     * operation.
     * @internal
     */
    async _loadPlayerScriptWithRetry() {
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                await this.cipherManager.getCachedPlayerScript();
                return;
            }
            catch (e) {
                logger('warn', 'YouTube', `Player script load failed (attempt ${attempt}/${maxAttempts}): ${e.message}`);
                if (attempt === maxAttempts) {
                    logger('warn', 'YouTube', 'Continuing without a cached player script; it will be fetched lazily.');
                    return;
                }
                await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
            }
        }
    }
    /**
     * Tears down the YouTube source by aborting active streams, clearing
     * the visitor data interval, and cleaning up OAuth and cipher resources.
     */
    cleanup() {
        logger('info', 'YouTube', 'Cleaning up YouTube source...');
        this.visitorDataController.abort();
        for (const [, cancelSignal] of this.activeStreams.entries()) {
            cancelSignal.cancel?.();
            cancelSignal.aborted = true;
        }
        this.activeStreams.clear();
        for (const [, entry] of this.activeSabrStreams.entries()) {
            try {
                entry.stream.destroy();
            }
            catch { }
            try {
                entry.sabr.destroy();
            }
            catch { }
        }
        this.activeSabrStreams.clear();
        if (this.visitorDataInterval) {
            clearInterval(this.visitorDataInterval);
            this.visitorDataInterval = null;
        }
        if (this.failingClientsInterval) {
            clearInterval(this.failingClientsInterval);
            this.failingClientsInterval = null;
        }
        this.oauth?.cleanup();
        this.vrOAuth?.cleanup();
        this.cipherManager.cleanup();
        this.failingClientsByTrack.clear();
        this.clientCooldowns.clear();
    }
    dispose() {
        this.cleanup();
    }
    /**
     * Aborts all SABR streams for a guild (called on player destroy to stop
     * background analysis windows that would otherwise keep stalling on 403s).
     * @internal
     */
    abortGuildStreams(guildId) {
        for (const [key, entry] of this.activeSabrStreams.entries()) {
            if (entry.guildId !== guildId)
                continue;
            try {
                entry.stream.destroy();
            }
            catch { }
            try {
                entry.sabr.destroy();
            }
            catch { }
            this.activeSabrStreams.delete(key);
            const cancel = this.activeStreams.get(key);
            if (cancel) {
                cancel.aborted = true;
                this.activeStreams.delete(key);
            }
        }
    }
    /**
     * Refreshes the shared visitor from service-worker data, falling back to guide.
     * Keeps the current visitor when both requests fail. Player-script discovery
     * and caching are handled separately by the cipher manager.
     * @returns Promise that resolves when the refresh attempt completes.
     * @internal
     */
    async _fetchVisitorData() {
        const { signal } = this.visitorDataController;
        if (signal.aborted)
            return;
        const proxy = this.getProxy();
        try {
            const { body, error, statusCode } = await http1makeRequest('https://music.youtube.com/sw.js_data', {
                method: 'GET',
                responseType: 'buffer',
                disableBodyCompression: true,
                proxy,
                signal
            });
            if (signal.aborted)
                return;
            if (!error && statusCode === 200) {
                const text = body.toString('utf-8');
                const json = text.slice(text.indexOf('\n') + 1);
                const data = JSON.parse(json);
                // Structure is [key, timestamp, payload[]]
                // and in payload[6] is visitorData value, from what i tested, it was always at that index.
                const visitorData = data.find(([name]) => name === 'yt.sw.adr')?.[2]?.[6];
                if (typeof visitorData === 'string' && visitorData) {
                    this.ytContext.client.visitorData = visitorData;
                    logger('debug', 'YouTube', 'visitorData refreshed from sw.js_data.');
                    return;
                }
            }
        }
        catch (error) {
            if (signal.aborted)
                return;
            logger('debug', 'YouTube', `sw.js_data endpoint failed: ${error.message}`);
        }
        try {
            const { body, error, statusCode } = await makeRequest('https://www.youtube.com/youtubei/v1/guide', {
                method: 'POST',
                body: { context: this.clients.Web?.getClient(this.ytContext) },
                disableBodyCompression: true,
                proxy,
                signal
            });
            if (signal.aborted)
                return;
            const visitorData = body?.responseContext?.visitorData;
            if (!error &&
                statusCode === 200 &&
                typeof visitorData === 'string' &&
                visitorData) {
                this.ytContext.client.visitorData = visitorData;
                logger('debug', 'YouTube', 'visitorData refreshed via guide.');
            }
            else {
                logger('warn', 'YouTube', 'Failed to refresh visitorData via guide.');
            }
        }
        catch (error) {
            if (signal.aborted)
                return;
            logger('warn', 'YouTube', `Error refreshing visitor data: ${error.message}`);
        }
    }
    /**
     * Searches YouTube for tracks, playlists, or recommendations.
     *
     * Iterates through the configured search clients in priority order,
     * returning the first successful result. For YouTube Music searches
     * (`ytmsearch`), only WebRemix and Music clients are used.
     *
     * @param query - Search query string.
     * @param type - Search term alias (`'ytsearch'`, `'ytmsearch'`, `'ytrec'`).
     * @param searchType - Content type to search for (`'track'`, `'playlist'`, etc.).
     * @returns Promise resolving to a source result with search results or an exception.
     */
    async search(query, type, searchType = 'track') {
        if (type === 'ytrec') {
            return this.getRecommendations(query);
        }
        let clientList = this.config.clients.search;
        if (type === 'ytmsearch') {
            clientList = ['WebRemix', 'Music'];
        }
        const clientErrors = [];
        for (const clientName of clientList) {
            const client = this.clients[clientName];
            if (!client)
                continue;
            try {
                logger('debug', 'YouTube', `Attempting ${searchType} search with client: ${clientName}`);
                const searchProxy = clientName === 'Android' ? this.getProxy(true) : undefined;
                const result = await client.search(query, searchType, this.ytContext, searchProxy, this.reportProxyStatus.bind(this));
                if (result && result.loadType === 'search') {
                    logger('debug', 'YouTube', `Search successful with client: ${clientName}`);
                    return result;
                }
                const errorMessage = result?.data?.message ||
                    'Client returned empty or failed.';
                clientErrors.push({ client: clientName, message: errorMessage });
                logger('debug', 'YouTube', `Client ${clientName} returned empty or failed search.`);
            }
            catch (e) {
                clientErrors.push({
                    client: clientName,
                    message: e.message
                });
                logger('warn', 'YouTube', `Client ${clientName} threw an exception during search: ${e.message}`);
            }
        }
        logger('error', 'YouTube', 'No search results found from any configured client.');
        return {
            loadType: 'error',
            exception: {
                message: 'No search results found from any configured client.',
                severity: 'fault',
                cause: 'All clients failed.',
                errors: clientErrors
            }
        };
    }
    /**
     * Fetches YouTube auto-mix recommendations for a given video or query.
     *
     * Constructs an auto-mix playlist ID (`RD{videoId}`) and attempts to
     * resolve it through music and TV clients in priority order. If the
     * query is not a valid video ID, performs a search first to resolve one.
     *
     * @param query - YouTube video ID or search query string.
     * @returns Promise resolving to a playlist result with recommendations, or an empty result.
     */
    async getRecommendations(query) {
        let videoId = query;
        if (!/^[a-zA-Z0-9_-]{11}$/.test(query)) {
            const searchRes = await this.search(query, 'ytmsearch');
            if (searchRes.loadType !== 'search' || searchRes.data.length === 0) {
                return { loadType: 'empty', data: {} };
            }
            videoId = searchRes.data[0].info.identifier;
        }
        try {
            const automixId = `RD${videoId}`;
            let automixRes = null;
            if (this.clients.WebRemix || this.clients.Music) {
                try {
                    const musicClient = this.clients.WebRemix ?? this.clients.Music;
                    if (!musicClient)
                        throw new Error('no music client');
                    const clientName = this.clients.WebRemix ? 'WebRemix' : 'Music';
                    logger('debug', 'YouTube', `Attempting recommendations with ${clientName} client`);
                    automixRes = await musicClient.resolve(`https://music.youtube.com/playlist?list=${automixId}`, 'ytmusic', this.ytContext, this.cipherManager);
                }
                catch (e) {
                    logger('debug', 'YouTube', `Music client failed for recommendations: ${e.message}`);
                }
            }
            if (automixRes?.loadType !== 'playlist' &&
                (this.clients.TV || this.clients.TVCast || this.clients.WebRemix)) {
                try {
                    const tvClient = this.clients.TV ?? this.clients.TVCast;
                    if (!tvClient)
                        throw new Error('no tv client');
                    const clientName = this.clients.TV ? 'TV' : 'TVCast';
                    logger('debug', 'YouTube', `Attempting recommendations with ${clientName} client`);
                    automixRes = await tvClient.resolve(`https://www.youtube.com/playlist?list=${automixId}`, 'youtube', this.ytContext, this.cipherManager);
                }
                catch (e) {
                    logger('debug', 'YouTube', `TV client failed for recommendations: ${e.message}`);
                }
            }
            if (automixRes &&
                automixRes.loadType === 'playlist' &&
                automixRes.data.tracks.length > 0) {
                const tracks = automixRes.data.tracks.filter((t) => t.info.identifier !== videoId);
                return {
                    loadType: 'playlist',
                    data: {
                        info: { name: 'YouTube Recommendations', selectedTrack: 0 },
                        pluginInfo: { type: 'recommendations' },
                        tracks
                    }
                };
            }
            return { loadType: 'empty', data: {} };
        }
        catch (e) {
            logger('error', 'YouTube', `Recommendations failed: ${e.message}`);
            return {
                loadType: 'error',
                exception: { message: e.message, severity: 'fault' }
            };
        }
    }
    /**
     * Resolves a YouTube or YouTube Music URL into a track or playlist result.
     *
     * Normalizes live URLs, detects music URLs for specialized client routing,
     * and iterates through configured clients with automatic fallback between
     * music and standard YouTube clients when playability errors occur.
     *
     * @param url - YouTube or YouTube Music URL to resolve.
     * @param type - Optional source type override (e.g. `'youtube-fallback'` for recursive fallback).
     * @returns Promise resolving to a source result with track/playlist data or an exception.
     */
    async resolve(url, type) {
        try {
            const parsedUrl = new URL(url);
            if (parsedUrl.hostname === 'music.youtube.com' &&
                parsedUrl.pathname === '/search') {
                const query = parsedUrl.searchParams.get('q') ||
                    parsedUrl.searchParams.get('search_query');
                if (query) {
                    logger('debug', 'YouTube', `Resolved YouTube Music search URL to query: "${query}"`);
                    return await this.search(query, 'ytmsearch');
                }
            }
            if ((parsedUrl.hostname === 'www.youtube.com' ||
                parsedUrl.hostname === 'youtube.com' ||
                parsedUrl.hostname === 'm.youtube.com') &&
                (parsedUrl.pathname === '/results' || parsedUrl.pathname === '/search')) {
                const query = parsedUrl.searchParams.get('search_query') ||
                    parsedUrl.searchParams.get('q');
                if (query) {
                    logger('debug', 'YouTube', `Resolved YouTube search URL to query: "${query}"`);
                    return await this.search(query, 'ytsearch');
                }
            }
            if ((parsedUrl.hostname === 'music.youtube.com' ||
                parsedUrl.hostname === 'www.youtube.com' ||
                parsedUrl.hostname === 'youtube.com' ||
                parsedUrl.hostname === 'm.youtube.com') &&
                parsedUrl.pathname.startsWith('/browse/')) {
                const browseId = parsedUrl.pathname
                    .slice('/browse/'.length)
                    .split('/')[0];
                if (browseId) {
                    logger('debug', 'YouTube', `Resolving YouTube browse URL with browseId: "${browseId}"`);
                    if (browseId.startsWith('VL')) {
                        const playlistId = browseId.slice(2);
                        const targetUrl = parsedUrl.hostname === 'music.youtube.com'
                            ? `https://music.youtube.com/playlist?list=${playlistId}`
                            : `https://www.youtube.com/playlist?list=${playlistId}`;
                        return await this.resolve(targetUrl, type);
                    }
                    const isMusic = parsedUrl.hostname === 'music.youtube.com';
                    const clientContext = isMusic
                        ? (this.clients.WebRemix?.getClient(this.ytContext) ??
                            this.clients.Web?.getClient(this.ytContext))
                        : this.clients.Web?.getClient(this.ytContext);
                    const endpoint = isMusic
                        ? 'https://music.youtube.com/youtubei/v1/browse'
                        : 'https://www.youtube.com/youtubei/v1/browse';
                    const proxy = this.getProxy();
                    const startedAt = Date.now();
                    const { body, statusCode } = await makeRequest(endpoint, {
                        method: 'POST',
                        body: {
                            context: clientContext,
                            browseId
                        },
                        headers: {
                            'User-Agent': clientContext?.client?.userAgent || '',
                            'X-Goog-Api-Format-Version': '2'
                        },
                        disableBodyCompression: true,
                        proxy: proxy
                    });
                    this.reportProxyStatus(proxy, statusCode === 200, statusCode ?? 0, Date.now() - startedAt);
                    if (statusCode === 200 && body && typeof body === 'object') {
                        const typedBody = body;
                        const microformat = typedBody.microformat;
                        const canonicalUrl = microformat?.microformatDataRenderer?.urlCanonical;
                        if (canonicalUrl && canonicalUrl !== url) {
                            return await this.resolve(canonicalUrl, type);
                        }
                        const bodyStr = JSON.stringify(body);
                        const playlistMatch = bodyStr.match(/"watchPlaylistEndpoint":\s*\{\s*"playlistId":\s*"([^"]+)"/);
                        if (playlistMatch?.[1]) {
                            const targetUrl = isMusic
                                ? `https://music.youtube.com/playlist?list=${playlistMatch[1]}`
                                : `https://www.youtube.com/playlist?list=${playlistMatch[1]}`;
                            return await this.resolve(targetUrl, type);
                        }
                    }
                    return { loadType: 'empty', data: {} };
                }
            }
        }
        catch {
            // not a valid URL, continue standard flow
        }
        const result = await this._resolveWorker(url, type);
        if (result.loadType === 'playlist') {
            await this._applyPlaylistMeta(url, result.data);
        }
        if (this.config.mirrorOfficialAlbums &&
            url.includes('list=OLAK') &&
            result.loadType === 'playlist') {
            const tracks = result.data?.tracks;
            if (tracks) {
                for (const track of tracks) {
                    if (track.info && !track.info.uri.includes('olak=true')) {
                        const separator = track.info.uri.includes('?') ? '&' : '?';
                        track.info.uri += `${separator}olak=true`;
                        track.encoded = encodeTrack({
                            ...track.info,
                            details: []
                        });
                    }
                }
            }
        }
        return result;
    }
    /**
     * Fills the collection metadata (`type`, `identifier`, `url`, `artworkUrl`,
     * `author`, `totalTracks`) in `pluginInfo` on a resolved playlist.
     *
     * The innertube `next`/`browse` responses used by the clients don't carry the
     * playlist owner or cover art, so those are read from the public playlist
     * page instead. Best-effort: any failure leaves them empty, and values a
     * client already provided are never overwritten.
     * @internal
     */
    async _applyPlaylistMeta(url, playlist) {
        if (!playlist?.info)
            return;
        const playlistId = url.match(/[?&]list=([\w-]+)/)?.[1];
        if (!playlistId)
            return;
        const current = playlist.pluginInfo ?? {};
        const hasValidTotal = typeof current.totalTracks === 'number' &&
            Number.isFinite(current.totalTracks) &&
            current.totalTracks >= 0;
        const needsMeta = !current.author ||
            !current.artworkUrl ||
            !current.authorUrl ||
            !hasValidTotal;
        const meta = needsMeta
            ? await this._fetchPlaylistMeta(playlistId)
            : { author: '', thumbnail: '' };
        const isAlbum = playlistId.startsWith('OLAK');
        const rawTotalTracks = hasValidTotal
            ? current.totalTracks
            : typeof meta.totalTracks === 'number' &&
                Number.isFinite(meta.totalTracks) &&
                meta.totalTracks >= 0
                ? meta.totalTracks
                : null;
        const isPartial = typeof current.isPartial === 'boolean'
            ? current.isPartial
            : rawTotalTracks !== null
                ? rawTotalTracks > playlist.tracks.length
                : undefined;
        playlist.pluginInfo = {
            ...current,
            type: current.type ?? (isAlbum ? 'album' : 'playlist'),
            identifier: current.identifier ?? playlistId,
            url: current.url ?? `https://www.youtube.com/playlist?list=${playlistId}`,
            artworkUrl: current.artworkUrl || meta.thumbnail,
            author: current.author || meta.author,
            authorUrl: current.authorUrl || meta.authorUrl || null,
            isAlbum: current.isAlbum ?? isAlbum,
            totalTracks: rawTotalTracks,
            ...(typeof isPartial === 'boolean' ? { isPartial } : {})
        };
    }
    /**
     * Scrapes the playlist page for its owner and thumbnail.
     * @param playlistId - YouTube playlist ID (`PL...`, `OLAK...`, etc.).
     * @internal
     */
    async _fetchPlaylistMeta(playlistId) {
        const empty = { author: '', thumbnail: '' };
        const proxy = this.getProxy();
        const startedAt = Date.now();
        try {
            const { body, statusCode } = await makeRequest(`https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en`, {
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9',
                    // Skips the EU cookie-consent interstitial.
                    Cookie: 'SOCS=CAI'
                },
                timeout: 5000,
                proxy: proxy
            });
            this.reportProxyStatus(proxy, statusCode === 200, statusCode ?? 0, Date.now() - startedAt);
            if (statusCode !== 200 || typeof body !== 'string')
                return empty;
            return parsePlaylistMeta(body);
        }
        catch (err) {
            logger('debug', 'YouTube', `Failed to fetch playlist metadata for ${playlistId}: ${err instanceof Error ? err.message : String(err)}`);
            return empty;
        }
    }
    /**
     * Internal worker for URL resolution.
     * @internal
     */
    async _resolveWorker(url, type) {
        const liveMatch = url.match(/^https?:\/\/(?:www\.)?youtube\.com\/live\/([\w-]+)/);
        if (liveMatch) {
            const videoId = liveMatch[1];
            url = `https://www.youtube.com/watch?v=${videoId}`;
            logger('debug', 'YouTube', `Normalized live URL to: ${url}`);
        }
        const isMusicUrl = url.includes('music.youtube.com');
        const sourceType = isMusicUrl ? 'ytmusic' : 'youtube';
        const processUrl = url;
        const clientList = this.config.clients.resolve || this.config.clients.playback;
        logger('debug', 'YouTube', `Using resolve clients: ${clientList.join(', ')}`);
        const clientErrors = [];
        const urlType = checkURLType(processUrl, sourceType);
        if (isMusicUrl) {
            const musicClients = ['WebRemix', 'Music'];
            for (const clientName of musicClients) {
                const musicClient = this.clients[clientName];
                if (!musicClient)
                    continue;
                try {
                    logger('debug', 'YouTube', `Attempting to resolve YouTube Music URL with ${clientName} client.`);
                    const result = await musicClient.resolve(processUrl, sourceType, this.ytContext, this.cipherManager);
                    if (result &&
                        (result.loadType === 'track' || result.loadType === 'playlist')) {
                        logger('debug', 'YouTube', `Successfully resolved YouTube Music URL with ${clientName} client.`);
                        return result;
                    }
                    const errorMessage = result?.exception?.message ||
                        `${clientName} client returned empty or failed.`;
                    clientErrors.push({ client: clientName, message: errorMessage });
                    logger('debug', 'YouTube', `${clientName} client returned empty or failed for Music URL: ${errorMessage}`);
                }
                catch (e) {
                    clientErrors.push({
                        client: clientName,
                        message: e.message
                    });
                    logger('warn', 'YouTube', `${clientName} client threw an exception during Music URL resolve: ${e.message}`);
                }
            }
            // If music clients failed or were blocked, fallback to standard YouTube client
            const listIdMatch = url.match(/[?&]list=([\w-]+)/);
            const videoIdMatch = url.match(/[?&]v=([\w-]+)/);
            const listId = listIdMatch ? listIdMatch[1] : null;
            const videoId = videoIdMatch ? videoIdMatch[1] : null;
            const fallbackId = listId || videoId;
            if (fallbackId) {
                logger('warn', 'YouTube', `Music clients failed for ${fallbackId}. Attempting fallback to standard YouTube client.`);
                let fallbackUrl;
                if (listId) {
                    fallbackUrl = `https://www.youtube.com/playlist?list=${listId}`;
                    if (videoId) {
                        fallbackUrl += `&v=${videoId}`;
                    }
                    const indexMatch = url.match(/[?&]index=(\d+)/);
                    if (indexMatch) {
                        fallbackUrl += `&index=${indexMatch[1]}`;
                    }
                }
                else {
                    fallbackUrl = `https://www.youtube.com/watch?v=${videoId}`;
                }
                const fallbackResult = await this.resolve(fallbackUrl, 'youtube');
                if (fallbackResult &&
                    (fallbackResult.loadType === 'track' ||
                        fallbackResult.loadType === 'playlist')) {
                    if (fallbackResult.loadType === 'track' &&
                        fallbackResult.data?.info) {
                        const { info } = fallbackResult.data;
                        info.sourceName = 'ytmusic';
                        info.uri = url;
                    }
                    else if (fallbackResult.loadType === 'playlist' &&
                        fallbackResult.data?.tracks) {
                        for (const track of fallbackResult.data.tracks) {
                            if (track.info) {
                                track.info.sourceName = 'ytmusic';
                                const trackVideoId = track.info.identifier;
                                track.info.uri = `https://music.youtube.com/watch?v=${trackVideoId}`;
                            }
                        }
                    }
                    return fallbackResult;
                }
            }
            const msg = 'All music clients and fallback failed for direct Music URL.';
            logger('error', 'YouTube', msg);
            return {
                loadType: 'error',
                exception: {
                    message: msg,
                    severity: 'fault',
                    cause: 'MusicClientsFailure',
                    errors: clientErrors
                }
            };
        }
        if (urlType === YOUTUBE_CONSTANTS.PLAYLIST) {
            const androidClient = this.clients.Android;
            if (androidClient) {
                try {
                    logger('debug', 'YouTube', 'Attempting to resolve playlist with Android client.');
                    const result = await androidClient.resolve(processUrl, sourceType, this.ytContext, this.cipherManager);
                    if (result &&
                        (result.loadType === 'track' ||
                            result.loadType === 'playlist' ||
                            result.loadType === 'empty')) {
                        logger('debug', 'YouTube', 'Successfully resolved playlist with Android client.');
                        return result;
                    }
                    const errorMessage = result?.data?.message ||
                        'Android client failed for playlist.';
                    clientErrors.push({ client: 'Android', message: errorMessage });
                    logger('debug', 'YouTube', 'Android client returned empty or failed to resolve playlist.');
                }
                catch (e) {
                    clientErrors.push({
                        client: 'Android',
                        message: e.message
                    });
                    logger('warn', 'YouTube', `Android client threw an exception during playlist resolve: ${e.message}`);
                }
            }
            else {
                clientErrors.push({
                    client: 'Android',
                    message: 'Android client not available.'
                });
                logger('warn', 'YouTube', 'Android client not available for playlist priority.');
            }
        }
        for (const clientName of clientList) {
            const client = this.clients[clientName];
            if (!client)
                continue;
            const oauthRejection = this.rejectOAuthClientWithoutToken(clientName);
            if (oauthRejection) {
                clientErrors.push({ client: clientName, message: oauthRejection });
                logger('debug', 'YouTube', oauthRejection);
                continue;
            }
            if (!isMusicUrl && clientName === 'Music')
                continue;
            if (isMusicUrl && clientName !== 'Music' && type !== 'youtube-fallback') {
                continue;
            }
            if (type === 'youtube-fallback' &&
                !['Android', 'Web'].includes(clientName)) {
                continue;
            }
            try {
                logger('debug', 'YouTube', `Attempting to resolve URL with client: ${clientName}`);
                const result = await client.resolve(processUrl, sourceType, this.ytContext, this.cipherManager, this.reportProxyStatus.bind(this));
                if (result &&
                    (result.loadType === 'track' ||
                        result.loadType === 'playlist' ||
                        result.loadType === 'empty')) {
                    logger('debug', 'YouTube', `Successfully resolved URL with client: ${clientName}`);
                    return result;
                }
                const errorMessage = result?.data?.message ||
                    'Client returned empty or failed.';
                clientErrors.push({ client: clientName, message: errorMessage });
                logger('debug', 'YouTube', `Client ${clientName} returned empty or failed to resolve URL.`);
            }
            catch (e) {
                clientErrors.push({
                    client: clientName,
                    message: e.message
                });
                logger('warn', 'YouTube', `Client ${clientName} threw an exception during resolve: ${e.message}`);
            }
        }
        logger('error', 'YouTube', 'All clients failed to resolve the URL.');
        return {
            loadType: 'error',
            exception: {
                message: 'All clients failed to resolve the URL.',
                severity: 'fault',
                cause: 'All clients failed.',
                errors: clientErrors
            }
        };
    }
    /**
     * Enriches a basic track with "Holo" metadata by querying the Web client
     * player API. Falls back to the original track if enrichment fails.
     * @param vanillaTrack - Basic track object with `info` and optional `userData`.
     * @param options - Optional overrides for channel info and external link resolution.
     * @returns Promise resolving to the enriched track or the original if enrichment fails.
     */
    async resolveHoloTrack(vanillaTrack, options = {}) {
        try {
            const { info, userData } = vanillaTrack;
            const webClient = this.clients.Web;
            if (!webClient) {
                logger('warn', 'YouTube', 'Web client not available for Holo resolution');
                return vanillaTrack;
            }
            const videoId = info.identifier;
            const playerResult = await webClient._makePlayerRequest?.(videoId, this.ytContext, {}, this.cipherManager);
            const playerBody = playerResult?.body;
            if (!playerBody || playerBody.error)
                return vanillaTrack;
            const { buildHoloTrack } = await import('./common.js');
            const holoTrack = await buildHoloTrack(info, null, info.sourceName === 'ytmusic' ? 'ytmusic' : 'youtube', playerBody, {
                fetchChannelInfo: options.fetchChannelInfo ?? false,
                resolveExternalLinks: options.resolveExternalLinks ?? false,
                search: {}
            });
            if (holoTrack)
                holoTrack.userData = userData;
            return holoTrack;
        }
        catch (err) {
            logger('error', 'YouTube', `Failed to resolve Holo track: ${err.message}`);
            return vanillaTrack;
        }
    }
    /**
     * Rejects OAuth-only clients (TV family and AndroidVR_OAUTH) without a
     * configured refresh token, before they waste a resolve attempt and
     * fail confusingly.
     * Token-less metadata lookups go through oEmbed, not clients.
     *
     * @param clientName - Client to check.
     * @returns Skip message, or null when the client can be used.
     */
    rejectOAuthClientWithoutToken(clientName) {
        const client = this.clients[clientName];
        if (client?.requiresOAuth?.() && !client.oauth?.hasRefreshToken?.()) {
            const settingsKey = clientName === 'AndroidVR_OAUTH' ? clientName : 'TV';
            return (`Client ${clientName} requires a YouTube refresh token and none is ` +
                `configured (set sources.youtube.getOAuthToken to '${settingsKey}' to generate one in cluster mode ` +
                `or set clients.settings.${settingsKey}.refreshToken). Skipping.`);
        }
        return null;
    }
    /**
     * Resolves the playable stream URL for a decoded track.
     *
     * Checks the track cache first (unless `forceRefresh` is set), then
     * iterates through configured playback clients. Validates direct URLs
     * with a pre-flight range request and falls back to HLS when direct
     * URLs return 403. If all clients fail, attempts mirror-source fallback.
     *
     * @param decodedTrack - Track metadata to resolve.
     * @param itag - Optional specific format itag to request.
     * @param forceRefresh - When `true`, bypasses the track cache and forces a fresh URL fetch.
     * @returns Promise resolving to track URL data with stream info or an exception.
     */
    async getTrackUrl(track, itag, forceRefresh = false) {
        const cache = this.nodelink.trackCacheManager;
        const target = this.config.targetItag;
        const requested = itag ?? (typeof target === 'number' ? target : undefined);
        if (!cache?.supportsSharedUpdates ||
            this.config.proxies?.length ||
            this.nodelink.options.network?.routePlanner?.ipBlocks?.length ||
            this.nodelink.options.cluster?.streamTransport?.enabled ||
            track.uri?.includes('olak=true'))
            return this._resolveTrackUrl(track, requested, forceRefresh);
        const audioTrackId = track
            .audioTrackId;
        const key = 'playback:' +
            JSON.stringify([
                track.identifier,
                requested ?? 'auto',
                audioTrackId ?? null,
                this.config.clients.playback,
                this.config.allowItag ?? [],
                this.nodelink.options.playback.audio?.quality
            ]);
        return this._getPlaybackUrl(cache, key, track, requested, audioTrackId, forceRefresh);
    }
    /**
     * Renews a previously resolved YouTube playback URL after an upstream rejection
     * (such as HTTP 403/404/410 from passthrough or seekable-stream).
     *
     * Marks the failing client (recording 403s toward the cooldown threshold),
     * invalidates the rejected URL in shared cache, and rotates to a fresh URL
     * or client.
     */
    async renewTrackUrl(track, rejection) {
        const additionalData = rejection.additionalData;
        const client = typeof additionalData?.client === 'string'
            ? additionalData.client
            : undefined;
        const ref = additionalData?.youtubePlayback;
        if (rejection.status === 403 && client) {
            this._markFailingClient(track.identifier, client, {
                playbackKey: ref?.key,
                status: 403
            });
        }
        const target = this.config.targetItag;
        const requested = rejection.itag ??
            ref?.itag ??
            (typeof target === 'number' ? target : undefined);
        const cache = this.nodelink.trackCacheManager;
        const canUseSharedCache = !!cache?.supportsSharedUpdates &&
            (!!ref ||
                (!this.config.proxies?.length &&
                    !this.nodelink.options.network?.routePlanner?.ipBlocks?.length &&
                    !this.nodelink.options.cluster?.streamTransport?.enabled &&
                    !track.uri?.includes('olak=true')));
        if (!canUseSharedCache) {
            return this._resolveTrackUrl(track, requested, true, false);
        }
        const audioTrackId = ref?.audioTrackId ??
            track.audioTrackId;
        const key = ref?.key ??
            'playback:' +
                JSON.stringify([
                    track.identifier,
                    requested ?? 'auto',
                    audioTrackId ?? null,
                    this.config.clients.playback,
                    this.config.allowItag ?? [],
                    this.nodelink.options.playback.audio?.quality
                ]);
        return this._getPlaybackUrl(cache, key, track, requested, audioTrackId, true, ref ? { ref, url: rejection.url } : undefined);
    }
    async _getPlaybackUrl(cache, key, track, itag, audioTrackId, forceRefresh = false, rejected, signal) {
        signal?.throwIfAborted();
        const read = () => cache.get('youtube', key, { shared: true }) ?? {};
        const generation = rejected?.ref.generation ?? (forceRefresh ? read().generation : undefined);
        const rejectedHash = rejected ? urlFingerprint(rejected.url) : undefined;
        const needsRefresh = (row) => (forceRefresh || !!rejected) && row.generation === generation;
        const deadline = Date.now() + PLAYBACK_LEASE;
        let waitedFor;
        for (;;) {
            signal?.throwIfAborted();
            const current = read();
            const hit = playbackResult(current, key, itag, audioTrackId);
            if (hit && !needsRefresh(current)) {
                playbackEvents.publish({ state: 'hit' });
                return hit;
            }
            if (waitedFor && current.failedLease === waitedFor)
                throw new Error('YouTube URL resolution did not produce a usable URL');
            if ((current.leaseUntil ?? 0) > Date.now() &&
                (!rejectedHash ||
                    current.rejected === rejectedHash ||
                    current.generation !== generation)) {
                waitedFor = current.lease;
                if (Date.now() >= deadline)
                    throw new Error('YouTube URL resolution timed out');
                await delay(75, undefined, { signal });
                continue;
            }
            const lease = randomUUID();
            const claimed = changePlaybackRow(cache, key, (row) => {
                if (rejectedHash && generation)
                    rejectPlaybackRow(row, generation, rejectedHash);
                if ((hasPlayback(row) && !needsRefresh(row)) ||
                    (row.leaseUntil ?? 0) > Date.now()) {
                    waitedFor = row.lease;
                    return false;
                }
                if (row.value && !hasPlayback(row))
                    playbackEvents.publish({ state: 'expired' });
                row.lease = lease;
                row.leaseUntil = Date.now() + PLAYBACK_LEASE;
                return true;
            });
            if (!claimed) {
                if (Date.now() >= deadline)
                    throw new Error('YouTube URL resolution timed out');
                await delay(75, undefined, { signal });
                continue;
            }
            // The lease holder completes the resolution for the other workers even
            // if the player that started it stops waiting.
            const resolve = async () => {
                let result;
                try {
                    result = await this._resolveTrackUrl(track, itag, forceRefresh || !!rejected, !!rejected, key);
                }
                catch (error) {
                    changePlaybackRow(cache, key, (current) => {
                        if (current.lease !== lease)
                            return;
                        delete current.lease;
                        delete current.leaseUntil;
                        current.failedLease = lease;
                    });
                    throw error;
                }
                const value = this._playbackValue(result);
                const row = changePlaybackRow(cache, key, (current) => {
                    if (current.lease !== lease)
                        return current;
                    delete current.lease;
                    delete current.leaseUntil;
                    if (!value ||
                        (current.rejected === urlFingerprint(value.url) &&
                            (current.rejectedUntil ?? 0) > Date.now())) {
                        if (value || result.exception || rejected)
                            current.failedLease = lease;
                        return current;
                    }
                    const parsed = URL.parse(value.url);
                    const seconds = parsed?.searchParams.get('expire') ??
                        /\/expire\/(\d{10})(?:\/|$)/.exec(parsed?.pathname ?? '')?.[1];
                    const expiresAt = Math.min(Date.now() + PLAYBACK_TTL, seconds && /^\d{10}$/.test(seconds)
                        ? Number(seconds) * 1000 - 15_000
                        : Infinity);
                    if (expiresAt > Date.now()) {
                        current.value = value;
                        current.generation = lease;
                        current.expiresAt = expiresAt;
                    }
                    else
                        current.failedLease = lease;
                    return current;
                });
                const stored = playbackResult(row, key, itag, audioTrackId);
                if (stored && !needsRefresh(row))
                    return stored;
                if (value ||
                    (rejected && !result.exception && !result.url && !result.newTrack))
                    throw new Error('YouTube URL resolution did not produce a usable URL');
                return result;
            };
            return awaitPlayback(resolve(), signal);
        }
    }
    _playbackValue(result) {
        if (result.exception ||
            result.newTrack ||
            !result.url ||
            (result.protocol !== 'http' && result.protocol !== 'hls') ||
            typeof result.format !== 'string')
            return;
        const data = result.additionalData;
        if (data?.proxy)
            return;
        return {
            url: result.url,
            protocol: result.protocol,
            format: result.format,
            itag: result.itag,
            isLive: typeof result.isLive === 'boolean' ? result.isLive : undefined,
            contentLength: data?.contentLength ?? undefined,
            dashUrl: data?.dashUrl,
            client: data?.client
        };
    }
    async _resolveTrackUrl(decodedTrack, itag, forceRefresh = false, sameRecording = false, playbackKey) {
        if (!sameRecording && decodedTrack.uri?.includes('olak=true')) {
            logger('debug', 'YouTube', `Resolving mirrored audio track for official album: ${decodedTrack.identifier}`);
            let searchTitle = decodedTrack.title;
            let searchAuthor = decodedTrack.author;
            if (searchTitle.includes(' - ')) {
                const parts = searchTitle.split(' - ');
                if (parts[0] && parts.length > 1) {
                    searchAuthor = parts[0].trim();
                    searchTitle = parts.slice(1).join(' - ').trim();
                }
            }
            const query = `${searchAuthor} ${searchTitle}`;
            const searchTrack = {
                ...decodedTrack,
                title: searchTitle,
                author: searchAuthor
            };
            try {
                const res = await this.search(query, 'ytmsearch');
                if (res.loadType === 'search' && res.data.length) {
                    const best = getBestMatch(res.data, searchTrack);
                    if (best) {
                        const urlData = await this.getTrackUrl(best.info, itag, forceRefresh);
                        return {
                            newTrack: { info: best.info },
                            url: urlData.url,
                            protocol: urlData.protocol,
                            format: typeof urlData.format === 'string' ? urlData.format : undefined,
                            additionalData: urlData.additionalData,
                            exception: urlData.exception
                        };
                    }
                }
            }
            catch (e) {
                logger('warn', 'YouTube', `Failed to mirror OLAK track ${decodedTrack.identifier}: ${e.message}`);
            }
        }
        let clientList = [...this.config.clients.playback];
        if (!clientList.length)
            clientList = ['Web'];
        const clientErrors = [];
        const playabilityErrors = [];
        let hlsFallback;
        const failingClients = this._getFailingClients(decodedTrack.identifier, playbackKey);
        const allClientsFailing = clientList.length > 0 &&
            clientList.every((clientName) => failingClients.has(clientName));
        if (allClientsFailing) {
            logger('debug', 'YouTube', `All configured clients were marked failing for track ${decodedTrack.identifier}; retrying full client list.`);
        }
        for (const clientName of clientList) {
            if (!allClientsFailing && failingClients.has(clientName)) {
                logger('debug', 'YouTube', `Skipping known failing client ${clientName} for track ${decodedTrack.identifier}`);
                continue;
            }
            const client = this.clients[clientName];
            if (!client)
                continue;
            const oauthRejection = this.rejectOAuthClientWithoutToken(clientName);
            if (oauthRejection) {
                clientErrors.push({ client: clientName, message: oauthRejection });
                logger('debug', 'YouTube', oauthRejection);
                continue;
            }
            try {
                logger('debug', 'YouTube', `Attempting to get track URL for ${decodedTrack.title} with client: ${clientName}`);
                const proxyToUse = this.getProxy(true);
                const proxyStartTime = Date.now();
                const urlData = await client.getTrackUrl(decodedTrack, this.ytContext, this.cipherManager, itag, proxyToUse);
                const proxyLatency = Date.now() - proxyStartTime;
                /* INFO: A direct DASH request must never bypass a configured route. */
                const dashUrl = proxyToUse ||
                    this.nodelink.options.network?.routePlanner?.ipBlocks?.length
                    ? undefined
                    : urlData.dashUrl;
                if (urlData.exception) {
                    const premiereReason = urlData.exception.cause === 'UpstreamPlayability'
                        ? urlData.exception.message.match(/Premieres?\s+in\s+[^,.)]+/i)?.[0]
                        : undefined;
                    if (premiereReason) {
                        if (hlsFallback)
                            return hlsFallback;
                        const message = `YouTube track is not currently playable: ${premiereReason}.`;
                        logger('info', 'YouTube', message);
                        return {
                            loadType: 'error',
                            exception: {
                                message,
                                severity: 'common',
                                cause: 'UpstreamPlayability'
                            }
                        };
                    }
                    if (urlData.exception.cause === 'UpstreamPlayability') {
                        playabilityErrors.push({
                            client: clientName,
                            message: urlData.exception.message
                        });
                    }
                    const isNoStream = urlData.exception.cause === 'UpstreamNoStream';
                    const isNotFound = urlData.exception.status === 404;
                    if (isNoStream || isNotFound) {
                        this._markFailingClient(decodedTrack.identifier, clientName, {
                            playbackKey,
                            status: urlData.exception.status
                        });
                    }
                    this.reportProxyStatus(proxyToUse, false, urlData.exception.status || 500, proxyLatency);
                    clientErrors.push({
                        client: clientName,
                        message: urlData.exception.message
                    });
                    logger('debug', 'YouTube', `Client ${clientName} failed: ${urlData.exception.message}`);
                    continue;
                }
                if (itag && (urlData.itag !== itag || !urlData.url))
                    continue;
                if (urlData.protocol === 'sabr') {
                    this.reportProxyStatus(proxyToUse, true, 200, proxyLatency);
                    const bestAudio = urlData.formats
                        ?.filter((f) => f.mimeType?.includes('audio'))
                        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
                    if (bestAudio) {
                        urlData.format = bestAudio.mimeType?.includes('webm')
                            ? 'webm/opus'
                            : 'm4a';
                    }
                    if (urlData.additionalData) {
                        ;
                        urlData.additionalData.client =
                            clientName;
                    }
                    else {
                        urlData.additionalData = { client: clientName };
                    }
                    return urlData;
                }
                if (urlData.url) {
                    const check = await http1makeRequest(urlData.url, {
                        method: 'GET',
                        headers: { Range: 'bytes=0-0' },
                        streamOnly: true,
                        proxy: proxyToUse
                    });
                    if (check.stream)
                        check.stream.destroy();
                    this.reportProxyStatus(proxyToUse, !check.error &&
                        (check.statusCode === 200 || check.statusCode === 206), check.statusCode || 0, Date.now() - proxyStartTime);
                    if (!check.error &&
                        (check.statusCode === 200 || check.statusCode === 206)) {
                        let contentLength = null;
                        const headers = check.headers;
                        if (headers?.['content-range']) {
                            const match = headers['content-range']?.match(/\/(\d+)/);
                            if (match)
                                contentLength = Number.parseInt(match[1] ?? '0', 10);
                        }
                        if (!contentLength && headers?.['content-length']) {
                            contentLength = Number.parseInt(headers['content-length'], 10);
                        }
                        logger('debug', 'YouTube', `URL pre-flight check successful for client ${clientName}.`);
                        const result = {
                            ...urlData,
                            additionalData: {
                                contentLength,
                                proxy: proxyToUse,
                                itag: urlData.itag,
                                formats: urlData.formats,
                                client: clientName
                            }
                        };
                        return result;
                    }
                    const errorMessage = `URL pre-flight failed. Status: ${check.statusCode}, Error: ${check.error}`;
                    clientErrors.push({
                        client: clientName,
                        message: `Direct URL: ${errorMessage}`
                    });
                    logger('warn', 'YouTube', `Client ${clientName}: ${errorMessage}`);
                    if (!itag &&
                        !hlsFallback &&
                        check.statusCode === 403 &&
                        urlData.hlsUrl) {
                        logger('warn', 'YouTube', `Direct URL 403, attempting HLS fallback for client ${clientName}.`);
                        const hlsCheck = await http1makeRequest(urlData.hlsUrl, {
                            method: 'GET',
                            headers: { Range: 'bytes=0-0' },
                            streamOnly: true,
                            proxy: proxyToUse
                        });
                        if (hlsCheck.stream)
                            hlsCheck.stream.destroy();
                        this.reportProxyStatus(proxyToUse, !hlsCheck.error &&
                            (hlsCheck.statusCode === 200 || hlsCheck.statusCode === 206), hlsCheck.statusCode || 0, Date.now() - proxyStartTime);
                        if (!hlsCheck.error &&
                            (hlsCheck.statusCode === 200 || hlsCheck.statusCode === 206)) {
                            logger('debug', 'YouTube', `HLS manifest reachable for client ${clientName}.`);
                            const result = {
                                url: urlData.hlsUrl,
                                protocol: 'hls',
                                format: 'mpegts',
                                additionalData: {
                                    dashUrl,
                                    client: clientName,
                                    proxy: proxyToUse
                                }
                            };
                            if (decodedTrack.isStream || urlData.isLive)
                                return result;
                            /*
                              INFO: A manifest can load while every segment returns 403.
                                Prefer a working direct URL from another client for VOD.
                            */
                            hlsFallback = result;
                            continue;
                        }
                        const hlsError = `HLS fallback failed. Status: ${hlsCheck.statusCode}, Error: ${hlsCheck.error}`;
                        clientErrors.push({ client: clientName, message: hlsError });
                        logger('warn', 'YouTube', `Client ${clientName}: ${hlsError}`);
                    }
                }
                else if (!itag && !hlsFallback && urlData.hlsUrl) {
                    const hlsCheck = await http1makeRequest(urlData.hlsUrl, {
                        method: 'GET',
                        headers: { Range: 'bytes=0-0' },
                        streamOnly: true,
                        proxy: proxyToUse
                    });
                    if (hlsCheck.stream)
                        hlsCheck.stream.destroy();
                    this.reportProxyStatus(proxyToUse, !hlsCheck.error &&
                        (hlsCheck.statusCode === 200 || hlsCheck.statusCode === 206), hlsCheck.statusCode || 0, Date.now() - proxyStartTime);
                    if (!hlsCheck.error &&
                        (hlsCheck.statusCode === 200 || hlsCheck.statusCode === 206)) {
                        logger('debug', 'YouTube', `HLS-only check successful for client ${clientName}.`);
                        const result = {
                            url: urlData.hlsUrl,
                            protocol: 'hls',
                            format: 'mpegts',
                            additionalData: {
                                dashUrl,
                                client: clientName,
                                proxy: proxyToUse
                            }
                        };
                        return result;
                    }
                    const hlsError = `HLS-only check failed. Status: ${hlsCheck.statusCode}, Error: ${hlsCheck.error}`;
                    clientErrors.push({ client: clientName, message: hlsError });
                    logger('warn', 'YouTube', `Client ${clientName}: ${hlsError}`);
                }
            }
            catch (e) {
                clientErrors.push({
                    client: clientName,
                    message: e.message
                });
                logger('warn', 'YouTube', `Client ${clientName} threw an exception in getTrackUrl: ${e.message}`);
            }
        }
        if (hlsFallback)
            return hlsFallback;
        if (!sameRecording &&
            decodedTrack.audioTrackId) {
            logger('warn', 'YouTube', `Requested audio track "${decodedTrack.audioTrackId}" not found on any client. Falling back to default audio.`);
            const fallbackTrack = { ...decodedTrack };
            delete fallbackTrack.audioTrackId;
            return this._resolveTrackUrl(fallbackTrack, itag, forceRefresh);
        }
        const mirrored = !sameRecording &&
            !itag &&
            (await this._tryMirrorSourceTrackUrl(decodedTrack, itag, forceRefresh));
        if (mirrored)
            return mirrored;
        if (playabilityErrors.length > 0) {
            const upstreamMessage = playabilityErrors[0]?.message ?? '';
            const reason = upstreamMessage.match(/reason=([^,)]+)/i)?.[1]?.trim();
            const status = upstreamMessage.match(/status=([^,)]+)/i)?.[1]?.trim();
            const detail = reason || status;
            const message = detail
                ? `YouTube track is not currently playable: ${detail}.`
                : 'YouTube track is not currently playable.';
            logger('info', 'YouTube', message);
            return {
                loadType: 'error',
                exception: {
                    message,
                    severity: 'common',
                    cause: 'UpstreamPlayability'
                }
            };
        }
        logger('error', 'YouTube', 'Failed to get a working track URL from any configured client.');
        return {
            loadType: 'error',
            exception: {
                message: 'Failed to get a working track URL from any client.',
                severity: 'fault',
                cause: 'All clients failed.'
            }
        };
    }
    /**
     * Attempts to resolve a track URL via alternative enabled sources when all
     * YouTube clients fail. Uses a debounce set to prevent infinite recursion.
     * @param decodedTrack - Track metadata to mirror.
     * @param itag - Optional specific format itag to request from the mirror source.
     * @param forceRefresh - Whether to bypass caches in the mirror source.
     * @returns Promise resolving to a track URL data with a `newTrack` redirect, or `null` on failure.
     */
    async _tryMirrorSourceTrackUrl(decodedTrack, itag, forceRefresh = false) {
        const key = `${decodedTrack?.identifier || ''}:${decodedTrack?.title || ''}:${decodedTrack?.author || ''}`;
        if (this.mirrorFallbackInFlight.has(key))
            return null;
        const blockedFallbackSources = new Set([
            'amazonmusic',
            'anghami',
            'applemusic',
            'eternalbox',
            'flowery',
            'genius',
            'google-tts',
            'http',
            'instagram',
            'kwai',
            'lastfm',
            'lazypytts',
            'letrasmus',
            'local',
            'pandora',
            'pinterest',
            'pipertts',
            'reddit',
            'rss',
            'shazam',
            'songlink',
            'spotify',
            'telegram',
            'twitch',
            'tumblr',
            'twitter',
            'vimeo'
        ]);
        const configuredFallbackSources = Array.isArray(this.config?.fallbackSources)
            ? this.config.fallbackSources
            : [];
        const opts = this.nodelink.options;
        const searchConfig = opts.search;
        const defaultSources = Array.isArray(searchConfig?.defaultSource)
            ? searchConfig.defaultSource
            : [searchConfig?.defaultSource];
        const fallbackOrder = [
            ...configuredFallbackSources,
            ...defaultSources,
            'soundcloud',
            'tidal',
            'deezer',
            'jiosaavn',
            'qobuz',
            'gaana',
            'vkmusic',
            'yandexmusic',
            'audiomack',
            'bandcamp',
            'audius',
            'mixcloud',
            'bilibili',
            'bluesky',
            'nicovideo'
        ].filter((name, index, arr) => {
            const source = this.nodelink.sources?.getSource(name);
            const sourcesConfig = (opts.sources ?? {});
            return (typeof name === 'string' &&
                name.length > 0 &&
                arr.indexOf(name) === index &&
                !['youtube', 'ytmusic'].includes(name) &&
                !blockedFallbackSources.has(name) &&
                sourcesConfig[name]?.enabled &&
                (name !== 'tidal' ||
                    sourcesConfig.tidal?.hifiApis?.some((api) => /^https?:\/\//i.test(api))) &&
                (source
                    ? !!source.search && !!source.getTrackUrl
                    : this.nodelink.sources?.hasSource?.(name)));
        });
        if (fallbackOrder.length === 0)
            return null;
        const query = `${decodedTrack?.title || ''} ${decodedTrack?.author || ''}`.trim();
        if (!query)
            return null;
        this.mirrorFallbackInFlight.add(key);
        try {
            for (const fallbackSource of fallbackOrder) {
                try {
                    const search = await this.nodelink.sources?.search(fallbackSource, query);
                    if (search?.loadType !== 'search' ||
                        !Array.isArray(search.data) ||
                        search.data.length === 0) {
                        continue;
                    }
                    const candidates = [...search.data];
                    const maxCandidates = Math.min(candidates.length, 5);
                    let attemptedCandidates = 0;
                    while (attemptedCandidates < maxCandidates) {
                        const bestMatch = getBestMatch(candidates, decodedTrack, {
                            minScore: 300
                        });
                        const bestInfo = bestMatch?.info;
                        if (!bestMatch ||
                            !bestInfo ||
                            ['youtube', 'ytmusic'].includes(bestInfo.sourceName)) {
                            break;
                        }
                        const candidateIndex = candidates.indexOf(bestMatch);
                        if (candidateIndex >= 0)
                            candidates.splice(candidateIndex, 1);
                        attemptedCandidates++;
                        try {
                            const stream = await this.nodelink.sources?.getTrackUrl(bestInfo, itag ?? undefined, forceRefresh);
                            if (!stream?.exception) {
                                logger('warn', 'YouTube', `Fallback source succeeded via ${bestInfo.sourceName} for "${bestInfo.title}".`);
                                return {
                                    ...stream,
                                    newTrack: bestMatch
                                };
                            }
                            logger('debug', 'YouTube', `Mirror candidate ${bestInfo.sourceName}:${bestInfo.identifier} was not playable: ${stream?.exception?.message || 'no stream URL returned'}`);
                        }
                        catch (error) {
                            logger('debug', 'YouTube', `Mirror candidate ${bestInfo.sourceName}:${bestInfo.identifier} failed: ${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }
                catch (e) {
                    logger('debug', 'YouTube', `Fallback source ${fallbackSource} failed: ${e.message}`);
                }
            }
        }
        finally {
            this.mirrorFallbackInFlight.delete(key);
        }
        return null;
    }
    /**
     * Opens a readable audio stream for the given track.
     *
     * Dispatches to the appropriate protocol handler:
     * - `sabr` – SABR streaming with automatic stall recovery.
     * - `hls` – HLS manifest with n-token decryption.
     * - Direct HTTP – range-request streaming when content length is known,
     *   otherwise a simple single-stream download.
     *
     * @param decodedTrack - Track metadata.
     * @param url - Resolved playback URL (direct or manifest).
     * @param protocol - Streaming protocol identifier (`'sabr'`, `'hls'`, `'http'`, `'https'`).
     * @param additionalData - Protocol-specific metadata from {@link TrackUrlAdditionalData}.
     * @returns Promise resolving to a {@link StreamResult} with the readable stream or an exception.
     */
    _pruneExpiredFailingClients() {
        const now = Date.now();
        for (const [trackId, clients] of this.failingClientsByTrack) {
            for (const [clientName, expiresAt] of clients) {
                if (expiresAt <= now)
                    clients.delete(clientName);
            }
            if (clients.size === 0)
                this.failingClientsByTrack.delete(trackId);
        }
        for (const [clientName, state] of this.clientCooldowns) {
            if (state.cooldownUntil <= now &&
                now - state.windowStart > CLIENT_COOLDOWN_WINDOW_MS) {
                this.clientCooldowns.delete(clientName);
            }
        }
    }
    _recordClient403(clientName, now) {
        const current = this.clientCooldowns.get(clientName);
        let state;
        if (!current || now - current.windowStart > CLIENT_COOLDOWN_WINDOW_MS) {
            state = { failures: 1, windowStart: now, cooldownUntil: 0 };
        }
        else {
            state = current;
            state.failures++;
        }
        if (state.failures >= CLIENT_COOLDOWN_THRESHOLD) {
            state.cooldownUntil = now + CLIENT_COOLDOWN_MS;
            state.failures = 0;
            state.windowStart = now;
            const cache = this.nodelink.trackCacheManager;
            if (cache?.supportsSharedUpdates) {
                cache.updateShared('youtube', CLIENT_COOLDOWN_CACHE_KEY, {}, (row) => {
                    for (const [name, expiresAt] of Object.entries(row)) {
                        if (expiresAt <= now)
                            delete row[name];
                    }
                    row[clientName] = state.cooldownUntil;
                }, (row) => Math.max(0, ...Object.values(row)));
            }
            logger('warn', 'YouTube', `Client ${clientName} entered ${CLIENT_COOLDOWN_MS / 1000}s cooldown after repeated HTTP 403 responses.`);
        }
        this.clientCooldowns.set(clientName, state);
    }
    _getCoolingDownClients(now) {
        const cooling = new Set();
        for (const [clientName, state] of this.clientCooldowns) {
            if (state.cooldownUntil > now)
                cooling.add(clientName);
        }
        const cache = this.nodelink.trackCacheManager;
        if (cache) {
            const shared = cache.get('youtube', CLIENT_COOLDOWN_CACHE_KEY, { shared: true });
            for (const [clientName, expiresAt] of Object.entries(shared ?? {})) {
                if (expiresAt > now)
                    cooling.add(clientName);
            }
        }
        return cooling;
    }
    _markFailingClient(trackId, clientName, options) {
        if (!trackId || !clientName)
            return;
        const now = Date.now();
        const expiresAt = now + FAILING_CLIENT_TTL;
        let local = this.failingClientsByTrack.get(trackId);
        if (local) {
            this.failingClientsByTrack.delete(trackId);
        }
        else {
            local = new Map();
        }
        local.set(clientName, expiresAt);
        this.failingClientsByTrack.set(trackId, local);
        if (this.failingClientsByTrack.size > MAX_FAILING_CLIENT_TRACKS) {
            const oldestKey = this.failingClientsByTrack.keys().next().value;
            if (oldestKey !== undefined) {
                this.failingClientsByTrack.delete(oldestKey);
            }
        }
        if (options?.status === 403) {
            this._recordClient403(clientName, now);
        }
        const cache = this.nodelink.trackCacheManager;
        if (!options?.playbackKey || !cache?.supportsSharedUpdates)
            return;
        changePlaybackRow(cache, options.playbackKey, (row) => {
            const next = {};
            for (const [name, exp] of Object.entries(row.failedClients ?? {})) {
                if (exp > now)
                    next[name] = exp;
            }
            next[clientName] = expiresAt;
            row.failedClients = next;
        });
    }
    _getFailingClients(trackId, playbackKey) {
        const now = Date.now();
        const merged = this._getCoolingDownClients(now);
        const local = this.failingClientsByTrack.get(trackId);
        if (local) {
            for (const [name, expiresAt] of local) {
                if (expiresAt > now)
                    merged.add(name);
                else
                    local.delete(name);
            }
            if (local.size === 0)
                this.failingClientsByTrack.delete(trackId);
        }
        const cache = this.nodelink.trackCacheManager;
        if (playbackKey && cache) {
            const row = cache.get('youtube', playbackKey, {
                shared: true
            });
            for (const [name, expiresAt] of Object.entries(row?.failedClients ?? {})) {
                if (expiresAt > now)
                    merged.add(name);
            }
        }
        return merged;
    }
    async _openCachedPlayback(track, url, protocol, data, ref) {
        const { signal } = data;
        const cache = this.nodelink.trackCacheManager;
        let activeRef = ref;
        let activeClient = typeof data.client === 'string' ? data.client : undefined;
        const renewPlaybackUrl = async ({ failedUrl, itag, failedClient, status }) => {
            const clientToMark = failedClient ?? activeClient;
            if (status === 403 && clientToMark) {
                this._markFailingClient(track.identifier, clientToMark, {
                    playbackKey: activeRef.key,
                    status
                });
            }
            const replacement = !cache?.supportsSharedUpdates
                ? await this.getTrackUrl(track, itag, true)
                : await this._getPlaybackUrl(cache, activeRef.key, track, itag ?? activeRef.itag, activeRef.audioTrackId, true, { ref: activeRef, url: failedUrl }, signal);
            const next = replacement?.additionalData;
            if (next?.youtubePlayback) {
                activeRef = next.youtubePlayback;
            }
            if (typeof next?.client === 'string') {
                activeClient = next.client;
            }
            return replacement ?? null;
        };
        const open = async (link, options) => {
            signal?.throwIfAborted();
            const used = options.youtubePlayback;
            if (used)
                activeRef = used;
            if (typeof options.client === 'string')
                activeClient = options.client;
            const result = await awaitPlayback(this.loadStream(track, link, protocol, {
                ...options,
                youtubePlayback: undefined,
                fixedUrl: true,
                renewPlaybackUrl
            }), signal, (late) => late.stream?.destroy());
            const stream = result.stream;
            if (!stream) {
                const failure = new Error(result.exception?.message ?? 'YouTube stream unavailable');
                throw rejectionFrom(failure) ?? failure;
            }
            try {
                await awaitPlayback(new Promise((resolve, reject) => {
                    const finish = (error) => {
                        stream.off('readable', readable);
                        stream.off('end', closed);
                        stream.off('error', finish);
                        stream.off('close', closed);
                        if (error)
                            reject(error);
                        else
                            resolve();
                    };
                    const readable = () => {
                        if (stream.readableLength)
                            finish();
                        else if (stream.readableEnded)
                            closed();
                        /* INFO: Empty EOF needs a read to deliver end in paused mode. */ else
                            stream.read(0);
                    };
                    const closed = () => finish(stream.errored ??
                        new Error('YouTube stream closed before audio'));
                    stream.on('readable', readable);
                    stream.once('end', closed);
                    stream.once('error', finish);
                    stream.once('close', closed);
                    if (stream.destroyed)
                        closed();
                    else
                        readable();
                }), signal);
                signal?.throwIfAborted();
                if (signal) {
                    const abort = () => stream.destroy();
                    signal.addEventListener('abort', abort, { once: true });
                    stream.once('close', () => signal.removeEventListener('abort', abort));
                }
                stream.once('error', (error) => {
                    const rejection = rejectionFrom(error);
                    if (!rejection || signal?.aborted)
                        return;
                    if (rejection.status === 403 && activeClient) {
                        this._markFailingClient(track.identifier, activeClient, {
                            playbackKey: activeRef.key,
                            status: rejection.status
                        });
                    }
                    if (!cache || !activeRef)
                        return;
                    try {
                        changePlaybackRow(cache, activeRef.key, (row) => rejectPlaybackRow(row, activeRef.generation, urlFingerprint(link)));
                    }
                    catch {
                        playbackEvents.publish({ state: 'refresh_failed' });
                    }
                });
                playbackEvents.publish({ state: 'opened' });
                return result;
            }
            catch (error) {
                stream.destroy();
                throw rejectionFrom(error) ?? error;
            }
        };
        try {
            signal?.throwIfAborted();
            try {
                if (ref.expiresAt <= Date.now()) {
                    playbackEvents.publish({ state: 'expired' });
                    throw new RejectedPlaybackUrl('YouTube media URL expired');
                }
                return await open(url, data);
            }
            catch (error) {
                signal?.throwIfAborted();
                if (!(error instanceof RejectedPlaybackUrl))
                    throw error;
                if (error.status === 403 && activeClient) {
                    this._markFailingClient(track.identifier, activeClient, {
                        playbackKey: activeRef.key,
                        status: error.status
                    });
                }
            }
            if (!cache?.supportsSharedUpdates)
                throw new Error('Shared track cache is unavailable');
            try {
                const replacement = await this._getPlaybackUrl(cache, ref.key, track, ref.itag, ref.audioTrackId, true, { ref, url }, signal);
                const next = replacement.additionalData;
                const requiresSameFormat = (data.startTime ?? 0) > 0;
                if (!replacement.url ||
                    replacement.url === url ||
                    !next?.youtubePlayback ||
                    replacement.protocol !== protocol ||
                    (requiresSameFormat &&
                        (replacement.format !== ref.format ||
                            replacement.itag !== data.itag)))
                    throw new Error('YouTube URL renewal did not find a usable URL');
                try {
                    const opened = await open(replacement.url, { ...data, ...next });
                    if (replacement.format && !opened.type) {
                        opened.type = replacement.format;
                    }
                    return opened;
                }
                catch (error) {
                    if (error instanceof RejectedPlaybackUrl && !signal?.aborted) {
                        const generation = next.youtubePlayback.generation;
                        const fingerprint = urlFingerprint(replacement.url);
                        changePlaybackRow(cache, ref.key, (row) => rejectPlaybackRow(row, generation, fingerprint));
                    }
                    throw error;
                }
            }
            catch (error) {
                if (!signal?.aborted)
                    playbackEvents.publish({ state: 'refresh_failed' });
                throw error;
            }
        }
        catch (error) {
            if (!signal?.aborted) {
                logger('debug', 'YouTube', `YouTube cached playback failed for "${track.title}": ${error instanceof Error ? error.message : String(error)}`);
            }
            return {
                exception: {
                    message: signal?.aborted
                        ? 'YouTube playback cancelled'
                        : 'YouTube media could not be opened',
                    severity: 'fault',
                    cause: 'Upstream'
                }
            };
        }
    }
    async loadStream(decodedTrack, url, protocol, additionalData) {
        if (additionalData?.youtubePlayback) {
            return this._openCachedPlayback(decodedTrack, url, protocol, additionalData, additionalData.youtubePlayback);
        }
        logger('debug', 'YouTube', `Loading stream for "${decodedTrack.title}" with protocol ${protocol}`);
        const cancelSignal = { aborted: false };
        const streamKey = additionalData?.streamKey || Symbol('streamKey');
        this.activeStreams.set(streamKey, cancelSignal);
        try {
            if (protocol === 'sabr') {
                return await this._loadSabrStream(decodedTrack, additionalData ?? {}, cancelSignal, streamKey);
            }
            if (protocol === 'hls') {
                const result = await this._openManifest(url, decodedTrack, additionalData);
                const { stream } = result;
                cancelSignal.cancel = () => stream.destroy();
                stream.once('close', () => {
                    cancelSignal.aborted = true;
                    if (this.activeStreams.get(streamKey) === cancelSignal) {
                        this.activeStreams.delete(streamKey);
                    }
                });
                if (cancelSignal.aborted) {
                    stream.destroy();
                }
                return result;
            }
            if (!url)
                throw new Error('No direct URL');
            if (additionalData?.itag === 18) {
                const proxy = (additionalData.proxy || this.getProxy());
                const seekMs = additionalData.startTime ?? 0;
                const { openMp4HttpAudio } = await import('../../playback/processing/streamProcessor.js');
                const audio = await openMp4HttpAudio(url, proxy, seekMs / 1000, additionalData.fixedUrl
                    ? undefined
                    : async () => {
                        if (cancelSignal.aborted)
                            throw new Error('YouTube MP4 playback cancelled');
                        const replacement = await this.getTrackUrl(decodedTrack, 18, true);
                        if (replacement.exception ||
                            !replacement.url ||
                            replacement.itag !== 18) {
                            throw new Error('No matching itag 18 URL for MP4 recovery');
                        }
                        return {
                            url: replacement.url,
                            proxy: (replacement.additionalData?.proxy ||
                                this.getProxy())
                        };
                    }, this.nodelink.options.playback?.audio?.resamplingQuality || 'fastest', additionalData.signal, false);
                if (audio) {
                    if (cancelSignal.aborted) {
                        audio.stream.destroy();
                        throw new Error('YouTube MP4 playback cancelled');
                    }
                    audio.stream.once('close', () => {
                        cancelSignal.aborted = true;
                        this.activeStreams.delete(streamKey);
                    });
                    return audio;
                }
                if (seekMs > 0)
                    throw new Error('MP4 seek requires an HTTP Range source');
                if (additionalData.fixedUrl)
                    return await this._loadDirectStream(url, decodedTrack, cancelSignal, streamKey, additionalData);
            }
            let contentLength = additionalData?.contentLength ?? null;
            if (!additionalData?.fixedUrl && !contentLength) {
                const testResponse = await http1makeRequest(url, {
                    method: 'HEAD',
                    timeout: 5000
                });
                const headers = testResponse.headers;
                if (headers?.['content-length']) {
                    contentLength = Number.parseInt(headers['content-length'] ?? '0', 10);
                }
                if (testResponse.statusCode === 403) {
                    throw new Error('URL returned 403 Forbidden');
                }
                if (!contentLength) {
                    const rangeResponse = await http1makeRequest(url, {
                        method: 'GET',
                        headers: { Range: 'bytes=0-0' },
                        streamOnly: true,
                        proxy: this.getProxy()
                    });
                    if (rangeResponse.stream)
                        rangeResponse.stream.destroy();
                    const rangeHeaders = rangeResponse.headers;
                    if (rangeHeaders?.['content-range']) {
                        const match = rangeHeaders['content-range']?.match(/\/(\d+)/);
                        if (match)
                            contentLength = Number.parseInt(match[1] ?? '0', 10);
                    }
                }
            }
            if (contentLength && contentLength > 0) {
                logger('debug', 'YouTube', `Using Chunked HTTP buffering for ${decodedTrack.title} (${Math.round(contentLength / 1024 / 1024)}MB)`);
                return this._streamChunkedHttp(url, contentLength, decodedTrack, cancelSignal, streamKey, additionalData);
            }
            if (additionalData?.fixedUrl && (additionalData.startTime ?? 0) > 0)
                throw new Error('YouTube seek requires a known range source');
            return await this._loadDirectStream(url, decodedTrack, cancelSignal, streamKey, additionalData);
        }
        catch (e) {
            this.activeStreams.delete(streamKey);
            if (additionalData?.fixedUrl) {
                const error = rejectionFrom(e) ?? e;
                throw error;
            }
            logger('error', 'YouTube', `Error loading stream for ${decodedTrack.identifier}: ${e.message}`);
            return {
                exception: {
                    message: e.message,
                    severity: 'fault',
                    cause: 'Upstream'
                }
            };
        }
    }
    /**
     * Creates a SABR streaming session with automatic stall recovery.
     *
     * Initializes a {@link SabrStream} instance with the track's session data,
     * pipes audio chunks through a PassThrough stream, and sets up a stall
     * recovery handler that refreshes the session on failure.
     *
     * @param decodedTrack - Track metadata for stall recovery URL refresh.
     * @param additionalData - SABR session data (tokens, config, formats).
     * @param _cancelSignal - Shared cancel token (unused; stream owns cancellation via destroy).
     * @param streamKey - Unique key for tracking this stream in the active streams map.
     * @returns Promise resolving to a {@link StreamResult} with the PassThrough stream and media type.
     */
    async _loadSabrStream(decodedTrack, additionalData, _cancelSignal, streamKey) {
        const sabrConfig = {
            videoId: decodedTrack.identifier,
            accessToken: additionalData.accessToken,
            visitorData: additionalData.visitorData,
            serverAbrStreamingUrl: additionalData.serverAbrStreamingUrl,
            videoPlaybackUstreamerConfig: additionalData.videoPlaybackUstreamerConfig,
            poToken: additionalData.poToken,
            clientInfo: additionalData.clientInfo,
            formats: additionalData.formats,
            startTime: additionalData.startTime ?? 0,
            positionCallback: additionalData.positionCallback,
            playbackPaused: additionalData.playbackPaused,
            previousSession: additionalData.previousSession
        };
        const sabr = new SabrStream(sabrConfig);
        const stream = new PassThrough();
        const guildIdForStream = additionalData.guildId;
        this.activeSabrStreams.set(streamKey, {
            guildId: guildIdForStream,
            sabr: sabr,
            stream
        });
        let readyResolved = false;
        let readyResolve;
        let readyReject;
        const ready = new Promise((resolve, reject) => {
            readyResolve = resolve;
            readyReject = reject;
        });
        let isRecovering = false;
        sabr.once('mediaProgress', () => {
            if (readyResolved)
                return;
            readyResolved = true;
            readyResolve();
        });
        sabr.on('data', (chunk) => {
            if (!stream.write(chunk)) {
                sabr.pause();
            }
        });
        const onSabrDrain = () => sabr.resume();
        stream.on('drain', onSabrDrain);
        sabr.on('end', () => {
            if (!readyResolved) {
                readyResolved = true;
                readyReject(new Error('SABR stream ended before data'));
            }
            stream.end();
        });
        sabr.on('finishBuffering', () => stream.emit('finishBuffering'));
        sabr.on('stall', async (reason = 'starvation', recoveryGeneration) => {
            if (isRecovering ||
                stream.destroyed ||
                sabr.destroyed ||
                _cancelSignal.aborted)
                return;
            isRecovering = true;
            const generation = recoveryGeneration ?? sabr.getMediaProgressGeneration();
            try {
                logger('warn', 'YouTube', `SABR ${reason} recovery requested for ${decodedTrack.title}. Refreshing session...`);
                const newUrlData = await this.getTrackUrl(decodedTrack, null, true);
                if (newUrlData?.protocol !== 'sabr') {
                    throw new Error('No SABR session available for recovery');
                }
                if (!sabr.canCommitRecovery(generation)) {
                    logger('debug', 'YouTube', `Discarding stale SABR replacement for ${decodedTrack.title}; media advanced during recovery.`);
                    sabr.cancelRecovery();
                    return;
                }
                const ad = (newUrlData.additionalData || {});
                sabr.clearBuffers();
                sabr.updateSession({
                    serverAbrStreamingUrl: ad.serverAbrStreamingUrl || newUrlData.url,
                    videoPlaybackUstreamerConfig: ad.videoPlaybackUstreamerConfig,
                    poToken: ad.poToken,
                    visitorData: ad.visitorData,
                    clientInfo: ad.clientInfo,
                    formats: ad.formats,
                    userAgent: ad.userAgent,
                    playbackCookie: ad.playbackCookie
                });
            }
            catch (err) {
                logger('warn', 'YouTube', `SABR recovery failed: ${err.message}`);
                if (!readyResolved) {
                    readyResolved = true;
                    readyReject(err);
                    if (!stream.destroyed)
                        stream.destroy();
                }
                else if (!stream.destroyed) {
                    stream.destroy(err);
                }
            }
            finally {
                isRecovering = false;
            }
        });
        sabr.on('error', async (err) => {
            logger('error', 'YouTube', `SABR stream error: ${err.message}`);
            if (!readyResolved) {
                readyResolved = true;
                readyReject(err);
                if (!stream.destroyed)
                    stream.destroy();
                return;
            }
            if (!stream.destroyed)
                stream.destroy(err);
        });
        const originalDestroy = stream.destroy.bind(stream);
        let isDestroying = false;
        stream.destroy = ((err) => {
            if (isDestroying)
                return stream;
            isDestroying = true;
            _cancelSignal.aborted = true;
            stream.removeListener('drain', onSabrDrain);
            sabr.destroy(err);
            this.activeStreams.delete(streamKey);
            this.activeSabrStreams.delete(streamKey);
            originalDestroy(err);
            return stream;
        });
        stream.once('close', () => {
            if (isDestroying)
                return;
            isDestroying = true;
            _cancelSignal.aborted = true;
            stream.removeListener('drain', onSabrDrain);
            sabr.destroy();
            this.activeStreams.delete(streamKey);
            this.activeSabrStreams.delete(streamKey);
        });
        stream._sabrStream = sabr;
        stream.beginSeekHandoff = () => {
            if (isDestroying || stream.destroyed)
                return Promise.resolve(null);
            return sabr.beginSeekHandoff();
        };
        stream.cancelSeekHandoff = () => {
            if (!isDestroying && !stream.destroyed)
                sabr.cancelSeekHandoff();
        };
        const bestAudio = (additionalData.formats ?? [])
            .filter((f) => f.mimeType?.includes('audio'))
            .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        if (!bestAudio) {
            stream.destroy(new Error('No audio format available in SABR stream'));
            throw new Error('No audio format available in SABR stream');
        }
        sabr.start(bestAudio.itag);
        const type = bestAudio.mimeType?.includes('webm') ? 'webm/opus' : 'm4a';
        await ready;
        return { stream, type };
    }
    async _openManifest(hlsUrl, track, data) {
        const clientName = data?.client;
        if (!track.isStream ||
            !clientName ||
            !data?.dashUrl ||
            data.startTime ||
            data.proxy) {
            return { stream: this._createHlsStream(hlsUrl) };
        }
        const { openLiveDash } = await import('./liveDash.js');
        const stream = openLiveDash({
            manifest: data.dashUrl,
            signal: data.signal,
            hls: () => this._createHlsStream(hlsUrl),
            renew: async () => {
                const client = this.clients[clientName];
                if (!client || this.rejectOAuthClientWithoutToken(clientName)) {
                    return;
                }
                const next = await client.getTrackUrl(track, this.ytContext, this.cipherManager, null);
                hlsUrl = next.hlsUrl || hlsUrl;
                return next.dashUrl;
            }
        });
        return { stream, type: 'audio/aac' };
    }
    _createHlsStream(url) {
        const playerScriptPromise = this.cipherManager.getCachedPlayerScript();
        return new HLSHandler(url, {
            type: 'mpegts',
            selectVariant: ({ variants, audioGroups }) => {
                const audioOnly = variants.find((v) => (v.audio && audioGroups[v.audio]?.some((r) => r.uri)) ||
                    /^(?:mp4a\.[\d.]+|opus)$/i.test(v.codecs ?? ''));
                if (audioOnly)
                    return audioOnly;
                /* INFO: YouTube lists muxes by descending total bandwidth. Keep
                   AAC-LC ahead of HE-AAC while minimizing the video payload. */
                for (const codec of ['mp4a.40.2', 'mp4a.40.5']) {
                    const mux = variants.findLast((v) => v.bandwidth > 0 &&
                        v.codecs?.split(',').some((c) => c.trim() === codec));
                    if (mux)
                        return mux;
                }
                return undefined;
            },
            localAddress: this.nodelink.routePlanner?.getIP?.(),
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                Referer: 'https://www.youtube.com/',
                Origin: 'https://www.youtube.com'
            },
            onResolveUrl: async (segmentUrl) => {
                if (segmentUrl.includes('/n/')) {
                    const nToken = segmentUrl.match(/\/n\/([^/]+)/)?.[1];
                    const playerScript = await playerScriptPromise;
                    if (nToken && playerScript) {
                        try {
                            return await this.cipherManager.resolveUrl(segmentUrl, null, nToken, null, playerScript);
                        }
                        catch (err) {
                            logger('warn', 'YouTube', `Failed to resolve n-token: ${err.message}`);
                        }
                    }
                }
                return null;
            }
        });
    }
    /**
     * Streams audio from a direct HTTP URL using a single-pass download.
     *
     * Pipes the raw HTTP response through a PassThrough stream with
     * back-pressure support, error handling, and proper cleanup on
     * stream close or destruction.
     *
     * @param url - Direct playback URL.
     * @param _decodedTrack - Track metadata (unused; reserved for future use).
     * @param cancelSignal - Shared cancel token for stream abort.
     * @param streamKey - Unique key for tracking this stream in the active streams map.
     * @param additionalData - Optional additional data containing proxy info.
     * @returns Promise resolving to a {@link StreamResult} with the PassThrough stream.
     */
    async _loadDirectStream(url, _decodedTrack, cancelSignal, streamKey, additionalData) {
        const fetchStartTime = Date.now();
        const response = await http1makeRequest(url, {
            method: 'GET',
            streamOnly: true,
            proxy: (additionalData?.proxy ||
                this.getProxy()),
            timeout: 20000,
            signal: additionalData?.signal
        });
        this.reportProxyStatus((additionalData?.proxy || this.getProxy(false)), !response.error &&
            (response.statusCode === 200 || response.statusCode === 206), response.statusCode || 0, Date.now() - fetchStartTime);
        if (additionalData?.signal?.aborted ||
            response.error ||
            (response.statusCode !== 200 &&
                (additionalData?.fixedUrl || response.statusCode !== 206))) {
            ;
            response.stream?.destroy();
            additionalData?.signal?.throwIfAborted();
            throw new Error(`HTTP status ${response.statusCode}`);
        }
        const responseStream = response.stream;
        const stream = new PassThrough();
        stream.responseStream =
            responseStream;
        let cleanedUp = false;
        const onDrain = () => {
            if (!responseStream.destroyed)
                responseStream.resume();
        };
        const cleanup = () => {
            if (cleanedUp)
                return;
            cleanedUp = true;
            cancelSignal.aborted = true;
            stream.removeListener('drain', onDrain);
            responseStream.removeAllListeners();
            if (!responseStream.destroyed)
                responseStream.destroy();
            this.activeStreams.delete(streamKey);
            stream.removeListener('close', cleanup);
        };
        responseStream.on('data', (chunk) => {
            if (!stream.write(chunk)) {
                responseStream.pause();
            }
        });
        stream.on('drain', onDrain);
        responseStream.on('end', () => {
            cleanup();
            if (!stream.writableEnded) {
                stream.emit('finishBuffering');
                stream.end();
            }
        });
        responseStream.on('error', (error) => {
            cleanup();
            if (error.message === 'aborted' || error.code === 'ECONNRESET') {
                logger('debug', 'YouTube', 'Client disconnected from stream');
                if (!stream.destroyed)
                    stream.destroy();
                return;
            }
            logger('error', 'YouTube', `Stream error: ${error.message}`);
            if (!stream.destroyed) {
                stream.emit('error', new Error(`Stream failed: ${error.message}`));
                stream.destroy();
            }
        });
        const originalDestroy = stream.destroy.bind(stream);
        stream.destroy = ((err) => {
            cleanup();
            originalDestroy(err);
            return stream;
        });
        stream.once('close', cleanup);
        return { stream };
    }
    /**
     * Streams audio using HTTP range requests with automatic URL recovery.
     *
     * Fetches the media in {@link CHUNK_SIZE} chunks, tracks the byte position,
     * and performs URL recovery when the upstream returns 403/404/5xx errors
     * or connection resets. Recovery attempts a fresh URL from `getTrackUrl`
     * and resumes from the last known position.
     *
     * @param url - Initial playback URL.
     * @param contentLength - Total content length in bytes.
     * @param decodedTrack - Track metadata used for URL recovery.
     * @param cancelSignal - Shared cancel token for stream abort.
     * @param streamKey - Unique key for tracking this stream in the active streams map.
     * @param additionalData - Optional additional data containing proxy info.
     * @returns A {@link StreamResult} containing the range-request PassThrough stream.
     */
    _streamWithRangeRequests(url, contentLength, decodedTrack, cancelSignal, streamKey, additionalData) {
        const stream = new PassThrough({ highWaterMark: CHUNK_SIZE * 2 });
        let position = 0;
        let errors = 0;
        let refreshes = 0;
        let currentUrl = url;
        let destroyed = false;
        let fetching = false;
        let activeRequest = null;
        let recoverTimeout = null;
        let currentAdditionalData = additionalData;
        let currentItag = currentAdditionalData?.itag;
        let availableFormats = currentAdditionalData?.formats || [];
        const failedItags = new Set();
        const _isRecovering = false;
        const cleanup = () => {
            if (destroyed)
                return;
            destroyed = true;
            cancelSignal.aborted = true;
            stream.removeListener('drain', onDrain);
            stream.removeListener('close', cleanup);
            stream.removeListener('end', cleanup);
            stream.removeListener('error', cleanup);
            if (activeRequest) {
                activeRequest.removeAllListeners();
                if (!activeRequest.destroyed)
                    activeRequest.destroy();
                activeRequest = null;
            }
            if (recoverTimeout) {
                clearTimeout(recoverTimeout);
                recoverTimeout = null;
            }
            this.activeStreams.delete(streamKey);
        };
        const onDrain = () => {
            if (destroyed || cancelSignal.aborted)
                return;
            if (activeRequest && !activeRequest.destroyed) {
                activeRequest.resume();
            }
            if (!fetching && position < contentLength) {
                fetchNext();
            }
        };
        stream.on('drain', onDrain);
        stream.once('close', cleanup);
        stream.once('end', cleanup);
        stream.once('error', cleanup);
        const fetchNext = async () => {
            if (destroyed || cancelSignal.aborted || stream.destroyed) {
                cleanup();
                return;
            }
            if (position >= contentLength) {
                if (!stream.writableEnded) {
                    stream.emit('finishBuffering');
                    stream.end();
                }
                cleanup();
                return;
            }
            if (fetching)
                return;
            fetching = true;
            const start = position;
            const end = Math.min(start + CHUNK_SIZE - 1, contentLength - 1);
            try {
                const fetchStartTime = Date.now();
                const result = await http1makeRequest(currentUrl, {
                    method: 'GET',
                    headers: { Range: `bytes=${start}-${end}` },
                    streamOnly: true,
                    proxy: (currentAdditionalData?.proxy ||
                        this.getProxy()),
                    timeout: 20000
                });
                const responseStream = result.stream;
                const { error, statusCode } = result;
                this.reportProxyStatus((currentAdditionalData?.proxy || this.getProxy(false)), !error && (statusCode === 200 || statusCode === 206), statusCode || 0, Date.now() - fetchStartTime);
                if (destroyed || cancelSignal.aborted) {
                    if (responseStream && !responseStream.destroyed) {
                        responseStream.destroy();
                    }
                    fetching = false;
                    return;
                }
                const rs = responseStream;
                activeRequest = rs;
                if (error || (statusCode !== 200 && statusCode !== 206)) {
                    if (statusCode === 403 ||
                        statusCode === 404 ||
                        (statusCode ?? 0) >= 500) {
                        logger('warn', 'YouTube', `Got ${statusCode} at pos ${position} → forcing recovery`);
                        fetching = false;
                        recover({
                            message: `HTTP ${statusCode}`,
                            statusCode,
                            name: 'Error'
                        });
                        return;
                    }
                    throw new Error(`Range request failed: ${statusCode}`);
                }
                const onData = (chunk) => {
                    if (destroyed || cancelSignal.aborted) {
                        rs.destroy();
                        return;
                    }
                    if (refreshes > 0)
                        refreshes = 0;
                    position += chunk.length;
                    if (!stream.write(chunk)) {
                        rs.pause();
                    }
                };
                const onEnd = () => {
                    cleanupRequestListeners();
                    activeRequest = null;
                    fetching = false;
                    if (!destroyed && !cancelSignal.aborted && position < contentLength) {
                        setImmediate(fetchNext);
                    }
                    else if (!stream.writableEnded && position >= contentLength) {
                        stream.emit('finishBuffering');
                        stream.end();
                        cleanup();
                    }
                };
                const onError = (err) => {
                    cleanupRequestListeners();
                    activeRequest = null;
                    fetching = false;
                    if (!destroyed && !cancelSignal.aborted) {
                        logger('warn', 'YouTube', `Range request error at pos ${position}: ${err.message}`);
                        const isAborted = err.message === 'aborted' || err.code === 'ECONNRESET';
                        if (++errors >= MAX_RETRIES || isAborted) {
                            if (isAborted)
                                logger('warn', 'YouTube', 'Connection aborted, forcing immediate recovery with new URL.');
                            recover(err);
                        }
                        else {
                            const timeout = setTimeout(fetchNext, Math.min(1000 * 2 ** (errors - 1), 5000));
                            timeout.unref?.();
                        }
                    }
                };
                const cleanupRequestListeners = () => {
                    rs.removeListener('data', onData);
                    rs.removeListener('end', onEnd);
                    rs.removeListener('error', onError);
                };
                rs.on('data', onData);
                rs.on('end', onEnd);
                rs.on('error', onError);
            }
            catch (err) {
                activeRequest = null;
                fetching = false;
                if (!destroyed && !cancelSignal.aborted) {
                    logger('warn', 'YouTube', `Range request exception at pos ${position}: ${err.message}`);
                    const isAborted = err.message === 'aborted' ||
                        err.code === 'ECONNRESET';
                    if (++errors >= MAX_RETRIES || isAborted) {
                        if (isAborted)
                            logger('warn', 'YouTube', 'Connection aborted, forcing immediate recovery with new URL.');
                        recover(err);
                    }
                    else {
                        const timeout = setTimeout(fetchNext, Math.min(1000 * 2 ** (errors - 1), 5000));
                        timeout.unref?.();
                    }
                }
            }
        };
        const recover = async (causeError) => {
            if (destroyed || cancelSignal.aborted)
                return;
            const isForbidden = causeError?.message?.includes('403') || causeError?.statusCode === 403;
            const isAborted = causeError?.message === 'aborted' ||
                causeError?.code === 'ECONNRESET';
            if (!isForbidden && refreshes === 0) {
                logger('debug', 'YouTube', `Retrying same URL for recovery first (cause: ${causeError?.message})...`);
                errors = 0;
                fetching = false;
                fetchNext();
                refreshes++;
                return;
            }
            if (++refreshes > MAX_URL_REFRESH) {
                logger('error', 'YouTube', 'Max URL refresh attempts reached');
                if (!stream.destroyed) {
                    stream.destroy(new Error('Failed to recover stream'));
                }
                return;
            }
            if (stream.destroyed || stream.writableEnded) {
                cleanup();
                return;
            }
            if (isAborted && stream.writableNeedDrain) {
                logger('debug', 'YouTube', `Stream is paused/backed up, waiting for drain before recovery (cause: ${causeError?.message})`);
                await new Promise((resolve) => {
                    const onDrainOrEnd = () => {
                        cleanupListeners();
                        resolve();
                    };
                    const cleanupListeners = () => {
                        stream.off('drain', onDrainOrEnd);
                        stream.off('close', onDrainOrEnd);
                        stream.off('error', onDrainOrEnd);
                    };
                    stream.once('drain', onDrainOrEnd);
                    stream.once('close', onDrainOrEnd);
                    stream.once('error', onDrainOrEnd);
                });
                if (destroyed || cancelSignal.aborted || stream.destroyed)
                    return;
            }
            try {
                let itagToTry = null;
                if (refreshes > 2 && currentItag) {
                    failedItags.add(currentItag);
                    logger('warn', 'YouTube', `Itag ${currentItag} failed consistently. Attempting quality fallback...`);
                    const currentMime = currentAdditionalData?.formats?.find((f) => f.itag === currentItag)
                        ?.mimeType || '';
                    const isWebm = currentMime.includes('webm');
                    const otherAudioFormats = availableFormats
                        .filter((f) => f.itag !== currentItag &&
                        !failedItags.has(f.itag) &&
                        f.mimeType?.includes('audio') &&
                        (isWebm
                            ? f.mimeType.includes('webm')
                            : f.mimeType.includes('mp4')))
                        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
                    const bestFallback = otherAudioFormats[0];
                    if (bestFallback) {
                        itagToTry = bestFallback.itag;
                        logger('info', 'YouTube', `Switching to itag ${itagToTry} (available: ${otherAudioFormats.map((f) => f.itag).join(', ')})`);
                    }
                }
                const newUrlData = await this.getTrackUrl(decodedTrack, itagToTry, true);
                if (destroyed || cancelSignal.aborted)
                    return;
                if (newUrlData.exception || !newUrlData.url) {
                    throw new Error('No valid URL from getTrackUrl');
                }
                const oldContentLength = currentAdditionalData?.contentLength ||
                    contentLength;
                const newAdditionalData = newUrlData.additionalData;
                const newContentLength = newAdditionalData?.contentLength;
                if (oldContentLength &&
                    newContentLength &&
                    oldContentLength !== newContentLength) {
                    const ratio = newContentLength / oldContentLength;
                    const oldPos = position;
                    position = Math.floor(position * ratio);
                    contentLength = newContentLength;
                    logger('debug', 'YouTube', `Adjusted position for itag switch (${currentItag} -> ${newUrlData.itag || itagToTry}): ${oldPos} -> ${position} bytes (ratio: ${ratio.toFixed(4)})`);
                }
                currentUrl = newUrlData.url;
                currentAdditionalData =
                    newUrlData.additionalData;
                currentItag = newUrlData.itag || itagToTry || currentItag;
                if (newUrlData.formats)
                    availableFormats = newUrlData.formats;
                errors = 0;
                logger('debug', 'YouTube', `URL recovered for ${decodedTrack.title} (resume at ${position} bytes, attempt ${refreshes}, itag ${currentItag}, cause: ${causeError?.message})`);
                fetching = false;
                fetchNext();
            }
            catch (error) {
                logger('warn', 'YouTube', `Recovery failed (attempt ${refreshes}): ${error.message}`);
                if (!destroyed && !cancelSignal.aborted) {
                    recoverTimeout = setTimeout(() => recover(causeError), 4000 + refreshes * 1000);
                    recoverTimeout.unref?.();
                }
            }
        };
        fetchNext();
        const originalDestroy = stream.destroy.bind(stream);
        stream.destroy = ((err) => {
            cleanup();
            originalDestroy(err);
            return stream;
        });
        return { stream };
    }
    /**
     * Streams audio using chunked range requests. This tries to "Replicate" on how the browser
     * streams audio directly from youtube with code status 206.
     *
     * Uses dynamic chunk sizing (64 KiB min, 512 KiB until 3 clean
     * 206s, then up to 4 MiB) based on per-stream bandwidth EWMA and
     * PassThrough buffer fill, with ±5% jitter above 512 KiB.
     * Fast-reconnects on ECONNRESET without refreshing the URL until the third consecutive failure.
     * Opens only 1 connection per stream, reusing it for multiple chunks.
     * This is the same ideia used for _streamWithRangeRequests, but this tries to limit to 1 connection only.
     *
     *
     * @param url - Initial playback URL.
     * @param contentLength - Total content length in bytes.
     * @param decodedTrack - Track metadata for URL recovery.
     * @param cancelSignal - Shared cancel token for stream abort.
     * @param streamKey - Unique key for tracking this stream.
     * @param additionalData - Optional proxy and format info.
     * @returns StreamResult with the PassThrough stream.
     */
    async _streamChunkedHttp(url, contentLength, decodedTrack, cancelSignal, streamKey, additionalData) {
        const fixedUrl = additionalData?.fixedUrl;
        const stream = new PassThrough({
            highWaterMark: STREAM_BUFFER_SIZE
        });
        let currentUrl = url;
        let currentProxy = additionalData?.proxy;
        if (!currentProxy) {
            currentProxy = this.getProxy();
        }
        let urlFetchTime = Date.now();
        let isDestroyed = false;
        let isBackpressured = false;
        let totalBytesReceived = 0;
        const initialSeekMs = typeof additionalData?.startTime === 'number' &&
            additionalData.startTime > 0
            ? additionalData.startTime
            : 0;
        let seekHeader;
        let needsClusterAlignment = false;
        let clusterSearchRemainder = Buffer.alloc(0);
        let currentItag = additionalData?.itag;
        let currentClient = additionalData?.client || undefined;
        let consecutiveClientFailures = 0;
        let parkedForRecovery = false;
        let availableFormats = additionalData?.formats || [];
        const failedItags = new Set();
        let refreshAttempts = 0;
        let consecutiveResets = 0;
        let cleanChunks = 0;
        let activeResponseStream = null;
        let bandwidthEstimate = this.bandwidthEstimate || 128_000;
        const updateBandwidthEstimate = (bytes, durationMs) => {
            if (bytes <= 0 || durationMs <= 0)
                return;
            const bits = bytes * 8;
            const throughput = (bits / durationMs) * 1000;
            const alpha = 0.25;
            bandwidthEstimate = Math.max(128_000, alpha * throughput + (1 - alpha) * bandwidthEstimate);
            // this will update the class-level bandwidth estimate for future streams,
            // so that it can be used to seed the estimate for new streams and cause less errors hopefully.
            this.bandwidthEstimate = bandwidthEstimate;
        };
        const onDrain = () => {
            isBackpressured = false;
            if (activeResponseStream && !activeResponseStream.destroyed) {
                if (activeResponseStream instanceof IncomingMessage &&
                    !activeResponseStream.complete)
                    activeResponseStream.setTimeout(RANGE_TIMEOUT_MS);
                activeResponseStream.resume();
            }
        };
        let _wakeUp = null;
        const cancelSleep = () => {
            _wakeUp?.();
            _wakeUp = null;
        };
        const sleep = (ms) => new Promise((r) => {
            const t = setTimeout(() => {
                _wakeUp = null;
                r();
            }, ms);
            t.unref?.();
            _wakeUp = () => {
                clearTimeout(t);
                r();
            };
        });
        const cleanup = (err) => {
            if (isDestroyed)
                return;
            isDestroyed = true;
            cancelSignal.aborted = true;
            cancelSleep();
            stream.removeListener('drain', onDrain);
            if (activeResponseStream && !activeResponseStream.destroyed) {
                activeResponseStream.destroy();
                activeResponseStream = null;
            }
            if (!stream.destroyed)
                stream.destroy(err);
            this.activeStreams.delete(streamKey);
        };
        // Waits for the PassThrough to drain after a backpressure-caused reset,
        // without leaving a dangling listener for whichever event didn't fire.
        const waitForDrainOrClose = () => new Promise((resolve) => {
            const onReady = () => {
                stream.removeListener('drain', onReady);
                stream.removeListener('close', onReady);
                resolve();
            };
            stream.once('drain', onReady);
            stream.once('close', onReady);
        });
        stream.once('close', () => cleanup());
        stream.once('error', (err) => cleanup(err));
        stream.on('drain', onDrain);
        let totalContentLength = contentLength;
        const refreshUrl = async (reason, status) => {
            const canRenewFixedUrl = !!additionalData?.renewPlaybackUrl;
            if ((fixedUrl && !canRenewFixedUrl) ||
                isDestroyed ||
                cancelSignal.aborted)
                return null;
            if (++refreshAttempts > MAX_URL_REFRESH) {
                logger('error', 'YouTube', `Max URL refresh (${MAX_URL_REFRESH}) reached for ${decodedTrack.title}`);
                return null;
            }
            logger('debug', 'YouTube', `Refreshing URL for "${decodedTrack.title}" (reason: ${reason}, ${refreshAttempts}/${MAX_URL_REFRESH})`);
            try {
                let itagToTry = null;
                if (totalBytesReceived === 0 &&
                    currentItag &&
                    failedItags.has(currentItag) &&
                    availableFormats.length > 0) {
                    const currentMime = availableFormats.find((f) => f.itag === currentItag)?.mimeType || '';
                    const isWebm = currentMime.includes('webm');
                    const fallback = availableFormats
                        .filter((f) => f.itag !== currentItag &&
                        !failedItags.has(f.itag) &&
                        f.mimeType?.includes('audio') &&
                        (isWebm
                            ? f.mimeType.includes('webm')
                            : f.mimeType.includes('mp4')))
                        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
                    if (fallback) {
                        itagToTry = fallback.itag;
                        logger('info', 'YouTube', `Switching to itag ${itagToTry} for "${decodedTrack.title}"`);
                    }
                }
                else if (totalBytesReceived > 0 && currentItag) {
                    itagToTry = currentItag;
                }
                const shouldRotateClient = (status === 403 && totalBytesReceived > 0) ||
                    consecutiveClientFailures >= 2;
                if (shouldRotateClient && currentClient) {
                    this._markFailingClient(decodedTrack.identifier, currentClient, {
                        status
                    });
                    logger('warn', 'YouTube', `Client ${currentClient} failed mid-stream for "${decodedTrack.title}" (${reason}). Rotating to next client in playback list...`);
                    consecutiveClientFailures = 0;
                }
                const requestReplacement = async (requestedItag) => {
                    if (additionalData?.renewPlaybackUrl) {
                        return await additionalData.renewPlaybackUrl({
                            reason,
                            failedUrl: currentUrl,
                            itag: requestedItag,
                            failedClient: currentClient,
                            status
                        });
                    }
                    return await this.getTrackUrl(decodedTrack, requestedItag, true);
                };
                let newUrlData = null;
                try {
                    newUrlData = await requestReplacement(itagToTry);
                }
                catch (err) {
                    if (itagToTry === null)
                        throw err;
                    logger('debug', 'YouTube', `Renewal for itag ${itagToTry} failed (${err.message}), retrying with any available format...`);
                }
                if ((!newUrlData || newUrlData.exception || !newUrlData.url) &&
                    itagToTry !== null) {
                    newUrlData = await requestReplacement(null);
                }
                if (isDestroyed || cancelSignal.aborted)
                    return null;
                if (!newUrlData || newUrlData.exception || !newUrlData.url)
                    return null;
                const newAd = newUrlData.additionalData;
                const newClient = newAd?.client || undefined;
                if (newClient) {
                    currentClient = newClient;
                }
                if (totalBytesReceived > 0 &&
                    newUrlData.itag &&
                    currentItag &&
                    newUrlData.itag !== currentItag) {
                    logger('warn', 'YouTube', `Client rotation changed format (${currentItag} -> ${newUrlData.itag}) at ${totalBytesReceived} bytes for "${decodedTrack.title}". Parking stream so the player can seek-recover at the exact position on the next client...`);
                    parkedForRecovery = true;
                    return null;
                }
                currentUrl = newUrlData.url;
                currentProxy =
                    newAd?.proxy ||
                        currentProxy;
                currentItag = newUrlData.itag || currentItag;
                if (newUrlData.formats)
                    availableFormats = newUrlData.formats;
                if (totalBytesReceived === 0 && newAd?.contentLength) {
                    totalContentLength = newAd.contentLength;
                }
                urlFetchTime = Date.now();
                consecutiveResets = 0;
                cleanChunks = 0;
                logger('debug', 'YouTube', `URL refreshed for "${decodedTrack.title}" (itag ${currentItag}, client: ${currentClient || 'unknown'})`);
                return currentUrl;
            }
            catch (err) {
                logger('error', 'YouTube', `URL refresh failed: ${err.message}`);
                return null;
            }
        };
        // Mid-file jumps only work for WebM: we prepend the file header and
        // resume audio from the seek point, which m4a can't decode. So a
        // startTime on non-WebM is dropped and playback starts from zero,
        // same as before; m4a seeks keep using the seekable path instead.
        let effectiveSeekMs = initialSeekMs;
        if (initialSeekMs > 0) {
            const seekMime = availableFormats.find((formatEntry) => formatEntry.itag === currentItag)
                ?.mimeType || '';
            const seekIsWebm = seekMime.toLowerCase().includes('webm') ||
                (typeof currentItag === 'number' && YOUTUBE_WEBM_ITAGS.has(currentItag));
            if (!seekIsWebm) {
                logger('warn', 'YouTube', `Ignoring startTime seek for non-WebM itag ${currentItag} on "${decodedTrack.title}", playing from start`);
                effectiveSeekMs = 0;
            }
        }
        const startStreaming = async () => {
            const MIN_TARGET_SECONDS = 2;
            const MAX_TARGET_SECONDS = 12;
            const INITIAL_TARGET_SECONDS = 4;
            let targetSeconds = INITIAL_TARGET_SECONDS;
            const ABS_MIN_BYTES = 64 * 1024;
            const ABS_MAX_BYTES = 512 * 1024;
            const HEALTHY_MAX_BYTES = 1024 * 1024;
            const CLEAN_TO_UNLOCK = 3;
            const trackBytesPerSecond = contentLength > 0 && decodedTrack.length > 0
                ? contentLength / (decodedTrack.length / 1000)
                : 16_000;
            let chunkCount = 0;
            if (effectiveSeekMs > 0 &&
                totalContentLength > 0 &&
                decodedTrack.length > 0) {
                try {
                    let headerData = null;
                    let firstClusterIndex = -1;
                    for (const windowEnd of WEBM_SEEK_PROBE_WINDOWS) {
                        if (isDestroyed || cancelSignal.aborted)
                            break;
                        const headerResult = await http1makeRequest(currentUrl, {
                            method: 'GET',
                            streamOnly: true,
                            proxy: currentProxy,
                            timeout: 15000,
                            signal: additionalData?.signal,
                            headers: {
                                Range: `bytes=0-${windowEnd}`,
                                'Accept-Encoding': 'identity;q=1, *;q=0',
                                'Sec-Fetch-Dest': 'video',
                                'Sec-Fetch-Mode': 'no-cors',
                                'Sec-Fetch-Site': 'same-origin',
                                Referer: currentUrl,
                                Accept: '*/*',
                                'Accept-Language': 'en-US,en;q=0.9',
                                'Cache-Control': 'no-cache',
                                Pragma: 'no-cache',
                                Priority: 'i'
                            }
                        });
                        const headerStream = headerResult.stream;
                        if (headerResult.error ||
                            (headerResult.statusCode !== 206 &&
                                headerResult.statusCode !== 200) ||
                            !headerStream) {
                            try {
                                headerStream?.destroy();
                            }
                            catch { }
                            if (fixedUrl)
                                throw new Error(`HTTP status ${headerResult.statusCode}`);
                            logger('warn', 'YouTube', `WebM header prefetch failed for "${decodedTrack.title}" (status ${headerResult.statusCode}), seeking from start`);
                            break;
                        }
                        const headerChunks = [];
                        let headerBytes = 0;
                        for await (const headerChunk of headerStream) {
                            if (isDestroyed || cancelSignal.aborted)
                                break;
                            headerChunks.push(headerChunk);
                            headerBytes += headerChunk.length;
                            if (headerBytes > windowEnd)
                                break;
                        }
                        try {
                            headerStream.destroy();
                        }
                        catch { }
                        headerData = Buffer.concat(headerChunks);
                        firstClusterIndex = headerData.indexOf(WEBM_CLUSTER_MAGIC);
                        if (firstClusterIndex > 0)
                            break;
                    }
                    if (!isDestroyed && !cancelSignal.aborted) {
                        if (headerData && firstClusterIndex > 0) {
                            const prefix = headerData.subarray(0, firstClusterIndex);
                            if (fixedUrl)
                                seekHeader = prefix;
                            else
                                stream.write(prefix);
                            const seekRatio = Math.min(Math.max(effectiveSeekMs / decodedTrack.length, 0), 1);
                            totalBytesReceived = Math.min(Math.floor(seekRatio * totalContentLength), totalContentLength - 1);
                            needsClusterAlignment = true;
                            logger('debug', 'YouTube', `Prepared WebM seek to ${effectiveSeekMs}ms at target byte ${totalBytesReceived}/${totalContentLength} for "${decodedTrack.title}"`);
                        }
                        else if (fixedUrl) {
                            throw new Error('No WebM cluster available for seek');
                        }
                        else if (headerData) {
                            logger('warn', 'YouTube', `No WebM Cluster found in first ${WEBM_SEEK_PROBE_WINDOWS[WEBM_SEEK_PROBE_WINDOWS.length - 1]} bytes for "${decodedTrack.title}", seeking from start`);
                        }
                    }
                }
                catch (error) {
                    if (fixedUrl)
                        throw rejectionFrom(error) ?? error;
                    logger('warn', 'YouTube', `WebM header prefetch threw for "${decodedTrack.title}": ${error.message}, seeking from start`);
                }
            }
            while (!isDestroyed &&
                !cancelSignal.aborted &&
                !parkedForRecovery &&
                totalBytesReceived < totalContentLength) {
                // Hard backpressure: never fetch ahead while the downstream has a
                // full buffer. Without this the loop downloads the whole remainder
                // (e.g: ~180MB files from the video that i tested.) into the PassThrough while voice consumes realtime.
                if (stream.writableLength > STREAM_BUFFER_SIZE) {
                    await Promise.race([waitForDrainOrClose(), sleep(30000)]);
                    continue;
                }
                const urlAge = Date.now() - urlFetchTime;
                if (urlAge > URL_MAX_AGE_MS) {
                    const refreshed = await refreshUrl('URL age > 4.5h');
                    if (!refreshed) {
                        if (parkedForRecovery)
                            return;
                        cleanup(new Error('Failed to refresh expired URL'));
                        return;
                    }
                }
                const proxyToUse = currentProxy;
                const fetchStartTime = Date.now();
                if (stream.writableLength > STREAM_BUFFER_SIZE * 0.75) {
                    targetSeconds = Math.max(MIN_TARGET_SECONDS, targetSeconds - 2);
                }
                else if (stream.writableLength === 0 &&
                    cleanChunks >= CLEAN_TO_UNLOCK) {
                    targetSeconds = Math.min(MAX_TARGET_SECONDS, targetSeconds + 2);
                }
                const maxBytes = cleanChunks >= CLEAN_TO_UNLOCK ? HEALTHY_MAX_BYTES : ABS_MAX_BYTES;
                const bytesPerSecond = bandwidthEstimate / 8;
                let dynamicChunkSize = Math.floor(bytesPerSecond * targetSeconds);
                dynamicChunkSize = Math.max(ABS_MIN_BYTES, Math.min(dynamicChunkSize, maxBytes));
                if (dynamicChunkSize > ABS_MAX_BYTES) {
                    const jitter = 0.95 + Math.random() * 0.1;
                    dynamicChunkSize = Math.min(Math.floor(dynamicChunkSize * jitter), maxBytes);
                }
                const start = totalBytesReceived;
                const end = Math.min(start + dynamicChunkSize - 1, totalContentLength - 1);
                const rangeHeader = `bytes=${start}-${end}`;
                try {
                    const result = await http1makeRequest(currentUrl, {
                        method: 'GET',
                        streamOnly: true,
                        proxy: proxyToUse,
                        timeout: RANGE_TIMEOUT_MS,
                        signal: additionalData?.signal,
                        headers: {
                            Range: rangeHeader,
                            'Accept-Encoding': 'identity;q=1, *;q=0',
                            'Sec-Fetch-Dest': 'video',
                            'Sec-Fetch-Mode': 'no-cors',
                            'Sec-Fetch-Site': 'same-origin',
                            Referer: currentUrl,
                            Accept: '*/*',
                            'Accept-Language': 'en-US,en;q=0.9',
                            'Cache-Control': 'no-cache',
                            Pragma: 'no-cache',
                            Priority: 'i'
                        }
                    });
                    if (isDestroyed || cancelSignal.aborted) {
                        const s = result.stream;
                        if (s && !s.destroyed) {
                            s.destroy();
                        }
                        return;
                    }
                    this.reportProxyStatus(proxyToUse, !result.error && result.statusCode === 206, result.statusCode || 0, Date.now() - fetchStartTime);
                    if (result.error ||
                        (result.statusCode !== 200 && result.statusCode !== 206)) {
                        /* INFO: Release rejected responses before retrying or refreshing the URL. */
                        const responseStream = result.stream;
                        responseStream?.destroy();
                        const canMidStreamRenew = totalBytesReceived > 0 && !!additionalData?.renewPlaybackUrl;
                        if (fixedUrl && !canMidStreamRenew) {
                            const status = result.statusCode;
                            cleanup(status === 403 || status === 404 || status === 410
                                ? new RejectedPlaybackUrl('YouTube media URL rejected', status)
                                : new Error(status
                                    ? `HTTP status ${status}`
                                    : 'YouTube HTTP transport failed'));
                            return;
                        }
                        if (result.statusCode === 416) {
                            if (totalBytesReceived >= totalContentLength) {
                                logger('debug', 'YouTube', `HTTP 416 Range Not Satisfiable at ${totalBytesReceived}/${totalContentLength} bytes -- stream completed`);
                                if (!stream.writableEnded) {
                                    stream.emit('finishBuffering');
                                    stream.end();
                                }
                                return;
                            }
                            logger('warn', 'YouTube', `HTTP 416 at ${totalBytesReceived}/${totalContentLength} bytes for "${decodedTrack.title}" -- refreshing...`);
                            if (totalBytesReceived === 0 && currentItag) {
                                failedItags.add(currentItag);
                            }
                            const refreshed = await refreshUrl('HTTP 416');
                            if (refreshed)
                                continue;
                            if (parkedForRecovery)
                                return;
                            cleanup(new Error('HTTP 416: max URL refresh reached'));
                            return;
                        }
                        if (result.statusCode === 403 ||
                            result.statusCode === 404 ||
                            result.statusCode === 410) {
                            consecutiveClientFailures++;
                            logger('warn', 'YouTube', `HTTP ${result.statusCode} for "${decodedTrack.title}" (client: ${currentClient || 'unknown'}, failure #${consecutiveClientFailures}) -- refreshing...`);
                            if (totalBytesReceived === 0 && currentItag) {
                                failedItags.add(currentItag);
                            }
                            const refreshed = await refreshUrl(`HTTP ${result.statusCode}`, result.statusCode);
                            if (refreshed)
                                continue;
                            if (parkedForRecovery)
                                return;
                            cleanup(new Error(`HTTP ${result.statusCode}: max URL refresh reached`));
                            return;
                        }
                        const retryDelay = Math.min(RECOVER_BASE_DELAY_MS * 2 ** Math.max(0, refreshAttempts - 1), MAX_RETRY_DELAY_MS);
                        logger('warn', 'YouTube', `HTTP ${result.statusCode}, retrying in ${retryDelay}ms...`);
                        cleanChunks = 0;
                        await sleep(retryDelay);
                        continue;
                    }
                    const contentRangeHeader = result.headers?.['content-range'];
                    const contentRange = Array.isArray(contentRangeHeader)
                        ? contentRangeHeader[0]
                        : contentRangeHeader == null
                            ? null
                            : String(contentRangeHeader);
                    const rangeMatch = result.statusCode === 206
                        ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange ?? '')
                        : null;
                    const fullResponse = fixedUrl &&
                        result.statusCode === 200 &&
                        start === 0 &&
                        initialSeekMs === 0;
                    const responseStart = fullResponse
                        ? 0
                        : rangeMatch
                            ? Number(rangeMatch[1])
                            : -1;
                    const responseEnd = fullResponse
                        ? totalContentLength - 1
                        : rangeMatch
                            ? Number(rangeMatch[2])
                            : -1;
                    if (!fullResponse &&
                        (result.statusCode !== 206 ||
                            responseStart !== start ||
                            responseEnd < responseStart ||
                            responseEnd > end ||
                            (fixedUrl && Number(rangeMatch?.[3]) !== totalContentLength))) {
                        const responseStream = result.stream;
                        responseStream?.destroy?.();
                        logger('warn', 'YouTube', `Invalid range response for ${rangeHeader}: HTTP ${result.statusCode}, Content-Range ${contentRange ?? 'missing'}. Refreshing URL...`);
                        const refreshed = await refreshUrl('invalid range response');
                        if (refreshed)
                            continue;
                        if (parkedForRecovery)
                            return;
                        cleanup(new Error('Invalid HTTP range response'));
                        return;
                    }
                    const responseStream = result.stream;
                    activeResponseStream = responseStream;
                    let bytesThisChunk = 0;
                    let dataStartTime = 0;
                    await new Promise((resolve, reject) => {
                        if (isDestroyed || cancelSignal.aborted) {
                            if (!responseStream.destroyed)
                                responseStream.destroy();
                            return resolve();
                        }
                        const onData = (chunk) => {
                            if (isDestroyed || cancelSignal.aborted) {
                                responseStream.destroy();
                                return;
                            }
                            consecutiveClientFailures = 0;
                            if (dataStartTime === 0)
                                dataStartTime = Date.now();
                            if (fixedUrl &&
                                bytesThisChunk + chunk.length > responseEnd - responseStart + 1) {
                                onError(new Error('YouTube HTTP range exceeded its declared length'));
                                responseStream.destroy();
                                return;
                            }
                            bytesThisChunk += chunk.length;
                            totalBytesReceived += chunk.length;
                            let dataToWrite = chunk;
                            if (needsClusterAlignment) {
                                const combined = clusterSearchRemainder.length > 0
                                    ? Buffer.concat([clusterSearchRemainder, chunk])
                                    : chunk;
                                const magicIndex = combined.indexOf(WEBM_CLUSTER_MAGIC);
                                if (magicIndex !== -1) {
                                    needsClusterAlignment = false;
                                    if (seekHeader) {
                                        stream.write(seekHeader);
                                        seekHeader = undefined;
                                    }
                                    clusterSearchRemainder = Buffer.alloc(0);
                                    dataToWrite = Buffer.from(combined.subarray(magicIndex));
                                }
                                else {
                                    clusterSearchRemainder = Buffer.from(combined.subarray(Math.max(0, combined.length - 3)));
                                    dataToWrite = null;
                                }
                            }
                            if (dataToWrite && dataToWrite.length > 0) {
                                if (!stream.write(dataToWrite)) {
                                    isBackpressured = true;
                                    /* INFO: A full audio buffer can pause socket reads longer than the network idle timeout. */
                                    if (responseStream instanceof IncomingMessage &&
                                        !responseStream.complete)
                                        responseStream.setTimeout(0);
                                    responseStream.pause();
                                }
                            }
                        };
                        const detach = () => {
                            responseStream.removeListener('data', onData);
                            responseStream.removeListener('end', onEnd);
                            responseStream.removeListener('error', onError);
                            responseStream.removeListener('close', onClose);
                            activeResponseStream = null;
                        };
                        const onEnd = () => {
                            detach();
                            if (fixedUrl &&
                                bytesThisChunk !== responseEnd - responseStart + 1)
                                reject(new Error('Incomplete YouTube HTTP range'));
                            else
                                resolve();
                        };
                        const onError = (err) => {
                            detach();
                            if (isDestroyed || cancelSignal.aborted)
                                resolve();
                            else
                                reject(err);
                        };
                        const onClose = () => onError(new Error('YouTube HTTP response closed before completion'));
                        responseStream.once('close', onClose);
                        responseStream.once('end', onEnd);
                        responseStream.once('error', onError);
                        responseStream.on('data', onData);
                    });
                    if (!responseStream.destroyed) {
                        responseStream.destroy();
                    }
                    const transferDuration = dataStartTime
                        ? Date.now() - dataStartTime
                        : Date.now() - fetchStartTime;
                    updateBandwidthEstimate(bytesThisChunk, transferDuration);
                    chunkCount++;
                    cleanChunks++;
                    if (chunkCount <= 2) {
                        targetSeconds = MIN_TARGET_SECONDS;
                    }
                    else if (chunkCount <= 5) {
                        targetSeconds = INITIAL_TARGET_SECONDS;
                    }
                    else {
                        const estimatedSecondsInChunk = bytesThisChunk / trackBytesPerSecond;
                        if (estimatedSecondsInChunk >= targetSeconds * 0.8) {
                            targetSeconds = Math.min(targetSeconds + 2, MAX_TARGET_SECONDS);
                        }
                        else {
                            targetSeconds = Math.max(targetSeconds - 2, MIN_TARGET_SECONDS);
                        }
                    }
                    /*
                    logger(
                      'debug',
                      'YouTube',
                      `Chunk #${chunkCount} complete: ${bytesThisChunk} bytes in ${Date.now() - fetchStartTime}ms (${totalBytesReceived}/${totalContentLength} total, target=${targetSeconds}s)`
                    ) */
                    // i was using this for debugging, so i will keep this commented incase i need it later.
                    if (totalBytesReceived >= totalContentLength) {
                        if (!stream.writableEnded) {
                            stream.emit('finishBuffering');
                            stream.end();
                        }
                        return;
                    }
                    consecutiveResets = 0;
                    isBackpressured = false;
                }
                catch (err) {
                    if (isDestroyed || cancelSignal.aborted)
                        return;
                    const error = err;
                    if (error.code === 'ECONNRESET' ||
                        error.code === 'ERR_STREAM_DESTROYED') {
                        bandwidthEstimate = Math.max(128_000, bandwidthEstimate * 0.7);
                        cleanChunks = 0;
                        if (isBackpressured) {
                            consecutiveResets = 0;
                            isBackpressured = false;
                            logger('debug', 'YouTube', `Buffer-drain recovery at ${totalBytesReceived} bytes (consecutive resets cleared).`);
                            if (stream.writableNeedDrain) {
                                await waitForDrainOrClose();
                            }
                            continue;
                        }
                        /* INFO: Cached URLs without renewal can resume at the next byte but must not switch media during playback. */
                        if (fixedUrl &&
                            !additionalData?.renewPlaybackUrl &&
                            consecutiveResets >= 2) {
                            cleanup(error);
                            return;
                        }
                        logger('warn', 'YouTube', `Connection reset at ${totalBytesReceived} bytes.`);
                        // Try same URL first (it's probably still valid) since it takes ~6 hours for an URL to expire
                        const retryDelay = Math.min(250 * 2 ** consecutiveResets, 1000);
                        consecutiveResets++;
                        logger('warn', 'YouTube', `Retrying same URL in ${retryDelay}ms (consecutive reset ${consecutiveResets})...`);
                        await sleep(retryDelay);
                        if (consecutiveResets >= 3) {
                            logger('warn', 'YouTube', `Same URL failed ${consecutiveResets} times, refreshing...`);
                            consecutiveResets = 0;
                            const refreshed = await refreshUrl('multiple ECONNRESET on same URL');
                            if (refreshed)
                                continue;
                            if (parkedForRecovery)
                                return;
                            cleanup(new Error('ECONNRESET: max URL refresh reached'));
                            return;
                        }
                        else {
                            continue;
                        }
                    }
                    if (fixedUrl && !additionalData?.renewPlaybackUrl) {
                        cleanup(error);
                        return;
                    }
                    if (error.message?.includes('403') ||
                        error.message?.includes('404') ||
                        error.message?.includes('410')) {
                        const matchedStatus = /\b(403|404|410)\b/.exec(error.message);
                        const status = matchedStatus ? Number(matchedStatus[1]) : undefined;
                        consecutiveClientFailures++;
                        if (totalBytesReceived === 0 && currentItag) {
                            failedItags.add(currentItag);
                        }
                        const refreshed = await refreshUrl('mid-stream 403/404/410', status);
                        if (refreshed)
                            continue;
                        if (parkedForRecovery)
                            return;
                        cleanup(new Error('mid-stream 403/404/410: max URL refresh reached'));
                        return;
                    }
                    const retryDelay = Math.min(RECOVER_BASE_DELAY_MS * 2 ** Math.max(0, refreshAttempts - 1), MAX_RETRY_DELAY_MS);
                    logger('warn', 'YouTube', `Stream error for "${decodedTrack.title}": ${error.message}. Retrying in ${retryDelay}ms...`);
                    cleanChunks = 0;
                    await sleep(retryDelay);
                }
            }
        };
        startStreaming().catch((err) => {
            logger('error', 'YouTube', `Fatal streaming error: ${err.message}`);
            cleanup(err);
        });
        return { stream };
    }
    /**
     * Fetches chapter markers for a track using the Web client.
     * @param trackInfo - Track metadata containing the video identifier.
     * @returns Promise resolving to an array of chapter objects, or an empty array on failure.
     */
    async getChapters(trackInfo) {
        const webClient = this.clients.Web;
        if (!webClient) {
            logger('warn', 'YouTube', 'Web client not available for fetching chapters.');
            return [];
        }
        try {
            return (await webClient.getChapters?.(trackInfo, this.ytContext)) ?? [];
        }
        catch (e) {
            logger('error', 'YouTube', `Failed to fetch chapters: ${e.message}`);
            return [];
        }
    }
    /**
     * Handles a new live chat WebSocket connection for the given track.
     * @param socket - WebSocket connection object from the framework.
     * @param id - YouTube video identifier for the live stream.
     * @returns Promise resolving when the live chat handler completes.
     */
    async handleLiveChat(socket, id) {
        return this.liveChat.handleConnection(socket, id);
    }
    /**
     * Executes an operation for a specific YouTube client variant in complete isolation.
     * Standardized implementation of SourceVariantHandler.
     */
    async executeVariant(variant, track, streamSpec) {
        const client = this.clients[variant.id];
        if (!client) {
            return {
                variant: variant.id,
                resolved: false,
                error: new Error(`Variant client "${variant.id}" is not available on YouTube source`)
            };
        }
        const oauthRejection = this.rejectOAuthClientWithoutToken(variant.id);
        if (oauthRejection) {
            return {
                variant: variant.id,
                resolved: false,
                skipped: true,
                skipReason: oauthRejection
            };
        }
        try {
            const urlData = await client.getTrackUrl(track, this.ytContext, this.cipherManager, null, null);
            if (!urlData || urlData.exception) {
                return {
                    variant: variant.id,
                    resolved: false,
                    error: urlData?.exception?.message || 'Client returned no track URL data'
                };
            }
            const hasUrl = Boolean(urlData.url);
            const hasSabr = Boolean(urlData.additionalData?.sabr || urlData.protocol === 'sabr');
            if (!hasUrl && !hasSabr) {
                return {
                    variant: variant.id,
                    resolved: false,
                    error: 'Client produced neither a direct URL nor SABR stream data'
                };
            }
            let container = 'unknown';
            let codec = 'unknown';
            const formatStr = typeof urlData.format === 'string' ? urlData.format.toLowerCase() : '';
            if (formatStr.includes('webm') ||
                (urlData.itag && [249, 250, 251].includes(urlData.itag))) {
                container = 'webm';
                codec = 'opus';
            }
            else if (formatStr.includes('mp4') ||
                formatStr.includes('m4a') ||
                (urlData.itag && [139, 140, 18].includes(urlData.itag))) {
                container = 'mp4';
                codec = 'aac';
            }
            else if (hasSabr) {
                container = 'webm';
                codec = 'opus';
            }
            if (!streamSpec?.required) {
                return {
                    variant: variant.id,
                    resolved: true,
                    track: urlData.newTrack?.info || track,
                    container,
                    codec
                };
            }
            if (hasSabr) {
                return {
                    variant: variant.id,
                    resolved: true,
                    skipped: true,
                    skipReason: 'SABR streaming skipped for now',
                    track: urlData.newTrack?.info || track,
                    container: 'webm',
                    codec: 'opus'
                };
            }
            const clientUa = client.getClient?.(this.ytContext)?.client?.userAgent ||
                (typeof client.userAgent === 'string' ? client.userAgent : undefined);
            const userAgent = typeof clientUa === 'string'
                ? clientUa
                : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
            const res = await fetch(urlData.url, {
                headers: {
                    'User-Agent': userAgent
                }
            });
            const headersRecord = {};
            res.headers.forEach((val, key) => {
                headersRecord[key.toLowerCase()] = val;
            });
            if (res.status !== 200 && res.status !== 206) {
                const text = await res.text();
                return {
                    variant: variant.id,
                    resolved: true,
                    track: urlData.newTrack?.info || track,
                    httpStatus: res.status,
                    headers: headersRecord,
                    error: `HTTP ${res.status}: ${text.slice(0, 300)}`
                };
            }
            const cl = headersRecord['content-length'];
            const cr = headersRecord['content-range'];
            const contentLength = cl ? Number.parseInt(cl, 10) : undefined;
            return {
                variant: variant.id,
                resolved: true,
                track: urlData.newTrack?.info || track,
                stream: res.body
                    ? Readable.fromWeb(res.body)
                    : undefined,
                httpStatus: res.status,
                headers: headersRecord,
                contentLength: Number.isFinite(contentLength)
                    ? contentLength
                    : undefined,
                contentRange: cr,
                container,
                codec
            };
        }
        catch (err) {
            return {
                variant: variant.id,
                resolved: false,
                error: err instanceof Error ? err : String(err)
            };
        }
    }
}
