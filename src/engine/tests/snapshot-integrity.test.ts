/**
 * The promise a backup tool lives by, proven against the REAL rsync binary: a
 * directory with a complete snapshot name never holds half-copied, damaged or
 * missing data without saying so. The engine pipeline, the local store and the
 * transfer loop all run for real over temp directories; the only thing faked is
 * WHEN rsync gets interrupted. Scripted-exit-code tests cannot replace this:
 * the bugs behind it were all in what rsync leaves on disk, not in its codes.
 */

import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exec, type ExecOptions, type ExecResult } from "../../exec/exec.js";
import { dryRunStats, execForRsync, probeLocalRsync, runTransfer } from "../../rsync/rsync.js";
import { LocalSnapshotStore } from "../../snapshots/internal/local-store.js";
import type { ResolvedTarget } from "../../config/types.js";
import { runMirror, runTarget, type TargetRunOptions } from "../internal/target-runner.js";
import type { TargetRunReport } from "../types.js";
import { allGood, captureLogger, makeTarget } from "./fakes.js";

const rsync = await probeLocalRsync(null).catch(() => null);
/** What the engine starts that one with. */
const start = rsync === null ? exec : execForRsync(rsync, exec);

/** What happens around one rsync call: before it starts, and to the result it returns. */
type Interference = (call: number, run: () => Promise<ExecResult>) => Promise<ExecResult>;

