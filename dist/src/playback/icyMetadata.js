/** @internal A radio can publish its current title before the player subscribes. */
export const latestIcyMetadata = new WeakMap();
/**
 * @internal
 * @param stream - Direct or worker-backed stream consumed by the player.
 * @param payload - Current station metadata.
 */
export function publishIcyMetadata(stream, payload) {
    latestIcyMetadata.set(stream, payload);
    stream.emit('icyMetadata', payload);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isNullableString(value) {
    return value === null || typeof value === 'string';
}
/**
 * @internal
 * @param payload - Size-limited worker record.
 * @returns Validated radio metadata, or null for a malformed record.
 */
export function decodeIcyMetadata(payload) {
    let value;
    try {
        value = JSON.parse(payload.toString('utf8'));
    }
    catch {
        return null;
    }
    if (!isRecord(value))
        return null;
    const { icy, metadata, receivedAt } = value;
    if (!isRecord(icy) || !isRecord(metadata))
        return null;
    const { name, description, genre, url, bitrate } = icy;
    const { raw, streamTitle, streamUrl, fields } = metadata;
    if (typeof receivedAt !== 'number' ||
        !Number.isSafeInteger(receivedAt) ||
        !isNullableString(name) ||
        !isNullableString(description) ||
        !isNullableString(genre) ||
        !isNullableString(url) ||
        !isNullableString(bitrate) ||
        typeof raw !== 'string' ||
        !isNullableString(streamTitle) ||
        !isNullableString(streamUrl) ||
        !isRecord(fields) ||
        !Object.values(fields).every((field) => typeof field === 'string'))
        return null;
    return {
        icy: { name, description, genre, url, bitrate },
        metadata: {
            raw,
            streamTitle,
            streamUrl,
            fields: fields
        },
        receivedAt
    };
}
