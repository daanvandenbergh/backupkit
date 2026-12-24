/**
 * The lock directory of an archive server, in memory: just enough of `mkdir`,
 * `find`, `ls` and `rm -rf` for `RemoteSnapshotStore` to take, read, take over
 * and release a lock that really changes state. A fake that answers from a
 * script cannot show who wins a race.
 */

import type { ExecResult } from "../../exec/exec.js";

/** The lock directory of one archive root. */
export class LockWorld {
    /** Entries of the lock directory, or null when there is no lock. */
    markers: Set<string> | null;

    /** Absolute path of the lock directory. */
    private readonly lock: string;

    /** Start with a lock holding `markers`, or without a lock. */
    constructor(root: string, markers: string[] | null) {
        this.lock = `${root}/.backupkit.lock`;
        this.markers = markers === null ? null : new Set(markers);
    }

    /** Run one command the way the server would. */
    run(argv: readonly string[]): Partial<ExecResult> {
        const path = argv.at(argv[0] === "find" ? 1 : -1) as string;
        const failed = { exitCode: 1, stderr: `${argv[0]}: ${path}: refused` };
        if (!path.startsWith(this.lock)) {
            return {};
        }
        const marker = path === this.lock ? null : path.slice(this.lock.length + 1);
        switch (argv[0]) {
            case "mkdir":
                if (marker === null) {
                    if (this.markers !== null) {
                        return failed;
                    }
                    this.markers = new Set();
                    return {};
                }
                if (argv[1] === "-p") {
                    this.markers ??= new Set();
                } else if (this.markers === null || this.markers.has(marker)) {
                    return failed;
                }
                this.markers.add(marker);
                return {};
            case "find":
                return this.markers === null
                    ? failed
                    : { stdout: [...this.markers].map((name) => `${this.lock}/${name}\0`).join("") };
            case "ls":
                return this.markers === null ? failed : { stdout: [...this.markers].map((name) => `${name}\n`).join("") };
            default:
                this.markers = null;
                return {};
        }
    }
}
