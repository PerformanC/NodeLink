import assert from 'node:assert/strict';
import test from 'node:test';
import { format } from 'node:util';
import { config } from '../../../config.default.js';
import { applyEnvOverrides } from '../../utils.js';
import { checkUpdates } from '../branding.js';
import { DockerProvider } from './providers/dockerProvider.js';
import { UpdateManager } from './updater.js';
for (const scenario of [
    { name: 'disabled on native installation', enabled: false, docker: false },
    { name: 'enabled in Docker', enabled: true, docker: true },
    { name: 'enabled on native installation', enabled: true, docker: false },
    {
        name: 'disabled by environment on native installation',
        enabled: true,
        docker: false,
        envDisabled: true
    },
    {
        name: 'enabled in Docker after server check failure',
        enabled: true,
        docker: true,
        serverCheckFails: true
    }
]) {
    test(`dependency updates: ${scenario.name}`, async (t) => {
        t.mock.method(console, 'log', (...args) => {
            t.diagnostic(`[${scenario.name}] ${format(...args)}`);
        });
        t.mock.method(UpdateManager.prototype, 'check', async () => {
            if (scenario.serverCheckFails)
                throw new Error('test server check failure');
            return {
                available: false,
                current: {
                    version: '1.0.0',
                    commit: 'test',
                    channel: 'dev',
                    updatedAt: ''
                },
                provider: 'http'
            };
        });
        const dockerCheck = t.mock.method(DockerProvider.prototype, 'isAvailable', async () => scenario.docker);
        const fetch = t.mock.method(globalThis, 'fetch', async () => {
            return new Response(null, { status: 404 });
        });
        const testConfig = {
            ...config,
            server: {
                ...config.server,
                autoUpdate: { ...config.server.autoUpdate, enabled: scenario.enabled }
            }
        };
        if (scenario.envDisabled) {
            const previous = process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED;
            process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED = 'false';
            t.after(() => {
                if (previous === undefined)
                    delete process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED;
                else
                    process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED = previous;
            });
            applyEnvOverrides(testConfig);
        }
        await checkUpdates(testConfig);
        const enabled = scenario.enabled && !scenario.envDisabled;
        assert.equal(dockerCheck.mock.callCount(), enabled ? 1 : 0);
        if (enabled && !scenario.docker) {
            assert.ok(fetch.mock.callCount() > 0);
        }
        else {
            assert.equal(fetch.mock.callCount(), 0);
        }
    });
}
