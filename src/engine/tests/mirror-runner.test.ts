/**
 * State-machine tests for the MIRROR pipeline against fake transfer/estimate
 * functions: the in-place destination (no snapshot subdirectory, no `.partial`,
 * no `--link-dest`), window dedup from the run reports, the pre-transfer
 * collapse guard and its `--force` override, dry-run, verify, and abort.
 *
 * The load-bearing one is "refuses BEFORE the transfer": a mirror runs
 * `--delete --force` against a live tree, so a guard that fires afterwards -
 * the way the snapshot pipeline's does - would fire over an already-deleted
 * archive.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { TransferError } from "../../shared/errors.js";
import type { dryRunStats, runTransfer, TransferResult } from "../../rsync/rsync.js";
import { runMirror, type MirrorRunnerDeps } from "../internal/target-runner.js";
import { captureLogger, makeExecResult, makeStats, makeTarget, makeTransferResult } from "./fakes.js";
import type { RunStats } from "../types.js";

/** What a test says about the disk of the copy, instead of asking it. */
const fit = vi.hoisted((): { rewritesNames?: boolean } => ({}));
vi.mock("../../rsync/rsync.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../rsync/rsync.js")>();
    return {
        ...real,
        fitToDisk: async (spec: Parameters<typeof real.fitToDisk>[0]) =>
            fit.rewritesNames === undefined ? real.fitToDisk(spec) : { ...spec, rewritesNames: fit.rewritesNames },
    };
});

/** Fixed run instant. */
const NOW = new Date("2026-08-10T12:00:00.000Z");

/** An hourly mirror target: local source, local destination, nothing else set. */
function mirrorTarget(overrides: Parameters<typeof makeTarget>[0] = {}) {
    return makeTarget({
        name: "persistance",
        mode: "mirror",
        retention: null,
        minFree: null,
        destination: "/Volumes/persistance",
        dst: { kind: "local", path: "/Volumes/persistance" },
        schedule: { interval: "hour", intervalCount: 1, at: "00:00", on: "mon", dayOfMonth: 1 },
        ...overrides,
    });
}

/** A fake transfer resolving with `outcome` (or throwing it), recording its params. */
function fakeTransfer(outcome: TransferResult | Error, seen: unknown[] = []): typeof runTransfer {
    return async (params) => {
        seen.push(params);
        if (outcome instanceof Error) {
            throw outcome;
        }
        for (const attempt of outcome.attempts) {
            params.attemptLog?.push(attempt);
        }
        return outcome;
    };
}

/** A fake estimator reporting `totalFiles`, counting its invocations. */
function fakeEstimate(totalFiles: number, counter = { calls: 0 }): typeof dryRunStats {
    return async () => {
        counter.calls += 1;
        return makeStats({ totalFiles, totalTransferredSize: 1000 });
    };
}

/** A previous-run stats fixture with the given file count. */
function previous(totalFiles: number): RunStats {
    return { filesTransferred: 1, bytesTransferred: 1, totalFiles, deltaBytes: 1 };
}

/** Mirror runner deps with quiet defaults (never ran before, nothing to compare against). */
function makeDeps(overrides: Partial<MirrorRunnerDeps> = {}): MirrorRunnerDeps {
    return {
        log: captureLogger().log,
        now: () => NOW,
        rsyncBin: "/fake/rsync",
        sshTokens: [],
        env: undefined,
        transfer: fakeTransfer(makeTransferResult()),
        estimate: fakeEstimate(10),
        execFn: async () => makeExecResult(),
        previousStats: async () => null,
        lastRunAt: async () => null,
        ...overrides,
    };
}

