import { Buffer } from 'node:buffer';
import { Transform } from 'node:stream';
const SUPPORTED_CURVES = new Set([
    'linear',
    'exponential',
    's-curve',
    'quadratic',
    'sine',
    'sinusoidal'
]);
const DEFAULT_CURVE = 's-curve';
const EMPTY_BUFFER = Buffer.alloc(0);
const EXP_CURVE_K = 3;
const EXP_CURVE_DENOM = Math.exp(EXP_CURVE_K) - 1;
/**
 * Resampling audio transformer that implements tape-like start/stop effects.
 * Uses Cubic Hermite Spline interpolation for high-quality pitch/speed shifting.
 */
export class TapeTransformer extends Transform {
    sampleRate;
    channels;
    currentRate = 1.0;
    tape = null;
    _lastRampCompleted = false;
    inputBuffer = null;
    inputReadPos = 0;
    inputWritePos = 0;
    totalInputFramesRead = 0;
    totalOutputFramesEmitted = 0;
    maxBufferSize;
    constructor(options = {}) {
        super();
        this.sampleRate = options.sampleRate ?? 48000;
        this.channels = options.channels ?? 2;
        this.maxBufferSize = this.sampleRate * this.channels * 15;
    }
    setRate(rate) {
        this.currentRate = Math.max(0.0, Math.min(2.0, rate));
        this.tape = null;
        this._lastRampCompleted = false;
    }
    tapeTo(durationMs, type, curve = DEFAULT_CURVE) {
        const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
        this._lastRampCompleted = false;
        if (duration > 0)
            this._ensureInputBuffer();
        if (duration === 0) {
            this.currentRate = type === 'start' ? 1.0 : 0.0;
            this.tape = null;
            return;
        }
        this.tape = {
            startRate: this.currentRate,
            targetRate: type === 'start' ? 1.0 : 0.0,
            durationMs: duration,
            elapsedMs: 0,
            curve: (SUPPORTED_CURVES.has(curve)
                ? curve
                : DEFAULT_CURVE)
        };
    }
    isActive() {
        return (this.tape !== null ||
            Math.abs(this.currentRate - 1.0) > 0.001 ||
            this.inputWritePos > this.inputReadPos + this.channels * 2);
    }
    checkRampCompleted() {
        if (this._lastRampCompleted) {
            this._lastRampCompleted = false;
            return true;
        }
        return false;
    }
    getRate() {
        return this.currentRate;
    }
    getLagMs() {
        return (((this.totalOutputFramesEmitted - this.totalInputFramesRead) /
            this.sampleRate) *
            1000);
    }
    _ensureInputBuffer() {
        if (!this.inputBuffer) {
            this.inputBuffer = new Float32Array(this.maxBufferSize);
            this.inputReadPos = 0;
            this.inputWritePos = 0;
        }
        return this.inputBuffer;
    }
    _getCurveValue(t, curve) {
        switch (curve) {
            case 'linear':
                return t;
            case 'quadratic':
                return t * t;
            case 'exponential':
                return (Math.exp(EXP_CURVE_K * t) - 1) / EXP_CURVE_DENOM;
            case 's-curve':
                return t * t * (3 - 2 * t);
            case 'sine':
            case 'sinusoidal':
                return (1 - Math.cos(t * Math.PI)) / 2;
            default:
                return t;
        }
    }
    _transform(chunk, _encoding, callback) {
        if (chunk.length === 0) {
            callback();
            return;
        }
        const output = this.process(chunk);
        if (output.length > 0)
            this.push(output);
        callback();
    }
    _flush(callback) {
        const remaining = this.flush();
        if (remaining.length > 0)
            this.push(remaining);
        callback();
    }
    process(chunk) {
        return this._process(chunk, false);
    }
    /** Float32 resampling path used by the Protected flow; output keeps headroom. */
    processFloat32(chunk) {
        return this._process(chunk, true);
    }
    flush() {
        return this._flushInternal(false);
    }
    flushFloat32() {
        return this._flushInternal(true);
    }
    _pushToInputBuffer(chunk, float32, incomingSamples) {
        const bytesPerSample = float32 ? 4 : 2;
        const inputBuffer = this._ensureInputBuffer();
        if (this.inputWritePos + incomingSamples > this.maxBufferSize) {
            this._compact();
            if (this.inputWritePos + incomingSamples > this.maxBufferSize) {
                const overflow = this.inputWritePos + incomingSamples - this.maxBufferSize;
                const samplesToDrop = Math.ceil(overflow / this.channels) * this.channels;
                this.inputReadPos = Math.min(this.inputWritePos, this.inputReadPos + samplesToDrop);
                this._compact();
                if (this.inputWritePos + incomingSamples > this.maxBufferSize) {
                    this.inputReadPos = 0;
                    this.inputWritePos = 0;
                }
            }
        }
        const scale = 1 / 32768;
        for (let i = 0; i < incomingSamples; i++) {
            inputBuffer[this.inputWritePos++] = float32
                ? chunk.readFloatLE(i * bytesPerSample)
                : chunk.readInt16LE(i * bytesPerSample) * scale;
        }
        return inputBuffer;
    }
    _process(chunk, float32) {
        if (chunk.length === 0)
            return chunk;
        if (!this.tape &&
            Math.abs(this.currentRate - 1.0) <= 0.001 &&
            this.inputWritePos <= this.inputReadPos + this.channels * 2) {
            return chunk;
        }
        const bytesPerSample = float32 ? 4 : 2;
        const incomingSamples = chunk.length / bytesPerSample;
        const incomingFrames = Math.floor(incomingSamples / this.channels);
        if (incomingFrames <= 0)
            return EMPTY_BUFFER;
        const inputBuffer = this._pushToInputBuffer(chunk, float32, incomingFrames * this.channels);
        if (!this.tape && this.currentRate <= 0.0001) {
            this.totalOutputFramesEmitted += incomingFrames;
            return Buffer.alloc(incomingFrames * this.channels * bytesPerSample);
        }
        const out = float32
            ? Buffer.allocUnsafe(incomingFrames * this.channels * 4)
            : new Int16Array(incomingFrames * this.channels);
        const sampleDurationMs = 1000 / this.sampleRate;
        let framesWritten = 0;
        for (let f = 0; f < incomingFrames; f++) {
            if (this.tape) {
                this.tape.elapsedMs += sampleDurationMs;
                const t = Math.min(1.0, this.tape.elapsedMs / this.tape.durationMs);
                const curveT = this._getCurveValue(t, this.tape.curve);
                this.currentRate =
                    this.tape.startRate +
                        (this.tape.targetRate - this.tape.startRate) * curveT;
                if (t >= 1.0) {
                    this.currentRate = this.tape.targetRate;
                    this.tape = null;
                    this._lastRampCompleted = true;
                }
            }
            if (this.currentRate <= 0.0001) {
                for (let c = 0; c < this.channels; c++) {
                    const sampleIndex = f * this.channels + c;
                    if (float32)
                        out.writeFloatLE(0, sampleIndex * 4);
                    else
                        out[sampleIndex] = 0;
                }
                this.totalOutputFramesEmitted += 1;
                framesWritten++;
                continue;
            }
            const iPos = Math.floor(this.inputReadPos / this.channels) * this.channels;
            if (iPos + this.channels * 2 >= this.inputWritePos)
                break;
            const frac = (this.inputReadPos - iPos) / this.channels;
            const amp = this.currentRate < 0.05 ? this.currentRate / 0.05 : 1.0;
            for (let c = 0; c < this.channels; c++) {
                const p0 = inputBuffer[iPos - this.channels + c] ?? inputBuffer[iPos + c] ?? 0;
                const p1 = inputBuffer[iPos + c] ?? 0;
                const p2 = inputBuffer[iPos + this.channels + c] ?? 0;
                const p3 = inputBuffer[iPos + this.channels * 2 + c] ?? 0;
                const val = 0.5 *
                    (2 * p1 +
                        (-p0 + p2) * frac +
                        (2 * p0 - 5 * p1 + 4 * p2 - p3) * frac * frac +
                        (-p0 + 3 * p1 - 3 * p2 + p3) * frac * frac * frac) *
                    amp;
                const sampleIndex = f * this.channels + c;
                if (float32)
                    out.writeFloatLE(val, sampleIndex * 4);
                else {
                    ;
                    out[sampleIndex] = Math.max(-32768, Math.min(32767, Math.round(val * 32768)));
                }
            }
            this.inputReadPos += this.currentRate * this.channels;
            this.totalInputFramesRead += this.currentRate;
            this.totalOutputFramesEmitted += 1;
            framesWritten++;
        }
        if (this.inputReadPos > this.sampleRate * this.channels * 2) {
            this._compact();
        }
        if (framesWritten === 0)
            return EMPTY_BUFFER;
        const writtenSamples = framesWritten * this.channels;
        if (float32) {
            const buf = out;
            return framesWritten === incomingFrames
                ? buf
                : buf.subarray(0, writtenSamples * 4);
        }
        const int16Out = out;
        return Buffer.from(int16Out.buffer, int16Out.byteOffset, writtenSamples * 2);
    }
    _flushInternal(float32) {
        if (!this.inputBuffer ||
            this.inputReadPos >= this.inputWritePos ||
            (!this.tape && this.currentRate <= 0.0001)) {
            this.inputReadPos = 0;
            this.inputWritePos = 0;
            this.tape = null;
            return EMPTY_BUFFER;
        }
        const bytesPerSample = float32 ? 4 : 2;
        const remainingInputFrames = Math.floor((this.inputWritePos - this.inputReadPos) / this.channels);
        if (remainingInputFrames <= 0) {
            this.inputReadPos = 0;
            this.inputWritePos = 0;
            this.tape = null;
            return EMPTY_BUFFER;
        }
        const maxDrainFrames = Math.min(this.sampleRate * 5, Math.max(remainingInputFrames, Math.ceil(remainingInputFrames / Math.max(0.1, this.currentRate)) + 64));
        const out = float32
            ? Buffer.allocUnsafe(maxDrainFrames * this.channels * 4)
            : new Int16Array(maxDrainFrames * this.channels);
        const sampleDurationMs = 1000 / this.sampleRate;
        const inputBuffer = this.inputBuffer;
        let framesWritten = 0;
        for (let f = 0; f < maxDrainFrames; f++) {
            if (this.tape) {
                this.tape.elapsedMs += sampleDurationMs;
                const t = Math.min(1.0, this.tape.elapsedMs / this.tape.durationMs);
                const curveT = this._getCurveValue(t, this.tape.curve);
                this.currentRate =
                    this.tape.startRate +
                        (this.tape.targetRate - this.tape.startRate) * curveT;
                if (t >= 1.0) {
                    this.currentRate = this.tape.targetRate;
                    this.tape = null;
                    this._lastRampCompleted = true;
                }
            }
            if (this.currentRate <= 0.0001)
                break;
            const iPos = Math.floor(this.inputReadPos / this.channels) * this.channels;
            if (iPos >= this.inputWritePos)
                break;
            const frac = (this.inputReadPos - iPos) / this.channels;
            const amp = this.currentRate < 0.05 ? this.currentRate / 0.05 : 1.0;
            for (let c = 0; c < this.channels; c++) {
                const idx0 = Math.max(c, iPos - this.channels + c);
                const idx1 = Math.min(this.inputWritePos - this.channels + c, iPos + c);
                const idx2 = Math.min(this.inputWritePos - this.channels + c, iPos + this.channels + c);
                const idx3 = Math.min(this.inputWritePos - this.channels + c, iPos + this.channels * 2 + c);
                const p0 = inputBuffer[idx0] ?? 0;
                const p1 = inputBuffer[idx1] ?? 0;
                const p2 = inputBuffer[idx2] ?? p1;
                const p3 = inputBuffer[idx3] ?? p2;
                const val = 0.5 *
                    (2 * p1 +
                        (-p0 + p2) * frac +
                        (2 * p0 - 5 * p1 + 4 * p2 - p3) * frac * frac +
                        (-p0 + 3 * p1 - 3 * p2 + p3) * frac * frac * frac) *
                    amp;
                const sampleIndex = f * this.channels + c;
                if (float32)
                    out.writeFloatLE(val, sampleIndex * 4);
                else {
                    ;
                    out[sampleIndex] = Math.max(-32768, Math.min(32767, Math.round(val * 32768)));
                }
            }
            this.inputReadPos += this.currentRate * this.channels;
            this.totalInputFramesRead += this.currentRate;
            this.totalOutputFramesEmitted += 1;
            framesWritten++;
        }
        this.inputReadPos = 0;
        this.inputWritePos = 0;
        this.tape = null;
        if (framesWritten === 0)
            return EMPTY_BUFFER;
        const writtenSamples = framesWritten * this.channels;
        if (float32) {
            return out.subarray(0, writtenSamples * bytesPerSample);
        }
        const int16Out = out;
        return Buffer.from(int16Out.buffer, int16Out.byteOffset, writtenSamples * bytesPerSample);
    }
    _destroy(_err, cb) {
        this.inputBuffer = null;
        this.tape = null;
        cb(null);
    }
    _compact() {
        if (!this.inputBuffer)
            return;
        const integralReadPos = Math.floor(this.inputReadPos / this.channels) * this.channels;
        const fractionalReadPos = this.inputReadPos - integralReadPos;
        if (integralReadPos <= 0)
            return;
        const remaining = this.inputWritePos - integralReadPos;
        if (remaining > 0) {
            this.inputBuffer.copyWithin(0, integralReadPos, this.inputWritePos);
        }
        this.inputReadPos = fractionalReadPos;
        this.inputWritePos = Math.max(0, remaining);
    }
}
