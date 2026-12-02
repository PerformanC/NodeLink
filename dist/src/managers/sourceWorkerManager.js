import cluster from 'node:cluster';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import { LoadStreamTransport } from './loadStreamTransport.js';
import { logger } from '../utils.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
class SourceWorkerExitedError extends Error {
}
const hasSocketSend = (res) => !!res.send;
const resolvePlaybackExecPath = () => {
    const distIndex = path.resolve(__dirname, '../index.js');
    if (fs.existsSync(distIndex))
        return distIndex;
    return path.resolve(__dirname, '../index.ts');
};
const resolveSourceExecPath = () => {
    const distSourceWorker = path.resolve(__dirname, '../workers/source.js');
    if (fs.existsSync(distSourceWorker))
        return distSourceWorker;
    return path.resolve(__dirname, '../workers/source.ts');
};
const parseBool = (value) => {
    if (value === true)
        return true;
    if (value === false)
        return false;
    return (typeof value === 'string' &&
        ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()));
};
const parsePositiveInt = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const parseExecArgv = (value) => {
    if (Array.isArray(value)) {
        return value.map((v) => String(v).trim()).filter(Boolean);
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        return value
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean);
    }
    return [];
};
const buildSourceWorkerExecArgv = (options = null) => {
    const args = new Set(process.execArgv || []);
    const runtime = options?.cluster?.runtime || {};
    const env = process.env;
    for (const arg of Array.from(args)) {
        if (arg.startsWith('--max-old-space-size=') || arg === '--expose-gc')
            args.delete(arg);
    }
    const maxOldSpaceMb = parsePositiveInt(env.NODELINK_SOURCE_WORKER_MAX_OLD_SPACE_MB ??
        runtime.sourceWorkerMaxOldSpaceMb ??
        0);
    if (maxOldSpaceMb > 0) {
        args.add(`--max-old-space-size=${maxOldSpaceMb}`);
    }
    const exposeGc = parseBool(env.NODELINK_SOURCE_WORKER_EXPOSE_GC) ||
        parseBool(runtime.sourceWorkerExposeGc);
    if (exposeGc) {
        args.add('--expose-gc');
    }
    const configExtraArgs = parseExecArgv(runtime.sourceWorkerExecArgv);
    for (const arg of configExtraArgs) {
        args.add(arg);
    }
    const envExtraArgs = parseExecArgv(env.NODELINK_SOURCE_WORKER_EXEC_ARGV);
    for (const arg of envExtraArgs) {
        args.add(arg);
    }
    const execPath = resolveSourceExecPath();
    if (execPath.endsWith('.ts')) {
        args.add('--experimental-strip-types');
    }
    return Array.from(args);
};
class SourceWorkerManager {
    nodelink;
    workers;
    requests;
    workerLoads;
    healthProbeSources;
    maxWorkers;
    scaleUpThreshold;
    scaleCooldownMs;
    lastScaleUpAt;
    socketPath;
    server;
    isDestroying;
    _onClusterExit;
    clientSockets;
    workerSockets;
    pendingSocketFrames;
    workerActiveTransports;
    streamTransportOwners;
    loadStreamTransport = new LoadStreamTransport();
    downloadOwners = new Map();
    constructor(nodelink) {
        this.nodelink = nodelink;
        this.workers = [];
        this.requests = new Map();
        this.workerLoads = new Map(); // worker.id -> pending count
        this.healthProbeSources = [];
        this.maxWorkers = Math.max(1, nodelink.options.cluster?.specializedSourceWorker?.count || 1);
        this.scaleUpThreshold =
            nodelink.options.cluster?.specializedSourceWorker?.scaleUpThreshold || 30;
        this.scaleCooldownMs =
            nodelink.options.cluster?.specializedSourceWorker?.scaleCooldownMs || 1500;
        this.lastScaleUpAt = 0;
        this.socketPath =
            os.platform() === 'win32'
                ? `\\\\.\\pipe\\nodelink-source-${crypto.randomBytes(8).toString('hex')}`
                : `/tmp/nodelink-source-${crypto.randomBytes(8).toString('hex')}.sock`;
        this.server = null;
        this.isDestroying = false;
        this._onClusterExit = null;
        this.clientSockets = new Set();
        this.workerSockets = new Map();
        this.pendingSocketFrames = new Map();
        this.workerActiveTransports = new Map();
        this.streamTransportOwners = new Map();
    }
    _registerWorkerSocket(pid, socket) {
        const worker = this.workers.find((w) => w.process?.pid === pid);
        if (!worker)
            return;
        const existing = this.workerSockets.get(worker.id);
        if (existing && existing !== socket) {
            try {
                existing.destroy();
            }
            catch { }
        }
        ;
        socket._workerId = worker.id;
        this.workerSockets.set(worker.id, socket);
        const queued = this.pendingSocketFrames.get(worker.id);
        if (queued && queued.length > 0) {
            this.pendingSocketFrames.delete(worker.id);
            for (const frame of queued) {
                if (!this.requests.has(frame.id))
                    continue;
                this._sendTaskFrame(socket, frame.id, frame.type, frame.payload);
            }
        }
    }
    _dispatchTaskToWorkerSocket(workerId, id, task, payload) {
        const serialized = v8.serialize({ task, payload });
        const socket = this.workerSockets.get(workerId);
        if (socket && !socket.destroyed && socket.writable) {
            this._sendTaskFrame(socket, id, 6, serialized);
            return;
        }
        let queue = this.pendingSocketFrames.get(workerId);
        if (!queue) {
            queue = [];
            this.pendingSocketFrames.set(workerId, queue);
        }
        queue.push({ id, type: 6, payload: serialized });
    }
    _removeWorkerSocket(socket) {
        const workerId = socket._workerId;
        if (workerId && this.workerSockets.get(workerId) === socket) {
            this.workerSockets.delete(workerId);
        }
    }
    _sendTaskFrame(socket, id, type, payload) {
        if (!socket || socket.destroyed || !socket.writable)
            return false;
        const idBuf = Buffer.from(id, 'utf8');
        const header = Buffer.allocUnsafe(6);
        header.writeUInt8(idBuf.length, 0);
        header.writeUInt8(type, 1);
        header.writeUInt32BE(payload.length, 2);
        try {
            socket.cork();
            socket.write(header);
            if (idBuf.length > 0)
                socket.write(idBuf);
            socket.write(payload);
            socket.uncork();
            return true;
        }
        catch {
            return false;
        }
    }
    _safeUnlinkSocketPath() {
        if (!this.socketPath || os.platform() === 'win32')
            return;
        try {
            if (fs.existsSync(this.socketPath))
                fs.unlinkSync(this.socketPath);
        }
        catch { }
    }
    async start() {
        this._safeUnlinkSocketPath();
        this.server = net.createServer((socket) => {
            this.clientSockets.add(socket);
            const frameChunks = [];
            let frameBytes = 0;
            socket.on('error', () => {
                // Ignore per-connection transport errors (EPIPE/ECONNRESET).
            });
            socket.on('close', () => {
                this.clientSockets.delete(socket);
                this._removeWorkerSocket(socket);
            });
            const peekBytes = (count) => {
                const first = frameChunks[0];
                if (first && first.length >= count)
                    return first.subarray(0, count);
                const out = Buffer.allocUnsafe(count);
                let offset = 0;
                for (const piece of frameChunks) {
                    const take = Math.min(piece.length, count - offset);
                    piece.copy(out, offset, 0, take);
                    offset += take;
                    if (offset >= count)
                        break;
                }
                return out;
            };
            const readBytes = (count) => {
                const out = Buffer.allocUnsafe(count);
                let offset = 0;
                while (offset < count) {
                    const piece = frameChunks[0];
                    if (!piece)
                        break;
                    const take = Math.min(piece.length, count - offset);
                    piece.copy(out, offset, 0, take);
                    offset += take;
                    if (take === piece.length)
                        frameChunks.shift();
                    else
                        frameChunks[0] = piece.subarray(take);
                }
                frameBytes = Math.max(0, frameBytes - count);
                return out;
            };
            socket.on('data', (chunk) => {
                if (!chunk.length)
                    return;
                frameChunks.push(chunk);
                frameBytes += chunk.length;
                while (frameBytes >= 6) {
                    const header = peekBytes(6);
                    const idSize = header.readUInt8(0);
                    const type = header.readUInt8(1);
                    const payloadSize = header.readUInt32BE(2);
                    const totalSize = 6 + idSize + payloadSize;
                    if (frameBytes < totalSize)
                        break;
                    const frame = readBytes(totalSize);
                    const id = frame.toString('utf8', 6, 6 + idSize);
                    const payload = frame.subarray(6 + idSize);
                    if (type === 5) {
                        try {
                            const data = v8.deserialize(payload);
                            if (data?.pid) {
                                this._registerWorkerSocket(data.pid, socket);
                            }
                        }
                        catch { }
                        continue;
                    }
                    if (type === 4) {
                        const request = this.requests.get(id);
                        if (request) {
                            if (request.timeout) {
                                clearTimeout(request.timeout);
                                request.timeout = null;
                            }
                            try {
                                const data = v8.deserialize(payload);
                                const resAny = request.res;
                                if (typeof resAny.endBinary === 'function') {
                                    resAny.endBinary(data);
                                }
                                else {
                                    const jsonBuf = Buffer.from(JSON.stringify(data));
                                    if (!request.res.headersSent) {
                                        request.res.setHeader?.('Content-Type', 'application/json');
                                        request.res.writeHead(200);
                                    }
                                    request.res.write(jsonBuf);
                                    request.res.end();
                                }
                            }
                            catch (e) {
                                request.res.writeHead(500);
                                request.res.end(e.message);
                            }
                            this._cleanupRequest(id, request);
                        }
                        continue;
                    }
                    const request = this.requests.get(id);
                    if (request) {
                        if (type === 0) {
                            if (request.timeout) {
                                clearTimeout(request.timeout);
                                request.timeout = null;
                            }
                            if (!request.res.headersSent) {
                                const headers = request.options?.headers;
                                if (headers) {
                                    for (const [key, value] of Object.entries(headers)) {
                                        request.res.setHeader?.(key, value);
                                    }
                                }
                                else {
                                    request.res.setHeader?.('Content-Type', 'application/json');
                                }
                                request.res.writeHead(request.options?.statusCode || 200);
                            }
                            try {
                                request.res.write(payload);
                            }
                            catch {
                                this._cleanupRequest(id, request);
                            }
                        }
                        else if (type === 1) {
                            try {
                                request.res.end();
                            }
                            catch { }
                            this._cleanupRequest(id, request);
                        }
                        else if (type === 3) {
                            if (request.timeout) {
                                clearTimeout(request.timeout);
                                request.timeout = null;
                            }
                            if (!request.res.headersSent && request.options?.isWebSocket) {
                                if (hasSocketSend(request.res)) {
                                    request.res.send(payload);
                                }
                                else {
                                    request.res.write(payload);
                                }
                            }
                            else if (!request.res.headersSent) {
                                request.res.setHeader?.('Content-Type', 'application/json');
                                request.res.writeHead(200);
                                try {
                                    request.res.write(payload);
                                }
                                catch {
                                    this._cleanupRequest(id, request);
                                }
                            }
                            else {
                                try {
                                    request.res.write(payload);
                                }
                                catch {
                                    this._cleanupRequest(id, request);
                                }
                            }
                        }
                        else if (type === 2) {
                            const errorMsg = payload.toString('utf8');
                            if (!request.res.headersSent) {
                                request.res.writeHead(500, {
                                    'Content-Type': 'application/json'
                                });
                                request.res.end(JSON.stringify({
                                    timestamp: Date.now(),
                                    status: 500,
                                    error: 'Worker Error',
                                    message: errorMsg,
                                    path: request.req.url
                                }));
                            }
                            else {
                                request.res.end();
                            }
                            this._cleanupRequest(id, request);
                        }
                    }
                }
            });
        });
        await new Promise((resolve, reject) => {
            const server = this.server;
            if (!server) {
                reject(new Error('Source socket server was not initialized'));
                return;
            }
            server.on('error', (err) => {
                logger('error', 'SourceCluster', `Server error: ${err.message}`);
                reject(err);
            });
            server.listen({ path: this.socketPath, exclusive: true }, () => {
                logger('info', 'SourceCluster', `Source server listening at ${this.socketPath}`);
                resolve();
            });
        });
        const sourceExecArgv = buildSourceWorkerExecArgv(this.nodelink.options);
        cluster.setupPrimary({
            exec: resolveSourceExecPath(),
            ...(sourceExecArgv.length > 0 ? { execArgv: sourceExecArgv } : {})
        });
        // Start with one source worker and scale up based on demand.
        this._forkWorker();
        cluster.setupPrimary({ exec: resolvePlaybackExecPath() });
        this._onClusterExit = (worker, _code, _signal) => {
            if (worker.workerType !== 'source')
                return;
            this.workerSockets.delete(worker.id);
            this.pendingSocketFrames.delete(worker.id);
            if (this.isDestroying)
                return;
            logger('warn', 'SourceCluster', `Source worker manager ${worker.process.pid} exited. Respawning...`);
            const index = this.workers.indexOf(worker);
            if (index === -1)
                return;
            this.workers.splice(index, 1);
            const lost = new SourceWorkerExitedError(`Source worker ${worker.id} exited`);
            for (const request of this.requests.values()) {
                if (request.workerId === worker.id)
                    request.fail?.(lost);
            }
            for (const notify of this.downloadOwners.get(worker.id) || [])
                notify(lost);
            this.downloadOwners.delete(worker.id);
            for (const [streamId, owner] of this.streamTransportOwners) {
                if (owner === worker.id)
                    this.streamTransportOwners.delete(streamId);
            }
            this.workerActiveTransports.delete(worker.id);
            this.workerLoads.delete(worker.id);
            // Keep at least one source worker alive.
            if (this.workers.length === 0) {
                cluster.setupPrimary({
                    exec: resolveSourceExecPath(),
                    ...(sourceExecArgv.length > 0 ? { execArgv: sourceExecArgv } : {})
                });
                this._forkWorker();
                cluster.setupPrimary({ exec: resolvePlaybackExecPath() });
            }
            else {
                this._tryScaleUp(true);
            }
        };
        cluster.on('exit', this._onClusterExit);
    }
    _forkWorker() {
        const worker = cluster.fork({
            WORKER_TYPE: 'source',
            SOURCE_SOCKET_PATH: this.socketPath
        });
        worker.workerType = 'source';
        worker.on('message', (msg) => {
            if (msg.type === 'ready') {
                logger('info', 'SourceCluster', `Source worker manager ${msg.pid} ready`);
            }
            else if (msg.type === 'sourceHealthMetric') {
                const healthManager = this.nodelink.sourceHealthManager;
                if (healthManager) {
                    if (msg.payload.success) {
                        healthManager.recordSuccess(msg.payload.sourceName, msg.payload.duration);
                    }
                    else {
                        healthManager.recordFailure(msg.payload.sourceName, msg.payload.duration, msg.payload.error);
                    }
                }
            }
            else if (msg.type === 'sourceHealthReady') {
                this.healthProbeSources = msg.payload.sources;
                this.nodelink.sourceHealthManager?.setProbeSources(msg.payload.sources);
            }
        });
        worker.on('error', (err) => {
            logger('error', 'SourceCluster', `Source worker ${worker.id} error: ${err.message}`);
        });
        this.workers.push(worker);
        this.workerLoads.set(worker.id, 0);
    }
    /** Runs a lightweight declarative health case on an available source worker. */
    getHealthProbeSources() {
        return [...this.healthProbeSources];
    }
    /** Runs a lightweight declarative health case on an available source worker. */
    async runHealthProbe(sourceName) {
        const worker = this.workers
            .filter((candidate) => candidate?.isConnected?.())
            .sort((a, b) => (this.workerLoads.get(a.id) || 0) - (this.workerLoads.get(b.id) || 0))[0];
        if (!worker)
            throw new Error('No source worker is available for health probe');
        await this._executeOnWorker(worker, 'sourceHealthProbe', { sourceName }, { timeoutMs: 7000 });
    }
    _decrementLoad(workerId) {
        const load = this.workerLoads.get(workerId) || 0;
        this.workerLoads.set(workerId, Math.max(0, load - 1));
        this._tryScaleUp(false);
    }
    _getTotalLoad() {
        let total = 0;
        for (const load of this.workerLoads.values()) {
            total += load || 0;
        }
        for (const load of this.workerActiveTransports.values())
            total += load;
        for (const streams of this.downloadOwners.values())
            total += streams.size;
        return total;
    }
    _tryScaleUp(force = false) {
        if (this.isDestroying)
            return false;
        if (this.workers.length >= this.maxWorkers)
            return false;
        const now = Date.now();
        if (!force && now - this.lastScaleUpAt < this.scaleCooldownMs)
            return false;
        const totalLoad = this._getTotalLoad();
        const threshold = this.workers.length * this.scaleUpThreshold;
        if (!force && totalLoad <= threshold)
            return false;
        const sourceExecArgv = buildSourceWorkerExecArgv(this.nodelink.options);
        cluster.setupPrimary({
            exec: resolveSourceExecPath(),
            ...(sourceExecArgv.length > 0 ? { execArgv: sourceExecArgv } : {})
        });
        this._forkWorker();
        cluster.setupPrimary({ exec: resolvePlaybackExecPath() });
        this.lastScaleUpAt = now;
        logger('info', 'SourceCluster', `Scaling up source workers: ${this.workers.length}/${this.maxWorkers} (load=${totalLoad}, threshold=${threshold})`);
        return true;
    }
    async destroy() {
        this.isDestroying = true;
        const closingTransport = this.loadStreamTransport.close();
        if (this._onClusterExit) {
            try {
                cluster.off('exit', this._onClusterExit);
            }
            catch { }
            this._onClusterExit = null;
        }
        for (const request of this.requests.values()) {
            try {
                if (request.timeout)
                    clearTimeout(request.timeout);
            }
            catch { }
            try {
                if (!request.res.headersSent) {
                    request.res.writeHead(503, { 'Content-Type': 'application/json' });
                    request.res.end(JSON.stringify({
                        timestamp: Date.now(),
                        status: 503,
                        error: 'Service Unavailable',
                        message: 'Source worker manager shutting down.',
                        path: request.req?.url
                    }));
                }
                else {
                    request.res.end();
                }
            }
            catch { }
        }
        this.requests.clear();
        this.workerLoads.clear();
        this.pendingSocketFrames.clear();
        for (const socket of this.clientSockets) {
            try {
                socket.destroy();
            }
            catch { }
        }
        this.clientSockets.clear();
        if (this.server) {
            try {
                this.server.close();
            }
            catch { }
            this.server = null;
        }
        this._safeUnlinkSocketPath();
        for (const worker of this.workers) {
            try {
                if (worker?.isConnected())
                    worker.process.kill();
            }
            catch { }
        }
        this.workers = [];
        await closingTransport;
    }
    _cleanupRequest(id, request) {
        if (!request || request.cleaned)
            return;
        request.cleaned = true;
        request.detachAbort?.();
        if (request.timeout)
            clearTimeout(request.timeout);
        if (request.task === 'loadLiveChat') {
            this._dispatchTaskToWorkerSocket(request.workerId, id, 'cancelLiveChat', {
                id
            });
        }
        this._decrementLoad(request.workerId);
        this.requests.delete(id);
    }
    delegate(req, res, task, payload, options = {}) {
        const id = crypto.randomBytes(16).toString('hex');
        const bestWorker = this.leastLoadedWorker();
        if (!bestWorker)
            return false;
        const request = {
            req,
            res,
            task,
            timeout: null,
            workerId: bestWorker.id,
            options,
            cleaned: false
        };
        request.timeout = setTimeout(() => {
            const activeRequest = this.requests.get(id);
            if (activeRequest) {
                if (!res.headersSent) {
                    res.writeHead(504, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error: 'Gateway Timeout',
                        message: 'Source worker timed out'
                    }));
                }
                else {
                    res.end();
                }
                this._cleanupRequest(id, activeRequest);
            }
        }, 60000);
        this.requests.set(id, request);
        this.workerLoads.set(bestWorker.id, (this.workerLoads.get(bestWorker.id) || 0) + 1);
        this._tryScaleUp(false);
        res.on?.('close', () => {
            this._cleanupRequest(id, request);
        });
        this._dispatchTaskToWorkerSocket(bestWorker.id, id, task, payload);
        return true;
    }
    _createInternalResponse(resolve, reject, parseJson) {
        let statusCode = 200;
        const chunks = [];
        return {
            headersSent: false,
            setHeader() { },
            writeHead(code) {
                statusCode = code;
                this.headersSent = true;
            },
            write(chunk) {
                if (chunk)
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            },
            endBinary(data) {
                this.headersSent = true;
                resolve(data);
            },
            end(chunk) {
                if (chunk)
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                const raw = Buffer.concat(chunks).toString('utf8');
                if (statusCode >= 400) {
                    reject(new Error(raw || `Source worker returned status ${statusCode}`));
                    return;
                }
                if (!parseJson) {
                    resolve(raw);
                    return;
                }
                if (!raw) {
                    resolve(null);
                    return;
                }
                try {
                    resolve(JSON.parse(raw));
                }
                catch {
                    resolve(raw);
                }
            },
            on() { }
        };
    }
    _executeOnWorker(worker, task, payload, options = {}) {
        const id = crypto.randomBytes(16).toString('hex');
        const timeoutCandidate = options.timeoutMs;
        const timeoutMs = typeof timeoutCandidate === 'number' &&
            Number.isFinite(timeoutCandidate) &&
            timeoutCandidate > 0
            ? timeoutCandidate
            : 60000;
        const parseJson = options.parseJson !== false;
        return new Promise((resolve, reject) => {
            const res = this._createInternalResponse(resolve, reject, parseJson);
            const req = { url: '/internal/source-worker-task' };
            const request = {
                req,
                res,
                task,
                timeout: null,
                workerId: worker.id,
                options,
                cleaned: false
            };
            const fail = (error) => {
                const activeRequest = this.requests.get(id);
                if (!activeRequest)
                    return;
                const queued = this.pendingSocketFrames.get(worker.id);
                if (queued) {
                    const filtered = queued.filter((frame) => frame.id !== id);
                    if (filtered.length > 0) {
                        this.pendingSocketFrames.set(worker.id, filtered);
                    }
                    else {
                        this.pendingSocketFrames.delete(worker.id);
                    }
                }
                this._cleanupRequest(id, activeRequest);
                reject(error);
            };
            const signal = options.signal;
            request.fail = fail;
            if (signal?.aborted) {
                reject(signal.reason);
                return;
            }
            if (signal) {
                const onAbort = () => fail(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
                request.detachAbort = () => signal.removeEventListener('abort', onAbort);
            }
            request.timeout = setTimeout(() => fail(new Error(`Source worker task '${task}' timed out`)), timeoutMs);
            this.requests.set(id, request);
            const currentLoad = this.workerLoads.get(worker.id) || 0;
            this.workerLoads.set(worker.id, currentLoad + 1);
            this._tryScaleUp(false);
            this._dispatchTaskToWorkerSocket(worker.id, id, task, payload);
        });
    }
    get hasAvailableWorkers() {
        return this.workers.some((worker) => worker?.isConnected?.());
    }
    leastLoadedWorker(candidates = this.workers) {
        let best = null;
        let minimum = Infinity;
        for (const worker of candidates) {
            if (!worker.isConnected())
                continue;
            const load = (this.workerLoads.get(worker.id) || 0) +
                (this.workerActiveTransports.get(worker.id) || 0) +
                (this.downloadOwners.get(worker.id)?.size || 0);
            if (load < minimum) {
                best = worker;
                minimum = load;
            }
        }
        return best;
    }
    openLoadStream(payload, signal) {
        const candidates = [...this.workers];
        return this.loadStreamTransport.open(payload, signal, this.nodelink.options.cluster?.streamTransport, async (credentials, onWorkerLost, attemptSignal) => {
            const worker = this.leastLoadedWorker(candidates);
            if (!worker || this.isDestroying || attemptSignal.aborted)
                return false;
            candidates.splice(candidates.indexOf(worker), 1);
            const active = this.downloadOwners.get(worker.id) ||
                new Set();
            active.add(onWorkerLost);
            this.downloadOwners.set(worker.id, active);
            attemptSignal.addEventListener('abort', () => {
                active.delete(onWorkerLost);
                if (!active.size)
                    this.downloadOwners.delete(worker.id);
            }, { once: true });
            await this._executeOnWorker(worker, 'startLoadStreamTransport', { ...payload, ...credentials }, { signal: attemptSignal });
            return true;
        });
    }
    execute(task, payload, options = {}) {
        let bestWorker = null;
        if (task === 'getTrackUrl')
            return this.resolveTrackUrlOnWorker(payload, options);
        const streamIdHex = payload &&
            typeof payload === 'object' &&
            'streamIdHex' in payload &&
            typeof payload.streamIdHex === 'string'
            ? payload.streamIdHex
            : null;
        if (task === 'cancelStreamTransport' && streamIdHex) {
            const ownerId = this.streamTransportOwners.get(streamIdHex);
            if (ownerId !== undefined) {
                this.streamTransportOwners.delete(streamIdHex);
                const active = this.workerActiveTransports.get(ownerId) || 0;
                if (active > 1) {
                    this.workerActiveTransports.set(ownerId, active - 1);
                }
                else {
                    this.workerActiveTransports.delete(ownerId);
                }
                const ownerWorker = this.workers.find((w) => w.id === ownerId && w?.isConnected?.());
                if (ownerWorker)
                    bestWorker = ownerWorker;
            }
        }
        if (!bestWorker) {
            bestWorker = this.leastLoadedWorker();
        }
        if (!bestWorker) {
            return Promise.reject(new Error('No available source workers'));
        }
        let transportKey = null;
        if (task === 'startStreamTransport' &&
            payload &&
            typeof payload === 'object' &&
            'streamIdBytes' in payload &&
            payload.streamIdBytes instanceof
                Uint8Array) {
            transportKey = Buffer.from(payload.streamIdBytes).toString('hex');
            this.streamTransportOwners.set(transportKey, bestWorker.id);
            this.workerActiveTransports.set(bestWorker.id, (this.workerActiveTransports.get(bestWorker.id) || 0) + 1);
        }
        logger('debug', 'SourceCluster', `Dispatching task '${task}' to source worker ${bestWorker.id} (pid: ${bestWorker.process?.pid || 'unknown'})`);
        const promise = this._executeOnWorker(bestWorker, task, payload, options);
        if (transportKey) {
            const ownerWorkerId = bestWorker.id;
            return promise.catch((err) => {
                if (this.streamTransportOwners.delete(transportKey)) {
                    const active = this.workerActiveTransports.get(ownerWorkerId) || 0;
                    if (active > 1) {
                        this.workerActiveTransports.set(ownerWorkerId, active - 1);
                    }
                    else {
                        this.workerActiveTransports.delete(ownerWorkerId);
                    }
                }
                throw err;
            });
        }
        return promise;
    }
    async resolveTrackUrlOnWorker(payload, options) {
        const candidates = [...this.workers];
        let lastError = new Error('No available source workers');
        while (!this.isDestroying) {
            const worker = this.leastLoadedWorker(candidates);
            if (!worker)
                break;
            candidates.splice(candidates.indexOf(worker), 1);
            try {
                return (await this._executeOnWorker(worker, 'getTrackUrl', payload, options));
            }
            catch (error) {
                if (!(error instanceof SourceWorkerExitedError))
                    throw error;
                lastError = error;
            }
        }
        throw lastError;
    }
    async executeAll(task, payload, options = {}) {
        const targets = this.workers.filter((worker) => worker?.isConnected?.());
        const settled = await Promise.allSettled(targets.map((worker) => this._executeOnWorker(worker, task, payload, options).then((response) => ({
            clusterId: worker.id,
            pid: worker.process?.pid || null,
            response
        }))));
        return settled.map((entry, index) => {
            const worker = targets[index];
            if (!worker) {
                return {
                    clusterId: -1,
                    pid: null,
                    error: 'Unknown source worker'
                };
            }
            if (entry.status === 'fulfilled')
                return entry.value;
            return {
                clusterId: worker.id,
                pid: worker.process?.pid || null,
                error: entry.reason instanceof Error
                    ? entry.reason.message
                    : String(entry.reason)
            };
        });
    }
}
export default SourceWorkerManager;
