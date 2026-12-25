/**
 * State-machine tests for the per-target pipeline against a fake store and
 * fake transfer/estimate functions: dedup skip, force, disk guard, clock
 * skew, promote, warning-promote, verify, retention, abort, and lock-release
 * paths.
 */

import { describe, expect, it, vi } from "vitest";

import { LockHeldError, SnapshotStoreError, SshError, TransferError } from "../../shared/errors.js";
import type { dryRunStats, RsyncStats, runTransfer } from "../../rsync/rsync.js";
import type { TransferResult } from "../../rsync/rsync.js";
import { sortArchive } from "../internal/contents.js";
import { runTarget, type TargetRunnerDeps, type TargetRunOptions } from "../internal/target-runner.js";
import type { TargetRunReport } from "../types.js";
import { allGood, captureLogger, FakeStore, makeExecResult, makeReport, makeStats, makeTarget, makeTransferResult } from "./fakes.js";

/** Fixed run instant: snapshot name "2026-08-10T120000Z". */
const NOW = new Date("2026-08-10T12:00:00.000Z");

/** The snapshot name every run in this suite creates. */
const SNAP = "2026-08-10T120000Z";

/** A fake transfer resolving with `outcome` (or throwing it), recording its params and feeding the attempt log. */
function fakeTransfer(outcome: TransferResult | Error, seen: unknown[] = []): typeof runTransfer {
    return async (params) => {
        seen.push(params);
        if (outcome instanceof Error) {
            params.attemptLog?.push({ exitCode: 12, class: "transient", durationMs: 1, stderrTail: "" });
            throw outcome;
        }
        for (const attempt of outcome.attempts) {
            params.attemptLog?.push(attempt);
        }
        return outcome;
    };
}

/** A fake estimator returning fixed stats, counting its invocations. */
function fakeEstimate(delta: number, counter = { calls: 0 }, filesTransferred?: number): typeof dryRunStats {
    return async () => {
        counter.calls += 1;
        return makeStats({
            totalTransferredSize: delta,
            ...(filesTransferred === undefined ? {} : { filesTransferred }),
        });
    };
}

/** Full runner deps over a fake store with quiet defaults. */
function makeDeps(store: FakeStore, overrides: Partial<TargetRunnerDeps> = {}): TargetRunnerDeps {
    return {
        store,
        log: captureLogger().log,
        now: () => NOW,
        rsyncBin: "/fake/rsync",
        sshTokens: [],
        env: undefined,
        transfer: fakeTransfer(makeTransferResult()),
        estimate: fakeEstimate(1000),
        execFn: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }),
        diskLowTargets: new Set(),
        previousStats: async () => null,
        previousHistory: async () => null,
        ours: async (names) => names, byName: async () => [],
        sort: allGood,
        removeEmpty: (name) => store.removeEmpty(name),
        lastSuccessAt: async () => null,
        saved: async () => undefined,
        beingRestored: async () => null,
        folder: async () => null,
        knownFolders: async () => [],
        outdated: async () => false,
        startedOver: async () => false,
        ...overrides,
    };
}

