/**
 * The promise a backup tool lives by, proven against the REAL rsync binary: a
 * directory with a complete snapshot name never holds half-copied, damaged or
 * missing data without saying so. The engine pipeline, the local store and the
 * transfer loop all run for real over temp directories; the only thing faked is
 * WHEN rsync gets interrupted. Scripted-exit-code tests cannot replace this:
 * the bugs behind it were all in what rsync leaves on disk, not in its codes.
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exec, type ExecOptions, type ExecResult } from "../../exec/exec.js";
import { dryRunStats, probeLocalRsync, runTransfer } from "../../rsync/rsync.js";
import { LocalSnapshotStore } from "../../snapshots/internal/local-store.js";
import { runMirror, runTarget } from "../internal/target-runner.js";
import type { TargetRunReport } from "../types.js";
import { captureLogger, makeTarget } from "./fakes.js";

const rsync = await probeLocalRsync(null).catch(() => null);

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
    async function backup(interfere: Interference = (_call, run) => run()): Promise<TargetRunReport> {
        clock += 86_400_000;
        const { log } = captureLogger("error");
        let calls = 0;
        const execFn = (bin: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult> => {
            calls += 1;
            return interfere(calls, () => exec(bin, args, options));
        };
        const target = makeTarget({
            source: src,
            destination: archive,
            src: { kind: "local", path: src },
            dst: { kind: "local", path: archive },
            retry: { attempts: 1 },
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
            previousStats: async () => null,
            previousHistory: async () => null,
        });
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
        const { log } = captureLogger("error");
        const live = { kind: "local", path: archive } as const;
        const target = makeTarget({ mode: "mirror", source: src, destination: archive, src: { kind: "local", path: src }, dst: live });
        let transfers = 0;
        const report = await runMirror(target, {
            log,
            now: () => new Date(clock),
            rsyncBin: (rsync as { bin: string }).bin,
            sshTokens: [],
            env: undefined,
            transfer: runTransfer,
            estimate: dryRunStats,
            execFn: async (bin, args, options) => {
                const result = await exec(bin, args, options);
                if (args.includes("--dry-run")) {
                    return result;
                }
                transfers += 1;
                await rename(src, `${src}-unplugged`);
                await mkdir(src);
                return {
                    ...result,
                    exitCode: 23,
                    stderr: `rsync: [sender] read errors mapping "${src}/a": Input/output error (5)\nfile has vanished: "${src}/a"`,
                };
            },
            previousStats: async () => null,
            lastRunAt: async () => null,
        });
        expect(report.status).toBe("failed");
        expect(transfers).toBe(1);
        expect((await readdir(archive)).sort()).toEqual(["a", "b", "c", "sub"]);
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
