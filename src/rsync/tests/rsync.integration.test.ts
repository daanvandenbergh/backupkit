/**
 * Local-to-local integration checks against a REAL rsync binary: proves the
 * built argv actually transfers, resumes the link-dest chain with hardlinks,
 * and that estimate mode writes nothing. No ssh, no network, tmpdirs only.
 * Skips loudly when no rsync >= 3.2.5 is installed locally.
 */

import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exec } from "../../exec/exec.js";
import { Logger } from "../../shared/logger.js";
import { dryRunStats, type ExecFn, probeLocalRsync, runTransfer, type TransferSpec, verifyTransfer } from "../rsync.js";

let rsyncProbe: { bin: string; version: string } | null = null;
try {
    rsyncProbe = await probeLocalRsync(null);
} catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[rsync integration] SKIPPED - no usable local rsync: ${(error as Error).message}`);
}

const silentLog = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

/** Build a local-to-local spec into the given partial directory. */
function spec(src: string, dstPartial: string, overrides?: Partial<TransferSpec>): TransferSpec {
    return {
        src: { kind: "local", path: src },
        dst: { kind: "local", path: dstPartial },
        options: {
            compress: false,
            bwlimit: null,
            ioTimeoutSec: 600,
            xattrs: false,
            preserveOwnership: true,
            preserveDevices: false,
            remoteRsyncBin: null,
        },
        exclude: [],
        sshTokens: [],
        linkDestBase: null,
        fakeSuper: false,
        ...overrides,
    };
}

describe.skipIf(rsyncProbe === null)("rsync integration (real local rsync)", () => {
    let root = "";
    let srcDir = "";
    let storeDir = "";

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-rsync-"));
        srcDir = join(root, "src");
        storeDir = join(root, "store", "web");
        await mkdir(join(srcDir, "sub"), { recursive: true });
        await mkdir(join(srcDir, "cache"), { recursive: true });
        await mkdir(storeDir, { recursive: true });
        await writeFile(join(srcDir, "a.txt"), "alpha v1\n");
        await writeFile(join(srcDir, "sub", "b.txt"), "beta\n");
        await writeFile(join(srcDir, "we ird $file'name.txt"), "hostile name\n");
        await writeFile(join(srcDir, "cache", "junk.tmp"), "excluded\n");
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it("first snapshot: transfers content byte-identically and honors excludes", async () => {
        const partial = join(storeDir, "2026-08-10T031500Z.partial");
        const bin = rsyncProbe as { bin: string };
        const result = await runTransfer({ rsyncBin: bin.bin, spec: spec(srcDir, partial, { exclude: ["cache/"] }), retryAttempts: 5, log: silentLog });
        expect(result.status).toBe("success");
        expect(result.attempts).toHaveLength(1);
        expect(result.stats?.filesTransferred).toBeGreaterThan(0);
        await rename(partial, join(storeDir, "2026-08-10T031500Z"));
        const snap = join(storeDir, "2026-08-10T031500Z");
        expect(await readFile(join(snap, "a.txt"), "utf8")).toBe("alpha v1\n");
        expect(await readFile(join(snap, "sub", "b.txt"), "utf8")).toBe("beta\n");
        expect(await readFile(join(snap, "we ird $file'name.txt"), "utf8")).toBe("hostile name\n");
        expect(existsSync(join(snap, "cache"))).toBe(false);
    }, 30_000);

    /**
     * The --delete-excluded promise, and the reason it is not left to rsync's
     * default: an exclude added AFTER a path was already backed up must purge
     * that path from the destination. rsync's default protects an excluded file
     * on the receiver from the delete scan, so without --delete-excluded the
     * stale copy below survives every future run and the exclude reads as
     * silently broken. Mirror-shaped (destination IS the tree), because that is
     * the mode where the destination outlives a single run.
     */
    it("mirror re-run: an exclude purges the copy already in the destination", async () => {
        const bin = (rsyncProbe as { bin: string }).bin;
        const mirror = join(root, "mirror");
        // First run, no excludes: the whole tree lands, cache/ included.
        await runTransfer({ rsyncBin: bin, spec: spec(srcDir, mirror), retryAttempts: 5, log: silentLog });
        expect(existsSync(join(mirror, "cache", "junk.tmp"))).toBe(true);

        // A file the source never had, to prove plain --delete still works too.
        await writeFile(join(mirror, "stale.txt"), "gone next run\n");

        const result = await runTransfer({
            rsyncBin: bin,
            spec: spec(srcDir, mirror, { exclude: ["cache/"] }),
            retryAttempts: 5,
            log: silentLog,
        });
        expect(result.status).toBe("success");
        expect(existsSync(join(mirror, "cache"))).toBe(false);
        expect(existsSync(join(mirror, "stale.txt"))).toBe(false);
        expect(await readFile(join(mirror, "a.txt"), "utf8")).toBe("alpha v1\n");
    }, 30_000);

    // The account on a push server is not root: it cannot remove a file from a
    // directory that is read-only, so a Go module cache in the source made every
    // snapshot undeletable and retention freed nothing.
    it("a read-only directory pushed to a server can be deleted there again", async () => {
        const bin = (rsyncProbe as { bin: string }).bin;
        await chmod(join(srcDir, "sub"), 0o555);
        // ssh, without the network: drops the host and runs the command here.
        const ssh = join(root, "ssh");
        await writeFile(ssh, `#!/bin/sh\nshift\nPATH="${dirname(bin)}:$PATH" exec sh -c "$*"\n`, { mode: 0o755 });
        const partial = join(storeDir, "2026-08-10T031500Z.partial");
        const push = spec(srcDir, partial, {
            dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: partial },
            sshTokens: [ssh],
        });
        try {
            const result = await runTransfer({ rsyncBin: bin, spec: push, retryAttempts: 1, log: silentLog });
            expect(result.status).toBe("success");
            expect((await stat(join(partial, "sub"))).mode & 0o777).toBe(0o755);
            await rm(partial, { recursive: true });
            expect(existsSync(partial)).toBe(false);
        } finally {
            await chmod(join(srcDir, "sub"), 0o755);
        }
    }, 30_000);

    it("second snapshot: unchanged files hardlink into --link-dest, changed files diverge", async () => {
        const bin = (rsyncProbe as { bin: string }).bin;
        const firstPartial = join(storeDir, "2026-08-10T031500Z.partial");
        await runTransfer({ rsyncBin: bin, spec: spec(srcDir, firstPartial), retryAttempts: 5, log: silentLog });
        const first = join(storeDir, "2026-08-10T031500Z");
        await rename(firstPartial, first);

        await writeFile(join(srcDir, "a.txt"), "alpha v2 - changed\n");
        const secondPartial = join(storeDir, "2026-08-10T041500Z.partial");
        const result = await runTransfer({
            rsyncBin: bin,
            spec: spec(srcDir, secondPartial, { linkDestBase: "2026-08-10T031500Z" }),
            retryAttempts: 5,
            log: silentLog,
        });
        expect(result.status).toBe("success");
        const second = join(storeDir, "2026-08-10T041500Z");
        await rename(secondPartial, second);

        const unchangedFirst = await stat(join(first, "sub", "b.txt"));
        const unchangedSecond = await stat(join(second, "sub", "b.txt"));
        expect(unchangedSecond.ino).toBe(unchangedFirst.ino);

        const changedFirst = await stat(join(first, "a.txt"));
        const changedSecond = await stat(join(second, "a.txt"));
        expect(changedSecond.ino).not.toBe(changedFirst.ino);
        expect(await readFile(join(second, "a.txt"), "utf8")).toBe("alpha v2 - changed\n");
        expect(await readFile(join(first, "a.txt"), "utf8")).toBe("alpha v1\n");
    }, 30_000);

    describe("a file with two names that changed and cannot be read any more", () => {
        /** rsync for real, but never for ever. */
        const limited: ExecFn = (bin, args, options) => exec(bin, args, { ...options, timeoutMs: 10_000 });
        const older = "2026-08-10T031500Z";
        const newer = "2026-08-10T041500Z.partial";

        beforeEach(async () => {
            await link(join(srcDir, "a.txt"), join(srcDir, "sub", "z.txt"));
            const bin = (rsyncProbe as { bin: string }).bin;
            for (const dir of [join(storeDir, older), join(root, "mirror")]) {
                await runTransfer({ rsyncBin: bin, spec: spec(srcDir, dir), retryAttempts: 1, log: silentLog });
            }
            await writeFile(join(srcDir, "a.txt"), "alpha v2 - changed\n");
        });

        // rsync waited for ever with the second name, and --timeout did not end it.
        it.skipIf(process.getuid?.() === 0).each(["snapshot", "mirror"])("the run ends, and names both (%s)", async (mode) => {
            await chmod(join(srcDir, "a.txt"), 0);
            const target =
                mode === "mirror"
                    ? { spec: spec(srcDir, join(root, "mirror"), { mirror: { maxDelete: 1 } }) }
                    : { spec: spec(srcDir, join(storeDir, newer), { linkDestBase: older }), staging: { resumed: false, discard: async () => undefined } };
            const result = await runTransfer({ rsyncBin: (rsyncProbe as { bin: string }).bin, ...target, retryAttempts: 1, log: silentLog, execFn: limited });
            expect(result).toMatchObject({ status: "warning", skippedFiles: [join(srcDir, "a.txt"), join(srcDir, "sub", "z.txt")] });
            if (mode === "mirror") {
                expect(await readFile(join(root, "mirror", "sub", "z.txt"), "utf8")).toBe("alpha v1\n");
            }
        }, 30_000);

        // Nothing is sent in a dry run, but rsync gives up on a name all the
        // same when it may not look into its folder in the copy.
        it.skipIf(process.getuid?.() === 0)("a look at the source ends when the copy has a closed folder", async () => {
            const rsyncBin = (rsyncProbe as { bin: string }).bin;
            const target = spec(srcDir, join(root, "mirror"), { mirror: { maxDelete: 1 } });
            await rm(join(root, "mirror", "a.txt"));
            await chmod(join(root, "mirror", "sub"), 0);
            const stats = await dryRunStats({ rsyncBin, spec: target, log: silentLog, execFn: limited }).finally(() => chmod(join(root, "mirror", "sub"), 0o755));
            expect(stats.totalFiles).toBeGreaterThan(0);
        }, 30_000);

        // One name goes away in the first pass; the other one was silently left out.
        it("the name that is left is copied when the first one goes away", async () => {
            let passes = 0;
            const vanishing: ExecFn = async (bin, args, options) => {
                passes += 1;
                const result = await limited(bin, args, options);
                if (passes > 1) {
                    return result;
                }
                // What such a pass leaves: neither name, and one line.
                await rm(join(srcDir, "a.txt"));
                await rm(join(storeDir, newer, "a.txt"));
                await rm(join(storeDir, newer, "sub", "z.txt"));
                return { ...result, exitCode: 24, stderr: `file has vanished: "${join(srcDir, "a.txt")}"\n` };
            };
            const result = await runTransfer({
                rsyncBin: (rsyncProbe as { bin: string }).bin,
                spec: spec(srcDir, join(storeDir, newer), { linkDestBase: older }),
                staging: { resumed: false, discard: async () => undefined },
                retryAttempts: 1,
                log: silentLog,
                execFn: vanishing,
            });
            expect(result.status).toBe("success");
            expect(await readFile(join(storeDir, newer, "sub", "z.txt"), "utf8")).toBe("alpha v2 - changed\n");
        }, 30_000);

        it("names copied one by one are one file again at the end", async () => {
            let passes = 0;
            const result = await runTransfer({
                rsyncBin: (rsyncProbe as { bin: string }).bin,
                spec: spec(srcDir, join(root, "mirror"), { mirror: { maxDelete: 1 } }),
                retryAttempts: 1,
                log: silentLog,
                // The first pass gives up on both, as in the test above.
                execFn: async (bin, args, options) => {
                    passes += 1;
                    if (passes > 1) {
                        return limited(bin, args, options);
                    }
                    const idle = await limited(bin, [...args.slice(0, -2), "--dry-run", ...args.slice(-2)], options);
                    return { ...idle, exitCode: 24, stderr: `file has vanished: "${join(srcDir, "other")}"\n` };
                },
            });
            expect(result.status).toBe("success");
            const [a, z] = await Promise.all(["a.txt", "sub/z.txt"].map((name) => stat(join(root, "mirror", name))));
            expect(a.ino).toBe(z.ino);
            expect(await readFile(join(root, "mirror", "a.txt"), "utf8")).toBe("alpha v2 - changed\n");
        }, 30_000);
    });

    // rsync leaves whatever the copy has under the name of a pipe.
    it.each(["resumed", "mirror"])("a file that became a pipe is not kept as it was (%s)", async (kind) => {
        const bin = (rsyncProbe as { bin: string }).bin;
        const copy = join(storeDir, "2026-08-10T031500Z.partial");
        const target = spec(srcDir, copy, kind === "mirror" ? { mirror: { maxDelete: 9 } } : {});
        await runTransfer({ rsyncBin: bin, spec: target, retryAttempts: 1, log: silentLog });
        await writeFile(join(copy, "a.txt"), "half of the old fi");
        await rm(join(srcDir, "a.txt"));
        await rm(join(srcDir, "sub"), { recursive: true });
        for (const name of ["a.txt", "sub"]) {
            expect((await exec("mkfifo", [join(srcDir, name)])).exitCode).toBe(0);
        }
        const staging = { resumed: true, discard: async () => undefined };
        const result = await runTransfer({ rsyncBin: bin, spec: target, retryAttempts: 1, log: silentLog, ...(kind === "mirror" ? {} : { staging }) });
        expect(result.status).toBe("success");
        expect(existsSync(join(copy, "a.txt"))).toBe(false);
        expect(existsSync(join(copy, "sub"))).toBe(false);
        expect(existsSync(join(copy, "cache", "junk.tmp"))).toBe(true);
        expect(await verifyTransfer({ rsyncBin: bin, spec: target, transferred: result, log: silentLog })).toEqual([]);
    }, 30_000);

    it("estimate mode reports a delta without creating the partial", async () => {
        const bin = (rsyncProbe as { bin: string }).bin;
        const partial = join(storeDir, "2026-08-10T031500Z.partial");
        const stats = await dryRunStats({ rsyncBin: bin, spec: spec(srcDir, partial), log: silentLog });
        expect(stats.totalTransferredSize).toBeGreaterThan(0);
        expect(stats.totalFiles).toBeGreaterThan(0);
        expect(existsSync(partial)).toBe(false);
    }, 30_000);
});
