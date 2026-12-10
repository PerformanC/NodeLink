var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
async function runScript(t, { environment = {}, args = [], git, docker }) {
    const previousArgv = process.argv;
    const previousExitCode = process.exitCode;
    const keys = ['GIT_COMMIT', 'GIT_BRANCH', 'BUILD_TIME'];
    const previousEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) {
        if (environment[key] === undefined)
            delete process.env[key];
        else
            process.env[key] = environment[key];
    }
    process.argv = [process.execPath, 'docker-build.mjs', ...args];
    t.after(() => {
        process.argv = previousArgv;
        process.exitCode = previousExitCode;
        for (const key of keys) {
            if (previousEnv[key] === undefined)
                delete process.env[key];
            else
                process.env[key] = previousEnv[key];
        }
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
    const gitMock = t.mock.method(childProcess, 'execFileSync', git);
    const dockerMock = t.mock.method(childProcess, 'spawnSync', docker);
    t.mock.method(Date, 'now', () => 1700000000000);
    syncBuiltinESMExports();
    await import(__rewriteRelativeImportExtension(`${new URL('./docker-build.mjs', import.meta.url).href}?${Math.random()}`));
    return { gitMock, dockerMock };
}
test('derives metadata and starts Compose by default', async (t) => {
    const { gitMock, dockerMock } = await runScript(t, {
        git: (_command, args) => (args.length === 2 ? 'abcdef123\n' : 'dev\n'),
        docker: () => ({ status: 0 })
    });
    const [command, args, options] = dockerMock.mock.calls[0].arguments;
    assert.equal(gitMock.mock.callCount(), 2);
    assert.equal(command, 'docker');
    assert.deepEqual(args, ['compose', 'up', '-d', '--build']);
    assert.equal(options.env.GIT_COMMIT, 'abcdef123');
    assert.equal(options.env.GIT_BRANCH, 'dev');
    assert.equal(options.env.BUILD_TIME, '1700000000000');
    assert.equal(process.exitCode, 0);
});
test('preserves overrides and forwards arguments without a shell', async (t) => {
    const { gitMock, dockerMock } = await runScript(t, {
        environment: { GIT_COMMIT: 'abc', GIT_BRANCH: 'release', BUILD_TIME: '42' },
        args: ['build', '--build-arg', 'NAME=value with spaces'],
        git: () => {
            throw new Error('unexpected Git call');
        },
        docker: () => ({ status: 7 })
    });
    const [, args, options] = dockerMock.mock.calls[0].arguments;
    assert.equal(gitMock.mock.callCount(), 0);
    assert.deepEqual(args, [
        'compose',
        'build',
        '--build-arg',
        'NAME=value with spaces'
    ]);
    assert.equal(options.env.GIT_COMMIT, 'abc');
    assert.equal(options.env.GIT_BRANCH, 'release');
    assert.equal(options.env.BUILD_TIME, '42');
    assert.equal(process.exitCode, 7);
});
test('passes metadata and build arguments to plain Docker', async (t) => {
    const { dockerMock } = await runScript(t, {
        environment: {
            GIT_COMMIT: 'abc',
            GIT_BRANCH: 'release',
            BUILD_TIME: '1700000000000'
        },
        args: [
            '--docker',
            '-t',
            'nodelink:local',
            '--label',
            'name=value with spaces',
            '.'
        ],
        git: () => {
            throw new Error('unexpected Git call');
        },
        docker: () => ({ status: 0 })
    });
    const [command, args] = dockerMock.mock.calls[0].arguments;
    assert.equal(command, 'docker');
    assert.deepEqual(args, [
        'build',
        '--build-arg',
        'GIT_COMMIT=abc',
        '--build-arg',
        'GIT_BRANCH=release',
        '--build-arg',
        'BUILD_TIME=1700000000000',
        '-t',
        'nodelink:local',
        '--label',
        'name=value with spaces',
        '.'
    ]);
});
test('reports missing Git and Docker', async (t) => {
    const warnings = t.mock.method(console, 'warn', () => { });
    const errors = t.mock.method(console, 'error', () => { });
    const { dockerMock } = await runScript(t, {
        git: () => {
            throw new Error('Git unavailable');
        },
        docker: () => ({ status: null, error: new Error('Docker unavailable') })
    });
    const [, , options] = dockerMock.mock.calls[0].arguments;
    assert.equal(options.env.GIT_COMMIT, 'unknown');
    assert.equal(options.env.GIT_BRANCH, 'unknown');
    assert.equal(warnings.mock.callCount(), 2);
    assert.match(errors.mock.calls[0].arguments[0], /Docker unavailable/);
    assert.equal(process.exitCode, 1);
});
