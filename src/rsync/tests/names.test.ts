import { chmod, chown, link, lstat, mkdtemp, mkdir, readdir, rename, rm, statfs, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleteRewritten, hasKept, ignoresOwners, lacksHardLinks, listsDecomposed, sizeOf } from "../internal/local-files.js";
import { Logger } from "../../shared/logger.js";
import { dryRunStats, fitToDisk, type TransferSpec } from "../rsync.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, chown: vi.fn(real.chown), link: vi.fn(real.link), lstat: vi.fn(real.lstat), mkdir: vi.fn(real.mkdir), readdir: vi.fn(real.readdir), rename: vi.fn(real.rename), rm: vi.fn(real.rm), statfs: vi.fn(real.statfs) };
});
const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** `é` as one character, as Linux writes it. */
const COMPOSED = "\u00e9";
/** `é` as an `e` with an accent added to it, as HFS+ lists it. */
const APART = "e\u0301";

let dir = "";

/**
 * Pretend to run on a Mac with a disk of another kind: `list` turns the real
 * names in a folder into the ones that such a disk shows.
 */
function pretend(list: (names: string[]) => string[], platform: NodeJS.Platform = "darwin"): void {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.mocked(readdir).mockImplementation((async (path: string, options?: { withFileTypes: true }) =>
        options === undefined ? list(await real.readdir(path)) : real.readdir(path, options)) as unknown as typeof readdir);
}

/** Pretend that the disk of the system has file system `system`, and every other one `here`. */
function kinds(system: number, here: number): void {
    vi.mocked(statfs).mockImplementation((async (path: string) => ({ type: path === "/" ? system : here })) as unknown as typeof statfs);
}

/** What HFS+, exFAT and FAT do on a Mac. */
const asMacDisk = (names: string[]): string[] => names.map((name) => name.normalize("NFD"));

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "backupkit-names-"));
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(chown).mockImplementation(real.chown);
    vi.mocked(link).mockImplementation(real.link);
    vi.mocked(lstat).mockImplementation(real.lstat);
    vi.mocked(readdir).mockImplementation(real.readdir);
    vi.mocked(mkdir).mockImplementation(real.mkdir);
    vi.mocked(rename).mockImplementation(real.rename);
    vi.mocked(rm).mockImplementation(real.rm);
    vi.mocked(statfs).mockImplementation(real.statfs);
    await real.rm(dir, { recursive: true, force: true });
});

describe("listsDecomposed", () => {
    it("asks the disk, and leaves nothing behind", async () => {
        pretend(asMacDisk);
        expect(await listsDecomposed(dir)).toBe(true);
        pretend((names) => names);
        expect(await listsDecomposed(dir)).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
    });

    it("only a Mac does it", async () => {
        pretend(asMacDisk, "linux");
        expect(await listsDecomposed(dir)).toBe(false);
        expect(mkdir).not.toHaveBeenCalled();
    });

    // After "no" a mirror on a full disk deleted every name with an accent, and copied them again.
    it("the answer is yes where it cannot try", async () => {
        pretend((names) => names);
        kinds(0x1c, 0x19);
        vi.mocked(mkdir).mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }));
        expect(await listsDecomposed(dir)).toBe(true);
        vi.mocked(mkdir).mockRejectedValue(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
        expect(await listsDecomposed(dir)).toBe(true);
        vi.mocked(mkdir).mockImplementation(real.mkdir);
        vi.mocked(readdir).mockRejectedValue(new Error("EIO"));
        expect(await listsDecomposed(dir)).toBe(true);
        expect(await real.readdir(dir)).toEqual([]);
        vi.mocked(statfs).mockRejectedValue(new Error("EIO"));
        expect(await listsDecomposed(dir)).toBe(true);
    });

    // The mirror of a read-only folder (`/root` of Red Hat has mode 0550) kept every name with an accent that the source had deleted.
    it("but no when it cannot try on a disk like that of the system itself", async () => {
        pretend((names) => names);
        kinds(0x1c, 0x1c);
        vi.mocked(mkdir).mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }));
        expect(await listsDecomposed(dir)).toBe(false);
    });
});

