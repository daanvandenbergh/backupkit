import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Logger } from "../../shared/logger.js";
import { RestoreNotes } from "../internal/restore-notes.js";

/** The pid namespace this process is in, or null on a machine that has none. */
const here = vi.hoisted(() => ({ namespace: null as string | null }));
vi.mock("node:fs/promises", async (original) => {
    const real = await original<typeof import("node:fs/promises")>();
    const readlink = async (): Promise<string> => {
        if (here.namespace === null) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return here.namespace;
    };
    return { ...real, readlink };
});

/** What is said of a restore that certainly runs, and of one that may. */
const [NOW, MAYBE] = ["it is being restored right now", "it is being restored, or was in the last week"];
const SNAP = "2026-08-01T000000Z";
const OTHER = "2026-08-02T000000Z";

describe("RestoreNotes", () => {
    let root = "";
    let dir = "";
    let lines: string[] = [];
    let log: Logger;
    let notes: RestoreNotes;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-restores-"));
        dir = join(root, "state");
        await mkdir(dir);
        lines = [];
        const sink = { write: (chunk: string) => void lines.push(chunk) };
        log = new Logger({ level: "info", stdout: sink, stderr: sink });
        notes = new RestoreNotes(dir);
    });

    afterEach(async () => {
        here.namespace = null;
        await chmod(dir, 0o700).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
    });

    /** Leave a note as another process would. */
    async function plant(note: unknown, name = "restore-x.json"): Promise<void> {
        await writeFile(join(dir, name), typeof note === "string" ? note : JSON.stringify(note));
    }

    it("knows what is being read, by target and snapshot, for as long as it is", async () => {
        const seen = await notes.during("web", SNAP, log, async () => [
            await notes.reading("web", SNAP),
            await notes.reading("web", OTHER),
            await notes.reading("db", SNAP),
        ]);
        expect(seen).toEqual([NOW, null, null]);
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toEqual([]);
        expect(lines).toEqual([]);
    });

    it("two restores of one snapshot: it stays protected until the last one is done", async () => {
        await notes.during("web", SNAP, log, async () => {
            await notes.during("web", SNAP, log, async () => undefined);
            expect(await notes.reading("web", SNAP)).toBe(NOW);
        });
        expect(await notes.reading("web", SNAP)).toBeNull();
    });

    it("a restore that fails leaves no note, and its error comes through", async () => {
        await expect(
            notes.during("web", SNAP, log, async () => {
                throw new Error("disk full");
            }),
        ).rejects.toThrow("disk full");
        expect(await readdir(dir)).toEqual([]);
    });

    it("forgets a restore that was killed: its pid is gone, or belongs to another program by now", async () => {
        // Above every platform's highest pid.
        await plant({ target: "web", snapshot: SNAP, pid: 2 ** 30, pidStartTime: "x" }, "restore-dead.json");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: "Thu Jan  1 00:00:00 1970" }, "restore-recycled.json");
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toEqual([]);
    });

    // The pid of a restore in one container is dead in the next one, whose backup
    // then deleted the snapshot that was being restored.
    it("a restore in another container is running for as long as a week, whatever its pid says here", async () => {
        const file = join(dir, "restore-x.json");
        await plant({ target: "web", snapshot: SNAP, pid: 2 ** 30, pidStartTime: "x", pidNamespace: "pid:[1]" });
        const day = 24 * 60 * 60_000;
        for (const [namespace, days] of [["pid:[2]", 0], [null, 0], ["pid:[2]", 6.9]] as const) {
            here.namespace = namespace;
            await utimes(file, new Date(), new Date(Date.now() - days * day));
            expect(await notes.reading("web", SNAP)).toBe(MAYBE);
            expect(await notes.reading("web", OTHER)).toBeNull();
            // Another one that certainly runs is said first.
            expect(await notes.during("web", SNAP, log, () => notes.reading("web", SNAP))).toBe(NOW);
        }
        await utimes(file, new Date(), new Date(Date.now() - 7.1 * day));
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toEqual([]);
        // In its own container the pid does say something.
        here.namespace = "pid:[1]";
        await plant({ target: "web", snapshot: SNAP, pid: 2 ** 30, pidStartTime: "x", pidNamespace: "pid:[1]" });
        expect(await notes.reading("web", SNAP)).toBeNull();
    });

    // Its pid can be that of any program after a restart, and the snapshot was protected for good.
    it("a restore whose start time is not known is running for a week, unless its pid is gone", async () => {
        const file = join(dir, "restore-x.json");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: null });
        expect(await notes.reading("web", SNAP)).toBe(MAYBE);
        await utimes(file, new Date(), new Date(Date.now() - 7.1 * 24 * 60 * 60_000));
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toEqual([]);
        await plant({ target: "web", snapshot: SNAP, pid: 2 ** 30, pidStartTime: null });
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toEqual([]);
    });

    it("skips what is not a note, and does not delete it", async () => {
        await plant("{ half a no");
        await plant("null", "restore-null.json");
        await plant({ target: "web", snapshot: SNAP, pid: "1" }, "restore-pid.json");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: null }, "restore-other.txt");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: null }, "other.json");
        expect(await notes.reading("web", SNAP)).toBeNull();
        expect(await readdir(dir)).toHaveLength(5);
    });

    // Getting the data back matters more than the note.
    it.skipIf(process.getuid?.() === 0)("a note that cannot be written is a warning, and the restore goes on", async () => {
        await chmod(dir, 0o500);
        expect(await notes.during("web", SNAP, log, async () => "restored")).toBe("restored");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`may prune ${SNAP}`);
    });

    // A restore with sudo, for a user whose own backups prune.
    it("a note can be read by the owner of the state directory, whatever the umask is", async () => {
        const umask = process.umask(0o077);
        try {
            await notes.during("web", SNAP, log, async () => {
                const [name] = await readdir(dir);
                expect(name).toMatch(/^restore-.*\.json$/);
                expect((await stat(join(dir, name))).mode & 0o777).toBe(0o644);
            });
        } finally {
            process.umask(umask);
        }
    });

    // Not "nothing is being restored": the caller must not prune on a guess.
    describe.skipIf(process.getuid?.() === 0)("notes that cannot be read are an error", () => {
        it("the state directory", async () => {
            await chmod(dir, 0o000);
            await expect(notes.reading("web", SNAP)).rejects.toThrow(/EACCES/);
        });

        it("one note", async () => {
            await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: null });
            await chmod(join(dir, "restore-x.json"), 0o000);
            await expect(notes.reading("web", SNAP)).rejects.toThrow(/EACCES/);
        });
    });

    it("no state directory: nothing is being restored", async () => {
        await rm(dir, { recursive: true });
        expect(await notes.reading("web", SNAP)).toBeNull();
    });
});