// root reads everything, so "unreadable" cannot be staged for it.
describe.skipIf(rsync === null || process.getuid?.() === 0)("snapshot integrity (real rsync)", () => {
    let root = "";
    let src = "";
    let archive = "";
    let clock = Date.parse("2026-08-10T00:00:00Z");

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-integrity-"));
        src = join(root, "src");
        archive = join(root, "archive");
        await mkdir(join(src, "sub"), { recursive: true });
        await mkdir(archive);
        for (const name of ["a", "b", "c", "sub/d"]) {
            await writeFile(join(src, name), `good ${name}`);
        }
        clock = Date.parse("2026-08-10T00:00:00Z");
    });

    afterEach(async () => {
        await exec("chmod", ["-R", "u+rwx", root]);
        await rm(root, { recursive: true, force: true });
    });

    /** One run of the whole pipeline, a day after the previous one. */
    async function backup(
        interfere: Interference = (_call, run) => run(),
        rsyncOptions: Partial<ResolvedTarget["rsync"]> = {},
        options: TargetRunOptions = {},
        attempts = 1,
    ): Promise<TargetRunReport> {
        clock += 86_400_000;
        const { log } = captureLogger("error");
        let calls = 0;
        const execFn = (bin: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult> => {
            // The look a resumed run takes at its source first is not a pass.
            if (args.includes("--dry-run") && !args.includes("--checksum")) {
                return start(bin, args, options);
            }
            calls += 1;
            return interfere(calls, () => start(bin, args, options));
        };
        const target = makeTarget({
            source: src,
            destination: archive,
            src: { kind: "local", path: src },
            dst: { kind: "local", path: archive },
            retry: { attempts },
            rsync: { ...makeTarget().rsync, ...rsyncOptions },
        });
        return runTarget(target, {
            store: new LocalSnapshotStore(archive, log, () => new Date(clock)),
            log,
            now: () => new Date(clock),
            rsyncBin: (rsync as { bin: string }).bin,
            sshTokens: [],
            env: undefined,
            transfer: runTransfer,
            estimate: dryRunStats,
            execFn,
            diskLowTargets: new Set(),
            saved: async () => undefined,
            previousStats: async () => null,
            previousHistory: async () => null,
            ours: async (names) => names, byName: async () => [],
            sort: allGood,
            removeEmpty: async () => false,
            lastSuccessAt: async () => null,
            startedOver: async () => false,
            beingRestored: async () => null,
            folder: async () => null,
            knownFolders: async () => [],
            outdated: async () => false,
        }, options);
    }

    /** One run of the mirror pipeline into the same archive; `interfere` sees the passes that write, not the dry runs. */
    async function mirror(
        interfere: Interference = (_call, run) => run(),
        rsyncOptions: Partial<ResolvedTarget["rsync"]> = {},
        options: TargetRunOptions = {},
    ): Promise<TargetRunReport> {
        const { log } = captureLogger("error");
        const target = makeTarget({
            mode: "mirror",
            source: src,
            destination: archive,
            src: { kind: "local", path: src },
            dst: { kind: "local", path: archive },
            retry: { attempts: 1 },
            rsync: { ...makeTarget().rsync, ...rsyncOptions },
        });
        let transfers = 0;
        return runMirror(
            target,
            {
                log,
                now: () => new Date(clock),
                rsyncBin: (rsync as { bin: string }).bin,
                sshTokens: [],
                env: undefined,
                transfer: runTransfer,
                estimate: dryRunStats,
                execFn: async (bin, args, execOptions) => {
                    if (args.includes("--dry-run")) {
                        return start(bin, args, execOptions);
                    }
                    transfers += 1;
                    return interfere(transfers, () => start(bin, args, execOptions));
                },
                previousStats: async () => null,
                lastRunAt: async () => null,
                startedOver: async () => false,
                mirroredBefore: async () => "part" as const,
                snapshotsThere: async () => ({ all: 0, strange: 0 }),
                serverTop: async () => [],
                folder: async () => null,
                knownFolders: async () => [],
                outdated: async () => false,
                saved: async () => undefined,
            },
            options,
        );
    }

    /** Complete snapshot names in the archive. */
    const complete = async (): Promise<string[]> => (await readdir(archive)).filter((name) => /Z$/.test(name)).sort();

    /** Every file of a snapshot with its content. */
    async function contents(name: string): Promise<Record<string, string>> {
        const files: Record<string, string> = {};
        for (const entry of await readdir(join(archive, name), { recursive: true, withFileTypes: true })) {
            if (entry.isFile()) {
                const path = join(entry.parentPath, entry.name);
                files[path.slice(join(archive, name).length + 1)] = await readFile(path, "utf8");
            }
        }
        return files;
    }

    /** Leave the archive as a run that died after writing half of file `a` would: truncated, under its real name. */
    async function dieHalfway(): Promise<void> {
        const report = await backup(async (_call, run) => {
            await run();
            const [partial] = (await readdir(archive)).filter((name) => name.endsWith(".partial"));
            await writeFile(join(archive, partial, "a"), "go");
            await rm(join(archive, partial, "sub"), { recursive: true });
            return { exitCode: 12, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
        });
        expect(report.status).toBe("failed");
        expect(await complete()).toEqual([]);
    }

    const GOOD = { a: "good a", b: "good b", c: "good c", "sub/d": "good sub/d" };

    it("a clean run saves everything", async () => {
        expect((await backup()).status).toBe("success");
        const [name] = await complete();
        expect(await contents(name)).toEqual(GOOD);
    });

    it("an interrupted run is never listed, and the next one completes it to a whole snapshot", async () => {
        await dieHalfway();
        expect((await backup()).status).toBe("success");
        const names = await complete();
        expect(names).toHaveLength(1);
        expect(await contents(names[0])).toEqual(GOOD);
        expect((await readdir(archive)).filter((name) => name.endsWith(".partial"))).toEqual([]);
    });

    it("the source is gone when an interrupted run resumes: nothing is saved, what was sent is kept", async () => {
        await dieHalfway();
        await rename(src, `${src}-unplugged`);
        const report = await backup();
        expect(report.status).toBe("failed");
        expect(report.error).toContain("the SOURCE directory could not be entered");
        expect(await complete()).toEqual([]);
        expect((await readdir(archive)).filter((name) => name.endsWith(".partial"))).toHaveLength(1);
        // And it finishes once the disk is back.
        await rename(`${src}-unplugged`, src);
        expect((await backup()).status).toBe("success");
        expect(await contents((await complete())[0])).toEqual(GOOD);
    });

    it("a source that may be entered but not listed is refused, not saved as an empty snapshot", async () => {
        await chmod(src, 0o311);
        const report = await backup();
        expect(report.status).toBe("failed");
        expect(report.error).toContain("the SOURCE directory could not be listed");
        expect(await complete()).toEqual([]);
    });

    it("a half-copied file that has become unreadable does not end up in the snapshot", async () => {
        await dieHalfway();
        await chmod(join(src, "a"), 0o000);
        const report = await backup();
        expect(report.status).toBe("warning");
        expect(report.skippedFiles).toHaveLength(1);
        expect(report.skippedFiles[0]).toMatch(/\/src\/a$/);
        const { a: _a, ...rest } = GOOD;
        // Absent and reported - not "go".
        expect(await contents((await complete())[0])).toEqual(rest);
    });

    it("a half-copied file that vanishes during the resume does not end up in the snapshot", async () => {
        await dieHalfway();
        const report = await backup(async (call, run) => {
            if (call > 1) {
                return run();
            }
            // What rsync does when `a` goes away between listing and copying.
            await rm(join(src, "a"));
            return { ...(await run()), exitCode: 24, stderr: `file has vanished: "${src}/a"` };
        });
        expect(report.status).toBe("success");
        const { a: _a, ...rest } = GOOD;
        expect(await contents((await complete())[0])).toEqual(rest);
    });

    it("the source disk is unplugged DURING a run: rsync calls it 'some files vanished', nothing is saved", async () => {
        const report = await backup(async (call, run) => {
            if (call > 1) {
                return run();
            }
            const result = await run();
            await rename(src, `${src}-unplugged`);
            return { ...result, exitCode: 24, stderr: `file has vanished: "${src}/a"\nfile has vanished: "${src}/b"` };
        });
        expect(report.status).toBe("failed");
        expect(await complete()).toEqual([]);
    });

    // On Linux the mount point stays behind as an ordinary empty directory, so
    // rsync's next pass ends clean - and first deletes what was already copied.
    it("the disk is unplugged during the FIRST run and leaves an empty mount point: nothing is saved", async () => {
        const report = await backup(async (call, run) => {
            const result = await run();
            if (call > 1) {
                return result;
            }
            await rename(src, `${src}-unplugged`);
            await mkdir(src);
            return { ...result, exitCode: 24, stderr: `file has vanished: "${src}/a"` };
        });
        expect(report.status).toBe("failed");
        expect(report.error).toContain("was its disk unplugged?");
        expect(await complete()).toEqual([]);
    });

    it("a mirror whose source disk goes away mid-copy keeps every file it had", async () => {
        let transfers = 0;
        const report = await mirror(async (call, run) => {
            transfers = call;
            const result = await run();
            await rename(src, `${src}-unplugged`);
            await mkdir(src);
            return {
                ...result,
                exitCode: 23,
                stderr: `rsync: [sender] read errors mapping "${src}/a": Input/output error (5)\nfile has vanished: "${src}/a"`,
            };
        });
        expect(report.status).toBe("failed");
        expect(transfers).toBe(1);
        expect((await readdir(archive)).sort()).toEqual(["a", "b", "c", "sub"]);
    });

    // The limit on deletions comes from a dry run, so that has to count what the
    // real run will: whole folders, and copies of what is excluded since.
    it("a mirror still deletes everything the source deleted, however much that is", async () => {
        await mkdir(join(src, "old", "deep"), { recursive: true });
        for (let i = 0; i < 60; i += 1) {
            await writeFile(join(src, i % 2 === 0 ? "old" : "old/deep", `f${i}`), "x");
            await writeFile(join(src, `keep${i}`), "x");
        }
        expect((await mirror()).status).toBe("success");
        await rm(join(src, "old"), { recursive: true });
        expect((await mirror()).status).toBe("success");
        expect((await readdir(archive)).sort()).toEqual((await readdir(src)).sort());
    });

    // The look before the transfer saw every file; rsync itself then reads a
    // folder that has gone as an empty one, and deletes its copy.
    it("a mirror whose source disk goes away right before the copy loses a handful of files, not all", async () => {
        for (let i = 0; i < 200; i += 1) {
            await writeFile(join(src, `f${i}`), "x");
        }
        expect((await mirror()).status).toBe("success");
        const report = await mirror(async (_call, run) => {
            await rename(src, `${src}-unplugged`);
            await mkdir(src);
            return run();
        });
        expect(report.status).toBe("failed");
        expect(report.error).toContain("Stopped deleting from the copy");
        // 204 entries and "sub": 10 plus 1% of them may go.
        expect((await readdir(archive)).length).toBeGreaterThanOrEqual(204 - 12);
    });

    it("the same while the copy is running, with folders vanishing one after another", async () => {
        const folders = 1500;
        for (let i = 0; i < folders; i += 1) {
            const folder = join(src, `d${String(i).padStart(4, "0")}`);
            await mkdir(folder);
            await writeFile(join(folder, "f"), "x");
        }
        expect((await mirror()).status).toBe("success");
        // Long enough to pull the disk out.
        await writeFile(join(src, "d0003", "big"), Buffer.alloc(3 * 1024 * 1024, "B"));
        const report = await mirror(
            async (_call, run) => {
                const running = run();
                await new Promise((resolve) => setTimeout(resolve, 700));
                await rm(src, { recursive: true });
                await mkdir(src);
                return running;
            },
            { bwlimit: "2M", compress: false },
        );
        // rsync has the whole list by then, so nothing counts as deleted. On a
        // slow machine it is still reading, and stops at the limit.
        const kept = (await readdir(archive)).filter((name) => existsSync(join(archive, name, "f")));
        expect(kept.length).toBeGreaterThan(report.status === "success" ? folders - 1 : folders - 60);
    }, 60_000);

    // One file and its directory: 2 entries became 1, which is not "less than half".
    it("a mirror of a single file whose disk is not mounted keeps the file", async () => {
        await rm(src, { recursive: true });
        await mkdir(src);
        await writeFile(join(src, "vault.img"), "precious");
        expect((await mirror()).status).toBe("success");
        await rm(join(src, "vault.img"));
        expect(await mirror()).toMatchObject({ status: "failed", reason: "content-collapse" });
        expect(await readFile(join(archive, "vault.img"), "utf8")).toBe("precious");
    });

    // An ordinary stop of the service is enough. --partial then put the half
    // that had arrived in the place of the old file, the only good copy.
    it("a mirror stopped in the middle of a file keeps the old copy of it", async () => {
        const old = "o".repeat(2 * 1024 * 1024);
        await writeFile(join(src, "db"), old);
        expect((await mirror()).status).toBe("success");
        await writeFile(join(src, "db"), "n".repeat(3 * 1024 * 1024));
        const stop = new AbortController();
        const report = await mirror(
            (_call, run) => {
                setTimeout(() => stop.abort(), 600);
                return run();
            },
            { bwlimit: "1M", compress: false },
            { signal: stop.signal },
        );
        expect(report.status).toBe("aborted");
        expect((await readFile(join(archive, "db"), "utf8")) === old).toBe(true);
    }, 30_000);

    it.each(["snapshot", "mirror"])("a dry run of a source that is not there fails (%s)", async (mode) => {
        await rm(src, { recursive: true });
        const report = await (mode === "mirror" ? mirror : backup)(undefined, {}, { dryRun: true });
        expect(report.status).toBe("failed");
        expect(report.error).toContain("the SOURCE directory could not be entered");
    });

    // The checksum pass counted them as differences, so one unreadable file
    // together with `verify` meant that no backup was ever saved again.
    it.each(["snapshot", "mirror"])("verify checks everything but what could not be read (%s)", async (mode) => {
        const run = mode === "mirror" ? mirror : backup;
        await run();
        await mkdir(join(src, "closed"));
        await writeFile(join(src, "closed", "x"), "x");
        await chmod(join(src, "closed"), 0o000);
        await writeFile(join(src, "b"), "newer b");
        await chmod(join(src, "b"), 0o000);
        const report = await run(undefined, { verify: true });
        expect(report.status).toBe("warning");
        expect(report.skippedFiles.map((path) => path.slice(src.length)).sort()).toEqual(["/b", "/closed"]);
        // And it still finds a difference.
        const differs = await run(
            async (_call, copy) => {
                const result = await copy();
                const [partial] = (await readdir(archive)).filter((name) => name.endsWith(".partial"));
                await writeFile(join(archive, mode === "mirror" ? "" : partial, "c"), "bad  c");
                return result;
            },
            { verify: true },
        );
        expect(differs).toMatchObject({ status: "failed", reason: "verify-failed" });
        expect(differs.error).toMatch(/ c$/);
    });

    // A folder was "not compared", and that failed the run. A file only cost a warning.
    it.each(["snapshot", "mirror"])("verify: a folder that is locked between the copy and the check costs a warning, like a file (%s)", async (mode) => {
        const run = mode === "mirror" ? mirror : backup;
        const report = await run(
            async (call, copy) => {
                const result = await copy();
                if (call === 1) {
                    await mkdir(join(src, "private"), { mode: 0o000 });
                    await writeFile(join(src, "shadow"), "x", { mode: 0o000 });
                }
                return result;
            },
            { verify: true },
        );
        expect(report).toMatchObject({ status: "warning", reason: null });
        expect(report.skippedFiles.map((path) => path.slice(src.length)).sort()).toEqual(["/private", "/shadow"]);
        expect(await readFile(join(archive, mode === "mirror" ? "" : (await complete())[0], "sub", "d"), "utf8")).toBe("good sub/d");
    });

    // rsync deletes nothing after a read error, so the second copy still had the file and the check failed again.
    it.each(["snapshot", "mirror"])("verify: nor does a file that is deleted meanwhile, next to a folder that cannot be read (%s)", async (mode) => {
        const run = mode === "mirror" ? mirror : backup;
        await mkdir(join(src, "private"), { mode: 0o000 });
        await writeFile(join(src, "tmp"), "x");
        const report = await run(
            async (_call, copy) => {
                const result = await copy();
                await rm(join(src, "tmp"), { force: true });
                return result;
            },
            { verify: true },
        );
        expect(report).toMatchObject({ status: "warning", reason: null });
        expect(await readFile(join(archive, mode === "mirror" ? "" : (await complete())[0], "sub", "d"), "utf8")).toBe("good sub/d");
    });

    it.each(["snapshot", "mirror"])("verify: a log file that is always written to does not stop the backups (%s)", async (mode) => {
        const run = mode === "mirror" ? mirror : backup;
        let size = 0;
        /** The machine at work: `log` grows as soon as a copy of it was made. */
        const busy: Interference = async (_call, copy) => {
            const result = await copy();
            await writeFile(join(src, "log"), "x".repeat((size += 1)));
            return result;
        };
        await writeFile(join(src, "log"), "");
        const report = await run(busy, { verify: true });
        expect(report).toMatchObject({ status: "warning", reason: null });
        expect(report.error).toMatch(/^log kept changing during the backup/);
        expect(await contents(mode === "mirror" ? "" : (await complete())[0])).toMatchObject(GOOD);
        // A quiet source is verified in full.
        expect(await run(undefined, { verify: true })).toMatchObject({ status: "success", error: null });
    });

    // /etc/shadow has mode 0000 on some systems. A disk that cannot store that
    // on the side got it as the mode of the backup, which nobody could restore.
    it("on a disk without attributes the owner can read every file, and nobody else more than at the source", async () => {
        await chmod(join(src, "a"), 0o600);
        await backup();
        await chmod(join(src, "a"), 0o000);
        await chmod(join(src, "b"), 0o040);
        const report = await backup(async (call, run) => {
            const result = await run();
            const refused = `rsync: [receiver] failed to write xattr rsync.%stat for "${archive}/x": Operation not supported (45)`;
            return call === 1 ? { ...result, exitCode: 23, stderr: refused } : result;
        });
        expect(report.status).toBe("warning");
        const saved = join(archive, (await complete())[1]);
        const modes = await Promise.all(["a", "b"].map(async (name) => (await stat(join(saved, name))).mode & 0o777));
        expect(modes).toEqual([0o400, 0o440]);
        expect(await contents((await complete())[1])).toEqual(GOOD);
    });

    // Cut off at its first quote, the name left the whole of `docs` out.
    it("an unreadable file with quotes in its name costs only itself when an interrupted run resumes", async () => {
        await mkdir(join(src, "docs"));
        await writeFile(join(src, "docs", "report"), "report");
        await writeFile(join(src, "docs", '"Quoted".pdf'), "x");
        await chmod(join(src, "docs", '"Quoted".pdf'), 0o000);
        await dieHalfway();
        const report = await backup();
        expect(report.status).toBe("warning");
        expect(report.skippedFiles).toEqual([join(src, "docs", '"Quoted".pdf')]);
        expect(await contents((await complete())[0])).toEqual({ ...GOOD, "docs/report": "report" });
    });

    // What a Mac volume does with README and readme: rsync writes the second
    // over the first, counts two files and exits 0.
    it("a file the disk merged into another one makes the snapshot incomplete", async () => {
        const ignoresCase = existsSync(join(root, "SRC"));
        const report = await backup(async (_call, run) => {
            const result = await run();
            const [partial] = (await readdir(archive)).filter((name) => name.endsWith(".partial"));
            await rm(join(archive, partial, "b"));
            return result;
        });
        // A disk that keeps them apart is not walked at all, except on a Mac,
        // where accents are merged on every disk.
        const merges = ignoresCase || process.platform === "darwin";
        expect(report.status).toBe(merges ? "warning" : "success");
        expect(report.mergedNames).toBe(merges ? 1 : undefined);
    });

    it("a half-copied file goes away even when the pass that should delete it hits an unreadable directory", async () => {
        await dieHalfway();
        const report = await backup(async (call, run) => {
            if (call === 1) {
                await rm(join(src, "a"));
                await mkdir(join(src, "closed"));
                await chmod(join(src, "closed"), 0o000);
                return { ...(await run()), exitCode: 24, stderr: `file has vanished: "${src}/a"` };
            }
            return run();
        });
        expect(report.status).toBe("warning");
        expect(report.skippedFiles[0]).toMatch(/\/src\/closed$/);
        const { a: _a, ...rest } = GOOD;
        expect(await contents((await complete())[0])).toEqual(rest);
    });

    // Copied out of an archive with `cp` or Finder, a file has the record of --fake-super with it. This one says that it
    // is a pipe: it was not in the backup, under "Success".
    it.skipIf(process.platform !== "darwin")("the record of another backup on a file at the source is only an attribute", async () => {
        const record = async (path: string, value: string) => exec("/usr/bin/xattr", ["-w", "rsync.%stat", value, path]);
        await record(join(src, "a"), "10000 0,0 0:0");
        await record(join(src, "b"), "100600 0,0 12:34");
        await record(join(src, "c"), "nonsense");
        await chmod(join(src, "b"), 0o640);
        expect(await backup()).toMatchObject({ status: "success", error: null });
        const [name] = await complete();
        expect(await contents(name)).toEqual(GOOD);
        expect((await stat(join(archive, name, "b"))).mode & 0o777).toBe(0o640);
        // An archive can be the source of a mirror, and these records are all it has of its owners and modes.
        await rm(join(archive, name), { recursive: true });
        await mirror(undefined, { xattrs: true });
        const { stdout } = await exec("/usr/bin/xattr", ["-p", "rsync.%stat", join(archive, "b")]);
        expect(stdout.trim()).toBe("100600 0,0 12:34");
    });

    // Something always comes and goes on a machine that is in use. Asking for a
    // pass that loses nothing threw the unfinished backup away on every run, so
    // a first backup that takes more than one run never got done.
    it("a busy source: every pass loses other files, and the interrupted run is still finished", async () => {
        for (let i = 0; i < 6; i += 1) {
            await writeFile(join(src, `busy${i}`), `good busy${i}`);
        }
        await dieHalfway();
        const [before] = await readdir(archive);
        await writeFile(join(archive, before, "sent"), "x");
        let passes = 0;
        const report = await backup(async (call, run) => {
            passes = call;
            // Listed, then gone before its turn, and one more that nobody may read.
            await rm(join(src, `busy${call}`));
            await chmod(join(src, call === 1 ? "a" : "b"), 0o000);
            const result = await run();
            return { ...result, exitCode: result.exitCode === 0 ? 24 : 23, stderr: `${result.stderr}\nfile has vanished: "${src}/busy${call}"` };
        });
        expect(report.status).toBe("warning");
        // Without `a`, then one that copies every name of a file by itself, and
        // one that takes back what only seemed to be gone.
        expect(passes).toBe(4);
        const saved = await contents((await complete())[0]);
        // The half of `a` is gone. `b` became unreadable after the first pass had
        // it: whole, and nothing to report.
        expect(saved).toEqual({ b: "good b", c: "good c", "sub/d": "good sub/d", busy0: "good busy0", busy5: "good busy5" });
        expect(report.skippedFiles.map((path) => path.slice(src.length))).toEqual(["/a"]);
    });

    // rsync deletes nothing in a pass that met a folder it may not list, and a
    // later pass meets the next one.
    it("a half-copied file goes away although every pass finds another folder it may not list", async () => {
        for (const name of ["closed1", "closed2"]) {
            await mkdir(join(src, name));
        }
        await dieHalfway();
        const sent = await stat(join(archive, (await readdir(archive))[0], "b"));
        const report = await backup(async (call, run) => {
            await rm(join(src, "a"), { force: true });
            await chmod(join(src, `closed${Math.min(call, 2)}`), 0o000);
            return run();
        });
        expect(report.status).toBe("warning");
        const { a: _a, ...rest } = GOOD;
        const [saved] = await complete();
        expect(await contents(saved)).toEqual(rest);
        // The same file, not another copy: it did not start over.
        expect((await stat(join(archive, saved, "b"))).ino).toBe(sent.ino);
    });

    // Every interruption of a first backup threw away what had been sent.
    it("the first backup of a source with hard links is resumed, not started over", async () => {
        await link(join(src, "b"), join(src, "b-too"));
        await dieHalfway();
        const [partial] = await readdir(archive);
        await writeFile(join(archive, partial, "sent"), "x");
        let resumed = false;
        const report = await backup(async (_call, run) => {
            const [now] = await readdir(archive).then((names) => names.filter((name) => name.endsWith(".partial")));
            resumed ||= now !== undefined && existsSync(join(archive, now, "sent"));
            return run();
        });
        expect(resumed).toBe(true);
        expect(report.status).toBe("success");
        expect(await contents((await complete())[0])).toEqual({ ...GOOD, "b-too": "good b" });
    });

    // Resume, refuse, fail to delete, and the same again on every later run.
    it("a read-only directory in the unfinished run does not stop the backups that follow", async () => {
        await chmod(join(src, "sub"), 0o555);
        await writeFile(join(src, "closed"), "x");
        await chmod(join(src, "closed"), 0o000);
        const died = await backup(async (_call, run) => ({ ...(await run()), exitCode: 12 }));
        expect(died.status).toBe("failed");
        for (const count of [1, 2]) {
            expect((await backup()).status).toBe("warning");
            const names = await complete();
            expect(names).toHaveLength(count);
            expect(await contents(names[count - 1])).toEqual(GOOD);
        }
    });

    it("an empty source - an unmounted disk - never becomes a snapshot once there is history", async () => {
        await backup();
        await rm(src, { recursive: true });
        await mkdir(src);
        const report = await backup();
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("content-collapse");
        expect(report.error).toContain("the source is EMPTY");
        const names = await complete();
        expect(names).toHaveLength(1);
        expect(await contents(names[0])).toEqual(GOOD);
    });

    // Nothing to compare with yet, and what the first run had sent was deleted.
    it("an empty source does not empty an unfinished first backup", async () => {
        await dieHalfway();
        const [partial] = await readdir(archive);
        await rename(src, `${src}.away`);
        await mkdir(src);
        const report = await backup();
        expect(report).toMatchObject({ status: "failed", reason: "content-collapse", error: expect.stringContaining("an unfinished backup of it has files") });
        expect(await complete()).toEqual([]);
        const [kept] = await readdir(archive);
        expect(kept).not.toBe(partial);
        expect(await readdir(join(archive, kept))).toEqual(["a", "b", "c"]);
        // The disk is back.
        await rm(src, { recursive: true });
        await rename(`${src}.away`, src);
        expect((await backup()).status).toBe("success");
        expect(await contents((await complete())[0])).toEqual(GOOD);
    });

    // Waits out the real pause before a retry.
    it("an empty source is not saved either when its disk goes between two passes of the first run", async () => {
        const report = await backup(
            async (call, run) => {
                const result = await run();
                if (call > 1) {
                    return result;
                }
                await rm(src, { recursive: true });
                await mkdir(src);
                return { ...result, exitCode: 12, stdout: "" };
            },
            {},
            {},
            2,
        );
        expect(report).toMatchObject({ status: "failed", reason: "content-collapse" });
        expect(await complete()).toEqual([]);
    }, 60_000);

    it.each([1, 3])("a source of %i files that nobody may read is a failure, not an empty snapshot", async (files) => {
        await rm(src, { recursive: true });
        await mkdir(src);
        const names = ["x", "y", "z"].slice(0, files);
        for (const name of names) {
            await writeFile(join(src, name), "good", { mode: 0o000 });
        }
        const report = await backup();
        expect(report.status).toBe("failed");
        expect(report.error).toMatch(/^nothing could be copied: .*\/x.* - nothing was saved$/);
        expect(report.skippedFiles).toHaveLength(files);
        expect(await complete()).toEqual([]);
        // One of them can be read: that is a backup, with something missing.
        await writeFile(join(src, "readable"), "good");
        expect((await backup()).status).toBe("warning");
    });

    // 24 dumps in 3 folders that nobody could read any more: every day three empty folders became the newest backup.
    it("folders alone are no backup of files that nobody may read, for a snapshot and a mirror", async () => {
        await rm(src, { recursive: true });
        await mkdir(join(src, "db", "old"), { recursive: true });
        await mkdir(join(src, "mail"));
        const dumps = ["db/a", "db/old/b", "mail/c"].map((name) => join(src, name));
        for (const dump of dumps) {
            await writeFile(dump, "good", { mode: 0o000 });
        }
        const report = await backup();
        expect(report).toMatchObject({ status: "failed", error: expect.stringMatching(/^nothing could be copied: .* - nothing was saved$/) });
        expect(await complete()).toEqual([]);
        expect(await mirror(undefined, {}, { override: true })).toMatchObject({ status: "failed", error: expect.stringMatching(/ - the copy was not updated$/) });
        // A symlink is something that somebody can miss, and so is one file.
        await symlink("nowhere", join(src, "mail", "link"));
        expect((await backup()).status).toBe("warning");
        await rm(join(src, "mail", "link"));
        await chmod(dumps[1], 0o600);
        expect(await backup()).toMatchObject({ status: "warning", stored: 5 });
        // Only folders, and nothing missing: whoever deleted the files left them.
        await Promise.all(dumps.map((dump) => rm(dump)));
        expect(await backup()).toMatchObject({ status: "failed", error: expect.stringContaining("the source has NO FILES, only empty folders, while there are earlier backups of it") });
    });

    // The first pass links every unchanged file to the snapshot before it, and the next one gave the file its new mode there too.
    it.each(["a dropped link", "the second copy of verify"])("what changes at the source between two passes changes nothing in an older snapshot (%s)", async (what) => {
        await utimes(join(src, "a"), new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
        expect((await backup()).status).toBe("success");
        const [first] = await complete();
        const attributes = async (): Promise<unknown[]> => {
            const { mode, mtimeMs } = await stat(join(archive, first, "a"));
            return [mode & 0o777, mtimeMs, await readFile(join(archive, first, "a"), "utf8")];
        };
        const before = await attributes();
        await writeFile(join(src, "new"), "new");
        const report = await backup(
            async (call, run) => {
                const result = await run();
                if (call === 1) {
                    await chmod(join(src, "a"), 0o600);
                    await utimes(join(src, "a"), new Date(), new Date());
                    await writeFile(join(src, "new"), "newer");
                }
                return call === 1 && what === "a dropped link" ? { ...result, exitCode: 12 } : result;
            },
            { verify: what !== "a dropped link" },
            {},
            2,
        );
        expect(report.status).toBe("success");
        expect(await attributes()).toEqual(before);
        const last = (await complete()).at(-1) ?? "";
        expect((await stat(join(archive, last, "a"))).mode & 0o777).toBe(0o600);
    });

    // A folder for each machine with its disk image in it. The images went, and the mirror deleted its copies under
    // "Success"; the archive had nothing left either once retention had taken the last snapshot with files.
    it.each([true, false])("folders without a file are an EMPTY source, for a snapshot and a mirror (looked at before the copy: %s)", async (before) => {
        await rm(src, { recursive: true });
        const images = ["web", "db", "mail", "git", "nas"].map((name) => join(src, name, "disk.img"));
        for (const image of images) {
            await mkdir(dirname(image), { recursive: true });
            await writeFile(image, "image");
        }
        expect((await backup()).status).toBe("success");
        const [good] = await complete();
        await Promise.all(images.map((image) => rm(image)));
        const refused = { status: "failed", reason: "content-collapse", error: expect.stringContaining("the source has NO FILES, only empty folders,") as string };
        expect(await backup(undefined, {}, before ? { dryRun: true } : {})).toMatchObject(refused);
        expect(await complete()).toEqual([good]);
        expect(await mirror()).toMatchObject({ ...refused, error: expect.stringContaining("the source has NO FILES, only empty folders, and mirroring that deletes the whole copy") });
        expect(await complete()).toEqual([good]);
    });

    it("a folder that nobody may look into is not all of it", async () => {
        await rm(src, { recursive: true });
        await mkdir(join(src, "locked"), { recursive: true });
        await chmod(join(src, "locked"), 0);
        expect(await backup()).toMatchObject({ status: "failed", error: expect.stringContaining("nothing could be copied: ") });
        await writeFile(join(src, "a"), "good");
        expect((await backup()).status).toBe("warning");
        await chmod(join(src, "locked"), 0o700);
    });

    // As a warning it counted as the last backup, and the empty copy was then
    // taken for an unmounted disk by every run after the permissions were fixed.
    it("a mirror whose source nobody may read is a failure, until somebody may", async () => {
        await rm(src, { recursive: true });
        await mkdir(src);
        await writeFile(join(src, "dump.sql"), "good", { mode: 0o000 });
        const report = await mirror();
        expect(report).toMatchObject({ status: "failed", error: expect.stringMatching(/^nothing could be copied: .*dump\.sql.* - the copy was not updated$/) });
        await chmod(join(src, "dump.sql"), 0o600);
        expect((await mirror()).status).toBe("success");
        expect(await readFile(join(archive, "dump.sql"), "utf8")).toBe("good");
    });

    // It is left out of the last pass, whose count then says the source is empty.
    it("a source of one file that cannot be copied intact is not called empty", async () => {
        await rm(src, { recursive: true });
        await mkdir(src);
        await writeFile(join(src, "db"), "good");
        await backup();
        await writeFile(join(src, "db"), "changed");
        const report = await backup(async (call, run) => {
            const result = await run();
            return call > 1 ? result : { ...result, exitCode: 23, stderr: "ERROR: db failed verification -- update retained.\n" };
        });
        expect(report).toMatchObject({ status: "failed", reason: null });
        expect(report.error).toContain("nothing could be copied: ");
        expect(await complete()).toHaveLength(1);
    });

    it.each(["plain.db", "odd [name]*?\\.db", "sub/caf\u00e9.db"])(
        "a file rsync left damaged (%s) is removed again and reported, the rest is saved",
        async (name) => {
            await writeFile(join(src, name), "0123456789");
            // rsync escapes the bytes it does not print.
            const printed = [...Buffer.from(name)].map((byte) => (byte < 128 ? String.fromCharCode(byte) : `\\#${byte.toString(8)}`)).join("");
            const report = await backup(async (call, run) => {
                const result = await run();
                if (call > 1) {
                    return result;
                }
                // Measured on rsync 3.4.4: "discarded", yet the damaged copy is there, at full size.
                const [partial] = (await readdir(archive)).filter((entry) => entry.endsWith(".partial"));
                await writeFile(join(archive, partial, name), "01234\0\0\0\0\0");
                return {
                    ...result,
                    exitCode: 23,
                    stderr:
                        `rsync: [sender] read errors mapping "${src}/${printed}": Input/output error (5)\n` +
                        `ERROR: ${printed} failed verification -- update discarded.\n` +
                        "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1356) [sender=3.4.4]",
                };
            });
            expect(report.status).toBe("warning");
            expect(report.skippedFiles).toEqual([name]);
            expect(await contents((await complete())[0])).toEqual(GOOD);
        },
    );

    it("an unreadable file leaves every other file in the snapshot, and older snapshots untouched", async () => {
        await backup();
        await writeFile(join(src, "a"), "newer a");
        await chmod(join(src, "b"), 0o000);
        await writeFile(join(src, "new"), "x");
        await chmod(join(src, "new"), 0o000);
        const report = await backup();
        expect(report.status).toBe("warning");
        const [first, second] = await complete();
        expect(await contents(first)).toEqual(GOOD);
        const saved = await contents(second);
        expect(saved.a).toBe("newer a");
        expect(saved.new).toBeUndefined();
    });
});
