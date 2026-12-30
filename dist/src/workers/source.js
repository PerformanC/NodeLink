var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx, extraExtensions, ignoreCase) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        if (extraExtensions) {
            for (var extension in extraExtensions) {
                var suffix = path.slice(-extension.length);
                if (suffix === extension || ignoreCase && suffix.toLowerCase() === extension.toLowerCase()) {
                    var output = extraExtensions[extension];
                    return output === extension ? path : path.slice(0, -extension.length) + output;
                }
            }
        }
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import inspector from 'node:inspector/promises';
import net from 'node:net';
import { createHistogram, monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import v8 from 'node:v8';
import { resolveRootConfigUrl } from '../bootstrap/config.js';
import { getUnsupportedProfilerAction } from '../bootstrap/runtime.js';
import { migrateConfig } from '../modules/config/configMigration.js';
import { createPcmResponse } from '../playback/pcmRange.js';
import { StreamTransportClient } from '../playback/streamTransport.js';
import * as utils from '../utils.js';
import { createHeadQueue, dequeueHeadQueue, enqueueHeadQueue, getHeadQueueLength } from './headQueue.js';
import { MAX_SOURCE_METADATA_BYTES, MAX_SOURCE_PAYLOAD_BYTES, parsePositiveInt, readSourceFrames, SourceFrame, writeSourceFrame } from './sourceProtocol.js';
const getActiveResourcesBreakdown = () => {
    const list = process.getActiveResourcesInfo?.() ?? [];
    const counters = {};
    for (const item of list) {
        counters[item] = (counters[item] || 0) + 1;
    }
    return counters;
};
const getHeapSpaces = () => v8.getHeapSpaceStatistics().map((space) => ({
    spaceName: space.space_name,
    spaceSize: space.space_size,
    spaceUsedSize: space.space_used_size,
    spaceAvailableSize: space.space_available_size,
    physicalSpaceSize: space.physical_space_size
}));
/**
 * Loads NodeLink configuration
 * @returns Configuration object
 * @internal
 */
async function loadConfig() {
    const resolveConfigExport = (importedModule, fileName) => {
        const candidate = importedModule.default ??
            importedModule.config;
        if (candidate &&
            typeof candidate === 'object' &&
            Object.keys(candidate).length > 0) {
            return candidate;
        }
        throw new Error(`[ERROR] Config: ${fileName} must export a non-empty configuration object (default export or named "config").`);
    };
    const candidates = [
        'config.ts',
        'config.js',
        'config.default.ts',
        'config.default.js'
    ];
    for (const fileName of candidates) {
        try {
            const module = await import(__rewriteRelativeImportExtension(resolveRootConfigUrl(fileName)));
            const raw = resolveConfigExport(module, fileName);
            return migrateConfig(raw);
        }
        catch (error) {
            const err = error;
            const isNotFound = err.code === 'ERR_MODULE_NOT_FOUND' ||
                err.code === 'ENOENT' ||
                err.message?.includes('Cannot find module');
            if (isNotFound)
                continue;
            throw error;
        }
    }
    throw new Error('[ERROR] Config: Failed to load configuration (config.ts/config.js/config.default.ts/config.default.js).');
}
const config = await loadConfig();
utils.applyEnvOverrides(config);
const specConfig = config.cluster?.specializedSourceWorker ?? {};
const taskQueue = createHeadQueue();
const streamQueue = createHeadQueue();
const limit = parsePositiveInt(specConfig.maxConcurrentTasks ?? specConfig.tasksPerWorker, 64);
const streamLimit = parsePositiveInt(specConfig.maxConcurrentStreams, 32);
const queueLimit = parsePositiveInt(specConfig.maxQueuedTasks, 512);
const tasksInProgress = new Map();
const openingTransports = new Map();
const loadCredits = new Map();
const timings = new Map();
let activeTasks = 0;
let activeStreams = 0;
let activeChatCount = 0;
let draining = false;
let statsTimer;
let controlSocket;
const EMPTY_FRAME = Buffer.alloc(0);
function withControlSocket(handler) {
    if (controlSocket && !controlSocket.destroyed)
        handler(controlSocket);
}
function finishTask(id, result, error, isBinary = false) {
    withControlSocket((socket) => {
        if (error) {
            sendFrame(socket, id, SourceFrame.error, Buffer.from(error, 'utf8'));
        }
        else if (isBinary && Buffer.isBuffer(result)) {
            sendFrame(socket, id, SourceFrame.binary, result);
        }
        else {
            const body = result !== undefined
                ? Buffer.isBuffer(result)
                    ? result
                    : Buffer.from(result, 'utf8')
                : Buffer.from('null', 'utf8');
            sendFrame(socket, id, SourceFrame.data, body);
            sendFrame(socket, id, SourceFrame.end, EMPTY_FRAME);
        }
    });
}
const controlSocketPath = process.env.SOURCE_SOCKET_PATH;
const sourceAvailability = () => ({
    warmSources: runtime.sources.getWarmSourceNames(),
    probeSources: runtime.sources.getHealthProbeSources()
});
const connectControlSocket = (socketPath) => {
    const socket = net.createConnection(socketPath, () => {
        const { warmSources, probeSources } = sourceAvailability();
        sendFrame(socket, '', SourceFrame.hello, v8.serialize({
            pid: process.pid,
            workerId: Number(process.env.SOURCE_WORKER_ID),
            generation: Number(process.env.SOURCE_WORKER_GENERATION),
            token: process.env.SOURCE_SOCKET_TOKEN,
            version: 1,
            warmSources,
            sources: probeSources
        }));
        sendRuntimeSnapshot();
        statsTimer = setInterval(sendRuntimeSnapshot, 2000).unref();
    });
    controlSocket = socket;
    readSourceFrames(socket, (type, idBytes, size) => {
        if (type === SourceFrame.drain)
            return idBytes === 0 && size === 0;
        if (idBytes !== 32)
            return false;
        if (type === SourceFrame.task)
            return size > 0;
        return (size === 0 &&
            (type === SourceFrame.credit ||
                type === SourceFrame.cancel ||
                type === SourceFrame.cancelTransport));
    }, (type, id, payload) => {
        if (type === SourceFrame.drain) {
            void drainSourceProcess(socket);
            return;
        }
        if (!/^[0-9a-f]{32}$/.test(id)) {
            socket.destroy();
            return;
        }
        if (type === SourceFrame.credit) {
            loadCredits.get(id)?.();
            return;
        }
        if (type === SourceFrame.cancelTransport) {
            activeTransports.get(id)?.cancel();
            const requestId = openingTransports.get(id);
            if (requestId) {
                cancelTask(requestId);
                sendStreamError(requestId, 'Source transport canceled');
            }
            return;
        }
        if (type === SourceFrame.cancel) {
            cancelTask(id);
            return;
        }
        try {
            const data = v8.deserialize(payload);
            admitTask({
                id,
                task: data.task,
                payload: data.payload,
                socketPath,
                queuedAt: performance.now()
            });
        }
        catch {
            sendStreamError(id, 'Invalid source task payload');
        }
    });
    socket.on('error', (error) => {
        utils.logger('warn', 'SourceWorker', error.message);
    });
    socket.once('close', () => process.exit(draining ? 0 : 1));
};
async function drainSourceProcess(socket) {
    if (draining)
        return;
    draining = true;
    if (statsTimer)
        clearInterval(statsTimer);
    eventLoopDelay.disable();
    const deadline = performance.now() + 4000;
    for (const queue of [taskQueue, streamQueue]) {
        while (getHeadQueueLength(queue)) {
            const task = dequeueHeadQueue(queue);
            if (task)
                sendStreamError(task.id, 'Source process is shutting down');
        }
    }
    openingTransports.clear();
    try {
        while (tasksInProgress.size || activeTransports.size) {
            if (performance.now() >= deadline) {
                for (const controller of tasksInProgress.values())
                    controller.abort();
                for (const client of activeTransports.values())
                    client.cancel();
                break;
            }
            await delay(50);
        }
        await runtime.sources.closeSourceLifecycle();
    }
    catch (error) {
        utils.logger('warn', 'SourceWorker', String(error));
    }
    finally {
        runtime.proxyManager?.destroy();
        socket.end();
    }
}
function sendStreamChunk(id, chunk) {
    const payload = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    withControlSocket((socket) => sendFrame(socket, id, SourceFrame.data, payload));
}
function sendChatAction(id, data) {
    const payload = Buffer.from(JSON.stringify(data), 'utf8');
    withControlSocket((socket) => sendFrame(socket, id, SourceFrame.chat, payload));
}
function sendStreamEnd(id) {
    withControlSocket((socket) => sendFrame(socket, id, SourceFrame.end, EMPTY_FRAME));
}
function sendStreamError(id, error) {
    const errorBuf = Buffer.from(String(error || 'Unknown error'), 'utf8');
    withControlSocket((socket) => sendFrame(socket, id, SourceFrame.error, errorBuf));
}
function sendFrame(socket, id, type, payload) {
    if (writeSourceFrame(socket, id, type, payload))
        return;
    if (type === SourceFrame.runtime || type === SourceFrame.health)
        return;
    if (id &&
        payload.length > MAX_SOURCE_PAYLOAD_BYTES &&
        writeSourceFrame(socket, id, SourceFrame.error, Buffer.from('Source response exceeded the frame size limit')))
        return;
    socket.destroy();
}
function usesStreamSlot(task) {
    return (task === 'loadStream' ||
        task === 'loadLiveChat' ||
        task === 'startStreamTransport' ||
        task === 'startLoadStreamTransport');
}
function cancelTask(id) {
    const active = tasksInProgress.get(id);
    if (active) {
        active.abort();
        return;
    }
    for (const queue of [taskQueue, streamQueue]) {
        const count = getHeadQueueLength(queue);
        for (let index = 0; index < count; index++) {
            const pending = dequeueHeadQueue(queue);
            if (!pending)
                continue;
            if (pending.id !== id)
                enqueueHeadQueue(queue, pending);
            else if (pending.transportId)
                openingTransports.delete(pending.transportId);
        }
    }
}
function admitTask(task) {
    if (task.task === 'cancelLiveChat') {
        cancelTask(task.payload.id);
        return;
    }
    if (draining) {
        sendStreamError(task.id, 'Source process is shutting down');
        return;
    }
    const stream = usesStreamSlot(task.task);
    const queue = stream ? streamQueue : taskQueue;
    const ready = (stream ? activeStreams + activeTransports.size : activeTasks) <
        (stream ? streamLimit : limit);
    if (!ready && task.task === 'sourceHealthProbe') {
        finishTask(task.id, 'false', undefined);
        return;
    }
    if (!ready &&
        getHeadQueueLength(taskQueue) + getHeadQueueLength(streamQueue) >=
            queueLimit) {
        sendStreamError(task.id, 'Source process is busy');
        return;
    }
    if (task.task === 'startStreamTransport' ||
        task.task === 'startLoadStreamTransport') {
        const { streamIdBytes } = task.payload;
        if (streamIdBytes instanceof Uint8Array &&
            streamIdBytes.byteLength === 16) {
            const transportId = Buffer.from(streamIdBytes).toString('hex');
            if (openingTransports.has(transportId) ||
                activeTransports.has(transportId)) {
                sendStreamError(task.id, 'Source transport is already registered');
                return;
            }
            task.transportId = transportId;
            openingTransports.set(transportId, task.id);
        }
    }
    if (ready)
        void runTask(task, stream);
    else
        enqueueHeadQueue(queue, task);
}
function startQueuedTasks() {
    if (draining)
        return;
    while (activeTasks < limit) {
        const task = dequeueHeadQueue(taskQueue);
        if (!task)
            break;
        void runTask(task, false);
    }
    while (activeStreams + activeTransports.size < streamLimit) {
        const task = dequeueHeadQueue(streamQueue);
        if (!task)
            break;
        void runTask(task, true);
    }
}
async function runTask(task, stream) {
    if (stream === true)
        activeStreams++;
    if (stream === false)
        activeTasks++;
    const controller = new AbortController();
    tasksInProgress.set(task.id, controller);
    const started = performance.now();
    const timing = getTaskTiming(task.task);
    timing?.queue.record(Math.max(1, Math.round((started - task.queuedAt) * 1000)));
    try {
        await runtime.sources.runWithSourceSignal(controller.signal, () => executeTask(task, controller.signal));
    }
    catch (error) {
        if (!controller.signal.aborted)
            sendStreamError(task.id, String(error));
    }
    finally {
        timing?.execution.record(Math.max(1, Math.round((performance.now() - started) * 1000)));
        tasksInProgress.delete(task.id);
        if (task.transportId)
            openingTransports.delete(task.transportId);
        if (stream === true)
            activeStreams--;
        if (stream === false)
            activeTasks--;
        startQueuedTasks();
    }
}
const measuredTasks = new Set([
    'resolve',
    'search',
    'unifiedSearch',
    'loadLyrics',
    'loadMeaning',
    'loadChapters',
    'loadStream',
    'loadLiveChat',
    'cancelLiveChat',
    'sourceHealthProbe',
    'getSources',
    'profilerCommand',
    'getTrackUrl',
    'renewTrackUrl',
    'startLoadStreamTransport',
    'startStreamTransport'
]);
function getTaskTiming(task) {
    if (!measuredTasks.has(task))
        return;
    let timing = timings.get(task);
    if (!timing) {
        timing = { queue: createHistogram(), execution: createHistogram() };
        timings.set(task, timing);
    }
    return timing;
}
const eventLoopDelay = monitorEventLoopDelay({
    resolution: Math.min(parsePositiveInt(specConfig.eventLoopResolutionMs, 10), 1000)
});
eventLoopDelay.enable();
let lastLoopUsage = performance.eventLoopUtilization();
function sendRuntimeSnapshot() {
    if (!controlSocket || controlSocket.destroyed)
        return;
    const taskTimings = {};
    for (const [task, { queue, execution }] of timings) {
        if (!execution.count)
            continue;
        taskTimings[task] = {
            count: execution.count,
            queueMeanMs: queue.mean / 1000,
            queueP99Ms: queue.percentile(99) / 1000,
            executionMeanMs: execution.mean / 1000,
            executionP99Ms: execution.percentile(99) / 1000
        };
    }
    const elapsed = performance.eventLoopUtilization(lastLoopUsage);
    lastLoopUsage = performance.eventLoopUtilization();
    const cpu = process.cpuUsage();
    const snapshot = {
        activeTasks,
        queuedTasks: getHeadQueueLength(taskQueue) + getHeadQueueLength(streamQueue),
        streams: activeStreams + activeTransports.size,
        memory: process.memoryUsage(),
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
        eventLoopUtilization: elapsed.utilization,
        eventLoopDelayP99Ms: eventLoopDelay.count
            ? eventLoopDelay.percentile(99) / 1e6
            : 0,
        taskTimings,
        lifecycle: runtime.sources.getSourceLifecycleSnapshot()
    };
    eventLoopDelay.reset();
    const payload = v8.serialize(snapshot);
    if (payload.length <= MAX_SOURCE_METADATA_BYTES) {
        sendFrame(controlSocket, '', SourceFrame.runtime, payload);
    }
}
const silentLogs = specConfig.silentLogs;
if (silentLogs) {
    // biome-ignore lint/complexity/useLiteralKeys: TypeScript requires index signature access
    config['logging'] = {
        // biome-ignore lint/complexity/useLiteralKeys: TypeScript requires index signature access
        ...config['logging'],
        level: 'warn'
    };
}
utils.initLogger(config);
const runtime = {
    options: config,
    logger: utils.logger,
    pluginManager: null,
    reportSourceHealth: (payload) => {
        const socket = controlSocket;
        if (socket)
            sendFrame(socket, '', SourceFrame.health, v8.serialize(payload));
    },
    sourceLifecycle: specConfig.lifecycle ?? {},
    onSourceAvailability: () => {
        const socket = controlSocket;
        if (socket?.readyState === 'open') {
            sendFrame(socket, '', SourceFrame.availability, v8.serialize(sourceAvailability()));
        }
    }
};
const { default: PluginManagerClass } = await import('../managers/pluginManager.js');
const sourceProcessPlugins = new PluginManagerClass(runtime);
runtime.pluginManager = sourceProcessPlugins;
await sourceProcessPlugins.load('source-worker');
/**
 * Dynamically imports and initializes all required managers
 * @internal
 */
const [{ default: SourceManager }, { default: CredentialManager }, { default: TrackCacheManager }, { default: RoutePlannerManager }, { default: StatsManager }, { default: ProxyManager }] = await Promise.all([
    import('../managers/sourceManager.js'),
    import('../managers/credentialManager.js'),
    import('../managers/trackCacheManager.js'),
    import('../managers/routePlannerManager.js'),
    import('../managers/statsManager.js'),
    import('../managers/proxyManager.js')
]);
runtime.statsManager = new StatsManager(runtime);
runtime.proxyManager = new ProxyManager(config);
runtime.credentialManager = new CredentialManager(runtime);
runtime.trackCacheManager = new TrackCacheManager(runtime);
runtime.routePlanner = new RoutePlannerManager(runtime);
runtime.sources = new SourceManager(runtime);
await runtime.credentialManager.load();
await runtime.trackCacheManager.load();
await runtime.sources.loadFolder();
runtime.sources.startSourceLifecycle();
let lyricsManagerPromise = null;
let meaningManagerPromise = null;
const getLyricsManager = async () => {
    if (!lyricsManagerPromise) {
        lyricsManagerPromise = import('../managers/lyricsManager.js').then(async (module) => {
            const manager = new module.default(runtime);
            await manager.loadFolder();
            runtime.lyrics = manager;
            return manager;
        });
    }
    return lyricsManagerPromise;
};
const getMeaningManager = async () => {
    if (!meaningManagerPromise) {
        meaningManagerPromise = import('../managers/meaningManager.js').then(async (module) => {
            const manager = new module.default(runtime);
            await manager.loadFolder();
            runtime.meanings = manager;
            return manager;
        });
    }
    return meaningManagerPromise;
};
runtime.getLyricsManager =
    getLyricsManager;
runtime.getMeaningManager =
    getMeaningManager;
/**
 * Active live chat sessions (session ID -> active flag)
 * @internal
 */
const activeTransports = new Map();
const profilerBaseDir = process.env.NODELINK_PROFILER_DIR || '.profiles';
let activeCpuSession = null;
let activeHeapSampling = null;
const sanitizeProfileName = (value) => {
    if (!value)
        return '';
    return value
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
};
const buildProfilerFilePath = async (kind, extension, label) => {
    await fsPromises.mkdir(profilerBaseDir, { recursive: true });
    const safeLabel = sanitizeProfileName(label);
    const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '-')
        .replace('T', '_')
        .replace('Z', '');
    const suffix = safeLabel ? `-${safeLabel}` : '';
    return `${profilerBaseDir}/source-worker-${process.pid}-${kind}-${stamp}${suffix}.${extension}`;
};
const summarizeHeapSamplingProfile = (profile, limit = null) => {
    const head = profile.head;
    if (!head)
        return [];
    const aggregates = new Map();
    const visit = (node) => {
        const frame = node.callFrame || {};
        const functionName = frame.functionName || '(anonymous)';
        const url = frame.url || '(internal)';
        const line = Number(frame.lineNumber || 0) + 1;
        const column = Number(frame.columnNumber || 0) + 1;
        const selfSize = Number(node.selfSize || 0);
        if (selfSize > 0) {
            const key = `${functionName}|${url}|${line}|${column}`;
            const current = aggregates.get(key);
            if (current) {
                current.bytes += selfSize;
                current.hits++;
            }
            else {
                aggregates.set(key, {
                    functionName,
                    url,
                    line,
                    column,
                    bytes: selfSize,
                    hits: 1
                });
            }
        }
        const children = Array.isArray(node.children) ? node.children : [];
        for (const child of children) {
            visit(child);
        }
    };
    visit(head);
    const entries = Array.from(aggregates.values()).sort((a, b) => b.bytes - a.bytes);
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
        return entries.slice(0, limit);
    }
    return entries;
};
const handleProfilerCommand = async (payload) => {
    const action = payload?.action;
    if (typeof action !== 'string' || action.length === 0) {
        return { success: false, error: 'Missing profiler action' };
    }
    const unsupported = getUnsupportedProfilerAction(action, true);
    if (unsupported)
        return { success: false, error: unsupported };
    if (action === 'status') {
        const sourceManagerDebug = runtime.sources
            ? {
                enabledSources: Array.from(runtime.sources.sources.keys()),
                sourceMapSize: runtime.sources.sourceMap?.size ?? null,
                searchAliasMapSize: runtime.sources.searchAliasMap?.size ?? null,
                patternMapLength: runtime.sources
                    .patternMap?.length ?? null
            }
            : null;
        const trackCacheDebug = runtime.trackCacheManager
            ? {
                size: runtime.trackCacheManager.cache?.size ?? null,
                maxEntries: runtime.trackCacheManager
                    .maxEntries ?? null
            }
            : null;
        const credentialDebug = runtime.credentialManager &&
            typeof runtime.credentialManager.getStats === 'function'
            ? runtime.credentialManager.getStats()
            : null;
        const httpAgentsDebug = {
            http: {
                sockets: Object.keys(http.globalAgent.sockets || {}).length,
                requests: Object.keys(http.globalAgent.requests || {}).length,
                freeSockets: Object.keys(http.globalAgent.freeSockets || {}).length
            },
            https: {
                sockets: Object.keys(https.globalAgent.sockets || {}).length,
                requests: Object.keys(https.globalAgent.requests || {}).length,
                freeSockets: Object.keys(https.globalAgent.freeSockets || {}).length
            }
        };
        return {
            success: true,
            pid: process.pid,
            inspectorUrl: inspector.url() || null,
            cpuProfiling: !!activeCpuSession,
            cpuStartedAt: activeCpuSession?.startedAt || null,
            heapSamplingActive: !!activeHeapSampling,
            heapSamplingStartedAt: activeHeapSampling?.startedAt || null,
            profileDir: profilerBaseDir,
            memory: process.memoryUsage(),
            heapSpaces: getHeapSpaces(),
            uptimeSec: Math.floor(process.uptime()),
            activeResources: getActiveResourcesBreakdown(),
            sourceContext: {
                activeChats: activeChatCount,
                mapSizes: {
                    activeChats: activeChatCount
                }
            },
            debugInternals: {
                sourceManager: sourceManagerDebug,
                trackCache: trackCacheDebug,
                credentials: credentialDebug,
                httpAgents: httpAgentsDebug
            }
        };
    }
    if (action === 'openInspector') {
        const host = typeof payload.host === 'string' ? payload.host : '127.0.0.1';
        const port = typeof payload.port === 'number' && Number.isInteger(payload.port)
            ? payload.port
            : 0;
        inspector.open(port, host, payload.exposeWait === true);
        return {
            success: true,
            pid: process.pid,
            inspectorUrl: inspector.url() || null
        };
    }
    if (action === 'closeInspector') {
        inspector.close();
        return { success: true, pid: process.pid, inspectorUrl: null };
    }
    if (action === 'forceGc') {
        const gcFn = global.gc;
        if (typeof gcFn !== 'function') {
            return {
                success: false,
                error: 'GC not exposed. Start NodeLink with --expose-gc to enable forceGc.'
            };
        }
        gcFn();
        gcFn();
        return { success: true, pid: process.pid, memory: process.memoryUsage() };
    }
    if (action === 'cpuStart') {
        if (activeCpuSession) {
            return {
                success: true,
                alreadyActive: true,
                pid: process.pid,
                startedAt: activeCpuSession.startedAt
            };
        }
        const session = new inspector.Session();
        session.connect();
        await session.post('Profiler.enable');
        await session.post('Profiler.start');
        activeCpuSession = {
            session,
            startedAt: Date.now(),
            name: sanitizeProfileName(typeof payload.name === 'string' ? payload.name : undefined) || null
        };
        return {
            success: true,
            pid: process.pid,
            startedAt: activeCpuSession.startedAt
        };
    }
    if (action === 'cpuStop') {
        if (!activeCpuSession) {
            return { success: false, error: 'CPU profiler is not active' };
        }
        const { session, startedAt, name } = activeCpuSession;
        const result = await session.post('Profiler.stop');
        const outputPath = await buildProfilerFilePath('cpu', 'cpuprofile', (typeof payload.name === 'string'
            ? sanitizeProfileName(payload.name)
            : '') ||
            name ||
            undefined);
        await fsPromises.writeFile(outputPath, JSON.stringify(result.profile));
        try {
            session.disconnect();
        }
        catch { }
        activeCpuSession = null;
        return {
            success: true,
            pid: process.pid,
            startedAt,
            endedAt: Date.now(),
            outputPath
        };
    }
    if (action === 'heapSnapshot') {
        const outputPath = await buildProfilerFilePath('heap', 'heapsnapshot', typeof payload.name === 'string' ? payload.name : undefined);
        const session = new inspector.Session();
        let fd = null;
        try {
            fd = fs.openSync(outputPath, 'w');
            session.connect();
            session.on('HeapProfiler.addHeapSnapshotChunk', (message) => {
                const chunk = message?.params?.chunk;
                if (typeof chunk === 'string' && fd !== null)
                    fs.writeSync(fd, chunk);
            });
            await session.post('HeapProfiler.enable');
            await session.post('HeapProfiler.takeHeapSnapshot', {
                reportProgress: false
            });
            return { success: true, pid: process.pid, outputPath };
        }
        finally {
            try {
                session.disconnect();
            }
            catch { }
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                }
                catch { }
            }
        }
    }
    if (action === 'heapSamplingStart') {
        if (activeHeapSampling) {
            return {
                success: true,
                alreadyActive: true,
                pid: process.pid,
                startedAt: activeHeapSampling.startedAt
            };
        }
        const samplingInterval = parsePositiveInt(payload.samplingInterval, 32768);
        const session = new inspector.Session();
        session.connect();
        await session.post('HeapProfiler.enable');
        await session.post('HeapProfiler.startSampling', {
            samplingInterval
        });
        activeHeapSampling = {
            session,
            startedAt: Date.now(),
            name: sanitizeProfileName(typeof payload.name === 'string' ? payload.name : undefined) || null,
            samplingInterval
        };
        return {
            success: true,
            pid: process.pid,
            startedAt: activeHeapSampling.startedAt,
            samplingInterval
        };
    }
    if (action === 'heapSamplingStop') {
        if (!activeHeapSampling) {
            return { success: false, error: 'Heap sampling is not active' };
        }
        const { session, startedAt, name } = activeHeapSampling;
        const result = await session.post('HeapProfiler.stopSampling');
        const outputPath = await buildProfilerFilePath('heap-sampling', 'heapsampling.json', (typeof payload.name === 'string'
            ? sanitizeProfileName(payload.name)
            : '') ||
            name ||
            undefined);
        await fsPromises.writeFile(outputPath, JSON.stringify(result));
        try {
            session.disconnect();
        }
        catch { }
        activeHeapSampling = null;
        const profile = result.profile || {};
        const topSites = summarizeHeapSamplingProfile(profile);
        return {
            success: true,
            pid: process.pid,
            startedAt,
            endedAt: Date.now(),
            outputPath,
            topSites
        };
    }
    return { success: false, error: `Unsupported profiler action: ${action}` };
};
async function handleLiveChat(id, payload, signal) {
    const { videoId } = payload;
    await runtime.sources.withSourceLease('youtube', async () => {
        signal.throwIfAborted();
        const yt = runtime.sources.getSource('youtube');
        if (!yt?.liveChat)
            throw new Error('YouTube source or live chat not available in worker');
        const chat = await yt.liveChat.getLiveChat(videoId);
        if (!chat)
            throw new Error('Could not initialize live chat');
        while (!signal.aborted) {
            const result = await chat.poll();
            if (!result || signal.aborted)
                break;
            const { actions, timeoutMs } = result;
            if (actions.length)
                sendChatAction(id, { op: 'actions', actions });
            await delay(timeoutMs || 5000, undefined, { signal });
        }
    });
    if (!signal.aborted)
        sendStreamEnd(id);
}
const openLoadStream = async (id, payload) => {
    const trackInfo = payload.decodedTrackInfo;
    if (!trackInfo) {
        throw new Error('Invalid encoded track');
    }
    const urlResult = payload.resolvedTrackUrl ??
        (await runtime.sources?.getTrackUrl(trackInfo, payload.itag));
    if (!urlResult || urlResult.exception) {
        throw new Error(urlResult?.exception?.message || 'Failed to get track URL');
    }
    const sourceName = urlResult.newTrack?.info?.sourceName || trackInfo.sourceName;
    const isHls = urlResult.protocol === 'hls';
    const isSabr = urlResult.protocol === 'sabr';
    const isLocal = sourceName === 'local';
    if (!payload.passthrough &&
        urlResult.url &&
        !isHls &&
        !isLocal &&
        !isSabr &&
        sourceName !== 'deezer') {
        const { createSeekeableAudioResource } = await import('../playback/processing/streamProcessor.js');
        let activeUrlResult = urlResult;
        const resource = await createSeekeableAudioResource(id, urlResult.url, payload.position || 0, undefined, runtime, payload.filters || {}, {
            streamInfo: urlResult,
            loudnessNormalizer: runtime.options.playback?.audio?.loudnessNormalizer ?? false,
            refreshUrl: async (status) => {
                if (!activeUrlResult.url || !runtime.sources?.renewTrackUrl) {
                    return null;
                }
                const activeData = (activeUrlResult.additionalData ?? {});
                const renewed = await runtime.sources.renewTrackUrl(trackInfo, {
                    url: activeUrlResult.url,
                    status,
                    itag: payload.itag ??
                        activeUrlResult.itag,
                    additionalData: activeData
                });
                if (!renewed ||
                    renewed.exception ||
                    !renewed.url ||
                    renewed.protocol === 'hls' ||
                    renewed.protocol === 'sabr') {
                    return null;
                }
                const nextSource = renewed.newTrack?.info?.sourceName ?? trackInfo.sourceName;
                if (nextSource === 'local' || nextSource === 'deezer')
                    return null;
                activeUrlResult = renewed;
                const nextData = (renewed.additionalData ?? {});
                const rawHeaders = nextData.headers;
                let headers;
                if (rawHeaders &&
                    typeof rawHeaders === 'object' &&
                    !Array.isArray(rawHeaders)) {
                    const out = {};
                    for (const [k, v] of Object.entries(rawHeaders)) {
                        if (typeof v === 'string')
                            out[k] = v;
                    }
                    if (Object.keys(out).length > 0)
                        headers = out;
                }
                return {
                    url: renewed.url,
                    proxy: nextData.proxy,
                    headers
                };
            }
        }, (payload.volume ?? 100) / 100, null, true);
        if ('exception' in resource) {
            throw new Error(resource.exception.message);
        }
        return resource.stream;
    }
    const additionalData = {
        ...(urlResult.additionalData || {}),
        startTime: payload.position || 0,
        position: payload.position || 0
    };
    const fetched = (await runtime.sources?.getTrackStream(urlResult.newTrack?.info || trackInfo, urlResult.url, urlResult.protocol, additionalData)) || null;
    if (!fetched || fetched.exception || !fetched.stream) {
        throw new Error(fetched?.exception?.message || 'Failed to load stream');
    }
    if (payload.passthrough)
        return fetched.stream;
    try {
        const { createPCMStream } = await import('../playback/processing/streamProcessor.js');
        const pcmStream = createPCMStream(id, fetched.stream, fetched.type || urlResult.format || 'unknown', runtime, (payload.volume ?? 100) / 100, payload.filters || {}, runtime.options.playback?.audio?.loudnessNormalizer ?? false);
        pcmStream.once('close', () => fetched.stream?.destroy());
        return pcmStream;
    }
    catch (error) {
        fetched.stream.destroy();
        throw error;
    }
};
const handleLoadStream = async (id, payload, signal) => {
    let pcmStream = null;
    const abort = () => {
        pcmStream?.destroy();
        loadCredits.get(id)?.();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
        pcmStream = await openLoadStream(id, payload);
        if (signal.aborted)
            return;
        if (payload.representation) {
            const { header, skip, length } = payload.representation;
            pcmStream = createPcmResponse(pcmStream, header ? Buffer.from(header, 'base64') : undefined, skip, length);
        }
        for await (const chunk of pcmStream) {
            for (let offset = 0; offset < chunk.length; offset += 65536) {
                if (signal.aborted)
                    return;
                await new Promise((resolve) => {
                    loadCredits.set(id, resolve);
                    sendStreamChunk(id, chunk.subarray(offset, offset + 65536));
                });
                loadCredits.delete(id);
            }
        }
        if (!signal.aborted)
            sendStreamEnd(id);
    }
    catch (error) {
        if (!signal.aborted)
            sendStreamError(id, String(error));
    }
    finally {
        signal.removeEventListener('abort', abort);
        pcmStream?.destroy();
        loadCredits.delete(id);
    }
};
async function executeTask(taskData, signal) {
    runtime.pluginManager?.callHook('onIPCMessage', taskData);
    const { id, task, payload } = taskData;
    if (task === 'loadStream') {
        await handleLoadStream(id, payload, signal);
        return;
    }
    if (task === 'loadLiveChat') {
        activeChatCount++;
        try {
            await handleLiveChat(id, payload, signal);
        }
        finally {
            activeChatCount--;
        }
        return;
    }
    try {
        let result;
        switch (task) {
            case 'resolve':
                result = await runtime.sources?.resolve(payload.url);
                break;
            case 'search':
                result = await runtime.sources?.search(payload.source, payload.query);
                break;
            case 'unifiedSearch':
                result = await runtime.sources?.unifiedSearch(payload.query);
                break;
            case 'loadLyrics': {
                const lyrics = await getLyricsManager();
                result = await lyrics.loadLyrics({
                    info: payload.decodedTrackInfo
                }, payload.language, undefined, payload.source, payload.type);
                break;
            }
            case 'loadMeaning': {
                const meanings = await getMeaningManager();
                result = await meanings.loadMeaning({
                    info: payload.decodedTrackInfo
                }, payload.language);
                break;
            }
            case 'loadChapters':
                result = await runtime.sources?.getChapters({
                    info: payload.decodedTrackInfo
                });
                break;
            case 'profilerCommand':
                result = await handleProfilerCommand(payload || {});
                break;
            case 'getSources':
                result = runtime.sources?.getEnabledSourceNames() ?? [];
                break;
            case 'sourceHealthProbe': {
                const { sourceName } = payload;
                result = (await runtime.sources.runHealthProbe(sourceName)) !== false;
                break;
            }
            case 'getTrackUrl': {
                const { track, itag, isRecovering, isUpscaling, includeStreamCapabilities } = payload;
                const start = performance.now();
                utils.logger('debug', 'SourceWorker', `[Source ${process.pid}] Resolving track URL for '${track.sourceName}' (${track.title || track.identifier || 'unknown'})`);
                result = await runtime.sources?.getTrackUrl(track, itag, isRecovering, isUpscaling);
                const duration = (performance.now() - start).toFixed(1);
                const isError = result &&
                    typeof result === 'object' &&
                    'loadType' in result &&
                    result.loadType === 'error';
                const urlRes = !isError
                    ? result
                    : undefined;
                if (includeStreamCapabilities && urlRes) {
                    result = {
                        ...urlRes,
                        streamCapabilities: runtime.sources.getSourceCapabilities(track.sourceName)
                    };
                }
                if (isError) {
                    const errResult = result;
                    utils.logger('warn', 'SourceWorker', `[Source ${process.pid}] Failed to resolve track URL for '${track.sourceName}' in ${duration}ms: ${errResult.exception?.message || 'unknown error'}`);
                }
                else if (urlRes?.url) {
                    utils.logger('debug', 'SourceWorker', `[Source ${process.pid}] Resolved track URL for '${track.sourceName}' in ${duration}ms (protocol: ${urlRes.protocol || 'http'})`);
                }
                else {
                    utils.logger('debug', 'SourceWorker', `[Source ${process.pid}] No track URL returned for '${track.sourceName}' in ${duration}ms`);
                }
                break;
            }
            case 'renewTrackUrl': {
                const { track, rejection, includeStreamCapabilities } = payload;
                const start = performance.now();
                utils.logger('debug', 'SourceWorker', `[Source ${process.pid}] Renewing track URL for '${track.sourceName}' (status=${rejection.status ?? 'unknown'})`);
                result = await runtime.sources?.renewTrackUrl(track, rejection);
                const duration = (performance.now() - start).toFixed(1);
                const isError = result &&
                    typeof result === 'object' &&
                    'loadType' in result &&
                    result.loadType === 'error';
                const urlRes = !isError
                    ? result
                    : undefined;
                if (includeStreamCapabilities && urlRes) {
                    result = {
                        ...urlRes,
                        streamCapabilities: runtime.sources.getSourceCapabilities(track.sourceName)
                    };
                }
                if (isError) {
                    const errResult = result;
                    utils.logger('warn', 'SourceWorker', `[Source ${process.pid}] Failed to renew track URL for '${track.sourceName}' in ${duration}ms: ${errResult.exception?.message || 'unknown error'}`);
                }
                else if (urlRes?.url) {
                    utils.logger('debug', 'SourceWorker', `[Source ${process.pid}] Renewed track URL for '${track.sourceName}' in ${duration}ms (protocol: ${urlRes.protocol || 'http'})`);
                }
                break;
            }
            case 'startLoadStreamTransport':
            case 'startStreamTransport': {
                const { track, url, protocol, additionalData, outputMode, transportSocketPath, streamIdBytes, securityTokenBytes, maxRecordPayloadBytes, artificialDelayMs } = payload;
                const idBuf = Buffer.from(streamIdBytes);
                const tokenBuf = Buffer.from(securityTokenBytes);
                securityTokenBytes.fill(0);
                let producedStream;
                let metadataSource;
                let producedType;
                let title;
                try {
                    if (task === 'startLoadStreamTransport') {
                        const request = payload;
                        title = request.decodedTrackInfo?.title;
                        producedStream = await openLoadStream(id, request);
                        producedType = request.passthrough ? 'raw' : 'pcm';
                    }
                    else {
                        title = track.title;
                        const fetched = await runtime.sources?.getTrackStream(track, url, protocol, {
                            ...(additionalData || {}),
                            __fromSourceWorkerTransport: true
                        });
                        if (!fetched ||
                            ('exception' in fetched && fetched.exception) ||
                            !('stream' in fetched) ||
                            !fetched.stream) {
                            const errMsg = fetched && 'exception' in fetched && fetched.exception
                                ? fetched.exception.message
                                : 'Failed to open source stream in Source Worker';
                            throw new Error(errMsg);
                        }
                        producedStream = fetched.stream;
                        if (track.sourceName === 'http')
                            metadataSource = fetched.stream;
                        producedType = fetched.type || 'audio/mpeg';
                        if (outputMode === 'pcm') {
                            const { createDecodedPCMStream } = await import('../playback/processing/streamProcessor.js');
                            producedStream = createDecodedPCMStream(fetched.stream, producedType, runtime, url);
                            producedType = 'pcm';
                        }
                        else if (outputMode === 'demuxed') {
                            const { createDemuxedStream } = await import('../playback/processing/streamProcessor.js');
                            const demuxed = createDemuxedStream(fetched.stream, producedType);
                            producedStream = demuxed.stream;
                            producedType = demuxed.type;
                        }
                    }
                    const streamIdHex = idBuf.toString('hex');
                    const transportKind = process.platform === 'win32' ? 'Named Pipe' : 'Unix Domain Socket';
                    utils.logger('info', 'SourceWorker', `[Source ${process.pid}] Producing '${title}' (${outputMode || 'raw'}:${producedType}) via ${transportKind} [streamId=${streamIdHex}]`);
                    signal.throwIfAborted();
                    const client = new StreamTransportClient({
                        socketPath: transportSocketPath,
                        streamIdBytes: idBuf,
                        securityTokenBytes: tokenBuf,
                        sourceStream: producedStream,
                        metadataSource,
                        maxRecordPayloadBytes,
                        artificialDelayMs
                    });
                    activeTransports.set(streamIdHex, client);
                    void client
                        .run()
                        .catch(() => { })
                        .finally(() => {
                        activeTransports.delete(streamIdHex);
                        if (controlSocket)
                            sendFrame(controlSocket, '', SourceFrame.transportEnd, idBuf);
                        startQueuedTasks();
                    });
                    result = {
                        started: true,
                        type: producedType
                    };
                }
                catch (error) {
                    producedStream?.destroy();
                    throw error;
                }
                finally {
                    tokenBuf.fill(0);
                }
                break;
            }
            default:
                throw new Error(`Unsupported source task '${task}'`);
        }
        if (signal.aborted)
            return;
        if (task === 'getTrackUrl' ||
            task === 'renewTrackUrl' ||
            task === 'startLoadStreamTransport' ||
            task === 'startStreamTransport') {
            finishTask(id, v8.serialize(result), undefined, true);
            return;
        }
        finishTask(id, JSON.stringify(result), undefined);
    }
    catch (error) {
        if (!signal.aborted)
            finishTask(id, undefined, error.message);
    }
}
if (!controlSocketPath)
    throw new Error('SOURCE_SOCKET_PATH is required');
connectControlSocket(controlSocketPath);
