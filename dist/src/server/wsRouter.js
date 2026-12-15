import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { URL } from 'node:url';
import WebSocketServer from '@performanc/pwsl-server';
import { attachProfilerSocket } from '../api/profiler.socket.js';
import { isLoopbackRequest } from '../utils/clientAddress.js';
import { decodeTrack, logger, parseClient, verifyDiscordID } from '../utils.js';
import { bindWebSocketRelease, trackSocketRelease } from './socketRelease.js';
import { handleClientWebSocket } from './wsSession.js';
const VOICE_PATH_RE = /^\/v4\/websocket\/voice\/([A-Za-z0-9]+)\/?$/;
const LIVE_PATH_RE = /^\/v4\/websocket\/youtube\/live\/([^/]+)\/?$/;
const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
/* INFO: PWSL exports Bun's ws compatibility server under Bun, with a different constructor and upgrade signature. */
const BunCompatServer = WebSocketServer;
function createWebSocketServer() {
    return typeof Bun === 'undefined'
        ? new WebSocketServer()
        : new BunCompatServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
}
function _acceptUpgrade(server, request, socket, head, callback) {
    if (typeof Bun === 'undefined') {
        const pwsl = server;
        pwsl.handleUpgrade(request, socket, head, null, (ws) => {
            bindWebSocketRelease(ws, socket);
            callback(ws);
        });
        return;
    }
    const compatServer = server;
    compatServer.handleUpgrade(request, socket, head, (ws) => {
        const connection = Object.assign(new EventEmitter(), {
            remoteAddress: socket.remoteAddress,
            send(data) {
                if (ws.readyState !== ws.OPEN)
                    return false;
                ws.send(data);
                return true;
            },
            ping(data) {
                if (ws.readyState !== ws.OPEN)
                    return false;
                ws.ping(data);
                return true;
            },
            close: ws.close.bind(ws),
            destroy: ws.terminate.bind(ws)
        });
        bindWebSocketRelease(connection, socket);
        ws.on('message', (data, isBinary) => {
            connection.emit('message', isBinary ? data : data.toString());
        });
        ws.on('close', (code, reason) => {
            connection.emit('close', code, reason.toString());
        });
        ws.on('pong', (data) => connection.emit('pong', data));
        ws.on('error', (error) => {
            if (connection.listenerCount('error') > 0) {
                connection.emit('error', error);
            }
            else {
                logger('debug', 'WebSocket', `WebSocket connection error: ${error.message}`);
            }
        });
        callback(connection);
    });
}
function _getHeader(headers, name) {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
}
function _isAuthorized(provided, expected) {
    if (!provided || expected.length === 0)
        return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function _rejectUpgrade(socket, status, statusText, body) {
    if (socket.destroyed || !socket.writable) {
        try {
            socket.destroy();
        }
        catch { }
        return;
    }
    const payload = `HTTP/1.1 ${status} ${statusText}\r\n` +
        'Nodelink-Api-Version: 4\r\n' +
        'IamNodelink: true\r\n' +
        'Content-Type: text/plain\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
        body;
    socket.end(payload, () => {
        try {
            socket.destroy();
        }
        catch { }
    });
}
function handleHttpUpgrade(context, request, socket, head) {
    socket.on('error', (err) => {
        if (err?.code === 'EPIPE' || err?.code === 'ECONNRESET')
            return;
        logger('debug', 'Server', `Upgrade socket error: ${err.message}`);
    });
    const admission = context.admissionManager;
    const peerAddress = request.socket.remoteAddress;
    const remoteAddress = admission.resolveClientAddress(request) ?? 'unknown';
    const isProxied = admission.isTrustedProxy(peerAddress);
    const remotePort = isProxied ? 0 : request.socket.remotePort || 0;
    const isInternal = isLoopbackRequest(peerAddress, request.headers);
    const clientAddress = `${isInternal ? '[Internal]' : '[External]'} (${remoteAddress}${remotePort ? `:${remotePort}` : ''})`;
    const url = new URL(request.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const admissionContext = admission.resolveContext(request, url);
    const admissionDecision = admission.admit(admissionContext);
    if (!admissionDecision.allowed) {
        _rejectUpgrade(socket, admissionDecision.status, 'Too Many Requests', admissionDecision.message);
        return;
    }
    const releaseUpgrade = admission.reserveUpgrade(peerAddress, admissionContext.ip, false);
    if (!releaseUpgrade) {
        _rejectUpgrade(socket, 429, 'Too Many Requests', 'Too many concurrent connections.');
        return;
    }
    trackSocketRelease(socket, releaseUpgrade);
    if (pathname === '/v4/profiler/socket') {
        _handleProfilerUpgrade(context, request, socket, head, clientAddress, isInternal);
        return;
    }
    _handleGatewayUpgrade(context, request, socket, head, pathname, clientAddress);
}
function _handleProfilerUpgrade(context, request, socket, head, clientAddress, isInternal) {
    const reject = (reason) => {
        _rejectUpgrade(socket, 403, 'Forbidden', reason);
    };
    const url = new URL(request.url || '/', 'http://localhost');
    const endpoint = context.options.cluster?.endpoint || {};
    const patchEnabled = endpoint.patchEnabled === true;
    const allowExternal = endpoint.allowExternalPatch === true;
    const expectedCode = endpoint.code || '';
    const providedCode = url.searchParams.get('code') ||
        _getHeader(request.headers, 'x-nodelink-code') ||
        _getHeader(request.headers, 'x-worker-code');
    if (!patchEnabled) {
        reject('Profiler socket endpoint is disabled.');
        return;
    }
    if (!allowExternal && !isInternal) {
        reject('External profiler socket access is blocked.');
        return;
    }
    const serverPassword = context.options.server.password;
    const authHeader = _getHeader(request.headers, 'authorization');
    const isServerAuth = authHeader === serverPassword || authHeader === `Bearer ${serverPassword}`;
    const isCodeAuth = _isAuthorized(providedCode, expectedCode);
    if (!isServerAuth && !isCodeAuth) {
        reject('Invalid or missing profiler authentication code.');
        return;
    }
    logger('info', 'ProfilerSocket', `Profiler socket connected from ${clientAddress} | URL: ${request.url}`);
    if (!context.socket)
        return;
    _acceptUpgrade(context.socket, request, socket, head, (ws) => {
        context.socket?.emit('/v4/profiler/socket', ws, request, { name: 'ProfilerUI', version: '1' }, null, null);
    });
}
function _handleGatewayUpgrade(context, request, socket, head, pathname, clientAddress) {
    const reject = (status, title, reason) => {
        logger('warn', 'Server', `Connection from ${clientAddress} rejected: ${reason}`);
        _rejectUpgrade(socket, status, title, reason);
    };
    const authHeader = _getHeader(request.headers, 'authorization');
    const isAuthorized = _isAuthorized(authHeader, context.options.server?.password ?? '');
    if (!isAuthorized) {
        context.admissionManager.recordAuthFailure(context.admissionManager.resolveClientAddress(request));
        reject(401, 'Unauthorized', 'Invalid password provided.');
        return;
    }
    const voiceMatch = pathname.match(VOICE_PATH_RE);
    const isMainWs = pathname === '/v4/websocket';
    if (context.options.playback.disablePlayers &&
        (isMainWs || voiceMatch)) {
        reject(404, 'Not Found', 'Discord players are disabled on this server.');
        return;
    }
    const clientName = _getHeader(request.headers, 'client-name');
    const clientInfo = parseClient(clientName);
    if (!clientInfo) {
        reject(400, 'Bad Request', 'Invalid or missing Client-Name header.');
        return;
    }
    let sessionId = _getHeader(request.headers, 'session-id');
    if (sessionId && !context.sessions.isResumable(sessionId)) {
        logger('warn', 'Server', `Session-ID ${sessionId} from ${clientAddress} does not exist or expired. Creating new session.`);
        sessionId = undefined;
    }
    const liveMatch = pathname.match(LIVE_PATH_RE);
    const isGateway = isMainWs || Boolean(voiceMatch) || Boolean(liveMatch);
    if (!isGateway) {
        reject(404, 'Not Found', 'Invalid path for WebSocket upgrade.');
        return;
    }
    const userId = _getHeader(request.headers, 'user-id');
    if (!userId || !verifyDiscordID(userId)) {
        reject(400, 'Bad Request', 'Missing or invalid User-Id header.');
        return;
    }
    if (voiceMatch && !context.options.playback.voiceReceive?.enabled) {
        reject(404, 'Not Found', 'Voice receive is disabled on this server.');
        return;
    }
    const clientTag = `${clientInfo.name}${clientInfo.version ? ` v${clientInfo.version}` : ''}`;
    logger('info', 'Server', `${clientTag} connected from ${clientAddress}`);
    let eventName = '/v4/websocket';
    let routeId = null;
    if (voiceMatch) {
        eventName = '/v4/websocket/voice';
        routeId = voiceMatch[1] ?? null;
    }
    else if (liveMatch) {
        eventName = '/v4/websocket/youtube/live';
        routeId = liveMatch[1] ?? null;
    }
    if (!context.socket)
        return;
    _acceptUpgrade(context.socket, request, socket, head, (ws) => {
        context.socket?.emit(eventName, ws, request, clientInfo, sessionId, routeId);
    });
}
function setupWebSocketEvents(context) {
    if (!context.socket)
        return;
    context.socket.on('error', (error) => {
        logger('error', 'WebSocket', `WebSocket server error: ${error.message}`);
    });
    context.socket.on('/v4/websocket', (socket, request, clientInfo, sessionId) => {
        handleClientWebSocket(context, socket, request, clientInfo, sessionId);
    });
    context.socket.on('/v4/profiler/socket', (socket, request) => {
        attachProfilerSocket(context, socket, request);
    });
    context.socket.on('/v4/websocket/voice', (socket, _request, _client, _sessionId, guildId) => {
        logger('info', 'Voice', `Voice socket linked for guild ${guildId}`);
        context.voiceRouter.registerSocket(guildId, socket);
    });
    context.socket.on('/v4/websocket/youtube/live', (socket, request, _client, _sessionId, id) => {
        const videoId = _resolveYouTubeVideoId(context, id);
        socket.guildId = id;
        if (!context.sourceWorkerManager) {
            const yt = context.sources?.getSource('youtube');
            if (yt?.handleLiveChat) {
                yt.handleLiveChat(socket, videoId);
            }
            else {
                socket.close(1008, 'YouTube live chat not supported');
            }
            return;
        }
        logger('info', 'YouTube-LiveChat', `Streaming live chat for video: ${videoId}`);
        const streamAdapter = new WebSocketStreamAdapter(socket);
        context.sourceWorkerManager.delegate(request, streamAdapter, 'loadLiveChat', { videoId }, { isWebSocket: true });
    });
}
function _resolveYouTubeVideoId(context, rawIdentifier) {
    if (DISCORD_SNOWFLAKE_RE.test(rawIdentifier)) {
        const player = context.sessions.getPlayer(rawIdentifier);
        if (player?.track?.info?.sourceName?.includes('youtube')) {
            return player.track.info.identifier;
        }
    }
    else if (rawIdentifier.length > 50) {
        try {
            const decoded = decodeTrack(rawIdentifier);
            if (decoded?.info?.sourceName?.includes('youtube')) {
                return decoded.info.identifier;
            }
        }
        catch { }
    }
    return rawIdentifier;
}
class WebSocketStreamAdapter {
    headersSent = false;
    socket;
    constructor(socket) {
        this.socket = socket;
    }
    writeHead(status) {
        if (status !== 200) {
            this.socket.close(1011, 'Worker stream failed');
        }
    }
    write(data) {
        this.socket.send(data);
    }
    send(data) {
        this.socket.send(data);
    }
    end() {
        this.socket.close(1000, 'Stream finished');
    }
    on(event, cb) {
        this.socket.on(event, cb);
    }
}
async function cleanupWebSocketServer(server) {
    if (!server.socket)
        return;
    try {
        let closedCount = 0;
        for (const session of server.sessions.values()) {
            const socket = session.socket;
            if (!socket)
                continue;
            try {
                socket.close(1000, 'Server shutdown');
                closedCount++;
            }
            catch {
                try {
                    socket.destroy?.();
                }
                catch {
                    logger('debug', 'WebSocket', `Failed to close socket for session ${session.id}`);
                }
            }
        }
        server.sessions.clearSessions();
        logger('info', 'WebSocket', `Closed ${closedCount} WebSocket connection(s) successfully`);
    }
    catch (error) {
        const err = error;
        logger('error', 'WebSocket', `Error closing WebSocket connections: ${err.message}`);
    }
}
export { cleanupWebSocketServer, createWebSocketServer, handleHttpUpgrade, setupWebSocketEvents };
