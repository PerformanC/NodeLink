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
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATH_VERSION } from '../constants.js';
import { isLoopbackRequest } from '../utils/clientAddress.js';
import { logger, sendErrorResponse, sendResponse, verifyMethod } from '../utils.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const defaultMethods = ['GET'];
const TRACE_BUFFER_MAX = 600;
const getTraceStore = () => {
    const g = globalThis;
    if (!g.__nodelinkTraceStore) {
        g.__nodelinkTraceStore = {
            requests: [],
            events: []
        };
    }
    return g.__nodelinkTraceStore;
};
const pushTrace = (key, entry) => {
    const store = getTraceStore();
    const target = store[key];
    target.push(entry);
    if (target.length > TRACE_BUFFER_MAX) {
        target.splice(0, target.length - TRACE_BUFFER_MAX);
    }
};
const getHeaderValue = (value) => (Array.isArray(value) ? value[0] : value);
const resolveRouteModule = (module) => {
    if ('default' in module && module.default) {
        return module.default;
    }
    return module;
};
const parseContentLength = (value) => {
    if (Array.isArray(value)) {
        return Number.parseInt(value[0] ?? '', 10);
    }
    if (typeof value === 'string') {
        return Number.parseInt(value, 10);
    }
    return Number.NaN;
};
/**
 * Loads and normalizes API route modules from the filesystem.
 * @remarks Static routes are stored by pathname, while dynamic routes use RegExp
 * matching to support parameterized paths like `/sessions/:id`.
 * @example
 * ```ts
 * const { staticRoutes } = await loadRoutes()
 * const route = staticRoutes.get('/v4/version')
 * ```
 * @internal
 */
async function loadRoutes() {
    const staticRoutes = new Map();
    const dynamicRoutes = [];
    try {
        const routeFiles = await fs.readdir(__dirname);
        for (const file of routeFiles) {
            if (file !== 'index.js' &&
                file !== 'index.ts' &&
                !file.endsWith('.d.ts') &&
                (file.endsWith('.js') || file.endsWith('.ts'))) {
                const filePath = join(__dirname, file);
                const fileUrl = new URL(`file://${filePath.replace(/\\/g, '/')}`);
                const routeModule = (await import(__rewriteRelativeImportExtension(fileUrl.href)));
                const module = resolveRouteModule(routeModule);
                const routeName = file.replace(/\.(js|ts)$/, '').toLowerCase();
                let pathname;
                if (routeName === 'version') {
                    pathname = '/version';
                }
                else if (routeName.includes('.')) {
                    const parts = routeName.split('.');
                    const basePattern = parts
                        .map((part) => (part === 'id' ? '(?:id|[A-Za-z0-9_-]+)' : part))
                        .join('/');
                    pathname = new RegExp(`^/${PATH_VERSION}/${basePattern}(?:/[A-Za-z0-9_-]+)?/?$`);
                }
                else {
                    pathname = `/${PATH_VERSION}/${routeName}`;
                }
                const routeData = {
                    handler: module.handler,
                    methods: module.methods ?? defaultMethods
                };
                if (module.paths && module.paths.length > 0) {
                    for (const explicitPath of module.paths) {
                        staticRoutes.set(explicitPath, routeData);
                    }
                }
                else if (pathname instanceof RegExp) {
                    dynamicRoutes.push([pathname, routeData]);
                }
                else {
                    staticRoutes.set(pathname, routeData);
                }
            }
        }
    }
    catch { }
    dynamicRoutes.sort((a, b) => b[0].source.length - a[0].source.length);
    return { staticRoutes, dynamicRoutes };
}
const routesPromise = loadRoutes();
/**
 * Main HTTP request handler for the NodeLink REST API.
 * @param nodelink - NodeLink server instance.
 * @param req - Incoming request (Node.js or Bun shim).
 * @param res - Response object (Node.js or Bun shim).
 * @example
 * ```ts
 * import http from 'node:http'
 * import RequestHandler from './api/index.ts'
 *
 * http.createServer((req, res) => RequestHandler(nodelink, req, res))
 * ```
 * @public
 */
