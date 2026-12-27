/**
 * Run-report persistence tests: runId format, atomic 0600 writes, rotation to
 * the newest 50, corrupt-file quarantine, and the backoff derivation tables.
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    fulfilledAt,
    isStartedOver,
    detectHistoryInsertion,
    madeSnapshot,
    STOPPED_WHILE_SAVING,
    acceptHistory,
    insertionProblem,
    handOnFolders,
    knownFolders,
    lastMirrorAt,
    isJudged,
    leftAlone,
    markFor,
    ownAmong,
    acceptShrink,
    countFiles,
    hasNoFiles,
    savedStats,
    collapseProblem,
    deriveBackoff,
    disownEmpty,
    FOLDERS_KEPT,
    forgetReport,
    lastWroteMirror,
    latestBackup,
    newestHistoryMark,
    newestStats,
    ofMode,
    openCollapse,
    unattestedBelow,
    readTargetReports,
    recordEmpty,
    reportDir,
    REPORTS_KEPT,
    runIdFor,
    snapshotCaveat,
    writeTargetReport,
} from "../internal/reports.js";
import type { RunStats, RunStatus, TargetRunReport } from "../types.js";
import { captureLogger, makeReport } from "./fakes.js";

/** How many files are being read, and the most there were at a time. */
const reading = vi.hoisted(() => ({ now: 0, most: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...real,
        readFile: async (...args: Parameters<typeof real.readFile>) => {
            reading.now += 1;
            reading.most = Math.max(reading.most, reading.now);
            return real.readFile(...args).finally(() => (reading.now -= 1));
        },
    };
});

/** A report list entry for the derivation tables (newest first). */
function seq(status: RunStatus, finishedAt = "2026-08-10T12:00:41.000Z", snapshot: string | null = null): TargetRunReport {
    return makeReport({ status, finishedAt, snapshot });
}

describe("runIdFor", () => {
    it("reuses the snapshot codec: <name>_<target>", () => {
        expect(runIdFor(new Date("2026-08-10T03:15:00.500Z"), "web1-var-www")).toBe("2026-08-10T031500Z_web1-var-www");
    });
});

describe("newestHistoryMark", () => {
    const mark = { newest: "2026-08-03T000000Z", count: 3 };
    const tripped = makeReport({
        completeCount: 9,
        historyInsertion: { previousNewest: mark.newest, previousCount: mark.count, count: 5 },
    });

    it("is the newest run that counted the archive; one that never got that far is passed over", () => {
        expect(newestHistoryMark([makeReport({ status: "failed" }), makeReport({ completeCount: 7 })])).toEqual({
            newest: "2026-08-10T120000Z",
            count: 7,
        });
        expect(newestHistoryMark([makeReport({ snapshot: null, completeCount: 7 })])).toBeNull();
    });

    it("a run that found foreign snapshots hands on what it compared against, not its own count", () => {
        expect(newestHistoryMark([tripped, makeReport({ completeCount: 8 })])).toEqual(mark);
    });

    it("what `prune --force` accepted counts from then on", () => {
        const accepted = { newest: "2026-08-09T000000Z", count: 4 };
        expect(newestHistoryMark([{ ...tripped, historyAccepted: accepted }])).toEqual(accepted);
    });

    // Fifty failures in a row pushed out every report with a count. The next good
    // run then deleted 6 of 10 real snapshots, and kept 5 planted ones.
    it.each([
        ["what a good run counted", makeReport({ completeCount: 7 }), { newest: "2026-08-10T120000Z", count: 7 }],
        ["what a run went by that found foreign snapshots", tripped, mark],
    ])("runs that save nothing hand on %s, so rotation cannot lose it", (_what, first, expected) => {
        let kept = [first];
        for (let run = 0; run < 60; run += 1) {
            const failed = makeReport({ status: "failed", snapshot: null, historyMark: newestHistoryMark(kept) ?? undefined });
            kept = [failed, ...kept].slice(0, REPORTS_KEPT);
        }
        expect(kept.some((report) => report.status !== "failed")).toBe(false);
        expect(newestHistoryMark(kept)).toEqual(expected);
    });

    // A year of weekly swaps called the other disk's snapshots planted on 154 of 365 days.
    describe("with the snapshots of the archive", () => {
        const [OTHER, OURS, BEFORE] = ["2026-08-09T000000Z", "2026-08-02T000000Z", "2026-08-01T000000Z"];
        const other = makeReport({ snapshot: OTHER, completeCount: 1 });
        const ours = makeReport({ snapshot: OURS, completeCount: 2 });

        it("is the newest one that was counted in it", () => {
            expect(newestHistoryMark([other, ours, makeReport({ snapshot: BEFORE, completeCount: 1 })], [BEFORE, OURS])).toEqual({ newest: OURS, count: 2 });
            const carried = makeReport({ status: "failed", snapshot: null, historyMark: { newest: OURS, count: 9 } });
            expect(newestHistoryMark([other, carried, ours], [BEFORE, OURS])).toEqual({ newest: OURS, count: 9 });
        });

        it("is the newest of all when none was, which can only be a false alarm", () => {
            expect(newestHistoryMark([other, ours], [BEFORE])).toEqual({ newest: OTHER, count: 1 });
        });

        it("a run that found foreign ones counts by its own snapshot too, once the one it went by is gone", () => {
            const found = { ...ours, historyInsertion: { previousNewest: BEFORE, previousCount: 1, count: 5 } };
            expect(newestHistoryMark([other, found], [OURS])).toEqual({ newest: BEFORE, count: 1 });
            // Not when that was accepted: then it is the accepted one that counts.
            expect(newestHistoryMark([other, { ...found, historyAccepted: { newest: BEFORE, count: 5 } }], [OURS])).toEqual({ newest: OTHER, count: 1 });
        });
    });
});

