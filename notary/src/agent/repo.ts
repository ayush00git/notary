// Read-only access to an application's source tree, for the diagnosing agent.
//
// Every path the model supplies is untrusted, so each one is resolved and
// confined to the root before anything is read. Files that commonly hold
// secrets are never listed, searched or read: their contents would otherwise
// be sent to the model.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.venv', 'runs']);
const SECRET_FILE = /(^\.env($|\.)|\.env$|\.pem$|\.key$|\.p12$|\.pfx$|^id_(rsa|dsa|ecdsa|ed25519)|credentials|secret)/i;
/** Lock files are large and say nothing about behaviour. */
const NOISE_FILE = /(^package-lock\.json$|^yarn\.lock$|^pnpm-lock\.yaml$|\.map$|\.min\.js$)/;
const MAX_FILE_BYTES = 200_000;
const MAX_LISTED_FILES = 400;
const MAX_SEARCH_MATCHES = 80;
const MAX_TYPE_FILES = 80;
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export class RepoAccessError extends Error {}

export function isSecretFile(name: string): boolean {
  return SECRET_FILE.test(name);
}

export class Repo {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(path.resolve(root));
    if (!statSync(this.root).isDirectory()) throw new RepoAccessError(`${root} is not a directory.`);
  }

  /** Resolves a model-supplied path, refusing anything outside the root or secret. */
  resolve(relativePath: string): string {
    const target = path.resolve(this.root, relativePath);
    const inside = (candidate: string) => {
      const relative = path.relative(this.root, candidate);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    };
    if (!inside(target)) throw new RepoAccessError(`"${relativePath}" is outside the repository.`);
    // A symlink inside the root can still point outside it.
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      throw new RepoAccessError(`"${relativePath}" does not exist.`);
    }
    if (!inside(real)) throw new RepoAccessError(`"${relativePath}" is outside the repository.`);
    const parts = path.relative(this.root, real).split(path.sep);
    if (parts.some((part) => SKIPPED_DIRECTORIES.has(part)) || isSecretFile(path.basename(real))) {
      throw new RepoAccessError(`"${relativePath}" is not available.`);
    }
    return real;
  }

  /** Repository-relative paths of every readable file, in a stable order. */
  list(): string[] {
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= MAX_LISTED_FILES) return;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(full);
        } else if (entry.isFile() && !isSecretFile(entry.name) && !NOISE_FILE.test(entry.name)) {
          files.push(path.relative(this.root, full));
        }
      }
    };
    walk(this.root);
    return files;
  }

  read(relativePath: string): string {
    const file = this.resolve(relativePath);
    const stats = statSync(file);
    if (!stats.isFile()) throw new RepoAccessError(`"${relativePath}" is not a file.`);
    if (stats.size > MAX_FILE_BYTES) throw new RepoAccessError(`"${relativePath}" is too large to read.`);
    return readFileSync(file, 'utf8');
  }

  /**
   * The file with 1-based line numbers, the form the model is shown. A bar ends
   * the number, so where a line's own indentation starts is never in doubt.
   */
  readNumbered(relativePath: string): string {
    return this.read(relativePath)
      .split('\n')
      .map((line, index) => `${String(index + 1).padStart(4)}|${line}`)
      .join('\n');
  }

  /**
   * The folder of an installed dependency: the nearest node_modules at or above
   * the root. Only its type declarations are ever read, so the model can check
   * an SDK's real API instead of guessing it.
   */
  private packageDirectory(packageName: string): string {
    if (!PACKAGE_NAME.test(packageName)) throw new RepoAccessError(`"${packageName}" is not a package name.`);
    for (let directory = this.root; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, 'node_modules', packageName);
      try {
        if (statSync(candidate).isDirectory()) return realpathSync(candidate);
      } catch {
        // not installed at this level; keep walking up
      }
      if (path.dirname(directory) === directory) break;
    }
    throw new RepoAccessError(`Package "${packageName}" is not installed.`);
  }

  /** Paths of a dependency's type declaration files, relative to the package. */
  listPackageTypes(packageName: string): string[] {
    const base = this.packageDirectory(packageName);
    const files: string[] = [];
    const walk = (directory: string, depth: number) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= MAX_TYPE_FILES) return;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (depth < 2 && entry.name !== 'node_modules') walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
          files.push(path.relative(base, full));
        }
      }
    };
    walk(base, 0);
    return files;
  }

  readPackageTypes(packageName: string, relativePath: string): string {
    const base = this.packageDirectory(packageName);
    const target = path.resolve(base, relativePath);
    const relative = path.relative(base, target);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !target.endsWith('.d.ts')) {
      throw new RepoAccessError(`"${relativePath}" is not a type declaration file of ${packageName}.`);
    }
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      throw new RepoAccessError(`"${relativePath}" does not exist in ${packageName}.`);
    }
    if (path.relative(base, real).startsWith('..') || statSync(real).size > MAX_FILE_BYTES) {
      throw new RepoAccessError(`"${relativePath}" is not available.`);
    }
    return readFileSync(real, 'utf8');
  }

  /** Lines containing `text` (case-insensitive), as "path:line: text". */
  search(text: string): string[] {
    const needle = text.toLowerCase();
    if (needle.trim() === '') return [];
    const matches: string[] = [];
    for (const file of this.list()) {
      let content: string;
      try {
        content = this.read(file);
      } catch {
        continue; // too large or unreadable: nothing to search
      }
      const lines = content.split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (lines[index]!.toLowerCase().includes(needle)) {
          matches.push(`${file}:${index + 1}: ${lines[index]!.trim().slice(0, 200)}`);
          if (matches.length >= MAX_SEARCH_MATCHES) return matches;
        }
      }
    }
    return matches;
  }
}