describe("runTarget pipeline", () => {
    it("first run: claims, transfers with no link-dest, promotes, reports success", async () => {
        const store = new FakeStore();
        const seen: { spec: { linkDestBase: string | null; dst: { path: string } } }[] = [];
        const deps = makeDeps(store, { transfer: fakeTransfer(makeTransferResult(), seen) });
        const report = await runTarget(makeTarget(), deps);
        expect(report.status).toBe("success");
        expect(report.snapshot).toBe(SNAP);
        expect(report.runId).toBe(`${SNAP}_web`);
        expect(report.reason).toBeNull();
        expect(report.error).toBeNull();
        expect(seen[0].spec.linkDestBase).toBeNull();
        // The partial sits DIRECTLY in the destination: no target-name level.
        expect(seen[0].spec.dst.path).toBe(`/data/archive/${SNAP}.partial`);
        expect(store.calls).toContain(`claimPartial:${SNAP}`);
        expect(store.calls).toContain(`promote:${SNAP}`);
        expect(store.names).toContain(SNAP);
        expect(store.locked).toBe(false);
    });

    it("announces the run once the guards have passed, naming the snapshot it is filling", async () => {
        const { log, lines } = captureLogger();
        const report = await runTarget(makeTarget(), makeDeps(new FakeStore(), { log }));
        expect(report.status).toBe("success");
        expect(lines.some((line) => line.includes(`backing up /data/src -> snapshot ${SNAP}`))).toBe(true);
        expect(lines.some((line) => line.includes(`backup finished`) && line.includes(`saved as snapshot ${SNAP}`))).toBe(
            true,
        );
    });

    it("the finish line is green for a whole backup and yellow, naming the gap, for one that is not", async () => {
        const run = async (overrides: Partial<TargetRunnerDeps>): Promise<string> => {
            const { log, lines } = captureLogger();
            await runTarget(makeTarget(), makeDeps(new FakeStore(), { log, ...overrides }));
            return lines.find((line) => line.includes("backup finished")) ?? "";
        };
        const whole = await run({});
        expect(whole).toContain("INFO");
        expect(whole).not.toContain("NOT complete");

        const missing = await run({
            transfer: fakeTransfer(makeTransferResult({ status: "warning", skippedFiles: ["/s/a", "/s/b"] })),
        });
        expect(missing).toContain("WARN");
        expect(missing).toContain("it is NOT complete");
        expect(missing).toContain("missing /s/a and 1 more");

        // Every file is there, but not every owner, for example: the reason is in the line before.
        const noted = await run({ transfer: fakeTransfer(makeTransferResult({ status: "warning" })) });
        expect(noted).toContain("WARN");
        expect(noted).toContain(`saved as snapshot ${SNAP}, but see the warning above`);

        const collapsed = await run({
            previousStats: async () => ({ filesTransferred: 5, bytesTransferred: 500, totalFiles: 1000, deltaBytes: 500 }),
            transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 3 }) })),
        });
        expect(collapsed).toContain("WARN");
        expect(collapsed).toContain("it is possibly NOT complete - it has 3 files, an earlier one had 1000");
    });

    it("hands the transfer the state of its staging directory and a way to empty it", async () => {
        for (const resumed of [false, true]) {
            const store = new FakeStore();
            store.partials = resumed ? ["2026-08-09T120000Z.partial"] : [];
            const seen: { staging?: { resumed: boolean; discard: () => Promise<void> } }[] = [];
            const { log, lines } = captureLogger();
            await runTarget(makeTarget(), makeDeps(store, { log, transfer: fakeTransfer(makeTransferResult(), seen) }));
            expect(seen[0].staging?.resumed).toBe(resumed);
            await seen[0].staging?.discard();
            expect(store.calls).toContain(`discardPartial:${SNAP}`);
            expect(lines.some((line) => line.includes("(resuming the unfinished run)"))).toBe(resumed);
        }
    });

    it("says how many snapshots it pruned on ONE line, with the names only as a field", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const { log, lines } = captureLogger();
        await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store, { log }));
        const pruned = lines.filter((line) => line.includes("pruned"));
        expect(pruned).toHaveLength(1);
        expect(pruned[0]).toContain("pruned 2 old snapshots");
        expect(pruned[0]).toContain("2026-08-01T000000Z, 2026-08-02T000000Z");
    });

    it("does not announce a backup it is not making (window skip)", async () => {
        const store = new FakeStore();
        store.names = [SNAP];
        const { log, lines } = captureLogger();
        await runTarget(makeTarget(), makeDeps(store, { log }));
        expect(lines.some((line) => line.includes("backing up"))).toBe(false);
    });

    it("passes the newest complete snapshot as the link-dest base", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-08T000000Z", "2026-08-09T000000Z"];
        const seen: { spec: { linkDestBase: string | null } }[] = [];
        const report = await runTarget(makeTarget(), makeDeps(store, { transfer: fakeTransfer(makeTransferResult(), seen) }));
        expect(report.status).toBe("success");
        expect(seen[0].spec.linkDestBase).toBe("2026-08-09T000000Z");
    });

    it("skips when a complete snapshot already sits in the current window", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-10T031500Z"];
        const seen: unknown[] = [];
        const counted = async () => ({ newest: "2026-08-10T031500Z", count: 1 });
        const report = await runTarget(makeTarget(), makeDeps(store, { previousHistory: counted, transfer: fakeTransfer(makeTransferResult(), seen) }));
        expect(report.status).toBe("skipped");
        expect(report.reason).toBe("window");
        expect(report.snapshot).toBeNull();
        expect(seen).toHaveLength(0);
        expect(store.calls.some((call) => call.startsWith("promote"))).toBe(false);
    });

    // The snapshots of a target whose `destination` was copied along, made at the same time every day. Or of another
    // machine that backs up the same files.
    describe("the newest snapshot is not known to be of this target", () => {
        /** A run while this window has a snapshot, with what a copy to a new place next to it would have to do. */
        const beside = async (look: Partial<RsyncStats>, over: Partial<TargetRunnerDeps> = {}, options: TargetRunOptions = {}) => {
            const store = new FakeStore();
            store.names = ["2026-08-09T031500Z", "2026-08-10T031500Z"];
            const [saved, asked]: [TargetRunReport[], Parameters<typeof dryRunStats>[0][]] = [[], []];
            const { log, lines } = captureLogger();
            const deps = makeDeps(store, {
                log,
                ours: async (names) => names.filter((name) => name < "2026-08-10"),
                previousHistory: async (_names, { newest = "", strange }) => (strange ? { newest, count: 1 } : null),
                estimate: async (params) => (asked.push(params), makeStats(look)),
                saved: async (early) => void saved.push(early),
                ...over,
            });
            return { report: await runTarget(makeTarget(), deps, options), store, saved, asked, lines };
        };

        it("of the same source: this window has its backup", async () => {
            const { report, store, asked, lines } = await beside({ totalFiles: 10, folders: 2, filesTransferred: 4 });
            expect(report).toMatchObject({ status: "skipped", reason: "window", snapshot: null, lastSuccessAt: "2026-08-10T03:15:00.000Z" });
            expect(store.names).toHaveLength(2);
            expect(lines.join("\n")).toContain("this window's backup is already in the archive - snapshot 2026-08-10T031500Z");
            // Compared with that one, for a folder that is not there, also when there is an unfinished one.
            expect(asked).toMatchObject([{ compare: true, spec: { linkDestBase: "2026-08-10T031500Z", dst: { path: expect.stringMatching(/T\d{6}Z\.partial$/) as string } } }]);
            expect((asked[0].spec.dst as { path: string }).path).not.toContain(SNAP);
        });

        it("of something else: it is backed up, says so, and is on record while the lock is held", async () => {
            const links: (string | null)[] = [];
            const transfer: TargetRunnerDeps["transfer"] = async ({ spec }) => (links.push(spec.linkDestBase), makeTransferResult());
            const { report, saved } = await beside({ totalFiles: 10, folders: 2, filesTransferred: 5 }, { transfer });
            const historyInsertion = { previousNewest: "2026-08-10T031500Z", previousCount: 1, count: 2 };
            expect(report).toMatchObject({ status: "warning", snapshot: SNAP, completeCount: 3, historyInsertion });
            expect(saved).toMatchObject([{ status: "aborted" }, { status: "failed", historyInsertion }, { status: "warning", historyInsertion }]);
            expect(links).toEqual(["2026-08-09T031500Z"]);
        });

        it("a dry run finds out as well", async () => {
            expect((await beside({ filesTransferred: 0 }, {}, { dryRun: true })).report).toMatchObject({ status: "skipped", reason: "window" });
            expect((await beside({ filesTransferred: 10 }, {}, { dryRun: true })).report).toMatchObject({ status: "success", reason: "dry-run" });
        });

        it("a source that cannot be read is no backup, and the last one is that of this target", async () => {
            const { report, store } = await beside({}, { estimate: async () => Promise.reject(new Error("the source is not there")) });
            expect(report).toMatchObject({ status: "failed", error: "the source is not there", lastSuccessAt: "2026-08-09T03:15:00.000Z" });
            expect(store.names).toHaveLength(2);
        });

        it("a failure after that names it once it is known to be a backup of this source", async () => {
            const transfer = async () => Promise.reject(new Error("link down"));
            const last = async (filesTransferred: number) => (await beside({ filesTransferred }, { transfer }, { force: true })).report.lastSuccessAt;
            expect([await last(0), await last(10)]).toEqual(["2026-08-10T03:15:00.000Z", "2026-08-09T03:15:00.000Z"]);
        });

        // Both ran at the same second, and this one said "already backed up", with the date of the other.
        it.each([
            { name: "of the same source", look: { filesTransferred: 0 }, expected: { status: "skipped", reason: "window" } },
            { name: "of something else", look: { filesTransferred: 10 }, expected: { status: "failed", error: expect.stringContaining(`saved snapshot ${SNAP} there at the same moment`) as string } },
        ])("made at the same second: $name", async ({ look, expected }) => {
            const store = new FakeStore();
            store.names = [SNAP];
            const report = await runTarget(makeTarget(), makeDeps(store, { ours: async () => [], estimate: async () => makeStats(look) }), { force: true });
            expect(report).toMatchObject(expected);
        });

        it("one dated in the future is not looked at: that is the clock", async () => {
            const store = new FakeStore();
            store.names = ["2029-01-01T000000Z"];
            const estimate = vi.fn(async () => makeStats());
            const report = await runTarget(makeTarget(), makeDeps(store, { ours: async () => [], estimate }));
            expect(report).toMatchObject({ status: "failed", reason: "clock-skew" });
            expect(estimate).not.toHaveBeenCalled();
        });
    });

    it("the run is on record while the lock is held: one that waited for it has to see whose snapshot that is", async () => {
        const store = new FakeStore();
        const saved: boolean[] = [];
        await runTarget(makeTarget(), makeDeps(store, { saved: async () => void saved.push(store.locked) }));
        expect(saved).toEqual([true, true, true]);
    });

    // The power went off between the last command and the report, and every file was new: the snapshot was a stranger's.
    it("the run is on record before its snapshot gets its name", async () => {
        const store = new FakeStore();
        const saved: [string, string | null, number][] = [];
        await runTarget(makeTarget(), makeDeps(store, { saved: async (early) => void saved.push([early.status, early.error, store.names.length]) }));
        expect(saved.slice(1)).toEqual([["failed", "backupkit stopped while it saved the snapshot", 0], ["success", null, 1]]);
    });

    // The link dropped in the one round trip in which the server gave it its name. With mostly new files it was called foreign from
    // the next run on, with a warning every time, and nothing was pruned until somebody accepted it.
    it.each([
        ["a dropped link says that it may be saved", new SshError("connection lost"), false, "failed", true],
        ["a stop does as well", new Error("stopped"), true, "aborted", true],
        ["one of that name that was there already is not of this run", new SnapshotStoreError("refusing to promote"), false, "failed", undefined],
    ])("while its snapshot gets its name, %s", async (_label, error, stop, status, maybeSaved) => {
        const store = new FakeStore();
        const stopping = new AbortController();
        store.promote = async () => {
            if (stop) {
                stopping.abort();
            }
            throw error;
        };
        const report = await runTarget(makeTarget(), makeDeps(store), { signal: stopping.signal });
        expect([report.status, report.maybeSaved]).toEqual([status, maybeSaved]);
    });

    it("a run that failed before or after that says nothing of the kind", async () => {
        const before = await runTarget(makeTarget(), makeDeps(new FakeStore(), { transfer: async () => { throw new SshError("connection lost"); } }));
        expect(before).toMatchObject({ status: "failed" });
        const after = await runTarget(makeTarget(), makeDeps(new FakeStore()));
        expect(after).toMatchObject({ status: "success" });
        expect([before.maybeSaved, after.maybeSaved]).toEqual([undefined, undefined]);
    });

    // The power went off in the first run, which takes a day, and the disk was not mounted after that.
    it("and before it copies anything, with the folder that it fills", async () => {
        const events: unknown[] = [];
        const transfer: TargetRunnerDeps["transfer"] = async () => (events.push("copy"), makeTransferResult());
        const target = makeTarget({ destination: "/data/archive", dst: { kind: "local", path: "/data/archive" } });
        const folder = async () => ({ id: "5:1 /src", lasting: true });
        const saved = async ({ status, reason, error, folders }: TargetRunReport) => void events.push([status, reason, error, folders]);
        await runTarget(target, makeDeps(new FakeStore(), { transfer, folder, saved }));
        expect(events.slice(0, 2)).toEqual([["aborted", "unfinished", "backupkit was stopped while it copied", ["5:1 /src"]], "copy"]);
    });

    // The disk dropped out in the first run, and the second one filled the system disk and called it a backup.
    describe("an archive that an earlier run began to fill", () => {
        const LOCAL = { destination: "/data/archive", dst: { kind: "local" as const, path: "/data/archive" } };
        const on = (id: string | null, lasting = true) => async () => (id === null ? null : { id, lasting });
        it.each([
            { name: "the same folder", folder: on("5:1 /src"), known: ["5:1 /src"], status: "success" },
            { name: "the same folder, another source", folder: on("5:1 /new"), known: ["5:1 /src"], status: "success" },
            { name: "another folder", folder: on("6:1 /src"), known: ["5:1 /src"], status: "failed" },
            { name: "another folder, on a disk that gives new numbers", folder: on("6:1 /src", false), known: ["5:1 /src"], status: "success" },
            { name: "the bare mount point, on such a disk", folder: on("6:1 /src", false), known: ["5:1 /src", "6:1 /src"], status: "failed" },
            { name: "a disk that does not tell", folder: on(null), known: ["5:1 /src"], status: "success" },
            { name: "nothing on record", folder: on("6:1 /src"), known: [], status: "success" },
        ])("empty now, $name: $status", async ({ folder, known, status }) => {
            const deps = (store: FakeStore) => makeDeps(store, { folder, knownFolders: async () => known });
            const report = await runTarget(makeTarget(LOCAL), deps(new FakeStore()));
            expect(report.status).toBe(status);
            expect(report.folders).toEqual(status === "failed" ? undefined : [(await folder())?.id ?? "?"]);
            if (status === "failed") {
                expect(report.error).toMatch(/^the archive \/data\/archive is EMPTY, but an earlier run had begun to fill it - is its disk mounted\?/);
            }
            // A person who says so, a snapshot that is there, or what the earlier run left of one: then it is the archive.
            expect((await runTarget(makeTarget(LOCAL), deps(new FakeStore()), { override: true })).status).toBe("success");
            const filled = new FakeStore();
            filled.names = ["2026-08-01T000000Z"];
            expect((await runTarget(makeTarget(LOCAL), deps(filled))).status).toBe("success");
            const begun = new FakeStore();
            begun.claimPartial = async () => ({ resumed: true });
            expect((await runTarget(makeTarget(LOCAL), deps(begun))).status).toBe("success");
        });

        it("a server is not asked for its folder, and a dry run puts nothing on record", async () => {
            const folder = vi.fn(on("6:1 /src"));
            const remote = { kind: "remote" as const, remote: { kind: "alias" as const, restrictedShell: false, name: "srv", alias: "srv" }, path: "/d" };
            const pushed = await runTarget(makeTarget({ direction: "push", dst: remote }), makeDeps(new FakeStore(), { folder }));
            expect([pushed.status, pushed.folders]).toEqual(["success", undefined]);
            expect(folder).not.toHaveBeenCalled();
            expect((await runTarget(makeTarget(LOCAL), makeDeps(new FakeStore(), { folder }), { dryRun: true })).folders).toBeUndefined();
        });
    });

    // A second machine with the same files, and between two of its snapshots one of a target with other files: nobody had
    // looked at that one, and retention deleted it without a word.
    it("retention counts and deletes only what is known to be of this target", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
        const seen: unknown[] = [];
        const others = ["2026-08-02T000000Z"];
        const deps = makeDeps(store, {
            previousHistory: async (_names, archive) => (seen.push(archive), { newest: "2026-08-01T000000Z", count: 1, others }),
        });
        const target = makeTarget({ retention: { keepLast: 2 } });
        expect(await runTarget(target, deps)).toMatchObject({ status: "success", completeCount: 3, others, historyInsertion: null });
        expect(store.names).toEqual(["2026-08-02T000000Z", "2026-08-03T000000Z", SNAP]);
        // Nor does a run go on about those that the one before it has named.
        const heard = captureLogger("warn");
        const again = async () => ({ newest: "2026-08-01T000000Z", count: 1, others, appeared });
        let appeared: string[] | undefined;
        for (appeared of [undefined, others]) {
            await runTarget(target, makeDeps(Object.assign(new FakeStore(), { names: ["2026-08-01T000000Z", ...others, "2026-08-03T000000Z"] }), { log: heard.log, previousHistory: again }));
            expect(heard.lines.filter((line) => line.includes("1 snapshot came since the last run on record"))).toHaveLength(appeared === undefined ? 0 : 1);
        }
        expect(seen).toEqual(Array(2).fill({ newest: "2026-08-03T000000Z", strange: false, ours: ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"] }));
        // Also when the reply to the rename got lost: the next run finds them in the report of this one.
        const lost = Object.assign(new FakeStore(), { names: ["2026-08-01T000000Z", ...others, "2026-08-03T000000Z"], promote: async () => Promise.reject(new SshError("connection lost")) });
        const last = captureLogger("warn");
        await runTarget(target, makeDeps(lost, { log: last.log, previousHistory: again }));
        expect(last.lines.filter((line) => line.includes("1 snapshot came since the last run on record"))).toHaveLength(1);
        // The preview says the same.
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
        const { log, lines } = captureLogger();
        await runTarget(target, { ...deps, log }, { dryRun: true });
        expect(lines.some((line) => line.includes("retention would prune 1 snapshot "))).toBe(true);
        // It announced 22 deletions, and the run right after it deleted nothing.
        for (const [over, why] of [
            [{ previousHistory: async () => ({ newest: "2026-08-03T000000Z", count: 2 }) }, "1 older snapshot appeared that this backupkit did not make"],
            [{ previousStats: async () => ({ filesTransferred: 0, bytesTransferred: 0, totalFiles: 1000, deltaBytes: 0 }) }, "the source has far fewer files than an earlier backup"],
        ] as const) {
            lines.length = 0;
            await runTarget(target, { ...deps, log, ...over }, { dryRun: true });
            expect(lines.filter((line) => line.includes("retention would"))).toEqual([expect.stringContaining(`dry run: retention would delete nothing: ${why}`)]);
        }
        lines.length = 0;
        const planted = async () => ({ newest: "2026-08-03T000000Z", count: 2 });
        await runTarget(makeTarget({ retention: null }), { ...deps, log, previousHistory: planted }, { dryRun: true });
        expect(lines.filter((line) => line.includes("retention would"))).toEqual([]);
        expect((await runTarget(target, makeDeps(new FakeStore()))).others).toBeUndefined();
        // Those of another disk in the same place are not here: they made the count of this one too low, down to below zero.
        const other = async () => ({ newest: "2026-07-30T000000Z", count: 1, others: ["2026-07-01T000000Z", "2026-07-02T000000Z"] });
        expect((await runTarget(target, makeDeps(new FakeStore(), { previousHistory: other }))).others).toBeUndefined();
    });

    // The new config keeps more of them, or there is a mirror now.
    it("a scheduler with an old config deletes no old snapshots, and says so", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const { log, lines } = captureLogger("warn");
        const outdated = vi.fn(async () => true);
        const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store, { log, outdated }));
        // The backup is fine. In the report it stayed in `status` until the next one, however soon backupkit was started again.
        expect(report).toMatchObject({ status: "success", error: null });
        expect(store.names).toHaveLength(3);
        expect(lines).toEqual([expect.stringContaining("no old snapshots are deleted")]);
        // Nothing is deleted anyway.
        outdated.mockClear();
        expect((await runTarget(makeTarget({ retention: null }), makeDeps(new FakeStore(), { outdated }))).status).toBe("success");
        expect(outdated).not.toHaveBeenCalled();
    });

    it("force bypasses the window dedup", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-10T031500Z"];
        const report = await runTarget(makeTarget(), makeDeps(store), { force: true });
        expect(report.status).toBe("success");
        expect(store.names).toContain(SNAP);
    });

    // Version 2.5.0 saved an empty folder on every day that the source was away.
    describe("the empty snapshots of version 2.5.0", () => {
        const GOOD = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const EMPTY = ["2026-08-08T000000Z", "2026-08-09T000000Z", "2026-08-10T000000Z"];
        /** A store with both kinds; the reports say of `sourceless` that its run found no source. */
        const world = (names: string[], over: Partial<TargetRunnerDeps> = {}, sourceless: string[] = []) => {
            const store = new FakeStore();
            store.names = [...names];
            store.filled = [...GOOD];
            const { log, lines } = captureLogger("info");
            const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 0, deltaBytes: 0 };
            const reports = sourceless.map((snapshot) => makeReport({ snapshot, stats }));
            const sort: TargetRunnerDeps["sort"] = (list) => sortArchive(list, reports, store, new Map());
            return { store, lines, deps: makeDeps(store, { log, sort, ...over }) };
        };

        it("are deleted, take no place from a real backup, and are nothing to link against", async () => {
            const seen: { spec: { linkDestBase: string | null } }[] = [];
            const { store, lines, deps } = world([...GOOD, ...EMPTY], { transfer: fakeTransfer(makeTransferResult(), seen as never) });
            const report = await runTarget(makeTarget({ retention: { keepLast: 3 } }), deps);
            expect(report.status).toBe("success");
            expect(store.names).toEqual([...GOOD, SNAP]);
            expect(seen[0].spec.linkDestBase).toContain(GOOD[1]);
            expect(lines.filter((line) => line.includes("EMPTY"))).toEqual([
                expect.stringContaining("deleted 3 EMPTY snapshots - there were no files in them"),
            ]);
        });

        it("are deleted also when this run fails", async () => {
            const { store, deps } = world([...GOOD, EMPTY[0]], {
                transfer: async () => {
                    throw new TransferError("source missing", { exitCode: 23, retriable: false, stderrTail: "" });
                },
            });
            expect((await runTarget(makeTarget(), deps)).status).toBe("failed");
            expect(store.names).toEqual(GOOD);
        });

        it("one of this very window does not count as its backup", async () => {
            const { store, deps } = world([GOOD[0], "2026-08-10T000000Z"]);
            expect((await runTarget(makeTarget(), deps)).status).toBe("success");
            expect(store.names).toEqual([GOOD[0], SNAP]);
        });

        it("stay while there is no other snapshot, and the archive is not called empty", async () => {
            const { store, deps } = world([EMPTY[0]], { lastSuccessAt: async () => new Date("2026-07-01T00:00:00Z") }, EMPTY);
            const report = await runTarget(makeTarget({ retention: null }), deps);
            expect(report.status).toBe("success");
            expect(store.names).toEqual([EMPTY[0], SNAP]);
            expect(store.calls.some((call) => call.startsWith("removeEmpty"))).toBe(false);
        });

        it("a dry run only leaves them out", async () => {
            const { store, deps } = world([...GOOD, ...EMPTY]);
            await runTarget(makeTarget(), deps, { dryRun: true });
            expect(store.names).toEqual([...GOOD, ...EMPTY]);
        });

        // It can be what a killed run had copied, with the only copy of a file.
        it("one with files in it is kept, and takes no place from a real backup", async () => {
            const seen: { spec: { linkDestBase: string | null } }[] = [];
            const { store, deps } = world([...GOOD, EMPTY[2]], { transfer: fakeTransfer(makeTransferResult(), seen as never) }, EMPTY);
            store.filled.push(EMPTY[2]);
            // Of this window, and still no backup.
            expect((await runTarget(makeTarget({ retention: { keepLast: 2 } }), deps)).status).toBe("success");
            expect(seen[0].spec.linkDestBase).toContain(GOOD[1]);
            expect(store.names).toEqual([GOOD[1], EMPTY[2], SNAP]);
        });

        it("one that cannot be looked into is never deleted as empty", async () => {
            const { store, deps } = world([...GOOD, EMPTY[0]], {}, EMPTY);
            store.isEmpty = async () => {
                throw new Error("EACCES");
            };
            expect((await runTarget(makeTarget({ retention: { keepLast: 1 } }), deps)).status).toBe("success");
            expect(store.names).toEqual([EMPTY[0], SNAP]);
        });

        // A run is over in seconds, and a server that dropped the line answers nothing.
        it("a server that is gone in the middle of the look fails the run, and nothing is deleted", async () => {
            const { store, deps } = world([...GOOD, ...EMPTY]);
            store.isEmpty = async () => {
                throw new SshError("connection lost", { retriable: true });
            };
            expect(await runTarget(makeTarget(), deps)).toMatchObject({ status: "failed", error: expect.stringContaining("connection lost") });
            expect(store.names).toEqual([...GOOD, ...EMPTY]);
        });

        // One empty snapshot is all the last run says, and it let in every one after it.
        it.each([
            ["a real backup", GOOD[0], []],
            ["a snapshot that a run without a source saved", EMPTY[0], EMPTY],
        ])("a source without files is refused when the only files are in %s", async (_what, only, sourceless) => {
            const transfer = fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 1 }) }));
            const previousStats = async () => ({ filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 });
            const { store, deps } = world([only, EMPTY[1]], { transfer, previousStats }, sourceless);
            store.filled = [only];
            expect(await runTarget(makeTarget(), deps)).toMatchObject({
                status: "failed", reason: "content-collapse", error: expect.stringContaining("the source is EMPTY while there are earlier backups of it"),
            });
            expect(store.names).not.toContain(SNAP);
        });

        // The disk was blamed for a list that ended in "*".
        it("asks about `exclude` as well when there is one", async () => {
            const { deps } = world([GOOD[0]], { transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 1 }) })) });
            expect((await runTarget(makeTarget(), deps)).error).toBe("the source is EMPTY while there are earlier backups of it - is its disk mounted? Nothing was saved");
            expect((await runTarget(makeTarget({ exclude: ["*"] }), deps)).error).toBe(
                "the source is EMPTY while there are earlier backups of it - is its disk mounted, or does `exclude` leave out too much? Nothing was saved",
            );
        });

        it("a source that never had files is saved every time, and says so", async () => {
            const transfer = fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 1, folders: 1, filesTransferred: 0 }) }));
            const { store, deps } = world([EMPTY[0], EMPTY[1]], { transfer });
            const report = await runTarget(makeTarget({ retention: { keepLast: 2 } }), deps);
            expect(report).toMatchObject({ status: "warning", error: "there were no files in the source, or `exclude` leaves them all out" });
            expect(report.lookedUpTo).toBeUndefined();
            expect(store.names).toEqual([EMPTY[1], SNAP]);
        });

        it("a report says up to where every snapshot has files, and only when that is so", async () => {
            /** What a run over these snapshots notes down. */
            const noted = async (names: string[], over: Partial<TargetRunnerDeps> = {}, sourceless: string[] = []) =>
                (await runTarget(makeTarget(), world(names, over, sourceless).deps)).lookedUpTo;
            const fails = { transfer: async () => { throw new TransferError("gone", { exitCode: 12, retriable: true, stderrTail: "" }); } };
            expect(await noted([])).toBe(SNAP);
            expect(await noted([], fails)).toBeUndefined();
            expect(await noted(GOOD)).toBe(SNAP);
            expect(await noted([...GOOD, EMPTY[0]], fails)).toBe(EMPTY[0]);
            expect(await noted([EMPTY[0]])).toBeUndefined();
            expect(await noted([EMPTY[0]], {}, EMPTY)).toBeUndefined();
            const stuck = world([...GOOD, EMPTY[0]]);
            stuck.store.removeEmpty = async () => false;
            expect((await runTarget(makeTarget({ retention: null }), stuck.deps)).lookedUpTo).toBeUndefined();
        });

        it("a failed run says when the last real backup was, going by the archive", async () => {
            const { deps } = world([...GOOD, ...EMPTY], {
                transfer: async () => {
                    throw new TransferError("gone", { exitCode: 12, retriable: true, stderrTail: "" });
                },
            });
            expect(await runTarget(makeTarget(), deps)).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-02T00:00:00.000Z" });
        });

        it("so does one that is skipped for a full disk, and a saved one needs no date", async () => {
            const { store, deps } = world([...GOOD, ...EMPTY]);
            store.free = 1;
            const target = makeTarget({ minFree: { kind: "bytes", bytes: 1_000_000 } });
            expect(await runTarget(target, deps)).toMatchObject({ status: "skipped", reason: "disk-low", lastSuccessAt: "2026-08-02T00:00:00.000Z" });
            store.free = 1e15;
            expect(await runTarget(target, deps)).not.toHaveProperty("lastSuccessAt");
        });

        // The clock was ahead when 2.5.0 saved it: it is ours, and can be the only copy.
        it("one with files in it that is dated in the future is not taken for a plant", async () => {
            const ahead = "2027-01-01T000000Z";
            const { store, lines, deps } = world([...GOOD, ahead], {}, [ahead]);
            store.filled.push(ahead);
            expect(await runTarget(makeTarget({ retention: { keepLast: 5 } }), deps)).toMatchObject({ status: "success", error: null });
            expect([...store.names].sort()).toEqual([...GOOD, SNAP, ahead]);
            expect(lines.join("\n")).not.toContain("not ours");
        });

        it("a dry run counts the snapshot that a real run would make", async () => {
            const { lines, deps } = world([...GOOD, EMPTY[0]]);
            await runTarget(makeTarget({ retention: { keepLast: 2 } }), deps, { dryRun: true });
            expect(lines.join("\n")).toContain("retention would prune 2 snapshots");
        });

        it("a report counts the snapshots that are left", async () => {
            const { deps } = world([...GOOD, EMPTY[0]]);
            expect((await runTarget(makeTarget({ retention: { keepLast: 1 } }), deps)).completeCount).toBe(1);
            const planted = world([...GOOD]);
            planted.deps.transfer = async (...args) => {
                planted.store.names.push("2099-01-01T000000Z");
                return fakeTransfer(makeTransferResult())(...args);
            };
            expect((await runTarget(makeTarget({ retention: { keepLast: 5 } }), planted.deps)).completeCount).toBe(3);
        });

        it("one that cannot be deleted does not stop the backup", async () => {
            const { store, lines, deps } = world([...GOOD, EMPTY[0]]);
            store.removeEmpty = async () => {
                throw new Error("EROFS");
            };
            expect((await runTarget(makeTarget({ retention: null }), deps)).status).toBe("success");
            expect(lines.some((line) => line.includes("WARN") && line.includes("could not delete the empty snapshot"))).toBe(true);
        });

        it("a stop meanwhile is a stop", async () => {
            const { store, lines, deps } = world([...GOOD, EMPTY[0]]);
            const stop = new AbortController();
            store.removeEmpty = async () => {
                stop.abort();
                throw new Error("ssh was killed by signal SIGTERM");
            };
            expect((await runTarget(makeTarget({ retention: null }), deps, { signal: stop.signal })).status).toBe("aborted");
            expect(lines.join("\n")).not.toContain("could not delete");
        });
    });

    it("fails with reason clock-skew when the new name would not sort after the newest", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-11T000000Z"];
        const seen: unknown[] = [];
        const report = await runTarget(makeTarget(), makeDeps(store, { transfer: fakeTransfer(makeTransferResult(), seen) }));
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("clock-skew");
        expect(report.error).toContain("2026-08-11T000000Z, so nothing was saved - check the clock first; only if it is right, delete the snapshots dated in the future with `backupkit prune web --force`");
        expect(seen).toHaveLength(0);
        expect(store.calls.some((call) => call.startsWith("promote"))).toBe(false);
    });

    // `prune --force` deletes none of those: they may be the only copy.
    it.each([
        [["2026-08-11T000000Z"], "move that folder out of"],
        [["2026-08-11T000000Z", "2026-08-12T000000Z"], "move those folders out of"],
    ])("with nothing but %j it does not send people to a prune that refuses", async (names, move) => {
        const store = new FakeStore();
        store.names = [...names];
        const { error } = await runTarget(makeTarget(), makeDeps(store));
        expect(error).toContain(`only if it is right, ${move} ${makeTarget().dst.path} by hand, then make a new backup with: backupkit run web --force`);
        expect(error).not.toContain("prune");
    });

    it("a snapshot that another run saved while this one was still connecting is no clock problem", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-11T000000Z"];
        const { log, lines } = captureLogger("warn");
        const times = [NOW];
        const report = await runTarget(makeTarget(), makeDeps(store, { log, now: () => times.pop() ?? new Date("2026-08-11T00:05:00Z") }));
        expect(report).toMatchObject({ status: "skipped", reason: "window", lastSuccessAt: "2026-08-11T00:00:00.000Z" });
        expect(lines).toEqual([]);
        expect(store.names).toEqual(["2026-08-11T000000Z"]);
    });

    it("skips with reason disk-low on a shortfall, logging the transition exactly once", async () => {
        const store = new FakeStore();
        store.free = 5000;
        const { log, lines } = captureLogger();
        const diskLow = new Set<string>();
        const deps = makeDeps(store, {
            log,
            estimate: fakeEstimate(1000),
            diskLowTargets: diskLow,
        });
        const target = makeTarget({ minFree: { kind: "bytes", bytes: 10_000 } });
        const first = await runTarget(target, deps);
        expect(first.status).toBe("skipped");
        expect(first.reason).toBe("disk-low");
        expect(store.calls.some((call) => call.startsWith("promote"))).toBe(false);
        const errorLines = lines.filter((line) => line.includes("ERROR") && line.includes("not enough free disk space"));
        expect(errorLines).toHaveLength(1);

        // Second shortfall run: same state, no second error line.
        await runTarget(target, deps);
        expect(lines.filter((line) => line.includes("ERROR") && line.includes("not enough free disk space"))).toHaveLength(1);
        // The daemon does this every five minutes, and announced a backup each time.
        expect(lines.filter((line) => line.includes("backing up"))).toEqual([]);

        // Recovery clears the sticky state.
        store.free = Number.MAX_SAFE_INTEGER;
        const healed = await runTarget(target, deps);
        expect(healed.status).toBe("success");
        expect(diskLow.has("web")).toBe(false);
        expect(lines.some((line) => line.includes("disk space recovered"))).toBe(true);
        expect(lines.filter((line) => line.includes("backing up"))).toHaveLength(1);
    });

    // "1 target checked", and every real run was refused.
    it("a dry run is refused as well, and is not without a floor", async () => {
        const store = new FakeStore();
        store.free = 5000;
        const deps = makeDeps(store, { estimate: fakeEstimate(1000) });
        const target = makeTarget({ minFree: { kind: "bytes", bytes: 10_000 } });
        expect(await runTarget(target, deps, { dryRun: true })).toMatchObject({ status: "skipped", reason: "disk-low", error: expect.stringContaining("free") as string });
        expect(await runTarget({ ...target, minFree: null }, deps, { dryRun: true })).toMatchObject({ status: "success", reason: "dry-run" });
    });

    // A `kill -9` on an exFAT disk left half a record of a file's owner, and rsync stops at that: no backup was ever made again.
    describe("an unfinished snapshot that rsync cannot look through", () => {
        const UNFINISHED = "2026-08-09T000000Z";

        /** Run over an unfinished snapshot, or none, where the first look ends at a file of `at`. */
        async function over(at: string | null, options: TargetRunOptions = {}, partials = [`${UNFINISHED}.partial`], said = "Corrupt rsync.%stat xattr attached to") {
            const store = new FakeStore();
            store.partials = partials;
            const asked: string[] = [];
            const staging: unknown[] = [];
            const transfer = fakeTransfer(makeTransferResult());
            const { log, lines } = captureLogger();
            const deps = makeDeps(store, {
                log,
                estimate: async ({ spec }) => {
                    asked.push(spec.dst.path.split("/").at(-1) ?? "");
                    if (asked.length === 1 && at !== null) {
                        throw new TransferError("sizing up the changes failed", { exitCode: 11, retriable: false, stderrTail: `${said} "/data/archive/${at}/d/x": ""rsync error` });
                    }
                    return makeStats();
                },
                transfer: async (params) => (staging.push(params.staging?.resumed), transfer(params)),
            });
            const report = await runTarget(makeTarget({ minFree: { kind: "bytes", bytes: 1 } }), deps, options);
            return { report, asked, staging, discarded: store.calls.filter((call) => call.startsWith("discardPartial")), told: lines.filter((line) => line.includes("was damaged when it was cut off - deleting it, and starting over")).length };
        }

        it("starts over", async () => {
            const { report, ...rest } = await over(`${SNAP}.partial`);
            expect(report.status).toBe("success");
            expect(rest).toEqual({ asked: [`${SNAP}.partial`, `${SNAP}.partial`], staging: [false], discarded: [`discardPartial:${SNAP}`], told: 1 });
        });

        it("a dry run says what that comes to, and deletes nothing", async () => {
            const { report, asked, discarded, told } = await over(`${UNFINISHED}.partial`, { dryRun: true });
            expect(report).toMatchObject({ status: "success", reason: "dry-run" });
            expect(asked[0]).toBe(`${UNFINISHED}.partial`);
            expect(asked).toHaveLength(2);
            expect(asked[1]).not.toBe(asked[0]);
            expect([discarded, told]).toEqual([[], 0]);
        });

        it.each([
            { what: "a file of a finished snapshot", at: "2026-08-01T000000Z" },
            { what: "nothing unfinished", at: `${SNAP}.partial`, partials: [] },
            { what: "another reason", at: `${SNAP}.partial`, said: "rsync: [receiver] mkstemp" },
        ])("fails for $what, and deletes nothing", async ({ at, partials, said }) => {
            const { report, asked, discarded } = await over(at, {}, partials, said);
            expect([report.status, asked.length, discarded]).toEqual(["failed", 1, []]);
        });
    });

    // Half of a 300 MB file was there: it counted in full, next to the space that the half took, and every run after one
    // dropped link was refused.
    describe("a disk that is short next to an unfinished snapshot", () => {
        const MIB = 1024 * 1024;
        const UNFINISHED = "2026-08-09T000000Z";

        /** Run over an unfinished snapshot of `own` MiB, with `free` MiB free; going on asks for `rest` MiB, and starting over for `all`. */
        async function short(sizes: { own: number | null; free: number; rest: number; all: number; freed?: boolean; none?: boolean }, options: TargetRunOptions = {}) {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z"];
            store.partials = sizes.none === true ? [] : [`${UNFINISHED}.partial`];
            store.free = sizes.free * MIB;
            store.ownBytes = sizes.own === null ? null : sizes.own * MIB;
            const discard = store.discardPartial.bind(store);
            store.discardPartial = async (name) => {
                store.free += sizes.freed === false ? 0 : (sizes.own ?? 0) * MIB;
                return discard(name);
            };
            const asked: string[] = [];
            const staging: unknown[] = [];
            const transfer = fakeTransfer(makeTransferResult());
            const { log, lines } = captureLogger();
            const deps = makeDeps(store, {
                log,
                estimate: async ({ spec }) => {
                    asked.push(spec.dst.path.split("/").at(-1) ?? "");
                    return makeStats({ totalTransferredSize: (asked.length === 1 ? sizes.rest : sizes.all) * MIB, deletedFiles: 0 });
                },
                transfer: async (params) => (staging.push(params.staging?.resumed), transfer(params)),
            });
            const report = await runTarget(makeTarget({ minFree: { kind: "bytes", bytes: 41 * MIB } }), deps, options);
            return { report, store, asked, staging, lines };
        }

        it("starts over when that makes the room", async () => {
            const { report, store, asked, staging, lines } = await short({ own: 200, free: 625, rest: 300, all: 310 });
            // Of all of it, not of the rest.
            expect(report).toMatchObject({ status: "success", stats: { deltaBytes: 310 * MIB } });
            // The second time as if there were no unfinished one.
            expect(asked).toHaveLength(2);
            expect(asked[0]).toBe(`${SNAP}.partial`);
            expect(asked[1]).not.toBe(asked[0]);
            expect(store.calls.filter((call) => /^(partialBytes|discardPartial)/.test(call))).toEqual([`partialBytes:${SNAP}`, `discardPartial:${SNAP}`]);
            expect(staging).toEqual([false]);
            expect(lines.filter((line) => line.includes("starting over"))).toHaveLength(1);
            expect(lines.filter((line) => line.includes("resuming the unfinished run"))).toEqual([]);
        });

        // Days of a slow link, for the space that something else took.
        it("keeps what was sent when that makes no difference, and says what is missing", async () => {
            const { report, store, asked } = await short({ own: 200, free: 300, rest: 300, all: 500 });
            expect(report).toMatchObject({ status: "skipped", reason: "disk-low", error: expect.stringMatching(/^not enough.*free$|^needs .* only 300\.0 MiB free$/) as string });
            expect(asked).toHaveLength(2);
            expect(store.partials).toEqual([`${SNAP}.partial`]);
        });

        it("does not ask for it while there is room to go on", async () => {
            const { report, store, asked, staging } = await short({ own: 200, free: 700, rest: 300, all: 500 });
            expect([report.status, asked, staging]).toEqual(["success", [`${SNAP}.partial`], [true]]);
            expect(store.calls.some((call) => call.startsWith("partialBytes"))).toBe(false);
        });

        it("waits for the next run when the disk does not say yet that the space is free", async () => {
            const { report, store } = await short({ own: 200, free: 625, rest: 300, all: 300, freed: false });
            expect(report).toMatchObject({ status: "skipped", reason: "disk-low" });
            expect(store.partials).toEqual([]);
        });

        it("on a server, where nobody can tell, it says what takes the space as well", async () => {
            const { report, store, asked } = await short({ own: null, free: 625, rest: 300, all: 300 });
            expect(report).toMatchObject({
                status: "skipped",
                reason: "disk-low",
                error: expect.stringContaining(`free; the unfinished snapshot in /data/archive, whose name ends in .partial, takes space there as well - if this lasts, delete it, and the next run starts over`) as string,
            });
            expect([asked.length, store.partials]).toEqual([1, [`${SNAP}.partial`]]);
        });

        it("says nothing of an unfinished one when there is none", async () => {
            const { report, store, asked } = await short({ own: null, free: 300, rest: 300, all: 300, none: true });
            expect(report).toMatchObject({ status: "skipped", reason: "disk-low", error: expect.not.stringContaining("unfinished") as string });
            expect(asked).toHaveLength(1);
            expect(store.calls.some((call) => call.startsWith("partialBytes"))).toBe(false);
        });

        // "Done. 1 target checked", of an `exclude` that left everything out.
        it.each([{ totalFiles: 1, folders: 1 }, { totalFiles: 4, folders: 4 }, { totalFiles: 4, folders: 3 }])("a dry run says that there is nothing to back up: %j", async (counts) => {
            const deps = makeDeps(new FakeStore(), { estimate: async () => makeStats(counts) });
            const report = await runTarget(makeTarget(), deps, { dryRun: true });
            expect(report).toMatchObject({ status: "success", reason: "dry-run", error: counts.totalFiles === counts.folders ? "there were no files in the source, or `exclude` leaves them all out" : null });
        });

        // "skipped, disk-low", and the real run right after it succeeded.
        it("a dry run counts what the unfinished one has, says the same, and changes nothing", async () => {
            const on = await short({ own: 200, free: 700, rest: 300, all: 500 }, { dryRun: true });
            expect([on.report.reason, on.asked]).toEqual(["dry-run", [`${UNFINISHED}.partial`]]);
            expect(on.report.stats?.deltaBytes).toBe(300 * MIB);
            const over = await short({ own: 200, free: 625, rest: 300, all: 310 }, { dryRun: true });
            // It would send all of it, so that is what it says.
            expect(over.report).toMatchObject({ status: "success", reason: "dry-run", stats: { deltaBytes: 310 * MIB } });
            const full = await short({ own: 200, free: 300, rest: 300, all: 500 }, { dryRun: true });
            expect(full.report).toMatchObject({ status: "skipped", reason: "disk-low" });
            for (const { store } of [on, over, full]) {
                expect(store.partials).toEqual([`${UNFINISHED}.partial`]);
                expect(store.calls.some((call) => /^(claim|discard|separate)/.test(call))).toBe(false);
            }
        });
    });

    // "needs 256.0 MiB plus a 35.0 MiB floor, only 699.4 MiB free", of a disk that was short of inodes.
    it("says of what there is not enough", async () => {
        const store = new FakeStore();
        store.freeInodes = async () => 5;
        const { log, lines } = captureLogger();
        const report = await runTarget(makeTarget({ minFree: { kind: "bytes", bytes: 1 } }), makeDeps(store, { log }));
        const short = expect.stringMatching(/needs \d+ free inodes, only 5 available/) as string;
        expect(report).toMatchObject({ status: "skipped", reason: "disk-low", error: short });
        expect(lines.filter((line) => line.includes("not enough free disk space"))).toEqual([short]);
    });

    it("disk guard disabled (minFree null): the estimator is never called", async () => {
        const store = new FakeStore();
        const counter = { calls: 0 };
        const report = await runTarget(makeTarget({ minFree: null }), makeDeps(store, { estimate: fakeEstimate(1, counter) }));
        expect(report.status).toBe("success");
        expect(counter.calls).toBe(0);
    });

    it("the disk guard reads the archive's total size THROUGH the store, not around it", async () => {
        // The engine used to answer this itself, with its own runRemote + df
        // parser. That went around the store's single `run()` chokepoint, so
        // this one query - issued INSIDE the lock - read no `truncated` flag and
        // carried no shutdown signal: a `systemctl stop` could not kill it, and
        // ~186 s of ssh timeout times retries against a `TimeoutStopSec` of 30
        // meant SIGKILL while holding the remote lock, which only the 24 h TTL
        // clears. Every archive-filesystem fact comes from the store now, and
        // this asserts the call actually happens there.
        const store = new FakeStore();
        store.free = 1_000_000_000; // clears delta*1.2 + 256 MiB and the 5% floor below
        store.total = 10_000_000_000; // -> a 500 MB floor, which 1 GB free still clears
        const report = await runTarget(makeTarget({ minFree: { kind: "percent", percent: 5 } }), makeDeps(store));
        expect(report.status).toBe("success");
        expect(store.calls).toContain("totalBytes");
        // ...and it is inside the lock, like the free-space read beside it.
        expect(store.calls.indexOf("lock")).toBeLessThan(store.calls.indexOf("totalBytes"));
    });

    it("percent minFree with unknown total degrades the floor and still guards the delta requirement", async () => {
        const store = new FakeStore();
        store.free = 300_000_000; // above delta*1.2 + 256MiB for a 1000-byte delta
        const report = await runTarget(
            makeTarget({ minFree: { kind: "percent", percent: 5 } }),
            makeDeps(store),
        );
        expect(report.status).toBe("success");
    });

    it("records the estimated delta and the transfer stats in the report", async () => {
        const store = new FakeStore();
        const report = await runTarget(
            makeTarget({ minFree: { kind: "bytes", bytes: 0 } }),
            makeDeps(store, {
                estimate: fakeEstimate(4242),
                transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalTransferredSize: 999 }) })),
            }),
        );
        expect(report.stats).toEqual({ filesTransferred: 3, bytesTransferred: 999, totalFiles: 10, folders: 0, deltaBytes: 4242 });
    });

    // One of two files cannot be read and the other one is deleted in time: only the top folder is left. Or only folders are.
    it.each([[1, 1, "failed"], [4, 0, "failed"], [2, 1, "warning"], [null, null, "warning"]] as const)(
        "a transfer that lost files and has %s entries in the copy, of which %s no folder: %s",
        async (stored, storedFiles, status) => {
            const store = new FakeStore();
            const transfer = fakeTransfer(makeTransferResult({ status: "warning", skippedFiles: ["/s/a"], stored, storedFiles }));
            const report = await runTarget(makeTarget(), makeDeps(store, { transfer }));
            expect([report.status, report.storedFiles]).toEqual([status, storedFiles ?? undefined]);
            expect(store.names).toEqual(status === "failed" ? [] : [SNAP]);
            // Nothing is missing, so that is all there is.
            const whole = fakeTransfer(makeTransferResult({ stored, storedFiles }));
            expect((await runTarget(makeTarget(), makeDeps(new FakeStore(), { transfer: whole }))).status).toBe("success");
        },
    );

    it("promotes on a warning transfer and caps skippedFiles at 100", async () => {
        const store = new FakeStore();
        const report = await runTarget(
            makeTarget(),
            makeDeps(store, {
                transfer: fakeTransfer(
                    makeTransferResult({ status: "warning", skippedFiles: Array.from({ length: 150 }, (_, i) => `f${i}`) }),
                ),
            }),
        );
        expect(report.status).toBe("warning");
        expect(report.skippedFiles).toHaveLength(100);
        expect(report.skippedCount).toBe(150);
        expect(store.names).toContain(SNAP);
    });

    it("verify pass: clean checksum dry-run promotes", async () => {
        const store = new FakeStore();
        const argvs: string[][] = [];
        const deps = makeDeps(store, {
            execFn: async (_bin, args) => {
                argvs.push([...args]);
                return { exitCode: 0, signal: null, stdout: ".d..t...... ./\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
            },
        });
        const report = await runTarget(makeTarget({ rsync: { ...makeTarget().rsync, verify: true } }), deps);
        expect(report.status).toBe("success");
        expect(store.names).toContain(SNAP);
        expect(argvs.at(-1)).toContain("--checksum");
        expect(argvs.at(-1)).toContain("--dry-run");
    });

    it("verify failure keeps the partial and fails the run without promoting", async () => {
        const store = new FakeStore();
        const deps = makeDeps(store, {
            execFn: async () => ({
                exitCode: 0,
                signal: null,
                stdout: ">f.st...... a.txt\n",
                stderr: "",
                timedOut: false,
                truncated: false,
                durationMs: 1,
            }),
        });
        const report = await runTarget(makeTarget({ rsync: { ...makeTarget().rsync, verify: true } }), deps);
        expect(report.status).toBe("failed");
        expect(report.reason).toBe("verify-failed");
        expect(report.error).toContain("a.txt");
        expect(store.calls.some((call) => call.startsWith("promote"))).toBe(false);
        expect(store.names).not.toContain(SNAP);
    });

    // One log file that is always written to, and `verify` never saved a backup of that machine.
    describe("verify and a source that changes", () => {
        const LOG = (size: number): string => `>f.st...... app.log [${size} 2026/08/10-12:00:${size}]\n`;
        const ROTTEN = ">fc........ photo.jpg [9 2026/08/01-00:00:00]\n";

        /** One run in which the checks find `checks`, one after another, and the transfers return `transfers`. */
        async function run(checks: string[], transfers: TransferResult[] = [makeTransferResult()], options: TargetRunOptions = {}) {
            const store = new FakeStore();
            const { log, lines } = captureLogger();
            const staged: unknown[] = [];
            const times: number[] = [];
            let checked = 0;
            const deps = makeDeps(store, {
                log,
                execFn: async () => (times.push(performance.now()), makeExecResult({ stdout: checks[(checked += 1) - 1] })),
                transfer: async (params) => {
                    times.push(performance.now());
                    staged.push({ resumed: params.staging?.resumed, files: params.staging?.files, checksum: params.spec.checksum });
                    return transfers[Math.min(staged.length, transfers.length) - 1];
                },
                previousStats: async () => ({ filesTransferred: 1, bytesTransferred: 1, totalFiles: 10, deltaBytes: 1 }),
            });
            const report = await runTarget(makeTarget({ rsync: { ...makeTarget().rsync, verify: true } }), deps, options);
            /** The time between every copy or check and the next one. */
            const waits = times.slice(1).map((time, i) => time - times[i]);
            return { report, checked, staged, saved: store.names.includes(SNAP), lines, waits };
        }

        it("a file that was written to once is copied again, and everything is verified", async () => {
            const { report, checked, staged, saved } = await run([LOG(10), ""]);
            expect(report).toMatchObject({ status: "success", error: null });
            expect({ checked, saved }).toEqual({ checked: 2, saved: true });
            const once = makeTransferResult().stats;
            // Whole, so nothing in it is in doubt; and the guard against an unplugged disk goes on.
            expect(staged).toEqual([
                { resumed: false, files: undefined, checksum: false },
                { resumed: false, files: once?.totalFiles, checksum: true },
            ]);
            expect(report.stats).toMatchObject({ filesTransferred: 2 * (once?.filesTransferred ?? 0), bytesTransferred: 2 * (once?.totalTransferredSize ?? 0) });
        });

        it("one that is written to all the time is saved as it was, in a warning that names it", async () => {
            const { report, checked, staged, saved, lines } = await run([LOG(10), LOG(20)]);
            expect(report).toMatchObject({ status: "warning", reason: null });
            expect(report.error).toBe("app.log kept changing during the backup, so it could not be verified; everything else was");
            expect({ checked, copied: staged.length, saved }).toEqual({ checked: 2, copied: 2, saved: true });
            expect(lines.some((line) => line.includes("WARN") && line.includes("app.log kept changing"))).toBe(true);
        });

        it("also when the check finds another one each time", async () => {
            const { report, saved } = await run([LOG(10), "*deleting   tmp/1 [0 1970/01/01-00:00:00]\n>f+++++++++ tmp/2 [1 2026/08/10-12:00:00]\n"]);
            expect(report.status).toBe("warning");
            expect(report.error).toContain("tmp/1, tmp/2 kept changing during the backup, so they could not");
            expect(saved).toBe(true);
        });

        // The journal of a database: there at both copies, gone at both checks. A line about a deletion always has the time of 1970, so the run failed.
        it("nor one that comes and goes under the same name", async () => {
            const gone = "*deleting   db-journal [0 1970/01/01-00:00:00]\n";
            const { report, saved } = await run([gone, gone]);
            expect(report).toMatchObject({ status: "warning", error: "db-journal kept changing during the backup, so it could not be verified; everything else was" });
            expect(saved).toBe(true);
        });

        it("does not list hundreds of them", async () => {
            const many = (time: number): string => Array.from({ length: 7 }, (_, i) => `>f..t...... f${i} [1 2026/08/10-12:00:0${time}]\n`).join("");
            expect((await run([many(1), many(2)])).report.error).toContain("f0, f1, f2, f3, f4 and 2 more kept changing");
        });

        // rsync compares whole seconds: a database written to right after the copy, in the
        // same one, had other content at the same size and time, and no backup was ever saved.
        it("a file written to right after the second copy has another time by the second check", async () => {
            const { report, waits } = await run([LOG(10), LOG(20)]);
            expect(report.status).toBe("warning");
            // copy, check, copy, check: only the last one waits.
            expect(waits.map((ms) => ms > 1000)).toEqual([false, false, true]);
            // And nothing waits when there is nothing to check again.
            expect((await run([""])).waits.map((ms) => ms > 1000)).toEqual([false]);
        });

        it("a stop does not wait for that", async () => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 300);
            const { waits } = await run([LOG(10), LOG(20)], undefined, { signal: controller.signal });
            expect(waits).toHaveLength(3);
            expect(waits[2]).toBeLessThan(1000);
        });

        // Copying it again should have settled it: two names that this disk takes for one, for example.
        it("the same difference again, while the source stayed the same, is a failure", async () => {
            const { report, saved } = await run([LOG(10), LOG(10)]);
            expect(report).toMatchObject({ status: "failed", reason: "verify-failed" });
            expect(report.error).toContain("app.log");
            expect(saved).toBe(false);
        });

        it.each([
            ["both times", LOG(10) + ROTTEN],
            ["the second time", LOG(10)],
        ])("other content at the same size and time is a failure, whatever else changed (%s)", async (_label, first) => {
            const { report, checked, staged, saved, lines } = await run([first, LOG(20) + ROTTEN]);
            expect(lines.some((line) => line.includes("copied again"))).toBe(false);
            expect(report).toMatchObject({ status: "failed", reason: "verify-failed" });
            expect(report.error).toBe(
                "verify pass found differences: >fc........ photo.jpg - other content at the same size and time, also after a second copy: a disk may be failing",
            );
            expect({ checked, copied: staged.length, saved }).toEqual({ checked: 2, copied: 2, saved: false });
        });

        // rsync looks at size and time first, and then reads a big file for minutes.
        it("a file that was written to while the first check read it is copied again", async () => {
            const { report, saved, lines } = await run([ROTTEN + LOG(10), ""]);
            expect(report).toMatchObject({ status: "success", error: null });
            expect(saved).toBe(true);
            // It can be the first sign of a bad disk. The one with another time is not.
            expect(lines.filter((line) => line.includes("WARN")).map((line) => line.replace(/^.*?photo/, "photo"))).toEqual([
                expect.stringMatching(/^photo\.jpg had other content than the source at the same size and time, and was copied again\. A program/),
            ]);
            const two = await run([ROTTEN + ROTTEN.replace("photo", "movie"), ""]);
            expect(two.lines.some((line) => line.includes("photo.jpg, movie.jpg had other content") && line.includes("and were copied again"))).toBe(true);
        });

        // Every run of an unchanged file that this user may no longer read said that a disk may be failing.
        it("one that nobody can read any more was not copied again, and says nothing about a disk", async () => {
            const names = ["photo.jpg", "caf\u00c3\u00a9"];
            const lost = makeTransferResult({ status: "warning", skippedFiles: ["/s/photo.jpg"], skippedCount: 1, leftOut: names });
            const both = ROTTEN + ROTTEN.replace("photo.jpg", "caf\\#303\\#251");
            const { report, saved, lines } = await run([both + ROTTEN.replace("photo", "movie"), ""], [makeTransferResult(), lost]);
            expect([report.status, saved]).toEqual(["warning", true]);
            const said = lines.filter((line) => line.includes("had other content"));
            expect(said).toEqual([expect.stringContaining("movie.jpg had other content")]);
            expect(said[0]).not.toContain("photo.jpg");
            expect((await run([both, ""], [makeTransferResult(), lost])).lines.some((line) => line.includes("had other content"))).toBe(false);
        });

        it("a source that is empty by then is not saved", async () => {
            const empty = makeTransferResult({ stats: makeStats({ totalFiles: 1 }) });
            const { report, checked, saved } = await run([LOG(10), ""], [makeTransferResult(), empty]);
            expect(report).toMatchObject({ status: "failed", reason: "content-collapse" });
            expect({ checked, saved }).toEqual({ checked: 1, saved: false });
        });
    });

    it("a verify pass that failed is not a pass, also without one change line", async () => {
        const store = new FakeStore();
        const deps = makeDeps(store, {
            execFn: async () => makeExecResult({ exitCode: 11, stderr: "rsync: read error: Input/output error (5)" }),
        });
        const report = await runTarget(makeTarget({ rsync: { ...makeTarget().rsync, verify: true } }), deps);
        expect(report.status).toBe("failed");
        expect(report.reason).not.toBe("verify-failed");
        expect(report.error).toContain("checking the copy against the source did not finish");
        expect(store.names).not.toContain(SNAP);
    });

    it("runs retention after promote: prunes oldest-first, never the newest", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store));
        expect(report.status).toBe("success");
        const removes = store.calls.filter((call) => call.startsWith("remove:"));
        expect(removes).toEqual(["remove:2026-08-01T000000Z", "remove:2026-08-02T000000Z"]);
        expect(store.names).toEqual([SNAP]);
    });

    it("retention leaves a snapshot alone that is being restored, and says so once", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const { log, lines } = captureLogger();
        const report = await runTarget(
            makeTarget({ retention: { keepLast: 1 } }),
            makeDeps(store, { log, beingRestored: async (name) => (name === "2026-08-01T000000Z" ? "it is being restored right now" : null) }),
        );
        expect(report).toMatchObject({ status: "success", error: null });
        expect(store.names).toEqual(["2026-08-01T000000Z", SNAP]);
        expect(lines.filter((line) => line.includes("being restored"))).toHaveLength(1);
    });

    // Retention selects purely on names, so a name dated in the future occupies
    // every bucket it touches and pushes the GENUINE snapshots into the prune
    // list. The clock-skew guard is no cover: it reads the listing BEFORE the
    // transfer, retention re-reads it AFTER, and the party serving the transfer
    // is exactly the party that can plant snapshot-shaped names inside that
    // window with jail-legal `mkdir` commands (measured: 30 of 31 real
    // snapshots put up for deletion).
    describe("future-dated names planted during the transfer", () => {
        const FUTURE = ["2099-01-01T000000Z", "2099-02-01T000000Z", "2099-03-01T000000Z"];
        const GENUINE = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];

        /** A transfer that plants `FUTURE` in the store mid-flight, like a compromised source does. */
        function plantingTransfer(store: FakeStore): typeof runTransfer {
            return async (params) => {
                store.names.push(...FUTURE);
                return fakeTransfer(makeTransferResult())(params);
            };
        }

        it("never capture retention buckets: every genuine snapshot survives", async () => {
            const store = new FakeStore();
            store.names = [...GENUINE];
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 3 } }),
                makeDeps(store, { transfer: plantingTransfer(store) }),
            );
            // Saved and whole, but somebody else writes in this archive.
            expect(report.status).toBe("warning");
            expect(report.error).toContain("3 future-dated snapshot names appeared - not ours");
            // keepLast:3 over the genuine names keeps SNAP + the two newest;
            // only the genuinely-oldest one is pruned.
            expect(store.names.sort()).toEqual(["2026-08-02T000000Z", "2026-08-03T000000Z", SNAP]);
        });

        it("are pruned like `backupkit prune` does it, oldest genuine first, and logged loudly", async () => {
            const store = new FakeStore();
            store.names = [...GENUINE];
            const { log, lines } = captureLogger("error");
            await runTarget(
                makeTarget({ retention: { keepLast: 3 } }),
                makeDeps(store, { log, transfer: plantingTransfer(store) }),
            );
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([
                // Oldest first, exactly like the genuine half - so the planted
                // names (which sort after everything) go last.
                "remove:2026-08-01T000000Z",
                ...FUTURE.map((name) => `remove:${name}`),
            ]);
            expect(lines.some((line) => line.includes("ERROR") && line.includes("future"))).toBe(true);
        });

        it("are kept, never pruned, when nothing genuine survives them (a clock that stepped backwards)", async () => {
            const store = new FakeStore();
            store.names = [...GENUINE];
            // The clock steps back past every existing name (including this run's
            // own promoted one) between the run's start and retention: with a
            // 2020 "now" the whole archive looks future-dated, and auto-deleting
            // it would destroy real data (invariant 26).
            let clockReads = 0;
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    now: () => {
                        clockReads += 1;
                        return clockReads === 1 ? NOW : new Date("2020-01-01T00:00:00.000Z");
                    },
                }),
            );
            expect(report.status).toBe("warning");
            expect(report.error).toContain("clock moved back during the backup (it now reads 2020-01-01T00:00:00Z)");
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
        });

        // Six minutes ahead at the start, corrected during the transfer: only
        // this run's own name is "future-dated", and it was deleted as a plant
        // while the report said success.
        it("never include the snapshot this run just made", async () => {
            const store = new FakeStore();
            store.names = [...GENUINE];
            let clockReads = 0;
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    now: () => {
                        clockReads += 1;
                        return clockReads === 1 ? NOW : new Date(NOW.getTime() - 6 * 60_000);
                    },
                }),
            );
            expect(report).toMatchObject({ status: "warning", snapshot: SNAP });
            expect(store.names).toContain(SNAP);
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
        });
    });

    // `mkdir -p` recreates the archive directory on the system disk when the
    // real one is not mounted, and that run was a green success.
    describe("an archive that lost everything", () => {
        const lastSuccessAt = async () => new Date("2026-08-09T12:00:00.000Z");

        it("is refused before anything is copied, naming the disk and the way out", async () => {
            const store = new FakeStore();
            const seen: unknown[] = [];
            const { log, lines } = captureLogger("error");
            const deps = makeDeps(store, { log, lastSuccessAt, transfer: fakeTransfer(makeTransferResult(), seen) });
            const report = await runTarget(makeTarget(), deps);
            expect(report.status).toBe("failed");
            expect(report.error).toContain("is EMPTY, but this target was last backed up 2026-08-09T12:00:00Z - is its disk mounted?");
            expect(report.error).toContain("backupkit run web --force");
            expect(seen).toEqual([]);
            expect(store.names).toEqual([]);
            expect(lines).toHaveLength(1);
        });

        it("a dry run says so too", async () => {
            const report = await runTarget(makeTarget(), makeDeps(new FakeStore(), { lastSuccessAt }), { dryRun: true });
            expect(report.status).toBe("failed");
        });

        it("--force with the target's name starts a new archive, --force alone does not", async () => {
            const store = new FakeStore();
            expect((await runTarget(makeTarget(), makeDeps(store, { lastSuccessAt }), { force: true })).status).toBe("failed");
            const report = await runTarget(makeTarget(), makeDeps(store, { lastSuccessAt }), { force: true, override: true });
            expect(report.status).toBe("success");
            expect(store.names).toEqual([SNAP]);
        });

        it("one surviving snapshot is an archive like any other", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z"];
            expect((await runTarget(makeTarget(), makeDeps(store, { lastSuccessAt }))).status).toBe("success");
        });
    });

    // A power cut while old snapshots were deleted - for hours, on a slow disk -
    // left no report, and with it went the note that the new one is incomplete.
    describe("the run is on record before retention starts", () => {
        it.each([
            { name: "clean", stats: makeStats(), skipped: [], status: "success", error: null },
            { name: "with unreadable files", stats: makeStats(), skipped: ["/srv/secret"], status: "warning", error: null },
        ])("$name", async ({ stats, skipped, status, error }) => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const saved: [TargetRunReport, string[]][] = [];
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    transfer: fakeTransfer(makeTransferResult({ stats, skippedFiles: skipped, status: status as "success" })),
                    previousHistory: async () => ({ newest: "2026-08-02T000000Z", count: 2 }),
                    saved: async (early) => void saved.push([early, [...store.names]]),
                }),
            );
            // Before the copy, before its name and before retention.
            expect(saved).toHaveLength(3);
            const [early, names] = saved[2];
            expect(early).toMatchObject({ runId: report.runId, snapshot: SNAP, status, skippedFiles: skipped, error });
            // Promoted, and nothing deleted yet.
            expect(names).toEqual(["2026-08-01T000000Z", "2026-08-02T000000Z", SNAP]);
        });

    });

    // Every transfer runs `--delete --force` and retention selects purely on
    // names and counts, so a compromised source presenting an empty tree on each
    // scheduled run promotes empty snapshots and retention ages the real history
    // out - the one way a source can destroy its own archive despite the jail.
    describe("content-collapse tripwire", () => {
        it("skips retention, reports the collapse and logs at error level when the file count collapses", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const { log, lines } = captureLogger("error");
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    log,
                    previousStats: async () => ({
                        filesTransferred: 5,
                        bytesTransferred: 500,
                        totalFiles: 1000,
                        deltaBytes: 500,
                    }),
                    transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 3 }) })),
                }),
            );
            // Saved, but never reported as a clean success.
            expect(report.status).toBe("warning");
            expect(report.contentCollapse).toEqual({ previousFiles: 1000, files: 3 });
            // Promoted (the data is already transferred), but nothing pruned.
            expect(store.names).toContain(SNAP);
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
            expect(lines.some((line) => line.includes("ERROR") && line.includes("where an earlier one had"))).toBe(true);
            // Without its name it prunes every other target as well.
            expect(report.error).toContain("no old ones are deleted until you accept that with `backupkit prune web --force`");
            expect(report.error).toContain("where an earlier one had");
        });

        // 24 of 28 files could not be read any more, and the source still listed
        // 28. Retention went on until no snapshot with files was left.
        it("counts what is in the snapshot, not what the source lists", async () => {
            const { log } = captureLogger("error");
            const store = new FakeStore();
            store.names = ["2026-08-07T120000Z", "2026-08-08T120000Z", "2026-08-09T120000Z"];
            const previousStats = async () => ({ filesTransferred: 1, bytesTransferred: 1, totalFiles: 28, deltaBytes: 1 });
            const run = (skippedCount: number, mergedNames = 0) => {
                const transfer = fakeTransfer(makeTransferResult({ status: "warning", stats: makeStats({ totalFiles: 28 }), skippedFiles: ["/a"], skippedCount, mergedNames }));
                return runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store, { log, transfer, previousStats }), { force: true });
            };
            expect((await run(24)).contentCollapse).toEqual({ previousFiles: 28, files: 4 });
            expect(store.calls.some((call) => call.startsWith("remove"))).toBe(false);
            store.names = store.names.filter((name) => name !== SNAP);
            expect((await run(12, 3)).contentCollapse).toEqual({ previousFiles: 28, files: 13 });
            store.names = store.names.filter((name) => name !== SNAP);
            expect((await run(14)).contentCollapse).toBeNull();
            expect(store.names).toEqual([SNAP]);
        });

        it("a shrink inside the threshold prunes normally and reports no collapse", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    previousStats: async () => ({
                        filesTransferred: 5,
                        bytesTransferred: 500,
                        totalFiles: 20,
                        deltaBytes: 500,
                    }),
                    transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 10 }) })),
                }),
            );
            expect(report.contentCollapse).toBeNull();
            expect(store.calls.filter((call) => call.startsWith("remove:")).length).toBeGreaterThan(0);
        });

        it("trips when this run's file count cannot be measured at all, rather than pruning blind", async () => {
            // The read-only sibling (dryRunStats) THROWS on unparsable rsync
            // stats; this path used to score the same input as "no collapse" and
            // go on to delete. A hostile source chooses whether its rsync emits a
            // parsable stats block, so it also chose which branch ran.
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const { log, lines } = captureLogger("error");
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    log,
                    previousStats: async () => ({
                        filesTransferred: 5,
                        bytesTransferred: 500,
                        totalFiles: 1000,
                        deltaBytes: 500,
                    }),
                    transfer: fakeTransfer(makeTransferResult({ stats: null })),
                }),
            );

            expect(report.contentCollapse).toEqual({ previousFiles: 1000, files: null });
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
            expect(lines.some((line) => line.includes("ERROR") && line.includes("could not measure"))).toBe(true);
        });

        it("PAST-dated planted names trip the insertion guard, so retention never runs on a poisoned listing", async () => {
            // The demonstrated bypass of the future-dated guard: the planter
            // picks the timestamp, so it dates each plant one second AFTER a real
            // snapshot. splitFutureSnapshots reports nothing (none are ahead of
            // now), every plant takes its bucket, and the real history is what
            // gets pruned. Counting catches it - this client never back-dates, so
            // the number of names at or below a fixed past point cannot grow.
            const store = new FakeStore();
            store.names = [
                "2026-08-01T000000Z",
                "2026-08-01T000001Z", // planted, one second later
                "2026-08-02T000000Z",
                "2026-08-02T000001Z", // planted
                "2026-08-03T000000Z",
            ];
            const { log, lines } = captureLogger("error");
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    log,
                    previousHistory: async () => ({ newest: "2026-08-03T000000Z", count: 3 }),
                }),
            );

            expect(report.status).toBe("warning");
            expect(report.historyInsertion).toEqual({
                previousNewest: "2026-08-03T000000Z",
                previousCount: 3,
                count: 5,
            });
            // Promoted, but nothing pruned - the real history survives.
            expect(store.names).toContain(SNAP);
            expect(store.calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
            expect(lines.some((line) => line.includes("ERROR") && line.includes("2 older snapshots appeared"))).toBe(true);
            // `backupkit run` mutes the error lines: the report has to say it.
            expect(report.error).toContain("2 older snapshots appeared that this backupkit did not make here - retention skipped");
            // Without its name it prunes every other target as well.
            expect(report.error).toContain("`backupkit prune web --dry-run`");
            expect(report.error).toContain("`backupkit prune web --force`");
        });

        it("asks for the baseline of the archive that it has just listed", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z"];
            const asked: string[][] = [];
            await runTarget(makeTarget(), makeDeps(store, { previousHistory: async (complete) => (asked.push([...complete]), null) }));
            expect(asked.at(-1)).toEqual(["2026-08-01T000000Z", SNAP]);
        });

        it("records how much history existed, so the next run has a baseline to count against", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const report = await runTarget(makeTarget({ retention: null }), makeDeps(store));

            // Two existing plus the one this run promoted.
            expect(report.completeCount).toBe(3);
        });

        it("does not trip when retention has REMOVED names since the mark (a count may shrink, never grow)", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-02T000000Z", "2026-08-03T000000Z"];
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    previousHistory: async () => ({ newest: "2026-08-03T000000Z", count: 9 }),
                }),
            );

            expect(report.historyInsertion).toBeNull();
            expect(store.calls.filter((call) => call.startsWith("remove:")).length).toBeGreaterThan(0);
        });

        it("does not trip on this run's OWN new snapshot, which is newer than the mark", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
            const report = await runTarget(
                makeTarget({ retention: null }),
                makeDeps(store, {
                    previousHistory: async () => ({ newest: "2026-08-03T000000Z", count: 3 }),
                }),
            );

            expect(report.historyInsertion).toBeNull();
        });

        // Older snapshots that no run is known to have made: of this target, or of another one.
        it.each([
            { name: "half of the files were there", stats: { totalFiles: 10, folders: 2, filesTransferred: 4 }, prunes: true },
            { name: "most of them were not", stats: { totalFiles: 10, folders: 2, filesTransferred: 5 }, prunes: false },
            { name: "there is not one file", stats: { totalFiles: 10, folders: 10, filesTransferred: 0 }, prunes: false },
            // What it had copied is not in the count of the run itself.
            { name: "an unfinished run had copied some", stats: { filesTransferred: 0 }, resumed: true, prunes: true },
            { name: "an unfinished run of something else", stats: { filesTransferred: 10 }, resumed: true, prunes: false },
            { name: "a run has counted them", stats: { filesTransferred: 10 }, known: true, prunes: true },
            { name: "there are none", stats: { filesTransferred: 10 }, older: [], prunes: true },
            // `transferred` has no symlinks, no further names of a file and nothing that could not be read, and 10 of the
            // 12 snapshots of another target were deleted under "Success".
            { name: "most of it are symlinks and further names", stats: { totalFiles: 10, folders: 2, filesTransferred: 1, createdFiles: 10, createdFolders: 2 }, prunes: false },
            { name: "only folders are new", stats: { totalFiles: 10, folders: 6, filesTransferred: 0, createdFiles: 6, createdFolders: 6 }, prunes: true },
        ])("the first run goes by what it has in common with them: $name", async ({ stats, resumed, known, older, prunes }) => {
            const store = new FakeStore();
            store.names = older ?? ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const count = store.names.length;
            if (resumed === true) {
                store.partials = ["2026-08-02T060000Z.partial"];
            }
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    previousStats: async () => null,
                    previousHistory: async (_names, { newest = "", strange }) => (strange ? { newest, count: 0 } : null),
                    ours: async (names) => (known === true ? names : []),
                    // The transfer itself says nothing about it: the link can have dropped halfway.
                    estimate: async ({ compare }) => makeStats(compare === true ? stats : {}),
                }),
            );
            expect(report.historyInsertion).toEqual(prunes ? null : { previousNewest: "2026-08-02T000000Z", previousCount: 0, count: 2 });
            expect(store.names).toHaveLength(prunes ? 1 : count + 1);
        });

        // Only that run can tell. The next one finds the first one's snapshot, and has everything in common with it.
        describe("what the first run saw is on record, whatever comes after it", () => {
            const seen = { previousNewest: "2026-08-02T000000Z", previousCount: 0, count: 2 };
            const first = async (break_: (store: FakeStore) => void) => {
                const store = new FakeStore();
                store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
                break_(store);
                const saved: [TargetRunReport, string[]][] = [];
                const report = await runTarget(
                    makeTarget({ retention: { keepLast: 1 } }),
                    makeDeps(store, {
                        previousHistory: async (_names, { newest = "", strange }) => (strange ? { newest, count: 0 } : null),
                        ours: async () => [],
                        estimate: async () => makeStats({ filesTransferred: 10 }),
                        saved: async (early) => void saved.push([early, [...store.names]]),
                    }),
                );
                return { report, saved, names: store.names };
            };

            it("the answer to the promote was lost", async () => {
                const { report } = await first((store) => {
                    store.promote = async () => Promise.reject(new Error("connection reset"));
                });
                expect(report).toMatchObject({ status: "failed", historyInsertion: seen });
            });

            it("the archive could not be listed after it", async () => {
                const { report, names } = await first((store) => {
                    const list = store.listComplete.bind(store);
                    store.listComplete = async () => (store.names.includes(SNAP) ? Promise.reject(new Error("link down")) : list());
                });
                expect(report).toMatchObject({ status: "warning", snapshot: SNAP, historyInsertion: seen });
                expect(report.error).toContain("could not list the snapshots after saving");
                expect(report.error).toContain("no old ones are deleted");
                expect(names).toHaveLength(3);
            });

            it("the process was killed right after it", async () => {
                const { saved } = await first(() => undefined);
                expect(saved[1]).toEqual([expect.objectContaining({ status: "failed", historyInsertion: seen }), ["2026-08-01T000000Z", "2026-08-02T000000Z"]]);
            });

            it("not when somebody emptied the archive meanwhile", async () => {
                const { report } = await first((store) => {
                    const promote = store.promote.bind(store);
                    store.promote = async (name) => {
                        store.names = [];
                        await promote(name);
                    };
                });
                expect(report).toMatchObject({ status: "success", historyInsertion: null, completeCount: 1 });
            });
        });

        it("a first run with no baseline never trips the wire", async () => {
            const store = new FakeStore();
            store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, {
                    previousStats: async () => null,
                    transfer: fakeTransfer(makeTransferResult({ stats: makeStats({ totalFiles: 2, filesTransferred: 1 }) })),
                }),
            );
            expect(report.contentCollapse).toBeNull();
            expect(store.calls.filter((call) => call.startsWith("remove:")).length).toBeGreaterThan(0);
        });

        // rsync exits 0 on the bare mount point of an unplugged disk. The empty
        // snapshot that made was `latest`, and the next run's hard-link base.
        describe("an EMPTY source", () => {
            const empty = makeStats({ totalFiles: 1, filesTransferred: 0, totalTransferredSize: 0 });

            it.each([false, true])("is refused once there is history, --force or not (force: %s)", async (force) => {
                const store = new FakeStore();
                store.names = ["2026-08-01T000000Z"];
                const { log, lines } = captureLogger("error");
                const report = await runTarget(
                    makeTarget({ retention: { keepLast: 1 } }),
                    makeDeps(store, { log, transfer: fakeTransfer(makeTransferResult({ stats: empty })) }),
                    { force },
                );
                expect(report.status).toBe("failed");
                expect(report.reason).toBe("content-collapse");
                expect(store.names).toEqual(["2026-08-01T000000Z"]);
                expect(lines.some((line) => line.includes("the source is EMPTY"))).toBe(true);
            });

            it("is refused before the transfer when the estimate already shows it, keeping what was sent", async () => {
                const store = new FakeStore();
                store.names = ["2026-08-01T000000Z"];
                store.partials = ["2026-08-09T120000Z.partial"];
                const seen: unknown[] = [];
                const report = await runTarget(
                    makeTarget({ minFree: { kind: "bytes", bytes: 1 } }),
                    makeDeps(store, { estimate: async () => empty, transfer: fakeTransfer(makeTransferResult(), seen) }),
                );
                expect(report.reason).toBe("content-collapse");
                expect(seen).toEqual([]);
                expect(store.partials).toEqual([`${SNAP}.partial`]);
            });

            it("is allowed again and again for a source that never had a file in it", async () => {
                const store = new FakeStore();
                store.names = ["2026-08-01T000000Z"];
                const report = await runTarget(
                    makeTarget(),
                    makeDeps(store, {
                        sort: (names) => sortArchive(names, [], store, new Map()),
                        previousStats: async () => ({ filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 }),
                        transfer: fakeTransfer(makeTransferResult({ stats: empty })),
                    }),
                );
                expect(report.status).toBe("warning");
            });

            it("is saved, but as a warning, when there is no history to contradict it", async () => {
                const report = await runTarget(
                    makeTarget(),
                    makeDeps(new FakeStore(), { transfer: fakeTransfer(makeTransferResult({ stats: empty })) }),
                );
                expect(report.status).toBe("warning");
            });
        });
    });

    // A source presenting tens of millions of empty files exhausts the archive
    // filesystem's inodes and breaks every target on it, with bytes to spare.
    it("skips with disk-low on an inode shortfall, and ignores inodes when the store cannot report them", async () => {
        const store = new FakeStore();
        store.freeInodeCount = 1000;
        const target = makeTarget({ minFree: { kind: "bytes", bytes: 0 } });
        const hungry = makeDeps(store, { estimate: fakeEstimate(0, { calls: 0 }, 10_000_000) });
        const report = await runTarget(target, hungry);
        expect(report.status).toBe("skipped");
        expect(report.reason).toBe("disk-low");
        expect(report.error).toContain("free inodes");

        const blind = new FakeStore();
        blind.freeInodeCount = null;
        const unknown = await runTarget(target, makeDeps(blind, { estimate: fakeEstimate(0, { calls: 0 }, 10_000_000) }));
        expect(unknown.status).toBe("success");
    });

    it("a retention failure never demotes a promoted run - it lands in the error field", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const failingRemove = store.remove.bind(store);
        store.remove = async (name: string) => {
            if (name === "2026-08-01T000000Z") {
                throw new Error("remote rm blew up");
            }
            await failingRemove(name);
        };
        const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store));
        expect(report.status).toBe("warning");
        expect(report.error).toContain("retention failed");
        expect(store.names).toContain(SNAP);
    });

    // The oldest goes first, so one locked folder kept every later one: 25
    // snapshots with keepLast 3, until somebody ran `backupkit prune` by hand.
    describe("a snapshot that cannot be deleted", () => {
        const OLD = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z", "2026-08-04T000000Z"];
        /** A run with keepLast 1 over OLD, of which deleting the ones in `stuck` throws `error`. */
        async function pruning(stuck: string[], error: Error, options: Parameters<typeof runTarget>[2] = {}) {
            const store = new FakeStore();
            store.names = [...OLD];
            const remove = store.remove.bind(store);
            store.remove = async (name) => (stuck.includes(name) ? Promise.reject(error) : remove(name));
            const { log, lines } = captureLogger("info");
            const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store, { log }), options);
            return { report, names: store.names, lines: lines.filter((line) => line.includes("prune")) };
        }

        it("does not keep the others, and is named", async () => {
            const { report, names, lines } = await pruning([OLD[0]], new Error("EPERM"));
            expect(names).toEqual([OLD[0], SNAP]);
            expect(report).toMatchObject({ status: "warning", error: `retention failed: ${OLD[0]}: EPERM`, completeCount: 2 });
            expect(lines).toEqual([expect.stringContaining("pruned 3 old snapshots"), expect.stringContaining(`could not prune old snapshots - ${OLD[0]}: EPERM`)]);
        });

        it("is counted with the others that cannot be", async () => {
            const { report, names } = await pruning([OLD[0], OLD[2], OLD[3]], new Error("EPERM"));
            expect(names).toEqual([OLD[0], OLD[2], OLD[3], SNAP]);
            expect(report).toMatchObject({ error: `retention failed: ${OLD[0]}: EPERM, and 2 more`, completeCount: 4 });
        });

        it("ends it when the server is gone, or the run is stopped", async () => {
            for (const error of [new SshError("no route to host"), new Error("killed")]) {
                const stop = new AbortController();
                const store = new FakeStore();
                store.names = [...OLD];
                const asked: string[] = [];
                store.remove = async (name) => {
                    asked.push(name);
                    stop.abort();
                    throw error;
                };
                const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store), error instanceof SshError ? {} : { signal: stop.signal });
                expect(asked).toEqual([OLD[0]]);
                // A stop is nothing that is wrong with the backup, and `status` said so until the next one.
                expect(report).toMatchObject(
                    error instanceof SshError ? { status: "warning", error: `retention failed: ${error.message}`, completeCount: 5 } : { status: "success", error: null, completeCount: 5 },
                );
            }
        });

        it("a stop is looked at before each of them", async () => {
            const stop = new AbortController();
            const store = new FakeStore();
            store.names = [...OLD];
            const { log, lines } = captureLogger();
            const report = await runTarget(
                makeTarget({ retention: { keepLast: 1 } }),
                makeDeps(store, { log, beingRestored: async () => (stop.abort(), null) }),
                { signal: stop.signal },
            );
            expect(store.names).toEqual([...OLD.slice(1), SNAP]);
            expect(report).toMatchObject({ status: "success", error: null, completeCount: OLD.length });
            expect(lines.join("\n")).toContain("stopped before all old snapshots were deleted - the next run does the rest");
        });
    });

    // The snapshot has its final name by then. Reported as FAILED it showed the
    // date of the previous backup, and the next run made the same one again.
    it("a link that drops right after the snapshot was saved leaves a saved backup with a warning", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
        const list = store.listComplete.bind(store);
        store.listComplete = async () => {
            if (store.names.includes(SNAP)) {
                throw new Error("connection closed by remote host");
            }
            return list();
        };
        const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store));
        expect(report).toMatchObject({ status: "warning", reason: null, snapshot: SNAP, completeCount: null });
        expect(report.error).toContain("retention skipped: connection closed by remote host");
        // Without a listing there is nothing to plan over, so nothing is pruned.
        expect(store.names).toEqual(["2026-08-01T000000Z", "2026-08-02T000000Z", SNAP]);
    });

    // `status` had a warning until the next backup, about a listing that Ctrl-C had ended.
    it("a stop right after the snapshot was saved is nothing that is wrong with it", async () => {
        const store = new FakeStore();
        const stop = new AbortController();
        const { log, lines } = captureLogger();
        const list = store.listComplete.bind(store);
        store.listComplete = async () => {
            if (store.names.includes(SNAP)) {
                stop.abort();
                throw new SshError("ssh r was killed by signal SIGTERM", { retriable: true });
            }
            return list();
        };
        const report = await runTarget(makeTarget({ retention: { keepLast: 1 } }), makeDeps(store, { log }), { signal: stop.signal });
        expect(report).toMatchObject({ status: "success", error: null, snapshot: SNAP, completeCount: null });
        expect(lines.join("\n")).toContain("stopped right after the snapshot was saved - the next run deletes the old ones");
        expect(lines.some((line) => line.includes("WARN"))).toBe(false);
    });

    it("graceful abort during the verify pass is aborted, never verify-failed (no false backoff)", async () => {
        const store = new FakeStore();
        const controller = new AbortController();
        // The verify child dies on the shutdown SIGTERM: exec resolves with a
        // signal death exactly when the run's abort signal is set.
        const deps = makeDeps(store, {
            execFn: async () => {
                controller.abort();
                return { exitCode: null, signal: "SIGTERM" as const, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
            },
        });
        const report = await runTarget(makeTarget({ rsync: { ...makeTarget().rsync, verify: true } }), deps, {
            signal: controller.signal,
        });
        expect(report.status).toBe("aborted");
        expect(report.reason).toBe("aborted");
        expect(store.calls.some((call) => call.startsWith("promote"))).toBe(false);
        expect(store.locked).toBe(false);
    });

    it("the estimate pass receives the shutdown signal (dry-run and disk-guard estimates)", async () => {
        const controller = new AbortController();
        const seenSignals: (AbortSignal | undefined)[] = [];
        /** Deps whose estimator spawns through the runner-provided execFn and whose execFn records the signal it got. */
        function signalProbeDeps(store: FakeStore): ReturnType<typeof makeDeps> {
            return makeDeps(store, {
                estimate: async (params) => {
                    await params.execFn?.("rsync", ["--dry-run"], {});
                    return makeStats({ totalTransferredSize: 1 });
                },
                execFn: async (_bin, _args, options) => {
                    seenSignals.push(options?.signal);
                    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
                },
            });
        }
        await runTarget(makeTarget(), signalProbeDeps(new FakeStore()), { dryRun: true, signal: controller.signal });
        await runTarget(makeTarget({ minFree: { kind: "bytes", bytes: 0 } }), signalProbeDeps(new FakeStore()), {
            signal: controller.signal,
        });
        expect(seenSignals).toHaveLength(2);
        expect(seenSignals.every((signal) => signal === controller.signal)).toBe(true);
    });

    it("a signal already aborted reports aborted WITHOUT touching the destination", async () => {
        // A stop in flight must not start a run. It used to acquire the lock
        // and immediately fail out of it - two ssh round-trips of pure risk,
        // and one more chance to leave the lock on the archive, for a pipeline
        // that was never going to transfer a byte.
        const store = new FakeStore();
        const controller = new AbortController();
        controller.abort();
        const deps = makeDeps(store, {
            transfer: fakeTransfer(new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" })),
        });
        const report = await runTarget(makeTarget(), deps, { signal: controller.signal });
        expect(report.status).toBe("aborted");
        expect(report.reason).toBe("aborted");
        expect(report.attempts).toHaveLength(0);
        expect(store.calls).not.toContain("lock");
        expect(store.locked).toBe(false);
    });

    it("an abort DURING the run still reports aborted and still releases the lock", async () => {
        const store = new FakeStore();
        const controller = new AbortController();
        const deps = makeDeps(store, {
            transfer: async () => {
                controller.abort();
                throw new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" });
            },
        });
        const report = await runTarget(makeTarget(), deps, { signal: controller.signal });
        expect(report.status).toBe("aborted");
        expect(report.reason).toBe("aborted");
        expect(store.calls).toContain("lock");
        expect(store.calls).toContain("unlock");
        expect(store.locked).toBe(false);
    });

    it("a transfer failure produces a failed report with the recorded attempts and releases the lock", async () => {
        const store = new FakeStore();
        const deps = makeDeps(store, {
            transfer: fakeTransfer(new TransferError("boom (exit 12)", { exitCode: 12, retriable: true, stderrTail: "x" })),
        });
        const report = await runTarget(makeTarget(), deps);
        expect(report.status).toBe("failed");
        expect(report.error).toContain("boom");
        expect(report.attempts).toHaveLength(1);
        expect(store.locked).toBe(false);
        expect(store.calls).toContain("unlock");
        expect(store.names).toEqual([]);
    });

    it("rethrows LockHeldError (engine policy: live contention aborts the invocation)", async () => {
        const store = new FakeStore();
        store.failLock = new LockHeldError("another backupkit holds it", { pid: 42 });
        await expect(runTarget(makeTarget(), makeDeps(store))).rejects.toThrow(LockHeldError);
    });

    it("dry run: estimate only - no claim, no transfer, no promote", async () => {
        const store = new FakeStore();
        const seen: unknown[] = [];
        const counter = { calls: 0 };
        const report = await runTarget(
            makeTarget({ retention: { keepLast: 1 } }),
            makeDeps(store, { transfer: fakeTransfer(makeTransferResult(), seen), estimate: fakeEstimate(777, counter) }),
            { dryRun: true },
        );
        expect(report.status).toBe("success");
        expect(report.reason).toBe("dry-run");
        expect(report.stats?.deltaBytes).toBe(777);
        expect(counter.calls).toBe(1);
        expect(seen).toHaveLength(0);
        expect(store.calls.some((call) => call.startsWith("claimPartial") || call.startsWith("promote") || call.startsWith("remove"))).toBe(false);
        // A dry run writes nothing, so it must not take the destination lock:
        // taking it made a read-only estimate leave a lock behind, and a remote
        // one has no pid to check - a SIGKILLed dry run blocked the target for
        // the full 24 h TTL.
        expect(store.calls).not.toContain("lock");
    });

    it("dry run: an empty source with backups of it fails, like the run it stands for", async () => {
        const store = new FakeStore();
        store.names = ["2026-08-09T000000Z"];
        const deps = makeDeps(store, { estimate: async () => makeStats({ totalFiles: 1 }) });
        const report = await runTarget(makeTarget(), deps, { dryRun: true });
        expect(report).toMatchObject({ status: "failed", reason: "content-collapse", snapshot: null });
        expect(report.error).toContain("the source is EMPTY");
        store.names = [];
        expect((await runTarget(makeTarget(), deps, { dryRun: true })).status).toBe("success");
    });

    it("dry run: runs even while another backupkit holds the destination lock", async () => {
        const store = new FakeStore();
        store.failLock = new LockHeldError("another backupkit holds it", { pid: 42 });
        const report = await runTarget(makeTarget(), makeDeps(store), { dryRun: true });
        expect(report.status).toBe("success");
        expect(report.reason).toBe("dry-run");
    });

    it("resumes an existing partial (claimPartial reports resumed)", async () => {
        const store = new FakeStore();
        store.partials = ["2026-08-09T110000Z.partial"];
        const { log, lines } = captureLogger();
        const transfer = fakeTransfer(makeTransferResult({ stats: makeStats({ filesTransferred: 0 }) }));
        const report = await runTarget(makeTarget(), makeDeps(store, { log, transfer }));
        expect(report.status).toBe("success");
        expect(lines.some((line) => line.includes("resuming the last unfinished run"))).toBe(true);
        // Its files came with the unfinished run: "nothing had changed" was simply not true.
        expect(lines.some((line) => line.includes("nothing left to copy after the unfinished run"))).toBe(true);
    });
});
