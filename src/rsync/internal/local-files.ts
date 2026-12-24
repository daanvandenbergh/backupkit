/**
 * What this module does on the local disk itself, next to the rsync it spawns:
 * hand rsync the list of paths a run leaves out, and find out whether the disk
 * the copy went to has silently merged names.
 */

import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * An rsync exclude pattern matching exactly one path under the transfer root.
 * rsync reads a backslash as an escape only in a pattern that has a wildcard.
 */
function excludeExactly(path: string): string {
    return `/${/[*?[]/.test(path) ? path.replace(/[\\*?[]/g, "\\$&") : path}`;
}

/**
 * Run `fn` with a private file that excludes exactly `paths` - byte strings
 * relative to the source, as `classify.ts` returns them - for
 * `TransferSpec.excludeFile`, or with undefined when there are none. The file
 * is gone afterwards.
 *
 * A file, not arguments: a source with thousands of unreadable files made the
 * repeated pass fail with E2BIG before rsync even started, on every run.
 */
export async function withExcludeFile<T>(paths: Iterable<string>, fn: (file?: string) => Promise<T>): Promise<T> {
    const patterns = [...paths].map(excludeExactly);
    if (patterns.length === 0) {
        return fn();
    }
    const dir = await mkdtemp(join(tmpdir(), "backupkit-"));
    try {
        const file = join(dir, "left-out");
        await writeFile(file, patterns.join("\0"), { encoding: "latin1", mode: 0o600 });
        return await fn(file);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/**
 * Whether the disk under `dir` treats `README` and `readme` as one name, tried
 * on an entry that is already there. True as well when no entry has a letter to
 * try it with: the caller then counts for nothing, which only costs time.
 */
async function ignoresCase(dir: string): Promise<boolean> {
    const name = (await readdir(dir)).find((entry) => /[a-z]/i.test(entry));
    if (name === undefined) {
        return true;
    }
    const flipped = name.replace(/[a-z]/gi, (letter) => (letter < "a" ? letter.toLowerCase() : letter.toUpperCase()));
    const [one, other] = await Promise.all([name, flipped].map((entry) => lstat(join(dir, entry)).catch(() => null)));
    return one !== null && other !== null && one.ino === other.ino && one.dev === other.dev;
}

/** How many files, directories and symlinks there are at and below `dir`, itself included. */
async function countEntries(dir: string): Promise<number> {
    let count = 1;
    const todo = [dir];
    for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
        for (const entry of await readdir(next, { withFileTypes: true })) {
            count += 1;
            if (entry.isDirectory()) {
                todo.push(join(next, entry.name));
            }
        }
    }
    return count;
}

/**
 * How many of the `expected` entries a finished transfer put in `dir` are not
 * there because the disk gave two of them the same name, 0 when none are.
 *
 * On a disk that ignores case - every ordinary Mac volume, exFAT, most SMB
 * shares - `README` and `readme` from a Linux source land in one file: rsync
 * writes one over the other and exits 0, and the snapshot called itself
 * complete with a file missing and another holding the wrong content. rsync
 * never notices, but its own file count and the disk disagree.
 *
 * ponytail: says how many, not which - that takes the source's full file list.
 * The docs have the one-line command that lists them.
 */
export async function mergedNames(dir: string, expected: number): Promise<number> {
    try {
        return (await ignoresCase(dir)) ? Math.max(0, expected - (await countEntries(dir))) : 0;
    } catch {
        // A directory in the copy that this user may not list: no count, no claim.
        return 0;
    }
}
