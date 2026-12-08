import assert from 'node:assert/strict'
import test from 'node:test'

import { config } from '../../config.default.ts'
import { applyEnvOverrides } from '../utils.ts'
import { checkUpdates } from './branding.ts'
import { DockerProvider } from './updater/providers/dockerProvider.ts'
import { UpdateManager } from './updater/updater.ts'

for (const scenario of [
  { name: 'disabled', enabled: false, docker: false, failed: false },
  { name: 'Docker', enabled: true, docker: true, failed: false },
  { name: 'non-Docker', enabled: true, docker: false, failed: false },
  {
    name: 'Docker after server check failure',
    enabled: true,
    docker: true,
    failed: true
  },
  {
    name: 'non-Docker after server check failure',
    enabled: true,
    docker: false,
    failed: true
  }
]) {
  test(`dependency update check: ${scenario.name}`, async (t) => {
    t.mock.method(UpdateManager.prototype, 'check', async () => {
      if (scenario.failed) throw new Error('test server update failure')
      return {
        available: false,
        current: {
          version: '1.0.0',
          commit: 'test',
          channel: 'dev',
          updatedAt: ''
        },
        provider: 'http'
      } as const
    })
    const dockerCheck = t.mock.method(
      DockerProvider.prototype,
      'isAvailable',
      async () => scenario.docker
    )
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      return new Response(null, { status: 404 })
    })
    const testConfig = {
      ...config,
      server: {
        ...config.server,
        autoUpdate: { ...config.server.autoUpdate, enabled: scenario.enabled }
      }
    }

    await checkUpdates(testConfig)

    assert.equal(dockerCheck.mock.callCount(), scenario.enabled ? 1 : 0)
    if (scenario.enabled && !scenario.docker) {
      assert.ok(fetch.mock.callCount() > 0)
    } else {
      assert.equal(fetch.mock.callCount(), 0)
    }
  })
}

test('environment override disables dependency updates', async (t) => {
  t.mock.method(UpdateManager.prototype, 'check', async () => ({
    available: false,
    current: { version: '1.0.0', commit: 'test', channel: 'dev', updatedAt: '' },
    provider: 'http'
  }))
  const dockerCheck = t.mock.method(DockerProvider.prototype, 'isAvailable')
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    return new Response(null, { status: 404 })
  })
  const testConfig = {
    ...config,
    server: {
      ...config.server,
      autoUpdate: { ...config.server.autoUpdate, enabled: true }
    }
  }
  const previous = process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED
  process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED = 'false'
  try {
    applyEnvOverrides(testConfig)
    await checkUpdates(testConfig)
    assert.equal(dockerCheck.mock.callCount(), 0)
    assert.equal(fetch.mock.callCount(), 0)
  } finally {
    if (previous === undefined)
      delete process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED
    else process.env.NODELINK_SERVER_AUTOUPDATE_ENABLED = previous
  }
})

for (const variable of ['DOCKER', 'IS_DOCKER']) {
  test(`update manager detects ${variable}`, async () => {
    const previous = process.env[variable]
    process.env[variable] = 'true'
    try {
      assert.equal(await new UpdateManager(process.cwd()).isDocker(), true)
    } finally {
      if (previous === undefined) delete process.env[variable]
      else process.env[variable] = previous
    }
  })
}
