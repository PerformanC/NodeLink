import { execFileSync, spawnSync } from 'node:child_process';
function getGitValue(args) {
    try {
        const value = execFileSync('git', args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
        }).trim();
        if (!value)
            throw new Error('Git returned an empty value');
        return value;
    }
    catch (error) {
        console.warn(`Could not determine Git metadata: ${error instanceof Error ? error.message : String(error)}`);
        return 'unknown';
    }
}
const env = {
    ...process.env,
    GIT_COMMIT: process.env.GIT_COMMIT || getGitValue(['rev-parse', 'HEAD']),
    GIT_BRANCH: process.env.GIT_BRANCH ||
        getGitValue(['rev-parse', '--abbrev-ref', 'HEAD']),
    BUILD_TIME: process.env.BUILD_TIME || String(Date.now())
};
const args = process.argv.slice(2);
const isDockerBuild = args[0] === '--docker';
const dockerArgs = isDockerBuild
    ? [
        'build',
        '--build-arg',
        `GIT_COMMIT=${env.GIT_COMMIT}`,
        '--build-arg',
        `GIT_BRANCH=${env.GIT_BRANCH}`,
        '--build-arg',
        `BUILD_TIME=${env.BUILD_TIME}`,
        ...args.slice(1)
    ]
    : ['compose', ...(args.length > 0 ? args : ['up', '-d', '--build'])];
const result = spawnSync('docker', dockerArgs, { stdio: 'inherit', env });
if (result.error) {
    console.error(`Failed to start Docker: ${result.error.message}`);
}
if (result.signal) {
    console.error(`Docker terminated by signal ${result.signal}`);
}
process.exitCode = result.status ?? 1;