describe("runMirror pipeline", () => {
    // A retry can start minutes after the collapse guard looked, and it deletes
    // from the live copy whatever the source no longer has.
    it.each([
        { now: 40, refused: true, force: false },
        { now: 40, refused: true, force: true },
        { now: 90, refused: false, force: false },
    ])("before a retry, a source that went from 100 to $now files is refused: $refused (force: $force)", async ({ now, refused, force }) => {
        const counts = [100, now];
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                estimate: async () => makeStats({ totalFiles: counts.shift() ?? now, totalTransferredSize: 1000 }),
                transfer: async (params) => {
                    await params.recheck?.();
                    return makeTransferResult();
                },
            }),
            { force },
        );
        expect(report.status).toBe(refused ? "failed" : "success");
        if (refused) {
            expect(report.error).toContain("the source had 100 files when this run started and has 40 now");
        }
    });

    it("transfers into the destination itself: no target subdirectory, no .partial, no link-dest", async () => {
        const seen: { spec: { linkDestBase: string | null; dst: { kind: string; path: string } } }[] = [];
        const report = await runMirror(mirrorTarget(), makeDeps({ transfer: fakeTransfer(makeTransferResult(), seen) }));
        expect(report.status).toBe("success");
        expect(seen[0].spec.dst).toEqual({ kind: "local", path: "/Volumes/persistance" });
        expect(seen[0].spec.linkDestBase).toBeNull();
    });

    it("reports no snapshot, no history count, and the run's own id", async () => {
        const report = await runMirror(mirrorTarget(), makeDeps());
        expect(report.snapshot).toBeNull();
        expect(report.completeCount).toBeNull();
        expect(report.historyInsertion).toBeNull();
        expect(report.contentCollapse).toBeNull();
        expect(report.runId).toBe("2026-08-10T120000Z_persistance");
        expect(report.stats).toEqual({
            filesTransferred: 3,
            bytesTransferred: 1000,
            totalFiles: 10,
            deltaBytes: 1000,
        });
    });

    it("skips when a run already fulfilled the current schedule window", async () => {
        const seen: unknown[] = [];
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(makeTransferResult(), seen),
                lastRunAt: async () => new Date("2026-08-10T12:30:00.000Z"),
            }),
        );
        expect(report.status).toBe("skipped");
        expect(report.reason).toBe("window");
        expect(seen).toHaveLength(0);
    });

    it("runs when the last run fell in an earlier window", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ lastRunAt: async () => new Date("2026-08-10T11:59:00.000Z") }),
        );
        expect(report.status).toBe("success");
    });

    it("force bypasses the window dedup", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ lastRunAt: async () => new Date("2026-08-10T12:30:00.000Z") }),
            { force: true },
        );
        expect(report.status).toBe("success");
    });

    // The whole reason the guard moved ahead of the transfer: an unmounted
    // source volume presents an (almost) empty tree, and `--delete --force`
    // against a live destination cannot be undone afterwards.
    it("refuses BEFORE transferring when the source collapsed against the last run", async () => {
        const seen: unknown[] = [];
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(makeTransferResult(), seen),
                estimate: fakeEstimate(4),
                previousStats: async () => previous(100),
            }),
        );
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("content-collapse");
        expect(report.contentCollapse).toEqual({ previousFiles: 100, files: 4 });
        expect(seen).toHaveLength(0);
    });

    it("does not trip on a shrink above the halving threshold", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ estimate: fakeEstimate(50), previousStats: async () => previous(100) }),
        );
        expect(report.status).toBe("success");
        expect(report.contentCollapse).toBeNull();
    });

    it("has nothing to compare against on a first run", async () => {
        const report = await runMirror(mirrorTarget(), makeDeps({ estimate: fakeEstimate(10) }));
        expect(report.status).toBe("success");
    });

    // Nothing to compare with - a first run, reports that rotated away - or one
    // file, which with its directory goes from 2 to 1 and so never even halves.
    it.each([
        { files: 1, before: null, dryRun: false },
        { files: 0, before: null, dryRun: false },
        { files: 1, before: previous(2), dryRun: false },
        { files: 1, before: null, dryRun: true },
    ])("refuses an empty source whatever it is compared with ($files, $before, dry run: $dryRun)", async ({ files, before, dryRun }) => {
        const seen: unknown[] = [];
        const { log, lines } = captureLogger();
        const deps = makeDeps({ log, transfer: fakeTransfer(makeTransferResult(), seen), estimate: fakeEstimate(files), previousStats: async () => before });
        const report = await runMirror(mirrorTarget(), deps, { dryRun });
        expect(report).toMatchObject({ status: "failed", reason: "content-collapse" });
        expect(report.error).toContain("the source is EMPTY");
        expect(report.error).toContain("backupkit run --force persistance");
        expect(lines.some((line) => line.includes("the source is EMPTY"))).toBe(true);
        expect(seen).toHaveLength(0);
        // `start --force` says "do not wait", not "it really is empty".
        expect((await runMirror(mirrorTarget(), deps, { dryRun, force: true })).status).toBe("failed");
        expect(seen).toHaveLength(0);
        // The operator can say that, by naming the target.
        expect((await runMirror(mirrorTarget(), deps, { dryRun, force: true, override: true })).status).toBe("success");
    });

    // The disk of the copy is not mounted: the mount point is an ordinary empty
    // directory, or gone. The mirror filled it, on the system disk, and said so
    // as a success.
    describe("a copy that is suddenly empty", () => {
        const LAST = new Date("2026-08-10T09:00:00.000Z");
        /** A look at a source of 10 entries that finds `created` of them not in the copy. */
        const look = (createdFiles: number, deletedFiles = 0) => makeStats({ totalFiles: 12, entries: 10, createdFiles, deletedFiles });
        /** One run after an earlier one; reports how often it transferred. */
        const run = async (looks: ReturnType<typeof look>[], over: Partial<MirrorRunnerDeps> = {}, options = {}, target = mirrorTarget()) => {
            const seen: unknown[] = [];
            const report = await runMirror(
                target,
                makeDeps({
                    now: () => NOW,
                    lastRunAt: async () => LAST,
                    previousStats: async () => previous(12),
                    estimate: async () => (looks.length > 1 ? looks.shift() : looks[0]) as (typeof looks)[number],
                    transfer: async (params) => {
                        await params.recheck?.();
                        seen.push(params);
                        return makeTransferResult();
                    },
                    ...over,
                }),
                options,
            );
            return { report, transfers: seen.length };
        };

        // It had deleted files, and said that the copy was not updated.
        it.each([
            [0, "the copy was not updated"],
            [3, "the copy has no new files, and lost 3 that the source no longer has"],
        ])("a run that copied nothing and deleted %i says so", async (deletedFiles, said) => {
            const nothing = makeTransferResult({ status: "warning", skippedFiles: ["/src/a"], skippedCount: 1, stored: 1, stats: makeStats({ deletedFiles }) });
            const { report } = await run([look(0)], { transfer: fakeTransfer(nothing) });
            expect(report).toMatchObject({ status: "failed", error: `nothing could be copied: /src/a - ${said}` });
        });

        // Its only folder was `Bücher`, now called `Books`. A name like the old one is never deleted on such a
        // disk, so the look at it counted no deletions, and every run said that the full copy was empty.
        it("one full of names that are never deleted is not empty", async () => {
            const dir = await mkdtemp(join(tmpdir(), "backupkit-kept-"));
            try {
                const target = (path: string) => mirrorTarget({ destination: path, dst: { kind: "local", path } });
                /** A run on a disk that keeps such names, or on another one. */
                const status = async (rewritesNames: boolean) => {
                    fit.rewritesNames = rewritesNames;
                    return (await run([look(9)], {}, {}, target(dir))).report.status;
                };
                expect(await status(true)).toBe("failed");
                await mkdir(join(dir, "B\u00fccher"));
                expect(await status(true)).toBe("success");
                expect(await status(false)).toBe("failed");
            } finally {
                fit.rewritesNames = undefined;
                await rm(dir, { recursive: true });
            }
        });

        it.each([
            { name: "empty", looks: [look(9)] },
            { name: "not there at all", looks: [look(10)] },
            { name: "a dry run", looks: [look(9)], options: { dryRun: true } },
            { name: "--force alone", looks: [look(9)], options: { force: true } },
            { name: "gone between two attempts", looks: [look(0), look(9)] },
        ])("is refused: $name", async ({ looks, options }) => {
            const { report, transfers } = await run([...looks], {}, options);
            expect(report.status).toBe("failed");
            expect(report.error).toContain("the copy /Volumes/persistance is EMPTY, but this target was last backed up 2026-08-10T09:00:00Z");
            expect(report.error).toContain("is its disk mounted?");
            expect(report.error).toContain("`backupkit run persistance --force`");
            expect(transfers).toBe(0);
        });

        it.each([
            { name: "the first run ever", looks: [look(10)], over: { lastRunAt: async () => null } },
            { name: "--force with its name", looks: [look(10)], options: { force: true, override: true } },
            { name: "something is there, though nothing of the source", looks: [look(9, 1)] },
            { name: "most of the source is new", looks: [look(8)] },
            // Nothing was ever in it: a source that has just got its first files.
            { name: "the copy was empty before", looks: [look(9)], over: { previousStats: async () => previous(1) } },
        ])("is not what this is: $name", async ({ looks, over, options }) => {
            const { report, transfers } = await run([...looks], over, options);
            expect(report.status).toBe("success");
            expect(transfers).toBe(1);
        });
    });

    // Every other guard looks before the transfer. This is what is left when the
    // disk goes away during it.
    it("limits what the transfer may delete to what the look before it said, plus a little", async () => {
        const estimates = [makeStats({ totalFiles: 300, deletedFiles: 7 }), makeStats({ totalFiles: 290, deletedFiles: 40 })];
        const limits: (number | undefined)[] = [];
        await runMirror(
            mirrorTarget(),
            makeDeps({
                estimate: async () => estimates.shift() as (typeof estimates)[number],
                transfer: async (params) => {
                    limits.push(params.spec.mirror?.maxDelete);
                    await params.recheck?.();
                    limits.push(params.spec.mirror?.maxDelete);
                    return makeTransferResult();
                },
            }),
        );
        expect(limits).toEqual([7 + 10 + 3, 40 + 10 + 2]);
    });

    // On Linux --fake-super stores every symlink as a small text file, and a
    // mirror is there to be used as it is.
    it("never uses --fake-super, whoever runs it", async () => {
        const seen: { spec: { fakeSuper: boolean } }[] = [];
        await runMirror(mirrorTarget(), makeDeps({ transfer: fakeTransfer(makeTransferResult(), seen) }));
        expect(seen[0].spec.fakeSuper).toBe(false);
    });

    it("says how many files it deleted from the copy", async () => {
        const { log, lines } = captureLogger();
        await runMirror(
            mirrorTarget(),
            makeDeps({ log, transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ filesTransferred: 0, deletedFiles: 12 }) })) }),
        );
        expect(lines.some((line) => line.includes("no new or changed files, 12 deleted - /Volumes/persistance now mirrors the source"))).toBe(true);
    });

    it("a mirror that was emptied on purpose is a warning, not a success", async () => {
        const { log, lines } = captureLogger();
        const emptied = makeTransferResult({ stats: makeStats({ totalFiles: 1, filesTransferred: 0, deletedFiles: 30 }) });
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ log, transfer: fakeTransfer(emptied), estimate: fakeEstimate(1), previousStats: async () => previous(30) }),
            { force: true, override: true },
        );
        expect(report.status).toBe("warning");
        expect(lines.at(-1)).toContain("30 deleted, /Volumes/persistance updated, but it is EMPTY");
    });

    it("--force alone does not make a shrink real", async () => {
        const seen: unknown[] = [];
        const deps = makeDeps({ transfer: fakeTransfer(makeTransferResult(), seen), estimate: fakeEstimate(10), previousStats: async () => previous(100) });
        expect(await runMirror(mirrorTarget(), deps, { force: true })).toMatchObject({ status: "failed", reason: "content-collapse" });
        expect(seen).toHaveLength(0);
    });

    it("--force and the target's name are the operator's override for a real shrink", async () => {
        const seen: unknown[] = [];
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(makeTransferResult(), seen),
                estimate: fakeEstimate(1),
                previousStats: async () => previous(100),
            }),
            { force: true, override: true },
        );
        expect(report.status).toBe("success");
        expect(report.contentCollapse).toBeNull();
        expect(seen).toHaveLength(1);
    });

    it("a dry run estimates and transfers nothing", async () => {
        const seen: unknown[] = [];
        const counter = { calls: 0 };
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ transfer: fakeTransfer(makeTransferResult(), seen), estimate: fakeEstimate(10, counter) }),
            { dryRun: true },
        );
        expect(report.status).toBe("success");
        expect(report.reason).toBe("dry-run");
        expect(counter.calls).toBe(1);
        expect(seen).toHaveLength(0);
    });

    // The refusal is exactly what an operator runs --dry-run to find out about,
    // and `backupkit run` prints it only from a report that failed.
    it("a dry run fails on a collapse, like the run it stands for", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({ estimate: fakeEstimate(1), previousStats: async () => previous(100) }),
            { dryRun: true },
        );
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("content-collapse");
        expect(report.contentCollapse).toEqual({ previousFiles: 100, files: 1 });
    });

    it("an estimate that fails fails the run without transferring", async () => {
        const seen: unknown[] = [];
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(makeTransferResult(), seen),
                estimate: async () => {
                    throw new TransferError("sizing up the changes produced no parsable rsync stats output", {
                        exitCode: 0,
                        retriable: false,
                        stderrTail: "",
                    });
                },
            }),
        );
        expect(report.status).toBe("failed");
        expect(report.error).toContain("no parsable rsync stats");
        expect(seen).toHaveLength(0);
    });

    it("a failed transfer is a failed report carrying its attempts", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(
                    new TransferError("rsync: connection unexpectedly closed", {
                        exitCode: 12,
                        retriable: true,
                        stderrTail: "",
                    }),
                ),
            }),
        );
        expect(report.status).toBe("failed");
        expect(report.error).toContain("connection unexpectedly closed");
    });

    it("announces the run once it is really starting, naming both ends", async () => {
        const { log, lines } = captureLogger();
        await runMirror(mirrorTarget({ src: { kind: "local", path: "/Users/dan/persistance" } }), makeDeps({ log }));
        expect(lines.some((line) => line.includes("backing up /Users/dan/persistance -> /Volumes/persistance"))).toBe(
            true,
        );
        expect(lines.some((line) => line.includes("backup finished"))).toBe(true);
    });

    it("does not announce a backup it is not making (window skip)", async () => {
        const { log, lines } = captureLogger();
        await runMirror(mirrorTarget(), makeDeps({ log, lastRunAt: async () => NOW }));
        expect(lines.some((line) => line.includes("backing up"))).toBe(false);
    });

    it("says it is only checking on a dry run", async () => {
        const { log, lines } = captureLogger();
        await runMirror(mirrorTarget(), makeDeps({ log }), { dryRun: true, force: true });
        expect(lines.some((line) => line.includes("dry run: checking /"))).toBe(true);
    });

    it("promotes exit 23 to a warning report and keeps the skipped paths", async () => {
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(makeTransferResult({ status: "warning", skippedFiles: ["/data/socket"] })),
            }),
        );
        expect(report.status).toBe("warning");
        expect(report.skippedFiles).toEqual(["/data/socket"]);
    });

    it("verify: a content-change line fails the run", async () => {
        const report = await runMirror(
            mirrorTarget({ rsync: { ...mirrorTarget().rsync, verify: true } }),
            makeDeps({ execFn: async () => makeExecResult({ stdout: ">f.st...... data/a\n" }) }),
        );
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("verify-failed");
        expect(report.error).toContain("data/a");
    });

    it("verify: a file that keeps changing is copied once more, and then a warning that names it", async () => {
        const changed = (size: number): string => `>f.st...... app.log [${size} 2026/08/10-12:00:00]\n`;
        const run = async (...checks: string[]) => {
            let copied = 0;
            const report = await runMirror(
                mirrorTarget({ rsync: { ...mirrorTarget().rsync, verify: true } }),
                makeDeps({
                    execFn: async () => makeExecResult({ stdout: checks.shift() }),
                    transfer: async () => ((copied += 1), makeTransferResult()),
                }),
            );
            return { ...report, copied };
        };
        const always = await run(changed(1), changed(2));
        expect(always).toMatchObject({ status: "warning", reason: null, copied: 2 });
        expect(always.error).toContain("app.log kept changing during the backup");
        expect(await run(changed(1), "")).toMatchObject({ status: "success", error: null, copied: 2 });
        expect(await run(changed(1), changed(1))).toMatchObject({ status: "failed", reason: "verify-failed", copied: 2 });
        const rotten = ">fc........ photo.jpg [9 2026/08/01-00:00:00]\n";
        expect(await run(rotten, rotten)).toMatchObject({ status: "failed", reason: "verify-failed", copied: 2 });
    });

    it("verify: a pass that failed is not a pass, also without one change line", async () => {
        const report = await runMirror(
            mirrorTarget({ rsync: { ...mirrorTarget().rsync, verify: true } }),
            makeDeps({ execFn: async () => makeExecResult({ exitCode: 11, stderr: "rsync: read error: Input/output error (5)" }) }),
        );
        expect(report.status).toBe("failed");
        expect(report.reason).not.toBe("verify-failed");
        expect(report.error).toContain("checking the copy against the source did not finish");
    });

    it("verify: attribute-only itemize lines pass", async () => {
        const report = await runMirror(
            mirrorTarget({ rsync: { ...mirrorTarget().rsync, verify: true } }),
            makeDeps({ execFn: async () => makeExecResult({ stdout: ".f...p..... data/a\n" }) }),
        );
        expect(report.status).toBe("success");
    });

    it("an aborted run reports aborted, never failed", async () => {
        const controller = new AbortController();
        controller.abort();
        const report = await runMirror(
            mirrorTarget(),
            makeDeps({
                transfer: fakeTransfer(
                    new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" }),
                ),
            }),
            { signal: controller.signal },
        );
        expect(report.status).toBe("aborted");
        expect(report.reason).toBe("aborted");
    });
});