/** Pretend to be root, on a disk where a new owner is accepted, and kept or not. */
function asRoot(keeps: boolean): void {
    vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(0);
    let gid = 99;
    vi.mocked(chown).mockImplementation(async (_path, _uid, group) => {
        gid = keeps ? group : gid;
    });
    vi.mocked(lstat).mockImplementation((async () => ({ uid: 99, gid })) as unknown as typeof lstat);
}

describe("ignoresOwners", () => {
    it("asks the disk, and leaves nothing behind", async () => {
        asRoot(false);
        expect(await ignoresOwners(dir)).toBe(true);
        expect(vi.mocked(chown).mock.calls.at(-1)?.slice(1)).toEqual([100, 100]);
        asRoot(true);
        expect(await ignoresOwners(dir)).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
    });

    it("without root it tries another group of this user, and has no answer when there is none", async () => {
        vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(501);
        vi.spyOn(process as { getgroups: () => number[] }, "getgroups").mockReturnValue([99, 80]);
        vi.mocked(chown).mockResolvedValue(undefined);
        vi.mocked(lstat).mockImplementation((async () => ({ uid: 501, gid: 99 })) as unknown as typeof lstat);
        expect(await ignoresOwners(dir)).toBe(true);
        expect(vi.mocked(chown).mock.calls.at(-1)?.slice(1)).toEqual([501, 80]);
        vi.spyOn(process as { getgroups: () => number[] }, "getgroups").mockReturnValue([99]);
        expect(await ignoresOwners(dir)).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
    });

    it("a disk that refuses, or that cannot be asked, does not ignore them in silence", async () => {
        vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(0);
        vi.mocked(chown).mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
        expect(await ignoresOwners(dir)).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
        expect(await ignoresOwners(join(dir, "gone"))).toBe(false);
    });
});

describe("lacksHardLinks", () => {
    const refuse = () => vi.mocked(link).mockRejectedValue(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }));

    it("asks the disk, and leaves nothing behind", async () => {
        expect(await lacksHardLinks(dir)).toBe(false);
        refuse();
        expect(await lacksHardLinks(dir)).toBe(true);
        expect(await lacksHardLinks(join(dir, "gone"))).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
    });

    it("sizeOf adds up the files that are there", async () => {
        await real.mkdir(join(dir, "sub"));
        await real.writeFile(join(dir, "a"), "12345");
        await real.writeFile(join(dir, "sub", "é"), "1234567");
        expect(await sizeOf(dir, ["a", Buffer.from("sub/é").toString("latin1"), "gone"])).toBe(12);
        expect(await sizeOf(dir, [])).toBe(0);
    });

    // An exFAT disk: "no new or changed files" on each run, and each took the size of the whole source until it was full.
    it("a snapshot that will be a full copy is counted as one", async () => {
        const base = "--link-dest=../2026-08-09T031500Z";
        const stats = "Number of files: 1 (dir: 1)\nNumber of regular files transferred: 0\nTotal transferred file size: 0 bytes\n";
        /** The options of one look at what a run would copy, to this disk or to a server. */
        const look = async (dst: TransferSpec["dst"], linkDestBase: string | null = "2026-08-09T031500Z", more: { compare?: boolean; mirror?: TransferSpec["mirror"]; separateLinks?: boolean } = {}): Promise<string[]> => {
            let argv: string[] = [];
            await dryRunStats({
                rsyncBin: "/bin/rsync",
                compare: more.compare,
                spec: {
                    src: { kind: "local", path: "/src" }, dst, exclude: [], sshTokens: [], linkDestBase, fakeSuper: false, mirror: more.mirror, separateLinks: more.separateLinks,
                    options: { compress: false, bwlimit: null, ioTimeoutSec: 600, xattrs: false, preserveOwnership: true, preserveDevices: false, remoteRsyncBin: null },
                },
                log: new Logger({ level: "error" }),
                execFn: async (_bin, args) => {
                    argv = [...args];
                    return { exitCode: 0, signal: null, stdout: stats, stderr: "", timedOut: false, truncated: false, durationMs: 1 };
                },
            });
            return argv;
        };
        const partial: TransferSpec["dst"] = { kind: "local", path: join(dir, "2026-08-10T031500Z.partial") };
        expect(await look(partial)).toEqual(expect.arrayContaining([base, "-H"]));
        expect(await look(partial, null)).toContain("-H");
        // One of 80 MB with 8 names took 640 MB, also in the first snapshot, and the disk had less than its floor left.
        const separateLinks = true;
        for (const argv of [await look(partial, undefined, { separateLinks }), await look(partial, null, { separateLinks })]) {
            expect(argv).not.toContain(base);
            expect(argv).not.toContain("-H");
        }
        // What it compares with counts, not what it costs.
        const compared = await look(partial, undefined, { compare: true, separateLinks });
        expect(compared).toContain(base);
        expect(compared).not.toContain("-H");
    });
});

