import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecResult } from "../../exec/exec.js";
import { Logger, type LogStream } from "../../shared/logger.js";
import type { Endpoint } from "../../shared/types.js";
import {
    dryRunStats,
    runTransfer,
    type ExecFn,
    type TransferAttempt,
    type TransferSpec,
} from "../rsync.js";
import { TransferError } from "../../shared/errors.js";

/** A parsable stats2 stdout for successful attempts. */
const STATS_OUT = [
    "Number of files: 100 (reg: 90, dir: 10)",
    "Number of regular files transferred: 12",
    "Total transferred file size: 4,096 bytes",
].join("\n");

/** Build one ExecResult with success defaults. */
function res(overrides?: Partial<ExecResult>): ExecResult {
    return {
        exitCode: 0,
        signal: null,
        stdout: STATS_OUT,
        stderr: "",
        timedOut: false,
        durationMs: 41,
        truncated: false,
        ...overrides,
    };
}

/** A queued fake exec: call n gets results[n] (last repeats); records every call. */
function queuedExec(results: ExecResult[]): {
    fn: ExecFn;
    calls: { bin: string; args: readonly string[] }[];
} {
    const calls: { bin: string; args: readonly string[] }[] = [];
    const fn: ExecFn = async (bin, args) => {
        calls.push({ bin, args });
        return results[Math.min(calls.length - 1, results.length - 1)];
    };
    return { fn, calls };
}

/** A logger capturing every emitted line. */
function captureLogger(): { log: Logger; lines: string[] } {
    const lines: string[] = [];
    const sink: LogStream = {
        write(chunk: string) {
            lines.push(chunk);
        },
    };
    return { log: new Logger({ level: "debug", stdout: sink, stderr: sink }), lines };
}

