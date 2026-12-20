import { PassThrough } from 'node:stream';
import { URLSearchParams } from 'node:url';
import { encodeTrack, getBestMatch, http1makeRequest, logger, makeRequest } from '../utils.js';
/**
 * Instagram source implementation.
 *
 * Supports resolving Instagram posts, reels, and audio pages into
 * playable tracks. Post/reel URLs are resolved via the Instagram
 * GraphQL API, while audio pages use a combination of OG metadata
 * extraction, authenticated audio API calls, and mirror track
 * resolution on other sources.
 */
export default class InstagramSource {
    /**
     * Declarative test suite for validating Instagram source behavior.
     */
    static _TESTS = [
        {
            id: 'instagram.reel.stream',
            name: 'Instagram reel direct video/audio stream playback',
            input: {
                type: 'resolve',
                value: 'https://www.instagram.com/reels/Dd7vMRnR6ft/'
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
                        value: 'Salmos'
                    },
                    author: {
                        op: 'matches',
                        value: 'dannyelalff'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 100000,
                    validFormats: [
                        {
                            container: 'mp4',
                            codec: 'aac'
                        }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'instagram.audio.stream',
            name: 'Instagram audio page direct audio stream playback',
            input: {
                type: 'resolve',
                value: 'https://www.instagram.com/reels/audio/2923115364369679/'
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
                        value: 'Bem'
                    },
                    author: {
                        op: 'matches',
                        value: 'Chapéu de Palha'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                },
                stream: {
                    required: true,
                    download: 'complete',
                    minBytes: 100000,
                    validFormats: [
                        {
                            container: 'mp4',
                            codec: 'aac'
                        }
                    ],
                    decodeToEnd: true
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'instagram.reel.singular',
            name: 'Instagram reel resolution using singular reel path',
            input: {
                type: 'resolve',
                value: 'https://www.instagram.com/reel/Dd7vMRnR6ft/'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    title: {
                        op: 'matches',
                        value: 'Salmos'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'instagram.post.standard',
            name: 'Instagram post resolution using standard post path',
            input: {
                type: 'resolve',
                value: 'https://www.instagram.com/p/Dd7vMRnR6ft/'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    title: {
                        op: 'matches',
                        value: 'Salmos'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'instagram.reel.share',
            name: 'Instagram share reel resolution path',
            input: {
                type: 'resolve',
                value: 'https://www.instagram.com/share/reel/Dd7vMRnR6ft/'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    title: {
                        op: 'matches',
                        value: 'Salmos'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        },
        {
            id: 'instagram.search',
            name: 'Instagram search with reel URL query',
            input: {
                type: 'search',
                value: 'https://www.instagram.com/reel/Dd7vMRnR6ft/'
            },
            expect: {
                result: {
                    type: 'track'
                },
                metadata: {
                    title: {
                        op: 'matches',
                        value: 'Salmos'
                    },
                    sourceName: {
                        op: 'equals',
                        value: 'instagram'
                    }
                }
            },
            forbid: {
                resultTypes: ['empty', 'error']
            }
        }
    ];
    /**
     * Runtime worker context used by the source implementation.
     */
    nodelink;
    /**
     * URL patterns supported by this source.
     *
     * @remarks
     * - Index 0: Audio page (`/reels/audio/:id`)
     * - Index 1: Standard post (`/p/:shortcode`, `/tv/:shortcode`, `/share/p/:shortcode`)
     * - Index 2: Reel/short-video (`/reel/:shortcode`, `/reels/:shortcode`, `/share/reel/:shortcode`)
     */
    patterns;
    /**
     * Match priority used by the source manager.
     */
    priority;
    /**
     * Internal API configuration state.
     *
     * Stores CSRF tokens, app IDs, and GraphQL document IDs
     * required to authenticate requests against the Instagram API.
     */
    apiConfig;
    /**
     * Creates a new Instagram source wrapper.
     *
     * @param nodelink - Worker runtime used by the source implementation.
     */
    constructor(nodelink) {
        this.nodelink = nodelink;
        this.patterns = [
            /^https?:\/\/(?:www\.)?instagram\.com\/reels\/audio\/(\d+)/,
            /^https?:\/\/(?:www\.)?instagram\.com\/(?:p|tv|share\/p)\/([\w-]+)/,
            /^https?:\/\/(?:www\.)?instagram\.com\/(?:reels?|share\/reel)\/([\w-]+)/
        ];
        this.priority = 70;
        this.apiConfig = {
            apiUrl: 'https://www.instagram.com/api/graphql',
            audioApiUrl: 'https://www.instagram.com/api/v1/clips/music/',
            csrfToken: null,
            igAppId: null,
            fbLsd: null,
            jazoest: '2957'
        };
        this.streamCapabilities = {
            protocols: ['https', 'http'],
            formats: ['mp4'],
            codecs: ['aac']
        };
    }
    streamCapabilities;
    /**
     * Initializes the Instagram source by fetching API parameters.
     *
     * Attempts to load cached configuration from the CredentialManager
     * first, then falls back to scraping the Instagram homepage for
     * CSRF tokens, app IDs, and LSD tokens.
     *
     * @returns `true` when the source is ready to use, `false` when
     * initialization fails and the source should be considered unavailable.
     */
    async setup() {
        logger('info', 'Sources', 'Checking Instagram API parameters...');
        const cachedConfig = this.nodelink.credentialManager.get('instagram_api_config');
        if (cachedConfig?.csrfToken && cachedConfig.igAppId && cachedConfig.fbLsd) {
            this.apiConfig.csrfToken = cachedConfig.csrfToken;
            this.apiConfig.igAppId = cachedConfig.igAppId;
            this.apiConfig.fbLsd = cachedConfig.fbLsd;
            logger('info', 'Sources', 'Loaded Instagram parameters from CredentialManager.');
            return true;
        }
        try {
            const response = await makeRequest('https://www.instagram.com/', {
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'
                }
            });
            const body = response.body;
            if (typeof body !== 'string' || response.statusCode !== 200) {
                throw new Error(`Failed to fetch Instagram homepage (Status: ${response.statusCode})`);
            }
            const csrfToken = body.match(/"csrf_token":"(.*?)"/)?.[1];
            const igAppId = body.match(/"appId":"(.*?)"/)?.[1];
            const fbLsd = body.match(/"LSD",\[\],{"token":"(.*?)"},/)?.[1] ||
                body.match(/name="lsd" value="(.*?)"/)?.[1] ||
                body.match(/<script\b[^>]*\bid="__eqmc"[^>]*>[^<]*"l":"([^"]+)"/)?.[1];
            if (!csrfToken || !igAppId || !fbLsd) {
                logger('error', 'Sources', 'Could not fetch all required Instagram parameters (CSRF, AppID, LSD). Source will be unavailable.');
                return false;
            }
            this.apiConfig.csrfToken = csrfToken;
            this.apiConfig.igAppId = igAppId;
            this.apiConfig.fbLsd = fbLsd;
            this.nodelink.credentialManager.set('instagram_api_config', {
                csrfToken: this.apiConfig.csrfToken,
                igAppId: this.apiConfig.igAppId,
                fbLsd: this.apiConfig.fbLsd
            }, 24 * 60 * 60 * 1000);
            logger('info', 'Sources', 'Loaded Instagram source.');
            return true;
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger('error', 'Sources', `Instagram setup failed: ${message}. Source will be unavailable.`);
            return false;
        }
    }
    /**
     * Tests whether a URL matches any of the supported Instagram patterns.
     *
     * @param link - Candidate URL to test.
     * @returns `true` when the URL matches a supported Instagram pattern.
     */
    isLinkMatch(link) {
        return this.patterns.some((pattern) => pattern.test(link));
    }
    /**
     * Decodes common HTML entities in a string.
     *
     * @param value - String potentially containing HTML entities.
     * @returns Decoded and trimmed string, or the original falsy value.
     */
    _decodeHtmlEntities(value) {
        if (!value)
            return value;
        return value
            .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
            .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
            .replace(/&/g, '&')
            .replace(/&#39;/g, "'")
            .replace(/"/g, '"')
            .replace(/</g, '<')
            .replace(/>/g, '>')
            .replace(/'/g, "'")
            .replace(/&nbsp;/g, ' ')
            .trim();
    }
    /**
     * Extracts the content attribute from a `<meta>` tag matching a given property.
     *
     * @param html - Raw HTML string to search.
     * @param property - OG/meta property name (e.g., `'og:title'`).
     * @returns Decoded content value, or `null` when the tag is not found.
     */
    _extractMetaContent(html, property) {
        if (!html || !property)
            return null;
        const patterns = [
            new RegExp(`<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']+)["']`, 'i'),
            new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${property}["']`, 'i')
        ];
        for (const pattern of patterns) {
            const match = html.match(pattern);
            if (match?.[1]) {
                return this._decodeHtmlEntities(match[1]);
            }
        }
        return null;
    }
    /**
     * Parses OG title and description to extract audio metadata.
     *
     * Handles both the `Author | Title` format and the
     * `Listen to ... on Instagram and watch reels using ... audio` format.
     *
     * @param ogTitle - OG title string from the audio page.
     * @param ogDescription - OG description string from the audio page.
     * @returns Parsed author, title, and search query.
     */
    _parseAudioOgMetadata(ogTitle, ogDescription) {
        const normalizedOgTitle = (ogTitle || '')
            .replace(/\s+on Instagram$/i, '')
            .trim();
        let author = null;
        let title = null;
        if (normalizedOgTitle.includes(' | ')) {
            const [parsedAuthor, ...titleParts] = normalizedOgTitle.split(' | ');
            author = parsedAuthor?.trim() || null;
            title = titleParts.join(' | ').trim() || null;
        }
        if ((!author || !title) && ogDescription) {
            const descMatch = ogDescription.match(/Listen to (.+?) on Instagram and watch reels using (.+?) audio/i);
            if (descMatch) {
                author ||= descMatch[1]?.trim() || null;
                title ||= descMatch[2]?.trim() || null;
            }
        }
        const normalizedTitle = title || normalizedOgTitle || 'Instagram Audio';
        const searchQuery = [author, title].filter(Boolean).join(' ').trim();
        return {
            author: author || 'User Unknown',
            title: normalizedTitle,
            searchQuery: searchQuery || normalizedTitle
        };
    }
    /**
     * Normalizes text for mirror candidate comparison.
     *
     * Converts to lowercase, strips special characters, and collapses whitespace.
     *
     * @param value - Raw text to normalize.
     * @returns Normalized text suitable for token comparison.
     */
    _normalizeMirrorText(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/[|()[\]{}]/g, ' ')
            .replace(/feat\.?/g, ' ')
            .replace(/ft\.?/g, ' ')
            .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }
    /**
     * Tokenizes normalized text for mirror candidate matching.
     *
     * Filters out common stop words like 'official', 'audio', 'video', etc.
     *
     * @param value - Raw text to tokenize.
     * @returns Array of meaningful tokens.
     */
    _tokenizeMirrorText(value) {
        const ignored = new Set([
            'official',
            'audio',
            'video',
            'lyrics',
            'lyric',
            'prod',
            'version',
            'music'
        ]);
        return this._normalizeMirrorText(value)
            .split(' ')
            .filter((token) => token.length > 1 && !ignored.has(token));
    }
    /**
     * Determines whether a search result candidate is an acceptable mirror
     * for the original Instagram audio track.
     *
     * Uses token-based matching: at least 50% of title tokens must match,
     * and at least one author token must match (when available).
     *
     * @param original - Original Instagram track metadata.
     * @param candidateInfo - Candidate track info from a search result.
     * @returns `true` when the candidate is an acceptable mirror.
     */
    _isMirrorCandidateAcceptable(original, candidateInfo) {
        if (!candidateInfo)
            return false;
        const candidateText = this._normalizeMirrorText(`${candidateInfo.title || ''} ${candidateInfo.author || ''}`);
        const titleTokens = this._tokenizeMirrorText(original.title);
        const authorTokens = original.author && original.author !== 'User Unknown'
            ? this._tokenizeMirrorText(original.author)
            : [];
        if (titleTokens.length > 0) {
            const titleMatches = titleTokens.filter((token) => candidateText.includes(token)).length;
            const minimumTitleMatches = Math.max(1, Math.ceil(titleTokens.length * 0.5));
            if (titleMatches < minimumTitleMatches) {
                return false;
            }
        }
        if (authorTokens.length === 0) {
            return true;
        }
        const authorMatches = authorTokens.filter((token) => candidateText.includes(token)).length;
        return authorMatches > 0;
    }
    /**
     * Fetches audio metadata from an Instagram audio page using OG meta tags.
     *
     * Serves as a lightweight fallback before attempting the authenticated
     * audio API endpoint.
     *
     * @param audioId - Instagram audio cluster ID.
     * @returns Fetch result containing parsed OG metadata or an error.
     */
    async _fetchAudioOgMetadata(audioId) {
        if (!audioId) {
            return {
                data: null,
                exception: { message: 'Audio ID not provided', severity: 'common' }
            };
        }
        const pageUrl = `https://www.instagram.com/reels/audio/${audioId}/`;
        let response = null;
        try {
            response = await makeRequest(pageUrl, {
                method: 'GET',
                headers: {
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'User-Agent': 'facebookexternalhit/1.1'
                },
                disableBodyCompression: true
            });
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return {
                data: null,
                exception: {
                    message: `Failed to fetch Instagram audio page: ${message}`,
                    severity: 'fault'
                }
            };
        }
        const body = response?.body;
        if (response?.statusCode !== 200 || typeof body !== 'string') {
            return {
                data: null,
                exception: {
                    message: `Failed to fetch Instagram audio page. Status: ${response?.statusCode}`,
                    severity: 'common'
                }
            };
        }
        const ogTitle = this._extractMetaContent(body, 'og:title');
        const ogDescription = this._extractMetaContent(body, 'og:description');
        const ogImage = this._extractMetaContent(body, 'og:image');
        if (ogTitle && /^login\s*[•·\-|]/i.test(ogTitle)) {
            return {
                data: null,
                exception: {
                    message: 'Instagram audio page requires login.',
                    severity: 'common'
                }
            };
        }
        if (!ogTitle && !ogDescription) {
            return {
                data: null,
                exception: {
                    message: 'Instagram audio metadata not found in page HTML.',
                    severity: 'common'
                }
            };
        }
        const parsed = this._parseAudioOgMetadata(ogTitle, ogDescription);
        return {
            data: {
                videoUrl: '',
                author: parsed.author || 'User Unknown',
                title: parsed.title || 'Instagram Audio',
                thumbnail: ogImage || '',
                length: -1,
                isStream: false,
                isSeekable: true,
                description: ogDescription || '',
                searchQuery: parsed.searchQuery
            },
            exception: null
        };
    }
    /**
     * Attempts to find a playable mirror track on other sources.
     *
     * Generates multiple search queries from the decoded track metadata,
     * searches using the default source, and applies token-based
     * candidate filtering to find the best match.
     *
     * @param decodedTrack - Original Instagram track metadata.
     * @param preferredQuery - Optional pre-constructed search query to try first.
     * @returns Mirror resolution result with the matched track, or an exception.
     */
    async _resolveAudioMirrorTrack(decodedTrack, preferredQuery = null) {
        const queries = [
            preferredQuery || '',
            `${decodedTrack.author || ''} - ${decodedTrack.title || ''}`.trim(),
            `"${decodedTrack.title || ''}" ${decodedTrack.author || ''}`.trim(),
            `${decodedTrack.title || ''} ${decodedTrack.author || ''}`.trim(),
            `${decodedTrack.author || ''} ${decodedTrack.title || ''}`.trim(),
            decodedTrack.title || '',
            decodedTrack.author || ''
        ].filter(Boolean);
        const triedQueries = new Set();
        for (const query of queries) {
            if (triedQueries.has(query))
                continue;
            triedQueries.add(query);
            let searchResult;
            try {
                searchResult = await this.nodelink.sources.searchWithDefault(query);
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                logger('debug', 'Sources', `Instagram audio mirror lookup failed on search for "${query}": ${message}`);
                continue;
            }
            if (searchResult.loadType !== 'search' ||
                !Array.isArray(searchResult.data) ||
                searchResult.data.length === 0) {
                continue;
            }
            const acceptableMatches = searchResult.data.filter((candidate) => this._isMirrorCandidateAcceptable(decodedTrack, candidate?.info));
            if (acceptableMatches.length === 0) {
                logger('debug', 'Sources', `Rejected low-confidence mirror candidates for "${query}".`);
                continue;
            }
            const bestMatch = getBestMatch(acceptableMatches, decodedTrack) ||
                acceptableMatches[0];
            if (!bestMatch?.info)
                continue;
            const streamInfo = await this.nodelink.sources.getTrackUrl(bestMatch.info);
            if (!streamInfo?.exception) {
                return {
                    newTrack: bestMatch,
                    ...streamInfo
                };
            }
        }
        return {
            exception: {
                message: 'No playable mirror found for Instagram audio.',
                severity: 'fault'
            }
        };
    }
    /**
     * Extracts the content type and identifier from an Instagram URL.
     *
     * @param url - Candidate Instagram URL.
     * @returns Parsed URL info with content type, identifier, and optional path segment.
     */
    _extractInfo(url) {
        if (!url) {
            return {
                id: null,
                error: 'Instagram URL not provided',
                type: null
            };
        }
        for (const [index, pattern] of this.patterns.entries()) {
            const match = url.match(pattern);
            if (match?.[1]) {
                if (index === 0) {
                    return { id: match[1], error: null, type: 'audio' };
                }
                let pathSegment = 'p';
                if (url.includes('/reel/') ||
                    url.includes('/reels/') ||
                    url.includes('/share/reel/')) {
                    pathSegment = 'reel';
                }
                return {
                    id: match[1],
                    error: null,
                    type: 'post',
                    pathSegment: pathSegment
                };
            }
        }
        return {
            id: null,
            error: 'Instagram post/reel/audio ID not found in URL',
            type: null
        };
    }
    /**
     * Converts a numeric Instagram media ID to a base62 shortcode.
     *
     * @param mediaId - Numeric media ID (may contain an underscore suffix).
     * @returns Base62 shortcode, or `null` when conversion fails.
     */
    _getShortcodeFromMediaId(mediaId) {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        let shortcode = '';
        let idStr = String(mediaId);
        if (idStr.includes('_')) {
            idStr = idStr.substring(0, idStr.indexOf('_'));
        }
        try {
            let mediaIdBigInt = BigInt(idStr);
            if (mediaIdBigInt <= 0)
                return null;
            while (mediaIdBigInt > 0) {
                const remainder = mediaIdBigInt % BigInt(64);
                mediaIdBigInt = (mediaIdBigInt - remainder) / BigInt(64);
                shortcode = alphabet.charAt(Number(remainder)) + shortcode;
            }
            return shortcode;
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger('debug', 'Sources', `Could not convert Instagram mediaId "${mediaId}" to shortcode: ${message}`);
            return null;
        }
    }
    /**
     * Fetches audio information from the authenticated Instagram audio API.
     *
     * Supports both original sound info and music info payloads. When the
     * initial response carries no usable audio, retries once with the
     * pagination cursor from `paging_info`, which yields valid items.
     *
     * @param audioId - Instagram audio cluster ID.
     * @returns Fetch result containing audio stream URL and metadata, or an error.
     */
    async _fetchFromAudioAPI(audioId) {
        if (!audioId) {
            return {
                data: null,
                exception: { message: 'Audio ID not provided', severity: 'common' }
            };
        }
        const first = await this._postClipsMusic(audioId);
        if (first.exception || !first.responseData) {
            return {
                data: null,
                exception: first.exception ?? {
                    message: 'Invalid data structure in Audio API JSON response',
                    severity: 'fault'
                }
            };
        }
        let result = this._parseClipsMusicResponse(first.responseData);
        if (!result.data) {
            const maxId = this._extractClipsMusicMaxId(first.responseData);
            if (maxId) {
                logger('debug', 'Sources', `Retrying Instagram audio API with paging cursor for ${audioId}`);
                const second = await this._postClipsMusic(audioId, maxId);
                if (!second.exception && second.responseData) {
                    result = this._parseClipsMusicResponse(second.responseData);
                }
            }
        }
        return result;
    }
    /**
     * Extracts the pagination cursor from a clips music response.
     *
     * @param responseData - Parsed clips music response body.
     * @returns Pagination cursor when present, otherwise `null`.
     */
    _extractClipsMusicMaxId(responseData) {
        const payload = responseData.payload;
        const pagingInfo = (payload?.paging_info ?? responseData.paging_info);
        const maxId = pagingInfo?.max_id;
        return typeof maxId === 'string' && maxId ? maxId : null;
    }
    /**
     * Posts to the Instagram clips music API and parses the response envelope.
     *
     * @param audioId - Instagram audio cluster ID.
     * @param maxId - Optional pagination cursor for follow-up requests.
     * @returns Parsed response body, or a transport-level exception when the
     * request or envelope parsing fails.
     */
    async _postClipsMusic(audioId, maxId) {
        const headers = {
            Accept: '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-FB-Friendly-Name': 'PolarisClipsAudioRoute',
            'X-CSRFToken': this.apiConfig.csrfToken ?? '',
            'X-IG-App-ID': this.apiConfig.igAppId ?? '',
            'X-FB-LSD': this.apiConfig.fbLsd ?? '',
            'X-ASBD-ID': '129477',
            'Sec-Fetch-Site': 'same-origin',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
            Origin: 'https://www.instagram.com',
            Referer: `https://www.instagram.com/reels/audio/${audioId}/`
        };
        const params = {
            audio_cluster_id: audioId,
            lsd: this.apiConfig.fbLsd ?? '',
            jazoest: this.apiConfig.jazoest,
            __user: '0',
            __a: '1'
        };
        if (maxId) {
            params.max_id = maxId;
            params.original_sound_audio_asset_id = audioId;
        }
        const body = new URLSearchParams(params).toString();
        let response = null;
        try {
            response = await http1makeRequest(this.apiConfig.audioApiUrl, {
                method: 'POST',
                headers: headers,
                body: body,
                disableBodyCompression: true
            });
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger('error', 'Sources', `Internal error during Instagram Audio API request for audioId ${audioId}: ${message}`);
            return {
                responseData: null,
                exception: {
                    message: `Internal error during Audio API request: ${message}`,
                    severity: 'fault'
                }
            };
        }
        if (response.error || response.statusCode !== 200) {
            const errorMsg = response.error ||
                `Audio API request failed with code ${response.statusCode}`;
            return {
                responseData: null,
                exception: {
                    message: String(errorMsg),
                    severity: 'fault',
                    cause: `Status: ${response.statusCode}`
                }
            };
        }
        let responseData = response.body;
        if (typeof responseData === 'string') {
            let bodyStr = responseData;
            if (bodyStr.startsWith('for (;;);')) {
                bodyStr = bodyStr.substring('for (;;);'.length);
            }
            try {
                responseData = JSON.parse(bodyStr);
            }
            catch (_e) {
                return {
                    responseData: null,
                    exception: {
                        message: 'Invalid JSON response from Audio API',
                        severity: 'fault'
                    }
                };
            }
        }
        if (!responseData) {
            return {
                responseData: null,
                exception: {
                    message: 'Invalid data structure in Audio API JSON response',
                    severity: 'fault'
                }
            };
        }
        return {
            responseData: responseData,
            exception: null
        };
    }
    /**
     * Parses audio metadata from a clips music response body.
     *
     * Supports both original sound info and music info payloads.
     *
     * @param responseData - Parsed clips music response body.
     * @returns Fetch result containing audio stream URL and metadata, or an error.
     */
    _parseClipsMusicResponse(responseData) {
        const data = responseData;
        let payload = null;
        if (data.payload) {
            payload = data.payload;
        }
        else if (data.metadata) {
            payload = data;
        }
        else {
            return {
                data: null,
                exception: {
                    message: 'Invalid data structure in Audio API JSON response (no payload or metadata)',
                    severity: 'fault'
                }
            };
        }
        const metadata = payload.metadata;
        let audioInfo = metadata?.original_sound_info;
        let infoSource = 'original_sound_info';
        if (!audioInfo) {
            audioInfo = metadata?.music_info;
            infoSource = 'music_info';
        }
        if (!audioInfo) {
            const items = payload?.items;
            audioInfo = items?.[0]?.media?.clips_metadata?.music_info;
            infoSource = 'music_info';
        }
        if (!audioInfo) {
            return {
                data: null,
                exception: {
                    message: 'Audio information not found in API response.',
                    severity: 'common'
                }
            };
        }
        let audioUrl = null;
        let artist = null;
        let title = null;
        let duration = null;
        let thumbnail = null;
        if (infoSource === 'original_sound_info') {
            audioUrl = audioInfo.progressive_download_url || null;
            const igArtist = audioInfo.ig_artist;
            artist = igArtist?.username || 'User Unknown';
            title = audioInfo.original_audio_title || 'Instagram Audio';
            duration = audioInfo.duration_in_ms || 0;
            thumbnail = igArtist?.profile_pic_url || '';
        }
        else {
            const musicAsset = audioInfo.music_asset_info;
            const musicConsumption = audioInfo.music_consumption_info;
            audioUrl =
                musicAsset?.fast_start_progressive_download_url ||
                    audioInfo.progressive_download_url ||
                    null;
            // there is no difference between fast_start and progressive, but fast_start always appears first so.
            if (!audioUrl && musicConsumption?.dash_manifest) {
                const urlMatch = String(musicConsumption.dash_manifest).match(/<BaseURL>(.*?)<\/BaseURL>/);
                if (urlMatch?.[1]) {
                    audioUrl = urlMatch[1].replace(/&amp;/g, '&');
                }
            }
            if (!audioUrl) {
                audioUrl = audioInfo.progressive_download_url || null;
            }
            artist =
                musicAsset?.display_artist ||
                    musicAsset?.artist_name ||
                    'User Unknown';
            title = musicAsset?.title || 'Instagram Audio';
            duration = musicAsset?.duration_in_ms || 0;
            // cover_artwork_uri gives better quality i see.
            thumbnail =
                musicAsset?.cover_artwork_uri ||
                    audioInfo.cover_artwork_thumbnail_uri ||
                    '';
        }
        if (!audioUrl) {
            return {
                data: null,
                exception: {
                    message: 'Audio download URL not found in API response.',
                    severity: 'common'
                }
            };
        }
        return {
            data: {
                videoUrl: audioUrl,
                author: artist,
                length: duration,
                thumbnail: thumbnail,
                title: title,
                isStream: false,
                isSeekable: true
            },
            exception: null
        };
    }
    /**
     * Fetches post/reel media information from the Instagram GraphQL API.
     *
     * Handles both single video posts and carousel posts with video children.
     *
     * @param postId - Instagram shortcode for the post.
     * @param pathSegment - URL path segment used in the Referer header (`'p'` or `'reel'`).
     * @returns Fetch result containing video stream URL and metadata, or an error.
     */
    async _fetchFromGraphQL(postId, pathSegment) {
        if (!postId) {
            return {
                data: null,
                exception: { message: 'Post ID not provided', severity: 'common' }
            };
        }
        if (!this.apiConfig.csrfToken ||
            !this.apiConfig.igAppId ||
            !this.apiConfig.fbLsd) {
            if (!(await this.setup())) {
                return {
                    data: null,
                    exception: {
                        message: 'Instagram API parameters not available.',
                        severity: 'fault'
                    }
                };
            }
        }
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        let shortcode = postId;
        if (shortcode.length > 28) {
            shortcode = shortcode.slice(0, -28);
        }
        let mediaId = 0n;
        for (const character of shortcode) {
            const index = alphabet.indexOf(character);
            if (index < 0) {
                return {
                    data: null,
                    exception: {
                        message: 'Invalid Instagram shortcode.',
                        severity: 'common'
                    }
                };
            }
            mediaId = mediaId * 64n + BigInt(index);
        }
        const friendlyName = 'PolarisLoggedOutDesktopWWWPostRootContentQuery';
        const headers = {
            Accept: '*/*',
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-FB-Friendly-Name': friendlyName,
            'X-CSRFToken': this.apiConfig.csrfToken ?? '',
            'X-IG-App-ID': this.apiConfig.igAppId ?? '',
            'X-IG-Max-Touch-Points': '0',
            'X-FB-LSD': this.apiConfig.fbLsd ?? '',
            'X-ASBD-ID': '359341',
            'X-Requested-With': 'XMLHttpRequest',
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0',
            Origin: 'https://www.instagram.com',
            Referer: `https://www.instagram.com/${pathSegment || 'reel'}/${postId}/`
        };
        const encodedData = new URLSearchParams({
            __d: 'www',
            __user: '0',
            __a: '1',
            __comet_req: '7',
            lsd: this.apiConfig.fbLsd ?? '',
            fb_api_caller_class: 'RelayModern',
            fb_api_req_friendly_name: friendlyName,
            variables: JSON.stringify({ media_id: mediaId.toString() }),
            doc_id: '27776306792043877'
        }).toString();
        const fallbackFromPage = async (reason) => {
            logger('debug', 'Sources', `Instagram GraphQL failed for postId ${postId} (${reason}). Trying SSR HTML fallback...`);
            const pageResult = await this._fetchFromPostPage(postId, pathSegment);
            return pageResult.data ? pageResult : null;
        };
        let response = null;
        try {
            response = await http1makeRequest(this.apiConfig.apiUrl, {
                method: 'POST',
                headers: headers,
                body: encodedData,
                disableBodyCompression: true
            });
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            const pageResult = await fallbackFromPage(message);
            if (pageResult)
                return pageResult;
            logger('error', 'Sources', `Internal error during Instagram Polaris request for postId ${postId}: ${message}`);
            return {
                data: null,
                exception: {
                    message: `Internal error during Polaris request: ${message}`,
                    severity: 'fault'
                }
            };
        }
        if (response.error || response.statusCode !== 200) {
            const errorMsg = response.error ||
                `Polaris request failed with code ${response.statusCode}`;
            const pageResult = await fallbackFromPage(String(errorMsg));
            if (pageResult)
                return pageResult;
            return {
                data: null,
                exception: {
                    message: String(errorMsg),
                    severity: 'fault',
                    cause: `Status: ${response.statusCode}`
                }
            };
        }
        let responseData = response.body;
        if (typeof responseData === 'string') {
            try {
                responseData = JSON.parse(responseData.replace(/^for \(;;\);/, ''));
            }
            catch (_e) {
                const pageResult = await fallbackFromPage('Invalid JSON response');
                if (pageResult)
                    return pageResult;
                return {
                    data: null,
                    exception: {
                        message: 'Invalid JSON response from Polaris',
                        severity: 'fault'
                    }
                };
            }
        }
        const data = responseData;
        const media = data?.data?.xig_polaris_media?.if_not_gated_logged_out;
        if (!media) {
            const firstError = data?.errors?.[0];
            const errorSummary = firstError?.message
                ? `${firstError.message}${firstError.code ? ` (code ${firstError.code})` : ''}`
                : 'Media not found or unavailable';
            const pageResult = await fallbackFromPage(errorSummary);
            if (pageResult)
                return pageResult;
            return {
                data: null,
                exception: {
                    message: firstError?.message
                        ? `Instagram GraphQL error: ${errorSummary}`
                        : 'Media not found or unavailable (private/deleted?).',
                    severity: 'common'
                }
            };
        }
        return this._buildTrackResultFromMedia(media);
    }
    /**
     * Converts a normalized Instagram media node (from GraphQL or SSR JSON)
     * into an `InstagramFetchResult`.
     */
    _buildTrackResultFromMedia(media) {
        let videoNode = media;
        const carouselMedia = media.carousel_media;
        if (Array.isArray(carouselMedia)) {
            const videoChild = carouselMedia.find((item) => Array.isArray(item?.video_versions) && item.video_versions.length > 0);
            if (videoChild) {
                videoNode = videoChild;
            }
        }
        const videoUrl = videoNode.video_versions?.find((version) => typeof version.url === 'string')?.url;
        if (!videoUrl) {
            return {
                data: null,
                exception: {
                    message: 'This post does not contain a video.',
                    severity: 'common'
                }
            };
        }
        const user = videoNode.user ?? media.user;
        const caption = videoNode.caption ?? media.caption;
        const imageVersions = videoNode.image_versions2 ?? media.image_versions2;
        const thumbnail = imageVersions?.candidates?.find((candidate) => typeof candidate.url === 'string')?.url;
        const manifest = videoNode.video_dash_manifest ?? media.video_dash_manifest;
        const manifestDuration = typeof manifest === 'string'
            ? manifest.match(/mediaPresentationDuration="PT([\d.]+)S"/)?.[1]
            : undefined;
        return {
            data: {
                videoUrl,
                author: user?.username || 'User Unknown',
                length: Math.round(Number(manifestDuration || 0) * 1000),
                thumbnail: thumbnail || '',
                title: caption?.text || 'Instagram Video',
                isStream: false,
                isSeekable: true
            },
            exception: null
        };
    }
    /**
     * Recursively searches parsed Instagram SSR JSON for a media node with video data.
     */
    _findMediaInSsrJson(node, depth = 0) {
        if (!node || typeof node !== 'object' || depth > 16)
            return null;
        if (Array.isArray(node)) {
            for (const item of node) {
                const found = this._findMediaInSsrJson(item, depth + 1);
                if (found)
                    return found;
            }
            return null;
        }
        const record = node;
        if (Array.isArray(record.video_versions) &&
            record.video_versions.length > 0) {
            return record;
        }
        if (Array.isArray(record.carousel_media) &&
            record.carousel_media.some((item) => Array.isArray(item?.video_versions) &&
                (item.video_versions?.length ?? 0) > 0)) {
            return record;
        }
        for (const value of Object.values(record)) {
            const found = this._findMediaInSsrJson(value, depth + 1);
            if (found)
                return found;
        }
        return null;
    }
    /**
     * Fallback resolver that extracts embedded SSR JSON media metadata directly
     * from the public Instagram post/reel HTML page when GraphQL is rate-limited.
     */
    async _fetchFromPostPage(postId, pathSegment) {
        const segment = pathSegment === 'p' ? 'p' : 'reel';
        const url = `https://www.instagram.com/${segment}/${postId}/`;
        try {
            const response = await http1makeRequest(url, {
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Dest': 'document'
                }
            });
            if (response.statusCode !== 200 || typeof response.body !== 'string') {
                return {
                    data: null,
                    exception: {
                        message: `Instagram page request failed with status ${response.statusCode}`,
                        severity: 'common'
                    }
                };
            }
            const scriptRegex = /<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi;
            for (const match of response.body.matchAll(scriptRegex)) {
                const rawJson = match[1];
                if (!rawJson ||
                    (!rawJson.includes('video_versions') &&
                        !rawJson.includes('carousel_media'))) {
                    continue;
                }
                try {
                    const parsed = JSON.parse(rawJson);
                    const media = this._findMediaInSsrJson(parsed);
                    if (media) {
                        return this._buildTrackResultFromMedia(media);
                    }
                }
                catch {
                    // Skip non-matching or malformed JSON script blocks.
                }
            }
            return {
                data: null,
                exception: {
                    message: 'Media not found in Instagram page HTML.',
                    severity: 'common'
                }
            };
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return {
                data: null,
                exception: {
                    message: `Instagram page fallback failed: ${message}`,
                    severity: 'fault'
                }
            };
        }
    }
    /**
     * Resolves an Instagram URL into a single playable track.
     *
     * For post/reel URLs, fetches from the GraphQL API. For audio URLs,
     * tries OG metadata first, then falls back to the authenticated
     * audio API.
     *
     * @param queryUrl - Candidate Instagram URL.
     * @returns Track result payload, empty result, or error result.
     */
    async resolve(queryUrl) {
        const urlInfo = this._extractInfo(queryUrl);
        if (urlInfo.error || !urlInfo.id) {
            return {
                loadType: 'error',
                exception: {
                    message: urlInfo.error ?? 'Instagram URL not provided',
                    severity: 'common',
                    cause: 'URLParsing'
                }
            };
        }
        const contentId = urlInfo.id;
        const { type, pathSegment } = urlInfo;
        let trackData = null;
        let fetchError = null;
        if (type === 'post') {
            ;
            ({ data: trackData, exception: fetchError } =
                await this._fetchFromGraphQL(contentId, pathSegment));
        }
        else if (type === 'audio') {
            ;
            ({ data: trackData, exception: fetchError } =
                await this._fetchFromAudioAPI(contentId));
            if (fetchError) {
                logger('debug', 'Sources', `Instagram audio API fallback triggered for ${contentId}: ${fetchError.message}`);
                ({ data: trackData, exception: fetchError } =
                    await this._fetchAudioOgMetadata(contentId));
            }
        }
        else {
            return {
                loadType: 'error',
                exception: {
                    message: 'Unknown URL type',
                    severity: 'fault',
                    cause: 'URLParsing'
                }
            };
        }
        if (fetchError) {
            if (fetchError.message?.includes('Media not found')) {
                return { loadType: 'empty', data: {} };
            }
            return {
                loadType: 'error',
                exception: { ...fetchError, cause: 'APIRequest' }
            };
        }
        if (!trackData) {
            return {
                loadType: 'error',
                exception: {
                    message: 'Could not retrieve track data.',
                    severity: 'fault',
                    cause: 'APIRequest'
                }
            };
        }
        const track = this.buildTrack(trackData, queryUrl, contentId);
        return { loadType: 'track', data: track };
    }
    /**
     * Builds an encoded Instagram track payload from raw track data.
     *
     * @param trackData - Raw track data from API or OG metadata.
     * @param queryUrl - Original Instagram URL.
     * @param contentId - Extracted content identifier.
     * @returns Complete encoded track payload.
     */
    buildTrack(trackData, queryUrl, contentId) {
        const trackInfo = {
            identifier: contentId,
            title: trackData.title || 'Instagram Content',
            author: trackData.author,
            length: trackData.length || -1,
            sourceName: 'instagram',
            artworkUrl: trackData.thumbnail || null,
            uri: queryUrl,
            isStream: trackData.isStream,
            isSeekable: !trackData.isStream,
            position: 0,
            isrc: null
        };
        return {
            encoded: encodeTrack({
                ...trackInfo,
                details: []
            }),
            info: trackInfo,
            pluginInfo: {
                description: trackData.description || null
            }
        };
    }
    /**
     * Resolves the direct playable URL for an Instagram track.
     *
     * For post URLs, re-fetches from the GraphQL API. For audio URLs,
     * attempts mirror track resolution first, then falls back to
     * the authenticated audio API.
     *
     * @param track - Decoded Instagram track information.
     * @returns Direct media URL descriptor or an exception payload.
     */
    async getTrackUrl(track) {
        const urlInfo = this._extractInfo(track.uri);
        if (urlInfo.error || !urlInfo.id) {
            return {
                exception: {
                    message: urlInfo.error ?? 'Instagram URL not provided',
                    severity: 'common',
                    cause: 'URLParsing'
                }
            };
        }
        const contentId = urlInfo.id;
        const { type, pathSegment } = urlInfo;
        let trackData = null;
        let fetchError = null;
        if (type === 'post') {
            ;
            ({ data: trackData, exception: fetchError } =
                await this._fetchFromGraphQL(contentId, pathSegment));
        }
        else if (type === 'audio') {
            ;
            ({ data: trackData, exception: fetchError } =
                await this._fetchFromAudioAPI(contentId));
            if (!trackData) {
                let mirrorTrack = track;
                let preferredQuery = null;
                if (!track.title ||
                    track.title === 'Instagram Audio' ||
                    track.author === 'User Unknown') {
                    const ogMetadata = await this._fetchAudioOgMetadata(contentId);
                    if (!ogMetadata.exception && ogMetadata.data) {
                        mirrorTrack = {
                            title: ogMetadata.data.title || track.title,
                            author: ogMetadata.data.author || track.author,
                            length: track.length,
                            uri: track.uri
                        };
                        preferredQuery =
                            ogMetadata.data.searchQuery || null;
                    }
                }
                const mirrorResult = await this._resolveAudioMirrorTrack(mirrorTrack, preferredQuery);
                if (!mirrorResult?.exception) {
                    return mirrorResult;
                }
                logger('warn', 'Sources', `Instagram audio mirror failed for ${contentId}: ${mirrorResult.exception.message}.`);
                return {
                    exception: {
                        message: 'Audio API request failed',
                        severity: 'common'
                    }
                };
            }
        }
        else {
            return {
                exception: {
                    message: 'Unknown URL type',
                    severity: 'fault',
                    cause: 'URLParsing'
                }
            };
        }
        if (fetchError || !trackData?.videoUrl) {
            const errorMessage = fetchError?.message || 'Could not retrieve video/audio stream URL.';
            return {
                exception: {
                    message: errorMessage,
                    severity: 'fault',
                    cause: 'StreamLink'
                }
            };
        }
        return {
            url: trackData.videoUrl,
            protocol: trackData.videoUrl.startsWith('https:') ? 'https' : 'http',
            format: 'mp4'
        };
    }
    /**
     * Opens a media stream from a direct Instagram media URL.
     *
     * @param decodedTrack - Decoded track metadata being played.
     * @param url - Direct media URL returned by `getTrackUrl`.
     * @param _protocol - Unused protocol hint.
     * @param _additionalData - Unused additional data.
     * @returns Playable stream payload or an exception payload.
     */
    async loadStream(decodedTrack, url, _protocol, _additionalData) {
        try {
            const response = await http1makeRequest(url, {
                method: 'GET',
                streamOnly: true,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Linux; Android 11; SAMSUNG SM-G973U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/14.2 Chrome/87.0.4280.141 Mobile Safari/537.36',
                    Referer: decodedTrack.uri || 'https://www.instagram.com/'
                },
                disableBodyCompression: true
            });
            if (response.error || !response.stream) {
                throw new Error(response.error || 'Failed to get stream, no stream object returned.');
            }
            const upstream = response.stream;
            const stream = new PassThrough();
            upstream.on('data', (chunk) => {
                if (!stream.write(chunk)) {
                    upstream.pause();
                }
            });
            stream.on('drain', () => {
                if (!stream.destroyed) {
                    upstream.resume();
                }
            });
            upstream.on('end', () => {
                if (!stream.writableEnded) {
                    stream.emit('finishBuffering');
                    stream.end();
                }
            });
            upstream.on('error', (err) => {
                if (!stream.destroyed) {
                    stream.destroy(err);
                }
            });
            return { stream, type: 'video/mp4' };
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return {
                exception: {
                    message,
                    severity: 'fault',
                    cause: 'StreamLoadFailed'
                }
            };
        }
    }
    /**
     * Searches Instagram by URL or numeric media ID.
     *
     * Text search is not supported; only direct URL and numeric ID
     * lookups are handled.
     *
     * @param query - Search query (Instagram URL or numeric media ID).
     * @param _type - Unused search type parameter.
     * @returns Track result, or error when no results are found.
     */
    async search(query, _type) {
        if (this.isLinkMatch(query)) {
            return this.resolve(query);
        }
        if (/^\d{15,}(_\d+)?$/.test(query)) {
            const shortcode = this._getShortcodeFromMediaId(query);
            if (shortcode) {
                const url = `https://www.instagram.com/p/${shortcode}/`;
                return this.resolve(url);
            }
        }
        return {
            loadType: 'error',
            exception: {
                message: 'No results found for the query.',
                severity: 'common',
                cause: 'NoResults'
            }
        };
    }
    /**
     * Executes a test variant for Instagram source testing.
     *
     * @param variant - Test variant definition.
     * @param track - Resolved track info.
     * @param streamSpec - Optional stream validation specification.
     * @returns Test variant result payload.
     */
    async executeVariant(variant, track, streamSpec) {
        const urlData = await this.getTrackUrl(track);
        if (!urlData || 'exception' in urlData || !urlData.url) {
            const errorMsg = urlData && 'exception' in urlData && urlData.exception?.message
                ? urlData.exception.message
                : 'Failed to resolve track streaming URL';
            return {
                variant: variant.id,
                resolved: false,
                error: errorMsg
            };
        }
        const container = 'mp4';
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
        const streamResult = await this.loadStream(track, urlData.url);
        if (!('stream' in streamResult) || !streamResult.stream) {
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
