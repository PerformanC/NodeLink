import { addAbortSignal, PassThrough, pipeline, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createDemuxedStream } from '../../playback/processing/streamProcessor.js';
import { http1makeRequest, logger } from '../../utils.js';
async function download(url, signal, sequence) {
    const target = new URL(url);
    if (target.protocol !== 'https:' ||
        !target.hostname.endsWith('.googlevideo.com') ||
        target.port ||
        target.username ||
        target.password) {
        throw new Error('Invalid YouTube live URL');
    }
    const { statusCode, headers, body } = await http1makeRequest(url, {
        signal,
        timeout: 8000,
        maxRedirects: 0,
        maxRetries: 0,
        responseType: 'buffer',
        maxResponseBodyBytes: sequence === undefined ? 4 * 1024 * 1024 : 512 * 1024
    });
    if (statusCode !== 200 || !Buffer.isBuffer(body)) {
        throw new Error('Live download failed');
    }
    if (sequence !== undefined) {
        const received = headers?.['x-sequence-num'];
        if (!String(headers?.['content-type']).startsWith('audio/mp4') ||
            (received !== undefined && String(received) !== String(sequence))) {
            throw new Error('Unexpected live audio segment');
        }
    }
    return body;
}
function parseSegmentDurationMs(audio) {
    const listTag = /<SegmentList\b([^>]*)>/.exec(audio)?.[1];
    if (!listTag)
        return 2000;
    const duration = Number(listTag.match(/\bduration="(\d+)"/)?.[1]);
    const timescale = Number(listTag.match(/\btimescale="(\d+)"/)?.[1] ?? '1');
    if (!Number.isFinite(duration) ||
        !Number.isFinite(timescale) ||
        duration <= 0 ||
        timescale <= 0) {
        return 2000;
    }
    return Math.max(250, (duration / timescale) * 1000);
}
function audioSegments(xml, last) {
    if (!/<MPD\b[^>]*\btype="dynamic"/.test(xml)) {
        throw new Error('Expected a live manifest');
    }
    const representation = /<Representation\b[^>]*\bid="140"[^>]*>/.exec(xml);
    if (!representation?.[0].includes('codecs="mp4a.40.2"')) {
        throw new Error('Missing AAC-LC representation');
    }
    const end = xml.indexOf('</Representation>', representation.index);
    if (end < 0) {
        throw new Error('Incomplete live representation');
    }
    const audio = xml.slice(representation.index, end);
    const base = audio.match(/<BaseURL>([^<]+)<\/BaseURL>/)?.[1];
    if (!base || !audio.includes('<SegmentList')) {
        throw new Error('Missing AAC-LC segment list');
    }
    const segDurationMs = parseSegmentDurationMs(audio);
    /* INFO: Only the live edge is needed, even on broadcasts with hours of DVR. */
    const tail = audio.slice(-32768);
    const entries = [
        ...tail.matchAll(/<SegmentURL\s+media="(sq\/(\d+)(?:\/[^"]*)?)"/g)
    ];
    if (!entries.length) {
        throw new Error('Empty audio playlist');
    }
    const origin = new URL(base.replaceAll('&amp;', '&'));
    const pending = [];
    let previous = last;
    const initialCount = Math.max(4, Math.min(entries.length, Math.ceil(8000 / segDurationMs)));
    const windowEntries = last === undefined ? entries.slice(-initialCount) : entries;
    for (const [, path, id] of windowEntries) {
        const sequence = Number(id);
        if (last !== undefined && sequence <= last) {
            continue;
        }
        if (!path ||
            !Number.isSafeInteger(sequence) ||
            (previous !== undefined && sequence !== previous + 1)) {
            throw new Error('Invalid live sequence');
        }
        pending.push({ sequence, url: new URL(path, origin).href });
        previous = sequence;
    }
    return pending;
}
async function nextWindow(manifest, signal, last) {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
            await delay(2500, undefined, { signal });
        }
        const started = performance.now();
        const xml = (await download(manifest, signal)).toString();
        const segments = audioSegments(xml, last);
        if (segments.length) {
            const segDurationMs = parseSegmentDurationMs(xml);
            const refreshMs = Math.max(2000, Math.min(10000, Math.floor(segDurationMs * Math.max(2, segments.length - 1))));
            return { segments, refreshAt: started + refreshMs };
        }
    }
    throw new Error('Live playlist stopped advancing');
}
async function* demuxAudio(input, type, signal) {
    const { stream } = createDemuxedStream(input, type);
    let emitted = false;
    /* INFO: Close both ends before pipeline reports a premature close to the other end. */
    const stop = () => {
        stream.destroy();
        input.destroy();
    };
    signal.addEventListener('abort', stop, { once: true });
    /* INFO: Returning early from the default iterator reports a normal stop as ABORT_ERR. */
    try {
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
            emitted = true;
            yield chunk;
        }
    }
    finally {
        signal.removeEventListener('abort', stop);
        stop();
    }
    if (!emitted && type === 'fmp4-buffered') {
        throw new Error('Empty audio segment');
    }
}
async function* liveAudio(source, signal) {
    let manifest = source.manifest;
    let last;
    let renewedAt;
    while (!signal.aborted) {
        try {
            const { segments, refreshAt } = await nextWindow(manifest, signal, last);
            for (const { url, sequence } of segments) {
                const bytes = await download(url, signal, sequence);
                yield* demuxAudio(Readable.from([bytes]), 'fmp4-buffered', signal);
                last = sequence;
            }
            /* INFO: Time spent draining buffered audio counts toward the refresh interval. */
            const wait = refreshAt - performance.now();
            if (wait > 0) {
                await delay(wait, undefined, { signal });
            }
        }
        catch {
            if (signal.aborted || last === undefined || renewedAt === last) {
                break;
            }
            const replacement = await source.renew().catch(() => undefined);
            if (!replacement) {
                break;
            }
            manifest = replacement;
            renewedAt = last;
        }
    }
    if (!signal.aborted) {
        logger('warn', 'YouTube', 'Live audio DASH unavailable; switching to HLS');
        yield* demuxAudio(source.hls(), 'mpegts', signal);
    }
}
/**
 * Keeps one AAC decoder active across manifest renewal and HLS fallback.
 * @internal
 * @param source Manifest and recovery callbacks for the selected client.
 * @returns Elementary AAC audio.
 */
export function openLiveDash(source) {
    const output = new PassThrough();
    if (source.signal?.aborted) {
        return output.destroy();
    }
    const controller = new AbortController();
    output.once('close', () => controller.abort());
    if (source.signal) {
        addAbortSignal(source.signal, output);
    }
    pipeline(liveAudio(source, controller.signal), output, () => {
        controller.abort();
    });
    return output;
}