describe("report persistence", () => {
    let stateDir = "";
    const { log } = captureLogger("error");

    beforeEach(async () => {
        stateDir = await mkdtemp(join(tmpdir(), "backupkit-reports-"));
    });

    afterEach(async () => {
        await rm(stateDir, { recursive: true, force: true });
    });

    it("writes <stateDir>/runs/<target>/<runId>.json atomically at 0600 and reads it back", async () => {
        const report = makeReport();
        await writeTargetReport(stateDir, report);
        const file = join(reportDir(stateDir, "web"), "2026-08-10T120000Z_web.json");
        const info = await stat(file);
        expect(info.mode & 0o777).toBe(0o600);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual(report);
        // No tmp file left behind.
        expect((await readdir(reportDir(stateDir, "web"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        const read = await readTargetReports(stateDir, "web", log);
        expect(read).toEqual([report]);
    });

    it("keeps only the newest 50 reports per target", async () => {
        for (let i = 0; i < REPORTS_KEPT + 5; i += 1) {
            const start = new Date(Date.UTC(2026, 0, 1, 0, i, 0));
            await writeTargetReport(stateDir, makeReport({ runId: runIdFor(start, "web") }));
        }
        const names = (await readdir(reportDir(stateDir, "web"))).sort();
        expect(names).toHaveLength(REPORTS_KEPT);
        // The oldest five rotated out.
        expect(names[0]).toBe("2026-01-01T000500Z_web.json");
    });

    describe("of disks that take turns", () => {
        /** Write the report of run `i`, one per minute, about `folder`. */
        const run = async (i: number, folder: string | undefined, over: Partial<TargetRunReport> = {}): Promise<void> => {
            const start = new Date(Date.UTC(2026, 0, 1, 0, i, 0));
            await writeTargetReport(stateDir, makeReport({ runId: runIdFor(start, "web"), ...(folder === undefined ? {} : { folders: [folder] }), ...over }));
        };
        /** The minutes of the reports that are left, oldest first. */
        const left = async (): Promise<number[]> =>
            (await readdir(reportDir(stateDir, "web"))).sort().map((name) => Number(name.slice(11, 13)) * 60 + Number(name.slice(13, 15)));

        // Changed every week, with a backup every two hours: the snapshots of the one that came back looked planted, and
        // nothing on it was ever deleted again. Each `--force` helped until the next change.
        it("the last one about each stays, whatever it had in it", async () => {
            for (let i = 0; i < 3; i += 1) {
                await run(i, `1:2:3 a${i}`);
            }
            await run(3, "?");
            for (let i = 4; i < 4 + REPORTS_KEPT + 3; i += 1) {
                await run(i, "7:8:9 b");
            }
            expect((await left()).slice(0, 3)).toEqual([2, 3, 7]);
            expect(await left()).toHaveLength(REPORTS_KEPT + 2);
            // It is back, and its new report takes the place of the old one.
            await run(100, "1:2:3 a2");
            expect((await left()).slice(0, 2)).toEqual([3, 8]);
            expect(await left()).toHaveLength(REPORTS_KEPT + 1);
        });

        it("the one that comes back is compared with its own snapshots", async () => {
            const names = (day: string): string[] => ["01", "02", "03"].map((hour) => `2025-12-${day}T${hour}0000Z`);
            await run(0, "1:2:3 a", { snapshot: names("10")[2], completeCount: 3 });
            for (let i = 1; i <= REPORTS_KEPT + 5; i += 1) {
                await run(i, "7:8:9 b", { snapshot: names("20")[0], completeCount: 1 });
            }
            const reports = await readTargetReports(stateDir, "web", log);
            expect(newestHistoryMark(reports, names("10"))).toMatchObject({ newest: names("10")[2], count: 3 });
            expect(newestHistoryMark(reports, names("20").slice(0, 1))).toMatchObject({ count: 1 });
        });

        // The note that a run has begun names the folder of the disk that has just come back, with the mark of the other one. It took
        // the place of the only report about that disk, and nothing said any more that somebody had put snapshots there.
        it("the note of a run that has begun is no last word on the disk that is back", async () => {
            const A = ["01", "02", "03"].map((hour) => `2025-12-10T${hour}0000Z`);
            await run(0, "1:2:3 a", { snapshot: A[2], completeCount: 3 });
            for (let i = 1; i <= REPORTS_KEPT + 5; i += 1) {
                await run(i, "7:8:9 b", { snapshot: "2025-12-20T010000Z", completeCount: 1 });
            }
            const historyMark = newestHistoryMark(await readTargetReports(stateDir, "web", log), ["2025-12-20T010000Z"]) as NonNullable<TargetRunReport["historyMark"]>;
            expect(historyMark).toMatchObject({ folder: "7:8:9 b" });
            const note = { status: "aborted", reason: "unfinished", snapshot: null, historyMark } as const;
            await run(60, "1:2:3 a", note);
            expect((await left())[0]).toBe(0);
            await run(61, "1:2:3 a", { ...note, status: "failed", reason: "source-unavailable" });
            expect(newestHistoryMark(await readTargetReports(stateDir, "web", log), A)).toMatchObject({ newest: A[2], count: 3 });
            // What the run counted there is one.
            await run(62, "1:2:3 a", { snapshot: A[2], completeCount: 3 });
            expect((await left())[0]).not.toBe(0);
        });

        // A mirror counts no snapshots. What it has of that disk is how many files it had.
        it("nor is it for a mirror, and a run that has ended is", async () => {
            const mirror = { snapshot: null } as const;
            await run(0, "1:2:3 a", mirror);
            for (let i = 1; i <= REPORTS_KEPT + 5; i += 1) {
                await run(i, "7:8:9 b", mirror);
            }
            await run(60, "1:2:3 a", { ...mirror, status: "aborted", reason: "unfinished" });
            expect((await left())[0]).toBe(0);
            await run(60, "1:2:3 a", mirror);
            expect((await left())[0]).not.toBe(0);
        });

        // `prune --force` writes an old report again, and then all newer ones are ahead of it.
        it("stays when an older report is written again", async () => {
            await run(1, "1:2:3 a");
            for (let i = 2; i < 2 + REPORTS_KEPT; i += 1) {
                await run(i, "7:8:9 b");
            }
            await run(0, "7:8:9 b", { finishedAt: "2026-01-01T00:00:30.000Z" });
            await run(100, "7:8:9 b", { finishedAt: "2026-01-01T00:00:30.000Z" });
            expect((await left()).slice(0, 2)).toEqual([0, 1]);
        });

        it("a disk with a new number at every mount leaves only so many", async () => {
            for (let i = 0; i < REPORTS_KEPT + FOLDERS_KEPT + 5; i += 1) {
                await run(i, `1:${i}:3 a`);
            }
            const found = await left();
            expect(found).toHaveLength(REPORTS_KEPT + FOLDERS_KEPT);
            expect(found[0]).toBe(5);
        });

        it("reports without a folder, and what cannot be read, go as before", async () => {
            await run(0, undefined);
            await run(1, undefined, { folders: "x" as unknown as string[] });
            await run(2, undefined, { folders: [] });
            await writeFile(join(reportDir(stateDir, "web"), "2026-01-01T000300Z_web.json"), "{ broken");
            for (let i = 4; i < 4 + REPORTS_KEPT; i += 1) {
                await run(i, "7:8:9 b");
            }
            expect((await left())[0]).toBe(4);
            expect(await left()).toHaveLength(REPORTS_KEPT);
        });
    });

    // With 24 targets `status` had 1,200 files open, more than a process may have, and lost the history of some.
    it("reads a few at a time, and mixes nothing up", async () => {
        const ids = Array.from({ length: 20 }, (_, i) => runIdFor(new Date(Date.UTC(2026, 0, 1, 0, i, 0)), "web"));
        for (const runId of ids) {
            await writeTargetReport(stateDir, makeReport({ runId, snapshot: runId.slice(0, 18) }));
        }
        await writeFile(join(reportDir(stateDir, "web"), `${ids[7]}.json`), "{");
        reading.most = 0;
        const read = await readTargetReports(stateDir, "web", log);
        expect(read.map(({ runId, snapshot }) => [runId, snapshot])).toEqual(ids.filter((_, i) => i !== 7).reverse().map((id) => [id, id.slice(0, 18)]));
        expect(await readdir(reportDir(stateDir, "web"))).toContain(`${ids[7]}.json.corrupt`);
        expect(reading.most).toBeGreaterThan(1);
        expect(reading.most).toBeLessThanOrEqual(8);
    });

    it("what killed runs have left halfway does not pile up", async () => {
        const dir = reportDir(stateDir, "web");
        await mkdir(dir, { recursive: true });
        for (let i = 0; i < REPORTS_KEPT + 5; i += 1) {
            await writeFile(join(dir, `${runIdFor(new Date(Date.UTC(2026, 0, 1, 0, i, 0)), "web")}.json.tmp`), "{");
        }
        await writeTargetReport(stateDir, makeReport({ runId: "2026-08-09T000000Z_web" }));
        const names = (await readdir(dir)).sort();
        expect(names).toHaveLength(REPORTS_KEPT + 1);
        expect(names[0]).toBe("2026-01-01T000500Z_web.json.tmp");
        expect(await readTargetReports(stateDir, "web", log)).toHaveLength(1);
    });

    it("returns newest first", async () => {
        await writeTargetReport(stateDir, makeReport({ runId: "2026-08-09T000000Z_web", snapshot: "old" }));
        await writeTargetReport(stateDir, makeReport({ runId: "2026-08-10T000000Z_web", snapshot: "new" }));
        const read = await readTargetReports(stateDir, "web", log);
        expect(read.map((r) => r.runId)).toEqual(["2026-08-10T000000Z_web", "2026-08-09T000000Z_web"]);
    });

    // A second run refused by the lock starts later and ends sooner than the
    // long run holding it. `status` read that refusal as the newest word and
    // said FAILED, until the next window, about a target with a fresh backup.
    it("newest is the run that ENDED last, not the one that started last", async () => {
        const long = makeReport({ startedAt: "2026-08-10T12:00:00.000Z", finishedAt: "2026-08-10T13:00:00.000Z" });
        const refused = makeReport({
            runId: "2026-08-10T123000Z_web",
            snapshot: null,
            status: "skipped",
            reason: "lock-held",
            error: "another backupkit holds it",
            startedAt: "2026-08-10T12:30:00.000Z",
            finishedAt: "2026-08-10T12:30:00.000Z",
        });
        await writeTargetReport(stateDir, long);
        await writeTargetReport(stateDir, refused);
        const read = await readTargetReports(stateDir, "web", log);
        expect(read).toEqual([long, refused]);
        expect(deriveBackoff(read)).toMatchObject({ lastResult: "success", lastError: null });
    });

    it("knownFolders: those of the newest run that knows any, and none of a report that is not in order", () => {
        const mirror = (folders?: unknown) => makeReport({ mode: "mirror", snapshot: null, folders: folders as string[] });
        expect(knownFolders([mirror(), mirror(["b", "a"]), mirror(["c"])])).toEqual(["b", "a"]);
        expect(knownFolders([mirror("x"), mirror()])).toEqual([]);
        expect(knownFolders([])).toEqual([]);
    });

    it("handOnFolders: a folder is named once for each source, and only with the last one it is a copy of", () => {
        expect(handOnFolders(["1:1 /a"], ["2:2 /a", "3:3 /a"])).toEqual(["1:1 /a", "2:2 /a", "3:3 /a"]);
        // A, then B, then A again: what B had put there is gone.
        expect(handOnFolders(["1:1 /b"], ["1:1 /a", "2:2 /a"])).toEqual(["1:1 /b", "2:2 /a"]);
        expect(handOnFolders(["1:1 /a"], ["1:1 /b", "2:2 /a"])).toEqual(["1:1 /a", "2:2 /a"]);
        expect(handOnFolders([], ["2:2 /a"])).toEqual(["2:2 /a"]);
        expect(handOnFolders(["0:0 /a"], Array.from({ length: 30 }, (_, i) => `${i + 1}:1 /a`))).toHaveLength(20);
    });

    // It wrote to the copy, and then the Mac was switched off.
    it("a run that never ended counts as one that wrote, and has no result", () => {
        const killed = makeReport({ mode: "mirror", snapshot: null, status: "aborted", reason: "unfinished", attempts: [], finishedAt: "2026-08-12T12:00:00.000Z" });
        expect(lastMirrorAt([killed])).toEqual(new Date("2026-08-12T12:00:00Z"));
        expect(deriveBackoff([killed]).lastResult).toBeNull();
        expect(deriveBackoff([killed, makeReport({ status: "failed" })])).toMatchObject({ lastResult: "failed", consecutiveFailures: 1 });
    });

    it("lastMirrorAt: when a run last wrote to the copy, or handed on that one did", () => {
        const mirror = (over: Partial<TargetRunReport>) => makeReport({ mode: "mirror", snapshot: null, ...over });
        const attempts = [{ exitCode: 0, class: "ok" as const, durationMs: 1, stderrTail: "" }];
        const good = mirror({ attempts, finishedAt: "2026-08-09T12:05:00.000Z" });
        const skipped = mirror({ status: "skipped", attempts: [], finishedAt: "2026-08-10T12:00:00.000Z" });
        const refused = mirror({ status: "failed", attempts: [], finishedAt: "2026-08-11T12:00:00.000Z", lastSuccessAt: "2026-08-08T12:00:00.000Z" });
        expect(lastMirrorAt([refused, skipped, good])).toEqual(new Date("2026-08-09T12:05:00Z"));
        expect(lastMirrorAt([refused, skipped])).toEqual(new Date("2026-08-08T12:00:00Z"));
        expect(lastMirrorAt([skipped])).toBeNull();
        expect(lastMirrorAt([makeReport({ mode: "snapshot" })])).toBeNull();
        expect(lastMirrorAt([])).toBeNull();
    });

    // Two targets with one `destination`: each took the snapshots of the other for its own.
    describe("whose a snapshot is", () => {
        const [A, B, C, D] = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z", "2026-08-04T000000Z"];
        const none = new Set<string>();
        /** What the guard goes by in a run that finds `stranger`, the newest there, to be of something else. */
        const markBelow = (stranger: string, complete: string[], reports: TargetRunReport[], made: ReadonlySet<string>) =>
            markFor(complete, reports, { newest: stranger, strange: true, ours: [...made] });

        it("ownAmong: what was counted, and what this target is known to have made since", () => {
            const counted = [makeReport({ snapshot: B, completeCount: 2 })];
            expect(ownAmong([A, B, C, D], counted, none)).toEqual([A, B]);
            expect(ownAmong([A, B, C, D], counted, new Set([D]))).toEqual([A, B, D]);
            // Fewer than were counted: retention took one.
            expect(ownAmong([B, C], counted, none)).toEqual([B]);
            expect(ownAmong([], counted, none)).toEqual([]);
        });

        // Its names are those of another target that starts at the same times.
        it("nothing that a run has seen in another folder says whose the snapshots in this one are", () => {
            const isAway = (folder: string | undefined) => folder === "2:2 /src";
            const saved = (folder?: string, over: Partial<TargetRunReport> = {}) =>
                makeReport({ snapshot: B, completeCount: 2, ...(folder === undefined ? {} : { folders: [folder, "1:1 /src"] }), ...over });
            for (const here of [saved("1:1 /src"), saved(), saved(undefined, { historyAccepted: { newest: B, count: 2 } })]) {
                expect(isJudged([A, B], [here], isAway)).toBe(true);
                expect(ownAmong([A, B], [here], none, isAway)).toEqual([A, B]);
                expect(leftAlone([A, B], [here], none, isAway)).toEqual([]);
            }
            const away = [
                saved("2:2 /src"),
                saved("1:1 /src", { historyAccepted: { newest: B, count: 2, folder: "2:2 /src" } }),
                saved("1:1 /src", { completeCount: undefined, historyMark: { newest: B, count: 2, folder: "2:2 /src" } }),
                saved("2:2 /src", { historyInsertion: { previousNewest: B, previousCount: 0, count: 2, strangers: [A, B] } }),
            ];
            for (const report of away) {
                expect(isJudged([A, B], [report])).toBe(true);
                expect(isJudged([A, B], [report], isAway)).toBe(false);
                expect(ownAmong([A, B], [report], new Set([B]), isAway)).toEqual([B]);
                expect(leftAlone([A, B], [report], none, isAway)).toEqual([A, B]);
                // The one about this folder counts, however old it is.
                expect(newestHistoryMark([report, saved("1:1 /src", { snapshot: A, completeCount: 1 })], [A, B], isAway)).toEqual({ newest: A, count: 1, folder: "1:1 /src" });
                expect(markFor([A, B], [report], { newest: B, strange: true, ours: [] }, isAway)).toMatchObject({ newest: B, count: 0, strangers: [A, B] });
            }
            expect(isJudged([A, B], [])).toBe(false);
        });

        it("ownAmong: nothing goes by the count when one was put among them, when it was made elsewhere, or when nobody counted", () => {
            expect(ownAmong([A, B, C], [makeReport({ snapshot: B, completeCount: 1 })], new Set([B]))).toEqual([B]);
            expect(ownAmong([A, C], [makeReport({ snapshot: B, completeCount: 2 })], none)).toEqual([]);
            expect(ownAmong([A, B], [], none)).toEqual([]);
            expect(ownAmong([A, B], [], new Set([A, D]))).toEqual([A]);
        });

        it("markFor: only the own ones up to the strange one count, so that it shows as one too many", () => {
            const counted = [makeReport({ snapshot: B, completeCount: 2 })];
            expect(markBelow(C, [A, B, C], counted, none)).toEqual({ newest: C, count: 2, strangers: [C], others: [] });
            expect(markBelow(D, [A, B, C, D], counted, new Set([C]))).toEqual({ newest: D, count: 3, strangers: [D], others: [] });
            // Retention took one of those that were counted: it is no longer there to count.
            expect(markBelow(C, [B, C], counted, none)).toEqual({ newest: C, count: 1, strangers: [C], others: [] });
            // One was put among those that were counted: that one is still one too many.
            expect(markBelow(C, [A, B, C], [makeReport({ snapshot: B, completeCount: 1 })], none)).toEqual({ newest: C, count: 1, strangers: [C], others: [] });
            // Not of this archive, or nothing on record.
            expect(markBelow(C, [A, C], counted, none)).toEqual({ newest: C, count: 0, strangers: [A, C], others: [] });
            expect(markBelow(A, [A], [], none)).toEqual({ newest: A, count: 0, strangers: [A], others: [] });
        });

        // The copy was made a while ago, and another target has written to it since. Those were in no count and in no warning, and
        // retention deleted them.
        it("markFor: what came into an older copy of the archive since it was made is nobody's", () => {
            const isAway = (folder: string | undefined) => folder === "2:2 /src";
            const elsewhere = [makeReport({ snapshot: D, completeCount: 9, folders: ["2:2 /src"] }), makeReport({ snapshot: A, completeCount: 1, folders: ["2:2 /src"] })];
            expect(markFor([A, B, C], elsewhere, { newest: C, strange: false, ours: [A, C] }, isAway)).toEqual({ newest: C, count: 2, others: [B], appeared: [B] });
            // Nothing has: it is compared with what was counted then.
            expect(markFor([A], elsewhere, { newest: A, strange: false, ours: [A] }, isAway)).toEqual({ newest: A, count: 1, others: [] });
            // Nor does it matter that the newest is of something else, or that nobody has counted any of these.
            expect(markFor([A, B, C], elsewhere, { newest: C, strange: true, ours: [A] }, isAway)).toEqual({ newest: C, count: 1, strangers: [B, C], others: [] });
            expect(markFor([B, C], elsewhere, { newest: C, strange: false, ours: [C] }, isAway)).toEqual({ newest: D, count: 9, folder: "2:2 /src" });
            // The one of this window is there, so the newest before it is not the one that was counted up to. One too many before that shows as such.
            expect(markFor([A, B, C, D], [makeReport({ snapshot: D, completeCount: 3, folders: ["2:2 /src"] })], { newest: C, strange: false, ours: [A, B, D] }, isAway)).toEqual({ newest: D, count: 3, folder: "2:2 /src" });
        });

        // Somebody deleted the snapshots of the one target, as both had asked for. Those of the other were fewer than
        // that, so the guard went away, and the next run deleted them.
        describe("those that are known to be of something else", () => {
            /** The report of a run that found the snapshots `strangers` up to `previousNewest`, next to so many of its own. */
            const found = (previousNewest: string, previousCount: number, strangers: string[]) =>
                [makeReport({ snapshot: D, completeCount: 4, historyInsertion: { previousNewest, previousCount, count: previousCount + strangers.length, strangers } })];

            it("stay that, however few of its own are left, and the guard stays up with them", () => {
                const reports = found(C, 2, [B, C]);
                const mark = newestHistoryMark(reports, [B, C]);
                expect(mark).toEqual({ newest: C, count: 2, strangers: [B, C] });
                expect(ownAmong([B, C], reports, none)).toEqual([]);
                expect(detectHistoryInsertion([B, C], mark)).toEqual({ previousNewest: C, previousCount: 0, count: 2, strangers: [B, C] });
                expect(ownAmong([A, B, C, D], reports, new Set([D]))).toEqual([A, D]);
                expect(detectHistoryInsertion([A, B, C, D], mark)).toEqual({ previousNewest: C, previousCount: 1, count: 3, strangers: [B, C] });
            });

            it("are gone, and so is the guard", () => {
                const reports = found(C, 2, [C]);
                expect(detectHistoryInsertion([A, B, D], newestHistoryMark(reports, [A, B, D]))).toBeNull();
                expect(ownAmong([A, B], [{ ...reports[0], snapshot: null }], new Set([B]))).toEqual([B]);
                // The snapshot of the run that found them is there, so this is the archive that was counted.
                expect(ownAmong([A, B], [{ ...reports[0], snapshot: B }], new Set([B]))).toEqual([A, B]);
            });

            it("tell the archive when the newest of them was deleted, and an archive without any of them is another one", () => {
                const reports = found(C, 1, [B, C]);
                expect(ownAmong([A, B], reports, none)).toEqual([A]);
                expect(markBelow(D, [A, B, D], reports, none)).toEqual({ newest: D, count: 1, strangers: [B, D], others: [] });
                expect(ownAmong([A], reports, none)).toEqual([]);
                expect(markBelow(D, [A, D], [{ ...reports[0], snapshot: null }], none)).toEqual({ newest: D, count: 0, strangers: [A, D], others: [] });
                // Another disk has a newer report, and this one is of this archive.
                const other = makeReport({ snapshot: "2026-07-01T000000Z", completeCount: 9 });
                expect(newestHistoryMark([other, { ...reports[0], snapshot: null }], [A, B])).toMatchObject({ newest: C });
            });

            it("do not hide one more that somebody put there: then nothing goes by the count", () => {
                const reports = found(C, 1, [C]);
                expect(ownAmong([A, B, C], reports, none)).toEqual([]);
                expect(detectHistoryInsertion([A, B, C], newestHistoryMark(reports, [A, B, C]))).toMatchObject({ previousCount: 1, count: 3 });
                // And with the known one gone, that one is still there, whoever made it.
                expect(detectHistoryInsertion([A, B], newestHistoryMark(reports, [A, B]))).toEqual({ previousNewest: C, previousCount: 1, count: 2 });
            });

            it("add up over the runs, and each is named once", () => {
                expect(markBelow(D, [A, B, C, D], found(B, 1, [B]), new Set([C]))).toEqual({ newest: D, count: 2, strangers: [B, D], others: [] });
            });

            it.each(["B", [1], {}])("a report that has something else in their place is not used: %j", async (names) => {
                const [report] = found(C, 1, [C]);
                for (const over of [{ historyInsertion: { ...report.historyInsertion, strangers: names } }, { historyInsertion: { ...report.historyInsertion, others: names } }, { others: names }]) {
                    await writeTargetReport(stateDir, { ...report, ...over } as TargetRunReport);
                    expect(await readTargetReports(stateDir, "web", log)).toEqual([]);
                }
            });

            // There are only 50 reports. The backups of this target from before those were called foreign, in a warning
            // that asks to delete them, and nothing was pruned any more after the foreign ones had gone.
            it("while there are any, each run goes on from the last one", () => {
                const reports = found(B, 1, [B]);
                // Its own newest one, and one that came with it.
                expect(markFor([A, B, C, D], reports, { newest: D, strange: false, ours: [D] })).toEqual({ newest: D, count: 2, strangers: [B], others: [C], appeared: [C] });
                expect(markFor([A, B, C, D], reports, { newest: D, strange: true, ours: [C] })).toEqual({ newest: D, count: 2, strangers: [B, D], others: [] });
                // Every one of them was deleted, and there is a new one: the snapshot of the run tells which archive this is.
                const deleted = [makeReport({ ...reports[0], snapshot: C })];
                expect(markFor([A, C, D], deleted, { newest: D, strange: true, ours: [C] })).toEqual({ newest: D, count: 2, strangers: [D], others: [] });
                expect(ownAmong([A, C], deleted, new Set([C]))).toEqual([A, C]);
            });
        });

        // A second machine with the same files made them, or another target: nobody has looked.
        describe("those of which nobody knows whose they are", () => {
            const counted = [makeReport({ snapshot: A, completeCount: 1 })];
            /** The report of a run after which B was one of them. */
            const after = [makeReport({ snapshot: C, completeCount: 3, others: [B] })];

            it("have come since the last run, and the newest is a backup of the same source", () => {
                const mark = markFor([A, B, C], counted, { newest: C, strange: false, ours: [A, C] });
                // The first run after it says so, although this target has a newer one of its own. The next one does not.
                expect(mark).toEqual({ newest: C, count: 2, others: [B], appeared: [B] });
                expect(detectHistoryInsertion([A, B, C], mark)).toBeNull();
                expect(markFor([A], counted, { newest: A, strange: false, ours: [] })).toEqual({ newest: A, count: 1, others: [] });
                // Nothing in the archive, or no run on record, is nothing to go by.
                expect(markFor([], counted, { newest: undefined, strange: false, ours: [] })).toEqual({ newest: A, count: 1 });
                expect(markFor([A, B], [], { newest: B, strange: false, ours: [B] })).toBeNull();
                // The counts of another disk say nothing about this one.
                expect(markFor([B, C], counted, { newest: C, strange: false, ours: [C] })).toEqual({ newest: A, count: 1 });
            });

            it("stay that from run to run, in no count, and are not of this target", () => {
                expect(newestHistoryMark(after, [A, B, C])).toEqual({ newest: C, count: 2, others: [B] });
                expect(detectHistoryInsertion([A, B, C], newestHistoryMark(after, [A, B, C]))).toBeNull();
                expect(ownAmong([A, B, C], after, none)).toEqual([A, C]);
                expect(markFor([A, B, C, D], after, { newest: D, strange: false, ours: [A, C, D] })).toEqual({ newest: D, count: 3, others: [B] });
                // Once it was deleted, it is forgotten.
                expect(markFor([A, C], after, { newest: C, strange: false, ours: [A, C] })).toEqual({ newest: C, count: 2, others: [] });
            });

            // A plain `prune` had left the newest one alone and taken it for the end of what it counted. It was of another source,
            // and no run said so again.
            it("are judged again when they are the newest, or turn out to be this target's own", () => {
                const pruned = [makeReport({ snapshot: A, completeCount: 1, historyAccepted: { newest: C, count: 1, others: [B, C] } })];
                const strange = markFor([A, B, C], pruned, { newest: C, strange: true, ours: [A] });
                expect(strange).toEqual({ newest: C, count: 1, strangers: [C], others: [B] });
                expect(detectHistoryInsertion([A, B, C], strange)).toMatchObject({ strangers: [C] });
                expect(markFor([A, B, C], pruned, { newest: C, strange: false, ours: [A, C] })).toEqual({ newest: C, count: 2, others: [B] });
                expect(markFor([A, B, C], pruned, { newest: C, strange: false, ours: [A, B, C] })).toEqual({ newest: C, count: 3, others: [] });
                expect(leftAlone([A, B, C], pruned, new Set([B]))).toEqual([C]);
            });

            // After 50 runs nobody knew any more that this target had made them, and they stayed for good once the guard was down.
            it("do not grow while the guard is up: what is known goes on from run to run", () => {
                const planted = "2026-08-01T120000Z";
                const names = [A, planted, B];
                let mark = newestHistoryMark([makeReport({ snapshot: B, completeCount: 2 })], names);
                for (let day = 3; day <= 9; day += 1) {
                    const newest = names.at(-1) as string;
                    const historyInsertion = detectHistoryInsertion(names, mark);
                    expect(historyInsertion).toMatchObject({ previousCount: names.length - 1, count: names.length });
                    const made = `2026-08-0${day}T000000Z`;
                    // Only the last run is on record.
                    const last = [makeReport({ snapshot: newest, completeCount: names.length, historyInsertion })];
                    mark = markFor([...names], last, { newest, strange: false, ours: [newest] });
                    names.push(made);
                    mark = markFor([...names], [makeReport({ snapshot: made, completeCount: names.length, historyInsertion: detectHistoryInsertion(names, mark) })], { newest: made, strange: false, ours: [made] });
                }
                const left = names.filter((name) => name !== planted);
                expect(mark).toEqual({ newest: "2026-08-09T000000Z", count: left.length, others: [] });
                expect(detectHistoryInsertion(left, mark)).toBeNull();
            });

            it("do not hide one that was put among the others, and are named with it", () => {
                const planted = "2026-08-02T120000Z";
                const found = detectHistoryInsertion([A, B, planted, C], newestHistoryMark(after, [A, B, planted, C]));
                expect(found).toEqual({ previousNewest: C, previousCount: 2, count: 3, others: [B] });
                expect(newestHistoryMark([makeReport({ snapshot: D, completeCount: 5, historyInsertion: found })], [D])).toEqual({ newest: C, count: 2, others: [B] });
                expect(unattestedBelow([A, B, planted, C], [], { newest: C, count: 2, others: [B] })).toEqual([A, planted, C]);
            });

            it("stay out of the strange ones as well", () => {
                const mark = markFor([A, B, C, D], after, { newest: D, strange: true, ours: [A, C] });
                expect(mark).toEqual({ newest: D, count: 2, strangers: [D], others: [B] });
                expect(detectHistoryInsertion([A, B, C, D], mark)).toEqual({ previousNewest: D, previousCount: 2, count: 3, strangers: [D], others: [B] });
            });

            it("leftAlone: `prune` knows of those that came since the last run too", () => {
                expect(leftAlone([A, B, C, D], after, new Set([D]))).toEqual([B]);
                expect(leftAlone([A, B, C, D], after, none)).toEqual([B, D]);
                // Nothing on record: all is judged as it is.
                expect(leftAlone([A, B], [], none)).toEqual([]);
                // Not about this archive: only what it has made.
                expect(leftAlone([A, B, D], [makeReport({ snapshot: C, completeCount: 3 })], new Set([B]))).toEqual([A, D]);
            });
        });

        // A run that failed at the second at which another target saved one gave its name to that of the other.
        it("madeSnapshot: not of a run that failed, unless it was killed while it saved it", () => {
            expect(madeSnapshot(makeReport({ snapshot: A }))).toBe(A);
            expect(madeSnapshot(makeReport({ snapshot: A, status: "warning" }))).toBe(A);
            expect(madeSnapshot(makeReport({ snapshot: A, status: "failed", error: "no route to host" }))).toBeNull();
            expect(madeSnapshot(makeReport({ snapshot: A, status: "failed", error: STOPPED_WHILE_SAVING }))).toBe(A);
            // The connection went in that moment: the server may have saved it.
            expect(madeSnapshot(makeReport({ snapshot: A, status: "failed", error: "no route to host", maybeSaved: true }))).toBe(A);
        });
    });

    it("acceptHistory marks the run that the guard goes by, and writes nothing when there is none", async () => {
        const mark = { newest: "2026-08-10T120000Z", count: 2 };
        const clean = makeReport({ completeCount: 5 });
        await acceptHistory(stateDir, [], [], mark);
        await acceptHistory(stateDir, [makeReport({ status: "failed", completeCount: null })], [], mark);
        expect(await readTargetReports(stateDir, "web", log)).toEqual([]);
        // Only this `prune` noticed the extra ones: no run has yet.
        await acceptHistory(stateDir, [clean], [], mark);
        expect(await readTargetReports(stateDir, "web", log)).toEqual([{ ...clean, historyAccepted: mark }]);
        const tripped = { ...clean, historyInsertion: { previousNewest: "2026-08-01T000000Z", previousCount: 1, count: 4 } };
        await acceptHistory(stateDir, [makeReport({ status: "failed" }), tripped], [], mark);
        expect(await readTargetReports(stateDir, "web", log)).toEqual([{ ...tripped, historyAccepted: mark }]);
        // A run that failed since hands the mark on. The accept went there, and `status` asked for it again, from the last backup.
        const [text] = [insertionProblem(tripped).join("; ")];
        // It can say it as well, when the answer to its promote was lost.
        const failedSince = onDay("11", { status: "failed", snapshot: null, historyMark: { newest: "2026-08-01T000000Z", count: 1 }, historyInsertion: tripped.historyInsertion });
        await acceptHistory(stateDir, [failedSince, { ...tripped, status: "warning", error: `${text}; something else` }], ["2026-08-01T000000Z", tripped.snapshot as string], mark);
        expect(await readTargetReports(stateDir, "web", log)).toEqual([
            { ...failedSince, historyAccepted: mark },
            { ...tripped, status: "warning", error: "something else", historyAccepted: mark },
        ]);
        // Not one to another disk in the same place: nobody has looked at that one, and the next run deleted what was on it.
        const other = onDay("14", { completeCount: 2, historyInsertion: tripped.historyInsertion });
        await acceptHistory(stateDir, [other, onDay("13", { completeCount: 3 })], [onDay("13").snapshot as string], mark);
        expect((await readTargetReports(stateDir, "web", log)).map(({ runId }) => runId)).not.toContain(other.runId);
        await rm(join(stateDir, "runs"), { recursive: true });
        // The one that counts for the archive at hand, which a failed run can be as well.
        const carrier = onDay("12", { status: "failed", snapshot: null, historyMark: { newest: "2026-08-01T000000Z", count: 1 } });
        await acceptHistory(stateDir, [onDay("13", { completeCount: 3 }), carrier], ["2026-08-01T000000Z"], mark);
        expect((await readTargetReports(stateDir, "web", log))[0]).toEqual({ ...carrier, historyAccepted: mark });
    });

    // Two configs of one user, both with a target `web`. The second was never
    // backed up, because the first had been, and said that all was well.
    describe("of another archive", () => {
        const [here, there] = [onDay("08", { archive: "/disk/a" }), onDay("08", { archive: "srv:/b" })];

        // A mirror whose destination was changed weeks after the upgrade had "been there before", and emptied the new folder.
        it("are not read, and those of 2.5.0 are about the archive of the first run after them", async () => {
            const old = onDay("06");
            const now = new Date("2026-08-10T00:00:00Z");
            await writeTargetReport(stateDir, old);
            expect(await readTargetReports(stateDir, "web", log, now, "/disk/c")).toEqual([old]);
            const first = onDay("07", { archive: "/disk/a" });
            for (const report of [first, here, there]) {
                await writeTargetReport(stateDir, report);
            }
            expect(await readTargetReports(stateDir, "web", log, now, "/disk/a")).toEqual([here, first, old]);
            expect(await readTargetReports(stateDir, "web", log, now, "srv:/b")).toEqual([there]);
            expect(await readTargetReports(stateDir, "web", log, now, "/disk/c")).toEqual([]);
            // Both runs began in the same second, as cron starts them.
            expect(await readTargetReports(stateDir, "web", log, now)).toHaveLength(4);
        });

        it("do not say either whether a snapshot of this one is empty", async () => {
            const empty = onDay("08", { archive: "/disk/a", status: "warning", stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 } });
            for (const report of [empty, there]) {
                await writeTargetReport(stateDir, report);
            }
            expect((await readTargetReports(stateDir, "web", log, undefined, "/disk/a"))[0].status).toBe("warning");
        });

        it("do not push out those of this one, while those of 2.5.0 rotate with them", async () => {
            const at = (index: number, over: Partial<TargetRunReport>): TargetRunReport => {
                const start = new Date(Date.UTC(2026, 7, 10, index));
                return makeReport({ runId: runIdFor(start, "web"), startedAt: start.toISOString(), finishedAt: start.toISOString(), ...over });
            };
            await writeTargetReport(stateDir, there);
            await writeTargetReport(stateDir, at(0, {}));
            for (let index = 1; index <= REPORTS_KEPT; index += 1) {
                await writeTargetReport(stateDir, at(index, { archive: "/disk/a" }));
            }
            const names = await readdir(reportDir(stateDir, "web"));
            expect(names).toHaveLength(REPORTS_KEPT + 1);
            expect(await readTargetReports(stateDir, "web", log, undefined, "srv:/b")).toEqual([there]);
        });
    });

    /** The report of a run on 2026-08-`day`. */
    const onDay = (day: string, over: Partial<TargetRunReport> = {}): TargetRunReport =>
        makeReport({
            runId: `2026-08-${day}T000000Z_web`, snapshot: `2026-08-${day}T000000Z`,
            startedAt: `2026-08-${day}T00:00:00.000Z`, finishedAt: `2026-08-${day}T00:00:41.000Z`, ...over,
        });

    // The empty snapshot was deleted, and with it went the only proof: its run
    // was the last successful backup again for the next process.
    it("recordEmpty writes down for good that a run backed nothing up, with its date in the other reports, and nothing else", async () => {
        const good = onDay("07");
        const empty = onDay("08", { status: "warning", skippedFiles: ["/a"] });
        const later = onDay("09", { status: "failed", snapshot: null, lastSuccessAt: "2026-08-08T00:00:00.000Z" });
        for (const report of [good, empty, later]) {
            await writeTargetReport(stateDir, report);
        }
        const before = await readTargetReports(stateDir, "web", log);
        await writeFile(join(reportDir(stateDir, "web"), `${good.runId}.json`), JSON.stringify({ ...good, untouched: true }));
        await recordEmpty(stateDir, before, "2026-08-08T000000Z");
        const { lastSuccessAt: _gone, ...without } = later;
        const after = await readTargetReports(stateDir, "web", log);
        expect(after).toEqual([
            without,
            { ...empty, status: "failed", error: "nothing was backed up - there were no files in its snapshot" },
            { ...good, untouched: true },
        ]);
        expect(deriveBackoff(after)).toMatchObject({ consecutiveFailures: 2, lastSuccessAt: new Date("2026-08-07T00:00:00.000Z") });
        // A second time there is nothing left to write.
        await recordEmpty(join(stateDir, "nowhere"), after, "2026-08-08T000000Z");
        expect(await readdir(stateDir)).toEqual(["runs"]);
    });

    // The first run of a new target saved nothing but the source folder: that is a backup until there are files in another one.
    it("a snapshot with only folders does not make an empty one before it a failure", async () => {
        const at = (day: number, over: Partial<TargetRunReport>) => makeReport({ archive: "/a", snapshot: `2026-08-0${day}T000000Z`, runId: `run-${day}`, startedAt: `2026-08-0${day}T00:00:00.000Z`, ...over });
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, folders: 1, deltaBytes: 0 };
        const statuses = async (newest: Partial<TargetRunReport>) => {
            await rm(stateDir, { recursive: true, force: true });
            await writeTargetReport(stateDir, at(1, { stats }));
            await writeTargetReport(stateDir, at(2, newest));
            return (await readTargetReports(stateDir, "web", log)).map(({ status }) => status);
        };
        expect(await statuses({ stats: { ...stats, totalFiles: 4, folders: 4 } })).toEqual(["success", "success"]);
        expect(await statuses({ status: "failed", snapshot: null, stats: null, baselineFiles: 4, baselineFolders: 4 })).toEqual(["failed", "success"]);
        expect(await statuses({ stats: { ...stats, totalFiles: 5, folders: 4 } })).toEqual(["success", "failed"]);
        expect(await statuses({ status: "failed", snapshot: null, stats: null, baselineFiles: 5, baselineFolders: 4 })).toEqual(["failed", "failed"]);
    });

    it("disownEmpty goes by the report, and by what somebody has seen", () => {
        const none = onDay("06", { status: "warning", stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 } });
        const reports = [onDay("09"), onDay("08"), none, makeReport({ snapshot: null })];
        expect(disownEmpty(reports).map(({ status }) => status)).toEqual(["success", "success", "failed", "success"]);
        const known = disownEmpty(reports, ["2026-08-08T000000Z"]);
        expect(known.map(({ status, error }) => [status, error])).toEqual([
            ["success", null],
            ["failed", "nothing was backed up - there were no files in its snapshot"],
            ["failed", "nothing was backed up - the source was missing or empty"],
            ["success", null],
        ]);
    });

    it("forgetReport removes the run that made one snapshot", async () => {
        const reports = [onDay("08"), onDay("09")];
        for (const report of reports) {
            await writeTargetReport(stateDir, report);
        }
        await forgetReport(stateDir, reports, "2026-08-08T000000Z");
        await forgetReport(stateDir, reports, "2026-08-08T000000Z");
        expect(await readTargetReports(stateDir, "web", log)).toEqual([reports[1]]);
    });

    // The failed runs after it still said "last backup: the 8th".
    it("forgetReport takes the date of that snapshot out of the other reports", async () => {
        const failed = (day: string, last: string): TargetRunReport => onDay(day, { status: "failed", snapshot: null, lastSuccessAt: `2026-08-${last}T00:00:00.321Z` });
        const reports = [failed("05", "04"), failed("06", "08"), onDay("08", { archive: "/disk/a" })];
        for (const report of reports) {
            await writeTargetReport(stateDir, report);
        }
        await forgetReport(stateDir, reports, "2026-08-08T000000Z");
        expect(await readTargetReports(stateDir, "web", log)).toEqual([{ ...reports[1], lastSuccessAt: undefined }, reports[0]]);
    });

    // `prune` threw on them, and every run failed.
    it.each([
        { historyInsertion: {} }, { historyInsertion: true }, { historyAccepted: {} }, { historyAccepted: "x" },
        { historyAccepted: { newest: "2026-08-08T000000Z", count: "2" } }, { historyInsertion: { previousNewest: 5, previousCount: 2 } },
        { historyMark: { newest: "2026-08-08T000000Z" } }, { historyMark: { newest: "2026-08-08T000000Z", count: 1, folder: 3 } },
    ])("a report with a damaged history mark (%j) is set aside", async (damage) => {
        await writeTargetReport(stateDir, onDay("08"));
        await writeTargetReport(stateDir, { ...onDay("09"), ...damage } as unknown as TargetRunReport);
        expect(await readTargetReports(stateDir, "web", log)).toEqual([onDay("08")]);
        expect((await readdir(reportDir(stateDir, "web"))).sort()).toEqual(["2026-08-08T000000Z_web.json", "2026-08-09T000000Z_web.json.corrupt"]);
    });

    it("anything but a name is left out of the list of skipped files", async () => {
        await writeTargetReport(stateDir, onDay("09", { skippedFiles: [null, "/a", 5] as unknown as string[] }));
        expect((await readTargetReports(stateDir, "web", log))[0].skippedFiles).toEqual(["/a"]);
    });

    // Version 2.5.0 wrote this when it ran with --force while the source was
    // missing. As a baseline of 0 files it switched the collapse guard off, and
    // the next mirror run deleted 35 of 40 files; as a success it was the date
    // `status` showed.
    it.each(["warning", "success"] as const)("a %s that backed up nothing at all is read as a failure", async (status) => {
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 0, deltaBytes: 0 };
        await writeTargetReport(stateDir, makeReport({
            runId: "2026-08-09T000000Z_web", snapshot: "2026-08-09T000000Z",
            startedAt: "2026-08-09T00:00:00.000Z", finishedAt: "2026-08-09T00:00:41.000Z",
        }));
        await writeTargetReport(stateDir, makeReport({ status, stats, snapshot: null }));
        const reports = await readTargetReports(stateDir, "web", log);
        expect(reports.map((report) => report.status)).toEqual(["failed", "success"]);
        expect(reports[0].error).toContain("the source was missing or empty");
        expect(newestStats(reports)?.totalFiles).toBe(120_433);
        expect(deriveBackoff(reports).lastSuccessAt).toEqual(new Date("2026-08-09T00:00:00.000Z"));
    });

    it("a backup of an empty folder that rsync did count is left as it is", async () => {
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 };
        await writeTargetReport(stateDir, makeReport({ status: "warning", stats }));
        expect((await readTargetReports(stateDir, "web", log))[0].status).toBe("warning");
    });

    // 2.5.0 saved an empty snapshot every night, and its reports look like those of a source without files.
    describe("a backup of nothing, once it is known that the archive has files", () => {
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 };
        const EMPTY = "2026-08-09T000000Z";
        /** What is read back of the empty one, next to a newer failed run that says `over`. */
        const beside = async (over: Partial<TargetRunReport>): Promise<TargetRunReport[]> => {
            await writeTargetReport(stateDir, makeReport({
                runId: `${EMPTY}_web`, snapshot: EMPTY, status: "warning", stats,
                startedAt: "2026-08-09T00:00:00.000Z", finishedAt: "2026-08-09T00:00:41.000Z",
            }));
            await writeTargetReport(stateDir, makeReport({ snapshot: null, status: "failed", stats: null, ...over }));
            return readTargetReports(stateDir, "web", log);
        };

        it.each<[string, Partial<TargetRunReport>]>([
            ["a run looked into every snapshot", { lookedUpTo: "2026-08-08T000000Z" }],
            ["an earlier one had more files", { contentCollapse: { files: 1, previousFiles: 9 } }],
            ["the count of a good run was handed on", { baselineFiles: 9 }],
            ["a later one saved files", { snapshot: "2026-08-10T120000Z", status: "success", stats: { ...stats, totalFiles: 2 } }],
        ])("is a failure, because %s", async (_what, over) => {
            expect((await beside(over))[1]).toMatchObject({ status: "failed", error: expect.stringContaining("the source was missing or empty") });
        });

        it.each<[string, Partial<TargetRunReport>]>([
            ["nothing", {}],
            ["a run that also found no files", { baselineFiles: 1 }],
            ["a run that failed after it had seen files", { stats: { ...stats, totalFiles: 9 }, snapshot: "2026-08-10T120000Z" }],
        ])("stays a backup beside %s", async (_what, over) => {
            expect((await beside(over))[1].status).toBe("warning");
        });

        it("is no longer the last backup in a report that hands its date on either", async () => {
            const [carrier] = await beside({ lookedUpTo: EMPTY, lastSuccessAt: "2026-08-09T00:00:00.000Z" });
            expect(carrier.lastSuccessAt).toBeUndefined();
            const real = "2026-08-01T00:00:00.000Z";
            expect((await beside({ lookedUpTo: EMPTY, lastSuccessAt: real }))[0].lastSuccessAt).toBe(real);
            expect((await beside({ lookedUpTo: EMPTY, lastSuccessAt: null }))[0].lastSuccessAt).toBeNull();
        });
    });

    it("renames a corrupt report aside and skips it with a warn", async () => {
        const { log: warnLog, lines } = captureLogger("warn");
        await writeTargetReport(stateDir, makeReport());
        const bad = join(reportDir(stateDir, "web"), "2026-08-11T000000Z_web.json");
        await writeFile(bad, "{ not json", { mode: 0o600 });
        const read = await readTargetReports(stateDir, "web", warnLog);
        expect(read).toHaveLength(1);
        expect(read[0].runId).toBe("2026-08-10T120000Z_web");
        expect(lines.some((line) => line.includes("corrupt run report"))).toBe(true);
        const names = await readdir(reportDir(stateDir, "web"));
        expect(names).toContain("2026-08-11T000000Z_web.json.corrupt");
        expect(names).not.toContain("2026-08-11T000000Z_web.json");
    });

    it("leaves an UNREADABLE report in place - a read failure is not corruption, never renamed", async () => {
        // A directory at the .json path forces readFile to fail with EISDIR - a
        // read error (like the EACCES a non-root `status` hits on a root daemon's
        // 0600 reports), reproducible on every platform and uid, unlike chmod 000
        // which root ignores. It must NOT be renamed to .corrupt or valid history
        // is destroyed (and a transient error could wipe every report at once).
        const { log: warnLog, lines } = captureLogger("warn");
        await writeTargetReport(stateDir, makeReport());
        const unreadable = join(reportDir(stateDir, "web"), "2026-08-11T000000Z_web.json");
        await mkdir(unreadable);
        const read = await readTargetReports(stateDir, "web", warnLog);
        expect(read).toHaveLength(1); // the valid report still read
        const names = await readdir(reportDir(stateDir, "web"));
        expect(names).toContain("2026-08-11T000000Z_web.json"); // NOT renamed aside
        expect(names).not.toContain("2026-08-11T000000Z_web.json.corrupt");
        // Said once, with the reason: a run reads the reports several times.
        await readTargetReports(stateDir, "web", warnLog);
        expect(lines.filter((line) => line.includes("could not read run report"))).toEqual([expect.stringContaining("EISDIR")]);
        expect(lines.some((line) => line.includes("corrupt run report"))).toBe(false);
    });

    it("skips a wrong-shaped report file (valid JSON, missing fields)", async () => {
        const bad = join(reportDir(stateDir, "web"), "2026-08-11T000000Z_web.json");
        await writeTargetReport(stateDir, makeReport());
        await writeFile(bad, JSON.stringify({ status: "not-a-status" }), { mode: 0o600 });
        const read = await readTargetReports(stateDir, "web", log);
        expect(read).toHaveLength(1);
    });

    it("a missing report directory is an empty history", async () => {
        expect(await readTargetReports(stateDir, "nope", log)).toEqual([]);
    });

    // Not the same as an empty one: `status`, run as another user than the
    // daemon, said `never` with 0 failures about a target backed up daily.
    it("a report directory that cannot be read throws instead of being an empty history", async () => {
        await writeFile(join(stateDir, "runs"), "a file where the directory should be");
        await expect(readTargetReports(stateDir, "web", log)).rejects.toThrow(/cannot read the run history of web: .*ENOTDIR/);
    });

    it.skipIf(process.getuid?.() === 0)("names the way out when the history belongs to another user", async () => {
        await writeTargetReport(stateDir, makeReport());
        await chmod(reportDir(stateDir, "web"), 0o000);
        try {
            await expect(readTargetReports(stateDir, "web", log)).rejects.toThrow(/permission denied.*Fix: run it as the user .* sudo/);
        } finally {
            await chmod(reportDir(stateDir, "web"), 0o700);
        }
    });

    describe("reports written while the clock ran ahead", () => {
        const now = new Date("2026-08-10T13:00:00Z");
        /** A report of a run at `iso`. */
        const at = (iso: string, over: Partial<TargetRunReport> = {}): TargetRunReport =>
            makeReport({ runId: runIdFor(new Date(iso), "web"), startedAt: iso, finishedAt: iso, ...over });

        it("sort last, so the newest report is a real one", async () => {
            for (const iso of ["2029-01-01T00:00:00.000Z", "2026-08-09T00:00:00.000Z", "2026-08-10T00:00:00.000Z"]) {
                await writeTargetReport(stateDir, at(iso));
            }
            const read = await readTargetReports(stateDir, "web", log, now);
            expect(read.map((r) => r.startedAt.slice(0, 10))).toEqual(["2026-08-10", "2026-08-09", "2029-01-01"]);
        });

        // Counted together, either the ones ahead pushed out every real one, or a
        // few runs with a wrong clock pushed out all of them - and only those tell
        // `prune` that a snapshot dated in the future is ours. It deleted the good ones.
        it("rotate on their own: they push out no real one, and no real one pushes them out", async () => {
            for (let i = 0; i < REPORTS_KEPT + 2; i += 1) {
                await writeTargetReport(stateDir, at(new Date(Date.UTC(2029, 0, 1, i)).toISOString()));
            }
            for (let i = 0; i < 3; i += 1) {
                await writeTargetReport(stateDir, at(new Date(Date.UTC(2026, 7, 10, i)).toISOString()));
            }
            const names = (await readdir(reportDir(stateDir, "web"))).sort();
            expect(names.slice(0, 3).map((name) => name.slice(0, 13))).toEqual(["2026-08-10T00", "2026-08-10T01", "2026-08-10T02"]);
            expect(names.slice(3).filter((name) => name.startsWith("2029"))).toHaveLength(REPORTS_KEPT);
            expect(names).toHaveLength(REPORTS_KEPT + 3);
            for (let i = 3; i < REPORTS_KEPT + 3; i += 1) {
                await writeTargetReport(stateDir, at(new Date(Date.UTC(2026, 7, 10, i)).toISOString()));
            }
            const later = (await readdir(reportDir(stateDir, "web"))).sort();
            expect([later.length, later[0].slice(0, 13)]).toEqual([2 * REPORTS_KEPT, "2026-08-10T03"]);
        });

        it("do not pile up either, on a clock that jumps back again and again", async () => {
            for (let i = REPORTS_KEPT + 5; i > 0; i -= 1) {
                await writeTargetReport(stateDir, at(new Date(Date.UTC(2028, 0, 1, i)).toISOString()));
            }
            expect(await readdir(reportDir(stateDir, "web"))).toHaveLength(REPORTS_KEPT + 1);
        });

        it("decide nothing while there are real ones: no failure, no last success", () => {
            const ahead = at("2029-01-01T00:00:00.000Z", { status: "failed", error: "from the future" });
            const real = at("2026-08-10T00:00:00.000Z");
            expect(deriveBackoff([ahead, real], now)).toMatchObject({ consecutiveFailures: 0, lastError: null, lastResult: "success" });
            const success = at("2029-01-01T00:00:00.000Z");
            expect(deriveBackoff([success, real], now).lastSuccessAt?.toISOString()).toBe("2026-08-10T00:00:00.000Z");
            // Nor may a real report hand on a date it was given by one.
            const carrier = at("2026-08-10T01:00:00.000Z", { status: "failed", lastSuccessAt: "2029-01-01T00:00:00.000Z" });
            const derived = deriveBackoff([carrier, real], now);
            expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-10T00:00:00.000Z");
            expect(derived.consecutiveFailures).toBe(1);
        });

        it("are better than nothing when there are no others", () => {
            const derived = deriveBackoff([at("2029-01-01T00:00:00.000Z")], now);
            expect(derived.lastSuccessAt?.toISOString()).toBe("2029-01-01T00:00:00.000Z");
        });

        it("a few minutes ahead is an ordinary correction, not a wrong clock", () => {
            const derived = deriveBackoff([at("2026-08-10T13:04:00.000Z"), at("2026-08-09T00:00:00.000Z")], now);
            expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-10T13:04:00.000Z");
        });
    });
});

