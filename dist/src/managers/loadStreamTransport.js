import { StreamTransportServer } from '../playback/streamTransport.js';
import { resolveStreamTransportRoute } from '../playback/streamTransportRouter.js';
export class LoadStreamTransport {
    server;
    active = 0;
    shutdown = new AbortController();
    async close() {
        this.shutdown.abort();
        await (await this.server)?.stop();
    }
    async open(payload, signal, config, dispatch) {
        if (!payload.decodedTrackInfo)
            throw new Error('Missing loadStream track');
        const resolved = payload.resolvedTrackUrl;
        const route = resolveStreamTransportRoute(config, {
            track: payload.decodedTrackInfo,
            protocol: resolved?.protocol,
            rawFormat: typeof resolved?.format === 'string' ? resolved.format : undefined,
            capabilities: resolved?.streamCapabilities,
            additionalData: {
                ...resolved?.additionalData,
                isEncrypted: resolved?.isEncrypted ?? resolved?.additionalData?.isEncrypted
            }
        });
        if (route.transport !== 'worker')
            return null;
        const lifetime = AbortSignal.any([signal, this.shutdown.signal]);
        const timeout = config?.fallback?.handshakeTimeoutMs ?? 5000;
        const limit = config?.limits?.maxConcurrentTransports ?? 0;
        const unavailable = (error) => {
            lifetime.throwIfAborted();
            if (config?.fallback?.onWorkerUnavailable === 'error')
                throw error;
            return null;
        };
        if (limit > 0 && this.active >= limit) {
            return unavailable(new Error('StreamTransport concurrency limit reached'));
        }
        this.active++;
        let committed = false;
        try {
            if (!this.server) {
                const server = new StreamTransportServer({
                    globalReserveBudgetBytes: config?.limits?.maxGlobalReserveBytes,
                    authTimeoutMs: timeout
                });
                this.server = server
                    .start()
                    .then(() => server)
                    .catch((error) => {
                    this.server = undefined;
                    throw error;
                });
            }
            const server = await this.server;
            let lastError = new Error('No source workers available for loadStream');
            for (;;) {
                lifetime.throwIfAborted();
                const attempt = new AbortController();
                const session = server.createStreamSession({
                    playerId: payload.guildId ?? payload.decodedTrackInfo.identifier,
                    watermarks: {
                        lowWatermark: route.watermarks.lowWatermarkBytes,
                        targetWatermark: route.watermarks.targetWatermarkBytes,
                        highWatermark: route.watermarks.highWatermarkBytes
                    }
                });
                const { stream } = session;
                const fail = (error) => {
                    stream.destroy(error);
                };
                const cancel = () => fail(new Error('loadStream cancelled'));
                lifetime.addEventListener('abort', cancel, { once: true });
                const timer = setTimeout(() => fail(new Error('StreamTransport startup timed out')), timeout);
                timer.unref();
                const cleanup = () => {
                    lifetime.removeEventListener('abort', cancel);
                    clearTimeout(timer);
                    attempt.abort();
                    session.cancel();
                };
                try {
                    const ready = new Promise((resolve) => stream.once('readable', resolve));
                    const failed = new Promise((_, reject) => stream.once('error', reject));
                    const started = dispatch({
                        transportSocketPath: session.socketPath,
                        streamIdBytes: session.streamIdBytes,
                        securityTokenBytes: session.securityTokenBytes
                    }, fail, attempt.signal);
                    // Exhaustion must resolve even when no producer connects.
                    const available = await Promise.race([
                        started.then(async (ok) => {
                            if (ok)
                                await ready;
                            return ok;
                        }),
                        failed
                    ]);
                    if (!available)
                        break;
                    clearTimeout(timer);
                    lifetime.throwIfAborted();
                    if (stream.destroyed)
                        throw stream.errored ?? new Error('Source stream closed');
                    committed = true;
                    stream.once('close', () => {
                        cleanup();
                        this.active--;
                    });
                    return stream;
                }
                catch (error) {
                    lastError = error instanceof Error ? error : new Error(String(error));
                }
                finally {
                    session.securityTokenBytes.fill(0);
                    if (!committed)
                        cleanup();
                }
            }
            return unavailable(lastError);
        }
        catch (error) {
            return unavailable(error);
        }
        finally {
            if (!committed)
                this.active--;
        }
    }
}
