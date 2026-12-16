import { finished, pipeline, Transform } from 'node:stream';
import { Decoder as OpusDecoder, Encoder as OpusEncoder } from '../opus/Opus.js';
import { FlowController } from './FlowController.js';
import { FiltersManager } from './filtersManager.js';
import { VolumeTransformer } from './VolumeTransformer.js';
const SILK_FRAME_MS = [10, 20, 40, 60];
const HYBRID_FRAME_MS = [10, 20];
const CELT_FRAME_MS = [2.5, 5, 10, 20];
export function getOpusPacketDurationMs(packet) {
    if (!packet?.length)
        return 20;
    const toc = packet[0];
    const config = toc >> 3;
    const code = toc & 3;
    const frames = code === 0 ? 1 : code < 3 ? 2 : packet.length >= 2 ? packet[1] & 0x3f : 1;
    const frameMs = config < 12
        ? SILK_FRAME_MS[config & 3]
        : config < 16
            ? HYBRID_FRAME_MS[config & 1]
            : CELT_FRAME_MS[config & 3];
    return frameMs * Math.max(1, frames);
}
export function hasActiveFilterState(filters) {
    if (!filters || typeof filters !== 'object')
        return false;
    const payload = 'filters' in filters && filters.filters && typeof filters.filters === 'object'
        ? filters.filters
        : filters;
    for (const [key, value] of Object.entries(payload)) {
        if (key === 'volume')
            continue;
        if (value === null || value === undefined || value === false)
            continue;
        if (Array.isArray(value) && value.length === 0)
            continue;
        if (typeof value === 'object' && Object.keys(value).length === 0)
            continue;
        return true;
    }
    return false;
}
export function canPassthroughWebmOpus(ctx) {
    if (!ctx.isWebmOpus || ctx.returnPCM || ctx.isProtectedMode)
        return false;
    if (ctx.enableCrossfade || ctx.enableAGC || ctx.hasSeekOrTrim)
        return false;
    if (ctx.volume !== 1.0 || hasActiveFilterState(ctx.initialFilters))
        return false;
    const audio = ctx.nodelink.options.playback.audio;
    if (audio?.visualization === true || audio?.automix?.enabled)
        return false;
    if (ctx.nodelink.extensions?.audioInterceptors?.length)
        return false;
    if (ctx.audioMixer?.enabled !== false && ctx.audioMixer?.hasActiveLayers())
        return false;
    return true;
}
export class OpusPassthroughTransform extends Transform {
    nodelink;
    audioMixer;
    sampleRate;
    channels;
    volume = 1.0;
    enableAGC = false;
    currentFilters = {};
    consumedMs = 0;
    pcmChain = null;
    constructor(nodelink, audioMixer, sampleRate = 48000, channels = 2) {
        /*
          INFO: Object-mode reads preserve the one-Opus-packet-per-RTP-payload boundary.
          SOURCES:
            - https://nodejs.org/api/stream.html#readablereadsize
            - https://www.rfc-editor.org/rfc/rfc7587.html#section-4.2
        */
        super({ readableObjectMode: true, writableHighWaterMark: 16 * 1024 });
        this.nodelink = nodelink;
        this.audioMixer = audioMixer;
        this.sampleRate = sampleRate;
        this.channels = channels;
    }
    _ensurePcmChain() {
        if (this.pcmChain)
            return this.pcmChain;
        const decoder = new OpusDecoder({
            rate: this.sampleRate,
            channels: this.channels
        });
        const filters = new FiltersManager(this.nodelink, this.currentFilters, {}, 'legacy');
        const volumeTransformer = new VolumeTransformer({
            type: 's16le',
            volume: this.volume,
            enableAGC: this.enableAGC,
            reuseInputBuffer: true,
            lookaheadMs: this.nodelink.options.playback.audio?.lookaheadMs,
            gateThresholdLUFS: this.nodelink.options.playback.audio?.gateThresholdLUFS
        });
        const flowController = new FlowController(volumeTransformer, undefined, undefined, undefined, this.audioMixer, 'legacy');
        const encoder = new OpusEncoder({
            rate: this.sampleRate,
            channels: this.channels,
            complexity: this.nodelink.options.playback.audio?.opusComplexity
        });
        encoder.setDTX(false);
        encoder.on('data', (opusChunk) => {
            if (!this.destroyed)
                this.push(opusChunk);
        });
        pipeline([decoder, filters, flowController, encoder], (err) => {
            if (err && !this.destroyed)
                this.destroy(err);
        });
        this.pcmChain = { decoder, filters, flowController, encoder };
        return this.pcmChain;
    }
    getConsumedMs() {
        return this.consumedMs;
    }
    getEffectiveRate() {
        if (!this.pcmChain)
            return 1.0;
        return (this.pcmChain.filters.getRate() *
            this.pcmChain.flowController.getEffectiveRate());
    }
    setVolume(volume) {
        this.volume = volume;
        if (!this.pcmChain && volume === 1.0)
            return;
        this._ensurePcmChain().flowController.setVolume(volume);
    }
    setFilters(filters) {
        this.currentFilters = filters;
        if (!this.pcmChain && !hasActiveFilterState(filters))
            return;
        this._ensurePcmChain().filters.update(filters);
    }
    setFadeVolume(volume) {
        if (!this.pcmChain && volume === 1.0)
            return;
        this._ensurePcmChain().flowController.setFadeVolume(volume);
    }
    fadeTo(volume, durationMs, curve) {
        this._ensurePcmChain().flowController.fadeTo(volume, durationMs, curve);
    }
    tapeTo(durationMs, type, curve) {
        this._ensurePcmChain().flowController.tapeTo(durationMs, type, curve);
    }
    scratchTo(durationMs, style) {
        this._ensurePcmChain().flowController.scratchTo(durationMs, style);
    }
    checkTapeRampCompleted() {
        return this.pcmChain?.flowController.checkTapeRampCompleted() ?? false;
    }
    getTapeRate() {
        return this.pcmChain?.flowController.getTapeRate() ?? 1.0;
    }
    getTapeLagMs() {
        return this.pcmChain?.flowController.getTapeLagMs() ?? 0;
    }
    hasCrossfade() {
        return false;
    }
    checkScratchEffectCompleted() {
        return this.pcmChain?.flowController.checkScratchEffectCompleted() ?? false;
    }
    setLoudnessNormalizer(enabled) {
        this.enableAGC = enabled;
        if (!this.pcmChain && !enabled)
            return;
        this._ensurePcmChain().flowController.setLoudnessNormalizer(enabled);
    }
    _transform(chunk, _encoding, callback) {
        this.consumedMs += getOpusPacketDurationMs(chunk);
        if (!this.pcmChain &&
            this.audioMixer &&
            this.audioMixer.enabled !== false &&
            this.audioMixer.hasActiveLayers()) {
            this._ensurePcmChain();
        }
        if (!this.pcmChain) {
            this.push(chunk);
            callback();
            return;
        }
        if (this.pcmChain.decoder.write(chunk)) {
            callback();
        }
        else {
            this.pcmChain.decoder.once('drain', callback);
        }
    }
    _flush(callback) {
        if (!this.pcmChain)
            return callback();
        const { decoder, encoder } = this.pcmChain;
        if (encoder.readableEnded || encoder.destroyed)
            return callback();
        finished(encoder, () => callback());
        decoder.end();
    }
    _destroy(err, callback) {
        if (this.pcmChain) {
            const { decoder, filters, flowController, encoder } = this.pcmChain;
            this.pcmChain = null;
            encoder.destroy();
            flowController.destroy();
            filters.destroy();
            decoder.destroy();
        }
        callback(err);
    }
}