describe("isStartedOver", () => {
    const failed = (over = {}): TargetRunReport => makeReport({ status: "failed", snapshot: null, error: "x", ...over });
    const saved = makeReport({ status: "success" });

    it.each([
        ["nothing on record", [], false],
        ["a backup", [saved], false],
        ["a run with --force that was cut off", [failed({ startedOver: true }), saved], true],
        ["and one after it that failed before it got there", [failed(), failed({ startedOver: true }), saved], true],
        ["the first backup in it", [{ ...saved, startedOver: true }, failed({ startedOver: true }), saved], false],
        ["a failure since", [failed(), { ...saved, startedOver: true }, failed({ startedOver: true })], false],
        ["the old disk that is back", [saved, failed({ startedOver: true }), saved], false],
        ["only failures", [failed(), saved], false],
        ["the backup of this window that is in the archive", [makeReport({ status: "skipped", reason: "window", snapshot: null }), failed({ startedOver: true }), saved], false],
    ] as [string, TargetRunReport[], boolean][])("%s", (_name, reports, is) => {
        expect(isStartedOver(reports)).toBe(is);
        const derived = deriveBackoff(reports);
        expect(derived.startedOver).toBe(is);
        expect(fulfilledAt(derived)).toEqual(is ? null : derived.lastSuccessAt);
    });
});