/** A minimal local-to-local spec (retry wiring does not care about endpoints). */
function localSpec(): TransferSpec {
    return {
        src: { kind: "local", path: "/src" } satisfies Endpoint,
        dst: { kind: "local", path: "/store/t/2026-08-10T031500Z.partial" } satisfies Endpoint,
        options: {
            compress: true,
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
    };
}

/** Await settlement while advancing fake timers through every retry delay. */
async function settle<T>(promise: Promise<T>): Promise<{ ok?: T; err?: unknown }> {
    const settled = promise.then(
        (ok) => ({ ok }),
        (err) => ({ err }),
    );
    // 5 transfer delays cap at 300 s * 1.2 jitter each; 2,000,000 ms clears them all.
    await vi.advanceTimersByTimeAsync(2_000_000);
    return settled;
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("runTransfer: retry wiring", () => {
    it("exit 10 then 0 -> exactly 2 attempts, success, both recorded", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 10, stderr: "error in socket IO" }), res()]);
        const { log, lines } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(2);
        expect(outcome.ok).toMatchObject({
            status: "success",
            stats: { filesTransferred: 12, totalFiles: 100, totalTransferredSize: 4096 },
            skippedFiles: [],
        });
        expect(outcome.ok?.attempts.map((a: TransferAttempt) => a.class)).toEqual(["transient", "ok"]);
        expect(lines.filter((l) => l.includes(": retrying ("))).toHaveLength(1);
    });

    it("every attempt reuses the exact same argv - the same .partial destination", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 10 }), res()]);
        const { log } = captureLogger();
        await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
        expect(calls[1].args).toEqual(calls[0].args);
        expect(calls[0].args.at(-1)).toBe("/store/t/2026-08-10T031500Z.partial");
    });

    it("exit 10 five times -> 5 attempts then fatal, attemptLog carries all 5", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 10, stderr: "flaky" })]);
        const { log } = captureLogger();
        const attemptLog: TransferAttempt[] = [];
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn, attemptLog }),
        );
        expect(calls).toHaveLength(5);
        expect(attemptLog).toHaveLength(5);
        expect(outcome.err).toMatchObject({ code: "transfer", exitCode: 10, retriable: true });
    });

    it("retry.attempts 2 -> 2 attempts then fatal", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 10 })]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 2, log, execFn: fn }),
        );
        expect(calls).toHaveLength(2);
        expect(outcome.err).toMatchObject({ code: "transfer" });
    });

    it("255 with a permanent ssh pattern -> exactly 1 attempt, no retry", async () => {
        const { fn, calls } = queuedExec([
            res({ exitCode: 255, stdout: "", stderr: "backup@h: Permission denied (publickey,password)." }),
        ]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(1);
        expect(outcome.err).toMatchObject({ code: "transfer", exitCode: 255, retriable: false });
    });

    it("255 with garbage stderr stays transient and is retried", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 255, stderr: "Connection reset by peer" }), res()]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(2);
        expect(outcome.ok?.status).toBe("success");
    });

    it("255 whose stderr tail holds rsync EACCES lines stays transient and is retried", async () => {
        const stderr = [
            'rsync: [sender] send_files failed to open "/var/www/secret.txt": Permission denied (13)',
            "rsync: [sender] write error: Broken pipe (32)",
            "rsync error: unexplained error (code 255) at io.c(231) [sender=3.4.1]",
        ].join("\n");
        const { fn, calls } = queuedExec([res({ exitCode: 255, stderr }), res()]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(2);
        expect(outcome.ok?.status).toBe("success");
    });

    it("exit 23 -> single attempt, promote with warning, skipped paths extracted with the exclude hint", async () => {
        const stderr = [
            'rsync: [sender] send_files failed to open "/var/www/secret.txt": Permission denied (13)',
            'rsync: [sender] opendir "/var/www/protected" failed: Permission denied (13)',
            "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338)",
        ].join("\n");
        const { fn, calls } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log, lines } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(1);
        expect(outcome.ok).toMatchObject({
            status: "warning",
            skippedFiles: ["/var/www/secret.txt", "/var/www/protected"],
        });
        expect(outcome.ok?.attempts[0].class).toBe("warning");
        expect(lines.some((l) => l.includes("exclude"))).toBe(true);
        // rsync's own reason travels with the path: "fix the permissions" is the
        // wrong advice for a source directory that is not there at all.
        expect(lines.some((l) => l.includes("/var/www/secret.txt (Permission denied)"))).toBe(true);
    });

    it("exit 23 on a source that is not there is a failure, not a backup with one path missing", async () => {
        const stderr = [
            'rsync: [sender] change_dir "/mnt/photos" failed: No such file or directory (2)',
            "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338)",
        ].join("\n");
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(outcome.ok).toBeUndefined();
        expect(outcome.err).toMatchObject({ code: "transfer", exitCode: 23, retriable: false });
        expect(String((outcome.err as Error).message)).toContain("the SOURCE directory could not be entered");
        expect(String((outcome.err as Error).message)).toContain('change_dir "/mnt/photos" failed: No such file or directory');
    });

    it("exit 23 about metadata only: a warning that does not claim any file is missing", async () => {
        const stderr = 'rsync: [generator] failed to set permissions on "/dst/a": Operation not permitted (1)';
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log, lines } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: [] });
        expect(lines.some((l) => l.includes("every file was copied, but some permissions, owners, times or attributes were not"))).toBe(true);
    });

    it("exit 23 caps the extracted paths at 100", async () => {
        const stderr = Array.from(
            { length: 150 },
            (_, i) => `rsync: [sender] send_files failed to open "/f/${i}": Permission denied (13)`,
        ).join("\n");
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(outcome.ok?.skippedFiles).toHaveLength(100);
    });

    it("exit 24 -> a success: the only files missing are ones the source no longer has", async () => {
        const { fn } = queuedExec([res({ exitCode: 24, stderr: 'file has vanished: "/var/www/tmp.x"' })]);
        const { log, lines } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(outcome.ok).toMatchObject({ status: "success", skippedFiles: [] });
        expect(lines.filter((l) => l.includes("WARN"))).toEqual([]);
    });

    // An interrupted pass leaves half-written files under their real names. If
    // a later pass cannot read such a file (23), or it is gone by then (24),
    // the half-written copy is all there is - and it used to be saved inside a
    // snapshot that called itself complete.
    describe("leftovers of an interrupted pass never end up in a snapshot", () => {
        const UNREADABLE = 'rsync: [sender] send_files failed to open "/src/a": Permission denied (13)';
        /** About the destination, so it names nothing a pass could leave out. */
        const TOO_LONG = 'rsync: [receiver] mkstemp "/d/.x.AbCdEf" failed: File name too long (63)';

        /** Run a staged transfer over scripted exit codes; reports every pass and discard in order. */
        async function staged(resumed: boolean, exits: number[], discardFails = false, stderr23 = UNREADABLE) {
            const { fn } = queuedExec(exits.map((exitCode) => res({ exitCode, stderr: exitCode === 23 ? stderr23 : "" })));
            const order: string[] = [];
            const { log } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log,
                    execFn: async (...call) => {
                        const result = await fn(...call);
                        order.push(String(result.exitCode));
                        return result;
                    },
                    staging: {
                        resumed,
                        discard: async () => {
                            order.push("discard");
                            if (discardFails) {
                                throw new Error("rm refused");
                            }
                        },
                    },
                }),
            );
            return { outcome, order };
        }

        it.each([
            { name: "fresh, clean", resumed: false, exits: [0], order: ["0"], status: "success" },
            { name: "resumed, clean", resumed: true, exits: [0], order: ["0"], status: "success" },
            { name: "fresh, unreadable file", resumed: false, exits: [23], order: ["23"], status: "warning" },
            // Always a second pass: an unplugged source disk exits 24 as well.
            { name: "fresh, vanished file", resumed: false, exits: [24, 0], order: ["24", "0"], status: "success" },
            { name: "a live source that never stops losing temp files", resumed: false, exits: [24, 24], order: ["24", "24"], status: "success" },
            { name: "a dropped link in between starts the count over", resumed: false, exits: [24, 12, 24, 0], order: ["24", "12", "24", "0"], status: "success" },
            { name: "resumed, unreadable: once more without it", resumed: true, exits: [23, 0], order: ["23", "0"], status: "warning" },
            { name: "resumed, still unreadable: starts over", resumed: true, exits: [23, 23, 23], order: ["23", "23", "discard", "23"], status: "warning" },
            { name: "resumed, vanished: one more pass", resumed: true, exits: [24, 24], order: ["24", "24"], status: "success" },
            // rsync deletes nothing in a pass that hit an unreadable directory,
            // so the vanished file's leftover is still there after the 23.
            { name: "resumed, vanished then unreadable", resumed: true, exits: [24, 23, 0], order: ["24", "23", "0"], status: "warning" },
            { name: "dropped in this run, then unreadable", resumed: false, exits: [12, 23, 0], order: ["12", "23", "0"], status: "warning" },
            { name: "dropped in this run, then vanished", resumed: false, exits: [12, 24, 0], order: ["12", "24", "0"], status: "success" },
        ])("$name", async ({ resumed, exits, order, status }) => {
            const result = await staged(resumed, exits);
            expect(result.outcome.ok?.status).toBe(status);
            expect(result.order).toEqual(order);
        });

        // Throwing the partial away costs everything sent so far. On a link that
        // drops now and then, doing it for one unreadable file meant no backup
        // ever finished - so only for a line that names nothing to leave out.
        it.each([
            { name: "fresh", resumed: false, exits: [23], order: ["23"] },
            { name: "resumed", resumed: true, exits: [23, 23], order: ["23", "discard", "23"] },
            { name: "again after starting over", resumed: true, exits: [23, 12, 23, 23], order: ["23", "discard", "12", "23", "discard", "23"] },
        ])("a problem that names no source file: $name", async ({ resumed, exits, order }) => {
            const result = await staged(resumed, exits, false, TOO_LONG);
            expect(result.outcome.ok?.status).toBe("warning");
            expect(result.order).toEqual(order);
        });

        it("resumed, metadata only: nothing is in doubt, so nothing is repeated", async () => {
            const result = await staged(true, [23], false, 'rsync: [generator] failed to set times on "/d/a": Operation not permitted (1)');
            expect(result.outcome.ok).toMatchObject({ status: "warning", skippedFiles: [] });
            expect(result.order).toEqual(["23"]);
        });

        it("resumed, a leftover that cannot be deleted: starts over instead of keeping it", async () => {
            const result = await staged(true, [23, 0], false, "rsync: [generator] delete_file: unlink(ro/x) failed: Permission denied (13)");
            expect(result.outcome.ok?.status).toBe("success");
            expect(result.order).toEqual(["23", "discard", "0"]);
        });

        it("a source that is gone keeps what an earlier run already sent", async () => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: 'rsync: [sender] change_dir "/s" failed: No such file or directory (2)' })]);
            let discards = 0;
            const { log } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => void (discards += 1) },
                }),
            );
            expect(outcome.ok).toBeUndefined();
            expect(calls).toHaveLength(1);
            expect(discards).toBe(0);
        });

        /** Run over scripted results and return the outcome, the excludes of every pass, and the discards. */
        async function damagedRun(results: ExecResult[], staged = true) {
            const { fn, calls } = queuedExec(results);
            let discards = 0;
            const { log, lines } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), exclude: ["*.tmp"] },
                    retryAttempts: 5,
                    log,
                    execFn: fn,
                    staging: staged ? { resumed: false, discard: async () => void (discards += 1) } : undefined,
                }),
            );
            const excludes = calls.map((call) => call.args.filter((arg) => arg.startsWith("--exclude=")).map((arg) => arg.slice(10)));
            return { outcome, excludes, discards, lines };
        }
        const damage = (...names: string[]): string => names.map((name) => `ERROR: ${name} failed verification -- update discarded.`).join("\n");

        it("an unreadable file left out of a resumed run is still named, with its reason", async () => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: UNREADABLE }), res()]);
            const { log, lines } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => undefined },
                }),
            );
            expect(calls[1].args).toContain("--exclude=/a");
            expect(outcome.ok?.skippedFiles).toEqual(["/src/a"]);
            expect(lines.some((l) => l.includes("could not read /src/a (Permission denied)"))).toBe(true);
        });

        // The mount point of an unplugged disk is an ordinary empty directory,
        // so the repeated pass ends clean - over nothing.
        it("a repeated pass that finds most of the source gone saves nothing", async () => {
            const { outcome } = await damagedRun([
                res({ exitCode: 24 }),
                res({ stdout: STATS_OUT.replace(/^Number of files: [^\n]*/m, "Number of files: 1 (dir: 1)") }),
            ]);
            expect(outcome.ok).toBeUndefined();
            expect(String((outcome.err as Error).message)).toMatch(/the source had 100 files when this backup started and has 1 now/);
        });

        // A second pass here is a second `--delete` over the live copy, and the
        // usual reason a file fails twice is a disk that is going away.
        it.each([
            damage("db"),
            'rsync: [sender] read errors mapping "/src/db": Input/output error (5)\nfile has vanished: "/src/db"',
        ])("a mirror never repeats a pass for a damaged file: it fails, naming it (%#)", async (stderr) => {
            const { outcome, excludes } = await damagedRun([res({ exitCode: 23, stderr }), res()], false);
            expect(excludes).toEqual([["*.tmp"]]);
            expect(outcome.ok).toBeUndefined();
            expect(String((outcome.err as Error).message)).toContain("ERROR: db failed verification");
        });

        it("a mirror looks at the source again before a retry, not before the first attempt", async () => {
            const order: string[] = [];
            const { fn } = queuedExec([res({ exitCode: 12 }), res({ exitCode: 12 }), res()]);
            const run = (refuseAt: number) =>
                settle(
                    runTransfer({
                        rsyncBin: "/bin/rsync",
                        spec: localSpec(),
                        retryAttempts: 5,
                        log: captureLogger().log,
                        execFn: async (...call) => {
                            order.push("rsync");
                            return fn(...call);
                        },
                        recheck: async () => {
                            order.push("look");
                            if (order.length > refuseAt) {
                                throw new TransferError("source collapsed", { exitCode: null, retriable: false, stderrTail: "" });
                            }
                        },
                    }),
                );
            const outcome = await run(3);
            expect(order).toEqual(["rsync", "look", "rsync", "look"]);
            expect(String((outcome.err as Error).message)).toBe("source collapsed");
        });

        it("stderr too long to read in full is never judged harmless", async () => {
            const { outcome } = await damagedRun([res({ exitCode: 23, stderr: UNREADABLE, truncated: true })]);
            expect(outcome.ok).toBeUndefined();
            expect(String((outcome.err as Error).message)).toContain("more problems than backupkit can read");
        });

        it("a mirror that cannot delete something extra is a warning that names it, not a failure", async () => {
            const stderr = 'rsync: [generator] opendir "/d/.Trashes" failed: Permission denied (13)';
            const { outcome, lines } = await damagedRun([res({ exitCode: 23, stderr })], false);
            expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: [] });
            expect(lines.some((l) => l.includes("could not be deleted from the copy") && l.includes(".Trashes"))).toBe(true);
            expect(lines.some((l) => l.includes("could not read"))).toBe(false);
        });

        it("a damaged file is excluded - ahead of the user's own patterns - and reported", async () => {
            const { outcome, excludes, lines } = await damagedRun([res({ exitCode: 23, stderr: damage("db", "x[1]") }), res()]);
            expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: ["db", "x[1]"] });
            expect(excludes).toEqual([["*.tmp"], ["/db", "/x\\[1]", "*.tmp"]]);
            expect(lines.some((l) => l.includes("could not copy db, x[1] intact"))).toBe(true);
        });

        it("the stats add up over the repeated passes", async () => {
            const { outcome } = await damagedRun([res({ exitCode: 24 }), res()]);
            expect(outcome.ok?.stats).toMatchObject({ filesTransferred: 24, totalTransferredSize: 8192, totalFiles: 100 });
        });

        it("damage reported by a pass that then lost its link is not forgotten by the retry", async () => {
            const { outcome, excludes } = await damagedRun([res({ exitCode: 12, stderr: damage("db") }), res()]);
            expect(outcome.ok?.status).toBe("warning");
            expect(excludes[1]).toEqual(["/db", "*.tmp"]);
        });

        it("one new damaged file per pass ends the run, with nothing left to resume into", async () => {
            const { outcome, excludes, discards } = await damagedRun(
                ["a", "b", "c", "d", "e"].map((name) => res({ exitCode: 23, stderr: damage(name) })),
            );
            expect(outcome.ok).toBeUndefined();
            expect(excludes).toHaveLength(4);
            expect(discards).toBe(1);
            expect(String((outcome.err as Error).message)).toMatch(/a file could not be copied intact.*ERROR: d failed verification/);
        });

        it("a damaged file whose name cannot be placed in the source is never saved", async () => {
            const stderr = 'rsync: [sender] read errors mapping "/elsewhere/db": Input/output error (5)\nfile has vanished: "/elsewhere/db"';
            const { outcome, discards } = await damagedRun([res({ exitCode: 23, stderr }), res()]);
            expect(outcome.ok).toBeUndefined();
            expect(discards).toBe(1);
        });

        it("a leftover that cannot be discarded fails the run instead of being saved", async () => {
            const { outcome, order } = await staged(true, [23, 23], true, TOO_LONG);
            expect(outcome.ok).toBeUndefined();
            expect(String(outcome.err)).toContain("rm refused");
            expect(order).toEqual(["23", "discard"]);
        });
    });

    it("exit 11 (disk) -> single attempt, surfaced as a disk error, never retried", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 11, stderr: "No space left on device (28)" })]);
        const { log } = captureLogger();
        const attemptLog: TransferAttempt[] = [];
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn, attemptLog }),
        );
        expect(calls).toHaveLength(1);
        expect(attemptLog[0].class).toBe("disk");
        // The message now names the actual cause read out of rsync's stderr;
        // the "disk" CLASS is what the retry loop reads, and it is asserted
        // above where it belongs.
        expect(String((outcome.err as Error).message)).toMatch(/filesystem is FULL|disk/);
    });

    it("a signal death is never retried (shutdown path)", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: null, signal: "SIGTERM", stdout: "" })]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        expect(calls).toHaveLength(1);
        expect(outcome.err).toMatchObject({ code: "transfer", exitCode: null, retriable: false });
    });

    it("an already-aborted signal starts no attempt at all", async () => {
        const { fn, calls } = queuedExec([res()]);
        const { log } = captureLogger();
        const controller = new AbortController();
        controller.abort();
        const outcome = await settle(
            runTransfer({
                rsyncBin: "/bin/rsync",
                spec: localSpec(),
                retryAttempts: 5,
                log,
                execFn: fn,
                signal: controller.signal,
            }),
        );
        expect(calls).toHaveLength(0);
        expect(String((outcome.err as Error).message)).toContain("aborted");
    });

    it("stderr tails are sanitized before landing in the attempt record", async () => {
        const { fn } = queuedExec([res({ exitCode: 24, stderr: "line1\nline2\x1b[31mred\x1b[0m" })]);
        const { log } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        const tail = outcome.ok?.attempts[0].stderrTail ?? "";
        expect(tail).not.toMatch(/[\n\x1b]/);
        expect(tail).toContain("line1line2");
    });

    it("a control-char flood cannot blank the stderr tail or hide a permanent needle", async () => {
        // Sanitizing AFTER slicing let a hostile remote pad 4 KiB of NULs past the
        // 2 KiB window: the recorded tail came out "" in every run report and the
        // host-key-changed needle fell outside the classification window, so a
        // possible MITM was retried as a transient blip.
        const stderr = "rsync: REMOTE HOST IDENTIFICATION HAS CHANGED\n" + "\x00".repeat(4096);
        const { fn, calls } = queuedExec([res({ exitCode: 255, stdout: "", stderr })]);
        const { log } = captureLogger();
        const attemptLog: TransferAttempt[] = [];
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn, attemptLog }),
        );
        expect(attemptLog[0].stderrTail).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED");
        expect(calls).toHaveLength(1);
        expect(outcome.err).toMatchObject({ code: "transfer", exitCode: 255, retriable: false });
    });
});