describe("fitToDisk", () => {
    /** A pull into `dir`, as a mirror or as a snapshot in it. */
    const spec = (kind: "mirror" | "snapshot"): TransferSpec => ({
        src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/src" },
        dst: { kind: "local", path: kind === "mirror" ? dir : join(dir, "2026-08-10T031500Z.partial") },
        options: { compress: false, bwlimit: null, ioTimeoutSec: 600, xattrs: false, preserveOwnership: true, preserveDevices: false, remoteRsyncBin: null },
        exclude: [],
        sshTokens: ["ssh"],
        linkDestBase: null,
        fakeSuper: true,
        ...(kind === "mirror" ? { mirror: { maxDelete: 0 } } : {}),
    });

    it.each(["mirror", "snapshot"] as const)("says how the disk lists names (%s)", async (kind) => {
        pretend(asMacDisk);
        expect(await fitToDisk(spec(kind))).toEqual({ ...spec(kind), macReceiver: true, rewritesNames: true, sidecars: false });
        pretend((names) => names);
        expect(await fitToDisk(spec(kind))).toEqual({ ...spec(kind), macReceiver: true, rewritesNames: false, sidecars: false });
        pretend((names) => names, "linux");
        expect(await fitToDisk(spec(kind))).toEqual({ ...spec(kind), macReceiver: false, rewritesNames: false, sidecars: false });
    });

    // Every external disk of a Mac. The owner in the last snapshot was never that of
    // the source, so each one was a full copy, and the log said "no new or changed files".
    it("root records owners in attributes for snapshots on a disk that keeps none", async () => {
        asRoot(false);
        const root = { ...spec("snapshot"), fakeSuper: false };
        expect(await fitToDisk(root)).toMatchObject({ fakeSuper: true, ignoresOwners: true });
        expect(await fitToDisk({ ...spec("mirror"), fakeSuper: false })).toMatchObject({ fakeSuper: false });
        expect(await fitToDisk({ ...root, options: { ...root.options, preserveOwnership: false } })).toMatchObject({ fakeSuper: false });
        asRoot(true);
        expect((await fitToDisk(root)).fakeSuper).toBe(false);
    });

    it("and that it has no hard links", async () => {
        pretend((names) => names);
        vi.mocked(link).mockRejectedValue(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }));
        expect(await fitToDisk(spec("snapshot"))).toMatchObject({ separateLinks: true });
        expect(await fitToDisk(spec("mirror"))).toMatchObject({ separateLinks: true });
    });

    it("and whether macOS keeps attributes in files there", async () => {
        const beside = join(dirname(dir), `._${basename(dir)}`);
        await writeFile(beside, "x");
        try {
            pretend(asMacDisk);
            expect(await fitToDisk(spec("mirror"))).toMatchObject({ sidecars: true });
        } finally {
            await real.rm(beside);
        }
    });

    it("nothing is known about a disk on another machine", async () => {
        pretend(asMacDisk);
        const push: TransferSpec = { ...spec("mirror"), src: { kind: "local", path: "/src" }, dst: spec("mirror").src };
        expect(await fitToDisk(push)).toEqual(push);
        expect(mkdir).not.toHaveBeenCalled();
    });
});

