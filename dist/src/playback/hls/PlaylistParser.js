function countExtInf(content) {
    let count = 0;
    let pos = 0;
    while (pos < content.length) {
        const idx = content.indexOf('#EXTINF:', pos);
        if (idx === -1)
            break;
        count++;
        pos = idx + 8;
    }
    return count;
}
function nextNonEmptyLine(content, from) {
    let pos = from;
    const len = content.length;
    while (pos < len) {
        const nl = content.indexOf('\n', pos);
        const end = nl === -1 ? len : nl;
        const raw = content.slice(pos, end).trim();
        pos = nl === -1 ? len : nl + 1;
        if (raw.length > 0)
            return { line: raw, next: pos };
    }
    return null;
}
/**
 * Parses an HLS playlist content.
 *
 * @param content - The playlist string content.
 * @param baseUrl - The base URL for resolving relative URIs.
 * @param options - Optional parsing bounds for large live playlists.
 * @returns A parsed HLS playlist (Master or Media).
 * @throws Error if the format is invalid.
 * @public
 */
export function parse(content, baseUrl, options) {
    if (!content.includes('#EXT')) {
        throw new Error('Invalid HLS playlist format');
    }
    if (content.includes('#EXT-X-STREAM-INF')) {
        const lines = content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        const { variants, audioGroups } = parseMaster(lines, baseUrl);
        return { isMaster: true, variants, audioGroups };
    }
    const isLive = !content.includes('#EXT-X-ENDLIST');
    const result = {
        isMaster: false,
        mediaSequence: 0,
        targetDuration: 5,
        isLive,
        segments: []
    };
    let keepFromIndex = 0;
    const maxLive = options?.maxLiveSegments;
    if (isLive && typeof maxLive === 'number' && maxLive > 0) {
        const totalSegments = countExtInf(content);
        if (totalSegments > maxLive) {
            keepFromIndex = totalSegments - maxLive;
        }
    }
    let currentKey = null;
    let currentMap = null;
    let mediaSequence = 0;
    let lastByteRange = null;
    let segmentIndex = 0;
    let pendingDiscontinuity = false;
    let pos = 0;
    while (pos < content.length) {
        const entry = nextNonEmptyLine(content, pos);
        if (!entry)
            break;
        const line = entry.line;
        pos = entry.next;
        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            const colon = line.indexOf(':');
            if (colon !== -1)
                mediaSequence = parseInt(line.slice(colon + 1), 10);
            result.mediaSequence = mediaSequence;
        }
        else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
            const colon = line.indexOf(':');
            if (colon !== -1)
                result.targetDuration = parseFloat(line.slice(colon + 1));
        }
        else if (line.startsWith('#EXT-X-DISCONTINUITY') &&
            !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) {
            pendingDiscontinuity = true;
        }
        else if (line.startsWith('#EXT-X-KEY:')) {
            /* INFO: Shared key and map attributes can outlive the playlist text. */
            currentKey = parseAttributes(line, baseUrl);
        }
        else if (line.startsWith('#EXT-X-MAP:')) {
            const attrs = parseAttributes(line, baseUrl);
            currentMap = {
                uri: typeof attrs.uri === 'string' ? attrs.uri : undefined,
                byteRange: typeof attrs.byterange === 'string'
                    ? parseByteRange(attrs.byterange, null)
                    : null
            };
        }
        else if (line.startsWith('#EXTINF:')) {
            if (segmentIndex < keepFromIndex) {
                // Fast-skip old live segments without slicing/allocating long URLs.
                while (pos < content.length) {
                    const nl = content.indexOf('\n', pos);
                    const end = nl === -1 ? content.length : nl;
                    const first = content.charCodeAt(pos);
                    // Skip blank lines and whitespace-only leading chars cheaply.
                    let start = pos;
                    while (start < end && content.charCodeAt(start) <= 32)
                        start++;
                    pos = nl === -1 ? content.length : nl + 1;
                    if (start >= end)
                        continue;
                    if (content.charCodeAt(start) === 35 /* '#' */) {
                        if (content.startsWith('#EXT-X-BYTERANGE:', start)) {
                            lastByteRange = parseByteRange(content.slice(start, end).trim(), lastByteRange);
                        }
                        continue;
                    }
                    // Non-comment line is the skipped segment URL.
                    segmentIndex++;
                    lastByteRange = null;
                    pendingDiscontinuity = false;
                    break;
                }
                continue;
            }
            const colon = line.indexOf(':');
            const part1 = colon !== -1 ? line.slice(colon + 1) : '';
            if (!part1)
                continue;
            const duration = parseFloat(part1.split(',')[0] || '0');
            let segEntry = nextNonEmptyLine(content, pos);
            while (segEntry && segEntry.line.startsWith('#')) {
                if (segEntry.line.startsWith('#EXT-X-BYTERANGE:')) {
                    lastByteRange = parseByteRange(segEntry.line, lastByteRange);
                }
                pos = segEntry.next;
                segEntry = nextNonEmptyLine(content, pos);
            }
            if (segEntry) {
                pos = segEntry.next;
                const segmentUrl = segEntry.line;
                const resolvedUrl = segmentUrl.startsWith('http://') ||
                    segmentUrl.startsWith('https://')
                    ? segmentUrl
                    : new URL(segmentUrl, baseUrl).toString();
                result.segments.push({
                    url: resolvedUrl,
                    duration,
                    key: currentKey,
                    map: currentMap,
                    byteRange: lastByteRange,
                    sequence: mediaSequence + segmentIndex,
                    discontinuity: pendingDiscontinuity
                });
                segmentIndex++;
                lastByteRange = null;
                pendingDiscontinuity = false;
            }
        }
    }
    return result;
}
/**
 * Parses a master playlist.
 *
 * @param lines - Array of playlist lines.
 * @param baseUrl - Base URL for relative URIs.
 * @returns Variants and audio groups.
 * @internal
 */
