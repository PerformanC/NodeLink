import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import HLSHandler from '../playback/hls/HLSHandler.js';
import { encodeTrack, http1makeRequest, logger, makeRequest } from '../utils.js';
/**
 * Mixin key encoding table for Bilibili WBI signatures.
 * @internal
 */
const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
    26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
    20, 34, 44, 52
];
/**
 * Default HTTP headers for Bilibili API requests.
 * @internal
 */
const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    Referer: 'https://www.bilibili.com/'
};
function parseDurationMs(duration) {
    const parts = String(duration ?? '').split(':');
    if (parts.length !== 2 && parts.length !== 3)
        return 0;
    const seconds = parts.reduce((total, part) => total * 60 + (Number(part) || 0), 0);
    return seconds * 1000;
}
/**
 * Bilibili source implementation.
 * Supports Video (BV/av), Bangumi, Audio, Live, and Space resolution.
 * Implements WBI signature generation for authenticated API access.
 * @public
 */
export default class BilibiliSource {
    /**
     * Test suite cases validating Bilibili video resolution, search, and playback.
     */
    static _TESTS = [
        {
            id: 'bilibili.video.stream',
            name: 'Bilibili standard BV video playback',
            input: {
                type: 'resolve',
                value: 'https://www.bilibili.com/video/BV11x411c7X6'
            },
            matrix: {
                variants: [{ id: 'Standard' }]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    title: {
                        op: 'matches',
                        value: 'PikaPika'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'bilibili'
                    }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 100000,
                    validFormats: [{ container: 'mp4', codec: 'aac' }]
                }
            }
        },
        {
            id: 'bilibili.search.query',
            name: 'Bilibili text search query',
            input: {
                type: 'search',
                value: 'bad apple'
            },
            matrix: {
                variants: [{ id: 'Standard' }]
            },
            expect: {
                result: {
                    type: 'search'
                }
            }
        },
        {
            id: 'bilibili.video.classic',
            name: 'Bilibili classic video resolution',
            input: {
                type: 'resolve',
                value: 'https://www.bilibili.com/video/BV1xx411c7mD'
            },
            matrix: {
                variants: [{ id: 'Standard' }]
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    sourceName: {
                        op: 'equals',
                        value: 'bilibili'
                    }
                }
            }
        }
    ];
    /**
     * The NodeLink worker context.
     * @internal
     */
    nodelink;
    /**
     * Bilibili specific configuration.
     * @internal
     */
    config;
    /**
     * Regular expression patterns for identifying Bilibili URLs.
     * @public
     */
    patterns = [
        /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?video\/(BV[a-zA-Z0-9]+|av\d+)/,
        /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?bangumi\/play\/(ep|ss)(\d+)/,
        /^https?:\/\/(?:www\.)?bilibili\.com\/(?:[a-zA-Z]{2}\/)?audio\/(au|am)(\d+)/,
        /^https?:\/\/live\.bilibili\.com\/(\d+)/,
        /^https?:\/\/space\.bilibili\.com\/(\d+)/,
        /^https?:\/\/(?:www\.)?b23\.tv\/.+/i,
        /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?video\/(\d+|BV[a-zA-Z0-9]+|av\d+)/,
        /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?play\/(\d+)(?:\/(\d+))?/,
        /^https?:\/\/(?:www\.)?bilibili\.tv\/(?:[a-zA-Z]{2}\/)?space\/(\d+)/
    ];
    /**
     * Search term prefixes recognized by this source.
     * @public
     */
    searchTerms = ['bilisearch', 'bilibili'];
    /**
     * Priority score for source selection.
     * @public
     */
    priority = 100;
    /**
     * Cached WBI mixin key for signature generation.
     * @internal
     */
    wbiKeys = null;
    /**
     * Expiration timestamp for the cached WBI key.
     * @internal
     */
    wbiKeysExpiry = 0;
    /**
     * Buvid3 identifier for cookies.
     * @internal
     */
    buvid3;
    /**
     * Buvid4 identifier for cookies.
     * @internal
     */
    buvid4;
    /**
     * SESSDATA cookie string.
     * @internal
     */
    cookie;
    /**
     * Constructs a new BilibiliSource instance.
     * @param nodelink - The worker context.
     */
    constructor(nodelink) {
        this.nodelink = nodelink;
        this.config = (nodelink.options.sources?.bilibili || {
            enabled: false,
            sessdata: ''
        });
        this.buvid3 = this.generateBuvid3();
        this.buvid4 = this.generateBuvid4();
        this.cookie = this.config.sessdata ? `SESSDATA=${this.config.sessdata}` : '';
        this.streamCapabilities = {
            heavyByDefault: true,
            protocols: ['https'],
            formats: ['mp4', 'm4a', 'mp3'],
            codecs: ['aac', 'mpeg']
        };
    }
    streamCapabilities;
    /**
     * Generates a random buvid3 identifier.
     * @returns A 32-character random string.
     * @internal
     */
    generateBuvid3() {
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
        let result = '';
        for (let i = 0; i < 32; i++) {
            result += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return result;
    }
    /**
     * Generates a random buvid4 identifier.
     * @returns A 36-character random string.
     * @internal
     */
    generateBuvid4() {
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
        let result = '';
        for (let i = 0; i < 36; i++) {
            result += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return result;
    }
    /**
     * Constructs the full cookie header for API requests.
     * @returns A semicolon-separated cookie string.
     * @internal
     */
    buildCookieHeader() {
        const baseCookie = `buvid3=${this.buvid3}; buvid4=${this.buvid4}; CURRENT_FNVAL=4048`;
        return this.cookie ? `${baseCookie}; ${this.cookie}` : baseCookie;
    }
    /**
     * Performs source-level initialization.
     * @returns A promise resolving to true.
     * @public
     */
    async setup() {
        logger('info', 'Sources', 'Loaded Bilibili source (Video, Audio, Live, Space, Lyrics, Login).');
        return true;
    }
    /**
     * Fetches and caches WBI keys for API signing.
     * @returns A promise resolving to the mixin key.
     * @internal
     */
    async _getWbiKeys() {
        if (this.wbiKeys && Date.now() < this.wbiKeysExpiry) {
            return this.wbiKeys;
        }
        const cm = this.nodelink.credentialManager;
        const cachedKeys = cm?.get('bilibili_wbi_keys');
        if (cachedKeys) {
            this.wbiKeys = cachedKeys;
            this.wbiKeysExpiry = Date.now() + 1000 * 60 * 60;
            return this.wbiKeys;
        }
        const res = await makeRequest('https://api.bilibili.com/x/web-interface/nav', {
            method: 'GET',
            headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
            proxy: this.config.network?.proxy
        });
        const body = res.body;
        if (res.error || !body?.data?.wbi_img) {
            throw new Error(`Failed to fetch WBI keys: ${res.error || 'No data'}`);
        }
        const { img_url, sub_url } = body.data.wbi_img;
        const imgKey = img_url.slice(img_url.lastIndexOf('/') + 1, img_url.lastIndexOf('.'));
        const subKey = sub_url.slice(sub_url.lastIndexOf('/') + 1, sub_url.lastIndexOf('.'));
        const rawKey = imgKey + subKey;
        let mixinKey = '';
        for (const index of MIXIN_KEY_ENC_TAB) {
            const char = rawKey[index];
            if (char)
                mixinKey += char;
        }
        this.wbiKeys = mixinKey.slice(0, 32);
        this.wbiKeysExpiry = Date.now() + 1000 * 60 * 60;
        cm?.set('bilibili_wbi_keys', this.wbiKeys, 1000 * 60 * 60);
        return this.wbiKeys;
    }
    /**
     * Signs a set of parameters with a WBI mixin key.
     * @param params - The query parameters to sign.
     * @param mixinKey - The mixin key.
     * @returns A signed query string.
     * @internal
     */
    _signWbi(params, mixinKey) {
        const currTime = Math.round(Date.now() / 1000);
        const newParams = {
            ...params,
            wts: currTime
        };
        const query = Object.keys(newParams)
            .sort()
            .map((key) => {
            const val = newParams[key];
            const value = (val !== undefined && val !== null ? val.toString() : '').replace(/[!'()*]/g, '');
            return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
        })
            .join('&');
        const w_rid = crypto
            .createHash('md5')
            .update(query + mixinKey)
            .digest('hex');
        return `${query}&w_rid=${w_rid}`;
    }
    /**
     * Executes a catalog search on Bilibili.
     * Falls back from video-only search to all-type search if needed.
     * @param query - The search query.
     * @returns A promise resolving to the search result payload.
     * @public
     */
    async search(query) {
        try {
            let body = null;
            const cookie = this.buildCookieHeader();
            const searchResponse = await makeRequest(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}`, {
                method: 'GET',
                headers: {
                    ...HEADERS,
                    Cookie: cookie,
                    Referer: 'https://search.bilibili.com/'
                },
                proxy: this.config.network?.proxy
            });
            body = searchResponse.body;
            if (!body?.data ||
                !body.data.result ||
                !Array.isArray(body.data.result) ||
                body.data.result.length === 0) {
                const allSearchResponse = await makeRequest(`https://api.bilibili.com/x/web-interface/search/all/v2?keyword=${encodeURIComponent(query)}`, {
                    method: 'GET',
                    headers: {
                        ...HEADERS,
                        Cookie: cookie,
                        Referer: 'https://search.bilibili.com/'
                    },
                    proxy: this.config.network?.proxy
                });
                body = allSearchResponse.body;
            }
            const results = body?.data?.result || [];
            let videos = [];
            if (results.length > 0) {
                const first = results[0];
                if (first.type === 'video') {
                    videos = results;
                }
                else {
                    const videoSection = results.find((r) => r.result_type === 'video');
                    if (Array.isArray(videoSection?.data)) {
                        videos = videoSection.data;
                    }
                }
            }
            if (!videos?.length) {
                return { loadType: 'empty', data: {} };
            }
            const tracks = [];
            const limit = this.nodelink.options.search.maxResults || 10;
            for (const item of videos.slice(0, limit)) {
                const durationMs = parseDurationMs(item.duration);
                const bvid = String(item.bvid || '');
                const trackInfo = {
                    identifier: bvid,
                    isSeekable: true,
                    author: String(item.author || 'Unknown'),
                    length: durationMs,
                    isStream: false,
                    position: 0,
                    title: String(item.title || 'Unknown').replace(/<[^>]*>/g, ''),
                    uri: String(item.arcurl || `https://www.bilibili.com/video/${bvid}`),
                    artworkUrl: String(item.pic || '').startsWith('//')
                        ? `https:${item.pic}`
                        : String(item.pic || ''),
                    isrc: null,
                    sourceName: 'bilibili'
                };
                tracks.push({
                    encoded: encodeTrack({ ...trackInfo, details: [] }),
                    info: trackInfo,
                    pluginInfo: { aid: item.aid, cid: item.cid || 0 }
                });
            }
            return { loadType: 'search', data: tracks };
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return { loadType: 'error', exception: { message, severity: 'fault' } };
        }
    }
    /**
     * Resolves Bilibili short URLs (b23.tv) via redirection analysis.
     * @param shortUrl - The short URL.
     * @returns A promise resolving to the canonical URL.
     * @public
     */
    async resolveShortUrl(shortUrl) {
        try {
            const parsed = new URL(shortUrl);
            if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
                (parsed.hostname !== 'b23.tv' && parsed.hostname !== 'www.b23.tv')) {
                return shortUrl;
            }
            const res = await makeRequest(parsed.href, {
                method: 'GET',
                headers: HEADERS,
                maxRedirects: 3,
                timeout: 5000,
                proxy: this.config.network?.proxy,
                shouldFollowRedirect: (nextUrl) => {
                    return ((nextUrl.protocol === 'https:' || nextUrl.protocol === 'http:') &&
                        (nextUrl.hostname === 'b23.tv' ||
                            nextUrl.hostname === 'www.b23.tv' ||
                            nextUrl.hostname === 'bilibili.com' ||
                            nextUrl.hostname.endsWith('.bilibili.com') ||
                            nextUrl.hostname === 'bilibili.tv' ||
                            nextUrl.hostname.endsWith('.bilibili.tv')));
                }
            });
            if (typeof res.body === 'string') {
                const match = res.body.match(/rel=["']canonical["'][^>]+href=["']([^"']+)["']/);
                if (match?.[1]) {
                    try {
                        const canonicalUrl = new URL(match[1]);
                        if ((canonicalUrl.protocol === 'https:' ||
                            canonicalUrl.protocol === 'http:') &&
                            (canonicalUrl.hostname === 'bilibili.com' ||
                                canonicalUrl.hostname.endsWith('.bilibili.com') ||
                                canonicalUrl.hostname === 'bilibili.tv' ||
                                canonicalUrl.hostname.endsWith('.bilibili.tv'))) {
                            return canonicalUrl.href;
                        }
                    }
                    catch {
                        return shortUrl;
                    }
                }
            }
            return shortUrl;
        }
        catch (error) {
            logger('warn', 'Bilibili', `Short URL resolution failed: ${error instanceof Error ? error.message : String(error)}`);
            return shortUrl;
        }
    }
    /**
     * Extracts the page index ('p' parameter) from a Bilibili URL.
     * @internal
     */
    extractPageParameter(url) {
        const pageMatch = url.match(/[?&]p=(\d+)/);
        if (pageMatch) {
            const val = pageMatch[1];
            return val ? Number.parseInt(val, 10) : 0;
        }
        return 0;
    }
    /**
     * Builds a single track response from video metadata.
     * @internal
     */
    loadSingleVideo(videoData) {
        const trackInfo = {
            identifier: videoData.bvid,
            isSeekable: true,
            author: videoData.owner.name,
            length: videoData.duration * 1000,
            isStream: false,
            position: 0,
            title: videoData.title,
            uri: `https://www.bilibili.com/video/${videoData.bvid}`,
            artworkUrl: videoData.pic,
            isrc: null,
            sourceName: 'bilibili'
        };
        return {
            loadType: 'track',
            data: {
                encoded: encodeTrack({ ...trackInfo, details: [] }),
                info: trackInfo,
                pluginInfo: {
                    aid: videoData.aid,
                    cid: videoData.cid,
                    bvid: videoData.bvid
                }
            }
        };
    }
    /**
     * Builds a single track response from a specific page of a multi-page video.
     * @internal
     */
    loadVideoPage(videoData, pageIndex) {
        const pages = videoData.pages || [];
        const pageData = pages[pageIndex];
        if (!pageData) {
            return this.loadSingleVideo(videoData);
        }
        const trackInfo = {
            identifier: `${videoData.bvid}?p=${pageData.page}`,
            isSeekable: true,
            author: videoData.owner.name,
            length: pageData.duration * 1000,
            isStream: false,
            position: 0,
            title: `${videoData.title} - ${pageData.part}`,
            uri: `https://www.bilibili.com/video/${videoData.bvid}?p=${pageData.page}`,
            artworkUrl: videoData.pic,
            isrc: null,
            sourceName: 'bilibili'
        };
        return {
            loadType: 'track',
            data: {
                encoded: encodeTrack({ ...trackInfo, details: [] }),
                info: trackInfo,
                pluginInfo: {
                    aid: videoData.aid,
                    cid: pageData.cid,
                    bvid: videoData.bvid,
                    page: pageData.page
                }
            }
        };
    }
    /**
     * Builds a playlist response from all pages of a multi-page video.
     * @internal
     */
    loadVideoAnthology(videoData) {
        const pages = videoData.pages || [];
        const tracks = pages.map((page) => {
            const trackInfo = {
                identifier: `${videoData.bvid}?p=${page.page}`,
                isSeekable: true,
                author: videoData.owner.name,
                length: page.duration * 1000,
                isStream: false,
                position: 0,
                title: `${videoData.title} - ${page.part}`,
                uri: `https://www.bilibili.com/video/${videoData.bvid}?p=${page.page}`,
                artworkUrl: videoData.pic,
                isrc: null,
                sourceName: 'bilibili'
            };
            return {
                encoded: encodeTrack({ ...trackInfo, details: [] }),
                info: trackInfo,
                pluginInfo: {
                    aid: videoData.aid,
                    cid: page.cid,
                    bvid: videoData.bvid,
                    page: page.page
                }
            };
        });
        return {
            loadType: 'playlist',
            data: {
                info: { name: videoData.title, selectedTrack: 0 },
                tracks,
                pluginInfo: {}
            }
        };
    }
    /**
     * Validates if a parsed URL targets an official Bilibili TV domain.
     * @internal
     */
    _isBilibiliTvUrl(url) {
        return ((url.protocol === 'https:' || url.protocol === 'http:') &&
            (url.hostname === 'bilibili.tv' || url.hostname === 'www.bilibili.tv') &&
            url.port === '' &&
            url.username === '' &&
            url.password === '');
    }
    /**
     * Safely parses JSON state from a Bilibili TV webpage without code evaluation.
     * @internal
     */
    _parseInitialState(rawState) {
        try {
            let trimmed = rawState.trim();
            if (trimmed.endsWith(';')) {
                trimmed = trimmed.slice(0, -1).trim();
            }
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
            return null;
        }
        catch {
            try {
                const start = rawState.indexOf('{');
                const end = rawState.lastIndexOf('}');
                if (start !== -1 && end > start) {
                    const jsonSub = rawState.slice(start, end + 1);
                    const parsed = JSON.parse(jsonSub);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        return parsed;
                    }
                }
            }
            catch {
                return null;
            }
            return null;
        }
    }
    /**
     * Extracts initial state from a Bilibili TV webpage.
     * @param url - Webpage URL.
     * @returns Parsed state object or null.
     * @internal
     */
    async _fetchBilibiliTvState(url) {
        try {
            const parsedUrl = new URL(url);
            if (!this._isBilibiliTvUrl(parsedUrl)) {
                return null;
            }
            const res = await http1makeRequest(parsedUrl.href, {
                method: 'GET',
                headers: {
                    ...HEADERS,
                    'Accept-Language': 'en-US,en;q=0.9',
                    Referer: 'https://www.bilibili.tv/'
                },
                proxy: this.config.network?.proxy,
                shouldFollowRedirect: (nextUrl) => this._isBilibiliTvUrl(nextUrl)
            });
            const html = String(res.body || '');
            const stateMatch = html.match(/<script>\s*window\.__initialState\s*=\s*([\s\S]*?)<\/script>/i);
            if (stateMatch?.[1]) {
                return this._parseInitialState(stateMatch[1]);
            }
            return null;
        }
        catch {
            return null;
        }
    }
    /**
     * Resolves a Bilibili URL into a track or collection.
     * Supports Videos, Bangumis, Audios, Live rooms, and Space search.
     * @param url - The absolute Bilibili URL.
     * @returns A promise resolving to the resolution result.
     * @public
     */
    async resolve(url) {
        if (/^https?:\/\/(?:www\.)?b23\.tv\//i.test(url)) {
            url = await this.resolveShortUrl(url);
        }
        const patTvVideo = this.patterns[6];
        const tvVideoMatch = patTvVideo ? url.match(patTvVideo) : null;
        if (tvVideoMatch) {
            try {
                const state = (await this._fetchBilibiliTvState(url));
                const archive = state?.ugc?.archive;
                if (!archive) {
                    return { loadType: 'empty', data: {} };
                }
                const trackInfo = {
                    identifier: `tv:${archive.aid}`,
                    isSeekable: true,
                    author: archive.uploader?.name || 'Unknown',
                    length: (archive.duration || 0) * 1000,
                    isStream: false,
                    position: 0,
                    title: archive.title || 'Unknown',
                    uri: `https://www.bilibili.tv/en/video/${archive.aid}`,
                    artworkUrl: archive.cover || '',
                    isrc: null,
                    sourceName: 'bilibili'
                };
                return {
                    loadType: 'track',
                    data: {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: {
                            aid: archive.aid,
                            isBilibiliTv: true
                        }
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const patTvPlay = this.patterns[7];
        const tvPlayMatch = patTvPlay ? url.match(patTvPlay) : null;
        if (tvPlayMatch) {
            try {
                const state = (await this._fetchBilibiliTvState(url));
                const season = state?.ogv?.season;
                const episodes = state?.ogv?.sectionsList?.[0]?.episodes || [];
                if (!episodes.length) {
                    return { loadType: 'empty', data: {} };
                }
                const seasonId = season?.season_id || tvPlayMatch[1] || '';
                const seasonTitle = season?.title || 'Bilibili Season';
                const tracks = episodes.map((ep) => {
                    const epTitle = ep.title_display || ep.short_title_display || 'Episode';
                    const fullTitle = `${seasonTitle} - ${epTitle}`;
                    const trackInfo = {
                        identifier: `tv:ep:${ep.episode_id}`,
                        isSeekable: true,
                        author: seasonTitle,
                        length: 0,
                        isStream: false,
                        position: 0,
                        title: fullTitle,
                        uri: `https://www.bilibili.tv/en/play/${seasonId}/${ep.episode_id}`,
                        artworkUrl: ep.cover || season?.cover || '',
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: {
                            ep_id: ep.episode_id,
                            isBilibiliTv: true,
                            type: 'ogv'
                        }
                    };
                });
                return {
                    loadType: 'playlist',
                    data: {
                        info: { name: seasonTitle, selectedTrack: 0 },
                        tracks,
                        pluginInfo: {}
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const patTvSpace = this.patterns[8];
        const tvSpaceMatch = patTvSpace ? url.match(patTvSpace) : null;
        if (tvSpaceMatch) {
            try {
                const state = (await this._fetchBilibiliTvState(url));
                const videoList = state?.space?.spaceVideo?.videoList || [];
                if (!videoList.length) {
                    return { loadType: 'empty', data: {} };
                }
                const firstAuthor = videoList[0]?.author?.nickname || 'Unknown';
                const tracks = videoList.map((item) => {
                    const durationMs = parseDurationMs(item.duration);
                    const trackInfo = {
                        identifier: `tv:${item.aid}`,
                        isSeekable: true,
                        author: item.author?.nickname || firstAuthor,
                        length: durationMs,
                        isStream: false,
                        position: 0,
                        title: item.title || 'Unknown',
                        uri: `https://www.bilibili.tv/en/video/${item.aid}`,
                        artworkUrl: item.cover || '',
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: {
                            aid: item.aid,
                            isBilibiliTv: true
                        }
                    };
                });
                return {
                    loadType: 'playlist',
                    data: {
                        info: { name: `Uploads by ${firstAuthor}`, selectedTrack: 0 },
                        tracks,
                        pluginInfo: {}
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const pat0 = this.patterns[0];
        const videoMatch = pat0 ? url.match(pat0) : null;
        if (videoMatch) {
            const bvidOrAvid = videoMatch[1];
            if (!bvidOrAvid)
                return { loadType: 'empty', data: {} };
            const requestedPage = this.extractPageParameter(url);
            try {
                let apiUrl = 'https://api.bilibili.com/x/web-interface/view?';
                apiUrl += bvidOrAvid.startsWith('BV')
                    ? `bvid=${bvidOrAvid}`
                    : `aid=${bvidOrAvid.substring(2)}`;
                const res = await makeRequest(apiUrl, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0) {
                    throw new Error(`API Error: ${body?.message || 'Video not found'}`);
                }
                const data = body.data;
                if (!data)
                    throw new Error('No data returned from video API.');
                const pages = data.pages || [];
                if (pages.length > 1) {
                    if (requestedPage > 0)
                        return this.loadVideoPage(data, requestedPage - 1);
                    return this.loadVideoAnthology(data);
                }
                return this.loadSingleVideo(data);
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const pat1 = this.patterns[1];
        const bangumiMatch = pat1 ? url.match(pat1) : null;
        if (bangumiMatch) {
            const type = bangumiMatch[1];
            const id = bangumiMatch[2];
            if (!type || !id)
                return { loadType: 'empty', data: {} };
            try {
                const apiUrl = type === 'ep'
                    ? `https://api.bilibili.com/pgc/view/web/season?ep_id=${id}`
                    : `https://api.bilibili.com/pgc/view/web/season?season_id=${id}`;
                const res = await makeRequest(apiUrl, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0)
                    throw new Error(`Bangumi API Error: ${body?.message}`);
                const result = body.result;
                if (!result)
                    throw new Error('No result returned from bangumi API.');
                const tracks = result.episodes.map((ep) => {
                    const trackInfo = {
                        identifier: `ep${ep.id}`,
                        isSeekable: true,
                        author: result.season_title,
                        length: ep.duration,
                        isStream: false,
                        position: 0,
                        title: ep.long_title
                            ? `${ep.title} - ${ep.long_title}`
                            : ep.title,
                        uri: ep.link,
                        artworkUrl: ep.cover,
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: {
                            aid: ep.aid,
                            cid: ep.cid,
                            ep_id: ep.id,
                            bvid: ep.bvid
                        }
                    };
                });
                if (type === 'ep') {
                    const target = tracks.find((t) => String(t.pluginInfo.ep_id) === id);
                    if (target)
                        return { loadType: 'track', data: target };
                }
                return {
                    loadType: 'playlist',
                    data: {
                        info: { name: result.season_title, selectedTrack: 0 },
                        tracks,
                        pluginInfo: {}
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const pat2 = this.patterns[2];
        const audioMatch = pat2 ? url.match(pat2) : null;
        if (audioMatch) {
            const type = audioMatch[1];
            const id = audioMatch[2];
            if (!type || !id)
                return { loadType: 'empty', data: {} };
            try {
                if (type === 'au') {
                    const res = await makeRequest(`https://www.bilibili.com/audio/music-service-c/web/song/info?sid=${id}`, {
                        method: 'GET',
                        headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                        proxy: this.config.network?.proxy
                    });
                    const body = res.body;
                    if (body?.code !== 0)
                        throw new Error(`Audio API Error: ${body?.msg}`);
                    const data = body.data;
                    if (!data)
                        throw new Error('No data returned from audio API.');
                    const trackInfo = {
                        identifier: `au${data.id}`,
                        isSeekable: true,
                        author: data.uname,
                        length: data.duration * 1000,
                        isStream: false,
                        position: 0,
                        title: data.title,
                        uri: `https://www.bilibili.com/audio/au${data.id}`,
                        artworkUrl: data.cover,
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        loadType: 'track',
                        data: {
                            encoded: encodeTrack({ ...trackInfo, details: [] }),
                            info: trackInfo,
                            pluginInfo: { sid: data.id, type: 'audio' }
                        }
                    };
                }
                const albumResRaw = await makeRequest(`https://www.bilibili.com/audio/music-service-c/web/song/of-menu?sid=${id}&pn=1&ps=100`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const albumRes = albumResRaw.body;
                if (albumRes?.code !== 0)
                    throw new Error(`Album API Error: ${albumRes?.msg}`);
                const tracks = (albumRes.data?.data || []).map((song) => {
                    const trackInfo = {
                        identifier: `au${song.id}`,
                        isSeekable: true,
                        author: song.uname,
                        length: song.duration * 1000,
                        isStream: false,
                        position: 0,
                        title: song.title,
                        uri: `https://www.bilibili.com/audio/au${song.id}`,
                        artworkUrl: song.cover,
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: { sid: song.id, type: 'audio' }
                    };
                });
                const infoResRaw = await makeRequest(`https://www.bilibili.com/audio/music-service-c/web/menu/info?sid=${id}`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const infoRes = infoResRaw.body;
                return {
                    loadType: 'playlist',
                    data: {
                        info: {
                            name: infoRes?.data?.title || 'Bilibili Album',
                            selectedTrack: 0
                        },
                        tracks,
                        pluginInfo: {}
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const pat3 = this.patterns[3];
        const liveMatch = pat3 ? url.match(pat3) : null;
        if (liveMatch) {
            const id = liveMatch[1];
            if (!id)
                return { loadType: 'empty', data: {} };
            try {
                const res = await makeRequest(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${id}`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0)
                    throw new Error(`Live API Error: ${body?.msg}`);
                if (body.data?.live_status !== 1)
                    throw new Error('Room is not live.');
                const data = body.data;
                if (!data)
                    throw new Error('No data returned from live API.');
                const trackInfo = {
                    identifier: `live${data.room_id}`,
                    isSeekable: false,
                    author: `Room ${data.room_id}`,
                    length: 0,
                    isStream: true,
                    position: 0,
                    title: data.title,
                    uri: `https://live.bilibili.com/${data.room_id}`,
                    artworkUrl: data.user_cover,
                    isrc: null,
                    sourceName: 'bilibili'
                };
                return {
                    loadType: 'track',
                    data: {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: { room_id: data.room_id, type: 'live' }
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        const pat4 = this.patterns[4];
        const spaceMatch = pat4 ? url.match(pat4) : null;
        if (spaceMatch) {
            const mid = spaceMatch[1];
            if (!mid)
                return { loadType: 'empty', data: {} };
            try {
                const mixinKey = await this._getWbiKeys();
                const queryParams = this._signWbi({ mid, ps: 30, tid: 0, keyword: '', order: 'pubdate' }, mixinKey);
                const res = await makeRequest(`https://api.bilibili.com/x/space/wbi/arc/search?${queryParams}`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0)
                    throw new Error(`Space API Error: ${body?.message}`);
                const list = body.data?.list?.vlist;
                if (!list?.length)
                    return { loadType: 'empty', data: {} };
                const tracks = list.map((item) => {
                    const durationMs = parseDurationMs(item.length);
                    const bvid = String(item.bvid || '');
                    const trackInfo = {
                        identifier: bvid,
                        isSeekable: true,
                        author: String(item.author || 'Unknown'),
                        length: durationMs,
                        isStream: false,
                        position: 0,
                        title: String(item.title || 'Unknown'),
                        uri: `https://www.bilibili.com/video/${bvid}`,
                        artworkUrl: String(item.pic || ''),
                        isrc: null,
                        sourceName: 'bilibili'
                    };
                    return {
                        encoded: encodeTrack({ ...trackInfo, details: [] }),
                        info: trackInfo,
                        pluginInfo: { aid: item.aid, bvid: item.bvid, cid: 0 }
                    };
                });
                const firstAuthor = String(list[0]?.author || 'Unknown');
                return {
                    loadType: 'playlist',
                    data: {
                        info: { name: `Uploads by ${firstAuthor}`, selectedTrack: 0 },
                        tracks,
                        pluginInfo: {}
                    }
                };
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                return { loadType: 'error', exception: { message, severity: 'fault' } };
            }
        }
        return { loadType: 'empty', data: {} };
    }
    /**
     * Resolves a playable stream URL for a Bilibili resource.
     * Handles Audio, Live, and Video types with dynamic signing.
     * @param track - Metadata of the track.
     * @returns A promise resolving to the playable stream result.
     * @public
     */
    async getTrackUrl(track) {
        try {
            const pluginInfo = track
                .pluginInfo;
            if (pluginInfo?.isBilibiliTv || track.identifier.startsWith('tv:')) {
                const isEp = pluginInfo?.type === 'ogv' || track.identifier.startsWith('tv:ep:');
                const epId = pluginInfo?.ep_id ||
                    (isEp ? track.identifier.replace('tv:ep:', '') : null);
                const aid = pluginInfo?.aid || track.identifier.replace('tv:', '');
                const playUrlEndpoint = epId
                    ? `https://api.bilibili.tv/intl/gateway/web/playurl?ep_id=${epId}&device=wap&platform=web&qn=64&s_locale=en_US&type=0`
                    : `https://api.bilibili.tv/intl/gateway/web/playurl?aid=${aid}&device=wap&platform=web&qn=64&s_locale=en_US&type=0`;
                let res = await http1makeRequest(playUrlEndpoint, {
                    method: 'GET',
                    headers: {
                        ...HEADERS,
                        Referer: 'https://www.bilibili.tv/'
                    },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                let audioUrl = body?.data?.playurl?.audio_resource?.[0]?.url ||
                    body?.data?.playurl?.audio_resource?.[0]?.backup_url?.[0] ||
                    body?.data?.playurl?.video?.[0]?.video_resource?.[0]?.url;
                if (!audioUrl) {
                    const mEndpoint = epId
                        ? `https://api.bilibili.tv/intl/gateway/m/playurl?ep_id=${epId}&device=wap&platform=web&qn=64&s_locale=en_US&type=0`
                        : `https://api.bilibili.tv/intl/gateway/m/playurl?aid=${aid}&device=wap&platform=web&qn=64&s_locale=en_US&type=0`;
                    res = await http1makeRequest(mEndpoint, {
                        method: 'GET',
                        headers: {
                            ...HEADERS,
                            Referer: 'https://www.bilibili.tv/'
                        },
                        proxy: this.config.network?.proxy
                    });
                    const mBody = res.body;
                    audioUrl =
                        mBody?.data?.result?.video_info?.stream_list?.[0]?.durl_video
                            ?.segment?.[0]?.url;
                }
                if (!audioUrl) {
                    throw new Error(`Failed to get Bilibili TV stream: ${body?.message || 'No stream available'}`);
                }
                return {
                    url: audioUrl,
                    protocol: 'https',
                    format: audioUrl.includes('.m4s') || audioUrl.includes('.m4a')
                        ? 'm4a'
                        : 'mp4',
                    additionalData: {
                        headers: {
                            ...HEADERS,
                            Referer: 'https://www.bilibili.tv/'
                        }
                    }
                };
            }
            const isAudio = pluginInfo?.type === 'audio' || track.identifier.startsWith('au');
            const isLive = pluginInfo?.type === 'live' || track.identifier.startsWith('live');
            if (isAudio) {
                const sid = pluginInfo?.sid || track.identifier.replace('au', '');
                const res = await makeRequest(`https://www.bilibili.com/audio/music-service-c/web/url?sid=${sid}`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0 || !body.data?.cdns?.[0]) {
                    throw new Error('Failed to get audio stream.');
                }
                return {
                    url: body.data.cdns[0] || '',
                    protocol: 'https',
                    format: 'mp3'
                };
            }
            if (isLive) {
                const roomId = pluginInfo?.room_id || track.identifier.replace('live', '');
                const res = await makeRequest(`https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${roomId}&protocol=0,1&format=0,2&codec=0,1&qn=10000&platform=web&pt=web&no_playurl=0&mask=0`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0 ||
                    !body.data?.playurl_info) {
                    throw new Error('Failed to get live stream info.');
                }
                const playurlInfo = body.data.playurl_info;
                const streams = playurlInfo.playurl.stream;
                let targetFormat = null;
                let formatType = 'flv';
                let protocol = 'http';
                for (const stream of streams) {
                    if (stream.protocol_name === 'http_stream') {
                        const fmt = stream.format.find((f) => f.format_name === 'flv');
                        if (fmt?.codec?.[0]) {
                            targetFormat = fmt.codec[0] ?? null;
                            formatType = 'flv';
                            protocol = 'http';
                            break;
                        }
                    }
                }
                if (!targetFormat) {
                    for (const stream of streams) {
                        const fmt = stream.format[0];
                        if (fmt?.codec?.[0]) {
                            targetFormat = fmt.codec[0] ?? null;
                            formatType = fmt.format_name === 'ts' ? 'mpegts' : fmt.format_name;
                            protocol = stream.protocol_name === 'http_hls' ? 'hls' : 'http';
                            break;
                        }
                    }
                }
                if (targetFormat) {
                    const urlInfo = targetFormat.url_info[0];
                    if (urlInfo) {
                        return {
                            url: `${urlInfo.host}${targetFormat.base_url}${urlInfo.extra}`,
                            protocol,
                            format: formatType,
                            additionalData: {
                                headers: {
                                    ...HEADERS,
                                    Cookie: this.buildCookieHeader(),
                                    Referer: `https://live.bilibili.com/${roomId}`
                                }
                            }
                        };
                    }
                }
                throw new Error('No supported stream format found.');
            }
            let cid = pluginInfo?.cid;
            const bvid = pluginInfo?.bvid ||
                track.identifier.split('?')[0] ||
                '';
            if (!cid) {
                const res = await makeRequest(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
                    method: 'GET',
                    headers: { ...HEADERS, Cookie: this.buildCookieHeader() },
                    proxy: this.config.network?.proxy
                });
                const body = res.body;
                if (body?.code !== 0 || !body.data) {
                    throw new Error('Failed to fetch video metadata for stream.');
                }
                const pMatch = track.identifier.match(/\?p=(\d+)/);
                const pageIndex = pMatch ? Number.parseInt(pMatch[1] || '1', 10) : 1;
                const page = body.data.pages?.find((p) => p.page === pageIndex);
                cid = page ? page.cid : body.data.cid;
            }
            const mixinKey = await this._getWbiKeys();
            const queryParams = this._signWbi({ bvid, cid, qn: 120, fnval: 16 }, mixinKey);
            const res = await makeRequest(`https://api.bilibili.com/x/player/wbi/playurl?${queryParams}`, {
                method: 'GET',
                headers: {
                    ...HEADERS,
                    Referer: 'https://www.bilibili.com/',
                    Cookie: this.buildCookieHeader()
                },
                proxy: this.config.network?.proxy
            });
            const body = res.body;
            if (body?.code !== 0 || !body.data) {
                throw new Error(`Playurl API Error: ${body?.message}`);
            }
            const { durl, dash } = body.data;
            let streamUrl = null;
            let backupUrls = [];
            let type = 'mp4';
            if (dash) {
                if (dash.audio?.[0]) {
                    streamUrl =
                        dash.audio[0].base_url || dash.audio[0].backup_url?.[0] || null;
                    backupUrls = (dash.audio[0].backup_url || []).filter((u) => Boolean(u) && u !== streamUrl);
                    type = 'm4a';
                }
                else if (dash.video?.[0]) {
                    streamUrl =
                        dash.video[0].base_url || dash.video[0].backup_url?.[0] || null;
                    backupUrls = (dash.video[0].backup_url || []).filter((u) => Boolean(u) && u !== streamUrl);
                    type = 'mp4';
                }
            }
            else if (durl?.[0]) {
                streamUrl = durl[0].url;
                type = 'mp4';
            }
            if (!streamUrl)
                throw new Error('No playable stream found.');
            return {
                url: streamUrl,
                protocol: 'https',
                format: type,
                additionalData: {
                    bvid,
                    cid,
                    backupUrls,
                    headers: {
                        ...HEADERS,
                        Cookie: this.buildCookieHeader()
                    }
                }
            };
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return { exception: { message, severity: 'fault' } };
        }
    }
    /**
     * Loads the audio/video stream from a Bilibili CDN URL.
     * @public
     */
    async loadStream(decodedTrack, url, protocol, additionalData) {
        try {
            let type = decodedTrack.format || 'mp4';
            if (url.includes('.m3u8'))
                type = 'mpegts';
            else if (url.includes('.flv'))
                type = 'flv';
            const headers = {
                ...HEADERS,
                ...additionalData?.headers
            };
            if (protocol === 'hls' || url.includes('.m3u8')) {
                return {
                    stream: new HLSHandler(url, {
                        headers: HEADERS,
                        type: 'mpegts',
                        localAddress: this.nodelink.routePlanner?.getIP?.() || undefined,
                        startTime: additionalData?.startTime || 0,
                        proxy: this.config.network?.proxy
                    }),
                    type: 'mpegts'
                };
            }
            let lastStatus = 'unknown';
            const tryOpenStream = async (targetUrl) => {
                const candidateRes = await http1makeRequest(targetUrl, {
                    method: 'GET',
                    headers,
                    streamOnly: true,
                    proxy: this.config.network?.proxy
                });
                if (!candidateRes.error &&
                    candidateRes.stream &&
                    (candidateRes.statusCode === 200 || candidateRes.statusCode === 206)) {
                    return candidateRes.stream;
                }
                lastStatus = candidateRes.statusCode || candidateRes.error || 'unknown';
                if (candidateRes.stream) {
                    ;
                    candidateRes.stream.destroy?.();
                }
                return null;
            };
            let sourceStream = await tryOpenStream(url);
            if (!sourceStream) {
                const backupUrls = Array.isArray(additionalData?.backupUrls)
                    ? additionalData.backupUrls
                    : [];
                for (const backupUrl of backupUrls) {
                    if (!backupUrl)
                        continue;
                    sourceStream = await tryOpenStream(backupUrl);
                    if (sourceStream)
                        break;
                }
            }
            if (!sourceStream && additionalData?.bvid && additionalData?.cid) {
                const bvid = String(additionalData.bvid);
                const cid = String(additionalData.cid);
                const durlRes = await http1makeRequest(`https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=16&fnval=1`, {
                    method: 'GET',
                    headers: {
                        ...headers,
                        Referer: 'https://www.bilibili.com/'
                    },
                    proxy: this.config.network?.proxy
                });
                const durlBody = typeof durlRes.body === 'string'
                    ? JSON.parse(durlRes.body)
                    : durlRes.body;
                const firstDurl = durlBody?.data?.durl?.[0];
                const fallbackCandidates = [
                    firstDurl?.url,
                    ...(firstDurl?.backup_url || [])
                ].filter((u) => Boolean(u));
                for (const candidateUrl of fallbackCandidates) {
                    sourceStream = await tryOpenStream(candidateUrl);
                    if (sourceStream) {
                        type = 'mp4';
                        break;
                    }
                }
            }
            if (!sourceStream) {
                throw new Error(`Failed to get stream (HTTP ${lastStatus})`);
            }
            const stream = new PassThrough();
            sourceStream.on('data', (chunk) => {
                if (!stream.write(chunk))
                    sourceStream.pause();
            });
            stream.on('drain', () => {
                if (!sourceStream.destroyed)
                    sourceStream.resume();
            });
            sourceStream.on('end', () => {
                if (!stream.writableEnded) {
                    stream.emit('finishBuffering');
                    stream.end();
                }
            });
            sourceStream.on('error', (err) => {
                logger('error', 'Bilibili', `Upstream stream error: ${err.message}`);
                if (!stream.destroyed) {
                    stream.emit('finishBuffering');
                    stream.destroy(err);
                }
            });
            return { stream, type };
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return { exception: { message, severity: 'common' } };
        }
    }
    /**
     * Executes a test variant against the Bilibili source.
     *
     * @param variant - The test variant to execute.
     * @param track - The track information.
     * @param streamSpec - Optional stream validation specifications.
     * @returns A result object detailing resolution and stream state.
     */
    async executeVariant(variant, track, streamSpec) {
        let urlData;
        try {
            urlData = await this.getTrackUrl(track);
        }
        catch (err) {
            return {
                variant: variant.id,
                resolved: false,
                error: err instanceof Error
                    ? err.message
                    : 'Failed to resolve track streaming URL'
            };
        }
        if (!urlData.url) {
            return {
                variant: variant.id,
                resolved: false,
                error: 'Failed to resolve track streaming URL'
            };
        }
        const format = typeof urlData.format === 'string' ? urlData.format : undefined;
        const container = format === 'm4a' ? 'mp4' : format || 'mp4';
        const codec = 'aac';
        if (!streamSpec?.required) {
            return {
                variant: variant.id,
                resolved: true,
                track: urlData.newTrack?.info || track,
                container,
                codec
            };
        }
        const protocol = typeof urlData.protocol === 'string' ? urlData.protocol : undefined;
        let streamResult;
        try {
            streamResult = await this.loadStream(track, urlData.url, protocol, urlData.additionalData);
        }
        catch (err) {
            return {
                variant: variant.id,
                resolved: true,
                error: err instanceof Error ? err.message : 'Failed to load audio stream'
            };
        }
        if ('exception' in streamResult || !streamResult.stream) {
            return {
                variant: variant.id,
                resolved: true,
                error: streamResult.exception?.message || 'Failed to load audio stream'
            };
        }
        return {
            variant: variant.id,
            resolved: true,
            track: urlData.newTrack?.info || track,
            stream: streamResult.stream,
            container,
            codec,
            httpStatus: 200
        };
    }
}