describe("deriveBackoff", () => {
    it.each([
        { label: "empty history", reports: [], failures: 0, lastResult: null },
        { label: "single success", reports: [seq("success")], failures: 0, lastResult: "success" },
        { label: "single failure", reports: [seq("failed")], failures: 1, lastResult: "failed" },
        { label: "two failures", reports: [seq("failed"), seq("failed")], failures: 2, lastResult: "failed" },
        { label: "warning clears", reports: [seq("warning"), seq("failed")], failures: 0, lastResult: "warning" },
        { label: "skipped ignored", reports: [seq("skipped"), seq("failed")], failures: 1, lastResult: "skipped" },
        { label: "aborted ignored", reports: [seq("aborted"), seq("failed"), seq("failed")], failures: 2, lastResult: "aborted" },
        { label: "stops at success", reports: [seq("failed"), seq("success"), seq("failed")], failures: 1, lastResult: "failed" },
    ] as const)("$label", ({ reports, failures, lastResult }) => {
        const derived = deriveBackoff([...reports]);
        expect(derived.consecutiveFailures).toBe(failures);
        expect(derived.lastResult).toBe(lastResult);
    });

    // `status` shows this, which is the difference between "failed 9" and
    // knowing what to go and fix. It must come from the newest FAILED report,
    // not the newest report of any kind: a skip recorded after a failure must
    // not hide the failure that is still driving the backoff.
    it("carries the newest FAILED report's error, past newer skips and aborts", () => {
        const derived = deriveBackoff([
            makeReport({ status: "skipped", reason: "clock-skew", error: null, finishedAt: "2026-08-10T15:00:00.000Z" }),
            makeReport({ status: "aborted", reason: "aborted", error: "stopped", finishedAt: "2026-08-10T14:00:00.000Z" }),
            makeReport({ status: "failed", error: "the destination filesystem is FULL", finishedAt: "2026-08-10T13:00:00.000Z" }),
            makeReport({ status: "failed", error: "an older, less relevant failure", finishedAt: "2026-08-10T12:00:00.000Z" }),
        ]);
        expect(derived.lastError).toBe("the destination filesystem is FULL");
        expect(derived.lastErrorAt?.toISOString()).toBe("2026-08-10T13:00:00.000Z");
    });

    it("falls back to the reason code when a failed report carries no message", () => {
        const derived = deriveBackoff([makeReport({ status: "failed", reason: "due-check-failed", error: null })]);
        expect(derived.lastError).toBe("due-check-failed");
    });

    it("is null when nothing ever failed", () => {
        const derived = deriveBackoff([seq("success"), seq("skipped")]);
        expect(derived.lastError).toBeNull();
        expect(derived.lastErrorAt).toBeNull();
    });

    // A success after a failure clears the count, and the scan stops there - so
    // the stale error must not survive into a healthy target's status row.
    it("stops at the newest completed run, so a fixed target reports no error", () => {
        const derived = deriveBackoff([seq("success"), makeReport({ status: "failed", error: "old news" })]);
        expect(derived.consecutiveFailures).toBe(0);
        expect(derived.lastError).toBeNull();
    });

    it("anchors the timer at the NEWEST failed report's finishedAt", () => {
        const derived = deriveBackoff([
            seq("failed", "2026-08-10T12:00:00.000Z"),
            seq("failed", "2026-08-10T11:00:00.000Z"),
        ]);
        expect(derived.lastFailedAt?.toISOString()).toBe("2026-08-10T12:00:00.000Z");
    });

    // A mirror target writes no snapshot, so this is the only record it has
    // that a schedule window was fulfilled - without it, every tick would find
    // the target due and re-run it.
    it("dates the newest completed run even when it recorded no snapshot", () => {
        const derived = deriveBackoff([
            makeReport({ status: "failed", startedAt: "2026-08-10T13:00:00.000Z", snapshot: null }),
            makeReport({ status: "success", startedAt: "2026-08-10T12:00:00.000Z", snapshot: null }),
            makeReport({ status: "success", startedAt: "2026-08-09T12:00:00.000Z", snapshot: null }),
        ]);
        expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-10T12:00:00.000Z");
        expect(derived.consecutiveFailures).toBe(1);
    });

    it("has no completion date when the target never completed a run", () => {
        expect(deriveBackoff([seq("failed"), seq("skipped")]).lastSuccessAt).toBeNull();
        expect(deriveBackoff([]).lastSuccessAt).toBeNull();
    });

    it("an unparseable startedAt degrades to null rather than to an Invalid Date", () => {
        const derived = deriveBackoff([makeReport({ status: "success", startedAt: "not a date" })]);
        expect(derived.lastSuccessAt).toBeNull();
    });
});