export function parseMaster(lines, baseUrl) {
    const variants = [];
    const audioGroups = {};
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === undefined)
            continue;
        if (line.startsWith('#EXT-X-MEDIA:')) {
            const attrs = parseAttributes(line, baseUrl);
            const type = attrs.type;
            const groupid = attrs.groupid;
            if (type === 'AUDIO' && typeof groupid === 'string') {
                if (!audioGroups[groupid])
                    audioGroups[groupid] = [];
                audioGroups[groupid].push(attrs);
            }
        }
        else if (line.startsWith('#EXT-X-STREAM-INF:')) {
            const attrLine = line;
            const urlLine = lines[++i];
            if (!urlLine)
                break;
            const attrs = parseAttributes(attrLine, baseUrl);
            variants.push({
                url: new URL(urlLine, baseUrl).toString(),
                bandwidth: parseInt(attrs.bandwidth || '0', 10),
                codecs: attrs.codecs || '',
                audio: attrs.audio || undefined
            });
        }
    }
    return {
        variants: variants.sort((a, b) => b.bandwidth - a.bandwidth),
        audioGroups
    };
}
/**
 * Parses attributes from a playlist tag line.
 *
 * @param line - The tag line.
 * @param baseUrl - Base URL for relative URIs.
 * @returns A record of attributes.
 * @internal
 */
export function parseAttributes(line, baseUrl) {
    const attrs = {};
    const regex = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g;
    let match = regex.exec(line);
    while (match !== null) {
        const key = match[1]?.toLowerCase().replace(/-/g, '');
        if (key) {
            const value = match[2] || match[3];
            attrs[key] = value;
        }
        match = regex.exec(line);
    }
    const uri = attrs.uri;
    if (typeof uri === 'string') {
        attrs.uri = new URL(uri, baseUrl).toString();
    }
    const iv = attrs.iv;
    if (iv && typeof iv === 'string' && iv.startsWith('0x')) {
        attrs.iv = Buffer.from(iv.substring(2), 'hex');
    }
    return attrs;
}
/**
 * Parses an EXT-X-BYTERANGE tag.
 *
 * @param line - The tag line.
 * @param lastRange - The previous byte range for offset derivation.
 * @returns The parsed byte range.
 * @internal
 */
export function parseByteRange(line, lastRange) {
    const match = line.match(/:?(\d+)(?:@(\d+))?/);
    if (!match)
        return null;
    const lenStr = match[1];
    if (!lenStr)
        return null;
    const length = parseInt(lenStr, 10);
    const offsetStr = match[2];
    let offset = offsetStr ? parseInt(offsetStr, 10) : null;
    if (offset === null && lastRange)
        offset = lastRange.offset + lastRange.length;
    return { length, offset: offset || 0 };
}
export default {
    parse,
    parseMaster,
    parseAttributes,
    parseByteRange
};
