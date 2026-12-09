import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const [source, destination] = process.argv.slice(2);
if (!source || !destination) {
    throw new Error('Expected source directory and metadata destination');
}
const gitDir = path.join(source, '.git');
const timestamp = Number(process.env.BUILD_TIME);
const info = {
    branch: process.env.GIT_BRANCH || 'unknown',
    commit: process.env.GIT_COMMIT || 'unknown',
    commitTime: Number.isFinite(timestamp) && timestamp > 0
        ? timestamp < 1e12
            ? timestamp * 1000
            : timestamp
        : Date.now()
};
if ((info.commit === 'unknown' || info.branch === 'unknown') &&
    existsSync(path.join(gitDir, 'HEAD'))) {
    const temporary = mkdtempSync(path.join(tmpdir(), 'nodelink-build-git-'));
    try {
        execFileSync('git', ['init', '--quiet', temporary]);
        const temporaryGit = path.join(temporary, '.git');
        for (const name of ['HEAD', 'refs', 'packed-refs']) {
            const input = path.join(gitDir, name);
            if (existsSync(input)) {
                cpSync(input, path.join(temporaryGit, name), { recursive: true });
            }
        }
        const commit = execFileSync('git', ['-C', temporary, 'rev-parse', '--verify', 'HEAD'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
        }).trim();
        const branch = execFileSync('git', ['-C', temporary, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        if (info.commit === 'unknown')
            info.commit = commit;
        if (info.branch === 'unknown' && branch !== 'HEAD')
            info.branch = branch;
    }
    catch (error) {
        console.warn(`Unable to derive Git build metadata: ${error.message}`);
    }
    finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}
else if (info.commit === 'unknown' || info.branch === 'unknown') {
    console.warn('Git references are unavailable; image build metadata will be unknown.');
}
writeFileSync(destination, `${JSON.stringify(info)}\n`);
