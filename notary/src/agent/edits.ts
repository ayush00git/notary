// Applies the agent's proposed edits to file contents, strictly.
//
// The model proposes each change as "replace this exact text with that text".
// An edit is only accepted when the text to find occurs exactly once, so a
// vague or mistaken proposal fails loudly instead of changing the wrong place.
//
// One slip is forgiven because it is common and harmless: getting the
// indentation of whole lines wrong. If the exact text is not in the file but
// exactly one run of lines matches it once indentation is ignored, that run is
// replaced and the replacement is shifted to the file's indentation.

import type { Repo } from './repo.ts';

export interface ProposedEdit {
  /** Repository-relative path. */
  file: string;
  /** Exact text currently in the file. */
  find: string;
  /** What to put in its place. */
  replace: string;
}

export interface FileChange {
  file: string;
  before: string;
  after: string;
}

export class EditError extends Error {}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let from = text.indexOf(needle); from !== -1; from = text.indexOf(needle, from + needle.length)) count += 1;
  return count;
}

const indentOf = (line: string): string => /^[ \t]*/.exec(line)![0];

interface LineMatch {
  /** Offsets of the matched lines in the text; `end` is past the last line's break if the needle ended with one. */
  start: number;
  end: number;
  indent: string;
}

/** Runs of whole lines equal to `needle` when each line's surrounding whitespace is ignored. */
function matchesIgnoringIndent(text: string, needle: string): LineMatch[] {
  const takesBreak = needle.endsWith('\n');
  const wanted = (takesBreak ? needle.slice(0, -1) : needle).split('\n').map((line) => line.trim());
  if (wanted.every((line) => line === '')) return [];
  const lines = text.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const matches: LineMatch[] = [];
  for (let first = 0; first + wanted.length <= lines.length; first++) {
    if (!wanted.every((line, index) => lines[first + index]!.trim() === line)) continue;
    const last = first + wanted.length - 1;
    const hasBreak = last < lines.length - 1;
    if (takesBreak && !hasBreak) continue;
    matches.push({
      start: offsets[first]!,
      end: offsets[last]! + lines[last]!.length + (takesBreak ? 1 : 0),
      indent: indentOf(lines[first]!),
    });
  }
  return matches;
}

/** Moves replacement text from the indentation the model assumed to the one the file uses. */
function reindent(replacement: string, assumed: string, actual: string): string {
  return replacement
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line;
      const own = indentOf(line);
      return actual + own.slice(Math.min(assumed.length, own.length)) + line.slice(own.length);
    })
    .join('\n');
}

/** New contents for every file the edits touch, or an EditError naming the first problem. */
export function applyEdits(repo: Repo, edits: ProposedEdit[]): FileChange[] {
  if (edits.length === 0) throw new EditError('The proposal contains no edits.');
  const changes = new Map<string, FileChange>();
  for (const edit of edits) {
    if (edit.find === '') throw new EditError(`An edit to ${edit.file} has nothing to find.`);
    if (edit.find === edit.replace) throw new EditError(`An edit to ${edit.file} changes nothing.`);
    const existing = changes.get(edit.file);
    const current = existing?.after ?? repo.read(edit.file);
    const occurrences = countOccurrences(current, edit.find);
    let after: string;
    if (occurrences === 1) {
      after = current.replace(edit.find, () => edit.replace);
    } else {
      const loose = occurrences === 0 ? matchesIgnoringIndent(current, edit.find) : [];
      if (loose.length !== 1) {
        throw new EditError(
          `The text to replace occurs ${occurrences} times in ${edit.file}` +
            (occurrences === 0 && loose.length > 1 ? ` (${loose.length} times when indentation is ignored)` : '') +
            '; it has to occur exactly once.',
        );
      }
      const match = loose[0]!;
      const replacement = reindent(edit.replace, indentOf(edit.find), match.indent);
      after = current.slice(0, match.start) + replacement + current.slice(match.end);
    }
    changes.set(edit.file, { file: edit.file, before: existing?.before ?? current, after });
  }
  return [...changes.values()];
}
