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

import { chmod, chown, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SshError, TransferError } from "../../shared/errors.js";
import type { dryRunStats, RsyncStats, runTransfer, TransferResult } from "../../rsync/rsync.js";
import { emptyDestination, runMirror, type MirrorRunnerDeps, type TargetRunOptions } from "../internal/target-runner.js";
import { captureLogger, makeExecResult, makeRemote, makeStats, makeTarget, makeTransferResult } from "./fakes.js";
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

/** What a destination without snapshots says. */
const NONE = { all: 0, strange: 0 };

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
        startedOver: async () => false,
        mirroredBefore: async () => "no",
        snapshotsThere: async () => NONE,
        serverTop: async () => [],
        folder: async () => null,
        knownFolders: async () => [],
        outdated: async () => false,
        saved: async () => undefined,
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
            folders: 0,
            deltaBytes: 1000,
            deletedFiles: 0,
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

    it("runs in the window of the last run when that was to another disk, and the copy on this one was cut off", async () => {
        const deps = { lastRunAt: async () => new Date("2026-08-10T12:30:00.000Z"), startedOver: async () => true };
        expect((await runMirror(mirrorTarget(), makeDeps(deps))).status).toBe("success");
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
    // 90 of 100 dumps had gone, next to 100 folders that were still there. Version 2.5.0 did not count them apart: then the sums are compared.
    it.each([
        { was: { totalFiles: 201, folders: 101 }, now: { totalFiles: 111, folders: 101 }, collapse: { previousFiles: 100, previousFolders: 101, files: 10 } },
        { was: { totalFiles: 201, folders: 101 }, now: { totalFiles: 151, folders: 101 }, collapse: null },
        { was: { totalFiles: 151 }, now: { totalFiles: 110, folders: 50 }, collapse: null },
        { was: { totalFiles: 151 }, now: { totalFiles: 75, folders: 50 }, collapse: { previousFiles: 151, files: 75 } },
    ])("what has shrunk is told by the files, not by the folders: $was -> $now", async ({ was, now, collapse }) => {
        const report = await runMirror(mirrorTarget(), makeDeps({
            previousStats: async () => ({ ...previous(was.totalFiles), ...was }),
            estimate: async () => makeStats({ ...now, totalTransferredSize: 1000 }),
        }));
        expect([report.status, report.contentCollapse]).toEqual([collapse === null ? "success" : "failed", collapse]);
    });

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
        expect(report.error).toContain("the rest of the copy - is its disk mounted? Nothing was changed; if");
        const excluded = await runMirror({ ...mirrorTarget(), exclude: ["*"] }, makeDeps({ estimate: fakeEstimate(4), previousStats: async () => previous(100) }));
        expect(excluded.error).toContain("is its disk mounted, or does `exclude` leave out too much? Nothing was changed; if");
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
        expect(await runMirror(mirrorTarget(), deps, { dryRun, force: true, override: true })).toMatchObject({
            status: "success",
            error: dryRun ? "there were no files in the source, or `exclude` leaves them all out" : null,
        });
        // The disk was blamed for a list that ended in "*".
        expect(report.error).toContain("is its disk mounted? Nothing");
        const excluded = await runMirror({ ...mirrorTarget(), exclude: ["*"] }, deps, { dryRun });
        expect(excluded.error).toContain("is its disk mounted, or does `exclude` leave out too much? Nothing");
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
                    mirroredBefore: async () => "whole" as const,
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

        // Below a disk that was mounted later, a systemd unit goes on seeing the bare folder, and `check` in a shell does not.
        it.each<{ platform: NodeJS.Platform; dst: ReturnType<typeof mirrorTarget>["dst"]; says: boolean }>([
            { platform: "linux", dst: { kind: "local", path: "/mnt/b" }, says: true },
            { platform: "darwin", dst: { kind: "local", path: "/mnt/b" }, says: false },
            { platform: "linux", dst: { kind: "remote", path: "/mnt/b", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" } }, says: false },
        ])("names the restart of the service that a disk can need: $platform, $dst.kind", ({ platform, dst, says }) => {
            vi.spyOn(process, "platform", "get").mockReturnValue(platform);
            try {
                expect(emptyDestination("the copy", null, mirrorTarget({ dst })).includes("only after `sudo backupkit service restart`")).toBe(says);
            } finally {
                vi.restoreAllMocks();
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
            { name: "every file is new, and those of the last run are still there", looks: [look(9, 11)] },
            { name: "most of the source is new", looks: [look(8)] },
            // Nothing was ever in it: a source that has just got its first files.
            { name: "the copy was empty before", looks: [look(9)], over: { previousStats: async () => previous(1) } },
        ])("is not what this is: $name", async ({ looks, over, options }) => {
            const { report, transfers } = await run([...looks], over, options);
            expect(report.status).toBe("success");
            expect(transfers).toBe(1);
        });
    });

    // `mode` was changed from snapshot to mirror, and nothing else: 30 snapshots were deleted, and the run was a
    // success. So were 200 files of a folder that was named by mistake.
    describe("a destination that is not a copy of the source", () => {
        let dir: string;

        beforeEach(async () => {
            dir = await mkdtemp(join(tmpdir(), "backupkit-foreign-"));
        });

        afterEach(() => rm(dir, { recursive: true, force: true }));

        /** One run into `dir`, where `createdFiles` of the 10 entries of the source are not yet, and `deletedFiles` others are. */
        async function run(createdFiles: number, deletedFiles: number, options: TargetRunOptions = {}, over: Partial<MirrorRunnerDeps> = {}) {
            const seen: unknown[] = [];
            const { log, lines } = captureLogger();
            const report = await runMirror(
                mirrorTarget({ destination: dir, dst: { kind: "local", path: dir } }),
                makeDeps({
                    log,
                    // Never fewer than before: that is another guard.
                    estimate: async () => makeStats({ totalFiles: 9999, createdFiles, deletedFiles }),
                    transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ deletedFiles }) }), seen),
                    snapshotsThere: async () => {
                        const all = (await readdir(dir)).filter((name) => name.endsWith("Z")).length;
                        return { all, strange: over.mirroredBefore === undefined ? all : 0 };
                    },
                    ...over,
                }),
                options,
            );
            return { report, lines, transfers: seen.length };
        }

        // Dumps with a date in their name, and three files that nobody can read; a folder that was excluded, as backupkit
        // had advised; two disks that take turns; a link that dropped halfway. Each was "not a copy of the source", on
        // every run from then on. The folder itself tells.
        describe("the folder that an earlier run mirrored to", () => {
            /** The folder of the target in this test, as another one or on another kind of disk if need be. */
            const here = (id = "5:17 /src", lasting = true) => async () => ({ id, lasting });
            const HERE = "5:17 /src";
            const on = (over: Partial<MirrorRunnerDeps> = {}): Partial<MirrorRunnerDeps> => ({ folder: here(), knownFolders: async () => ["6:18 /src", HERE], ...over });

            it("is the right one, whatever is in it, and is handed on", async () => {
                const { report, transfers } = await run(9, 40, {}, on({ snapshotsThere: async () => ({ all: 3, strange: 0 }) }));
                expect([report.status, transfers, report.folders]).toEqual(["success", 1, [HERE]]);
                // Also on a server that lists nothing.
                const refused = async () => Promise.reject(new SshError("remote listing failed (exit 126)", { retriable: false }));
                expect((await run(9, 40, {}, on({ snapshotsThere: refused }))).report.status).toBe("success");
            });

            // `web` was a mirror for three days and then made snapshots there for seven. A scheduler with the old config,
            // or a state directory out of a backup, knew the folder and deleted them all, with "Success".
            it.each([
                { name: "it is known", over: on() },
                { name: "they are as many files as were left there", over: { mirroredBefore: async () => "whole" as const, previousStats: async () => previous(41) } },
                { name: "the last run was cut off", over: { mirroredBefore: async () => "part" as const, previousStats: async () => previous(41) } },
            ])("is not to be emptied when snapshots were made there since: $name", async ({ over }) => {
                const { report, transfers } = await run(9, 40, {}, { ...over, snapshotsThere: async () => ({ all: 9, strange: 7 }) });
                expect([report.status, transfers, report.folders]).toEqual(["failed", 0, undefined]);
                expect(report.error).toContain("is not only a copy of the source: a mirror would delete 40 files and folders in it, with 7 snapshots. ");
            });

            it.each([
                { name: "another folder", over: { folder: here("7:19 /src", false) } },
                { name: "the same one with another source", over: { folder: here("5:17 /other") } },
                { name: "a disk that does not tell", over: { folder: async () => null } },
                { name: "none on record", over: { knownFolders: async () => [] } },
            ])("is not: $name, and that one is not on record afterwards", async ({ over }) => {
                const { report, transfers } = await run(9, 40, {}, on(over));
                expect([report.status, transfers, report.folders]).toEqual(["failed", 0, undefined]);
                expect(report.error).toContain("is not a copy of the source");
            });

            // Three dumps with a date in their name, and four disk images of a virtual machine on another disk. Or a new source,
            // and the copy of the old one is of course what the last run left there.
            it.each([
                { name: "another folder of a disk that keeps its numbers", folder: here("7:19 /src"), status: "failed" },
                { name: "one that has got another source", folder: here("5:17 /other", false), status: "failed" },
                { name: "another one of a disk that gives new numbers", folder: here("7:19 /src", false), status: "success" },
                { name: "one on a disk that gives none", folder: async () => null, status: "success" },
            ])("as many files as were left there are not enough in $name: $status", async ({ folder, status }) => {
                const over = on({ folder, mirroredBefore: async () => "whole", previousStats: async () => previous(41) });
                expect((await run(9, 40, {}, over)).report.status).toBe(status);
                // Half of it is in the source: that is a copy, wherever it was made.
                expect((await run(4, 5, {}, over)).report.status).toBe("success");
            });

            // The disk dropped out in the first run, and the second one filled the system disk and called it a backup.
            it.each([
                { name: "another folder", folder: here("7:19 /src"), status: "failed" },
                { name: "the same one", folder: here(), status: "success" },
                { name: "the same one, another source", folder: here("5:17 /other"), status: "success" },
                { name: "another one of a disk that gives new numbers", folder: here("7:19 /src", false), status: "success" },
            ])("empty after a first run that did not end, in $name: $status", async ({ folder, status }) => {
                const over = on({ folder, knownFolders: async () => [HERE] });
                const { report } = await run(9, 0, {}, over);
                expect(report.status).toBe(status);
                if (status === "failed") {
                    expect(report.error).toMatch(/^the copy .* is EMPTY, but an earlier run had begun to fill it - is its disk mounted\?/);
                }
                expect((await run(9, 0, { override: true }, over)).report.status).toBe("success");
            });

            // A whole exFAT disk. Without a word for it, the bare mount point stayed "the last one" on record.
            it("a disk that does not tell is on record as that, and a server that does not is not", async () => {
                expect((await run(1, 1, {}, on({ folder: async () => null }))).report.folders).toEqual(["?"]);
                const over = on({ knownFolders: async () => ["?", HERE], lastRunAt: async () => new Date("2026-08-09T09:00:00Z"), previousStats: left(9) });
                expect((await run(9, 0, {}, over)).report.error).toContain("is EMPTY, but this target was last backed up");
            });

            // The last backup is on the disk that was here before, so this one is due until it has one.
            it.each([
                { name: "an empty folder", created: 9, over: { folder: here("7:19 /src") }, is: true },
                { name: "the same folder, that somebody has emptied", created: 9, over: { knownFolders: async () => [HERE] }, is: true },
                { name: "another folder with something in it", created: 1, over: { folder: here("7:19 /src") }, is: true },
                // Every extra run by hand to such a server was one, and when it failed `status` said that today's backup was missing.
                { name: "a disk that does not tell", created: 1, over: { folder: async () => null }, is: false },
                { name: "a disk that does not tell, with nothing on it", created: 9, over: { folder: async () => null }, is: true },
                { name: "one of which no run has said where it was", created: 1, over: { knownFolders: async () => [] }, is: false },
                { name: "the folder of the last run", created: 1, over: { knownFolders: async () => [HERE] }, is: false },
            ])("a person begins a new copy in $name: $is", async ({ created, over, is }) => {
                const saved: (boolean | undefined)[] = [];
                const deps = on({ ...over, saved: async (early) => void saved.push(early.startedOver) });
                const said = is ? true : undefined;
                expect([(await run(created, created === 9 ? 0 : 1, { override: true, force: true }, deps)).report.startedOver, saved]).toEqual([said, [said]]);
                expect((await run(created, 0, { force: true }, { ...deps, folder: here("5:17 /src", false) })).report.startedOver).toBeUndefined();
                expect((await run(created, 1, { override: true, dryRun: true }, deps)).report.startedOver).toBeUndefined();
            });

            it.each([{ override: true }, { override: true, force: true }])("is on record after a person let it go: %j", async (options) => {
                const { report } = await run(9, 40, options, on({ knownFolders: async () => [] }));
                expect([report.status, report.folders]).toEqual(["success", [HERE]]);
            });

            it("a dry run puts nothing on record", async () => {
                expect((await run(9, 0, { dryRun: true }, on())).report.folders).toBeUndefined();
            });

            // rsync gives the folder the date of the source, and a Mac moves its birth time back to that.
            it.each([
                { name: "it was made earlier than it said", after: "5:3 /src", folders: ["5:3 /src", HERE] },
                { name: "its disk went away meanwhile", after: "9:21 /src", folders: [HERE] },
                { name: "it does not tell any more", after: null, folders: [HERE] },
            ])("is on record as it is after the copy: $name", async ({ after, folders }) => {
                for (const fails of [false, true]) {
                    let done = false;
                    const { report } = await run(1, 1, {}, on({
                        folder: async () => (done ? (after === null ? null : { id: after, lasting: true }) : { id: HERE, lasting: true }),
                        transfer: async () => {
                            done = true;
                            return fails ? Promise.reject(new Error("no space left")) : makeTransferResult();
                        },
                    }));
                    expect([report.status, report.folders]).toEqual([fails ? "failed" : "success", folders]);
                }
            });

            it("a server that went away during the copy is not asked again", async () => {
                let asked = 0;
                const folder = async () => ({ id: `1:${(asked += 1)} /src`, lasting: false });
                const target = mirrorTarget({ dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/d" }, direction: "push" });
                const report = await runMirror(target, makeDeps({ folder, transfer: async () => Promise.reject(new TransferError("connection lost", { exitCode: 12, retriable: true, stderrTail: "" })) }));
                expect([report.folders, asked]).toEqual([["1:1 /src"], 1]);
                // One with a full disk is: with nothing copied yet, a new copy was "EMPTY" to every run after it.
                const full = await runMirror(target, makeDeps({ folder, transfer: async () => Promise.reject(new TransferError("FULL", { exitCode: 11, retriable: false, stderrTail: "" })) }));
                expect(full.folders).toEqual(["1:3 /src", "1:2 /src"]);
            });

            // rsync deletes the dump of yesterday before that of today is there, and then the link drops.
            it.each([
                { name: "it is still there", after: HERE, status: "success" },
                { name: "its disk is gone", after: "9:21 /src", status: "failed" },
            ])("empty between two attempts of one run: $name", async ({ after, status }) => {
                let started = false;
                const { report } = await run(1, 1, {}, on({
                    knownFolders: async () => [],
                    folder: async () => ({ id: started ? after : HERE, lasting: true }),
                    lastRunAt: async () => new Date("2026-08-09T09:00:00Z"),
                    previousStats: left(100),
                    estimate: async () => makeStats({ totalFiles: 9999, createdFiles: started ? 9 : 1, deletedFiles: started ? 0 : 1 }),
                    transfer: async (params) => {
                        started = true;
                        await params.recheck?.();
                        return makeTransferResult();
                    },
                }));
                expect(report.status).toBe(status);
                expect(report.folders).toEqual([HERE]);
            });

            // The first run of all went to the bare mount point. Weeks later the disk was away, and all of it went there again.
            it.each([
                { name: "the one that was written to last", known: [HERE, "6:18 /src"], status: "success" },
                { name: "one from before that", known: ["6:18 /src", HERE], status: "failed" },
            ])("empty before a run: $name", async ({ known, status }) => {
                const over = on({ knownFolders: async () => known, lastRunAt: async () => new Date("2026-08-09T09:00:00Z"), previousStats: left(9) });
                const { report } = await run(9, 0, {}, over);
                expect(report.status).toBe(status);
                expect(report.error ?? "").toContain(status === "failed" ? "is EMPTY, but this target was last backed up" : "");
            });
        });

        // The mirror had got a folder of its own, so that snapshots could go next to it. The scheduler was not started
        // again, and emptied the whole disk, with those snapshots.
        it.each([{}, { force: true }, { override: true, force: true }])("nothing is deleted by an old config: %j", async (options) => {
            const outdated = { outdated: async () => true };
            const { report, transfers } = await run(0, 1, options, outdated);
            expect([report.status, transfers]).toEqual(["failed", 0]);
            expect(report.error).toMatch(
                /^the config was changed or moved since backupkit read it, and by the old one a mirror would delete 1 file or folder in .*\. Nothing was changed\. Stop backupkit and start it again$/,
            );
            expect(report.reason).toBe("config-changed");
            expect((await run(0, 2, options, outdated)).report.error).toContain("would delete 2 files and folders in");
            // What only adds and changes files goes on.
            expect((await run(3, 0, options, outdated)).report.status).toBe("success");
            // The next look can be a retry, hours later.
            const looks = [makeStats({ createdFiles: 1, deletedFiles: 0 }), makeStats({ createdFiles: 1, deletedFiles: 3 })];
            const later = await run(0, 0, options, {
                ...outdated,
                estimate: async () => looks.shift() as RsyncStats,
                transfer: async (params) => (await params.recheck?.(), makeTransferResult()),
            });
            expect(later.report.error).toContain("would delete 3 files and folders in");
            expect(later.report.reason).toBe("config-changed");
        });

        it("the `.DS_Store` of Finder is not worth a refusal", async () => {
            await writeFile(join(dir, ".DS_Store"), "x");
            expect((await run(0, 1, {}, { outdated: async () => true })).report.status).toBe("success");
        });

        // Killed runs left no word, and the snapshots of an archive that they had copied were strangers in the copy.
        it("is on record before the copy starts, and before each retry", async () => {
            const saved: [string, string | null, string[] | undefined, boolean][] = [];
            let copying = false;
            const { report } = await run(1, 1, {}, {
                folder: async () => ({ id: "5:17 /src", lasting: true }),
                saved: async (early) => void saved.push([early.status, early.reason, early.folders, copying]),
                transfer: async (params) => {
                    copying = true;
                    await params.recheck?.();
                    return makeTransferResult();
                },
            });
            expect(saved).toEqual([["aborted", "unfinished", ["5:17 /src"], false], ["aborted", "unfinished", ["5:17 /src"], true]]);
            expect(report).toMatchObject({ status: "success", reason: null });
            saved.length = 0;
            await run(1, 1, { dryRun: true }, { saved: async (early) => void saved.push([early.status, null, [], false]) });
            await run(9, 40, {}, { saved: async (early) => void saved.push([early.status, null, [], false]) });
            expect(saved).toEqual([]);
        });

        // rsync gives the copy the mode of the source, where the group may write, and nobody else may in a destination.
        it.each([
            { name: "a run that ends well", fails: false },
            { name: "one that fails", fails: true },
        ])("only its owner may write in the top folder after $name", async ({ fails }) => {
            // A Mac gives a new folder the group of the one it is in, and 02000 is only for a group of this user.
            await chown(dir, process.getuid!(), process.getgid!());
            for (const [mode, after] of [[0o775, 0o755], [0o777, 0o755], [0o1777, 0o1755], [0o2770, 0o2750], [0o500, 0o500], [0o700, 0o700]]) {
                await run(1, 1, {}, {
                    transfer: async () => {
                        await chmod(dir, mode);
                        return fails ? Promise.reject(new Error("no space left")) : makeTransferResult();
                    },
                });
                expect((await stat(dir)).mode & 0o7777).toBe(after);
            }
        });

        it("a folder that is gone after the copy ends no run", async () => {
            const gone = async () => (await rm(dir, { recursive: true, force: true }), makeTransferResult());
            expect((await run(1, 1, {}, { transfer: gone })).report.status).toBe("success");
        });

        // Finder leaves one in the empty folder of a disk that is away, and everything was copied to the system disk.
        it.each([
            { name: "nothing else", files: [".DS_Store"], deleted: 1, says: "is EMPTY, but this target was last backed up" },
            // One file with a fixed name, and somebody looked at the copy: every run said that it was EMPTY.
            { name: "the one file that did not change", files: [".DS_Store", "dump"], created: 8, deleted: 1, says: null },
            { name: "the source has one too", files: [".DS_Store"], created: 8, deleted: 0, says: "is EMPTY, but this target was last backed up" },
            { name: "a file as well", files: [".DS_Store", "photo"], deleted: 2, says: "is not a copy of the source: a mirror would delete 1 file or folder in it" },
            { name: "a file, and no .DS_Store", files: ["photo"], deleted: 1, says: "is not a copy of the source: a mirror would delete 1 file or folder in it" },
        ])("a `.DS_Store` does not make an empty copy one with files: $name", async ({ files, created = 9, deleted, says }) => {
            for (const name of files) {
                await writeFile(join(dir, name), "x");
            }
            const { report } = await run(created, deleted, {}, { lastRunAt: async () => new Date("2026-08-09T09:00:00Z"), previousStats: left(9) });
            expect(report).toMatchObject(says === null ? { status: "success", error: null } : { status: "failed", error: expect.stringContaining(says) });
        });

        /** The last run on record left so many files and folders there. */
        const left = (files: number) => async () => ({ filesTransferred: 0, bytesTransferred: 0, totalFiles: files + 1, deltaBytes: 0 });

        // Another disk with the same name is mounted in the same place, or the first run went to the bare mount
        // point. The reports said "a mirror was here before", and 40 photos were deleted.
        it.each([
            { name: "another disk with files", created: 9, deleted: 40, had: 100 },
            { name: "one with more than was left", created: 9, deleted: 200, had: 100 },
            { name: "one with a few names in common", created: 5, deleted: 40, had: 9 },
            { name: "one after a run that wrote nothing", created: 9, deleted: 40, had: 0 },
            { name: "a run that was cut off", created: 9, deleted: 40, had: 100, before: "part" as const },
        ])("is looked at by every run: $name", async ({ created, deleted, had, before = "whole" as const }) => {
            const { report, transfers } = await run(created, deleted, {}, { mirroredBefore: async () => before, previousStats: left(had) });
            expect([report.status, transfers]).toEqual(["failed", 0]);
            expect(report.error).toContain(`is not a copy of the source: a mirror would delete ${deleted} files and folders in it. Nothing was changed.`);
        });

        it.each([
            { name: "every file has a new name", created: 9, deleted: 9, had: 9 },
            { name: "so had they when a run was cut off", created: 7, deleted: 9, had: 9, before: "part" as const },
            { name: "somebody has looked into it with Finder", created: 9, deleted: 10, had: 9 },
            { name: "one file could not be copied", created: 9, deleted: 8, had: 9 },
            { name: "a hundredth of a large one is something else", created: 9, deleted: 1009, had: 1000 },
            { name: "a hundredth of a large one is gone", created: 9, deleted: 991, had: 1000 },
        ])("is our own copy when $name", async ({ created, deleted, had, before = "whole" as const }) => {
            const over = { mirroredBefore: async () => before, previousStats: left(had) };
            expect((await run(created, deleted, {}, over)).report.status).toBe("success");
            // And with twice as much beside it, it is not.
            expect((await run(created, deleted + 2 * had, {}, over)).report.status).toBe("failed");
        });

        // A target with another name saved them there meanwhile, and no report of this one knows.
        it("snapshots that came after a whole mirror are not its own, those after one that was cut off can be", async () => {
            await mkdir(join(dir, "2026-08-01T000000Z"));
            const over = { mirroredBefore: async () => "whole" as const, previousStats: left(9) };
            expect((await run(0, 3, {}, over)).report.error).toContain("is not only a copy of the source: a mirror would delete 3 files and folders in it, with 1 snapshot. ");
            expect((await run(0, 1, {}, over)).report.status).toBe("success");
            expect((await run(0, 3, {}, { ...over, mirroredBefore: async () => "part" as const })).report.status).toBe("success");
        });

        // The first run began on the bare mount point, and the disk came back while it waited for the network.
        it("is looked at again by a retry, which may delete what the first look said", async () => {
            const looks = (second: Partial<RsyncStats>) => {
                const estimates = [makeStats({ createdFiles: 9, deletedFiles: 0 }), makeStats(second)];
                return {
                    estimate: async () => estimates.shift() as RsyncStats,
                    transfer: async (params: { recheck?: () => Promise<void> }) => {
                        await params.recheck?.();
                        return makeTransferResult();
                    },
                };
            };
            expect((await run(0, 0, {}, looks({ createdFiles: 9, deletedFiles: 40 }))).report.error).toContain("would delete 40 files and folders");
            expect((await run(0, 0, { override: true, force: true }, looks({ createdFiles: 9, deletedFiles: 40 }))).report.status).toBe("success");
            expect((await run(0, 0, {}, looks({ createdFiles: 5 }))).report.status).toBe("success");
            // What the first attempt copied is no reason to ask where the snapshots in it come from: the source.
            await mkdir(join(dir, "2026-08-01T000000Z"));
            const again = { ...looks({ createdFiles: 5, deletedFiles: 1 }), mirroredBefore: async () => "whole" as const, previousStats: left(1) };
            again.estimate = ((estimates) => async () => estimates.shift() as RsyncStats)([makeStats({ createdFiles: 9, deletedFiles: 1 }), makeStats({ createdFiles: 5, deletedFiles: 1 })]);
            expect((await run(0, 0, {}, again)).report.status).toBe("success");
        });

        it("a server that cannot be asked for snapshots: the way out is said, unless it is only away", async () => {
            const refused = async (): Promise<never> => Promise.reject(new SshError("remote listing failed (exit 126)", { retriable: false }));
            expect((await run(4, 2, {}, { snapshotsThere: refused })).report.error).toBe(
                `it cannot be seen whether there are snapshots in ${dir}, and a mirror would delete 2 files and folders in it: remote listing failed (exit 126). ` +
                    "If they can go, run `backupkit run --force persistance`",
            );
            const away = async (): Promise<never> => Promise.reject(new SshError("connection timed out", { retriable: true }));
            expect((await run(4, 2, {}, { snapshotsThere: away })).report.error).toBe("connection timed out");
            // It did not say so before the runs that left it as it is.
            const over = { mirroredBefore: async () => "whole" as const, previousStats: left(9) };
            expect((await run(4, 2, {}, { ...over, snapshotsThere: refused })).report.status).toBe("success");
            expect((await run(4, 6, {}, { ...over, snapshotsThere: refused })).report.error).toContain("it cannot be seen whether");
        });

        it.each([
            { name: "a run", options: {} },
            { name: "a dry run", options: { dryRun: true } },
            { name: "--force alone", options: { force: true } },
        ])("is left as it is: $name", async ({ options }) => {
            await mkdir(join(dir, "2026-08-01T000000Z"));
            const { report, transfers, lines } = await run(9, 200, options);
            expect(transfers).toBe(0);
            expect(report).toMatchObject({
                status: "failed",
                error:
                    `${dir} is not a copy of the source: a mirror would delete 200 files and folders in it, with 1 snapshot. ` +
                    'Nothing was changed. Is "destination" right, and is it the right disk? If they can go, run `backupkit run --force persistance`',
            });
            expect(lines.filter((line) => line.includes("is not a copy of the source"))).toHaveLength(1);
        });

        // The older copy next to them had more in common with the source than they had files.
        it("a copy with snapshots next to it is not only a copy, unless a run that was cut off may have put them there", async () => {
            await mkdir(join(dir, "2026-08-01T000000Z"));
            expect((await run(0, 1)).report.error).toContain("is not only a copy of the source: a mirror would delete 1 file or folder in it, with 1 snapshot. ");
            expect((await run(0, 0)).report.status).toBe("success");
            // A mirror of an archive has the snapshots that are in its source.
            const part = { mirroredBefore: async () => "part" as const };
            expect((await run(4, 5, {}, part)).report.status).toBe("success");
            expect((await run(4, 6, {}, part)).report.error).toContain("is not a copy of the source");
        });

        it("nobody is asked for snapshots when nothing would be deleted, and one that cannot say fails the run", async () => {
            const snapshotsThere = async (): Promise<never> => Promise.reject(new Error("the server is gone"));
            expect((await run(4, 0, {}, { snapshotsThere })).report.status).toBe("success");
            const { report, transfers } = await run(4, 1, {}, { snapshotsThere });
            expect([report.status, transfers]).toEqual(["failed", 0]);
        });

        it("is taken when the operator says so by its name, and what was deleted is said", async () => {
            const { report, transfers, lines } = await run(9, 200, { force: true, override: true });
            expect({ transfers, status: report.status, deleted: report.stats?.deletedFiles }).toEqual({ transfers: 1, status: "success", deleted: 200 });
            expect(lines.join("\n")).toContain("3 files copied (1000 B), 200 deleted - ");
        });

        it.each([
            { name: "it has what the last run left there, and every file is new since", created: 9, deleted: 200, over: { mirroredBefore: async () => "whole" as const, previousStats: left(200) } },
            // Copied by hand, or by a run that was killed before it could be recorded.
            { name: "as much of it is in the source", created: 4, deleted: 5 },
            { name: "there is nothing else in it", created: 9, deleted: 0 },
            { name: "it is not there yet", created: 10, deleted: 0 },
        ])("is a copy when $name", async ({ created, deleted, over }) => {
            expect((await run(created, deleted, {}, over)).report.status).toBe("success");
        });

        it("one file more than that is too many", async () => {
            expect((await run(4, 6)).report.status).toBe("failed");
        });

        it("the .DS_Store of a new disk that was looked at does not count, any other single file does", async () => {
            expect((await run(9, 1)).report.error).toContain("would delete 1 file or folder in it. Nothing");
            await writeFile(join(dir, ".DS_Store"), "x");
            expect((await run(9, 1)).report.status).toBe("success");
            expect((await run(9, 2)).report.status).toBe("failed");
        });

        it("on a server it is judged by the numbers alone", async () => {
            const target = mirrorTarget({ direction: "push", jail: false, destination: "/srv/www", dst: { kind: "remote", remote: await makeRemote(dir), path: "/srv/www" } });
            const report = await runMirror(target, makeDeps({ estimate: async () => makeStats({ createdFiles: 9, deletedFiles: 1 }) }));
            expect(report.error).toMatch(/^\S+:\/srv\/www is not a copy of the source/);
        });

        // `check` said "ready", and the first run into a new folder that somebody had opened in Finder was refused.
        it.each([
            { name: "one of Finder", top: [".DS_Store", ""], asked: 1, status: "success" },
            { name: "another file", top: ["photo", ""], asked: 1, status: "failed" },
            { name: "a server that does not say", top: null, asked: 1, status: "failed" },
            { name: "more than one file", top: [".DS_Store", "photo", ""], deletedFiles: 2, asked: 0, status: "failed" },
            { name: "a server that is no Mac", top: [".DS_Store", ""], macReceiver: false, asked: 0, status: "failed" },
            { name: "a copy with files", top: [".DS_Store", "a", ""], createdFiles: 1, asked: 0, status: "success" },
            { name: "one that the source has too, where there was a backup", top: [".DS_Store", ""], createdFiles: 8, deletedFiles: 0, last: true, asked: 1, status: "failed" },
        ])("a Mac server is asked for that one file: $name", async ({ top, asked, status, createdFiles = 9, deletedFiles = 1, macReceiver = true, last = false }) => {
            const target = mirrorTarget({ direction: "push", jail: false, destination: "/srv/www", dst: { kind: "remote", remote: await makeRemote(dir), path: "/srv/www" } });
            const serverTop = vi.fn(async () => top ?? Promise.reject(new Error("no route to host")));
            const estimate = async () => makeStats({ createdFiles, deletedFiles });
            const before = last ? { lastRunAt: async () => new Date("2026-08-09T09:00:00Z"), previousStats: left(9) } : {};
            const report = await runMirror(target, makeDeps({ macReceiver, serverTop, estimate, ...before }));
            expect([report.status, serverTop.mock.calls.length > 0 ? 1 : 0]).toEqual([status, asked]);
            expect(report.error ?? "").toContain(last ? "is EMPTY, but this target was last backed up" : "");
        });

        it("a dry run of a copy says how many would go", async () => {
            const { report, transfers } = await run(0, 3, { dryRun: true });
            expect({ transfers, reason: report.reason, deleted: report.stats?.deletedFiles }).toEqual({ transfers: 0, reason: "dry-run", deleted: 3 });
        });
    });

    // Every other guard looks before the transfer. This is what is left when the
    // disk goes away during it.
    it("limits what the transfer may delete to what the look before it said, plus a little", async () => {
        const estimates = [makeStats({ totalFiles: 300, entries: 300, deletedFiles: 7 }), makeStats({ totalFiles: 290, entries: 290, deletedFiles: 40 })];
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

    // The owner's right to look into it; see `ownerReads`. Root here can look into anything, and an account on a server may not be root.
    it.each([
        { uid: 501, push: false, reads: true },
        { uid: 0, push: false, reads: false },
        { uid: 0, push: true, reads: true },
    ])("stays open to its owner, unless that is root on this machine: $uid, $push", async ({ uid, push, reads }) => {
        const root = vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(uid);
        try {
            const seen: { spec: { ownerReads?: boolean; jail?: boolean } }[] = [];
            const { src, dst } = mirrorTarget();
            const remote = { kind: "remote" as const, path: "/srv/copy", remote: { kind: "alias" as const, restrictedShell: false, name: "srv", alias: "srv" } };
            const target = mirrorTarget(push ? { src: { kind: "local", path: "/data" }, dst: remote, direction: "push", jail: false } : { src, dst });
            await runMirror(target, makeDeps({ transfer: fakeTransfer(makeTransferResult(), seen) }));
            expect(seen[0].spec).toMatchObject({ ownerReads: reads, jail: false });
        } finally {
            root.mockRestore();
        }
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
            const byContent: unknown[] = [];
            const report = await runMirror(
                mirrorTarget({ rsync: { ...mirrorTarget().rsync, verify: true } }),
                makeDeps({
                    execFn: async () => makeExecResult({ stdout: checks.shift() }),
                    transfer: async ({ spec }) => ((copied += 1), byContent.push(spec.checksum), makeTransferResult()),
                }),
            );
            expect(byContent).toEqual([false, true].slice(0, copied));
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

    // `backupkit stop` waited for a dry run of the whole source.
    it("a stop reaches every look at the source", async () => {
        const { signal } = new AbortController();
        const seen: unknown[] = [];
        await runMirror(mirrorTarget(), makeDeps({ estimate: async (params) => (seen.push(params.signal), makeStats({ totalFiles: 9999 })) }), { signal });
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((one) => one === signal)).toBe(true);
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
