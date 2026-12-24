import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Logger } from "../../shared/logger.js";
import { RestoreNotes } from "../internal/restore-notes.js";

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
        dir = join(root, "restores");
        lines = [];
        const sink = { write: (chunk: string) => void lines.push(chunk) };
        log = new Logger({ level: "info", stdout: sink, stderr: sink });
        notes = new RestoreNotes(dir);
    });

    afterEach(async () => {
        await chmod(root, 0o700);
        await rm(root, { recursive: true, force: true });
    });

    /** Leave a note as another process would. */
    async function plant(note: unknown, name = "x.json"): Promise<void> {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, name), typeof note === "string" ? note : JSON.stringify(note));
    }

    it("knows what is being read, by target and snapshot, for as long as it is", async () => {
        const seen = await notes.during("web", SNAP, log, async () => [
            await notes.reading("web", SNAP),
            await notes.reading("web", OTHER),
            await notes.reading("db", SNAP),
        ]);
        expect(seen).toEqual([true, false, false]);
        expect(await notes.reading("web", SNAP)).toBe(false);
        expect(await readdir(dir)).toEqual([]);
        expect(lines).toEqual([]);
    });

    it("two restores of one snapshot: it stays protected until the last one is done", async () => {
        await notes.during("web", SNAP, log, async () => {
            await notes.during("web", SNAP, log, async () => undefined);
            expect(await notes.reading("web", SNAP)).toBe(true);
        });
        expect(await notes.reading("web", SNAP)).toBe(false);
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
        await plant({ target: "web", snapshot: SNAP, pid: 2 ** 30, pidStartTime: "x" }, "dead.json");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: "Thu Jan  1 00:00:00 1970" }, "recycled.json");
        expect(await notes.reading("web", SNAP)).toBe(false);
        expect(await readdir(dir)).toEqual([]);
    });

    it("skips what is not a note, and does not delete it", async () => {
        await plant("{ half a no");
        await plant("null", "null.json");
        await plant({ target: "web", snapshot: SNAP, pid: "1" }, "pid.json");
        await plant({ target: "web", snapshot: SNAP, pid: process.pid, pidStartTime: null }, "other.txt");
        expect(await notes.reading("web", SNAP)).toBe(false);
        expect(await readdir(dir)).toHaveLength(4);
    });

    // Getting the data back matters more than the note.
    it.skipIf(process.getuid?.() === 0)("a note that cannot be written is a warning, and the restore goes on", async () => {
        await chmod(root, 0o500);
        expect(await notes.during("web", SNAP, log, async () => "restored")).toBe("restored");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`may prune ${SNAP}`);
    });

    // Not "nothing is being restored": the caller must not prune on a guess.
    it.skipIf(process.getuid?.() === 0)("notes that cannot be read are an error", async () => {
        await mkdir(dir, { mode: 0o000 });
        await expect(notes.reading("web", SNAP)).rejects.toThrow(/EACCES/);
        await chmod(dir, 0o700);
    });
});