describe("dryRunStats", () => {
    it("runs an estimate-mode argv and returns the parsed delta", async () => {
        const { fn, calls } = queuedExec([res()]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(outcome.ok).toEqual({ filesTransferred: 12, totalFiles: 100, totalTransferredSize: 4096 });
        expect(calls[0].args).toContain("--dry-run");
        expect(calls[0].args).not.toContain("--checksum");
    });

    it("a transient blip is absorbed by the control retry", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 10, stderr: "blip" }), res()]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(calls).toHaveLength(2);
        expect(outcome.ok?.totalTransferredSize).toBe(4096);
    });

    it("gives up after the 3 control attempts", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 12, stderr: "stream error" })]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(calls).toHaveLength(3);
        expect(outcome.err).toMatchObject({ code: "transfer", retriable: true });
    });

    it("tolerates exit 23 on the estimate pass (unreadable files surface in the real transfer)", async () => {
        const { fn } = queuedExec([res({ exitCode: 23, stderr: 'rsync: opendir "/x" failed' })]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(outcome.ok?.totalTransferredSize).toBe(4096);
    });

    it("a hard failure is not retried", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 2, stderr: "protocol incompatibility" })]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(calls).toHaveLength(1);
        expect(outcome.err).toMatchObject({ code: "transfer", retriable: false });
    });

    it("unparsable stats output is a permanent failure", async () => {
        const { fn } = queuedExec([res({ stdout: "no stats here" })]);
        const { log } = captureLogger();
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log, execFn: fn }));
        expect(String((outcome.err as Error).message)).toMatch(/no parsable/);
    });
});
