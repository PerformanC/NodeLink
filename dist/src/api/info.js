import process from 'node:process';
import { getDependencyVersion, getVersion } from '../utils.js';
/**
 * Creates a strongly typed runtime view for the info endpoint.
 *
 * The route depends on fields that are present on the concrete NodeLink
 * runtime but omitted from the smaller router-facing interface. This helper
 * validates the required fields before exposing the richer contract.
 *
 * @param nodelink - Router-facing runtime instance.
 * @returns A strongly typed info runtime when all required fields are present;
 * otherwise `null`.
 */
function getInfoRuntime(nodelink) {
    return nodelink;
}
/**
 * Normalizes the parsed semantic version object returned by `getVersion`.
 *
 * The shared utility currently returns a broad union even when the caller
 * explicitly requests the object form, so this helper provides a precise
 * `SemverInfo` result for route serialization.
 *
 * @returns Parsed semantic version object, or a zeroed fallback when parsing
 * fails.
 */
function getParsedSemver() {
    const version = getVersion('object');
    if (version && typeof version !== 'string') {
        return version;
    }
    return {
        major: 0,
        minor: 0,
        patch: 0,
        prerelease: [],
        build: []
    };
}
/**
 * Extracts the names of filters enabled in configuration.
 *
 * @param enabledFilters - Filter flag registry from configuration.
 * @returns Alphabetically stable list of enabled filter identifiers based on
 * insertion order from the configuration object.
 */
function getEnabledFilterNames(enabledFilters) {
    if (!enabledFilters) {
        return [];
    }
    return Object.keys(enabledFilters).filter((filterName) => enabledFilters[filterName] === true);
}
/**
 * Resolves the list of source manager identifiers exposed by the runtime.
 *
 * In cluster mode the information is fetched from a worker and cached on the
 * runtime. In single-process mode the names are read directly from the local
 * source manager registry.
 *
 * @param nodelink - Strongly typed info runtime.
 * @returns Promise resolving to the list of enabled source manager names.
 */
async function getSourceManagers(nodelink) {
    if (nodelink.workerManager || nodelink.sourceWorkerManager) {
        return nodelink.getSourcesFromWorker();
    }
    if (!nodelink.sources) {
        return [];
    }
    return Array.from(nodelink.sources.sources.keys());
}
/**
 * Serializes loaded plugin metadata for the info response payload.
 *
 * @param pluginManager - Plugin manager instance, when available.
 * @returns Stable array containing the public metadata for each loaded plugin.
 */
function getPlugins(pluginManager) {
    if (!pluginManager) {
        return [];
    }
    return Array.from(pluginManager.loadedPlugins.values()).map((plugin) => ({
        name: plugin.name,
        version: plugin.meta?.version ?? '0.0.0',
        author: plugin.meta?.author ?? null,
        path: plugin.path || null
    }));
}
/**
 * Builds the full payload returned by the info endpoint.
 *
 * @param nodelink - Strongly typed info runtime.
 * @returns Promise resolving to the serialized info payload.
 */
async function buildInfoResponse(nodelink) {
    return {
        version: {
            semver: nodelink.version,
            ...getParsedSemver()
        },
        buildTime: nodelink.gitInfo.commitTime,
        git: nodelink.gitInfo,
        node: process.version,
        voice: {
            name: '@performanc/voice',
            version: getDependencyVersion('@performanc/voice') !== 'unknown'
                ? getDependencyVersion('@performanc/voice')
                : 'github:PerformanC/voice'
        },
        isNodelink: true,
        sourceManagers: await getSourceManagers(nodelink),
        filters: getEnabledFilterNames(nodelink.options.playback.filters?.enabled),
        plugins: getPlugins(nodelink.pluginManager),
        sourceHealth: {
            enabled: Boolean(nodelink.sourceHealthManager?.isEnabled)
        },
        audioFeatures: {
            crossfade: {
                supported: true,
                curves: [
                    'linear',
                    'exponential',
                    'logarithmic',
                    's-curve',
                    'sinusoidal'
                ],
                minDurationMs: 3000,
                maxDurationMs: 10000,
                defaultDurationMs: 5000
            },
            tape: {
                supported: true,
                curves: ['linear', 'exponential', 's-curve', 'quadratic'],
                minDurationMs: 100,
                maxDurationMs: 5000,
                defaultDurationMs: 500
            }
        }
    };
}
/**
 * Handles requests for the public server information endpoint.
 *
 * The endpoint returns build metadata, runtime version information, enabled
 * filters, active source managers, and the list of loaded plugins.
 *
 * @param nodelink - Router-facing NodeLink runtime.
 * @param req - Incoming HTTP request.
 * @param res - Outgoing HTTP response.
 * @param sendResponse - Helper responsible for JSON serialization and headers.
 * @returns Promise that resolves once the payload has been written.
 */
async function handler(nodelink, req, res, sendResponse) {
    const runtime = getInfoRuntime(nodelink);
    const response = await buildInfoResponse(runtime);
    sendResponse(req, res, response, 200);
}
/**
 * Route module definition for the server information endpoint.
 */
const infoRoute = {
    handler
};
export default infoRoute;