describe("deleteRewritten", () => {
    /** Every path below `dir`, sorted. */
    const left = async (): Promise<string[]> => (await real.readdir(dir, { recursive: true })).sort();
    /** The byte string of a text, as rsync's own output gives it. */
    const bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

    beforeEach(async () => {
        await mkdir(join(dir, "docs", `r${APART}sum${APART}`), { recursive: true });
        await mkdir(join(dir, "\u1112\u1161"));
        for (const name of ["a", `caf${APART}`, "docs/b", `docs/.caf${APART}.AbC123`, `docs/r${APART}sum${APART}/c`, "\ud83d\ude80"]) {
            await writeFile(join(dir, name), "x");
        }
        // As exFAT on macOS 15: a listed name with an accent is "not there" when it is to be deleted, and nobody says so.
        vi.mocked(rm).mockImplementation((async (path: string, options?: object) =>
            basename(path).normalize("NFC") === basename(path) ? real.rm(path, options) : undefined) as unknown as typeof rm);
    });

    it("deletes everything with a name that rsync keeps, and nothing else", async () => {
        await writeFile(join(dir, "docs", "caf%E9"), "x");
        await deleteRewritten(dir, [], "all");
        expect(await left()).toEqual(["a", "docs", "docs/b"]);
    });

    // A first backup with everything in `Bücher` began again after each interruption, and never got further.
    describe("after an interruption", () => {
        /** Give a file the date that it has at the source, or the one that rsync leaves on half a file. */
        const date = (path: string, when: string) => utimes(join(dir, path), new Date(when), new Date(when));
        const WHOLE = ["a", `caf${APART}`, "docs/b", `docs/.caf${APART}.AbC123`, `docs/r${APART}sum${APART}/c`, "\ud83d\ude80"];

        beforeEach(async () => {
            await Promise.all(WHOLE.map((path) => date(path, "2020-01-01T00:00:00Z")));
        });

        it("only what can be half a file goes, in any folder", async () => {
            const before = await left();
            await deleteRewritten(dir, [], "half");
            expect(await left()).toEqual(before);
            for (const [path, when] of [
                [`caf${APART}`, "1970-01-01T00:00:00Z"],
                // The earliest date of exFAT and FAT, in the west.
                [`docs/.caf${APART}.AbC123`, "1980-01-01T12:00:00Z"],
                // An older rsync, and FAT: the date of the last write.
                ["\ud83d\ude80", new Date(Date.now() + 1000).toISOString()],
                // rsync itself can replace these.
                ["a", "1970-01-01T00:00:00Z"],
                [`docs/r${APART}sum${APART}/c`, "1970-01-01T00:00:00Z"],
            ]) {
                await date(path, when);
            }
            await deleteRewritten(dir, [], "half");
            expect(await left()).toEqual(before.filter((path) => ![`caf${APART}`, `docs/.caf${APART}.AbC123`, "\ud83d\ude80"].includes(path)));
        });

        it("and what this pass leaves out goes too", async () => {
            await deleteRewritten(dir, ["docs/b"], "half");
            expect(await left()).not.toContain("docs/b");
            expect(await left()).toContain(`caf${APART}`);
        });

        it("a symlink has no such date, and is never half", async () => {
            await symlink("a", join(dir, `l${APART}`));
            await deleteRewritten(dir, [], "half");
            expect(await left()).toContain(`l${APART}`);
        });
    });

    it("or only the given ones, whatever their name", async () => {
        await deleteRewritten(dir, [bytes(`caf${APART}`), "docs/b", "gone"]);
        expect(await left()).toEqual(["a", "docs", `docs/.caf${APART}.AbC123`, `docs/r${APART}sum${APART}`, `docs/r${APART}sum${APART}/c`, "\u1112\u1161", "\ud83d\ude80"].sort());
        await deleteRewritten(dir, []);
        expect(await left()).toHaveLength(7);
    });

    // The other machine said so. This deleted an older snapshot, and another target's folder.
    it("nothing outside the folder, whatever path is given", async () => {
        const older = join(dir, "..", `${basename(dir)}-older`);
        await writeFile(older, "x");
        try {
            await deleteRewritten(join(dir, "docs"), [`../../${basename(older)}`, "../a", "b/../../a", "/b"], "half");
            expect(await real.readdir(dirname(dir))).toContain(basename(older));
            expect(await left()).toEqual(expect.arrayContaining(["a", "docs/b"]));
        } finally {
            await real.rm(older);
        }
    });

    // A symlink in the copy can point to the very data that is being backed up.
    // Deleting it by name emptied the folder that it pointed to.
    it("never touches what a symlink points to", async () => {
        const live = join(dir, "..", `${basename(dir)}-live`);
        await mkdir(join(live, "docs"), { recursive: true });
        try {
            await writeFile(join(live, `caf${APART}`), "x");
            await writeFile(join(live, "docs", `caf${APART}`), "x");
            for (const [paths, sweep] of [
                [["link"]],
                [[bytes(`link/caf${APART}`), bytes(`link/docs/caf${APART}`), "link/docs"]],
                [[bytes(`l${APART}`)]],
                [[], "half"],
                [[], "all"],
            ] as [string[], ("half" | "all")?][]) {
                await symlink(live, join(dir, "link"));
                await symlink(live, join(dir, `l${APART}`));
                await deleteRewritten(dir, paths, sweep);
                expect((await real.readdir(live, { recursive: true })).sort()).toEqual([`caf${APART}`, "docs", `docs/caf${APART}`]);
                await real.rm(join(dir, "link"), { force: true });
                await real.rm(join(dir, `l${APART}`), { force: true });
            }
        } finally {
            await real.rm(live, { recursive: true });
        }
    });

    it.skipIf(process.getuid?.() === 0)("does not pass over a folder it may not look into", async () => {
        await chmod(join(dir, "docs"), 0);
        await expect(deleteRewritten(dir, [], "half")).rejects.toThrow("EACCES");
        await chmod(join(dir, "docs"), 0o755);
        await expect(deleteRewritten(join(dir, "gone"), [], "all")).resolves.toBeUndefined();
    });

    // FAT finds no file under the name it lists, but rsync can delete that one.
    it("leaves to rsync what cannot be renamed because it is not found, and says so of anything else", async () => {
        vi.mocked(rename).mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" }));
        const before = await left();
        await deleteRewritten(dir, [], "all");
        expect(await left()).toEqual(before);
        vi.mocked(rename).mockRejectedValue(Object.assign(new Error("not allowed"), { code: "EACCES" }));
        await expect(deleteRewritten(dir, [], "all")).rejects.toThrow("not allowed");
    });
});

describe("hasKept", () => {
    it("sees a name that a mirror never deletes, at its top", async () => {
        await mkdir(join(dir, "docs"));
        await writeFile(join(dir, "docs", COMPOSED), "x");
        expect(await hasKept(dir)).toBe(false);
        await mkdir(join(dir, `B${APART}cher`));
        expect(await hasKept(dir)).toBe(true);
        expect(await hasKept(join(dir, "gone"))).toBe(false);
    });
});
