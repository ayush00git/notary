// Applies the agent's proposed edits to file contents, strictly.
//
// The model proposes each change as "replace this exact text with that text".
// An edit is only accepted when the text to find occurs exactly once, so a
// vague or mistaken proposal fails loudly instead of changing the wrong place.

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
    if (occurrences !== 1) {
      throw new EditError(
        `The text to replace occurs ${occurrences} times in ${edit.file}; it has to occur exactly once.`,
      );
    }
    const after = current.replace(edit.find, () => edit.replace);
    changes.set(edit.file, { file: edit.file, before: existing?.before ?? current, after });
  }
  return [...changes.values()];
}
