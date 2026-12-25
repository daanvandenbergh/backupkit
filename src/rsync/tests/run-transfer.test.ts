import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecOptions, ExecResult } from "../../exec/exec.js";
import { Logger, type LogStream } from "../../shared/logger.js";
import type { Endpoint } from "../../shared/types.js";
import {
    dryRunStats,
    runTransfer,
    verifyTransfer,
    type ExecFn,
    type TransferAttempt,
    type TransferResult,
    type TransferSpec,
} from "../rsync.js";
import { TransferError } from "../../shared/errors.js";
import { REWRITTEN_PATTERNS } from "../internal/args.js";
import { ofEveryFile } from "../internal/classify.js";

/** A parsable stats2 stdout for successful attempts. */
const STATS_OUT = [
    "Number of files: 100 (reg: 90, dir: 10)",
    "Number of regular files transferred: 12",
    "Total transferred file size: 4,096 bytes",
].join("\n");

/** The same for a pass that found everything in place and copied nothing. */
const NOTHING_NEW = STATS_OUT.replace("transferred: 12", "transferred: 0");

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

/** One recorded rsync call. */
interface Call {
    /** The binary. */
    bin: string;
    /** Its arguments. */
    args: readonly string[];
    /** The exec options. */
    options?: ExecOptions;
    /** Every pattern it leaves out, in the order rsync sees them, those in the filter file included. */
    excludes: string[];
    /** Those of `excludes` that rsync does not delete from the copy either. */
    kept: string[];
}

