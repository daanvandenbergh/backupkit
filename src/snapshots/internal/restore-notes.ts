/**
 * Notes about restores that are running, so that pruning leaves alone what they
 * are reading. A restore cannot take the archive's lock: it has to work while a
 * backup runs, and on a server where it may read but not write. So it says what
 * it is doing in the state directory instead, for as long as it runs.
 */

import { randomUUID } from "node:crypto";
import { open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { describeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { isElsewhere, isPidAlive, isPidRecycled, startTime, type StartTime } from "./lock.js";

/** What a note is called. Next to `locks/` and `runs/`, not in a folder of its own: see `during`. */
const NOTE_NAME = /^restore-.*\.json$/;

/**
 * How long a restore in another container counts as running. Nobody here can see
 * whether it still is, and it does not refresh its note. Too long costs the space
 * of one old snapshot for a week, too short the files that are being restored.
 */
const ELSEWHERE_MS = 7 * 24 * 60 * 60_000;

/** One running restore, as written to disk. */
interface RestoreNote extends StartTime {
    /** Name of the target it restores from. */
    target: string;
    /** The snapshot it reads. */
    snapshot: string;
    /** Pid of the restoring process. */
    pid: number;
}

/** The note in `text`, or null when there is none in it. */
function parseNote(text: string): RestoreNote | null {
    try {
        const note = JSON.parse(text) as RestoreNote | null;
        return Number.isInteger(note?.pid) ? note : null;
    } catch {
        return null;
    }
}

/**
 * The restores that are running with one state directory.
 *
 * ponytail: a restore on another host, or by a user with another state
 * directory, is not seen, and its snapshot can still be pruned. Covering those
 * needs a note in the archive itself, which such a restore may not write.
 */
export class RestoreNotes {
    /** The state directory. Holds one file per running restore. */
    private readonly dir: string;

    /** Keep the notes in the state directory `dir`, which has to exist. */
    constructor(dir: string) {
        this.dir = dir;
    }

    /**
     * Run `restore` while a note says that `snapshot` of `target` is being read.
     * A note that cannot be written is a warning: getting the data back matters
     * more than the small chance that a backup prunes it meanwhile.
     *
     * A restore is often run with sudo, to get the owners back, while the
     * backups run as the user whose state directory this is. So that user must
     * be able to read the note, and to delete it when the restore was killed:
     * a folder made by root stopped every prune for good. Nobody else gets at
     * it, the state directory is private.
     */
    async during<T>(target: string, snapshot: string, log: Logger, restore: () => Promise<T>): Promise<T> {
        const file = join(this.dir, `restore-${randomUUID()}.json`);
        const note: RestoreNote = { target, snapshot, pid: process.pid, ...(await startTime(process.pid)) };
        try {
            // tmp + rename: half a note would read as none.
            const handle = await open(`${file}.tmp`, "wx");
            try {
                // Whatever the umask of the one who restores is.
                await handle.chmod(0o644);
                await handle.writeFile(JSON.stringify(note));
            } finally {
                await handle.close();
            }
            await rename(`${file}.tmp`, file);
        } catch (error) {
            log.warn(`could not note that this restore is running, so a backup that runs meanwhile may prune ${snapshot}`, {
                error: describeError(error),
            });
        }
        try {
            return await restore();
        } finally {
            await rm(file, { force: true }).catch(() => undefined);
        }
    }

    /**
     * What to say of a restore that reads `snapshot` of `target`, or null when none does.
     * Notes of processes that are gone are deleted. One that cannot be read is
     * an error, not a no: the caller must not prune on a guess. The pid of one in
     * another container (`isElsewhere`) says nothing here, nor does one that is alive
     * when `ps` did not say when it started, so those notes count for a week.
     */
    async reading(target: string, snapshot: string): Promise<string | null> {
        /** `fallback` when the file or directory is not there (any more). */
        const unlessGone = <T>(fallback: T) => (error: NodeJS.ErrnoException): T => {
            if (error.code === "ENOENT") {
                return fallback;
            }
            throw error;
        };
        const names = await readdir(this.dir).catch(unlessGone<string[]>([]));
        let found: string | null = null;
        for (const name of names.filter((entry) => NOTE_NAME.test(entry))) {
            const file = join(this.dir, name);
            const note = parseNote(await readFile(file, "utf8").catch(unlessGone("")));
            if (note === null) {
                continue;
            }
            const alive = isPidAlive(note.pid);
            const unsure = (await isElsewhere(note)) || (alive && !note.pidStartTime);
            const over = unsure
                ? Date.now() - (await stat(file).then(({ mtimeMs }) => mtimeMs, unlessGone(0))) > ELSEWHERE_MS
                : !alive || (await isPidRecycled(note.pid, note));
            if (over) {
                await rm(file, { force: true }).catch(() => undefined);
            } else if (note.target === target && note.snapshot === snapshot) {
                found = unsure ? (found ?? "it is being restored, or was in the last week") : "it is being restored right now";
            }
        }
        return found;
    }
}
