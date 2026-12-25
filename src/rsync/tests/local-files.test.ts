import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, statfs, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exec } from "../../exec/exec.js";
import { Logger } from "../../shared/logger.js";
import { existing, hasDiskFolder, hasSidecar, isDiskFolder, mergedNames, sidecarsAmong, sweepProbes, withExcludeFile, withoutSidecars } from "../internal/local-files.js";
import { fitToDisk, type TransferSpec, verifyTransfer } from "../rsync.js";

vi.mock("../../exec/exec.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../exec/exec.js")>();
    return { ...real, exec: vi.fn(real.exec) };
});
const { exec: realExec } = await vi.importActual<typeof import("../../exec/exec.js")>("../../exec/exec.js");

/** What a program that worked and said nothing gives. */
const OK = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 1, truncated: false };

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, lstat: vi.fn(real.lstat), rmdir: vi.fn(real.rmdir), stat: vi.fn(real.stat), statfs: vi.fn(real.statfs) };
});
const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** Run the rest of a test as if on `platform`. */
function pretend(platform: NodeJS.Platform): void {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

describe("sweepProbes", () => {
    const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let dir = "";

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-probes-"));
    });

    afterEach(() => rm(dir, { recursive: true }));

    // `kill -9` at that moment, and every run after it refused to mirror into a folder "with something else in it".
    it("deletes what a run that was killed has left, and nothing else", async () => {
        const old = new Date(Date.now() - 11 * 60_000);
        const make = async (name: string, content: string | null, at = old): Promise<void> => {
            await (content === null ? mkdir(join(dir, name)) : writeFile(join(dir, name), content));
            await utimes(join(dir, name), at, at);
        };
        for (const [name, content] of [[`.backupkit-${ID}`, null], [`.backupkit-e\u0301-${ID}`, null], [`.backupkit-${ID.replace("0", "1")}`, ""], [`.backupkit-${ID.replace("0", "1")}-2`, ""]] as const) {
            await make(name, content);
        }
        await make(`.backupkit-${ID.replace("0", "2")}`, "text");
        await make(`.backupkit-${ID.replace("0", "3")}`, null);
        await writeFile(join(dir, `.backupkit-${ID.replace("0", "3")}`, "file"), "");
        await utimes(join(dir, `.backupkit-${ID.replace("0", "3")}`), old, old);
        await make(`.backupkit-${ID}.txt`, "");
        await make("empty", null);
        await make(`.backupkit-${ID.replace("0", "4")}`, null, new Date());
        await symlink("nowhere", join(dir, `.backupkit-${ID.replace("0", "5")}`));
        await sweepProbes(dir);
        expect((await readdir(dir)).sort()).toEqual([...["2", "3", "4", "5"].map((digit) => `.backupkit-${ID.replace("0", digit)}`), `.backupkit-${ID}.txt`, "empty"].sort());
        await sweepProbes(join(dir, "nowhere"));
    });

    // macOS 15 on exFAT: no such folder, by the name that it is listed with.
    it("also by the other way to write the accent", async () => {
        const listed = `.backupkit-e\u0301-${ID}`;
        const old = new Date(Date.now() - 11 * 60_000);
        await mkdir(join(dir, listed));
        await utimes(join(dir, listed), old, old);
        const removed: string[] = [];
        vi.mocked(rmdir).mockImplementation(async (path) => {
            removed.push(basename(String(path)));
            if (removed.length === 1) {
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
        });
        await sweepProbes(dir);
        vi.mocked(rmdir).mockImplementation(real.rmdir);
        expect(removed).toEqual([listed, listed.normalize("NFC")]);
    });

    it("before every run that looks at the disk of its copy", async () => {
        await mkdir(join(dir, `.backupkit-${ID}`));
        await utimes(join(dir, `.backupkit-${ID}`), 1, 1);
        const options = { preserveOwnership: false, preserveDevices: false, xattrs: false, compress: false, checksum: false, bwlimit: null, verify: false } as unknown as TransferSpec["options"];
        const spec = { src: { kind: "local", path: "/s" }, dst: { kind: "local", path: join(dir, "x.partial") }, linkDestBase: null, exclude: [], options } as unknown as TransferSpec;
        await fitToDisk(spec);
        expect(await readdir(dir)).toEqual([]);
    });
});

