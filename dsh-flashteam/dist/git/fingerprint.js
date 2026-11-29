import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runGit } from './worktree.js';
function parseUntrackedPaths(statusOutput, worktreePath) {
    const entries = [];
    for (const line of statusOutput.split(/\r?\n/)) {
        if (!line.startsWith('?? '))
            continue;
        let value = line.slice(3).trim();
        if (value.startsWith('"') && value.endsWith('"')) {
            try {
                value = JSON.parse(value);
            }
            catch {
                value = value.slice(1, -1);
            }
        }
        const resolved = path.resolve(worktreePath, value);
        const relative = path.relative(worktreePath, resolved);
        if (relative.startsWith('..') || path.isAbsolute(relative))
            continue;
        entries.push(relative.split(path.sep).join('/'));
    }
    return entries.sort();
}
export async function computeWtreeHash(worktreePath, baseCommit) {
    const status = await runGit(['status', '--porcelain', '-uall'], worktreePath);
    const committedDiff = await runGit(['diff', `${baseCommit}..HEAD`], worktreePath);
    const unstagedDiff = await runGit(['diff'], worktreePath);
    const stagedDiff = await runGit(['diff', '--cached'], worktreePath);
    const digest = crypto.createHash('sha256');
    for (const output of [status.stdout, committedDiff.stdout, unstagedDiff.stdout, stagedDiff.stdout]) {
        digest.update(output);
        digest.update('\0');
    }
    for (const relativePath of parseUntrackedPaths(status.stdout, worktreePath)) {
        const content = await fs.readFile(path.join(worktreePath, relativePath));
        digest.update(`untracked:${relativePath}\0`);
        digest.update(content);
        digest.update('\0');
    }
    return digest.digest('hex');
}
export async function verifyWtreeHash(worktreePath, baseCommit, expectedHash) {
    const actualHash = await computeWtreeHash(worktreePath, baseCommit);
    return { matches: actualHash === expectedHash, actualHash };
}
//# sourceMappingURL=fingerprint.js.map