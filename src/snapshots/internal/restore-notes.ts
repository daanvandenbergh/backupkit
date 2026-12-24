/**
 * Notes about restores that are running, so that pruning leaves alone what they
 * are reading. A restore cannot take the archive's lock: it has to work while a
 * backup runs, and on a server where it may read but not write. So it says what
 * it is doing in the state directory instead, for as long as it runs.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describeError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { isPidAlive, isPidRecycled, pidStartTime } from "./lock.js";

/** One running restore, as written to disk. */
interface RestoreNote {
    /** Name of the target it restores from. */
    target: string;
    /** The snapshot it reads. */
    snapshot: string;
    /** Pid of the restoring process. */
    pid: number;
    /** OS-reported start time of that pid, for recycled-pid detection; null when undeterminable. */
    pidStartTime: string | null;
}

/**
 * The restores that are running with one state directory.
 *
 * ponytail: a restore on another host, or by a user with another state
 * directory, is not seen, and its snapshot can still be pruned. Covering those
 * needs a note in the archive itself, which such a restore may not write.
 */
export class RestoreNotes {
    /** Directory that holds one file per running restore. */
    private readonly dir: string;

    /** Keep the notes in `dir`, which is created when the first one is written. */
    constructor(dir: string) {
        this.dir = dir;
    }

    /**
     * Run `restore` while a note says that `snapshot` of `target` is being read.
     * A note that cannot be written is a warning: getting the data back matters
     * more than the small chance that a backup prunes it meanwhile.
     */
    async during<T>(target: string, snapshot: string, log: Logger, restore: () => Promise<T>): Promise<T> {
        const file = join(this.dir, `${randomUUID()}.json`);
        const note: RestoreNote = { target, snapshot, pid: process.pid, pidStartTime: await pidStartTime(process.pid) };
        try {
            await mkdir(this.dir, { recursive: true, mode: 0o700 });
            // tmp + rename: half a note would read as none.
            await writeFile(`${file}.tmp`, JSON.stringify(note), { mode: 0o600 });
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

    /** Whether a restore that is still running reads `snapshot` of `target`. Notes of processes that are gone are deleted. */
    async reading(target: string, snapshot: string): Promise<boolean> {
        const names = await readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") {
                return [];
            }
            throw error;
        });
        let found = false;
        for (const name of names.filter((entry) => entry.endsWith(".json"))) {
            const file = join(this.dir, name);
            const note = await readFile(file, "utf8")
                .then((text) => JSON.parse(text) as RestoreNote)
                .catch(() => null);
            if (note === null || !Number.isInteger(note.pid)) {
                continue;
            }
            if (!isPidAlive(note.pid) || (await isPidRecycled(note.pid, note.pidStartTime))) {
                await rm(file, { force: true }).catch(() => undefined);
            } else if (note.target === target && note.snapshot === snapshot) {
                found = true;
            }
        }
        return found;
    }
}