async function requestHandler(nodelink, req, res) {
    const corsEnabled = nodelink.options.server.cors === true;
    const requestedHeaders = corsEnabled
        ? getHeaderValue(req.headers['access-control-request-headers'])
        : undefined;
    const allowHeaders = requestedHeaders ||
        'Authorization, Content-Type, Accept, Origin, User-Agent, Client-Name, User-Id, Session-Id, X-Requested-With, Access-Control-Request-Method, Access-Control-Request-Headers';
    const originalWriteHead = res.writeHead;
    res.writeHead = (status, headers) => {
        if (corsEnabled) {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD');
            res.setHeader('Access-Control-Allow-Headers', allowHeaders);
            res.setHeader('Access-Control-Max-Age', '86400');
        }
        res.setHeader('Nodelink-Api-Version', '4');
        res.setHeader('IamNodelink', 'true');
        return originalWriteHead.call(res, status, headers);
    };
    if (corsEnabled) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD');
        res.setHeader('Access-Control-Allow-Headers', allowHeaders);
        res.setHeader('Access-Control-Max-Age', '86400');
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }
    }
    const startTime = Date.now();
    const requestUrl = req.url ?? '/';
    const headerAccess = req.headers;
    const hostHeader = getHeaderValue(headerAccess.host);
    const parsedUrl = new URL(requestUrl, `http://${hostHeader ?? 'localhost'}`);
    const middlewares = nodelink.extensions?.middlewares;
    if (middlewares && Array.isArray(middlewares)) {
        for (const middleware of middlewares) {
            const result = await middleware(nodelink, req, res, parsedUrl);
            if (result === true)
                return;
        }
    }
    nodelink.statsManager.incrementApiRequest(parsedUrl.pathname);
    const trace = parsedUrl.searchParams.get('trace') === 'true';
    const remoteAddress = nodelink.admissionManager.resolveClientAddress(req) ?? 'unknown';
    const isProxied = nodelink.admissionManager.isTrustedProxy(req.socket?.remoteAddress);
    const remotePort = isProxied ? undefined : req.socket?.remotePort;
    const isInternal = isLoopbackRequest(req.socket?.remoteAddress, req.headers);
    const clientAddress = `${isInternal ? '[Internal]' : '[External]'} (${remoteAddress}${remotePort ? `:${remotePort}` : ''})`;
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const originalEnd = res.end.bind(res);
    let recordedResponse = false;
    res.end = (...args) => {
        if (recordedResponse) {
            originalEnd(...args);
            return;
        }
        recordedResponse = true;
        if (res.statusCode !== undefined && res.statusCode >= 400) {
            nodelink.statsManager.incrementApiError(parsedUrl.pathname);
        }
        const duration = Date.now() - startTime;
        nodelink.statsManager.recordHttpRequestDuration(parsedUrl.pathname, req.method, res.statusCode, duration);
        const meta = res;
        pushTrace('requests', {
            id: requestId,
            ts: Date.now(),
            method: req.method ?? 'GET',
            path: parsedUrl.pathname,
            status: res.statusCode,
            durationMs: duration,
            remoteAddress,
            remotePort: remotePort ?? null,
            userAgent: getHeaderValue(headerAccess['user-agent']) || null,
            reason: meta.__traceReason || null
        });
        originalEnd(...args);
    };
    const isMetricsEndpoint = parsedUrl.pathname === `/${PATH_VERSION}/metrics`;
    const isProfilerEndpoint = parsedUrl.pathname === `/${PATH_VERSION}/profiler` ||
        parsedUrl.pathname === `/${PATH_VERSION}/profiler/ui` ||
        parsedUrl.pathname === `/${PATH_VERSION}/profiler/file`;
    if (isMetricsEndpoint) {
        const metricsConfig = nodelink.options.api.metrics || {};
        if (!metricsConfig.enabled) {
            logger('warn', 'Metrics', `Metrics endpoint disabled - ${clientAddress} attempted to access ${parsedUrl.pathname}`);
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
        }
        const authConfig = metricsConfig.authorization || {};
        let authType = authConfig.type;
        if (authType !== 'Bearer' && authType !== 'Basic') {
            logger('warn', `Config: metrics authorization.type SHOULD BE one of 'Bearer', 'Basic'.... Defaulting to 'Bearer'!`);
            authType = 'Bearer';
        }
        const metricsUsername = authConfig.username || 'admin';
        const metricsPassword = authConfig.password || nodelink.options.server.password;
        const authHeader = getHeaderValue(headerAccess.authorization);
        const isValidAuth = authHeader === metricsPassword ||
            (authType === 'Bearer' && authHeader === `Bearer ${metricsPassword}`) ||
            (authType === 'Basic' &&
                typeof authHeader === 'string' &&
                authHeader.startsWith('Basic ') &&
                (() => {
                    try {
                        // 1. Decode the "user:pass" string
                        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
                        // 2. Split by the first colon (passwords can contain colons!)
                        const colonIndex = decoded.indexOf(':');
                        if (colonIndex === -1)
                            return false; // Invalid format
                        const user = decoded.slice(0, colonIndex);
                        const pass = decoded.slice(colonIndex + 1);
                        return user === metricsUsername && pass === metricsPassword; // verify both
                    }
                    catch {
                        return false;
                    }
                })());
        if (!isValidAuth) {
            logger('warn', 'Metrics', `Unauthorized metrics access attempt from ${clientAddress} - Invalid password provided: ${authHeader || 'None'}`);
            res.__traceReason =
                'metrics_unauthorized';
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('Unauthorized');
            return;
        }
    }
    const admissionContext = nodelink.admissionManager.resolveContext(req, parsedUrl);
    const admissionDecision = nodelink.admissionManager.admit(admissionContext);
    if (admissionDecision.remainingTokens !== undefined &&
        admissionDecision.capacityLimit !== undefined) {
        res.setHeader('X-RateLimit-Limit', admissionDecision.capacityLimit);
        res.setHeader('X-RateLimit-Remaining', admissionDecision.remainingTokens);
        if (admissionDecision.resetTimestamp) {
            res.setHeader('X-RateLimit-Reset', Math.ceil(admissionDecision.resetTimestamp / 1000));
            res.setHeader('RateLimit-Limit', admissionDecision.capacityLimit);
            res.setHeader('RateLimit-Remaining', admissionDecision.remainingTokens);
            res.setHeader('RateLimit-Reset', Math.ceil(Math.max(0, admissionDecision.resetTimestamp - Date.now()) / 1000));
            res.setHeader('RateLimit-Policy', `${admissionDecision.capacityLimit};w=60`);
        }
    }
    if (!admissionDecision.allowed) {
        logger('warn', 'Admission', `Admission [${admissionDecision.scope}] rejected ${clientAddress} on ${parsedUrl.pathname}: ${admissionDecision.message}`);
        res.__traceReason =
            'admission_rejected';
        if (admissionDecision.retryAfterSeconds > 0) {
            res.setHeader('Retry-After', admissionDecision.retryAfterSeconds);
        }
        sendErrorResponse(req, res, admissionDecision.status, admissionDecision.status === 403 ? 'Forbidden' : 'Too Many Requests', admissionDecision.message, parsedUrl.pathname, trace);
        return;
    }
    if (admissionDecision.releaseConcurrency) {
        const release = admissionDecision.releaseConcurrency;
        const previousEnd = res.end.bind(res);
        let released = false;
        const safeRelease = () => {
            if (!released) {
                released = true;
                release();
            }
        };
        res.end = (...args) => {
            safeRelease();
            previousEnd(...args);
        };
    }
    if (!isMetricsEndpoint) {
        const authHeader = getHeaderValue(headerAccess.authorization);
        const serverPassword = nodelink.options.server.password;
        const endpointConfig = nodelink.options.cluster?.endpoint;
        const profilerCode = endpointConfig?.code;
        const isServerAuthValid = authHeader === serverPassword || authHeader === `Bearer ${serverPassword}`;
        const isProfilerAuthValid = isProfilerEndpoint &&
            endpointConfig?.patchEnabled === true &&
            typeof profilerCode === 'string' &&
            profilerCode.length > 0 &&
            (authHeader === profilerCode ||
                authHeader === `Bearer ${profilerCode}` ||
                getHeaderValue(headerAccess['x-nodelink-code']) === profilerCode ||
                getHeaderValue(headerAccess['x-worker-code']) === profilerCode ||
                parsedUrl.searchParams.get('code') === profilerCode);
        if (!isServerAuthValid && !isProfilerAuthValid) {
            nodelink.admissionManager.recordAuthFailure(remoteAddress);
            logger('warn', 'Server', `Unauthorized connection attempt from ${clientAddress} - Invalid password provided: ${authHeader || 'None'}`);
            res.__traceReason =
                'api_unauthorized';
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('Unauthorized');
            return;
        }
    }
    if (nodelink.options.playback.disablePlayers &&
        parsedUrl.pathname.startsWith(`/${PATH_VERSION}/sessions/`)) {
        sendErrorResponse(req, res, 404, 'Not Found', 'Discord players are disabled on this server.', parsedUrl.pathname, trace);
        return;
    }
    const MAX_BODY_SIZE = nodelink.options.server?.maxBodySize ?? 1024 * 1024;
    let body = '';
    let parsedBody = body;
    if (req.method !== 'GET') {
        const contentLength = parseContentLength(headerAccess['content-length']);
        if (!Number.isNaN(contentLength) && contentLength > MAX_BODY_SIZE) {
            logger('warn', 'Server', `Request rejected: Content-Length ${contentLength} exceeds limit of ${MAX_BODY_SIZE}`);
            res.__traceReason =
                'payload_too_large';
            sendErrorResponse(req, res, 413, 'Payload Too Large', 'Request body is too large.', parsedUrl.pathname, trace);
            req.destroy?.();
            return;
        }
        const bodyReadSuccess = await new Promise((resolve) => {
            if (!req.on) {
                resolve(true);
                return;
            }
            let receivedSize = 0;
            const chunks = [];
            let isSettled = false;
            const cleanup = () => {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                }
                req.removeListener?.('data', onData);
                req.removeListener?.('end', onEnd);
                req.removeListener?.('error', onError);
            };
            const settle = (success) => {
                if (isSettled)
                    return;
                isSettled = true;
                cleanup();
                resolve(success);
            };
            const timeoutMs = nodelink.options.server?.bodyTimeout ?? 30_000;
            const timeoutId = timeoutMs > 0
                ? setTimeout(() => {
                    logger('warn', 'Server', `Request body read timed out after ${timeoutMs}ms: ${parsedUrl.pathname}`);
                    res.__traceReason =
                        'body_timeout';
                    if (!res.headersSent) {
                        sendErrorResponse(req, res, 408, 'Request Timeout', 'Request body read timed out.', parsedUrl.pathname, trace);
                    }
                    try {
                        req.destroy?.();
                    }
                    catch { }
                    settle(false);
                }, timeoutMs)
                : null;
            timeoutId?.unref?.();
            const onData = (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                receivedSize += buf.length;
                if (receivedSize > MAX_BODY_SIZE) {
                    logger('warn', 'Server', `Request rejected: Body size exceeded limit of ${MAX_BODY_SIZE}`);
                    res.__traceReason =
                        'payload_too_large';
                    sendErrorResponse(req, res, 413, 'Payload Too Large', 'Request body is too large.', parsedUrl.pathname, trace);
                    try {
                        req.destroy?.();
                    }
                    catch { }
                    settle(false);
                    return;
                }
                chunks.push(buf);
            };
            const onError = (error) => {
                logger('error', 'Server', `Error reading request body: ${error?.message || error}. Path: ${parsedUrl.pathname}`);
                res.__traceReason =
                    'socket_error';
                if (!res.headersSent) {
                    sendErrorResponse(req, res, 500, 'Internal Server Error', 'Failed to read request body', parsedUrl.pathname, trace);
                }
                try {
                    req.destroy?.();
                }
                catch { }
                settle(false);
            };
            const onEnd = () => {
                const rawBody = Buffer.concat(chunks).toString('utf8');
                body = rawBody;
                parsedBody = rawBody;
                const contentType = getHeaderValue(headerAccess['content-type']);
                if (contentType?.includes('application/json') && rawBody.length > 0) {
                    try {
                        parsedBody = JSON.parse(rawBody);
                    }
                    catch (error) {
                        const errorMessage = error instanceof Error ? error.message : String(error);
                        logger('error', 'Server', `Failed to parse JSON body: ${errorMessage}. Path: ${parsedUrl.pathname}, Content-Type: ${getHeaderValue(headerAccess['content-type']) || 'N/A'}, Raw Body: '${rawBody}', Headers: ${JSON.stringify(req.headers)}`);
                        pushTrace('events', {
                            ts: Date.now(),
                            type: 'json_parse_error',
                            path: parsedUrl.pathname,
                            method: req.method ?? 'UNKNOWN',
                            message: errorMessage
                        });
                        res.__traceReason =
                            'invalid_json';
                        sendErrorResponse(req, res, 400, 'Invalid JSON', errorMessage || 'Failed to parse JSON body', parsedUrl.pathname, trace);
                        settle(false);
                        return;
                    }
                }
                settle(true);
            };
            req.on('data', onData);
            req.on('end', onEnd);
            req.on('error', onError);
        });
        if (!bodyReadSuccess) {
            return;
        }
    }
    req.body = parsedBody;
    headerAccess.authorization = '[REDACTED]';
    headerAccess.host = '[REDACTED]';
    if (!isMetricsEndpoint) {
        logger('info', 'Request', `${req.method} | ${clientAddress} [${getHeaderValue(headerAccess['user-agent'])}] - ${parsedUrl.pathname} ${JSON.stringify(req.headers)}${req.body ? `\nBody: ${JSON.stringify(req.body)}` : ''}`);
    }
    const { staticRoutes, dynamicRoutes } = await routesPromise;
    const staticRoute = staticRoutes.get(parsedUrl.pathname);
    if (staticRoute) {
        if (!verifyMethod(parsedUrl, req, res, staticRoute.methods, clientAddress, trace))
            return;
        staticRoute.handler(nodelink, req, res, sendResponse, parsedUrl);
        return;
    }
    const customRoutes = nodelink.extensions?.routes;
    if (customRoutes && Array.isArray(customRoutes)) {
        const customRoute = customRoutes.find((r) => r.path === parsedUrl.pathname);
        if (customRoute) {
            if (!verifyMethod(parsedUrl, req, res, customRoute.method ? [customRoute.method] : defaultMethods, clientAddress, trace))
                return;
            customRoute.handler(nodelink, req, res, sendResponse, parsedUrl);
            return;
        }
    }
    for (const [regex, route] of dynamicRoutes) {
        if (regex.test(parsedUrl.pathname)) {
            if (!verifyMethod(parsedUrl, req, res, route.methods, clientAddress, trace))
                return;
            route.handler(nodelink, req, res, sendResponse, parsedUrl);
            return;
        }
    }
    logger('warn', 'Request', `${req.method} | ${clientAddress} - ${parsedUrl.pathname} not found (response 404)`);
    res.__traceReason = 'not_found';
    sendErrorResponse(req, res, 404, 'Not Found', 'The requested route was not found.', parsedUrl.pathname, trace);
}
export default requestHandler;