describe("deriveBackoff - a backup that exists settles the failures before it", () => {
    const failed = makeReport({
        status: "failed",
        error: "lost the connection",
        snapshot: null,
        startedAt: "2026-08-10T12:00:00.600Z",
        finishedAt: "2026-08-10T12:30:00.000Z",
    });
    const settled = { consecutiveFailures: 0, lastFailedAt: null, lastError: null, lastErrorAt: null, lastWarning: null };

    // `status` said FAILED for a week over a good backup, because no run of
    // THIS host's had completed since: another one had made it.
    it("a window skip proves this window's backup is there", () => {
        const skip = makeReport({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt: "2026-08-10T12:45:00.000Z" });
        const derived = deriveBackoff([skip, failed, failed]);
        expect(derived).toMatchObject(settled);
        expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-10T12:45:00.000Z");
        // Reports of an earlier version carry no date with it; the skip still says so.
        expect(deriveBackoff([{ ...skip, lastSuccessAt: undefined }, failed])).toMatchObject(settled);
    });

    // The first copy took from 03:05 until 05:35, and the hourly job of 04:05 said that it was still going on.
    describe("one that found the archive locked while this window's backup was made", () => {
        const at = (time: string): string => `2026-08-10T${time}:00.000Z`;
        const saved = makeReport({ status: "success", startedAt: at("03:05"), finishedAt: at("05:35") });
        const held = (time: string) => makeReport({ status: "skipped", reason: "lock-held", snapshot: null, error: "another backupkit holds it", startedAt: at(time), finishedAt: at(time) });
        const now = new Date(at("12:00"));

        it("says nothing any more once that is there", () => {
            expect(deriveBackoff([held("05:05"), held("04:05"), saved], now)).toMatchObject({ ...settled, lastResult: "success" });
            expect(deriveBackoff([held("05:35"), { ...saved, status: "warning", error: "one is missing" }], now)).toMatchObject({ lastError: null, lastResult: "warning", lastWarning: "one is missing" });
        });

        it("counts when it came later, or when that one has not saved anything", () => {
            const blocked = { lastError: "another backupkit holds it", lastResult: "skipped" };
            expect(deriveBackoff([held("06:05"), held("05:05"), saved], now)).toMatchObject({ ...blocked, lastErrorAt: new Date(at("06:05")) });
            expect(deriveBackoff([held("04:05"), { ...saved, status: "failed", error: "link down" }], now)).toMatchObject(blocked);
            // It ended under a clock that was a year ahead: nobody would hear of a lock for a year.
            expect(deriveBackoff([held("06:05"), { ...saved, finishedAt: "2027-08-10T05:35:00.000Z" }], now)).toMatchObject(blocked);
            // A full disk is another matter: that one is still full.
            expect(deriveBackoff([{ ...held("04:05"), reason: "disk-low", error: "short" }, saved], now)).toMatchObject({ lastError: "not enough free disk space: short" });
        });
    });

    /** What a run says of a source that has shrunk. */
    const SMALLER_2_6_2 = "this snapshot has 3 files where an earlier one had 9 - no old ones are deleted until you accept that with `backupkit prune web --force`";
    const SMALLER = `${SMALLER_2_6_2}; do that if you deleted a lot or added to "exclude" since, and if not, look at the source first: a folder or a disk may be missing there`;

    // Another machine had made this window's backup. `prune` refused, and `status` said nothing.
    it("a shrink that nobody has accepted is said after a later backup too", () => {
        const skip = makeReport({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt: "2026-08-11T12:00:00.000Z" });
        const small = makeReport({ status: "warning", error: SMALLER, contentCollapse: { previousFiles: 9, files: 3 } });
        expect(deriveBackoff([skip, small]).lastWarning).toBe(SMALLER);
        expect(deriveBackoff([skip, { ...small, error: null, collapseAccepted: true }]).lastWarning).toBeNull();
    });

    // `status` showed the word "warning", and nothing said which file is in no backup.
    it.each<[Partial<TargetRunReport>, string | null]>([
        [{ skippedFiles: ["/a", "/b"] }, "NOT complete - missing /a and 1 more"],
        [{ skippedFiles: ["/a"], error: "retention failed: EIO" }, "NOT complete - missing /a; retention failed: EIO"],
        [{ skippedFiles: ["/a"], error: SMALLER, contentCollapse: { previousFiles: 9, files: 3 } }, SMALLER],
        [{ error: "there were no files in the source" }, "there were no files in the source"],
        // 2.5.0 did not say it, and neither did a run that was killed.
        [{ contentCollapse: { previousFiles: 9, files: 3 } }, SMALLER],
        // The report of 2.6.2 had the first half only: neither half is said twice.
        [{ error: SMALLER_2_6_2, contentCollapse: { previousFiles: 9, files: 3 } }, SMALLER],
        [{ contentCollapse: { previousFiles: 9, files: null } }, "could not measure this run's file count - retention skipped"],
        [{}, null],
        [{ status: "success" }, null],
        [{ status: "success", error: "nothing to mention" }, null],
        [{ mergedNames: 2, error: "retention failed: EIO" }, "NOT complete - missing 2 files or folders whose names differ from another one only in upper and lower case or in how an accent is written; retention failed: EIO"],
    ])("the last backup says what is wrong with it: %j", (over, expected) => {
        const window = makeReport({ status: "skipped", reason: "window", snapshot: null });
        const older = makeReport({ status: "warning", error: "older" });
        expect(deriveBackoff([window, makeReport({ status: "warning", error: null, ...over }), older]).lastWarning).toBe(expected);
    });

    // The archive was moved, or its disk is another one: `prune` refused, and `status` said nothing until the next backup.
    it("a run that only looked says what it found, once, until somebody accepts it", () => {
        const insertion = { previousNewest: "2026-08-09T000000Z", previousCount: 3, count: 5 };
        const text = "2 older snapshots appeared that this backupkit did not make here";
        const looked = makeReport({ status: "skipped", reason: "window", snapshot: null, historyInsertion: insertion });
        const failed = makeReport({ status: "failed", snapshot: null, historyInsertion: insertion });
        const accepted = { historyAccepted: { newest: "2026-08-09T000000Z", count: 5 } };
        const count = (...reports: TargetRunReport[]): number => (deriveBackoff(reports).lastWarning ?? "").split(text).length - 1;
        expect([count(looked), count(looked, looked), count(failed, looked), count(looked, makeReport({}))]).toEqual([1, 1, 1, 1]);
        expect([count(failed), count({ ...looked, ...accepted }), count({ ...failed, ...accepted }, looked), count(makeReport({}), looked)]).toEqual([0, 0, 0, 0]);
        // The last backup said the same, and something else as well.
        const said = insertionProblem({ target: "web", historyInsertion: insertion }).join("; ");
        expect(deriveBackoff([looked, makeReport({ status: "warning", error: `retention failed: EIO; ${said}` })]).lastWarning).toBe(`retention failed: EIO; ${said}`);
        expect(deriveBackoff([looked, makeReport({ status: "warning", error: "retention failed: EIO" })]).lastWarning).toBe(`retention failed: EIO; ${said}`);
    });

    it("a shrink that the runs since the last backup hand on is said as well, and one of that backup itself not twice", () => {
        const collapse = { previousFiles: 101, files: 21 };
        const handed = makeReport({ status: "skipped", reason: "window", snapshot: null, baselineFiles: 101, openCollapse: collapse });
        const said = collapseProblem({ target: "web", contentCollapse: collapse }).join("; ");
        expect(deriveBackoff([handed, makeReport({})]).lastWarning).toBe(said);
        expect(deriveBackoff([handed, makeReport({ status: "warning", error: said, contentCollapse: collapse })]).lastWarning).toBe(said);
    });

    it("not about a backup that was followed by another one, made from elsewhere", () => {
        const warning = makeReport({ status: "warning", skippedFiles: ["/a"], startedAt: "2026-08-10T12:00:00.600Z" });
        const window = (lastSuccessAt: string) => makeReport({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt });
        expect(deriveBackoff([window("2026-08-10T12:00:00.000Z"), warning]).lastWarning).toContain("missing /a");
        // 2.5.0 called it a success, and `prune` refused with this for a reason that `status` did not have.
        const shrunk = makeReport({ status: "success", error: null, contentCollapse: { previousFiles: 100, files: 9 } });
        expect(deriveBackoff([shrunk]).lastWarning).toContain("this snapshot has 9 files where an earlier one had 100");
        expect(deriveBackoff([{ ...shrunk, collapseAccepted: true }]).lastWarning).toBeNull();
        expect(deriveBackoff([window("2026-08-10T14:00:00.000Z"), warning]).lastWarning).toBeNull();
    });

    // The reply to the final rename was lost: the run "failed" and its snapshot,
    // named for the second it started, is there.
    it("the failed run's own snapshot settles it, to the second", () => {
        const later = makeReport({ status: "skipped", reason: "disk-low", error: "full", lastSuccessAt: "2026-08-10T12:00:00.000Z", startedAt: "2026-08-10T14:00:00.000Z", finishedAt: "2026-08-10T14:00:00.000Z" });
        const derived = deriveBackoff([later, failed]);
        expect(derived.consecutiveFailures).toBe(0);
        expect(derived.lastError).toBe("not enough free disk space: full");
    });

    it("a backup made before the failure settles nothing", () => {
        const derived = deriveBackoff([{ ...failed, lastSuccessAt: "2026-08-10T11:59:59.000Z" }]);
        expect(derived).toMatchObject({ consecutiveFailures: 1, lastError: "lost the connection" });
    });

    it("the scan still reaches the last completed run behind a settled failure", () => {
        const skip = makeReport({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt: null });
        const derived = deriveBackoff([skip, failed, makeReport({ snapshot: "2026-08-09T000000Z", startedAt: "2026-08-09T00:00:00.000Z" })]);
        expect(derived).toMatchObject({ ...settled, lastResult: "skipped" });
        expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-09T00:00:00.000Z");
    });
});

