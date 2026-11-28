// Turns accepted edits into a patch, and optionally a branch with one commit,
// without touching the developer's working tree.
//
// The work happens in a temporary git worktree checked out at HEAD: the edited
// files are written there, `git diff` produces the patch, the change can be
// tried out there, and the worktree is removed again. A branch created there
// stays in the repository for review.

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

/** A temporary checkout of HEAD with the edits applied, for building the patch and trying it out. */
export interface PatchedTree {
  /** The temporary checkout's top level. */
  root: string;
  /** Unified diff relative to the repository's top level; applies with `git apply`. */
  patch: string;
  /** Where a file or folder of the real checkout lives inside the temporary one. */
  pathOf(original: string): string;
  /** Leaves the change in the repository as one commit on a new branch; returns the commit id. */
  commit(branch: string, message: string): string;
  /** Removes the temporary checkout. A branch made by `commit` stays. */
  close(): void;
}

/**
 * `directory` is the folder the edits' paths are relative to; it may be a
 * subfolder of the git repository. The caller has to `close()` the result.
 */
export function openPatchedTree(directory: string, changes: FileChange[]): PatchedTree {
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
  const close = () => {
    try {
      git(top, ['worktree', 'remove', '--force', worktree]);
    } catch {
      // The worktree was never registered (the add failed); just clear the folder.
      rmSync(worktree, { recursive: true, force: true });
    }
  };
  try {
    git(top, ['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD']);
    for (const change of changes) {
      const target = path.join(worktree, prefix, change.file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, change.after);
    }
    const patch = git(worktree, ['diff']);
    if (patch.trim() === '') throw new PatchError('The edits produce no change.');
    return {
      root: worktree,
      patch,
      pathOf: (original) => path.join(worktree, path.relative(top, path.resolve(original))),
      commit(branch, message) {
        git(worktree, ['switch', '--quiet', '-c', branch]);
        // Only the edited files: trying the patch out may have left other files in the checkout.
        git(worktree, ['add', '--', ...changes.map((change) => path.join(prefix, change.file))]);
        git(worktree, ['commit', '--quiet', '-m', message]);
        return git(worktree, ['rev-parse', 'HEAD']).trim();
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/** Builds the patch, and with `branch` the commit, in one step. */
export function buildPatch(directory: string, changes: FileChange[], options: PatchOptions = {}): PatchResult {
  if (options.branch && !options.message) throw new PatchError('A branch needs a commit message.');
  const tree = openPatchedTree(directory, changes);
  try {
    const commit = options.branch ? tree.commit(options.branch, options.message!) : null;
    return { patch: tree.patch, branch: options.branch ?? null, commit };
  } finally {
    tree.close();
  }
}