/** A queued fake exec: call n gets results[n] (last repeats); records every call. */
function queuedExec(results: ExecResult[]): { fn: ExecFn; calls: Call[] } {
    const calls: Call[] = [];
    const fn: ExecFn = async (bin, args, options) => {
        const rules = args.flatMap((arg) =>
            arg.startsWith("--filter=merge ")
                ? readFileSync(arg.slice("--filter=merge ".length), "latin1").split("\0")
                : arg.startsWith("--exclude=")
                  ? [`- ${arg.slice("--exclude=".length)}`]
                  : [],
        );
        const pattern = (rule: string): string => rule.slice(rule.indexOf(" ") + 1);
        const kept = rules.filter((rule) => rule.startsWith("-,sr ")).map(pattern);
        calls.push({ bin, args, options, excludes: rules.map(pattern), kept });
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
    // In a loop: a pass that leaves files out writes a real file, and a retry
    // delay only starts after that.
    let done = false;
    void settled.then(() => (done = true));
    while (!done) {
        await vi.advanceTimersByTimeAsync(2_000_000);
        await new Promise((resolve) => realSetImmediate(resolve));
    }
    return settled;
}

/** The real one: `settle` runs under fake timers. */
const realSetImmediate = setImmediate;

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
            // A snapshot never holds extra files; `verify` reports any it finds.
            extrasLeft: false,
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

    it("exit 23 -> no retry, promote with warning, skipped paths extracted with the exclude hint", async () => {
        const stderr = [
            'rsync: [sender] send_files failed to open "/var/www/secret.txt": Permission denied (13)',
            'rsync: [sender] opendir "/var/www/protected" failed: Permission denied (13)',
            "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338)",
        ].join("\n");
        const { fn, calls } = queuedExec([res({ exitCode: 23, stderr }), res({ exitCode: 23, stderr, stdout: NOTHING_NEW })]);
        const { log, lines } = captureLogger();
        const outcome = await settle(
            runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }),
        );
        // The second one looks for other names of the unreadable file.
        expect(calls).toHaveLength(2);
        expect(calls.map(({ options }) => options?.fewOf)).toEqual([ofEveryFile, ofEveryFile]);
        expect(lines.some((l) => l.includes(": retrying ("))).toBe(false);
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

    // "1 file copied (9.5 MiB)", of 5 bytes: rsync counts a file before it tries to open it.
    it("the size of a file that could not be read is not in what was copied", async () => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-bytes-"));
        try {
            writeFileSync(join(dir, "secret"), "x".repeat(300));
            const stdout = STATS_OUT.replace(/^Total transferred file size: .*$/m, "Total transferred file size: 305 bytes");
            const stderr = `rsync: [sender] send_files failed to open "${dir}/secret": Permission denied (13)`;
            const bytes = async (src: TransferSpec["src"], said = stdout): Promise<number | undefined> => {
                const { fn } = queuedExec([res({ exitCode: 23, stderr, stdout: said }), res({ exitCode: 23, stderr, stdout: said })]);
                const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: { ...localSpec(), src }, retryAttempts: 5, log: captureLogger().log, execFn: fn }));
                return ok?.stats?.totalTransferredSize;
            };
            // It takes three passes, and each says so.
            const local = await bytes({ kind: "local", path: dir });
            // On a pull it only counts what arrives.
            const pulled = await bytes({ kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: dir });
            expect([local, pulled]).toEqual([3 * 5, 3 * 305]);
            expect(await bytes({ kind: "local", path: dir }, STATS_OUT.replace(/^Total transferred file size: .*$/m, "Total transferred file size: 5 bytes"))).toBe(0);
        } finally {
            rmSync(dir, { recursive: true });
        }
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
        // One of these comes with each file that could not be read, and that is what is said then.
        const more = queuedExec([res({ exitCode: 23, stderr: `${stderr}\nrsync: [sender] send_files failed to open "/src/a": Permission denied (13)` })]);
        const said = captureLogger();
        await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: said.log, execFn: more.fn }));
        expect(said.lines.some((l) => l.includes("some permissions"))).toBe(false);
    });

    // The disk stores none. Nothing said so when a file could not be read either, nor that each snapshot is a full copy of those files.
    it.each([
        { name: "a snapshot", staging: { resumed: false, discard: async () => undefined }, also: "", says: "every file was copied, but some permissions, owners, times or attributes were not: ", full: true },
        { name: "a mirror", staging: undefined, also: "", says: "every file was copied, but some permissions, owners, times or attributes were not: ", full: false },
        { name: "one with an unreadable file", staging: undefined, also: '\nrsync: [sender] send_files failed to open "/src/a": Permission denied (13)', says: "some permissions, owners, times or attributes were not copied: ", full: false },
    ])("attributes that the disk refused are always named: $name", async ({ staging, also, says, full }) => {
        const refused = 'rsync: [receiver] rsync_xal_set: lsetxattr("/dst/b","user.x") failed: Operation not supported (45)';
        const { fn } = queuedExec([res({ exitCode: 23, stderr: refused + also })]);
        const { log, lines } = captureLogger();
        await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn, staging }));
        const [line] = lines.filter((l) => l.includes("attributes were not"));
        expect(line).toContain(`${says}${refused}`);
        expect(line.includes("takes its full size in every snapshot on this disk")).toBe(full);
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
        expect(outcome.ok?.skippedCount).toBe(150);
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
        /** Not below the source, so it names nothing a pass could leave out. */
        const ELSEWHERE = 'rsync: [sender] opendir "/elsewhere" failed: Permission denied (13)';
        /** Names the destination's temp file: it never got its real name, so there is no half of it either. */
        const TOO_LONG = 'rsync: [receiver] mkstemp "/d/.x.AbCdEf" failed: File name too long (63)';

        // The first pass has linked every unchanged file to the snapshots before it, and the next one gave those another mode.
        it("takes out what a finished snapshot has as well before every pass but the first of the run", async () => {
            const order: string[] = [];
            const run = async (exits: number[], attemptLog?: TransferAttempt[]) => {
                order.length = 0;
                const { fn } = queuedExec(exits.map((exitCode) => res({ exitCode, stdout: NOTHING_NEW })));
                const { ok } = await settle(
                    runTransfer({
                        rsyncBin: "/bin/rsync",
                        spec: localSpec(),
                        retryAttempts: 5,
                        log: captureLogger().log,
                        attemptLog,
                        execFn: async (...call) => (order.push("rsync"), fn(...call)),
                        staging: { resumed: false, discard: async () => undefined, separate: async () => void order.push("separate") },
                    }),
                );
                expect(ok?.status).toBe("success");
                return [...order];
            };
            expect(await run([0])).toEqual(["rsync"]);
            expect(await run([12, 24, 0])).toEqual(["rsync", "separate", "rsync", "separate", "rsync"]);
            // The second copy that `verify` asks for.
            const earlier: TransferAttempt = { exitCode: 0, class: "ok", durationMs: 1, stderrTail: "" };
            expect(await run([0], [earlier])).toEqual(["separate", "rsync"]);
        });

        /** Run a staged transfer over scripted exit codes; reports every pass and discard in order. */
        async function staged(resumed: boolean, exits: number[], discardFails = false, stderr23 = UNREADABLE) {
            const { fn } = queuedExec(exits.map((exitCode) => res({ exitCode, stdout: NOTHING_NEW, stderr: exitCode === 23 ? stderr23 : "" })));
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
            // It may have other names, see "a file with several names".
            { name: "fresh, unreadable file", resumed: false, exits: [23], order: ["23", "23"], status: "warning" },
            // Always a second pass: an unplugged source disk exits 24 as well.
            { name: "fresh, vanished file", resumed: false, exits: [24, 0], order: ["24", "0"], status: "success" },
            { name: "a live source that never stops losing temp files", resumed: false, exits: [24, 24], order: ["24", "24"], status: "success" },
            { name: "a dropped link in between starts the count over", resumed: false, exits: [24, 12, 24, 0], order: ["24", "12", "24", "0"], status: "success" },
            { name: "resumed, unreadable: once more without it", resumed: true, exits: [23, 0], order: ["23", "0"], status: "warning" },
            // Left out, and reported again: the names are not what they seem.
            { name: "resumed, still unreadable: starts over", resumed: true, exits: [23, 23, 23], order: ["23", "23", "discard", "23", "23"], status: "warning" },
            { name: "resumed, vanished: one more pass", resumed: true, exits: [24, 24], order: ["24", "24"], status: "success" },
            // Whole from the pass before: only the first pass can leave half a file behind.
            { name: "resumed, vanished then unreadable", resumed: true, exits: [24, 23], order: ["24", "23", "23"], status: "warning" },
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
            const result = await staged(resumed, exits, false, ELSEWHERE);
            expect(result.outcome.ok?.status).toBe("warning");
            expect(result.order).toEqual(order);
        });

        // Starting over for this one never ended: the name is as long next time.
        it("resumed, a file the destination cannot store: named once, by its own name, and what was sent is kept", async () => {
            const result = await staged(true, [23], false, TOO_LONG);
            expect(result.outcome.ok).toMatchObject({ status: "warning", skippedCount: 1, skippedFiles: ["/d/x"] });
            expect(result.order).toEqual(["23", "23"]);
        });

        // A mail that is read gets another name: 9 of 20,000 were in no snapshot of that day, under "Success".
        it.each([
            { what: "one", lines: ["file"], says: /^.*a file or folder was gone from the source before rsync got to it, in the last pass too\. If it was renamed/ },
            { what: "some", lines: ["file", "directory"], says: /^.*2 files or folders were gone from the source before rsync got to them, in the last pass too\. If one was renamed/ },
        ])("what was gone in the last pass as well can have another name by now: $what", async ({ lines, says }) => {
            const stderr = lines.map((kind, i) => `${kind} has vanished: "/src/new/${i}"`).join("\n");
            for (const [exits, told, staging] of [
                [[24, 24], 1, true],
                [[24, 0], 0, true],
                // A mirror has one pass, and most of these are temporary files. The docs tell.
                [[24], 0, false],
            ] as const) {
                const { log, lines: logged } = captureLogger();
                const { fn } = queuedExec(exits.map((exitCode) => res({ exitCode, stderr: exitCode === 0 ? "" : stderr })));
                const { ok } = await settle(
                    runTransfer({
                        rsyncBin: "/bin/rsync",
                        spec: localSpec(),
                        retryAttempts: 5,
                        log,
                        execFn: fn,
                        ...(staging ? { staging: { resumed: false, discard: async () => undefined } } : {}),
                    }),
                );
                expect(ok).toMatchObject({ status: "success", flaws: [] });
                const found = logged.filter((line) => line.includes("gone from the source"));
                expect(found).toHaveLength(told);
                found.forEach((line) => expect(line).toMatch(says));
            }
        });

        it("an exit 23 can hide vanished files, which get their second pass all the same", async () => {
            const result = await staged(false, [23, 0], false, `${UNREADABLE}\nfile has vanished: "/src/tmp"`);
            expect(result.order).toEqual(["23", "0"]);
        });

        // An extra file is harmless in a mirror. In a snapshot it can be the
        // half-copied file this run is trying to get rid of.
        it("a leftover that still cannot be deleted after starting over: nothing is saved", async () => {
            const undeletable = "rsync: [generator] delete_file: unlink(ro/x) failed: Permission denied (13)";
            for (const { resumed, order } of [
                { resumed: true, order: ["23", "discard", "23"] },
                { resumed: false, order: ["23"] },
            ]) {
                const result = await staged(resumed, [23], false, undeletable);
                expect(result.outcome.ok).toBeUndefined();
                expect(String((result.outcome.err as Error).message)).toContain("delete_file");
                expect(result.order).toEqual(order);
            }
        });

        // The first line of defence of the whole tool: "partial transfer" is
        // also what a full disk exits with.
        it.each(["staged", "resumed", "mirror"])("exit 23 with a full disk saves nothing (%s)", async (kind) => {
            const full = 'rsync: [receiver] mkstemp "/d/.t.NQ1mId" failed: No space left on device (28)';
            const { fn } = queuedExec([res({ exitCode: 23, stderr: `${UNREADABLE}\n${full}` })]);
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: kind === "mirror" ? undefined : { resumed: kind === "resumed", discard: async () => undefined },
                }),
            );
            expect(outcome.ok).toBeUndefined();
            expect(outcome.err).toMatchObject({ code: "transfer", exitCode: 23, retriable: false });
            expect(String((outcome.err as Error).message)).toContain("No space left on device");
        });

        // Each of these used to ask for one more pass, and after three of them
        // the unfinished backup was thrown away: a busy machine never had one.
        it("another unreadable file in every pass: it ends all the same, with what an earlier run sent", async () => {
            const { fn, calls } = queuedExec(
                [...["a", "b", "c", "d"].map((name) => res({ exitCode: 23, stderr: UNREADABLE.replace("/src/a", `/src/${name}`) })), res()],
            );
            let discards = 0;
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => void (discards += 1) },
                }),
            );
            // The last two were whole when the pass before was done with them.
            expect(calls.map((call) => call.excludes)).toEqual([[], ["/a"], ["/a", "/b"], ["/a", "/b", "/c"]]);
            expect(discards).toBe(0);
            expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: ["/src/a", "/src/b", "/src/c", "/src/d"] });
        });

        /** Resume over scripted results; reports which passes deleted in spite of read errors, their excludes, and the discards. */
        async function resumedRun(results: ExecResult[]) {
            const { fn, calls } = queuedExec(results);
            let discards = 0;
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => void (discards += 1) },
                }),
            );
            return { outcome, swept: calls.map((call) => call.args.includes("--ignore-errors")), excludes: calls.map((call) => call.excludes), discards };
        }
        /** A pass that ran into a read error, so rsync deleted nothing. */
        const undeleted = (name: string): ExecResult =>
            res({
                exitCode: 23,
                stdout: `IO error encountered -- skipping file deletion\n${STATS_OUT}`,
                stderr: `rsync: [sender] opendir "/src/${name}" failed: Permission denied (13)`,
            });

        // What the first pass did not delete can have any name, so the pass that
        // does delete is followed by one without the names THAT one lost.
        it("a pass that deleted nothing does not count: the one that does is still followed by another", async () => {
            const gone = (name: string): ExecResult => res({ exitCode: 24, stderr: `file has vanished: "/src/${name}"` });
            const { outcome, swept, excludes, discards } = await resumedRun([undeleted("closed"), gone("b"), gone("c"), gone("d"), res()]);
            expect(swept).toEqual([false, true, true, true, false]);
            expect(excludes).toEqual([[], ["/closed"], ["/closed", "/b"], ["/closed", "/b", "/c"], ["/closed"]]);
            expect(discards).toBe(0);
            expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: ["/src/closed"] });
        });

        it("a pass that is told to delete and still does not: starts over", async () => {
            const { outcome, swept, discards } = await resumedRun([undeleted("closed"), undeleted("other"), res()]);
            expect(swept).toEqual([false, true, false]);
            expect(discards).toBe(1);
            expect(outcome.ok?.status).toBe("warning");
        });

        it("a dropped link in the second pass starts the reasoning over", async () => {
            const { swept, discards } = await resumedRun([undeleted("closed"), res({ exitCode: 12 }), res()]);
            expect(swept).toEqual([false, true, false]);
            expect(discards).toBe(0);
        });

        // Listed and gone again in every pass, so no pass ever replaced what an
        // interrupted one had left of it.
        // And one that was only being replaced (deleted, then written again) was
        // then missing from a backup that called itself complete.
        it("a vanished file with a leftover is left out of one pass, and copied after that if it is back", async () => {
            const gone = 'file has vanished: "/src/render.tmp"';
            const { fn, calls } = queuedExec([res({ exitCode: 24, stderr: gone }), res({ stdout: NOTHING_NEW }), res()]);
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => undefined },
                }),
            );
            expect(calls.map((call) => call.excludes)).toEqual([[], ["/render.tmp"], []]);
            expect(outcome.ok).toMatchObject({ status: "success", skippedFiles: [], leftOut: [] });
        });

        it("the file that lists what is left out is private to one pass", async () => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: UNREADABLE }), res()]);
            await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: localSpec(),
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: { resumed: true, discard: async () => undefined },
                }),
            );
            const [file] = calls[1].args.filter((arg) => arg.startsWith("--filter=merge ")).map((arg) => arg.slice(15));
            expect(calls[1].args.indexOf("--from0")).toBe(calls[1].args.indexOf(`--filter=merge ${file}`) - 1);
            expect(existsSync(file)).toBe(false);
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
        async function damagedRun(results: ExecResult[], staged = true, over: Partial<TransferSpec> = {}) {
            const { fn, calls } = queuedExec(results);
            let discards = 0;
            const { log, lines } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), exclude: ["*.tmp"], ...over },
                    retryAttempts: 5,
                    log,
                    execFn: fn,
                    staging: staged ? { resumed: false, discard: async () => void (discards += 1) } : undefined,
                }),
            );
            return { outcome, excludes: calls.map((call) => call.excludes), discards, lines };
        }
        /** The same from a server. */
        const PULL: Partial<TransferSpec> = { src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/src" } };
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
            expect(calls[1].excludes).toEqual(["/a"]);
            expect(outcome.ok?.skippedFiles).toEqual(["/src/a"]);
            expect(lines.some((l) => l.includes("could not copy /src/a (Permission denied)"))).toBe(true);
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

        /** A mirror run over scripted results: its outcome, and every pass and look in order. */
        async function mirrored(results: ExecResult[], onLook: (look: number) => void = () => undefined) {
            const { fn } = queuedExec(results);
            const order: string[] = [];
            const { log, lines } = captureLogger();
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), mirror: { maxDelete: 10 } },
                    retryAttempts: 3,
                    log,
                    execFn: async (...call) => {
                        const result = await fn(...call);
                        order.push(String(result.exitCode));
                        return result;
                    },
                    recheck: async () => {
                        order.push("look");
                        onLook(order.filter((step) => step === "look").length);
                    },
                }),
            );
            return { outcome, order, lines };
        }
        /** The source, seen by a look that finds it gone. */
        const collapsed = (): void => {
            throw new TransferError("source collapsed", { exitCode: null, retriable: false, stderrTail: "" });
        };

        // One look per pass: each of them reads the whole source.
        it.each([
            { exitCode: 24, order: ["24", "look"] },
            { exitCode: 23, order: ["23", "look", "23", "look"] },
        ])("a mirror that lost files (exit $exitCode) looks at the source again before anything else", async ({ exitCode, order }) => {
            const stderr = `directory has vanished: "/src/old"${exitCode === 23 ? `\n${UNREADABLE}` : ""}`;
            const fine = await mirrored([res({ exitCode, stderr, stdout: NOTHING_NEW })]);
            expect(fine.outcome.ok?.status).toBe(exitCode === 24 ? "success" : "warning");
            expect(fine.order).toEqual(order);

            const gone = await mirrored([res({ exitCode, stderr })], collapsed);
            expect(String((gone.outcome.err as Error).message)).toBe("source collapsed");
            expect(gone.order).toEqual([String(exitCode), "look"]);
        });

        // rsync exits 25 for it, or 24 or 23 when those apply as well.
        it.each([25, 24, 23])("a mirror that ran into its deletion limit (exit %i) is never a success", async (exitCode) => {
            const stopped = res({ exitCode, stderr: `${exitCode === 23 ? `${UNREADABLE}\n` : ""}Deletions stopped due to --max-delete limit (456 skipped)` });
            const failed = await mirrored([stopped]);
            expect(failed.outcome.ok).toBeUndefined();
            expect(String((failed.outcome.err as Error).message)).toContain("Stopped deleting from the copy");
            expect(failed.order).toEqual([String(exitCode), "look", String(exitCode), "look", String(exitCode)]);

            const recovered = await mirrored([stopped, res()]);
            // `false`, or `verify` would keep quiet about files too many.
            expect(recovered.outcome.ok).toMatchObject({ status: "success", extrasLeft: false });
        });

        // Not "nothing was deleted": rsync had been deleting until it got there.
        it("a mirror says so when rsync switched off its deletions", async () => {
            const { outcome, lines } = await mirrored([
                res({ exitCode: 23, stderr: UNREADABLE, stdout: `IO error encountered -- skipping file deletion\n${STATS_OUT}` }),
            ]);
            expect(outcome.ok).toMatchObject({ status: "warning", extrasLeft: true });
            expect(outcome.ok?.flaws).toEqual(["part of the source could not be read, so the copy may still have files that the source no longer has"]);
            expect(lines.some((l) => l.includes("the copy may still have files that the source no longer has"))).toBe(true);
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
            expect(outcome.ok?.flaws).toEqual([`some files that the source no longer has could not be deleted from the copy: ${stderr}`]);
            expect(lines.some((l) => l.includes("could not be deleted from the copy") && l.includes(".Trashes"))).toBe(true);
            expect(lines.some((l) => l.includes("could not copy"))).toBe(false);
        });

        it("a damaged file is excluded - ahead of the user's own patterns - and reported", async () => {
            const { outcome, excludes, lines } = await damagedRun([res({ exitCode: 23, stderr: damage("db", "x[1]") }), res({ stdout: NOTHING_NEW })]);
            expect(outcome.ok).toMatchObject({ status: "warning", skippedFiles: ["db", "x[1]"] });
            expect(excludes).toEqual([["*.tmp"], ["/db", "/x\\[1]", "*.tmp"]]);
            expect(lines.some((l) => l.includes("could not copy db, x[1] intact"))).toBe(true);
        });

        it("an exit 23 about a file rsync copied a second time, and got right, is an ordinary success", async () => {
            const { outcome, lines } = await damagedRun([
                res({ exitCode: 23, stderr: 'rsync: [sender] read errors mapping "/src/log": No message available on STREAM (96)' }),
            ]);
            expect(outcome.ok).toMatchObject({ status: "success", skippedCount: 0 });
            expect(lines.filter((l) => l.includes("WARN"))).toEqual([]);
        });

        it("a file that could not be opened does not count as copied", async () => {
            const stderr = `${UNREADABLE}\n${UNREADABLE.replace("/src/a", "/src/b")}`;
            const { outcome } = await damagedRun([res({ exitCode: 23, stderr }), res({ exitCode: 23, stderr, stdout: NOTHING_NEW })]);
            expect(outcome.ok?.stats?.filesTransferred).toBe(10);
        });

        // Of a pull, rsync counts what arrived. Taken off again, a first run that copied everything seemed to have copied little.
        it("unless this side only counts what arrives", async () => {
            const { outcome } = await damagedRun([res({ exitCode: 23, stderr: UNREADABLE }), res({ exitCode: 23, stderr: UNREADABLE, stdout: NOTHING_NEW })], true, PULL);
            expect(outcome.ok?.stats?.filesTransferred).toBe(12);
        });

        it("the stats add up over the repeated passes", async () => {
            const stdout = `${STATS_OUT}\nNumber of created files: 9 (reg: 6, dir: 3)`;
            const { outcome } = await damagedRun([res({ exitCode: 24, stdout }), res({ stdout })]);
            expect(outcome.ok?.stats).toMatchObject({ filesTransferred: 24, totalTransferredSize: 8192, totalFiles: 100, createdFiles: 18, createdFolders: 6 });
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
            const { outcome, order } = await staged(true, [23, 23], true, ELSEWHERE);
            expect(outcome.ok).toBeUndefined();
            expect(String(outcome.err)).toContain("rm refused");
            expect(order).toEqual(["23", "discard"]);
        });
    });

    // rsync waits with the second name until the first one is there. When that one
    // cannot be sent, the second is missing, or still old, without a word.
    describe("a file with several names (hard links)", () => {
        const unreadable = (...names: string[]): string =>
            names.map((name) => `rsync: [sender] send_files failed to open "/src/${name}": Permission denied (13)`).join("\n");
        const GONE = 'file has vanished: "/src/a"';

        /** Run over scripted results; which passes linked names, and what each of them left out. */
        async function run(results: ExecResult[], kind: "fresh" | "resumed" | "mirror" = "fresh", spec: Partial<TransferSpec> = {}) {
            const { fn, calls } = queuedExec(results);
            let discards = 0;
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), ...spec },
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: kind === "mirror" ? undefined : { resumed: kind === "resumed", discard: async () => void (discards += 1) },
                }),
            );
            const linked = calls.map(({ args }) => args.includes("-H"));
            return { ...outcome, linked, excludes: calls.map((call) => call.excludes), kept: calls.map((call) => call.kept), discards };
        }

        it("an ordinary run is one pass", async () => {
            expect((await run([res()])).linked).toEqual([true]);
        });

        it("a file that cannot be read: a pass that tries every name, and one that links the names again", async () => {
            const { ok, linked, excludes } = await run([res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 23, stderr: unreadable("a", "b") }), res()]);
            expect(linked).toEqual([true, false, true]);
            expect(excludes).toEqual([[], [], ["/a", "/b"]]);
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["/src/a", "/src/b"], leftOut: ["a", "b"] });
        });

        it.each(["fresh", "mirror"] as const)("nothing to link again when that pass copied nothing (%s)", async (kind) => {
            const { ok, linked } = await run(
                [res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 23, stderr: unreadable("a", "b"), stdout: NOTHING_NEW })],
                kind,
            );
            expect(linked).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", skippedCount: 2 });
        });

        // An exclude deletes: the older version is all a mirror has of the file.
        it("a mirror keeps its older version of what cannot be read", async () => {
            const { linked, kept } = await run(
                [res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 23, stderr: unreadable("a") }), res()],
                "mirror",
            );
            expect(linked).toEqual([true, false, true]);
            expect(kept).toEqual([[], [], ["/a"]]);
        });

        it("a vanished file: an ordinary second pass will do, because the name is not listed any more", async () => {
            expect((await run([res({ exitCode: 24, stderr: GONE }), res()])).linked).toEqual([true, true]);
        });

        it("a source where something vanishes in every pass: four of them, and nothing is in doubt", async () => {
            const { ok, linked } = await run([res({ exitCode: 24, stderr: GONE })]);
            expect(linked).toEqual([true, true, false, true]);
            expect(ok?.status).toBe("success");
        });

        it("a mirror does not wait for the second time", async () => {
            expect((await run([res({ exitCode: 24, stderr: GONE }), res()], "mirror")).linked).toEqual([true, false, true]);
        });

        it("a file the destination cannot store hides its other names as well", async () => {
            const stderr = 'rsync: [receiver] mkstemp "/d/.x.AbCdEf" failed: File name too long (63)';
            expect((await run([res({ exitCode: 23, stderr })])).linked).toEqual([true, false, true]);
        });

        it("where the disk has no hard links, every name gets a file of its own", async () => {
            const link = 'rsync: [generator] link "/d/b" => a failed: Operation not supported (45)';
            const { ok, linked } = await run([res({ exitCode: 23, stderr: link }), res()]);
            expect(linked).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "success", skippedCount: 0, how: { separateLinks: true } });
        });

        // Fifty thousand of those lines were more than anybody keeps, and then every run failed.
        describe("a disk that is known to have no hard links", () => {
            const apart = { separateLinks: true };

            it("every pass gives every name a file of its own", async () => {
                const { ok, linked } = await run([res()], "fresh", apart);
                expect(linked).toEqual([false]);
                expect(ok).toMatchObject({ status: "success", how: { separateLinks: true } });
                // None of them is there to link the names again, whatever was copied.
                const more = await run([res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 23, stderr: unreadable("b") })], "resumed", apart);
                expect(more.linked).toEqual([false, false]);
            });

            it("also after a link that dropped, and after starting over", async () => {
                const dropped = await run([res({ exitCode: 12 }), res()], "fresh", apart);
                expect(dropped.linked).toEqual([false, false]);
                const again = await run([res({ exitCode: 23, stderr: `${unreadable("a")}\nrsync: something new`, truncated: true }), res()], "resumed", apart);
                expect(again.linked.every((linked) => !linked)).toBe(true);
            });
        });

        // Of the lines about links that a server's disk refused, only the first hundred are kept.
        it("names that are not mentioned are not taken for ones that the disk merges", async () => {
            const dir = mkdtempSync(join(tmpdir(), "backupkit-links-"));
            try {
                writeFileSync(join(dir, "a"), "x");
                const NAMES = STATS_OUT.replace(/^Number of files: [^\n]*/, "Number of files: 4 (reg: 3, dir: 1)");
                const link = `rsync: [generator] link "${dir}/b" => a failed: Operation not supported (45)`;
                const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: link, stdout: NAMES }), res({ stdout: NAMES })]);
                const { ok } = await settle(
                    runTransfer({
                        rsyncBin: "/bin/rsync",
                        spec: { ...localSpec(), dst: { kind: "local", path: dir } },
                        retryAttempts: 0,
                        log: captureLogger().log,
                        execFn: async (...call) => {
                            const result = await fn(...call);
                            if (calls.length === 2) {
                                writeFileSync(join(dir, "b"), "x");
                                writeFileSync(join(dir, "c"), "x");
                            }
                            return result;
                        },
                        staging: { resumed: false, discard: async () => undefined },
                    }),
                );
                expect(calls).toHaveLength(2);
                expect(ok).toMatchObject({ status: "success", mergedNames: 0, how: { separateLinks: true, wholeFiles: false } });
            } finally {
                rmSync(dir, { recursive: true });
            }
        });

        // It was there, and the snapshot was "NOT complete - missing b".
        it("what one pass could not link is not missing when the next one copied it", async () => {
            const refused = `${unreadable("z")}\nrsync: [generator] link "/d/b" => a failed: Operation not supported (45)`;
            const { ok } = await run([res({ exitCode: 23, stderr: refused }), res({ exitCode: 23, stderr: unreadable("z") }), res()], "resumed");
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["/src/z"], skippedCount: 1 });
        });

        // One name per pass used up the passes there are, and nothing was saved.
        it("a damaged file with forty names is left out, and the backup is saved", async () => {
            const damage = (from: number, to: number): string =>
                Array.from({ length: to - from }, (_, i) => `ERROR: n${from + i} failed verification -- update discarded.`).join("\n");
            const { ok, linked, discards } = await run([
                res({ exitCode: 23, stderr: damage(0, 1) }),
                res({ exitCode: 23, stderr: damage(1, 40) }),
                res({ stdout: NOTHING_NEW }),
                res(),
            ]);
            expect(linked).toEqual([true, false, false, true]);
            expect(discards).toBe(0);
            expect(ok).toMatchObject({ status: "warning", skippedCount: 40 });
        });

        // The name nobody mentioned can be half a file from before, so what the
        // pass over every name loses is left out once more.
        it("after an interruption, only a pass over every name settles what may be half a file", async () => {
            const { ok, linked, excludes } = await run(
                [res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 23, stderr: unreadable("b") }), res({ stdout: NOTHING_NEW })],
                "resumed",
            );
            expect(linked.slice(0, 3)).toEqual([true, false, false]);
            expect(excludes.slice(0, 3)).toEqual([[], ["/a"], ["/a", "/b"]]);
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["/src/a", "/src/b"] });
        });

        it("a dropped link starts the reasoning over", async () => {
            const { linked } = await run([res({ exitCode: 23, stderr: unreadable("a") }), res({ exitCode: 12 }), res()]);
            expect(linked).toEqual([true, false, true]);
        });

        // rsync 3.4.4 itself breaks on four or more names of a file it cannot read: exit 2 or 12, on every run.
        describe("rsync that loses its place among the names", () => {
            const LOST = (exitCode: number) => res({ exitCode, stderr: `${unreadable("a", "b", "c", "d")}\nInvalid packet at end of run (1) [sender]\nrsync error: protocol incompatibility (code 2)` });

            // `Docs` and `docs` on a disk that ignores case. It ends in exit 2, or prints this for ever and has to be stopped.
            it.each([
                [2, null],
                [20, null],
                [null, "SIGKILL"],
            ] as const)("is stopped when it goes round for ever, and goes on in the same way (exit %s, signal %s)", async (exitCode, signal) => {
                const stderr = "could not make way for new regular file: .\n".repeat(3);
                const { fn, calls } = queuedExec([res({ exitCode, signal, stderr }), res({ stdout: NOTHING_NEW })]);
                const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn }));
                expect(ok?.status).toBe("success");
                expect(calls.map(({ args }) => args.includes("-H"))).toEqual([true, false]);
                expect(calls.every(({ options }) => options?.stopOn?.(stderr) === true)).toBe(true);
            });

            // That pass was cut short, so in a snapshot one more deletes what it may have left of them.
            it.each([
                [2, "fresh", [true, false, false]],
                [12, "fresh", [true, false, false]],
                [2, "mirror", [true, false]],
            ] as const)("goes on without linking them, and names what it cannot read (exit %i, %s)", async (exitCode, kind, passes) => {
                const apart = res({ exitCode: 23, stderr: unreadable("a", "b", "c", "d"), stdout: NOTHING_NEW });
                const { ok, linked } = await run([LOST(exitCode), apart, res({ stdout: NOTHING_NEW })], kind);
                expect(linked).toEqual(passes);
                expect(ok).toMatchObject({ status: "warning", skippedCount: 4 });
            });

            it("not for ever", async () => {
                const { ok, err, linked } = await run([LOST(2)]);
                expect(ok).toBeUndefined();
                expect(err).toMatchObject({ code: "transfer", exitCode: 2 });
                expect(linked).toEqual([true, false]);
            });

            // On a disk that takes AB, Ab and ab for one name, one had replaced the file that another was to be built from.
            it("a file it was to build on is gone: changed files are sent in full from then on", async () => {
                const gone = res({ exitCode: 2, stderr: 'got a block match with no basis file for "/d/AB" [receiver]\nrsync error: protocol incompatibility (code 2)' });
                const { fn, calls } = queuedExec([gone, res()]);
                const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn }));
                expect(calls.map(({ args }) => args.includes("--whole-file"))).toEqual([false, true]);
                expect(calls.map(({ args }) => args.includes("-H"))).toEqual([true, false]);
                expect(ok?.status).toBe("success");
            });

            // A `kill -9` on an exFAT disk left one, and every later run failed at it: "disk full or destination unwritable".
            it("half a record in the unfinished snapshot: that one is thrown away, and a new one begun", async () => {
                const broken = (at: string) => res({ exitCode: 11, stderr: `Corrupt rsync.%stat xattr attached to "/store/t/${at}/d/x": ""\nrsync error: error in file IO (code 11)` });
                const go = async (results: ExecResult[], staged = true) => {
                    const discard = vi.fn(async () => undefined);
                    const { fn, calls } = queuedExec(results);
                    const outcome = await settle(
                        runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn, staging: staged ? { resumed: true, discard } : undefined }),
                    );
                    return { ...outcome, passes: calls.length, discarded: discard.mock.calls.length };
                };
                expect(await go([broken("2026-08-10T031500Z.partial"), res()])).toMatchObject({ ok: { status: "success" }, passes: 2, discarded: 1 });
                // In a finished one it has to be named, and nothing is thrown away. Nor is a mirror.
                for (const at of ["2026-08-09T031500Z", "2026-08-10T031500Z.partial/../2026-08-09T031500Z"]) {
                    expect(await go([broken(at), res()])).toMatchObject({ err: { exitCode: 11 }, passes: 1, discarded: 0 });
                }
                // Nor does it go on for ever on a disk that breaks each one anew.
                expect(await go([broken("2026-08-10T031500Z.partial"), broken("2026-08-10T031500Z.partial"), res()])).toMatchObject({ err: { exitCode: 11 }, passes: 2, discarded: 1 });
                expect(await go([broken("2026-08-10T031500Z.partial"), res()], false)).toMatchObject({ err: { exitCode: 11 }, passes: 1 });
            });

            it("the same exit code for another reason is not repeated", async () => {
                expect((await run([res({ exitCode: 2, stderr: "protocol version mismatch" })])).linked).toEqual([true]);
            });
        });

        // exFAT. The copy then has two files, and a check with -H called that a difference on every run.
        it("names stay apart where the disk refused to link them, and `verify` knows", async () => {
            const refused = `${unreadable("s")}\nrsync: [generator] link "/d/.two.56036" => one failed: Operation not supported (45)`;
            const { ok, linked } = await run([res({ exitCode: 23, stderr: refused }), res({ exitCode: 23, stderr: unreadable("s") })]);
            expect(linked).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["/src/s"], how: { separateLinks: true } });
            const { fn, calls } = queuedExec([res({ stdout: "" })]);
            await settle(verifyTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), transferred: ok as TransferResult, log: captureLogger().log, execFn: fn }));
            expect(calls[0].args).not.toContain("-H");
        });
    });

    // A disk that lists `é` as `e` and an accent, whatever it was given.
    describe("names that the disk lists in another way", () => {
        const HALF = "cafe\u0301.bin";
        const LISTED = "*deleting   cafe\\#314\\#201.bin\n";
        const SKIPPED = "IO error encountered -- skipping file deletion\n";
        const FINDER = ".DS_Store";
        /** rsync's own count of `entries` files and folders in the source. */
        const listing = (entries: number): string => STATS_OUT.replace(/^Number of files: [^\n]*/, `Number of files: ${entries} (reg: ${entries - 1}, dir: 1)`);
        let dir = "";

        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), "backupkit-extra-"));
            writeFileSync(join(dir, "kept"), "x");
            writeFileSync(join(dir, HALF), "half of a fi");
            vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        });

        afterEach(() => {
            vi.restoreAllMocks();
            rmSync(dir, { recursive: true });
        });

        /**
         * Run over scripted results, in which the first pass writes the file `write` (`FINDER` does, really, and
         * the second pass deletes it), and the first look at the
         * source after it ends in a `stop`; `there` is what each pass found of the half file, `linked` whether it
         * linked names.
         */
        async function run(results: ExecResult[], kind: "fresh" | "resumed" | "mirror", rewritesNames = true, write?: string, stop?: AbortController) {
            const { fn, calls } = queuedExec(results);
            const { log, lines } = captureLogger();
            const there: boolean[] = [];
            let discards = 0;
            const how = kind === "mirror" ? { mirror: { maxDelete: 0 } } : { linkDestBase: "2026-08-09T031500Z" };
            const spec: TransferSpec = { ...localSpec(), exclude: ["+ *.jpg"], dst: { kind: "local", path: dir }, rewritesNames, sidecars: true, ...how };
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec,
                    retryAttempts: 5,
                    log,
                    execFn: async (...args) => {
                        if (!args[1].includes("--dry-run")) {
                            there.push(existsSync(join(dir, HALF)));
                            if (write !== undefined && there.length === 1) {
                                writeFileSync(join(dir, write), "x");
                            }
                            if (write === FINDER && there.length === 2) {
                                rmSync(join(dir, write));
                            }
                        }
                        if (args[1].includes("--dry-run")) {
                            stop?.abort();
                        }
                        return fn(...args);
                    },
                    signal: stop?.signal,
                    staging: kind === "mirror" ? undefined : { resumed: kind === "resumed", discard: async () => void (discards += 1) },
                }),
            );
            const passes = calls.filter(({ args }) => !args.includes("--dry-run"));
            const looks = calls.filter(({ args }) => args.includes("--dry-run"));
            return { ...outcome, lines, there, looks, spec, linked: passes.map(({ args }) => args.includes("-H")), discards: () => discards };
        }

        // On exFAT macOS answers "no such file" to the name it lists. rsync takes that for done, and a name
        // that the disk merged makes the count right again: the half file was saved as a good one.
        it("what an interrupted run left under such a name is gone before rsync starts", async () => {
            const { ok, there, discards } = await run([res({ stdout: listing(2) })], "resumed");
            expect({ there, discards: discards() }).toEqual({ there: [false], discards: 0 });
            expect(ok?.status).toBe("success");
        });

        it("also when the interruption was in this run", async () => {
            expect((await run([res({ exitCode: 12 }), res({ stdout: listing(2) })], "fresh")).there).toEqual([true, false]);
        });

        it("and what a pass itself wrote of a file that the next one leaves out", async () => {
            rmSync(join(dir, HALF));
            const stderr = "ERROR: cafe\\#314\\#201.bin failed verification -- update discarded.";
            const { ok, there } = await run([res({ exitCode: 23, stderr, stdout: listing(3) }), res({ stdout: listing(2) })], "fresh", true, HALF);
            expect(there.length).toBeGreaterThan(1);
            expect(new Set(there)).toEqual(new Set([false]));
            expect(ok).toMatchObject({ status: "warning", skippedCount: 1 });
        });

        // root may do it all the same.
        it.skipIf(process.getuid?.() === 0)("the backup starts over when that cannot be done", async () => {
            chmodSync(dir, 0o555);
            const { discards } = await run([res({ stdout: listing(3) }), res({ stdout: listing(2) })], "resumed");
            chmodSync(dir, 0o755);
            expect(discards()).toBe(1);
        });

        // A first backup with everything in a folder like `Bücher` never got further than one connection brought it.
        describe("a whole one that an interrupted run left", () => {
            beforeEach(() => utimesSync(join(dir, HALF), 1_600_000_000, 1_600_000_000));

            it("stays, and is not copied again", async () => {
                const { ok, there, discards, looks } = await run([res({ stdout: listing(3) }), res({ stdout: listing(2) })], "resumed");
                expect({ there, discards: discards() }).toEqual({ there: [true], discards: 0 });
                expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
                expect(looks[0].args).not.toContain("--link-dest=../2026-08-09T031500Z");
                expect((await run([res({ exitCode: 12 }), res({ stdout: listing(3) }), res({ stdout: listing(2) })], "fresh")).there).toEqual([true, true]);
            });

            it("goes, with all others, when the source no longer has it", async () => {
                const { ok, there, discards } = await run([res({ stdout: listing(2) })], "resumed");
                expect({ there, discards: discards() }).toEqual({ there: [true, false], discards: 0 });
                expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
                expect(existsSync(join(dir, "kept"))).toBe(true);
            });

            // `KEPT` is missing, which made the count right.
            it("also when a name that the disk merged makes up for it", async () => {
                const { ok, there } = await run([res({ stdout: listing(3) })], "resumed");
                expect(there.slice(0, 2)).toEqual([true, false]);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
            });

            it("and the backup starts over when there is still something too many", async () => {
                writeFileSync(join(dir, "extra"), "x");
                const { there, discards } = await run([res({ stdout: listing(2) })], "resumed");
                expect({ there, discards: discards() }).toEqual({ there: [true, false, false], discards: 1 });
            });

            // The disk of the source is not mounted: what was sent is all there is.
            it("but not when the source is empty, and the run tells how much there was", async () => {
                const { ok, there, discards } = await run([res({ stdout: listing(1) })], "resumed");
                expect({ there, discards: discards() }).toEqual({ there: [true], discards: 0 });
                expect(ok?.stats?.deletedFiles).toBe(2);
            });

            it("a stop while it counts is a stop", async () => {
                const { ok, err } = await run([res({ stdout: listing(3) }), res({ exitCode: null, signal: "SIGTERM" })], "resumed", true, undefined, new AbortController());
                expect(ok).toBeUndefined();
                expect(err).toMatchObject({ code: "transfer", retriable: false });
            });
        });

        it("a run that nothing interrupted keeps what it copied, and so does any other disk", async () => {
            expect((await run([res({ stdout: listing(3) })], "fresh")).there).toEqual([true]);
            expect((await run([res({ stdout: listing(3) })], "resumed", false)).there).toEqual([true]);
        });

        it("a mirror never loses one, and says so without a warning", async () => {
            const { ok, there, linked, lines, spec } = await run([res({ exitCode: 12 }), res({ stdout: listing(2) })], "mirror");
            expect({ there, linked }).toEqual({ there: [true, true], linked: [true, true] });
            expect(ok).toMatchObject({ status: "success", extrasLeft: true });
            expect(lines.filter((line) => line.includes("INFO") && line.includes("1 file or folder is still in the copy that the source does not have"))).toHaveLength(1);
            // The check has nothing to say about it either.
            const { fn } = queuedExec([res({ stdout: LISTED })]);
            expect((await settle(verifyTransfer({ rsyncBin: "/bin/rsync", spec, transferred: ok as TransferResult, log: captureLogger().log, execFn: fn }))).ok).toEqual([]);
        });

        // `KEPT` is missing, and the file that the source no longer has makes the count right again.
        it("one that is left does not hide a name that is missing", async () => {
            const look = res({ stdout: listing(3) });
            const { ok, linked, looks } = await run([res({ stdout: listing(3) }), look, res({ stdout: listing(3) }), look], "mirror");
            expect(linked).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
            // Only the names that the disk lists as they are can be compared.
            expect(looks[0].excludes).toEqual(expect.arrayContaining(["*[! -~]*", "*%[89A-F][0-9A-F]*"]));
        });

        it("nor is one missing that came after the copy, or that nobody can tell about", async () => {
            for (const look of [res({ stdout: `Number of created files: 1\n${listing(3)}` }), res({ exitCode: 12 })]) {
                const { ok, linked } = await run([res({ stdout: listing(3) }), look], "mirror");
                expect(linked).toEqual([true]);
                expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
            }
        });

        it("a stop during that look is a stop, not a finished run", async () => {
            const { ok, err } = await run([res({ stdout: listing(3) }), res({ exitCode: null, signal: "SIGTERM" })], "mirror", true, undefined, new AbortController());
            expect(ok).toBeUndefined();
            expect(err).toMatchObject({ code: "transfer", retriable: false });
        });

        it("a run that copied nothing does not look again", async () => {
            const { looks } = await run([res({ stdout: listing(3).replace("transferred: 12", "transferred: 0") })], "mirror");
            expect(looks).toEqual([]);
        });

        it("a mirror with nothing too many takes one pass and says nothing", async () => {
            const { ok, linked, lines } = await run([res({ stdout: listing(3) }), res({ stdout: listing(2) })], "mirror");
            expect(linked).toEqual([true]);
            expect(ok?.status).toBe("success");
            expect(lines.some((line) => line.includes("still in the copy"))).toBe(false);
        });

        it("a mirror does not call it deleted at the source when it could not be read", async () => {
            const { lines } = await run([res({ exitCode: 23, stderr: 'rsync: [sender] opendir "/src/cafe\\#314\\#201.bin" failed: Permission denied (13)', stdout: listing(2) })], "mirror");
            expect(lines.some((line) => line.includes("still in the copy"))).toBe(false);
        });

        // `verify` never passed for such a snapshot: rsync sees the listed name as one that the source does not have.
        it("`verify` of a snapshot does not count one as a difference, and still finds the others", async () => {
            const check = async (rewritesNames: boolean) => {
                const { ok, spec } = await run([res({ stdout: listing(3) })], "fresh", rewritesNames);
                const { fn } = queuedExec([res({ stdout: `${LISTED}*deleting   caf%E9\n*deleting   other\n>fc........ caf\\#303\\#251\n` })]);
                const found = await settle(verifyTransfer({ rsyncBin: "/bin/rsync", spec, transferred: ok as TransferResult, log: captureLogger().log, execFn: fn }));
                return found.ok?.map((entry) => entry.name);
            };
            expect(await check(true)).toEqual(["other", "caf\\#303\\#251"]);
            expect(await check(false)).toEqual(["cafe\\#314\\#201.bin", "caf%E9", "other", "caf\\#303\\#251"]);
        });

        // Somebody looked into the unfinished snapshot, and everything that had been sent was thrown away.
        it("a file that got into the unfinished backup during a pass goes with one more", async () => {
            const { ok, there, discards } = await run([res({ stdout: listing(3) })], "resumed", false, FINDER);
            expect({ passes: there.length, discards: discards() }).toEqual({ passes: 2, discards: 0 });
            expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
        });

        it("one that stays there means that the backup starts over, once", async () => {
            const { ok, there, discards } = await run([res({ stdout: listing(3) })], "resumed", false, "stuck");
            expect({ passes: there.length, discards: discards() }).toEqual({ passes: 3, discards: 1 });
            expect(ok?.status).toBe("success");
        });

        // exFAT, `\u00c9t\u00e9` and `\u00e9t\u00e9`: rsync finds the other one and cannot delete it. So failed every later run.
        it("so does a name that is in the way", async () => {
            const blocked = res({ exitCode: 23, stderr: "could not make way for new regular file: x", stdout: listing(3) });
            const { ok, there, discards } = await run([blocked, res({ stdout: listing(2) })], "resumed");
            expect({ passes: there.length, discards: discards() }).toEqual({ passes: 2, discards: 1 });
            expect(ok?.status).toBe("success");
            // Nothing is left of an earlier run here.
            expect((await run([blocked], "fresh")).err).toMatchObject({ code: "transfer", retriable: false });
        });

        it("nor is a snapshot's own `.Trashes` anything but a folder of the source", async () => {
            mkdirSync(join(dir, ".Trashes"));
            utimesSync(join(dir, HALF), 1_600_000_000, 1_600_000_000);
            expect((await run([res({ stdout: listing(4) })], "fresh", false)).ok).toMatchObject({ status: "success", mergedNames: 0 });
            const { ok, looks } = await run([res({ stdout: listing(4) }), res({ stdout: listing(3) })], "resumed");
            expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
            expect(looks[0].args.filter((arg) => arg.includes("/.Trashes"))).toEqual([]);
        });

        // The destination is a whole disk, as in the docs. What is in its `.Trashes` hid the names that were missing,
        // and the run said that the copy now mirrors the source.
        describe("a mirror with a folder of the disk at its top", () => {
            const LOCKED = 'rsync: [sender] opendir "/src/private" failed: Permission denied (13)';

            beforeEach(() => {
                mkdirSync(join(dir, ".Trashes"));
                writeFileSync(join(dir, ".Trashes", "a"), "x");
            });

            it.each([false, true])("still counts the names that the disk merged (names listed in another way: %s)", async (rewrites) => {
                // The look leaves out the names that this disk rewrites, and one of those is in the copy.
                const look = res({ stdout: listing(rewrites ? 3 : 4) });
                const copy = res({ stdout: listing(4) });
                const { ok, linked, looks } = await run([copy, look, look, copy, look, look], "mirror", rewrites);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
                expect(linked).toEqual([true, false]);
                expect(looks[0].args).toEqual(expect.arrayContaining(["--exclude=/.Trashes", "--exclude=/lost+found", "--filter=P,p /.Trashes"]));
                // `+ */` in front of them kept what the look has to leave out: every run of a healthy mirror said that names are missing.
                looks.forEach(({ args }) => expect(args.indexOf("--exclude=/lost+found")).toBeLessThan(args.indexOf("--exclude=+ *.jpg")));
            });

            it.skipIf(process.getuid?.() === 0)("also when nobody may look into it", async () => {
                chmodSync(join(dir, ".Trashes"), 0o333);
                const { ok } = await run([res({ stdout: listing(4) })], "mirror", false);
                chmodSync(join(dir, ".Trashes"), 0o755);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
            });

            it("also when part of the source could not be read", async () => {
                const copy = res({ exitCode: 23, stderr: LOCKED, stdout: SKIPPED + listing(4) });
                const { ok, looks } = await run([copy], "mirror", false);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
                expect(looks.every(({ args }) => args.includes("--exclude=/.Trashes"))).toBe(true);
                // The source no longer has the other file: it stays, and makes up for the one that is missing.
                const kept = res({ exitCode: 23, stderr: LOCKED, stdout: SKIPPED + listing(3) });
                const look = res({ exitCode: 23, stderr: LOCKED, stdout: `Number of deleted files: 1 (reg: 1)\n${listing(3)}` });
                expect((await run([kept, look, kept, look], "mirror", false)).ok).toMatchObject({ mergedNames: 1 });
            });

            it("one that the source has as well is no missing name", async () => {
                const { ok, linked, looks } = await run([res({ stdout: listing(5) }), res({ stdout: listing(3) })], "mirror", false);
                expect({ linked, looks: looks.length }).toEqual({ linked: [true], looks: 1 });
                expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
            });

            it("nobody may take the copy for a complete one when that look fails", async () => {
                const { ok } = await run([res({ stdout: listing(4) }), res({ exitCode: 1 }), res({ stdout: listing(4) }), res({ exitCode: 1 })], "mirror", false);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
            });

            it("without a missing name it takes no look, and says nothing of files that are too many", async () => {
                const { ok, looks, lines } = await run([res({ stdout: listing(3).replace("transferred: 12", "transferred: 0") })], "mirror");
                expect(looks).toEqual([]);
                expect(ok).toMatchObject({ status: "success", mergedNames: 0 });
                expect(lines.some((line) => line.includes("still in the copy"))).toBe(false);
            });
        });

        // What the source deleted stays then, and hid that `README` and `readme` had become one file. `README`
        // had other names too, and one of those got the content of `readme`.
        describe("a mirror that could not read all of the source still counts the names that the disk merged", () => {
            const LOCKED = 'rsync: [sender] opendir "/src/private" failed: Permission denied (13)';
            const results = (deletions: number, kinds = `reg: ${deletions}`) => [
                res({ exitCode: 23, stderr: LOCKED, stdout: SKIPPED + listing(4) }),
                res({ exitCode: 23, stderr: LOCKED, stdout: `Number of deleted files: ${deletions} (${kinds})\n${listing(4)}` }),
            ];
            /** Alternates between the copy and the look at what it kept. */
            const mirror = async (deletions: number) => {
                const [copy, look] = results(deletions);
                return run([copy, look, copy, look], "mirror", false);
            };

            it.each([[0, 1], [1, 2]])("with %i kept files", async (deletions, merged) => {
                const { ok, linked } = await mirror(deletions);
                expect(linked).toEqual([true, false]);
                expect(ok).toMatchObject({ status: "warning", mergedNames: merged });
            });

            // Nobody counts those in the copy, so each looked like one more name that was missing.
            it("a pipe or a device that the source no longer has is none of them", async () => {
                const [copy, look] = results(4, "reg: 1, dev: 1, special: 2");
                expect((await run([copy, look, copy, look], "mirror", false)).ok).toMatchObject({ mergedNames: 2 });
            });

            // Kept from that look, a name with an accent hid a merged one, and the files of macOS were taken for merged ones.
            it("for which rsync lists everything that only the copy has", async () => {
                const [copy, look] = results(0);
                const { looks, spec } = await run([copy, look, copy, look], "mirror");
                expect(spec.rewritesNames).toBe(true);
                expect(looks[0].args.filter((arg) => /^--filter=(P,p (\*|\._)|R)/.test(arg))).toEqual([]);
                expect(looks[0].args).toEqual(expect.arrayContaining([...REWRITTEN_PATTERNS.map((name) => `--exclude=${name}`), "--ignore-errors"]));
            });

            it("not when every name is there", async () => {
                writeFileSync(join(dir, "third"), "x");
                const { ok } = await mirror(0);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 0 });
            });

            // The copy got the mode of the source with it.
            it.skipIf(process.getuid?.() === 0)("also when nobody may look into the folder in the copy either", async () => {
                mkdirSync(join(dir, "private"));
                writeFileSync(join(dir, "private", "old"), "x");
                chmodSync(join(dir, "private"), 0);
                const listed = res({ exitCode: 23, stderr: LOCKED, stdout: SKIPPED + listing(5) });
                const { ok } = await run([listed, listed, listed, listed], "mirror", false);
                chmodSync(join(dir, "private"), 0o755);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1 });
            });
        });

        it("a file that a mirror has an older version of is not one that is missing", async () => {
            const gone = 'file has vanished: "/src/kept"';
            // Four names in the source, one of them gone since: the disk has three, and `kept` is one of those.
            const { ok } = await run([res({ exitCode: 24, stderr: gone, stdout: listing(4) })], "mirror", false);
            expect(ok).toMatchObject({ mergedNames: 1 });
        });
    });

    // rsync names one of the names of a file that it cannot read. The pass that copies every name by itself names them all,
    // and brings what a disk that does merge names lost: it may not be left out because of the unreadable file.
    it.each([
        { name: "is what was missing", second: ["b", "a"], merged: 0 },
        { name: "is not all that was missing", second: ["b"], merged: 1 },
    ])("an unreadable file with another name $name", async ({ second, merged }) => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-merged-"));
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        try {
            writeFileSync(join(dir, "README"), "x");
            const stdout = STATS_OUT.replace(/^Number of files: [^\n]*/, "Number of files: 4 (reg: 3, dir: 1)");
            const denied = (names: string[]) => names.map((path) => `rsync: [sender] send_files failed to open "/src/${path}": Permission denied (13)`).join("\n");
            const { fn, calls } = queuedExec([res({ exitCode: 23, stdout, stderr: denied(["b"]) }), res({ exitCode: 23, stdout, stderr: denied(second) })]);
            const spec: TransferSpec = { ...localSpec(), dst: { kind: "local", path: dir } };
            const { log, lines } = captureLogger();
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log, execFn: fn, staging: { resumed: false, discard: async () => undefined } }));
            expect(calls.map(({ args }) => args.includes("-H"))).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", mergedNames: merged, skippedCount: second.length });
            expect(lines.some((line) => line.includes("NOT in this backup: the disk"))).toBe(merged > 0);
        } finally {
            platform.mockRestore();
            rmSync(dir, { recursive: true });
        }
    });

    // rsync links a further name to the PATH of the first, and another file may have that path by then.
    it("where the disk merged names, every name is copied by itself and not linked again", async () => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-merged-"));
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        try {
            writeFileSync(join(dir, "README"), "x");
            const { fn, calls } = queuedExec([res({ stdout: STATS_OUT.replace(/^Number of files: [^\n]*/, "Number of files: 3 (reg: 2, dir: 1)") })]);
            const spec: TransferSpec = { ...localSpec(), dst: { kind: "local", path: dir } };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn, staging: { resumed: false, discard: async () => undefined } }));
            expect(calls.map(({ args }) => args.includes("-H"))).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", mergedNames: 1, how: { separateLinks: true } });
        } finally {
            platform.mockRestore();
            rmSync(dir, { recursive: true });
        }
    });

    // The folder `build` and `BUILD`, another name of a file: the pass that copies every name by itself names
    // `BUILD`. It was counted once more as a merged name.
    it.each([
        ["is not one that the disk merged as well", 3, 0, ""],
        // A file was deleted at the source since, and this pass deletes nothing: it makes up for a name.
        ["does not hide another one that is", 2, 1, ""],
        ["does not hide one when a folder was locked since", 3, 1, '\nrsync: [sender] opendir "/src/private" failed: Permission denied (13)'],
    ])("a name that is reported as not copied %s", async (_label, listed, mergedNames, more) => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-merged-"));
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        try {
            mkdirSync(join(dir, "build"));
            const stdout = (entries: number): string => STATS_OUT.replace(/^Number of files: [^\n]*/, `Number of files: ${entries} (reg: ${entries - 1}, dir: 1)`);
            const { fn } = queuedExec([res({ stdout: stdout(3) }), res({ stdout: stdout(listed), exitCode: 23, stderr: `recv_files: "${dir}/BUILD" is a directory${more}` })]);
            const spec: TransferSpec = { ...localSpec(), dst: { kind: "local", path: dir } };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn, staging: { resumed: false, discard: async () => undefined } }));
            expect(ok).toMatchObject({ status: "warning", skippedCount: more === "" ? 1 : 2, mergedNames });
        } finally {
            platform.mockRestore();
            rmSync(dir, { recursive: true });
        }
    });

    // `Docs/a` and `docs/b`: rsync deletes `a` when it comes to `docs`, which has no such file.
    describe("a disk that takes two folders for one", () => {
        const ROUND = res({ exitCode: 20, stderr: 'could not make way for new regular file: .\nrsync: [generator] link "/d/y/q" => y/q failed: No such file or directory (2)' });
        const DROPPED = res({ exitCode: 12, stderr: "rsync: connection unexpectedly closed (0 bytes received so far) [receiver]" });

        /** Whether each pass deleted, and whether it linked names. */
        const run = async (results: ExecResult[], staging: boolean, resumed = false, dst: Endpoint = localSpec().dst) => {
            const { fn, calls } = queuedExec(results);
            const { ok, err } = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), dst },
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    ...(staging ? { staging: { resumed, discard: async () => undefined } } : {}),
                }),
            );
            return { ok, err, deleted: calls.map(({ args }) => args.includes("--delete")), linked: calls.map(({ args }) => args.includes("-H")), calls };
        };

        it("a snapshot gets back in a last pass what the others deleted", async () => {
            const { ok, deleted, linked, calls } = await run([ROUND, res()], true);
            expect(ok?.status).toBe("success");
            expect(deleted).toEqual([true, true, false]);
            expect(linked).toEqual([true, false, false]);
            // An excluded file must stay out, and a folder may still make way for a file.
            expect(calls[2].args).not.toContain("--delete-excluded");
            expect(calls[2].args).toContain("--force");
        });

        it("a mirror has to delete, so it does not", async () => {
            expect((await run([ROUND, res()], false)).deleted).toEqual([true, true]);
        });

        it("after an interruption of that last pass, one deletes again first", async () => {
            const { ok, deleted, linked } = await run([ROUND, res(), DROPPED, res()], true);
            expect(ok?.status).toBe("success");
            expect(deleted).toEqual([true, true, false, true, false]);
            // It knows the disk by now.
            expect(linked).toEqual([true, false, false, false, false]);
        });

        it("what may be half a file is deleted before that", async () => {
            const pipe = res({ stdout: `skipping non-regular file "p"\n${STATS_OUT}` });
            const { deleted, calls } = await run([ROUND, pipe], true, true, { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/d" });
            const last = deleted.lastIndexOf(true);
            expect(deleted.slice(last + 1)).toEqual([false]);
            expect(calls[last].excludes).toEqual(["/p"]);
        });

        // It is left out from then on, and what is excluded stays where it is without --delete.
        it("a file that got damaged in that last pass is deleted, and then the others come back", async () => {
            const damaged = res({ exitCode: 23, stderr: "ERROR: b failed verification -- update discarded.", stdout: STATS_OUT });
            const { ok, deleted, calls } = await run([ROUND, res(), damaged, res()], true);
            expect(deleted).toEqual([true, true, false, true, false]);
            expect(calls.map(({ excludes }) => excludes)).toEqual([[], [], [], ["/b"], ["/b"]]);
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["b"] });
        });

        it("a file that the source deleted meanwhile does not hide that a name is missing", async () => {
            const dir = mkdtempSync(join(tmpdir(), "backupkit-merged-"));
            const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
            try {
                writeFileSync(join(dir, "README"), "x");
                writeFileSync(join(dir, "gone"), "x");
                const listed = (files: number) => res({ stdout: STATS_OUT.replace(/^Number of files: [^\n]*/, `Number of files: ${files + 1} (reg: ${files}, dir: 1)`) });
                const { ok, deleted } = await run([listed(3), listed(2)], true, false, { kind: "local", path: dir });
                expect(deleted).toEqual([true, false]);
                expect(ok).toMatchObject({ status: "warning", mergedNames: 1, stored: 2 });
            } finally {
                platform.mockRestore();
                rmSync(dir, { recursive: true });
            }
        });

        // Seen on a push to exFAT: nothing here says that the disk merges names.
        it("neither does the pass that copies every name by itself", async () => {
            const refused = res({ exitCode: 23, stderr: 'rsync: [generator] link "/d/docs/b" => Docs/b failed: Operation not supported (45)' });
            const { deleted, linked } = await run([refused, res()], true);
            expect(deleted).toEqual([true, false]);
            expect(linked).toEqual([true, false]);
        });

        it("other runs always delete", async () => {
            expect((await run([res()], true)).deleted).toEqual([true]);
        });
    });

    // rsync skips it and leaves what the copy has under that name.
    describe("a file that is a socket, a pipe or a device now", () => {
        /** Numbers that fit the one file in `dir`. */
        const ONE_FILE = NOTHING_NEW.replace(/^Number of files: [^\n]*/, "Number of files: 4 (reg: 1, dir: 1, special: 2)");
        const SKIPPED = `skipping non-regular file "x"\nskipping non-regular file "run/sock"\n${ONE_FILE}`;
        let dir = "";

        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), "backupkit-replaced-"));
            writeFileSync(join(dir, "x"), "half of the old fi");
        });

        afterEach(() => rmSync(dir, { recursive: true }));

        /** Run over scripted results into `dir`; what each pass left out, and which ones deleted in spite of read errors. */
        async function run(results: ExecResult[], kind: "fresh" | "resumed" | "mirror", dst: Endpoint = { kind: "local", path: dir }) {
            const { fn, calls } = queuedExec(results);
            const outcome = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...localSpec(), dst },
                    retryAttempts: 5,
                    log: captureLogger().log,
                    execFn: fn,
                    staging: kind === "mirror" ? undefined : { resumed: kind === "resumed", discard: async () => undefined },
                }),
            );
            return { ...outcome, excludes: calls.map((call) => call.excludes), kept: calls.flatMap((call) => call.kept), swept: calls.map(({ args }) => args.includes("--ignore-errors")) };
        }

        it.each(["resumed", "mirror"] as const)("one more pass deletes it from the copy, once (%s)", async (kind) => {
            const { ok, excludes, kept } = await run([res({ stdout: SKIPPED })], kind);
            expect(excludes).toEqual([[], ["/x"]]);
            expect(kept).toEqual([]);
            expect(ok).toMatchObject({ status: "success", skippedCount: 0 });
        });

        // The look before the run counted nothing: a folder of 300 files took weeks, under "is its disk going away?".
        it("what is deleted for that does not count for the limit of a mirror", async () => {
            rmSync(join(dir, "x"));
            mkdirSync(join(dir, "x", "sub"), { recursive: true });
            ["a", "b", "sub/c"].forEach((name) => writeFileSync(join(dir, "x", name), ""));
            const limits = async (over: Partial<TransferSpec>): Promise<(string | undefined)[]> => {
                const { fn, calls } = queuedExec([res({ stdout: SKIPPED })]);
                const spec = { ...localSpec(), dst: { kind: "local" as const, path: dir }, mirror: { maxDelete: 10 }, ...over };
                await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 1, log: captureLogger().log, execFn: fn }));
                return calls.map(({ args }) => args.find((arg) => arg.startsWith("--max-delete")));
            };
            expect(await limits({})).toEqual(["--max-delete=10", "--max-delete=15"]);
            rmSync(join(dir, "x"), { recursive: true });
            writeFileSync(join(dir, "x"), "");
            expect(await limits({})).toEqual(["--max-delete=10", "--max-delete=11"]);
            // There nobody can count them, but there are two names.
            const remote: Endpoint = { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: dir };
            expect(await limits({ dst: remote })).toEqual(["--max-delete=10", "--max-delete=12"]);
        });

        // rsync exits 0 there: "Success", and the /dev/null of a chroot was in no backup.
        it.each(["fresh", "resumed", "mirror"] as const)("one that this account may not make is named when `preserveDevices` is on (%s)", async (kind) => {
            const { fn, calls } = queuedExec([res({ stdout: SKIPPED }), res({ stdout: ONE_FILE })]);
            const { log, lines } = captureLogger();
            const spec = { ...localSpec(), dst: { kind: "local" as const, path: dir } };
            const { ok } = await settle(
                runTransfer({
                    rsyncBin: "/bin/rsync",
                    spec: { ...spec, options: { ...spec.options, preserveDevices: true } },
                    retryAttempts: 1,
                    log,
                    execFn: fn,
                    staging: kind === "mirror" ? undefined : { resumed: kind === "resumed", discard: async () => undefined },
                }),
            );
            // The second pass has the one that is in the copy in its excludes, and does not name it any more.
            expect(calls).toHaveLength(kind === "fresh" ? 1 : 2);
            expect(ok).toMatchObject({ status: "warning", skippedFiles: ["x", "run/sock"], skippedCount: 2 });
            expect(ok?.leftOut).toEqual(expect.arrayContaining(["x", "run/sock"]));
            expect(lines).toEqual([expect.stringContaining("x (only root can make a device), run/sock (only root can make a device). Write the copy as root, set `preserveDevices` to false, or add them to this target's exclude list.")]);
        });

        it("nothing of the kind can be in a snapshot that started empty", async () => {
            expect((await run([res({ stdout: SKIPPED })], "fresh")).excludes).toEqual([[]]);
        });

        it("nor when the copy has nothing of that name", async () => {
            renameSync(join(dir, "x"), join(dir, "y"));
            expect((await run([res({ stdout: SKIPPED })], "mirror")).excludes).toEqual([[]]);
        });

        it("on another machine nobody can look, so it is left out to be sure", async () => {
            const remote: Endpoint = { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: dir };
            expect((await run([res({ stdout: SKIPPED })], "resumed", remote)).excludes).toEqual([[], ["/x", "/run/sock"]]);
        });

        // A folder of sockets on a server was never backed up: "the source had 53 files and has 13 now - was its disk unplugged?"
        it.each(["mirror", "resumed"] as const)("the pass that leaves them out counts them all the same (%s)", async (kind) => {
            const names = Array.from({ length: 40 }, (_, index) => `s${index}`);
            const all = NOTHING_NEW.replace(/^Number of files: [^\n]*/, "Number of files: 53 (reg: 10, dir: 3, special: 40)");
            const rest = all.replace("53 (reg: 10, dir: 3, special: 40)", "13 (reg: 10, dir: 3)");
            const remote: Endpoint = { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: dir };
            const first = res({ stdout: `${names.map((name) => `skipping non-regular file "${name}"\n`).join("")}${all}` });
            const { ok, excludes } = await run([first, res({ stdout: rest })], kind, remote);
            expect(excludes.map((left) => left.length)).toEqual([0, 40]);
            expect(ok).toMatchObject({ status: "success", stats: { totalFiles: 53 } });
            // A disk that went away meanwhile is noticed as before.
            const { err } = await run([first, res({ stdout: rest.replace("13 (reg: 10, dir: 3)", "1 (dir: 1)") })], kind, remote);
            expect((err as Error).message).toMatch(/^the source had 53 files when this backup started and has 1 now/);
            // Nor does it look as if there were still files in a small source: who called this refuses an empty one.
            const small = (files: string): string => NOTHING_NEW.replace(/^Number of files: [^\n]*/, `Number of files: ${files}`);
            const two = res({ stdout: `skipping non-regular file "a"\nskipping non-regular file "b"\n${small("4 (reg: 1, dir: 1, special: 2)")}` });
            expect((await run([two, res({ stdout: small("1 (dir: 1)") })], kind, remote)).ok).toMatchObject({ stats: { totalFiles: 1 } });
            expect((await run([two, res({ stdout: small("2 (reg: 1, dir: 1)") })], kind, remote)).ok).toMatchObject({ stats: { totalFiles: 4 } });
            // One that never had more than them has not lost anything.
            const only = res({ stdout: two.stdout.replace("4 (reg: 1, dir: 1, special: 2)", "3 (dir: 1, special: 2)") });
            expect((await run([only, res({ stdout: small("1 (dir: 1)") })], kind, remote)).ok).toMatchObject({ stats: { totalFiles: 3 } });
        });

        it("a pass that could not delete it is followed by one that does", async () => {
            const undeleted = res({
                exitCode: 23,
                stdout: `IO error encountered -- skipping file deletion\n${ONE_FILE}`,
                stderr: 'rsync: [sender] opendir "/src/closed" failed: Permission denied (13)',
            });
            const { excludes, swept } = await run([res({ stdout: SKIPPED }), undeleted, res({ stdout: ONE_FILE })], "resumed");
            expect(excludes).toEqual([[], ["/x"], ["/x"]]);
            expect(swept).toEqual([false, false, true]);
        });
    });

    // --fake-super stores each as an ordinary file. rsync does not count it as one, so there was always one too many:
    // an interrupted backup started over each time, and a name that the disk had merged was not missed.
    describe("pipes and devices that are to be kept", () => {
        const FOUR = STATS_OUT.replace(/^Number of files: [^\n]*/, "Number of files: 4 (reg: 2, dir: 1, special: 1)");
        let dir = "";

        beforeEach(() => {
            vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
            dir = mkdtempSync(join(tmpdir(), "backupkit-pipes-"));
            for (const name of ["one", "two", "pipe"]) {
                writeFileSync(join(dir, name), "x");
            }
        });

        afterEach(() => {
            vi.restoreAllMocks();
            rmSync(dir, { recursive: true });
        });

        /** One run over scripted results that keeps them, with or without --fake-super. */
        const run = async (results: ExecResult[], fakeSuper: boolean, preserveDevices = true) => {
            const { fn, calls } = queuedExec(results);
            let discards = 0;
            const local = localSpec();
            const spec: TransferSpec = { ...local, dst: { kind: "local", path: dir }, fakeSuper, options: { ...local.options, preserveDevices } };
            const staging = { resumed: true, discard: async () => void (discards += 1) };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn, staging }));
            return { ok, passes: calls.length, discards };
        };

        it("count as the files that --fake-super makes of them", async () => {
            const { ok, ...rest } = await run([res({ stdout: FOUR })], true);
            expect(rest).toEqual({ passes: 1, discards: 0 });
            expect(ok).toMatchObject({ status: "success", mergedNames: 0, stored: 4 });
            rmSync(join(dir, "two"));
            expect((await run([res({ stdout: FOUR })], true)).ok).toMatchObject({ status: "warning", mergedNames: 1 });
        });

        it("not when they are left out of the copy", async () => {
            rmSync(join(dir, "pipe"));
            expect((await run([res({ stdout: FOUR })], true, false)).ok).toMatchObject({ status: "success", mergedNames: 0, stored: 3 });
        });

        it("and in the look before a transfer", async () => {
            const { fn } = queuedExec([res({ stdout: FOUR })]);
            const spec: TransferSpec = { ...localSpec(), options: { ...localSpec().options, preserveDevices: true } };
            const look = async (fakeSuper: boolean) => (await dryRunStats({ rsyncBin: "/bin/rsync", spec: { ...spec, fakeSuper }, log: captureLogger().log, execFn: fn })).entries;
            expect([await look(true), await look(false)]).toEqual([4, 3]);
        });

        // A file became a pipe, and that disk has no pipes: the old file stays, and hid one name that the disk had lost.
        it("the older file of that name in a mirror hides no missing one", async () => {
            const { fn } = queuedExec([res({ exitCode: 23, stdout: FOUR.replace("reg: 2", "reg: 3"), stderr: `rsync: [generator] mknod "${dir}/pipe" failed: Operation not supported (45)` })]);
            const local = localSpec();
            const spec: TransferSpec = { ...local, dst: { kind: "local", path: dir }, options: { ...local.options, preserveDevices: true } };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn }));
            expect(ok).toMatchObject({ status: "warning", skippedCount: 1, mergedNames: 1 });
        });

        // exFAT: every run of the mirror failed on it.
        it("one that the disk cannot hold is named, and is no missing name as well", async () => {
            rmSync(join(dir, "pipe"));
            const { ok } = await run([res({ exitCode: 23, stdout: FOUR, stderr: `rsync: [generator] mknod "${dir}/pipe" failed: Operation not supported (45)` })], false);
            expect(ok).toMatchObject({ status: "warning", skippedCount: 1, mergedNames: 0, stored: 3, leftOut: ["pipe"] });
            expect(ok?.skippedFiles[0]).toBe("pipe");
        });
    });

    // The path was that of the unfinished snapshot, which has another name by then, and the advice was to see whether it is readable.
    it("a name that the disk of the copy cannot store is named as in the source, with what can be done about it", async () => {
        const at = localSpec().dst.path;
        const store = (name: string): string => `rsync: [receiver] mkstemp "${at}/${name}" failed: Illegal byte sequence (92)`;
        const read = 'rsync: [sender] send_files failed to open "/s/secret": Permission denied (13)';
        const { lines, log } = captureLogger();
        const named = async (stderr: string): Promise<string> => {
            lines.length = 0;
            const { fn } = queuedExec([res({ exitCode: 23, stderr }), res({ exitCode: 23, stderr }), res({ exitCode: 23, stderr })]);
            await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
            return lines.find((line) => line.includes("could not copy")) ?? "";
        };
        expect(await named(store(".\\#351a.AbCdEf"))).toContain(
            "could not copy \\#351a (Illegal byte sequence), so the copy has at most an older version. The disk of the copy cannot store it - rename it, use another disk, or add it to this target's exclude list.",
        );
        expect(await named(`${store(".a.AbCdEf")}\n${store(".b.AbCdEf")}`)).toContain("cannot store them - rename them, use another disk, or add them to");
        expect(await named(`${store(".a.AbCdEf")}\n${read}`)).toContain("Check that they exist and are readable, or add them to");
    });

    // rsync counts a file that it could not save as sent: "6 files copied", of two names that the disk refused three times.
    it.each([[2, 0, 0], [12, 10, 4096]])("what the disk refused was not copied: %i sent, %i saved", async (sent, saved, bytes) => {
        const stderr = [".a.AbCdEf", ".b.AbCdEf"].map((name) => `rsync: [receiver] mkstemp "/d/${name}" failed: Illegal byte sequence (92)`).join("\n");
        const none = res({ exitCode: 23, stderr, stdout: NOTHING_NEW.replace("transferred: 0", "transferred: 2") });
        const { fn } = queuedExec([res({ exitCode: 23, stderr, stdout: STATS_OUT.replace("transferred: 12", `transferred: ${sent}`) }), none, none]);
        const result = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn }));
        expect(result.ok).toMatchObject({ status: "warning", stats: { filesTransferred: saved, totalTransferredSize: bytes } });
    });

    // With --xattrs, rsync gives a new read-only folder its mode too early.
    describe("a mirror with attributes and a new read-only folder", () => {
        const LOCKED = 'rsync: [receiver] mkstemp "/d/ro/.f.AbCdEf" failed: Permission denied (13)';
        const run = async (results: ExecResult[], xattrs: boolean) => {
            const { fn, calls } = queuedExec(results);
            const spec: TransferSpec = { ...localSpec(), options: { ...localSpec().options, xattrs }, mirror: { maxDelete: 1 } };
            return { ...(await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn }))), passes: calls.length };
        };

        it("gets the files in with another pass", async () => {
            const { ok, passes } = await run([res({ exitCode: 23, stderr: LOCKED }), res()], true);
            expect(ok?.status).toBe("success");
            expect(passes).toBe(2);
        });

        it("fails when that does not help, and at once when it has nothing to do with attributes", async () => {
            const stuck = await run([res({ exitCode: 23, stderr: LOCKED })], true);
            expect(String((stuck.err as Error).message)).toContain("mkstemp");
            expect(stuck.passes).toBe(4);
            expect((await run([res({ exitCode: 23, stderr: LOCKED })], false)).passes).toBe(1);
            const full = await run([res({ exitCode: 23, stderr: LOCKED.replace("Permission denied (13)", "No space left on device (28)") })], true);
            expect(full.passes).toBe(1);
        });
    });

    it("a mirror names the new file that has no place, because the old thing could not be deleted", async () => {
        const stderr = "rsync: [generator] delete_file: unlink(cur/old) failed: Operation not permitted (1)\ncould not make way for new regular file: cur";
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log, lines } = captureLogger();
        const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
        // `verify` failed every run on what the transfer had named.
        expect(ok).toMatchObject({ status: "warning", skippedFiles: ["cur"], leftOut: ["cur"] });
        const said = lines.filter((l) => l.includes("could not copy cur (what has this name in the copy could not be deleted)"));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain("Delete what has that name from the copy yourself, or add it to this target's exclude list");
        expect(said[0]).not.toContain("readable");
    });

    it("and says to look at the source as well when that is where another one failed", async () => {
        const stderr = `rsync: [sender] send_files failed to open "/src/s": Permission denied (13)\ncould not make way for new regular file: cur`;
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { log, lines } = captureLogger();
        await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
        expect(lines.some((l) => l.includes("Check that they exist and are readable"))).toBe(true);
    });

    // One line of the other machine made this one read a private key and send it, as rules for the next pass.
    it.each(["snapshot", "mirror"])("a file name that is no path ends the run, and rsync is not started again (%s)", async (kind) => {
        for (const name of ["x\\#000.- /root/.ssh/id_ed25519", "../2026-01-01T000000Z"]) {
            const { fn, calls } = queuedExec([res({ stderr: `ERROR: ${name} failed verification -- update discarded.` })]);
            const staging = kind === "mirror" ? undefined : { resumed: false, discard: async () => undefined };
            const { ok, err } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn, staging }));
            expect(ok).toBeUndefined();
            expect(err).toMatchObject({ code: "transfer", retriable: false });
            expect(calls).toHaveLength(1);
        }
    });

    // It failed every run: the check found missing what the transfer had named.
    it("tells `verify` about links the disk cannot store", async () => {
        const stderr = 'rsync: [generator] symlink "/store/t/2026-08-10T031500Z.partial/sub/l" -> "x" failed: Operation not supported (45)';
        const { fn } = queuedExec([res({ exitCode: 23, stderr })]);
        const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log: captureLogger().log, execFn: fn }));
        expect(ok?.leftOut).toEqual(["sub/l"]);
    });

    // On Linux --fake-super stores a symlink as a small text file; without the
    // attribute that says so, that is all that is left of the link.
    describe("a disk that has no extended attributes", () => {
        const REFUSED = 'rsync: [receiver] failed to write xattr user.rsync.%stat for "/d/link": Operation not supported (95)';

        it.each([false, true])("runs once more without --fake-super, says what is missing, and checks without it (cut off: %s)", async (truncated) => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: REFUSED, truncated }), res()]);
            const { log, lines } = captureLogger();
            const spec = { ...localSpec(), fakeSuper: true };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log, execFn: fn, staging: { resumed: false, discard: async () => undefined } }));
            expect(calls.map(({ args }) => args.includes("-M--fake-super"))).toEqual([true, false]);
            expect(ok).toMatchObject({ status: "warning", skippedCount: 0, how: { fakeSuper: "refused" } });
            expect(lines.some((l) => l.includes("owners are not in this backup"))).toBe(true);

            await settle(verifyTransfer({ rsyncBin: "/bin/rsync", spec, transferred: ok as TransferResult, log, execFn: fn }));
            expect(calls[2].args).toContain("--checksum");
            expect(calls[2].args).not.toContain("-M--fake-super");
        });

        it("a dropped link does not switch it on again", async () => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: REFUSED }), res({ exitCode: 12 }), res()]);
            const spec = { ...localSpec(), fakeSuper: true };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn }));
            expect(calls.map(({ args }) => args.includes("-M--fake-super"))).toEqual([true, false, false]);
            expect(ok?.how.fakeSuper).toBe("refused");
        });

        it("means nothing when it was not asked for", async () => {
            const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: REFUSED })]);
            const { log, lines } = captureLogger();
            await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
            expect(calls).toHaveLength(1);
            expect(lines.some((l) => l.includes("owners are not in this backup"))).toBe(false);
        });
    });

    // Every line of rsync used to count as a file that is not there, so three
    // complaints about owners hid three merged files.
    it.each([
        { name: "two files short", files: 5, stderr: "", merged: 2, stored: 3, storedFiles: 4 },
        { name: "complaints about owners explain nothing", files: 5, stderr: 'rsync: [receiver] chown "/d/a" failed: Operation not permitted (1)', merged: 2, stored: 3, storedFiles: 4 },
        {
            name: "one could not be opened, one could not be stored",
            files: 5,
            stderr: 'rsync: [sender] send_files failed to open "/src/x": Permission denied (13)\nrsync: [receiver] mkstemp "/d/.y.AbCdEf" failed: File name too long (63)',
            merged: 0,
            stored: 3,
            storedFiles: 2,
        },
        {
            name: "a folder that could not be made took an unknown number with it",
            files: 9,
            stderr: 'rsync: [generator] recv_generator: mkdir "/d/z" failed: File name too long (63)\n*** Skipping any contents from this failed directory ***',
            merged: 0,
            stored: 8,
            storedFiles: 7,
        },
    ])("names the disk merged: $name", async ({ files, stderr, merged, stored, storedFiles }) => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-count-"));
        const unmade = stderr.includes("mkdir") ? 1 : 0;
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        try {
            writeFileSync(join(dir, "a"), "x");
            writeFileSync(join(dir, "b"), "x");
            const stdout = STATS_OUT.replace(/^Number of files: [^\n]*/m, `Number of files: ${files} (reg: ${files - 1 - unmade}, dir: ${1 + unmade})`);
            const { fn } = queuedExec([res({ exitCode: stderr === "" ? 0 : 23, stdout, stderr })]);
            const spec: TransferSpec = { ...localSpec(), dst: { kind: "local", path: dir } };
            const { ok } = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec, retryAttempts: 5, log: captureLogger().log, execFn: fn }));
            expect(ok).toMatchObject({ mergedNames: merged, stored, storedFiles });
        } finally {
            platform.mockRestore();
            rmSync(dir, { recursive: true });
        }
    });

    // A mirror still has the file as it was before.
    it("an unreadable file in a mirror: the copy keeps its older version", async () => {
        const { fn } = queuedExec([res({ exitCode: 23, stderr: 'rsync: [sender] send_files failed to open "/src/a": Permission denied (13)' })]);
        const { log, lines } = captureLogger();
        await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
        expect(lines.some((l) => l.includes("could not copy /src/a (Permission denied), so the copy has at most an older version"))).toBe(true);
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

    // The server went down for a restart, ended its rsync, and `retry` was not used.
    it("the far side being told to stop is tried again, but not once this run is stopped itself", async () => {
        const stopped = res({ exitCode: 20, stdout: "", stderr: "rsync error: received SIGINT, SIGTERM, or SIGHUP (code 20) at rsync.c(716)" });
        const { fn, calls } = queuedExec([stopped, res()]);
        const { log } = captureLogger();
        const outcome = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: fn }));
        expect(outcome.err).toBeUndefined();
        expect(calls.length).toBeGreaterThan(1);

        const controller = new AbortController();
        let runs = 0;
        const ctrlC: ExecFn = async () => {
            runs += 1;
            controller.abort();
            return stopped;
        };
        const ended = await settle(runTransfer({ rsyncBin: "/bin/rsync", spec: localSpec(), retryAttempts: 5, log, execFn: ctrlC, signal: controller.signal }));
        expect(runs).toBe(1);
        expect(String((ended.err as Error).message)).toContain("rsync was told to stop (rsync exit 20) - the server may be shutting down");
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
        expect(outcome.ok).toEqual({ filesTransferred: 12, totalFiles: 100, totalTransferredSize: 4096, deletedFiles: 0, deletedEntries: 0, createdFiles: 0, createdFolders: 0, entries: 100, folders: 10 });
        // The stats are the last thing rsync prints, after a line for every socket.
        expect(calls[0].options?.maxCapturedChars).toBe(16 * 1024 * 1024);
        expect(calls[0].options?.fewOf).toBe(ofEveryFile);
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

    // Ctrl-C during the look at the source: rsync says it was told to stop, and that was "retrying (2/3)".
    it("a stop is not tried again", async () => {
        const controller = new AbortController();
        const calls: number[] = [];
        const { log, lines } = captureLogger();
        const outcome = await settle(dryRunStats({
            rsyncBin: "/bin/rsync", spec: localSpec(), log, signal: controller.signal,
            execFn: async () => {
                calls.push(1);
                controller.abort();
                return res({ exitCode: 20, stderr: "rsync error: received SIGINT, SIGTERM, or SIGHUP (code 20)" });
            },
        }));
        expect(calls).toHaveLength(1);
        expect(outcome.err).toBeDefined();
        expect(lines).toEqual([]);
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

    // rsync still prints stats for it: "Number of files: 0", which every guard
    // downstream reads as an empty source, and a dry run reported as fine.
    it("a source that is not there fails, and is not retried", async () => {
        const { fn, calls } = queuedExec([res({ exitCode: 23, stderr: 'rsync: [sender] change_dir "/s" failed: No such file or directory (2)' })]);
        const outcome = await settle(dryRunStats({ rsyncBin: "/bin/rsync", spec: localSpec(), log: captureLogger().log, execFn: fn }));
        expect(calls).toHaveLength(1);
        expect(String((outcome.err as Error).message)).toContain("the SOURCE directory could not be entered");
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

describe("verifyTransfer", () => {
    /** A finished transfer that left `leftOut` out. */
    const done = (overrides: Partial<TransferResult> = {}): TransferResult => ({
        status: "success",
        attempts: [],
        stats: null,
        skippedFiles: [],
        skippedCount: 0,
        mergedNames: 0,
        flaws: [],
        stored: null,
        storedFiles: null,
        leftOut: [],
        extrasLeft: false,
        how: { fakeSuper: false },
        ...overrides,
    });

    /** One verify pass over scripted results. */
    async function verify(results: ExecResult[], transferred = done(), spec = localSpec()) {
        const { fn, calls } = queuedExec(results);
        const outcome = await settle(
            verifyTransfer({ rsyncBin: "/bin/rsync", spec, transferred, log: captureLogger().log, execFn: fn }),
        );
        return { ...outcome, calls };
    }

    it("reads every file again and returns the lines about content, not those about attributes", async () => {
        const { ok, calls } = await verify([res({ stdout: ".d..t...... ./\n>fc........ a\ncL+++++++++ l -> x\n*deleting   b\n" })]);
        expect(ok?.map((entry) => entry.line)).toEqual([">fc........ a", "cL+++++++++ l -> x", "*deleting   b"]);
        expect(calls[0].args).toContain("--checksum");
        expect(calls[0].args).toContain("--dry-run");
        // On an exFAT disk there is a line for each file in both of its outputs.
        expect(calls[0].options?.maxCapturedChars).toBe(64 * 1024 * 1024);
        expect(calls[0].options?.fewOf).toBe(ofEveryFile);
    });

    // HFS+ lists `é` as two characters: a push to such a Mac with `verify` never was a backup.
    it("an extra name outside ASCII on a server says nothing, any other difference does", async () => {
        const listed = res({ stdout: "*deleting   cafe\\#314\\#201\n*deleting   plain\n>fc........ caf\\#303\\#251\n" });
        const push: TransferSpec = { ...localSpec(), dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/b/x.partial" } };
        expect((await verify([listed], done(), push)).ok).toHaveLength(2);
        expect((await verify([listed], done(), push)).ok?.map(({ line }) => line.slice(0, 9))).toEqual(["*deleting", ">fc......"]);
        expect((await verify([listed])).ok).toHaveLength(3);
    });

    // Mode 0000, like /etc/shadow of some servers, where the account of the source may read it: every run of a mirror failed,
    // and said that a disk may be failing.
    it.skipIf(process.getuid?.() === 0)("a file in the copy that this user may not read back is named, and no difference", async () => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-closed-"));
        for (const [name, mode] of [["shadow \u00e9", 0o000], ["open", 0o600]] as const) {
            writeFileSync(join(dir, name), "x", { mode });
        }
        const spec: TransferSpec = { ...localSpec(), dst: { kind: "local", path: dir } };
        const { log, lines } = captureLogger();
        const check = async (stdout: string, to = spec) =>
            (await settle(verifyTransfer({ rsyncBin: "/bin/rsync", spec: to, transferred: done(), log, execFn: queuedExec([res({ stdout })]).fn }))).ok?.map(({ name }) => name);
        const closed = ">fc........ shadow \\#303\\#251 [9 2026/08/01-00:00:00]\n";
        expect(await check(closed)).toEqual([]);
        expect(lines).toEqual([expect.stringMatching(/WARN.*1 file in the copy could not be checked, because you may not read it: shadow/)]);
        lines.length = 0;
        // One that can be read, or is not there, is a difference as ever. So is a name that is deleted.
        expect(await check(`${closed}>fc........ open\n>f+++++++++ gone\n*deleting   open\n`)).toEqual(["open", "gone", "open"]);
        expect(lines).toHaveLength(1);
        lines.length = 0;
        // Nobody can look on a server.
        const remote: Endpoint = { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: dir };
        expect(await check(closed, { ...spec, dst: remote })).toHaveLength(1);
        expect(lines).toEqual([]);
        for (let i = 0; i < 6; i += 1) {
            writeFileSync(join(dir, `c${i}`), "x", { mode: 0o000 });
        }
        expect(await check(Array.from({ length: 6 }, (_, i) => `>fc........ c${i}\n`).join(""))).toEqual([]);
        expect(lines).toEqual([expect.stringContaining("6 files in the copy could not be checked, because you may not read them: c0, c1, c2, c3, c4, ...")]);
        rmSync(dir, { recursive: true });
    });

    it("tells a file that changed from one whose content differs all the same", async () => {
        const stdout = [
            ">f.st...... log [120 2026/08/10-03:15:00]",
            ">fc........ photo.jpg [9 2026/08/01-00:00:00]",
            "<fc..p..... sent [9 2026/08/01-00:00:00]",
            "hf          two => one [4 2026/08/01-00:00:00]",
            "cL+++++++++ l -> a [b] [3 2026/08/01-00:00:00]",
            "*deleting   old/ [0 1970/01/01-00:00:00]",
            ".f...p..... mode [4 2026/08/01-00:00:00]",
        ].join("\n");
        expect((await verify([res({ stdout })])).ok).toEqual([
            { line: ">f.st...... log", name: "log", stamp: "120 2026/08/10-03:15:00", damaged: false },
            { line: ">fc........ photo.jpg", name: "photo.jpg", stamp: "9 2026/08/01-00:00:00", damaged: true },
            { line: "<fc..p..... sent", name: "sent", stamp: "9 2026/08/01-00:00:00", damaged: true },
            { line: "hf          two => one", name: "two", stamp: "4 2026/08/01-00:00:00", damaged: false },
            { line: "cL+++++++++ l -> a [b]", name: "l", stamp: "3 2026/08/01-00:00:00", damaged: false },
            { line: "*deleting   old/", name: "old/", stamp: "0 1970/01/01-00:00:00", damaged: false },
        ]);
    });

    // Without a single change line there is nothing to count, so only the exit
    // code tells "everything matches" from "nothing was compared".
    it.each([
        { exitCode: 12, stderr: "rsync: connection unexpectedly closed (0 bytes received so far) [sender]", passes: 3 },
        { exitCode: 11, stderr: "rsync: read error: Input/output error (5)", passes: 1 },
        { exitCode: 23, stderr: 'rsync: [sender] read errors mapping "/src/new": Input/output error (5)', passes: 1 },
        { exitCode: 23, stderr: 'rsync: [sender] change_dir "/src" failed: No such file or directory (2)', passes: 1 },
        { exitCode: 23, stderr: "", passes: 1 },
    ])("exit $exitCode ($stderr) and no change lines: not verified, and not 'differences' either", async ({ exitCode, stderr, passes }) => {
        const { ok, err, calls } = await verify([res({ exitCode, stderr, stdout: "" })]);
        expect(ok).toBeUndefined();
        expect(String((err as Error).message)).toContain("checking the copy against the source did not finish");
        expect(calls).toHaveLength(passes);
    });

    it("a dropped link is tried again", async () => {
        const { ok, calls } = await verify([res({ exitCode: 12, stdout: "" }), res({ stdout: "" })]);
        expect(ok).toEqual([]);
        expect(calls).toHaveLength(2);
    });

    it("output that was cut off is not a pass", async () => {
        expect(String(((await verify([res({ stdout: "", truncated: true })])).err as Error).message)).toContain("more than backupkit can read");
    });

    it("files that vanished since, or attributes that cannot be read, do not matter", async () => {
        expect((await verify([res({ exitCode: 24, stdout: "", stderr: 'file has vanished: "/src/t"' })])).ok).toEqual([]);
        const metadata = 'rsync: [sender] failed to read xattr rsync.%stat for "/src/a": Permission denied (13)';
        expect((await verify([res({ exitCode: 23, stdout: "", stderr: metadata })])).ok).toEqual([]);
    });

    it("does not look at what the transfer left out, nor counts what is there of it as extra", async () => {
        const stdout = "*deleting   closed/x\n*deleting   closed/\n*deleting   closed-too\n";
        const { ok, calls } = await verify([res({ stdout })], done({ leftOut: ["closed", "a b"] }));
        expect(calls[0].excludes).toEqual(["/closed", "/a b"]);
        expect(ok?.map((entry) => entry.line)).toEqual(["*deleting   closed-too"]);
    });

    // A folder that can no longer be read costs a warning. Together with `verify` it was no backup at all.
    it("names what it was not allowed to read, once, next to what differs", async () => {
        const stderr = [
            'rsync: [sender] opendir "/src/private" failed: Permission denied (13)',
            'rsync: [sender] send_files failed to open "/src/n\\#303\\#251w": Permission denied (13)',
        ].join("\n");
        const { ok } = await verify([res({ exitCode: 23, stderr, stdout: ">f+++++++++ n\\#303\\#251w [4 2026/08/10-03:15:00]\n" })]);
        expect(ok).toEqual([
            { line: "private (could not be read)", name: "private", stamp: "unreadable", damaged: false },
            { line: ">f+++++++++ n\\#303\\#251w", name: "n\\#303\\#251w", stamp: "4 2026/08/10-03:15:00", damaged: false },
        ]);
    });

    it("a mirror that could not delete still finds a changed file", async () => {
        const { ok } = await verify([res({ stdout: "*deleting   old\n>fc........ a\n" })], done({ extrasLeft: true }));
        expect(ok?.map((entry) => entry.line)).toEqual([">fc........ a"]);
    });
});