describe("latestBackup", () => {
    const now = new Date("2026-08-10T12:00:00Z");
    const old = new Date("2026-08-01T00:00:00Z");
    const recent = new Date("2026-08-10T00:00:00Z");
    const ahead = new Date("2029-01-01T00:00:00Z");
    const further = new Date("2030-01-01T00:00:00Z");

    it.each([
        ["nothing and nothing", null, null, null],
        ["one of them", null, old, old],
        ["the later", old, recent, recent],
        ["the real one", ahead, old, old],
        ["the later of two wrong ones", ahead, further, further],
    ])("%s, in either order", (_label, a, b, expected) => {
        expect(latestBackup(a, b, now)).toEqual(expected);
        expect(latestBackup(b, a, now)).toEqual(expected);
    });
});

describe("deriveBackoff - a long run of failures forgets nothing", () => {
    // A daemon stamps its reports from memory, and does not know about a backup
    // someone made by hand next to it. For a mirror this date decides due-ness.
    it("a newer completed run beats an older date carried by a report written after it", () => {
        const stale = makeReport({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt: "2026-07-01T00:00:00.000Z" });
        const manual = makeReport({ status: "success", startedAt: "2026-07-02T00:00:00.000Z" });
        expect(deriveBackoff([stale, manual]).lastSuccessAt?.toISOString()).toBe("2026-07-02T00:00:00.000Z");
    });

    // 50 reports are kept. A target failing hourly rotates its last SUCCESS
    // away in two days, after which "when was the last good backup?" - the
    // one thing worth knowing about it - read "never".
    it("takes the last success from the failed reports once the success report has rotated away", () => {
        const carried = makeReport({ status: "failed", snapshot: null, lastSuccessAt: "2026-07-01T00:00:00.000Z" });
        const derived = deriveBackoff([carried, carried, carried]);
        expect(derived.lastSuccessAt?.toISOString()).toBe("2026-07-01T00:00:00.000Z");
        expect(derived.consecutiveFailures).toBe(3);
    });

    it("older reports without the field, a null and garbage all fall back to the success report", () => {
        const success = makeReport({ startedAt: "2026-08-01T00:00:00.000Z" });
        for (const lastSuccessAt of [undefined, null, "not a date"]) {
            const derived = deriveBackoff([makeReport({ status: "failed", lastSuccessAt }), success]);
            expect(derived.lastSuccessAt?.toISOString()).toBe("2026-08-01T00:00:00.000Z");
        }
    });

    it("a newer blocking skip does not cost the failures behind it their backoff anchor", () => {
        const derived = deriveBackoff([
            makeReport({ status: "skipped", reason: "lock-held", error: "held", finishedAt: "2026-08-10T13:00:00.000Z" }),
            seq("failed", "2026-08-10T12:00:00.000Z"),
            seq("failed", "2026-08-10T11:00:00.000Z"),
        ]);
        expect(derived.lastFailedAt?.toISOString()).toBe("2026-08-10T12:00:00.000Z");
        expect(derived.lastError).toBe("held");
        expect(derived.lastErrorAt?.toISOString()).toBe("2026-08-10T13:00:00.000Z");
    });
});

