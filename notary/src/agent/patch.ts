// Turns accepted edits into a patch, and optionally a branch with one commit,
// without touching the developer's working tree.
//
// The work happens in a temporary git worktree checked out at HEAD: the edited
// files are written there, `git diff` produces the patch, and the worktree is
// removed again. A branch created there stays in the repository for review.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileChange } from './edits.ts';

export class PatchError extends Error {}

export interface PatchOptions {
  /** Create this branch holding the change as one commit. */
  branch?: string;
  /** Commit message; required with `branch`. */
  message?: string;
}

export interface PatchResult {
  /** Unified diff relative to the repository's top level; applies with `git apply`. */
  patch: string;
  branch: string | null;
  commit: string | null;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * `directory` is the folder the edits' paths are relative to; it may be a
 * subfolder of the git repository.
 */
export function buildPatch(directory: string, changes: FileChange[], options: PatchOptions = {}): PatchResult {
  if (options.branch && !options.message) throw new PatchError('A branch needs a commit message.');
  let top: string;
  try {
    top = git(directory, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    throw new PatchError(`${directory} is not inside a git repository.`);
  }
  const prefix = path.relative(top, directory);

  // The patch is built against HEAD, so the file the model read has to be what HEAD holds.
  for (const change of changes) {
    const inRepo = path.join(prefix, change.file);
    let committed: string;
    try {
      committed = git(top, ['show', `HEAD:${inRepo}`]);
    } catch {
      throw new PatchError(`${inRepo} is not committed, so no patch can be made for it.`);
    }
    if (committed !== change.before) {
      throw new PatchError(`${inRepo} has uncommitted changes; commit or stash them and diagnose again.`);
    }
  }

  const worktree = mkdtempSync(path.join(tmpdir(), 'notary-fix-'));
  try {
    git(top, ['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD']);
    for (const change of changes) {
      const target = path.join(worktree, prefix, change.file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, change.after);
    }
    const patch = git(worktree, ['diff']);
    if (patch.trim() === '') throw new PatchError('The edits produce no change.');

    let commit: string | null = null;
    if (options.branch) {
      git(worktree, ['switch', '--quiet', '-c', options.branch]);
      git(worktree, ['add', '--all']);
      git(worktree, ['commit', '--quiet', '-m', options.message!]);
      commit = git(worktree, ['rev-parse', 'HEAD']).trim();
    }
    return { patch, branch: options.branch ?? null, commit };
  } finally {
    try {
      git(top, ['worktree', 'remove', '--force', worktree]);
    } catch {
      // The worktree was never registered (the add failed); just clear the folder.
      rmSync(worktree, { recursive: true, force: true });
    }
  }
}
