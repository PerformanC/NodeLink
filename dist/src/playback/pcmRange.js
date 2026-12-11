import { Readable } from 'node:stream';
/**
 * Creates a stream that skips an exact number of source bytes and emits no
 * more than the requested byte count. It keeps backpressure through the
 * Readable async iterator and destroys the source on early termination.
 */
function createPcmRangeStream(source, bytesToSkip, bytesToSend) {
    return Readable.from((async function* () {
        let skipRemaining = bytesToSkip;
        let sendRemaining = bytesToSend;
        for await (const value of source) {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            let offset = 0;
            if (skipRemaining > 0) {
                const skipped = Math.min(skipRemaining, chunk.length);
                skipRemaining -= skipped;
                offset += skipped;
            }
            if (offset >= chunk.length || sendRemaining <= 0) {
                if (sendRemaining <= 0) {
                    break;
                }
                continue;
            }
            const available = chunk.length - offset;
            const count = Math.min(available, sendRemaining);
            if (count > 0) {
                yield chunk.subarray(offset, offset + count);
                sendRemaining -= count;
            }
            if (sendRemaining <= 0) {
                break;
            }
        }
        if (skipRemaining > 0 || sendRemaining > 0) {
            throw new Error(`PCM range ended early (skip remaining: ${skipRemaining}, bytes remaining: ${sendRemaining}).`);
        }
    })(), {
        objectMode: false,
        highWaterMark: 19200
    });
}
export function createPcmResponse(source, header, skip = 0, length) {
    const audio = length === undefined ? source : createPcmRangeStream(source, skip, length);
    const response = header?.length
        ? Readable.from((async function* () {
            yield header;
            yield* audio;
        })(), { objectMode: false, highWaterMark: 19200 })
        : audio;
    if (response !== source)
        response.once('close', () => source.destroy());
    return response;
}
