import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SnapshotStoreError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { LocalSnapshotStore } from "../internal/local-store.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, rm: vi.fn(real.rm), statfs: vi.fn(real.statfs), unlink: vi.fn(real.unlink) };
});

/** Make every delete fail while `fn` runs, as for a folder that belongs to somebody else. */
async function undeletable(fn: () => Promise<void>): Promise<void> {
    const real = vi.mocked(rm).getMockImplementation() as typeof rm;
    vi.mocked(rm).mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    try {
        await fn();
    } finally {
        vi.mocked(rm).mockImplementation(real);
    }
}

/** Silent logger for the suites. */
const log = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

/** Three chronologically ordered snapshot names. */
const OLD = "2026-08-08T010000Z";
const MID = "2026-08-09T020000Z";
const NEW = "2026-08-10T031502Z";

describe("LocalSnapshotStore", () => {
    let tmp: string;
    let root: string;
    let store: LocalSnapshotStore;

    beforeEach(async () => {
        tmp = await mkdtemp(join(tmpdir(), "backupkit-local-"));
        root = join(tmp, "web");
        store = new LocalSnapshotStore(root, log);
    });

    afterEach(async () => {
        await rm(tmp, { recursive: true, force: true });
    });

    /** Create a snapshot directory (with one marker file) under the root. */
    async function makeDir(name: string): Promise<void> {
        await mkdir(join(root, name), { recursive: true });
        await writeFile(join(root, name, "file.txt"), `content of ${name}`);
    }

    describe("listComplete", () => {
        it("returns [] when the root does not exist yet", async () => {
            await expect(store.listComplete()).resolves.toEqual([]);
        });

        it("lists complete names lexically ascending regardless of creation order", async () => {
            await makeDir(NEW);
            await makeDir(OLD);
            await makeDir(MID);
            await expect(store.listComplete()).resolves.toEqual([OLD, MID, NEW]);
        });

        it("never lists a .partial as complete, and ignores .deleting and non-regex names", async () => {
            await makeDir(OLD);
            await makeDir(`${NEW}.partial`);
            await makeDir(`${MID}.deleting`);
            await makeDir("legacy-1700000000");
            await makeDir("notes");
            await writeFile(join(root, "stray-file"), "x");
            // Shape matches the regex but is not a real date: ignored too.
            await makeDir("2026-13-40T996161Z");
            await expect(store.listComplete()).resolves.toEqual([OLD]);
        });
    });

    // On a full disk there can be room for a folder, and none for a file.
    it("tryWrite writes a file, and leaves nothing behind", async () => {
        await makeDir(OLD);
        await store.tryWrite();
        expect(await readdir(root)).toEqual([OLD]);
        // What another `check` that was killed has left is no reason to fail.
        await makeDir("1970-01-01T000000Z.deleting");
        await store.tryWrite();
        expect(await readdir(root)).toEqual([OLD]);
        await makeDir("1970-01-01T000000Z.deleting/test");
        await expect(store.tryWrite()).rejects.toThrow(/EISDIR/);
        expect(await readdir(root)).toEqual([OLD]);
    });

    // A second pass over them changed the mode, the owner and the date of the file in every older snapshot too.
    describe("separatePartial", () => {
        /** An unfinished snapshot with a file that `OLD` has as well, one with two names in it, and one of its own. */
        async function unfinished(): Promise<string> {
            const partial = join(root, `${NEW}.partial`);
            await makeDir(`${NEW}.partial`);
            await link(join(root, OLD, "file.txt"), join(partial, "shared.txt"));
            await writeFile(join(partial, "one.txt"), "x");
            await link(join(partial, "one.txt"), join(partial, "two.txt"));
            return partial;
        }

        it("takes out what a finished snapshot has as well, and leaves the rest", async () => {
            await makeDir(OLD);
            const partial = await unfinished();
            await store.separatePartial(NEW);
            // Of a film with two names one was taken out, and it was sent again: twice the space, and on a full disk no backup.
            expect((await readdir(partial)).sort()).toEqual(["file.txt", "one.txt", "two.txt"]);
            expect((await stat(join(partial, "one.txt"))).nlink).toBe(2);
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(1);
        });

        it("takes out every name of a file that a finished one has as well, in whatever folder", async () => {
            await makeDir(OLD);
            const partial = await unfinished();
            await mkdir(join(partial, "in"));
            await link(join(root, OLD, "file.txt"), join(partial, "in", "shared.txt"));
            await link(join(root, OLD, "file.txt"), join(root, OLD, "again.txt"));
            await store.separatePartial(NEW);
            expect(await readdir(join(partial, "in"))).toEqual([]);
            expect((await readdir(partial)).sort()).toEqual(["file.txt", "in", "one.txt", "two.txt"]);
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(2);
        });

        it("leaves everything while there is no finished one, and does nothing when there is no such one", async () => {
            await makeDir(`${NEW}.partial`);
            await link(join(root, `${NEW}.partial`, "file.txt"), join(root, `${NEW}.partial`, "again.txt"));
            await store.separatePartial(NEW);
            expect((await readdir(join(root, `${NEW}.partial`))).sort()).toEqual(["again.txt", "file.txt"]);
            await makeDir(OLD);
            await store.separatePartial(MID);
            expect((await readdir(join(root, `${NEW}.partial`))).sort()).toEqual(["again.txt", "file.txt"]);
            await expect(store.separatePartial("../x")).rejects.toThrow();
        });

        it("discards all of it when a file cannot be taken out", async () => {
            await makeDir(OLD);
            await unfinished();
            vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
            await store.separatePartial(NEW);
            expect(await readdir(root)).toEqual([OLD]);
        });
    });

    it("newestPartial and partialBytes: which unfinished one there is, and what deleting it would free", async () => {
        expect(await store.newestPartial()).toBeNull();
        await makeDir(OLD);
        expect(await store.newestPartial()).toBeNull();
        const partial = join(root, `${NEW}.partial`);
        await mkdir(join(partial, "in"), { recursive: true });
        expect([await store.newestPartial(), await store.partialBytes(NEW), await store.partialBytes(MID)]).toEqual([NEW, 0, 0]);
        await writeFile(join(partial, "in", "big"), Buffer.alloc(200_000, 1));
        await link(join(root, OLD, "file.txt"), join(partial, "shared.txt"));
        // On the disk, so in whole blocks. Not what a snapshot has as well.
        const own = (await stat(join(partial, "in", "big"))).blocks * 512;
        expect(own).toBeGreaterThanOrEqual(200_000);
        expect(await store.partialBytes(NEW)).toBe(own);
        // One with two names in the source takes that space once. It counted for nothing, and a first backup was refused for ever.
        await link(join(partial, "in", "big"), join(partial, "big"));
        expect(await store.partialBytes(NEW)).toBe(own);
        // Not when a finished one has it too.
        await link(join(partial, "big"), join(root, OLD, "big"));
        expect(await store.partialBytes(NEW)).toBe(0);
        await expect(store.partialBytes(NEW, AbortSignal.abort())).rejects.toThrow(/abort/i);
        await expect(store.partialBytes("../x")).rejects.toThrow();
        expect((await readdir(root)).sort()).toEqual([OLD, `${NEW}.partial`]);
    });

    describe("claimPartial", () => {
        // Its disk was ejected: a directory made in that place is one on the
        // system disk, and every later run would fill that up instead.
        it("never creates the archive root: not to claim, to lock or to unlock", async () => {
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            await expect(store.withLock(async () => "entered")).rejects.toThrow(`the archive ${root} does not exist - is its disk mounted?`);
            await expect(store.unlock(true)).rejects.toThrow("is its disk mounted?");
            await expect(stat(root)).rejects.toThrow(/ENOENT/);
        });

        it.skipIf(process.getuid?.() === 0)("an archive that is there but closed is not called unmounted", async () => {
            await makeDir(OLD);
            await chmod(tmp, 0o000);
            try {
                await expect(store.withLock(async () => undefined)).rejects.toThrow(/cannot open the archive .*EACCES/);
            } finally {
                await chmod(tmp, 0o700);
            }
        });

        it("renames the single existing partial to <newName>.partial and keeps its contents", async () => {
            await makeDir(`${OLD}.partial`);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            const entries = await readdir(root);
            expect(entries.sort()).toEqual([`${NEW}.partial`]);
            expect((await stat(join(root, `${NEW}.partial`, "file.txt"))).isFile()).toBe(true);
        });

        it("is a no-op rename when the partial already carries the new name", async () => {
            await makeDir(`${NEW}.partial`);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect((await readdir(root)).sort()).toEqual([`${NEW}.partial`]);
        });

        it("keeps only the newest of several partials and deletes the others", async () => {
            await makeDir(`${OLD}.partial`);
            await makeDir(`${MID}.partial`);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            const entries = await readdir(root);
            expect(entries.sort()).toEqual([`${NEW}.partial`]);
            // The survivor is the renamed MID partial, not the deleted OLD one.
            expect((await stat(join(root, `${NEW}.partial`, "file.txt"))).isFile()).toBe(true);
        });

        it("sweeps .deleting crash artifacts", async () => {
            await makeDir(`${OLD}.deleting`);
            await makeDir(MID);
            await store.claimPartial(NEW);
            expect((await readdir(root)).sort()).toEqual([MID]);
        });

        // Minutes with a million files in it, and Ctrl-C had to wait for all of them.
        it("a stop ends the work on an unfinished one, and what is in it stays", async () => {
            await makeDir(`${MID}.partial`);
            await makeDir(OLD);
            await link(join(root, OLD, "file.txt"), join(root, `${MID}.partial`, "shared.txt"));
            await expect(store.claimPartial(NEW, AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
            const [left] = (await readdir(root)).filter((name) => name.endsWith(".partial"));
            expect((await readdir(join(root, left))).sort()).toEqual(["file.txt", "shared.txt"]);
        });

        it("a leftover that cannot be deleted does not stop the run", async () => {
            await makeDir(`${OLD}.deleting`);
            await undeletable(() => expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false }));
            expect(await readdir(root)).toEqual([`${OLD}.deleting`]);
        });

        it("discardPartial deletes exactly this run's partial, and only for a real snapshot name", async () => {
            await makeDir(`${NEW}.partial`);
            await makeDir(MID);
            await store.discardPartial(NEW);
            expect(await readdir(root)).toEqual([MID]);
            await expect(store.discardPartial("../evil")).rejects.toBeInstanceOf(SnapshotStoreError);
        });

        it("discardPartial gets a partial it cannot delete out of the way", async () => {
            await makeDir(`${NEW}.partial`);
            await undeletable(async () => {
                await store.discardPartial(NEW);
                expect(await readdir(root)).toEqual([`${NEW}.deleting`]);
                await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            });
        });

        it("never touches names failing the snapshot regex family", async () => {
            await makeDir("legacy-1700000000");
            await makeDir("junk.partial");
            await makeDir("junk.deleting");
            await makeDir(".hidden");
            await store.claimPartial(NEW);
            expect((await readdir(root)).sort()).toEqual([".hidden", "junk.deleting", "junk.partial", "legacy-1700000000"]);
        });

        // A backupkit that was killed while it asked the disk for the time left its
        // folder in the archive, and nothing ever deleted one.
        it("sweeps the empty folders of a lock that was looked at a day ago, and nothing else", async () => {
            const day = 24 * 60 * 60_000;
            /** Make a folder that is `days` old, or a file in it as well. */
            const plant = async (name: string, days: number, filled = false): Promise<string> => {
                const at = new Date(Date.now() - days * day);
                await mkdir(join(root, name), { recursive: true });
                if (filled) {
                    await writeFile(join(root, name, "file"), "data");
                }
                await utimes(join(root, name), at, at);
                return name;
            };
            await plant(`.backupkit.lock.${randomUUID()}`, 1.1);
            const kept = [
                await plant(`.backupkit.lock.${randomUUID()}`, 0.9),
                await plant(`.backupkit.lock.${randomUUID()}`, -2),
                await plant(`.backupkit.lock.${randomUUID()}`, 30, true),
                await plant(".backupkit.lock.old", 30),
                await plant(`my.backupkit.lock.${randomUUID()}`, 30),
                await plant(`.backupkit.lock.${randomUUID()}.bak`, 30),
                await plant(".backupkit.lock", 30),
            ];
            await store.claimPartial(NEW);
            expect((await readdir(root)).sort()).toEqual(kept.sort());
        });

        it("rejects an invalid new name", async () => {
            await expect(store.claimPartial("../evil")).rejects.toBeInstanceOf(SnapshotStoreError);
        });

        // Regression: `--link-dest` hardlinks unchanged files into the previous
        // snapshot, so resuming into a surviving partial lets rsync's
        // attribute-only update path (same size and mtime, different mode or
        // uid) chmod/chown THROUGH the link and mutate an already-promoted -
        // immutable - snapshot. Verified with the real argv: the promoted
        // snapshot's mode went from -rw-r--r-- to -rw-rw-rw-.
        //
        // Discarded as a whole, a source with more new files than one run can
        // copy never got another backup: every run began again.
        it("takes what a promoted snapshot has as well out of a partial, at any depth, and resumes the rest", async () => {
            await makeDir(OLD);
            await makeDir(`${MID}.partial`);
            const deep = join(root, `${MID}.partial`, "a", "b");
            await mkdir(deep, { recursive: true });
            await link(join(root, OLD, "file.txt"), join(root, `${MID}.partial`, "linked.txt"));
            await link(join(root, OLD, "file.txt"), join(deep, "linked.txt"));
            await writeFile(join(deep, "copied.txt"), "copied");
            await symlink("/nowhere", join(deep, "symlink"));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect((await readdir(root)).sort()).toEqual([OLD, `${NEW}.partial`]);
            expect((await readdir(join(root, `${NEW}.partial`))).sort()).toEqual(["a", "file.txt"]);
            expect((await readdir(join(root, `${NEW}.partial`, "a", "b"))).sort()).toEqual(["copied.txt", "symlink"]);
            expect(await readFile(join(root, `${NEW}.partial`, "a", "b", "copied.txt"), "utf8")).toBe("copied");
            // The promoted snapshot it linked into is as it was.
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(1);
        });

        it.skipIf(process.getuid?.() === 0)("also in a folder that its owner may not write into, or not even open", async () => {
            await makeDir(OLD);
            for (const [name, mode] of [["readonly", 0o555], ["closed", 0o000], ["listed", 0o600]] as const) {
                const dir = join(root, `${MID}.partial`, name);
                await mkdir(dir, { recursive: true });
                await link(join(root, OLD, "file.txt"), join(dir, "linked.txt"));
                await writeFile(join(dir, "copied.txt"), "copied");
                await chmod(dir, mode);
            }
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            for (const name of ["readonly", "closed", "listed"]) {
                expect(await readdir(join(root, `${NEW}.partial`, name))).toEqual(["copied.txt"]);
            }
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(1);
        });

        // From an old file server: read as text such a name is another one, there was "no such file", and all of it was thrown away.
        it("also with a name that is not UTF-8, and one that is can be told from it", async (ctx) => {
            await makeDir(OLD);
            await makeDir(`${MID}.partial`);
            /** `name` as latin1, in the folder `d\xe9` of `dir`. */
            const odd = (dir: string, name: string): Buffer => Buffer.concat([Buffer.from(`${join(root, dir)}/`), Buffer.from(name, "latin1")]);
            const made = await mkdir(odd(`${MID}.partial`, "d\xe9")).then(() => true, () => false);
            // APFS and HFS+ take no such name.
            ctx.skip(!made);
            await link(join(root, OLD, "file.txt"), odd(`${MID}.partial`, "d\xe9/M\xfcller.doc"));
            await writeFile(odd(`${MID}.partial`, "d\xe9/new \xfc"), "copied");
            const bytes = await store.partialBytes(MID);
            expect(bytes).toBeGreaterThan(0);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect((await readdir(odd(`${NEW}.partial`, "d\xe9"), { encoding: "latin1" }))).toEqual(["new \xfc"]);
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(1);
            // Deleting it works as well, also when Node cannot delete such a name at the first try, as before version 24.
            vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" }));
            await store.discardPartial(NEW);
            expect(await readdir(root)).toEqual([OLD]);
        });

        // Unknown is not the same as safe.
        it("discards the partial when a file that a snapshot shares cannot be taken out of it", async () => {
            await makeDir(OLD);
            await makeDir(`${MID}.partial`);
            await link(join(root, OLD, "file.txt"), join(root, `${MID}.partial`, "linked.txt"));
            vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            expect(await readdir(root)).toEqual([OLD]);
            expect((await stat(join(root, OLD, "file.txt"))).nlink).toBe(1);
        });

        // With a million files it takes longer than a service gets to stop.
        it("a stop ends it, and nothing is discarded for that", async () => {
            await makeDir(OLD);
            await makeDir(`${MID}.partial`);
            await expect(store.claimPartial(NEW, AbortSignal.abort())).rejects.toThrow(/abort/i);
            await expect(store.separatePartial(MID, AbortSignal.abort())).rejects.toThrow(/abort/i);
            expect((await readdir(root)).sort()).toEqual([OLD, `${MID}.partial`]);
        });

        it("still resumes a link-free partial (the first-ever transfer, where a resume actually pays)", async () => {
            await makeDir(`${MID}.partial`);
            await mkdir(join(root, `${MID}.partial`, "nested"), { recursive: true });
            await writeFile(join(root, `${MID}.partial`, "nested", "deep.txt"), "x");
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect((await readdir(root)).sort()).toEqual([`${NEW}.partial`]);
        });

        // Regression (CRITICAL): the surviving partial becomes THIS run's rsync
        // destination, and the transfer argv carries `--delete --force`. A
        // `<snap>.partial` SYMLINK planted in the archive root was adopted with
        // resumed:true - the hardlink guard's `readdir` FOLLOWS the link, finds
        // an ordinary tree and waved it through - after which real rsync with
        // the production argv reported "Number of deleted files: 3" against the
        // link's TARGET, outside the archive, and promote renamed the link to
        // the snapshot name so the "snapshot" was a link to data living outside
        // the archive.
        it("discards a partial that is a symlink, and unlinks it without touching the target", async () => {
            const victim = join(tmp, "victim");
            await mkdir(victim, { recursive: true });
            await writeFile(join(victim, "precious.txt"), "do not delete");
            await mkdir(root, { recursive: true });
            await symlink(victim, join(root, `${MID}.partial`));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            // The link is gone from the archive and its target is intact.
            expect(await readdir(root)).toEqual([]);
            expect(await readdir(victim)).toEqual(["precious.txt"]);
        });

        it("discards a symlinked partial even when it is the newest of several", async () => {
            const victim = join(tmp, "victim");
            await mkdir(victim, { recursive: true });
            await writeFile(join(victim, "precious.txt"), "do not delete");
            await makeDir(`${OLD}.partial`);
            await symlink(victim, join(root, `${MID}.partial`));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            expect(await readdir(root)).toEqual([]);
            expect(await readdir(victim)).toEqual(["precious.txt"]);
        });

        // Links inside the source (rsync -H keeps them) are links within the
        // partial. Taken for links into a snapshot, a first backup of such a
        // source started over after every interruption.
        it("resumes a partial with hard links of its own, and keeps one name of each next to a snapshot", async () => {
            await makeDir(`${MID}.partial`);
            await link(join(root, `${MID}.partial`, "file.txt"), join(root, `${MID}.partial`, "same.txt"));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect((await readdir(join(root, `${NEW}.partial`))).sort()).toEqual(["file.txt", "same.txt"]);
            await makeDir(OLD);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            // The source can have taken them apart since: a key that is for its owner alone now was readable for all in that snapshot.
            expect(await readdir(join(root, `${NEW}.partial`))).toHaveLength(1);
        });
    });

    describe("promote", () => {
        it("is a single atomic rename: same inode, contents intact, partial gone", async () => {
            await makeDir(`${NEW}.partial`);
            const before = await stat(join(root, `${NEW}.partial`));
            await store.promote(NEW);
            const after = await stat(join(root, NEW));
            expect(after.ino).toBe(before.ino);
            expect((await stat(join(root, NEW, "file.txt"))).isFile()).toBe(true);
            expect((await readdir(root)).sort()).toEqual([NEW]);
            await expect(store.listComplete()).resolves.toEqual([NEW]);
        });

        it("fails when no partial exists", async () => {
            await mkdir(root, { recursive: true });
            await expect(store.promote(NEW)).rejects.toThrow(/no partial snapshot/);
        });

        it("refuses to promote over an existing complete snapshot", async () => {
            await makeDir(NEW);
            await makeDir(`${NEW}.partial`);
            await expect(store.promote(NEW)).rejects.toThrow(/already exists/);
            // Neither side was touched.
            expect((await readdir(root)).sort()).toEqual([NEW, `${NEW}.partial`]);
        });

        it("rejects an invalid name", async () => {
            await expect(store.promote("not-a-snapshot")).rejects.toBeInstanceOf(SnapshotStoreError);
        });
    });

    describe("remove", () => {
        it("deletes a non-newest snapshot two-phase and leaves no artifact", async () => {
            await makeDir(OLD);
            await makeDir(MID);
            await makeDir(NEW);
            await store.remove(OLD);
            expect((await readdir(root)).sort()).toEqual([MID, NEW]);
        });

        // Half a snapshot under its finished name would be restored as a whole one.
        it("a delete that cannot finish leaves nothing under the snapshot's name", async () => {
            await makeDir(OLD);
            await makeDir(NEW);
            await undeletable(() => expect(store.remove(OLD)).rejects.toThrow("EACCES"));
            expect(await store.listComplete()).toEqual([NEW]);
            expect((await readdir(root)).sort()).toEqual([`${OLD}.deleting`, NEW]);
        });

        // Without root, and on a disk without extended attributes, a Go module
        // cache comes in with its folders read-only. Nothing was ever freed.
        it("deletes read-only folders, also those an older version left behind", async () => {
            for (const name of [OLD, `${MID}.deleting`]) {
                await makeDir(name);
                const inner = join(root, name, "ro", "deep");
                await mkdir(inner, { recursive: true });
                await writeFile(join(inner, "file"), "x");
                await symlink(tmp, join(inner, "out"));
                await chmod(inner, 0o555);
                await chmod(join(root, name, "ro"), 0o555);
            }
            await makeDir(NEW);
            // Shared with a snapshot that stays, so its mode is not ours to change.
            const shared = join(root, NEW, "shared");
            await writeFile(shared, "x");
            await chmod(shared, 0o444);
            await link(shared, join(root, OLD, "shared"));
            await chmod(tmp, 0o755);

            await store.remove(OLD);
            await store.claimPartial("2026-08-11T031502Z");
            expect(await readdir(root)).toEqual([NEW]);
            expect((await stat(shared)).mode & 0o777).toBe(0o444);
            // Never through a link out of the snapshot.
            expect((await stat(tmp)).mode & 0o777).toBe(0o755);
        });

        // macOS on exFAT lists `é` as an `e` and an accent, and says "no such
        // file" to who deletes that. rm then finds the folder not empty.
        it("deletes names that the disk lists in another way than it takes them", async () => {
            const COMPOSED = "caf\u00e9";
            await makeDir(OLD);
            await makeDir(NEW);
            await mkdir(join(root, OLD, COMPOSED.normalize("NFD"), "sub"), { recursive: true });
            await writeFile(join(root, OLD, COMPOSED.normalize("NFD"), "sub", "\u00fc".normalize("NFD")), "x");
            await writeFile(join(root, OLD, COMPOSED.normalize("NFD"), "plain"), "x");
            const real = vi.mocked(rm).getMockImplementation() as typeof rm;
            const tried: string[][] = [];
            vi.mocked(rm).mockImplementation(async (path, options) => {
                const names = await readdir(path as string, { recursive: true });
                tried.push(names.sort());
                if (names.some((name) => name !== name.normalize("NFC"))) {
                    throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
                }
                return real(path, options);
            });
            try {
                await store.remove(OLD);
            } finally {
                vi.mocked(rm).mockImplementation(real);
            }
            expect(await readdir(root)).toEqual([NEW]);
            expect(tried).toHaveLength(2);
            // Only the names that need it, at every level.
            expect(tried[1]).toEqual([".deleting-1", ".deleting-1/plain", ".deleting-1/sub", ".deleting-1/sub/.deleting-2", "file.txt"]);
        });

        // rsync wrote it from inside the folder. Every run was a warning, and the disk filled up.
        it("deletes what lies too deep for its whole path to be used", async () => {
            await makeDir(NEW);
            const names = ["a", "b", "c", "d"].map((letter) => letter.repeat(200));
            for (const half of ["upper", "lower"]) {
                await mkdir(join(tmp, half, ...names), { recursive: true });
                await writeFile(join(tmp, half, ...names, "file"), "x");
            }
            await makeDir(OLD);
            // Put together with moves, because no call can make it at once.
            await rename(join(tmp, "lower"), join(tmp, "upper", ...names, "lower"));
            // Read-only as well, from the bottom of what can be reached: such a folder cannot be moved as it is.
            const parts = [...names, "lower"];
            for (let depth = parts.length; depth > 0; depth -= 1) {
                await chmod(join(tmp, "upper", ...parts.slice(0, depth)), 0o555);
            }
            await rename(join(tmp, "upper"), join(root, OLD, "upper"));
            await store.remove(OLD);
            expect(await readdir(root)).toEqual([NEW]);
        });

        // The whole unfinished snapshot went, before every pass: over a link that drops no run ever came further.
        it("an unfinished snapshot with such a path in it loses that folder, and nothing else", async () => {
            const names = ["a", "b", "c", "d"].map((letter) => letter.repeat(200));
            for (const half of ["upper", "lower"]) {
                await mkdir(join(tmp, half, ...names), { recursive: true });
                await writeFile(join(tmp, half, ...names, "file"), "x");
            }
            await makeDir(OLD);
            await writeFile(join(root, OLD, "same"), "same");
            await rename(join(tmp, "lower"), join(tmp, "upper", ...names, "lower"));
            await makeDir(`${MID}.partial`);
            const partial = join(root, `${MID}.partial`);
            await rename(join(tmp, "upper"), join(partial, "upper"));
            await writeFile(join(partial, "big"), "half of it");
            await link(join(root, OLD, "same"), join(partial, "same"));
            expect(await store.claimPartial(MID)).toEqual({ resumed: true });
            expect((await readdir(partial)).filter((name) => name !== "upper")).toEqual(["big", "file.txt"]);
            expect(await readFile(join(root, OLD, "same"), "utf8")).toBe("same");
            await store.separatePartial(MID);
            expect(await readdir(partial)).toContain("big");
        });

        /** Such a path in the unfinished snapshot of MID, which is made, and next to every folder on it a further name of the file `same` of OLD. */
        async function tooDeep(): Promise<string> {
            const names = ["a", "b", "c", "d"].map((letter) => letter.repeat(200));
            for (const half of ["upper", "lower"]) {
                await mkdir(join(tmp, half, ...names), { recursive: true });
            }
            await writeFile(join(tmp, "lower", ...names, "file"), "x");
            await makeDir(OLD);
            await writeFile(join(root, OLD, "same"), "same");
            for (let depth = 0; depth <= names.length; depth += 1) {
                await link(join(root, OLD, "same"), join(tmp, "upper", ...names.slice(0, depth), "further"));
            }
            await rename(join(tmp, "lower"), join(tmp, "upper", ...names, "lower"));
            const partial = join(root, `${MID}.partial`);
            await mkdir(partial);
            await rename(join(tmp, "upper"), join(partial, "deep"));
            return partial;
        }

        // The counted names went with that folder, and the one that was left passed for all there is: the next pass changed
        // the mode of the file in the finished snapshot.
        it("a file that has a name in that folder too is not left shared with a finished snapshot", async () => {
            const partial = await tooDeep();
            // In front of the folder and behind it, in whatever order the disk lists them.
            for (const name of ["a", "b", "m", "x", "zz", "README"]) {
                await link(join(root, OLD, "same"), join(partial, name));
            }
            await writeFile(join(partial, "own"), "x");
            await store.separatePartial(MID);
            expect((await stat(join(root, OLD, "same"))).nlink).toBe(1);
            expect(await readdir(partial)).toEqual(["deep", "own"]);
        });

        // As in ~/go/pkg/mod. The whole unfinished snapshot went after all.
        it.skipIf(process.getuid?.() === 0)("a read-only folder around it does not matter", async () => {
            for (const claims of [false, true]) {
                const partial = await tooDeep();
                await writeFile(join(partial, "own"), "x");
                const [deep, first] = [join(partial, "deep"), join(partial, "deep", "a".repeat(200))];
                const all = [...["b", "c", "d"].reduce<string[]>((paths, letter) => [...paths, join(paths.at(-1) as string, letter.repeat(200))], [first]), deep];
                for (const path of all) {
                    await chmod(path, 0o555);
                }
                await (claims ? store.claimPartial(MID) : store.separatePartial(MID));
                expect(await readdir(partial)).toContain("own");
                for (const path of [deep, ...all]) {
                    await chmod(path, 0o700).catch(() => undefined);
                }
                await rm(partial, { recursive: true, force: true });
                await rm(join(root, OLD), { recursive: true, force: true });
            }
        });

        it("a stop in one of its folders deletes nothing of it", async () => {
            await makeDir(OLD);
            await makeDir(`${MID}.partial`);
            const inner = join(root, `${MID}.partial`, "sub");
            await mkdir(inner);
            await writeFile(join(inner, "own"), "copied");
            const stop = new AbortController();
            let looks = 0;
            vi.spyOn(stop.signal, "throwIfAborted").mockImplementation(() => {
                looks += 1;
                if (looks > 1) {
                    throw new Error("stopped");
                }
            });
            await expect(store.claimPartial(MID, stop.signal)).rejects.toThrow("stopped");
            expect(await readFile(join(inner, "own"), "utf8")).toBe("copied");
        });

        // A Mac counts letters: a name has 255 of them, of up to 3 bytes each.
        it.runIf(process.platform === "darwin")("deletes a very long name in a folder that is not so deep", async () => {
            await makeDir(NEW);
            await makeDir(OLD);
            await mkdir(join(tmp, "last"));
            await writeFile(join(tmp, "last", "\u5b57".repeat(255)), "x");
            const deep = join(root, OLD, "a".repeat(200), "b".repeat(200));
            await mkdir(deep, { recursive: true });
            await rename(join(tmp, "last"), join(deep, "last"));
            await store.remove(OLD);
            expect(await readdir(root)).toEqual([NEW]);
        });

        it("a folder that is not empty for another reason fails, after one more try", async () => {
            await makeDir(OLD);
            await makeDir(NEW);
            const real = vi.mocked(rm).getMockImplementation() as typeof rm;
            let tries = 0;
            vi.mocked(rm).mockImplementation(async () => {
                tries += 1;
                throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
            });
            try {
                await expect(store.remove(OLD)).rejects.toThrow("ENOTEMPTY");
            } finally {
                vi.mocked(rm).mockImplementation(real);
            }
            expect(tries).toBe(2);
        });

        it("refuses to delete the newest complete snapshot", async () => {
            await makeDir(OLD);
            await makeDir(NEW);
            await expect(store.remove(NEW)).rejects.toThrow(/newest complete snapshot/);
            expect((await readdir(root)).sort()).toEqual([OLD, NEW]);
        });

        it("refuses a name that is not a complete snapshot", async () => {
            await makeDir(NEW);
            await expect(store.remove(MID)).rejects.toThrow(/not a complete snapshot/);
        });

        it("refuses an invalid name outright", async () => {
            await makeDir("keep-me");
            await expect(store.remove("keep-me")).rejects.toBeInstanceOf(SnapshotStoreError);
            expect((await readdir(root)).sort()).toEqual(["keep-me"]);
        });

        it("removeEmpty deletes an empty snapshot, the newest too, and nothing else", async () => {
            for (const name of [OLD, MID, NEW]) {
                await mkdir(join(root, name), { recursive: true });
            }
            await writeFile(join(root, MID, "a.txt"), "a");
            await expect(store.removeEmpty(NEW)).resolves.toBe(true);
            await expect(store.removeEmpty(MID)).resolves.toBe(false);
            await expect(store.removeEmpty("keep-me")).rejects.toBeInstanceOf(SnapshotStoreError);
            await expect(store.removeEmpty(NEW)).rejects.toThrow("ENOENT");
            expect((await readdir(root)).sort()).toEqual([OLD, MID]);
            expect(await readdir(join(root, MID))).toEqual(["a.txt"]);
        });

        // Finder writes one into every folder it shows. The snapshot of a source without
        // files then was a backup with files, and the source refused every day.
        it("a .DS_Store does not make a snapshot one with files, and a folder of that name does", async () => {
            for (const name of [OLD, MID, NEW]) {
                await mkdir(join(root, name), { recursive: true });
                await (name === NEW ? mkdir(join(root, name, ".DS_Store")) : writeFile(join(root, name, ".DS_Store"), "x"));
            }
            await writeFile(join(root, MID, ".ds_store.txt"), "a");
            expect(await Promise.all([OLD, MID, NEW].map((name) => store.isEmpty(name)))).toEqual([true, false, false]);
            expect(await Promise.all([OLD, MID, NEW].map((name) => store.removeEmpty(name)))).toEqual([true, false, false]);
            expect((await readdir(root)).sort()).toEqual([MID, NEW]);
            expect((await readdir(join(root, MID))).sort()).toEqual([".DS_Store", ".ds_store.txt"]);
        });

        it("nothing is deleted from a folder that a snapshot is a symlink to", async () => {
            await mkdir(join(root, "elsewhere"), { recursive: true });
            await writeFile(join(root, "elsewhere", ".DS_Store"), "x");
            await symlink(join(root, "elsewhere"), join(root, OLD));
            expect(await store.removeEmpty(OLD)).toBe(false);
            expect(await readdir(join(root, "elsewhere"))).toEqual([".DS_Store"]);
        });

        it("a .deleting crash artifact from a killed remove is swept by the next claimPartial", async () => {
            await makeDir(OLD);
            await makeDir(NEW);
            // Simulate a crash between the two phases of remove(OLD).
            await makeDir(`${OLD}.deleting`);
            await rm(join(root, OLD), { recursive: true, force: true });
            await store.claimPartial(NEW);
            expect((await readdir(root)).sort()).toEqual([NEW]);
        });
    });

    describe("freeBytes", () => {
        it("reports a sane positive byte count via statfs", async () => {
            await mkdir(root, { recursive: true });
            const free = await store.freeBytes();
            expect(Number.isFinite(free)).toBe(true);
            expect(free).toBeGreaterThan(0);
        });

        it("wraps a statfs failure in SnapshotStoreError", async () => {
            const missing = new LocalSnapshotStore(join(tmp, "does", "not", "exist"), log);
            await expect(missing.freeBytes()).rejects.toBeInstanceOf(SnapshotStoreError);
        });
    });

    describe("freeInodes", () => {
        it("reports statfs ffree, or null on a filesystem without inode accounting", async () => {
            await mkdir(root, { recursive: true });
            const inodes = await store.freeInodes();
            // ffree drifts between calls, so the shape is what matters: a positive
            // count on an inode-accounting filesystem, null when there is none.
            if ((await statfs(root)).files === 0) {
                expect(inodes).toBeNull();
            } else {
                expect(inodes).toBeGreaterThan(0);
            }
        });

        // macOS says "1 file, 0 free" of every exFAT disk: with the default minFree no snapshot was ever made on one.
        it.each([
            { files: 0, ffree: 0, says: null },
            { files: 1, ffree: 0, says: null },
            { files: 2, ffree: 0, says: 0 },
            { files: 1000, ffree: 7, says: 7 },
        ])("$ffree free of $files is $says", async ({ files, ffree, says }) => {
            await mkdir(root, { recursive: true });
            vi.mocked(statfs).mockResolvedValueOnce({ files, ffree } as Awaited<ReturnType<typeof statfs>>);
            expect(await store.freeInodes()).toBe(says);
        });

        it("is null (never a guess) when statfs fails", async () => {
            const missing = new LocalSnapshotStore(join(tmp, "does", "not", "exist"), log);
            await expect(missing.freeInodes()).resolves.toBeNull();
        });
    });

    // A future-dated complete snapshot - one `mkdir` from a jailed writer, or a
    // single clock-skew event - used to be UNDELETABLE: it sorted newest, so the
    // store refused it unconditionally, every run failed clock-skew and recovery
    // needed shell on the archive host. It stays protected only while it is the
    // ONLY snapshot (it may hold the only copy of the data).
    describe("future-dated snapshots", () => {
        /** A snapshot name far enough ahead of the fixed clock to be implausible. */
        const FUTURE = "2099-01-01T000000Z";

        /** A store whose clock is fixed just after NEW. */
        function clockedStore(): LocalSnapshotStore {
            return new LocalSnapshotStore(root, log, () => new Date("2026-08-10T04:00:00Z"));
        }

        it("lists a future-dated name (so retention and prune can see it)", async () => {
            await makeDir(OLD);
            await makeDir(FUTURE);
            await expect(clockedStore().listComplete()).resolves.toEqual([OLD, FUTURE]);
        });

        it("is deletable while genuine history exists, and the newest genuine one is not", async () => {
            await makeDir(OLD);
            await makeDir(NEW);
            await makeDir(FUTURE);
            const clocked = clockedStore();
            await expect(clocked.remove(NEW)).rejects.toThrow(/refusing to delete the newest/);
            await clocked.remove(FUTURE);
            expect((await readdir(root)).sort()).toEqual([OLD, NEW]);
        });

        it("is protected when it is the only snapshot - never lose the last copy", async () => {
            await makeDir(FUTURE);
            await expect(clockedStore().remove(FUTURE)).rejects.toThrow(/refusing to delete the newest/);
        });
    });
});