describe("withExcludeFile", () => {
    it("writes one pattern per path, byte for byte, and escapes only where rsync reads escapes", async () => {
        const paths = ["plain", "back\\slash", "wild\\[1]*?", "caf\xe9", "new\nline", ' "quoted" '];
        const { content, mode, file } = await withExcludeFile(paths, async (file = "") => ({
            content: await readFile(file, "latin1"),
            mode: (await stat(file)).mode & 0o777,
            file,
        }));
        expect(content.split("\0")).toEqual([
            "- /plain",
            "- /back\\slash",
            "- /wild\\\\\\[1]\\*\\?",
            "- /caf\xe9",
            "- /new\nline",
            '- / "quoted" ',
        ]);
        expect(mode).toBe(0o600);
        expect(existsSync(dirname(file))).toBe(false);
    });

    it("needs no file when there is nothing to leave out", async () => {
        expect(await withExcludeFile([], async (file) => file)).toBeUndefined();
    });

    it("protects what the copy has of the paths to keep", async () => {
        const content = await withExcludeFile(["a"], async (file = "") => readFile(file, "latin1"), new Set(["b[1]"]));
        expect(content.split("\0")).toEqual(["- /a", "-,sr /b\\[1]"]);
        expect(await withExcludeFile([], async (file = "") => readFile(file, "latin1"), ["b"])).toBe("-,sr /b");
    });

    // The rules are apart by a NUL: what came after one in a name was a rule of its own.
    it("never writes a name with a NUL", async () => {
        const ran = vi.fn(async () => undefined);
        await expect(withExcludeFile(["a", "x\0.- /root/.ssh/id"], ran)).rejects.toThrow("NUL");
        await expect(withExcludeFile([], ran, ["x\0- *"])).rejects.toThrow("NUL");
        expect(ran).not.toHaveBeenCalled();
    });

    it("cleans up when the pass fails", async () => {
        let file = "";
        const failed = withExcludeFile(["a"], async (path = "") => {
            file = path;
            throw new Error("rsync died");
        });
        await expect(failed).rejects.toThrow("rsync died");
        expect(file).not.toBe("");
        expect(existsSync(dirname(file))).toBe(false);
    });
});

describe("existing", () => {
    it("finds what is there, whatever it is, by its exact bytes", async () => {
        const dir = await mkdtemp(join(tmpdir(), "backupkit-existing-"));
        try {
            await writeFile(join(dir, "caf\u00e9"), "x");
            await symlink("nowhere", join(dir, "link"));
            await mkdir(join(dir, "sub"));
            await writeFile(join(dir, "sub", "in"), "x");
            await symlink("sub", join(dir, "way"));
            expect(await existing(dir, ["caf\xc3\xa9", "link", "sub", "gone", "sub/gone", "sub/in"])).toEqual(["caf\xc3\xa9", "link", "sub", "sub/in"]);
            // It is not in this folder, wherever the symlink leads to.
            expect(await existing(dir, ["way", "way/in", "link/in", "caf\xc3\xa9/in"])).toEqual(["way"]);
            // And nothing outside it is. The one with a slash in front never ended.
            expect(await existing(join(dir, "sub"), ["../link", "in/../../link", "/in", "..", ".", "", "in"])).toEqual(["in"]);
        } finally {
            await rm(dir, { recursive: true });
        }
    });
});

