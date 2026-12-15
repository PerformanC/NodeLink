/**
 * Reads a protobuf varint from the provided buffer.
 * @param buffer - Input binary payload.
 * @param offset - Start offset.
 * @returns Decoded varint value and next cursor offset.
 * @throws Error when offset is outside buffer bounds.
 * @internal
 */
function readVarint(buffer, offset) {
    let val = 0;
    let shift = 0;
    let byte = 0;
    let current = offset;
    do {
        if (current >= buffer.length)
            throw new Error('Varint out of bounds');
        byte = buffer[current] ?? 0;
        current += 1;
        val |= (byte & 127) << shift;
        shift += 7;
    } while (byte & 128);
    return { val, next: current };
}
/**
 * Skips a protobuf field by wire type.
 * @param buffer - Input binary payload.
 * @param offset - Field offset.
 * @param wireType - Protobuf wire type.
 * @returns Next cursor offset after skipping the field.
 * @throws Error when wire type is unsupported.
 * @internal
 */
function skipField(buffer, offset, wireType) {
    if (wireType === 0)
        return readVarint(buffer, offset).next;
    if (wireType === 1)
        return offset + 8;
    if (wireType === 5)
        return offset + 4;
    throw new Error(`Unsupported wire type: ${wireType}`);
}
function* lengthDelimitedFields(buffer) {
    let offset = 0;
    while (offset < buffer.length) {
        try {
            const key = readVarint(buffer, offset);
            const wireType = key.val & 7;
            if (wireType !== 2) {
                offset = skipField(buffer, key.next, wireType);
                continue;
            }
            const len = readVarint(buffer, key.next);
            if (len.val < 0)
                return;
            offset = len.next + len.val;
            yield [key.val >>> 3, buffer.subarray(len.next, offset)];
        }
        catch {
            return;
        }
    }
}
/**
 * Decodes an embedded artist protobuf message.
 * @param buffer - Artist message payload.
 * @returns Parsed artist metadata.
 * @internal
 */
function decodeArtist(buffer) {
    const artist = {
        artistUri: '',
        artistName: '',
        artistImgUrl: ''
    };
    for (const [fieldNumber, valBuf] of lengthDelimitedFields(buffer)) {
        switch (fieldNumber) {
            case 1:
                artist.artistUri = valBuf.toString('utf8');
                break;
            case 2:
                artist.artistName = valBuf.toString('utf8');
                break;
            case 3:
                artist.artistImgUrl = valBuf.toString('utf8');
                break;
        }
    }
    return artist;
}
/**
 * Decodes a single canvas protobuf message.
 * @param buffer - Canvas message payload.
 * @returns Parsed canvas entry.
 * @internal
 */
function decodeCanvas(buffer) {
    const canvas = {
        id: '',
        canvasUrl: '',
        trackUri: '',
        artist: {
            artistUri: '',
            artistName: '',
            artistImgUrl: ''
        },
        canvasUri: ''
    };
    for (const [fieldNumber, valBuf] of lengthDelimitedFields(buffer)) {
        switch (fieldNumber) {
            case 1:
                canvas.id = valBuf.toString('utf8');
                break;
            case 2:
                canvas.canvasUrl = valBuf.toString('utf8');
                break;
            case 5:
                canvas.trackUri = valBuf.toString('utf8');
                break;
            case 6:
                canvas.artist = decodeArtist(valBuf);
                break;
            case 11:
                canvas.canvasUri = valBuf.toString('utf8');
                break;
        }
    }
    return canvas;
}
/**
 * Decodes the canvaz service response payload.
 * @param buffer - Full protobuf response payload.
 * @returns Decoded canvas list object.
 * @internal
 */
function decodeCanvasResponse(buffer) {
    const canvases = [];
    for (const [fieldNumber, value] of lengthDelimitedFields(buffer)) {
        if (fieldNumber === 1)
            canvases.push(decodeCanvas(value));
    }
    return { canvasesList: canvases };
}
/**
 * Fetches Spotify canvas metadata for a track URI.
 * @param trackUri - Spotify track URI (`spotify:track:...`).
 * @param token - Spotify bearer token.
 * @returns Decoded canvas payload or null when unavailable.
 * @public
 */
export async function fetchCanvas(trackUri, token) {
    try {
        const trackUriBuf = Buffer.from(trackUri);
        const trackBuf = Buffer.concat([
            Buffer.from([0x0a, trackUriBuf.length]),
            trackUriBuf
        ]);
        const requestBuf = Buffer.concat([
            Buffer.from([0x0a, trackBuf.length]),
            trackBuf
        ]);
        const res = await fetch('https://spclient.wg.spotify.com/canvaz-cache/v0/canvases', {
            method: 'POST',
            body: requestBuf,
            headers: {
                Accept: 'application/protobuf',
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Spotify/9.0.34.593 iOS/18.4 (iPhone15,3)',
                Authorization: `Bearer ${token}`
            }
        });
        if (!res.ok)
            return null;
        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        return { data: decodeCanvasResponse(buffer) };
    }
    catch {
        return null;
    }
}