describe("ofMode", () => {
    const attempts = [{ exitCode: 12, class: "transient" as const, durationMs: 5, stderrTail: "" }];
    /** A run in a mode, as this version records it: a name for the test, whether it was a backup, and whether it wrote. */
    const run = (runId: string, mode: "snapshot" | "mirror", kind: "backup" | "cut off" | "refused"): TargetRunReport =>
        makeReport({ runId, mode, status: kind === "backup" ? "success" : "failed", snapshot: mode === "snapshot" && kind !== "refused" ? "2026-08-01T000000Z" : null, attempts: kind === "refused" ? [] : attempts });

    it.each([
        ["nothing older than what the other mode wrote", [run("c", "snapshot", "refused"), run("b", "mirror", "backup"), run("a", "snapshot", "backup")], "snapshot", ["c"]],
        ["a run of the other mode that was cut off counts as well", [run("b", "mirror", "cut off"), run("a", "snapshot", "backup")], "snapshot", []],
        ["one that was refused changed nothing", [run("c", "mirror", "refused"), run("b", "snapshot", "backup"), run("a", "snapshot", "refused")], "snapshot", ["b", "a"]],
        ["the failures of the other mode go with it", [run("c", "snapshot", "refused"), run("b", "snapshot", "cut off"), run("a", "mirror", "backup")], "mirror", []],
        ["nothing of the other mode, nothing changes", [run("b", "mirror", "refused"), run("a", "mirror", "backup")], "mirror", ["b", "a"]],
    ] as const)("%s", (_name, reports, mode, kept) => {
        expect(ofMode(reports, mode).map((report) => report.runId)).toEqual(kept);
    });

    it("of 2.5.0 a snapshot has a name, a finished mirror has none, and of a failed run nobody knows", () => {
        const old = [
            makeReport({ runId: "c", status: "failed", snapshot: null, attempts: [] }),
            makeReport({ runId: "b", snapshot: null }),
            makeReport({ runId: "a", status: "failed", snapshot: "2026-08-01T000000Z", attempts: [] }),
        ];
        expect(ofMode(old, "mirror").map((report) => report.runId)).toEqual(["c", "b"]);
        expect(ofMode(old, "snapshot").map((report) => report.runId)).toEqual(["c"]);
    });
});

describe("lastWroteMirror", () => {
    const attempts = [{ exitCode: 12, class: "transient" as const, durationMs: 5, stderrTail: "" }];
    const snapshot = "2026-08-01T000000Z";

    it.each([
        { name: "no run at all", reports: [], mirror: "no" as const },
        { name: "a mirror that finished", reports: [{ snapshot: null }], mirror: "whole" as const },
        { name: "a mirror that was cut off", reports: [{ status: "failed" as const, snapshot: null, attempts }], mirror: "part" as const },
        { name: "a mirror that was refused, after snapshots", reports: [{ status: "failed" as const, snapshot: null, attempts: [] }, { snapshot }], mirror: "no" as const },
        { name: "a snapshot that was cut off", reports: [{ status: "failed" as const, snapshot, attempts }, { snapshot: null }], mirror: "no" as const },
        { name: "a whole mirror, before one that was refused", reports: [{ status: "failed" as const, snapshot: null, attempts: [], lastSuccessAt: "2026-08-01T00:00:00.000Z" }, { snapshot: null }], mirror: "whole" as const },
        { name: "a mirror after snapshots", reports: [{ snapshot: null }, { snapshot }], mirror: "whole" as const },
        { name: "nothing but failures since a mirror", reports: [{ status: "failed" as const, snapshot: null, attempts: [], lastSuccessAt: "2026-08-01T00:00:00.000Z" }], mirror: "part" as const },
        { name: "nothing but failures of one that never was made", reports: [{ status: "failed" as const, snapshot: null, attempts: [], lastSuccessAt: null }], mirror: "no" as const },
        { name: "a skip", reports: [{ status: "skipped" as const, reason: "window" as const, snapshot: null, attempts: [] }], mirror: "no" as const },
    ])("$name: $mirror", ({ reports, mirror }) => {
        expect(lastWroteMirror(reports.map((report) => makeReport(report)))).toBe(mirror);
    });

    it("a report without attempts, as somebody else may have written it, is no reason to stop", () => {
        const { attempts: _none, ...report } = makeReport({ status: "failed" });
        expect(lastWroteMirror([report as TargetRunReport])).toBe("no");
    });
});

describe("snapshotCaveat", () => {
    it.each([
        [{}, null],
        [{ skippedFiles: ["/a"] }, "NOT complete - missing /a"],
        [{ skippedFiles: ["/a", "/b", "/c"] }, "NOT complete - missing /a and 2 more"],
        [{ contentCollapse: { previousFiles: 40_000, files: 3 } }, "possibly NOT complete - it has 3 files, an earlier one had 40000"],
        [{ contentCollapse: { previousFiles: 40_000, files: null } }, "possibly NOT complete - it has an unknown number of files, an earlier one had 40000"],
        [{ stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 } }, "EMPTY - there were no files in the source, or `exclude` leaves them all out"],
        [{ stats: { filesTransferred: 1, bytesTransferred: 1, totalFiles: 2, deltaBytes: 1 } }, null],
        // The collapse is the bigger news of the two.
        [{ contentCollapse: { previousFiles: 9, files: 1 }, skippedFiles: ["/a"] }, "possibly NOT complete - it has 1 files, an earlier one had 9"],
        [{ skippedFiles: ["/a", "/b"], skippedCount: 3000 }, "NOT complete - missing /a and 2999 more"],
        [{ mergedNames: 1 }, "NOT complete - missing 1 file or folders whose names differ from another one only in upper and lower case or in how an accent is written"],
        // A mirror is not a snapshot that misses something: its older copy is still there.
        [{ snapshot: null, skippedFiles: ["/a"] }, "NOT up to date - could not copy /a"],
        [{ skippedFiles: ["/a"], mergedNames: 2 }, "NOT complete - missing /a and 2 more"],
        [{ skippedFiles: ["/a\x1b[31m"] }, "NOT complete - missing /a[31m"],
    ])("%j -> %s", (over, expected) => {
        expect(snapshotCaveat(makeReport(over as Partial<TargetRunReport>))).toBe(expected);
    });
});

describe("files and folders, which rsync counts together", () => {
    /** The stats of a source with so many files and folders, the source folder among them. */
    const stats = (files: number, folders: number) => ({ filesTransferred: 0, bytesTransferred: 0, totalFiles: files + folders, folders, deltaBytes: 0 });

    it("hasNoFiles and countFiles: folders are no files, where somebody counted them apart", () => {
        expect([stats(0, 1), stats(0, 6), stats(1, 6), { totalFiles: 6 }, { totalFiles: 1 }, { totalFiles: 0 }].map(hasNoFiles)).toEqual([true, true, false, false, true, true]);
        expect([stats(5, 6), { totalFiles: 11 }].map(countFiles)).toEqual([5, 11]);
    });

    it("savedStats: what could not be copied is in neither count", () => {
        const missing = { skippedFiles: ["/a", "/b"] };
        expect(savedStats(stats(10, 4), missing)).toEqual({ ...stats(8, 4) });
        expect(savedStats(stats(10, 4), { ...missing, stored: 9, storedFiles: 6 })).toEqual(stats(6, 3));
        // `storedFiles` is at most that many, so it can be more than there is in all.
        expect(savedStats(stats(10, 4), { ...missing, stored: 3, storedFiles: 5 })).toMatchObject({ totalFiles: 3, folders: 0 });
        // Nobody counted the folders: then neither does this.
        expect(savedStats({ ...stats(10, 4), folders: undefined }, { ...missing, stored: 9, storedFiles: 6 }).folders).toBeUndefined();
    });

    it("both counts are handed on by the runs that failed since, and by a shrink", () => {
        const failed = makeReport({ status: "failed", stats: null, baselineFiles: 11, baselineFolders: 6 });
        expect(newestStats([failed])).toMatchObject({ totalFiles: 11, folders: 6 });
        const small = makeReport({ status: "warning", archive: "/a", stats: stats(1, 6), contentCollapse: { previousFiles: 5, previousFolders: 6, files: 1 } });
        expect(newestStats([small])).toMatchObject({ totalFiles: 11, folders: 6 });
        // From before that: a count with the folders in it.
        expect(newestStats([{ ...small, contentCollapse: { previousFiles: 11, files: 4 } }])).toMatchObject({ totalFiles: 11, folders: undefined });
    });
});