describe("mergedNames", () => {
    let dir = "";
    /** Whether the disk the tests run on ignores case: true on a normal Mac, false on a normal Linux. */
    let ignoresCase = false;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-merged-"));
        await writeFile(join(dir, "readme"), "x");
        ignoresCase = existsSync(join(dir, "README"));
        await mkdir(join(dir, "sub"));
        await writeFile(join(dir, "sub", "file"), "x");
        await symlink("nowhere", join(dir, "sub", "link"));
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.mocked(statfs).mockReset();
        vi.mocked(lstat).mockReset();
        vi.mocked(stat).mockReset();
        vi.mocked(exec).mockReset().mockImplementation(realExec);
        await rm(dir, { recursive: true, force: true });
    });

    it("counts what rsync says it wrote and the disk does not have", async () => {
        // The directory itself, readme, sub, sub/file, sub/link.
        pretend("linux");
        expect(await mergedNames(dir, 5)).toBe(0);
        expect(await mergedNames(dir, 7)).toBe(ignoresCase ? 2 : 0);
    });

    // Every Mac volume takes the two ways to write an accent for one name, also
    // the ones that keep README and readme apart.
    it("on a Mac it counts whatever the disk does with case", async () => {
        // A disk that keeps case apart: README is not there.
        vi.mocked(lstat).mockImplementation(((path: string) =>
            path.endsWith("README") ? Promise.reject(new Error("ENOENT")) : stat(path)) as unknown as typeof lstat);
        pretend("linux");
        expect(await mergedNames(dir, 7)).toBe(0);
        pretend("darwin");
        expect(await mergedNames(dir, 7)).toBe(2);
    });

    it("does not count what rsync said it left out, nor what it never copies", async () => {
        pretend("darwin");
        expect(await mergedNames(dir, 7, 2)).toBe(0);
        expect(await mergedNames(dir, 7, 3)).toBe(-1);
        // A pipe is not among the entries rsync says it copied, so it must not hide a merged name.
        expect((await exec("mkfifo", [join(dir, "pipe")])).exitCode).toBe(0);
        expect(await mergedNames(dir, 6)).toBe(1);
    });

    it.skipIf(process.getuid?.() === 0)("a folder locked at the source and so in the copy counts as empty, any other one ends the count", async () => {
        pretend("darwin");
        await mkdir(join(dir, "caf\u00e9"));
        await chmod(join(dir, "caf\u00e9"), 0);
        try {
            expect(await mergedNames(dir, 7, 0, ["caf\xc3\xa9"])).toBe(1);
            // The copy can have it from an earlier run, under a name with another case.
            expect(await mergedNames(dir, 7, 0, ["CAF\xc3\x89"])).toBe(1);
            expect(await mergedNames(dir, 7, 0, ["sub"])).toBe(0);
            expect(await mergedNames(dir, 7)).toBe(0);
        } finally {
            await chmod(join(dir, "caf\u00e9"), 0o755);
        }
    });

    it("leaves out names it is told to, with what is in them", async () => {
        pretend("darwin");
        await mkdir(join(dir, "caf\u00e9"));
        await writeFile(join(dir, "caf\u00e9", "a"), "x");
        await writeFile(join(dir, "sub", "\u00e9"), "x");
        expect(await mergedNames(dir, 5)).toBe(-3);
        expect(await mergedNames(dir, 5, 0, [], (path) => /[^ -~]/.test(path))).toBe(0);
    });

    // The copy is a whole disk. Each file in its `.Trashes` hid one name that was missing, and one
    // `.Trashes` that nobody may list hid them all.
    it.skipIf(process.getuid?.() === 0)("leaves out the folders of the disk itself, unless they are further down", async () => {
        pretend("darwin");
        expect(await hasDiskFolder(dir)).toBe(false);
        await mkdir(join(dir, ".Trashes", "501"), { recursive: true });
        await mkdir(join(dir, "sub", ".Trashes"));
        await chmod(join(dir, ".Trashes"), 0o333);
        try {
            expect(await hasDiskFolder(dir)).toBe(true);
            expect(await mergedNames(dir, 7)).toBe(0);
            expect(await mergedNames(dir, 7, 0, undefined, isDiskFolder)).toBe(1);
            expect(await mergedNames(dir, 6, 0, undefined, isDiskFolder)).toBe(0);
        } finally {
            await chmod(join(dir, ".Trashes"), 0o755);
        }
        expect(await hasDiskFolder(join(dir, "missing"))).toBe(false);
    });

    describe("on a disk where macOS keeps attributes in `._name` files", () => {
        /** Pretend that the disk of the copy is another kind than the system disk, or the same. */
        const otherDisk = (other: boolean): void => {
            vi.mocked(statfs).mockImplementation((async (path: string) => ({ type: path === "/" || !other ? 26 : 24 })) as unknown as typeof statfs);
        };

        beforeEach(async () => {
            pretend("darwin");
            // `mount -t hfs`, which only a Mac has: there is no such disk.
            vi.mocked(exec).mockResolvedValue(OK);
            otherDisk(true);
            for (const name of ["._readme", "._sub", "sub/._file"]) {
                await writeFile(join(dir, name), "x");
            }
        });

        afterEach(async () => {
            vi.mocked(exec).mockImplementation(realExec);
            await rm(join(dirname(dir), `._${basename(dir)}`), { force: true });
        });

        // The top folder of a disk has nothing next to it. Its own file, `._.`, was not seen, so each `._name`
        // counted as a file to delete, and a mirror could lose as many real ones before its limit was reached.
        describe("at the top of a disk", () => {
            beforeEach(async () => {
                await writeFile(join(dir, "._."), "x");
                vi.mocked(stat).mockImplementation((async (path: string) => ({ dev: path === dir ? 2 : 1 })) as unknown as typeof stat);
            });

            it("they are known by the one inside, which is not a copied file either", async () => {
                expect(await hasSidecar(dir)).toBe(true);
                expect(await mergedNames(dir, 5)).toBe(0);
                expect(await mergedNames(dir, 7)).toBe(2);
                expect(await sidecarsAmong(dir, ["._.", "._readme", "sub/._."])).toEqual(new Set(["._.", "._readme"]));
                expect(await sidecarsAmong(dir, ["._readme"])).toEqual(new Set(["._readme"]));
                // Further down it came with the source.
                await writeFile(join(dir, "sub", "._."), "x");
                expect(await mergedNames(dir, 6)).toBe(0);
            });

            it("not without that one", async () => {
                await rm(join(dir, "._."));
                expect(await hasSidecar(dir)).toBe(false);
            });

            it("anywhere else it came with the source", async () => {
                vi.mocked(stat).mockImplementation(real.stat);
                expect(await hasSidecar(dir)).toBe(false);
                expect(await mergedNames(dir, 6)).toBe(0);
                expect(await sidecarsAmong(dir, ["._.", "._readme"])).toEqual(new Set(["._readme"]));
                vi.mocked(stat).mockRejectedValue(new Error("EIO"));
                expect(await hasSidecar(dir)).toBe(false);
            });
        });

        it("they do not hide the names that were merged", async () => {
            await writeFile(join(dirname(dir), `._${basename(dir)}`), "x");
            expect(await hasSidecar(dir)).toBe(true);
            expect(await mergedNames(dir, 7)).toBe(2);
            expect(await mergedNames(dir, 5)).toBe(0);
            // More were merged than macOS added, so the count alone does not show that it did.
            expect(await mergedNames(dir, 9)).toBe(4);
        });

        it("nor when the directory itself has none, but there are more files than were copied", async () => {
            expect(await hasSidecar(dir)).toBe(false);
            expect(await mergedNames(dir, 6)).toBe(1);
        });

        // Eight entries, as many as were copied: the source had them itself.
        it("a `._name` that came from the source is a file like any other", async () => {
            expect(await mergedNames(dir, 8)).toBe(0);
            otherDisk(false);
            expect(await mergedNames(dir, 7)).toBe(-1);
        });

        // HFS+ is another kind of disk too, and keeps attributes itself. A mirror there that had one file too many
        // took all of a server's own `._name` files for ones that macOS made, and called as many names missing.
        it("not on HFS+, where every `._name` came with the source", async () => {
            vi.mocked(stat).mockImplementation((async (path: string) => ({ dev: ["/Volumes/Old disk (hfs, x)", dir].includes(path) ? 7 : 1 })) as unknown as typeof stat);
            const mount = vi.mocked(exec).mockResolvedValue({ ...OK, stdout: "/dev/disk4s1 on /Volumes/Old disk (hfs, x) (hfs, local, nodev)\n" });
            expect(await mergedNames(dir, 5)).toBe(-3);
            expect(await sidecarsAmong(dir, ["._readme"])).toEqual(new Set());
            expect(mount.mock.calls[0].slice(0, 2)).toEqual(["/sbin/mount", ["-t", "hfs"]]);
            // Another disk has it, or none, or nobody can tell.
            mount.mockResolvedValue({ ...OK, stdout: "/dev/disk4s1 on /Volumes/Other (hfs, local)\n" });
            expect(await mergedNames(dir, 5)).toBe(0);
            mount.mockResolvedValue({ ...OK, exitCode: 1 });
            expect(await mergedNames(dir, 5)).toBe(0);
        });

        // After a read error rsync is asked for everything that only the copy has, and lists these as well.
        it("they count when rsync has listed them too", async () => {
            await writeFile(join(dirname(dir), `._${basename(dir)}`), "x");
            expect(await mergedNames(dir, 8, 0, [])).toBe(0);
            expect(await mergedNames(dir, 9, 0, [])).toBe(1);
        });

        it("one without its `name` is a file too", async () => {
            await writeFile(join(dir, "._orphan"), "x");
            expect(await mergedNames(dir, 6)).toBe(0);
        });

        // `verify` failed on them on every run.
        it("sidecarsAmong tells the ones macOS made from other files that are too many", async () => {
            const extras = ["._readme", "sub/._file", "._orphan", "sub/readme", "._"];
            expect(await sidecarsAmong(dir, extras)).toEqual(new Set(["._readme", "sub/._file"]));
            otherDisk(false);
            expect(await sidecarsAmong(dir, extras)).toEqual(new Set());
            otherDisk(true);
            pretend("linux");
            expect(await sidecarsAmong(dir, extras)).toEqual(new Set());
        });

        it("verifyTransfer does not count them as a difference, and still finds the others", async () => {
            const changed = await verifyTransfer({
                rsyncBin: "/bin/rsync",
                spec: {
                    src: { kind: "local", path: "/src" },
                    dst: { kind: "local", path: dir },
                    options: { compress: false, bwlimit: null, ioTimeoutSec: 600, xattrs: false, preserveOwnership: true, preserveDevices: false, remoteRsyncBin: null },
                    exclude: [],
                    sshTokens: [],
                    linkDestBase: null,
                    fakeSuper: false,
                },
                transferred: { status: "success", attempts: [], stats: null, skippedFiles: [], skippedCount: 0, mergedNames: 0, flaws: [], stored: null, storedFiles: null, leftOut: [], extrasLeft: false, how: { fakeSuper: false } },
                log: new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } }),
                execFn: async () => ({
                    exitCode: 0,
                    signal: null,
                    stdout: "*deleting   ._readme\n*deleting   sub/._file\n*deleting   ._orphan\n>fc........ readme\n",
                    stderr: "",
                    timedOut: false,
                    durationMs: 1,
                    truncated: false,
                }),
            });
            expect(changed.map((entry) => entry.line)).toEqual(["*deleting   ._orphan", ">fc........ readme"]);
        });
    });

    // One pattern for every `._name` left a server's own ones out of a restore.
    it("a copy from it leaves out only the ones that macOS made", async () => {
        pretend("darwin");
        expect(await withoutSidecars(dir, async (options) => options)).toEqual([]);
        const beside = join(dirname(dir), `._${basename(dir)}`);
        await writeFile(beside, "x");
        try {
            const odd = Buffer.from(`${dir}/sub/._caf\xc3\xa9 *[x]`, "latin1");
            for (const path of [join(dir, "._readme"), join(dir, "sub/._file"), join(dir, "._orphan"), join(dir, "._."), odd]) {
                await writeFile(path, "x");
            }
            const [from0, merge, ...rest] = await withoutSidecars(dir, async (options) => {
                const rules = await readFile(options[1].replace("--filter=merge ", ""), "latin1");
                return [options[0], options[1], ...rules.split("\0")];
            });
            expect(from0).toBe("--from0");
            // What stays comes before the pattern for the rest.
            expect(rest.at(-1)).toBe("- ._*");
            expect(rest.slice(0, -1).sort()).toEqual(["+ /._.", "+ /._orphan", "+ /sub/._caf\xc3\xa9 \\*\\[x]"]);
            expect(existsSync(merge.replace("--filter=merge ", ""))).toBe(false);
        } finally {
            await rm(beside);
        }
    });

    it("only a Mac makes them", async () => {
        const beside = join(dirname(dir), `._${basename(dir)}`);
        await writeFile(beside, "x");
        try {
            pretend("linux");
            expect(await hasSidecar(dir)).toBe(false);
            pretend("darwin");
            expect(await hasSidecar(dir)).toBe(true);
        } finally {
            await rm(beside);
        }
    });

    // Files that rsync says it deleted and that are still there.
    it("an entry too many counts below zero, never as a loss", async () => {
        expect(await mergedNames(dir, 3)).toBe(ignoresCase || process.platform === "darwin" ? -2 : 0);
    });

    it("tries the case of a name that is really there, and only on that entry", async () => {
        const plain = join(dir, "digits");
        await mkdir(plain);
        await writeFile(join(plain, "123"), "x");
        // No letter to try: it counts, so a real loss is still found.
        expect(await mergedNames(plain, 3)).toBe(1);
        expect(await mergedNames(plain, 2)).toBe(0);
    });

    it("says nothing about a directory it cannot list", async () => {
        expect(await mergedNames(join(dir, "missing"), 5)).toBe(0);
    });
});