describe("newestStats - the content-collapse baseline", () => {
    // 10 files, 4 of them unreadable: a run that went on with an unfinished one
    // left those out from the start, and they were subtracted a second time.
    it("goes by what the run says is in the snapshot, and only without that by the count of the source", () => {
        const of = (over: Partial<TargetRunReport>) =>
            newestStats([makeReport({ status: "warning", skippedFiles: ["/a", "/b", "/c", "/d"], stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 7, deltaBytes: 0 }, ...over })])?.totalFiles;
        expect(of({ stored: 7 })).toBe(7);
        expect(of({})).toBe(3);
        // A mirror is compared with its source.
        expect(of({ stored: 5, snapshot: null })).toBe(7);
    });

    // A verify-failed run saved nothing but does carry stats. Trusting them
    // made a collapsed source its own baseline, and the next run pruned the
    // last good snapshot.
    it.each(["failed", "aborted", "skipped"] as const)("never takes a %s run as the baseline", (status) => {
        const collapsed = makeReport({ status, stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 2, deltaBytes: 0 } });
        expect(newestStats([collapsed])).toBeNull();
        expect(newestStats([collapsed, makeReport()])?.totalFiles).toBe(120_433);
    });

    /** A report that completed a transfer with `totalFiles` files. */
    function withFiles(totalFiles: number, overrides: Partial<TargetRunReport> = {}): TargetRunReport {
        return makeReport({
            stats: { filesTransferred: 1, bytesTransferred: 1, totalFiles, deltaBytes: 1 },
            ...overrides,
        });
    }

    it("never takes a run that TRIPPED the wire as the baseline (the wire must not disarm itself)", () => {
        // Reports are newest first. The newest one is the collapsed run: it
        // persists its own tiny stats, so taking "the newest report with any
        // stats" made the next run compare 0 against 0, see no collapse, and
        // prune the real history away one interval later.
        const stats = newestStats([
            withFiles(0, { contentCollapse: { previousFiles: 120_433, files: 0 } }),
            withFiles(120_433),
        ]);

        expect(stats?.totalFiles).toBe(120_433);
    });

    it("skips EVERY consecutive collapsed run, so a sustained collapse never becomes normal", () => {
        const stats = newestStats([
            withFiles(0, { contentCollapse: { previousFiles: 120_433, files: 0 } }),
            withFiles(0, { contentCollapse: { previousFiles: 120_433, files: 0 } }),
            withFiles(3, { contentCollapse: { previousFiles: 120_433, files: 3 } }),
            withFiles(120_433),
        ]);

        expect(stats?.totalFiles).toBe(120_433);
    });

    it("also skips a run whose file count could not be measured at all", () => {
        const stats = newestStats([
            withFiles(0, { contentCollapse: { previousFiles: 120_433, files: null } }),
            withFiles(120_433),
        ]);

        expect(stats?.totalFiles).toBe(120_433);
    });

    // Fifty failures in a row fill every report that is kept. The mirror run
    // after them had nothing to compare an unmounted disk with.
    it("is handed on by runs that saved nothing, so rotation cannot lose it", () => {
        let kept = [withFiles(120_433)];
        for (let run = 0; run < 60; run += 1) {
            const failed = makeReport({ status: "failed", stats: null, baselineFiles: newestStats(kept)?.totalFiles });
            kept = [failed, ...kept].slice(0, 50);
        }
        expect(kept.some((report) => report.status !== "failed")).toBe(false);
        expect(newestStats(kept)?.totalFiles).toBe(120_433);
    });

    it("a run that was refused for a collapse hands on what it was compared with, not what it found", () => {
        const refused = withFiles(1, { status: "failed", contentCollapse: { previousFiles: 120_433, files: 1 }, baselineFiles: 120_433 });
        expect(newestStats([refused, withFiles(5)])?.totalFiles).toBe(120_433);
    });

    it("there is none without a run that found files", () => {
        expect(newestStats([makeReport({ status: "failed", stats: null })])).toBeNull();
        expect(newestStats([])).toBeNull();
    });

    // Once the last good report was gone, retention resumed. On an hourly
    // schedule that is two days, and the good snapshots went without a word.
    it("outlives the last good report: a shrunken run hands on what it was compared with", () => {
        const small = withFiles(3, { archive: "/a", contentCollapse: { previousFiles: 120_433, files: 3 } });
        expect(newestStats(Array.from({ length: 50 }, () => small))?.totalFiles).toBe(120_433);
        expect(newestStats([makeReport({ status: "failed", stats: null }), small])?.totalFiles).toBe(120_433);
    });

    // What 2.5.0 compared with can be too high.
    it("a shrunken run of 2.5.0 hands nothing on", () => {
        const small = withFiles(3, { contentCollapse: { previousFiles: 120_433, files: 3 } });
        expect(newestStats([small, withFiles(9)])?.totalFiles).toBe(9);
        expect(newestStats([small, small])).toBeNull();
    });

    // A source of files that nobody may read any more lists as many as ever.
    it("of a snapshot it is what was saved, of a mirror what was found", () => {
        const missing = { skippedFiles: ["/a", "/b"], skippedCount: 40, mergedNames: 5 };
        expect(newestStats([withFiles(100, missing)])?.totalFiles).toBe(55);
        expect(newestStats([withFiles(100, { skippedFiles: ["/a", "/b"] })])?.totalFiles).toBe(98);
        expect(newestStats([withFiles(100, { ...missing, snapshot: null })])?.totalFiles).toBe(100);
    });

    // It is kept apart from the others and never rotates, so after a real
    // shrink it kept retention off for ever.
    it("a report dated ahead stops counting once fifty others are there", () => {
        const now = new Date("2026-08-10T13:00:00Z");
        const ahead = withFiles(120_433, { finishedAt: "2027-08-10T12:00:00.000Z" });
        const shrunk = (count: number) => Array.from({ length: count }, () => withFiles(3, { contentCollapse: { previousFiles: 120_433, files: 3 } }));
        expect(newestStats([...shrunk(49), ahead], now)?.totalFiles).toBe(120_433);
        expect(newestStats([...shrunk(50), ahead], now)).toBeNull();
        const failed = Array.from({ length: 50 }, () => makeReport({ status: "failed", stats: null }));
        expect(newestStats([...failed.slice(1), ahead], now)?.totalFiles).toBe(120_433);
        expect(newestStats([...failed, ahead], now)).toBeNull();
    });

    // `backupkit prune`, which the message about it asks for, changed nothing: the
    // same error came back on 50 runs, 350 days on a weekly schedule.
    describe("a shrink that a person has accepted", () => {
        let stateDir = "";

        beforeEach(async () => {
            stateDir = await mkdtemp(join(tmpdir(), "backupkit-reports-"));
        });

        afterEach(async () => {
            await rm(stateDir, { recursive: true, force: true });
        });

        /** Accept what `reports` have, and read what was written for it. */
        async function accept(reports: TargetRunReport[]): Promise<[number | null, TargetRunReport[]]> {
            const files = await acceptShrink(stateDir, reports);
            return [files, await readTargetReports(stateDir, "web", captureLogger().log)];
        }
        const small = withFiles(21, { contentCollapse: { previousFiles: 101, files: 21 } });

        it("when the report of its run is gone, it is counted in the same way: without the folders, or with them", async () => {
            const openCollapse = { previousFiles: 50, previousFolders: 6, files: 5, since: "2026-08-04T120000Z" };
            const failed = makeReport({ status: "failed", stats: null, baselineFiles: 56, baselineFolders: 6, openCollapse });
            const [files, [taken]] = await accept([failed]);
            expect([files, countFiles(newestStats([taken]) as RunStats)]).toEqual([5, 5]);
            const [, [old]] = await accept([{ ...failed, openCollapse: { ...openCollapse, previousFolders: undefined } }]);
            expect(newestStats([old])).toMatchObject({ totalFiles: 5, folders: undefined });
        });

        it("is the baseline from then on, and is handed on", async () => {
            const [files, [accepted]] = await accept([makeReport({ status: "failed", stats: null }), small, withFiles(101)]);
            expect([files, accepted]).toEqual([21, { ...small, collapseAccepted: true }]);
            expect(newestStats([accepted, withFiles(101)])?.totalFiles).toBe(21);
            expect(await acceptShrink(join(stateDir, "nowhere"), [accepted, small])).toBeNull();
        });

        // The runs that failed since that backup hand on the old count.
        it("also takes the place of what the runs since that backup hand on", async () => {
            const at = (day: number, over: Partial<TargetRunReport>): TargetRunReport => ({
                ...withFiles(21), runId: `2026-08-0${day}T000000Z_web`, finishedAt: `2026-08-0${day}T00:00:01.000Z`, ...over,
            });
            const open = { previousFiles: 101, files: 21, since: "2026-08-07T000000Z" };
            const failed = { status: "failed", snapshot: null, stats: null, baselineFiles: 101, openCollapse: open } as const;
            const reports = [at(9, failed), at(8, failed), at(7, { contentCollapse: { previousFiles: 101, files: 21 } }), at(6, { stats: withFiles(101).stats })];
            expect([openCollapse(reports), newestStats(reports)?.totalFiles]).toEqual([open, 101]);
            const [files, written] = await accept(reports);
            expect([files, written.map(({ runId }) => runId)]).toEqual([21, [reports[0].runId, reports[2].runId]]);
            const after = [written[0], reports[1], written[1], reports[3]];
            expect([openCollapse(after), newestStats(after)?.totalFiles]).toEqual([null, 21]);
        });

        // The good one of 101 files, half a disk with 4, and the 41 that are right.
        it("one with far fewer files than what is accepted now stays marked", async () => {
            const day = (at: number, files: number) =>
                withFiles(files, { runId: `2026-08-0${at}T000000Z_web`, finishedAt: `2026-08-0${at}T00:00:01.000Z`, contentCollapse: { previousFiles: 101, files } });
            const [files, read] = await accept([day(9, 41), day(8, 4), day(7, 21), day(6, 20)]);
            expect([files, read.map((report) => report.contentCollapse?.files)]).toEqual([41, [41, 21]]);
        });

        // The disk is full since: 50 runs have failed, and that is all there is.
        it("also when only the failed runs since then are left, which hand it on", async () => {
            const collapse = { previousFiles: 101, files: 21 };
            const failed = (at: number, over: Partial<TargetRunReport>) =>
                makeReport({ runId: `2026-08-0${at}T000000Z_web`, finishedAt: `2026-08-0${at}T00:00:01.000Z`, status: "failed", stats: null, ...over });
            const reports = [failed(9, {}), failed(8, { baselineFiles: 101, openCollapse: collapse }), failed(7, { baselineFiles: 101, openCollapse: collapse })];
            expect(openCollapse(reports)).toEqual(collapse);
            const [files, read] = await accept(reports);
            expect([files, read]).toEqual([21, [{ ...reports[1], baselineFiles: 21, openCollapse: undefined }].map((report) => JSON.parse(JSON.stringify(report)))]);
            const after = [reports[0], read[0], reports[2]];
            expect([openCollapse(after), newestStats(after)?.totalFiles]).toEqual([null, 21]);
        });

        it("what the runs since the last backup hand on has the last word on it, and else that backup", () => {
            const collapse = { previousFiles: 101, files: 21 };
            const failed = makeReport({ status: "failed", stats: null, baselineFiles: 101, openCollapse: collapse });
            expect(openCollapse([small])).toEqual({ ...collapse, since: small.snapshot });
            expect(openCollapse([failed, small])).toEqual(collapse);
            // It shrank at the place that this archive was moved from, and was moved back.
            expect(openCollapse([makeReport({ status: "failed", stats: null }), failed, withFiles(101)])).toEqual(collapse);
            // It ended while the backup that found the shrink was still going on.
            expect(openCollapse([{ ...failed, openCollapse: undefined }, small])).toEqual({ ...collapse, since: small.snapshot });
            expect(openCollapse([withFiles(101), failed, small])).toBeNull();
            // The runs before it said the same.
            expect(openCollapse([{ ...small, contentCollapse: { ...collapse, since: "2026-08-01T000000Z" } }])).toEqual({ ...collapse, since: "2026-08-01T000000Z" });
            // Version 2.5.0 did not say so, and the ones before the last were listed as if nothing were wrong with them.
            const on = (day: string, since?: string): TargetRunReport =>
                ({ ...small, snapshot: `2026-08-${day}T000000Z`, contentCollapse: { ...collapse, ...(since === undefined ? {} : { since }) } });
            expect(openCollapse([on("09"), on("08"), on("07"), withFiles(101), on("05")])?.since).toBe("2026-08-07T000000Z");
            expect(openCollapse([on("09", "2026-08-03T000000Z"), on("08")])?.since).toBe("2026-08-03T000000Z");
            expect(openCollapse([on("09"), on("08", "2026-08-02T000000Z")])?.since).toBe("2026-08-02T000000Z");
            expect(openCollapse([{ ...small, collapseAccepted: true }])).toBeNull();
            expect(openCollapse([makeReport({ status: "failed", stats: null })])).toBeNull();
            expect(openCollapse([])).toBeNull();
        });

        it("also when no report is left of the time before it", async () => {
            const [files, read] = await accept([small]);
            expect([files, read[0]?.collapseAccepted]).toEqual([21, true]);
        });

        // `status` said "retention skipped" until the next run, and `list` that the
        // snapshot is possibly not complete for as long as its report was there.
        it("nothing goes on saying that retention is off, or that the snapshot may not be complete", async () => {
            const collapse = { contentCollapse: { previousFiles: 101, files: 21 } };
            const both = collapseProblem({ target: "web", ...collapse });
            // What 2.6.2 wrote is taken back as well.
            const [said] = both;
            expect(both).toEqual([
                "this snapshot has 21 files where an earlier one had 101 - no old ones are deleted until you accept that with `backupkit prune web --force`",
                'do that if you deleted a lot or added to "exclude" since, and if not, look at the source first: a folder or a disk may be missing there',
            ]);
            const day = (at: number, over: Partial<TargetRunReport>) =>
                makeReport({ runId: `2026-08-0${at}T000000Z_web`, snapshot: `2026-08-0${at}T000000Z`, finishedAt: `2026-08-0${at}T00:00:01.000Z`, status: "warning", ...over });
            const [, read] = await accept([
                day(9, { ...collapse, stats: small.stats, error: `could not delete 1; ${both.join("; ")}; and more` }),
                day(8, { status: "failed", ...collapse, error: said }),
                day(7, { ...collapse, error: said }),
                day(6, {}),
                day(5, { ...collapse, error: said }),
            ]);
            // Only what was changed is written: not the failed one, nor what is before a run that was whole.
            expect(read.map(({ snapshot, error, collapseAccepted }) => [snapshot?.slice(8, 10), error, collapseAccepted])).toEqual([
                ["09", "could not delete 1; and more", true], ["07", null, true],
            ]);
            expect(read.map(snapshotCaveat)).toEqual([null, null]);
            expect(deriveBackoff(read).lastWarning).toBe("could not delete 1; and more");
            expect(deriveBackoff(read.slice(1)).lastWarning).toBeNull();
            // Files that are missing are said again, now that nothing else is.
            expect(deriveBackoff([{ ...read[1], skippedFiles: ["/a"] }]).lastWarning).toBe("NOT complete - missing /a");
        });

        it.each<[string, TargetRunReport[]]>([
            ["no backup", [makeReport({ status: "failed", contentCollapse: { previousFiles: 101, files: 21 } })]],
            ["a last backup without one", [withFiles(101), small]],
            ["a source whose files nobody could count", [withFiles(0, { contentCollapse: { previousFiles: 101, files: null } }), withFiles(101)]],
        ])("there is none with %s", async (_what, reports) => {
            expect(await accept(reports)).toEqual([null, []]);
        });
    });

    // Version 2.5.0 kept the names of 100 files that it could not copy, and no
    // count. Of 1000 files with 600 unreadable it said 900, so the first run after
    // the upgrade was a collapse, and retention was off for 50 runs.
    it("of 2.5.0, one with a hundred skipped files is no baseline: there can have been any number", () => {
        const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `/${index}`);
        const older = withFiles(400);
        expect(newestStats([withFiles(1000, { skippedFiles: names(100) }), older])?.totalFiles).toBe(400);
        expect(newestStats([withFiles(1000, { skippedFiles: names(99) }), older])?.totalFiles).toBe(901);
        expect(newestStats([withFiles(1000, { skippedFiles: names(100), skippedCount: 600 }), older])?.totalFiles).toBe(400);
        expect(newestStats([withFiles(1000, { skippedFiles: names(100), archive: "/disk/a" }), older])?.totalFiles).toBe(900);
    });

    it("ignores reports that completed no transfer, and takes the newest trusted one", () => {
        const stats = newestStats([
            makeReport({ status: "failed", stats: null }),
            withFiles(120_433),
            withFiles(99),
        ]);

        expect(stats?.totalFiles).toBe(120_433);
    });
});
