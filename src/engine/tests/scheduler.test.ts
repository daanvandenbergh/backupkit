/**
 * Scheduler tests: the backoff delay table, nextDueAt math, BackoffTracker
 * transition logging, and the tick loop under fake timers (no real sleeps) -
 * due targets in config order, catch-up as one run per missed window, backoff
 * delaying but never stopping a target, stop() ending the loop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LockHeldError, SshError } from "../../shared/errors.js";
import { parseSnapshotName } from "../../shared/snapshot-name.js";
import type { ScheduleSpec } from "../../shared/time.js";
import { deriveBackoff } from "../internal/reports.js";
import {
    BACKOFF_CAP_MS,
    backoffDelayMs,
    BackoffTracker,
    backoffUntil,
    isOverdue,
    nextDueAt,
    REMIND_MS,
    Scheduler,
} from "../internal/scheduler.js";
import type { ReachResult } from "../../ssh/reach.js";
import type { TargetRunReport } from "../types.js";
import { captureLogger, makeTarget } from "./fakes.js";

/** A daily schedule fixture. */
const DAILY: ScheduleSpec = { interval: "day", intervalCount: 1, at: "00:00", on: "mon", dayOfMonth: 1 };

/** An hourly schedule fixture. */
const HOURLY: ScheduleSpec = { ...DAILY, interval: "hour" };

/** A success report fixture for the loop's runTarget seam. */
function report(target: string, status: TargetRunReport["status"], snapshot: string | null): TargetRunReport {
    return {
        runId: `x_${target}`,
        target,
        direction: "pull",
        snapshot,
        status,
        reason: null,
        // Load-bearing: the loop caches a completed run's startedAt as the
        // window it fulfilled (a mirror run has no snapshot name to cache).
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        attempts: [],
        stats: null,
        skippedFiles: [],
        error: null,
    };
}

describe("backoffDelayMs", () => {
    it.each([
        { failures: 0, delay: 0 },
        { failures: 1, delay: 15 * 60_000 },
        { failures: 2, delay: 30 * 60_000 },
        { failures: 3, delay: 60 * 60_000 },
        { failures: 5, delay: 4 * 3_600_000 },
        { failures: 6, delay: BACKOFF_CAP_MS },
        { failures: 10, delay: BACKOFF_CAP_MS },
        { failures: 50, delay: BACKOFF_CAP_MS },
    ])("$failures failures -> $delay ms (6h ceiling absolute)", ({ failures, delay }) => {
        expect(backoffDelayMs(failures)).toBe(delay);
    });
});

describe("nextDueAt", () => {
    const now = new Date("2026-08-10T12:00:00Z");

    it("is now when the window is unfulfilled and the anchor has passed", () => {
        expect(nextDueAt(DAILY, null, null, now).toISOString()).toBe(now.toISOString());
    });

    it("is the next window's anchor when the current window is fulfilled", () => {
        const newest = new Date("2026-08-10T03:00:00Z");
        expect(nextDueAt(DAILY, newest, null, now).toISOString()).toBe("2026-08-11T00:00:00.000Z");
    });

    it("is today's anchor while yesterday's window is fulfilled, and now when it was missed", () => {
        const at1500: ScheduleSpec = { ...DAILY, at: "15:00" };
        expect(nextDueAt(at1500, new Date("2026-08-09T15:00:00Z"), null, now).toISOString()).toBe("2026-08-10T15:00:00.000Z");
        expect(nextDueAt(at1500, new Date("2026-08-09T14:59:59Z"), null, now)).toEqual(now);
        expect(nextDueAt(at1500, null, null, now)).toEqual(now);
    });

    it("an active backoff pushes the due time out", () => {
        const backoffUntil = new Date("2026-08-10T14:30:00Z");
        expect(nextDueAt(DAILY, null, backoffUntil, now).toISOString()).toBe("2026-08-10T14:30:00.000Z");
    });

    it("a backoff already elapsed changes nothing", () => {
        const backoffUntil = new Date("2026-08-10T11:00:00Z");
        expect(nextDueAt(DAILY, null, backoffUntil, now).toISOString()).toBe(now.toISOString());
    });
});

describe("backoffUntil", () => {
    const now = new Date("2026-08-10T12:00:00Z");

    it("is the failure's time plus its delay, and nothing without a failure", () => {
        expect(backoffUntil(2, now, now)?.toISOString()).toBe("2026-08-10T12:30:00.000Z");
        expect(backoffUntil(0, now, now)).toBeNull();
        expect(backoffUntil(3, null, now)).toBeNull();
    });

    // One failure recorded while the clock ran ahead used to stop the target
    // until that date came round, across restarts.
    it("ignores a failure dated in the future", () => {
        expect(backoffUntil(3, new Date("2029-01-01T00:00:00Z"), now)).toBeNull();
        expect(backoffUntil(3, new Date("2026-08-10T12:05:01Z"), now)).toBeNull();
    });

    // A clock that is corrected by three minutes made it try every 30 seconds.
    it("a failure a few minutes ahead still means waiting, and no longer than for one of now", () => {
        expect(backoffUntil(2, new Date("2026-08-10T12:03:00Z"), now)?.toISOString()).toBe("2026-08-10T12:30:00.000Z");
        expect(backoffUntil(1, new Date("2026-08-10T12:05:00Z"), now)?.toISOString()).toBe("2026-08-10T12:15:00.000Z");
    });
});

describe("isOverdue", () => {
    const now = new Date("2026-08-10T12:00:00Z");

    it.each([
        ["never backed up", null, true],
        ["this window's backup is there", "2026-08-10T00:00:10Z", false],
        ["the server was last reached 19 days ago", "2026-07-22T00:00:10Z", true],
        ["dated by a clock that was wrong", "2029-01-01T00:00:00Z", true],
        ["a second ahead of this host's clock", "2026-08-10T12:00:01Z", false],
    ])("%s", (_label, newest, overdue) => {
        expect(isOverdue(DAILY, newest === null ? null : new Date(newest), now)).toBe(overdue);
    });

    it("allows the first six hours of a window, in which a retry may still fix it", () => {
        const yesterday = new Date("2026-08-09T00:00:10Z");
        expect(isOverdue(DAILY, yesterday, new Date("2026-08-10T06:00:00Z"))).toBe(false);
        expect(isOverdue(DAILY, yesterday, new Date("2026-08-10T06:00:01Z"))).toBe(true);
    });
});

describe("BackoffTracker transitions", () => {
    const finished = new Date("2026-08-10T12:00:00Z");

    // "NO successful backup on record" about a history that nobody could read.
    it("does not claim that there never was a backup when the history cannot be read", () => {
        const { log, lines } = captureLogger();
        const tracker = new BackoffTracker(log);
        tracker.unreadable("web");
        tracker.record("web", "failed", finished, finished, "disk away");
        expect(lines[0]).toContain("when it was last backed up is not known, because its run history cannot be read");
        expect(lines[0]).toContain("lastSuccessAt=unknown");
        // What this process knows itself still counts, and so does a later look.
        tracker.record("web", "success", finished);
        expect(tracker.describeLast("web", finished)).toContain("last successful backup was just now");
        tracker.unreadable("api");
        tracker.rehydrate("api", deriveBackoff([]));
        expect(tracker.describeLast("api", finished)).toBe("there is NO successful backup on record");
    });

    it("keeps the reason of the last failure until a backup succeeds", () => {
        const tracker = new BackoffTracker(captureLogger().log);
        expect([tracker.lastErrorFor("web"), tracker.lastErrorAtFor("web")]).toEqual([null, null]);
        tracker.record("web", "failed", finished, finished, "key refused");
        expect([tracker.lastErrorFor("web"), tracker.lastErrorAtFor("web")]).toEqual(["key refused", finished]);
        tracker.record("web", "failed", finished, finished, "disk full");
        expect(tracker.lastErrorFor("web")).toBe("disk full");
        tracker.record("web", "success", finished);
        expect([tracker.lastErrorFor("web"), tracker.lastErrorAtFor("web")]).toEqual([null, null]);
    });

    // "next try in 15m", and nobody tried anything before the next day.
    it("says of a failed extra run that the window has its backup, and not when it is tried again", () => {
        const { log, lines } = captureLogger();
        const tracker = new BackoffTracker(log);
        tracker.record("web", "success", new Date("2026-08-10T03:00:00Z"));
        tracker.record("web", "failed", finished, finished, "link down", true);
        expect(lines[0]).toContain("not backed up this time, but this schedule window has its backup - last successful backup was 9h ago");
        expect(lines[0]).not.toContain("next");
    });

    it("the last backup fulfils no window when it is in an archive that was given up", () => {
        const tracker = new BackoffTracker(captureLogger().log);
        const at = new Date("2026-08-10T03:00:00Z");
        const now = (): unknown[] => [tracker.isStartedOver("web"), tracker.lastSuccessFor("web"), tracker.fulfilledFor("web")];
        expect(now()).toEqual([false, null, null]);
        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: at });
        expect(now()).toEqual([false, at, at]);
        tracker.startOver("web");
        expect(now()).toEqual([true, at, null]);
        tracker.record("web", "failed", finished, finished, "x");
        expect(now()).toEqual([true, at, null]);
        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: at, startedOver: true });
        expect(now()).toEqual([true, at, null]);
        // The old one is back, with the backup of this window. That is news, also when nothing had failed.
        expect(tracker.sawBackup("web", at, false)).toBe(false);
        expect(now()).toEqual([true, at, null]);
        expect(tracker.sawBackup("web", at, true)).toBe(true);
        expect(now()).toEqual([false, at, at]);
        expect(tracker.sawBackup("web", at, true)).toBe(false);
        tracker.startOver("web");
        tracker.record("web", "success", finished);
        expect(now()).toEqual([false, finished, finished]);
        tracker.startOver("api");
        expect([tracker.isStartedOver("api"), tracker.lastSuccessFor("api")]).toEqual([true, null]);
    });

    // Pinned: a failure dated after the tracker's own clock starts no backoff.
    beforeEach(() => {
        vi.useFakeTimers({ now: new Date("2026-08-10T13:00:00Z") });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** The one line a recorded failure logs, or "" when it logged nothing. */
    function failureLine(history: { lastSuccessAt: Date | null; failures: number }): string {
        const { log, lines } = captureLogger("debug");
        const tracker = new BackoffTracker(log);
        tracker.rehydrate("web", {
            ...deriveBackoff([]),
            consecutiveFailures: history.failures,
            lastSuccessAt: history.lastSuccessAt,
        });
        tracker.record("web", "failed", finished);
        expect(lines).toHaveLength(1);
        return lines[0];
    }

    // The field report: weeks of failures in the log, none of which said that
    // the last good backup was weeks old. EVERY failure has to answer that.
    it.each([
        // The retry is scheduled and yesterday's backup is there: nobody has to act.
        { failures: 0, level: "WARN", says: "not backed up this time, next try in 15m" },
        { failures: 1, level: "WARN", says: "not backed up this time, failed 2 times in a row, next try in 30m" },
        // The retries are plainly not working.
        { failures: 2, level: "ERROR", says: "NOT BACKED UP, failed 3 times in a row, next try in 1h" },
        { failures: 8, level: "ERROR", says: "NOT BACKED UP, failed 9 times in a row, next try in 6h" },
    ])("failure $failures+1 logs one $level line with the last success and the next try", ({ failures, level, says }) => {
        const line = failureLine({ failures, lastSuccessAt: new Date("2026-08-09T12:00:00Z") });
        expect(line).toContain(` ${level} `);
        expect(line).toContain(says);
        expect(line).toContain("last successful backup was 1d ago (2026-08-09T12:00:00Z)");
    });

    it("the very FIRST failure is an error when there is no backup to fall back on", () => {
        const line = failureLine({ failures: 0, lastSuccessAt: null });
        expect(line).toContain(" ERROR ");
        expect(line).toContain("NOT BACKED UP, next try in 15m - there is NO successful backup on record");
    });

    it("a completed run clears the failures silently and becomes the last success", () => {
        for (const status of ["success", "warning"] as const) {
            const { log, lines } = captureLogger("debug");
            const tracker = new BackoffTracker(log);
            tracker.record("web", "failed", finished);
            const count = lines.length;
            const started = new Date("2026-08-10T12:15:00Z");
            tracker.record("web", status, new Date("2026-08-10T12:40:00Z"), started);
            expect(tracker.failuresFor("web")).toBe(0);
            expect(tracker.untilFor("web")).toBeNull();
            // The start time, which is what the reports record too.
            expect(tracker.lastSuccessFor("web")).toEqual(started);
            tracker.record("web", "skipped", finished);
            tracker.record("web", "aborted", finished);
            expect(lines).toHaveLength(count);
            expect(tracker.lastSuccessFor("web")).toEqual(started);
        }
    });

    it("a backup seen in the archive counts, but never moves the last success backwards", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        expect(tracker.lastSuccessFor("web")).toBeNull();
        const newer = new Date("2026-08-09T00:00:00Z");
        tracker.sawBackup("web", newer);
        tracker.sawBackup("web", new Date("2026-08-01T00:00:00Z"));
        expect(tracker.lastSuccessFor("web")).toEqual(newer);
    });

    it("this window's backup in the archive settles the failures before it, whoever made it", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        tracker.rehydrate("web", { ...deriveBackoff([]), consecutiveFailures: 7, lastFailedAt: finished, lastError: "no answer" });
        const older = new Date("2026-08-09T00:00:00Z");
        // An older window's backup proves nothing about the failures since.
        expect(tracker.sawBackup("web", older)).toBe(false);
        expect(tracker.failuresFor("web")).toBe(7);
        expect(tracker.sawBackup("web", finished, true)).toBe(true);
        expect([tracker.failuresFor("web"), tracker.untilFor("web"), tracker.lastErrorFor("web")]).toEqual([0, null, null]);
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
        // Nothing left to settle: nothing to put on record a second time.
        expect(tracker.sawBackup("web", finished, true)).toBe(false);
    });

    it("this window's backup is news when nothing on record knew of it, with no failure to settle", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        expect(tracker.sawBackup("web", finished, true)).toBe(true);
        expect(tracker.sawBackup("web", finished, true)).toBe(false);
        // Known from this host's own report: the same run, in milliseconds.
        const own = new BackoffTracker(captureLogger("error").log);
        own.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: new Date(finished.getTime() + 321) });
        expect(own.sawBackup("web", finished, true)).toBe(false);
    });

    it("a backup dated in the future never replaces a real one, and a real one always replaces it", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        const ahead = new Date("2029-01-01T00:00:00Z");
        tracker.sawBackup("web", ahead);
        tracker.sawBackup("web", finished);
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
        tracker.sawBackup("web", ahead);
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
    });

    it("reading the history again keeps a last success only the archive knew of", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        tracker.sawBackup("web", finished);
        tracker.rehydrate("web", deriveBackoff([]));
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
        // Also after a failure and a run of its own, and not once it is known to be empty.
        tracker.record("web", "failed", finished);
        tracker.record("web", "success", new Date(finished.getTime() + 60_000));
        tracker.rehydrate("web", deriveBackoff([]));
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
        tracker.disown("web");
        tracker.rehydrate("web", deriveBackoff([]));
        expect(tracker.lastSuccessFor("web")).toBeNull();
    });

    // Another process had deleted the snapshot, and its run from the reports. This
    // one kept the later date, and made no backup in the window of that day.
    it("reading the history again takes back a last success that is no longer in it, unless it could not be written", () => {
        const tracker = new BackoffTracker(captureLogger("error").log, () => finished);
        const real = new Date(finished.getTime() - 86_400_000);
        tracker.record("web", "success", finished);
        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: real }, true);
        expect(tracker.lastSuccessFor("web")).toEqual(finished);
        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: real });
        expect(tracker.lastSuccessFor("web")).toEqual(real);
    });

    it("a backup in the archive that is dated in the future is forgotten for good, before that time comes", () => {
        let now = new Date("2026-08-12T10:00:00Z");
        const tracker = new BackoffTracker(captureLogger("error").log, () => now);
        tracker.sawBackup("web", now);
        for (const clock of ["2026-08-11T10:00:00Z", "2026-08-12T11:00:00Z"]) {
            now = new Date(clock);
            tracker.rehydrate("web", deriveBackoff([]));
            expect(tracker.lastSuccessFor("web")).toBeNull();
        }
    });

    it("aborted and skipped never change the failure count", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        tracker.record("web", "failed", finished);
        tracker.record("web", "skipped", finished);
        tracker.record("web", "aborted", finished);
        expect(tracker.failuresFor("web")).toBe(1);
        expect(tracker.untilFor("web")?.toISOString()).toBe("2026-08-10T12:15:00.000Z");
    });

    it("a target that is to be tried now does not wait, until it was tried", () => {
        const { log } = captureLogger("error");
        const tracker = new BackoffTracker(log, () => finished);
        const failing = { ...deriveBackoff([]), consecutiveFailures: 3, lastFailedAt: finished, lastError: "no key" };
        tracker.rehydrate("web", failing);
        expect(tracker.untilFor("web")).not.toBeNull();
        tracker.tryNow("web");
        // Also when the reports, which still say the same, are read again; and a run that was stopped has not tried it.
        tracker.rehydrate("web", failing);
        tracker.record("web", "aborted", finished);
        tracker.record("web", "skipped", finished);
        expect([tracker.triesNow("web"), tracker.untilFor("web"), tracker.failuresFor("web")]).toEqual([true, null, 3]);
        expect(tracker.triesNow("db")).toBe(false);
        tracker.record("web", "failed", finished);
        expect([tracker.triesNow("web"), tracker.untilFor("web")]).toEqual([false, new Date(finished.getTime() + backoffDelayMs(4))]);
        tracker.tryNow("web");
        tracker.record("web", "success", finished);
        expect([tracker.triesNow("web"), tracker.untilFor("web")]).toEqual([false, null]);
    });

    it("rehydrates from a derived report history", () => {
        const tracker = new BackoffTracker(captureLogger("error").log);
        tracker.rehydrate(
            "web",
            deriveBackoff([
                report("web", "failed", null),
                report("web", "failed", null),
            ].map((r) => ({ ...r, finishedAt: "2026-08-10T12:00:00.000Z" }))),
        );
        expect(tracker.failuresFor("web")).toBe(2);
        expect(tracker.untilFor("web")?.toISOString()).toBe("2026-08-10T12:30:00.000Z");
    });
});

describe("Scheduler loop (fake timers)", () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: new Date("2026-08-10T12:00:00Z") });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** Build a loop over the given targets recording every runTarget call. */
    function makeLoop(params: {
        targets: ReturnType<typeof makeTarget>[];
        newest?: Record<string, string | null>;
        outcome?: (target: string) => TargetRunReport;
        lastFulfilledAt?: (target: ReturnType<typeof makeTarget>) => Promise<Date | null>;
        reachable?: (target: ReturnType<typeof makeTarget>) => Promise<ReachResult>;
        /** Seeds every target's last success, as the engine does from the reports. */
        lastSuccessAt?: Date;
        /** Seeds every target's inherited failure streak. */
        failures?: { count: number; at: Date; error: string; errorAt?: Date };
        /** What reading the run reports again puts into the tracker. */
        refresh?: (tracker: BackoffTracker) => unknown;
        startedOver?: () => boolean;
        /** Whether what a target failed on has been repaired. */
        repaired?: (target: string) => boolean;
        /** Reported before the loop started. */
        saidAt?: ReadonlyMap<string, number>;
    }): {
        scheduler: Scheduler;
        runs: string[];
        tracker: BackoffTracker;
        recorded: TargetRunReport[];
        lines: string[];
    } {
        const { log, lines } = captureLogger("debug");
        const tracker = new BackoffTracker(log);
        for (const target of params.targets) {
            tracker.rehydrate(target.name, {
                ...deriveBackoff([]),
                lastSuccessAt: params.lastSuccessAt ?? null,
                consecutiveFailures: params.failures?.count ?? 0,
                lastFailedAt: params.failures?.at ?? null,
                lastError: params.failures?.error ?? null,
                lastErrorAt: params.failures?.errorAt ?? params.failures?.at ?? null,
            });
        }
        const runs: string[] = [];
        const recorded: TargetRunReport[] = [];
        const scheduler = new Scheduler({
            targets: params.targets,
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            reachable: params.reachable,
            refresh: async () => Number(params.refresh?.(tracker) ?? 0),
            startedOver: async () => params.startedOver?.() ?? false,
            repaired: async (target) => params.repaired?.(target.name) ?? false,
            saidAt: params.saidAt,
            // `newest` stays snapshot-NAMED in these fixtures (that is what a
            // snapshot target's store answers with); the engine's own parse to a
            // Date is mirrored here.
            lastFulfilledAt:
                params.lastFulfilledAt ??
                (async (target) => {
                    const name = params.newest?.[target.name] ?? null;
                    return name === null ? null : parseSnapshotName(name);
                }),
            runTarget: async (target) => {
                runs.push(target.name);
                const result = params.outcome?.(target.name) ?? report(target.name, "success", "2026-08-10T120000Z");
                tracker.record(target.name, result.status, new Date());
                return result;
            },
            // Mirrors the engine's wiring: persist the report, then feed backoff.
            recordOutcome: async (target, status, reason, error) => {
                const persisted = { ...report(target.name, status, null), reason, error };
                recorded.push(persisted);
                tracker.record(target.name, status, new Date(persisted.finishedAt));
            },
        });
        return { scheduler, runs, tracker, recorded, lines };
    }

    it("first tick runs due targets sequentially in config order; a fulfilled window does not rerun", async () => {
        const a = makeTarget({ name: "aaa", schedule: HOURLY });
        const b = makeTarget({ name: "bbb", schedule: HOURLY });
        const { scheduler, runs } = makeLoop({ targets: [a, b] });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual(["aaa", "bbb"]);
        // Next tick, same window: cache says fulfilled, nothing runs.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(runs).toEqual(["aaa", "bbb"]);
        scheduler.stop();
        await loop;
    });

    it("catch-up after many missed windows is exactly one run (window comparison, not a replay queue)", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, runs } = makeLoop({
            targets: [target],
            newest: { web: "2026-08-10T050000Z" }, // 7 windows ago
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual(["web"]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(runs).toEqual(["web"]);
        scheduler.stop();
        await loop;
    });

    it("runs again when the window advances", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, runs } = makeLoop({ targets: [target] });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual(["web"]);
        // Advance past the next hour boundary (12:00 -> 13:00).
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(runs).toEqual(["web", "web"]);
        scheduler.stop();
        await loop;
    });

    // The laptop that is shut every evening at 22:00: from midnight on, the
    // window it missed was forgotten and nothing said so.
    it("a window missed while the machine slept runs as soon as it is awake, past midnight too", async () => {
        const target = makeTarget({ name: "web", schedule: { ...DAILY, at: "22:00" } });
        const { scheduler, runs } = makeLoop({ targets: [target], newest: { web: "2026-08-09T220000Z" } });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual([]);
        // Asleep from 12:00 to 09:00 the next day: no timer fires, the clock moves.
        vi.setSystemTime(new Date("2026-08-11T09:00:00Z"));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(runs).toEqual(["web"]);
        scheduler.stop();
        await loop;
    });

    // The clock was a day ahead for one backup. `prune --force`, in another
    // process, deleted that one, and on its date nothing was backed up or said.
    it.each([
        ["before its window, while the failed runs are waited out", "2026-08-11T23:10:00Z", "2026-08-12T01:45"],
        // Five minutes early: up to there it is an ordinary correction of the clock.
        ["in its window", "2026-08-12T05:00:00Z", "2026-08-12T09:55"],
    ])("a last backup dated in the future that is deleted %s is not taken for the backup of that day", async (_when, deletedAt, backedUpAt) => {
        const wrong = new Date("2026-08-12T10:00:00Z");
        const archive = [new Date("2026-08-10T10:00:00Z"), wrong];
        let clockIsRight = false;
        /** The snapshots that are there by now, oldest first. */
        const there = (): Date[] => archive.filter((at) => at !== wrong || !clockIsRight || Date.now() < Date.parse(deletedAt)).sort((x, y) => Number(x) - Number(y));
        const asked: string[] = [];
        vi.setSystemTime(new Date("2026-08-12T10:01:00Z"));
        const { scheduler, runs } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: DAILY })],
            lastFulfilledAt: async () => {
                asked.push(new Date().toISOString().slice(0, 16));
                return there().at(-1) ?? null;
            },
            // As a run answers it while a snapshot is newer than the clock.
            outcome: () => {
                if (Number(there().at(-1)) > Date.now()) {
                    return report("web", "failed", null);
                }
                archive.push(new Date());
                return report("web", "success", null);
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual([]);
        // It is set right, and the runs of that day fail.
        vi.setSystemTime(new Date("2026-08-11T12:00:00Z"));
        clockIsRight = true;
        await vi.advanceTimersByTimeAsync(24 * 3_600_000);
        expect(archive.slice(2).map((at) => at.toISOString().slice(0, 16))).toEqual([backedUpAt]);
        // Not on every tick: on a push target each of these is a connection.
        expect(asked.length).toBeLessThan(6);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    // Only the reports tell it, which cost nothing to read. Once in a window was
    // too little: in the window of the `prune` nothing was backed up, or said.
    it("a last backup dated in the future that another process deletes is noticed on the next tick", async () => {
        const archive = [new Date("2026-08-09T10:00:00Z"), new Date("2026-08-10T20:00:00Z")];
        const asked: string[] = [];
        const { scheduler, runs } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: DAILY })],
            lastFulfilledAt: async () => {
                asked.push(new Date().toISOString().slice(11, 16));
                return archive.at(-1) as Date;
            },
            // The last success in the reports is the real one, also while the other is there.
            refresh: (tracker) => {
                tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: archive[0] });
                return archive.length - 1;
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(3_600_000);
        // Once more when the date was seen to be ahead.
        expect([runs, asked]).toEqual([[], ["12:00", "12:00"]]);
        archive.pop();
        await vi.advanceTimersByTimeAsync(30_000);
        expect([runs, asked]).toEqual([["web"], ["12:00", "12:00", "13:00"]]);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    it("backoff delays a failing target but never stops it", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, runs } = makeLoop({
            targets: [target],
            outcome: (name) => report(name, "failed", null),
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual(["web"]);
        // Within the 15-minute backoff: nothing.
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(runs).toEqual(["web"]);
        // Past the backoff: retried (still the same unfulfilled window).
        await vi.advanceTimersByTimeAsync(6 * 60_000);
        expect(runs).toEqual(["web", "web"]);
        scheduler.stop();
        await loop;
    });

    it.each([
        ["an extra run by hand failed after this window's backup", "2026-08-10T12:00:00Z", 0],
        ["this window has no backup", "2026-08-10T11:00:00Z", 1],
    ])("an inherited backoff is only news while the target is due: %s", async (_, lastSuccessAt, lines) => {
        const made = makeLoop({
            targets: [makeTarget({ name: "web", schedule: HOURLY })],
            lastSuccessAt: new Date(lastSuccessAt),
            failures: { count: 1, at: new Date(), error: "key refused" },
        });
        const loop = made.scheduler.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(made.runs).toEqual([]);
        expect(made.lines.filter((line) => line.includes("key refused"))).toHaveLength(lines);
        made.scheduler.stop();
        await loop;
    });

    it("a target whose due-check LISTING fails backs off - it is not re-listed every tick", async () => {
        // Regression: an unreachable remote made the due-check ssh listing fail
        // on every 30s tick, spamming a failure and driving the count past the
        // ceiling because backoff was checked only AFTER the listing. Now backoff
        // gates the listing too, so an unreachable target is probed on its
        // backoff schedule, not every tick.
        const target = makeTarget({ name: "web", schedule: HOURLY });
        let listCalls = 0;
        const { scheduler, runs, recorded } = makeLoop({
            targets: [target],
            lastFulfilledAt: async () => {
                listCalls++;
                throw new Error("ssh: host unreachable");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        // First tick: listed once, fails, recorded failed, backoff engages.
        expect(listCalls).toBe(1);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].status).toBe("failed");
        expect(runs).toEqual([]); // never reached runTarget
        // Within the 15-minute backoff: NOT re-listed (the bug re-listed ~20x).
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(listCalls).toBe(1);
        // Past the backoff: probed again - backoff delays, never stops.
        await vi.advanceTimersByTimeAsync(6 * 60_000);
        expect(listCalls).toBe(2);
        scheduler.stop();
        await loop;
    });

    it("disabled targets never run", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY, enabled: false });
        const { scheduler, runs } = makeLoop({ targets: [target] });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual([]);
        scheduler.stop();
        await loop;
    });

    it("lock contention is a warn-and-skip, not a crash", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log, lines } = captureLogger("warn");
        const tracker = new BackoffTracker(log);
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => null,
            runTarget: async () => {
                throw new LockHeldError("another backupkit holds it");
            },
            recordOutcome: async () => undefined,
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(lines.some((line) => line.includes("the archive is locked"))).toBe(true);
        scheduler.stop();
        await loop;
    });

    it("a window-skip report drops the stale newest cache: re-list once, no per-tick pipeline storm", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log } = captureLogger("error");
        const tracker = new BackoffTracker(log);
        const runs: string[] = [];
        let listCalls = 0;
        // Another writer (a manual `backupkit run`) creates the current window's
        // snapshot behind the daemon's back: the store answers with it, but the
        // daemon's cache still says "nothing complete".
        let newest: string | null = null;
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => {
                listCalls += 1;
                return newest === null ? null : parseSnapshotName(newest);
            },
            runTarget: async () => {
                runs.push("web");
                return { ...report("web", "skipped", null), reason: "window" };
            },
            recordOutcome: async () => undefined,
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        // First tick: stale cache says due, the pipeline detects the fulfilled window.
        expect(runs).toEqual(["web"]);
        newest = "2026-08-10T120100Z"; // the other writer's snapshot, current window
        await vi.advanceTimersByTimeAsync(30_000);
        // The skip invalidated the cache: this tick re-listed instead of re-running.
        expect(listCalls).toBe(2);
        expect(runs).toEqual(["web"]);
        await vi.advanceTimersByTimeAsync(30_000);
        // And the refreshed cache keeps the target quiet for the rest of the window.
        expect(runs).toEqual(["web"]);
        expect(listCalls).toBe(2);
        scheduler.stop();
        await loop;
    });

    // `run web --force` onto a new disk, next to a running `start`, and its link dropped: a month without a backup on a monthly schedule.
    it("goes on with a new archive that somebody has begun by hand in a window that had its backup", async () => {
        const made = new Date("2026-08-10T11:00:00Z");
        let looks = 0;
        let asked = 0;
        let begun = false;
        const { scheduler, runs } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: DAILY })],
            lastSuccessAt: made,
            lastFulfilledAt: async () => (begun ? null : made),
            startedOver: () => {
                looks += 1;
                return begun;
            },
            refresh: (tracker) => {
                asked += 1;
                if (begun) {
                    tracker.startOver("web");
                }
            },
            outcome: () => ((begun = false), report("web", "success", null)),
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(runs).toEqual([]);
        // Not at every tick. And the archive is left alone: next to a dead share each of these took ten seconds.
        expect([looks > 6, looks < 14, asked]).toEqual([true, true, 0]);
        begun = true;
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
        expect(runs).toEqual(["web"]);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(runs).toEqual(["web"]);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    it("nor is it silent about such a target when the server is away", async () => {
        const { scheduler, runs, tracker, lines } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: DAILY })],
            lastSuccessAt: new Date("2026-08-10T11:00:00Z"),
            lastFulfilledAt: async () => null,
            reachable: async () => ({ ok: false, failure: "unreachable", detail: "no answer" }),
        });
        tracker.startOver("web");
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(lines.filter((line) => line.includes("not reachable"))).toHaveLength(1);
        expect(runs).toEqual([]);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    it("such a run that failed is waited out like any other, and says so in a process that has just started", async () => {
        let looks = 0;
        const { scheduler, runs, tracker, lines } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: DAILY })],
            lastSuccessAt: new Date("2026-08-10T11:00:00Z"),
            failures: { count: 1, at: new Date(Date.now() - 5 * 60_000), error: "link down" },
            lastFulfilledAt: async () => null,
            refresh: () => void (looks += 1),
        });
        tracker.startOver("web");
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(lines.join("")).toContain("NOT BACKED UP, next try in 10m - last successful backup was");
        // Somebody can make the backup by hand meanwhile, so it looks at every tick.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(runs).toEqual([]);
        expect(looks).toBeGreaterThanOrEqual(10);
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
        expect(runs).toEqual(["web"]);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    it.each([false, true])("a backup that somebody made by hand is that of the window, unless it is in an archive that was given up since (%s)", async (startedOver) => {
        const { scheduler, runs } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: HOURLY })],
            lastFulfilledAt: async () => new Date(),
            refresh: (tracker) => {
                tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: new Date(), startedOver });
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        const { newestCache } = scheduler as unknown as { newestCache: Map<string, Date> };
        // The window after it, before anybody has looked again.
        newestCache.set("web", new Date(Date.now() - 2 * 3_600_000));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(runs).toEqual(startedOver ? ["web"] : []);
        scheduler.stop();
        await vi.advanceTimersByTimeAsync(0);
        await loop;
    });

    // Regression: an offline laptop dialled every due target, burned three ssh
    // retries and a 60 s timeout each, and recorded a FAILED RUN worded exactly
    // like a revoked key - a night of dropped Wi-Fi produced a wall of ERROR
    // lines and drove the backoff to its 6 h ceiling, so the backup that could
    // finally run when the link returned was still hours from being attempted.
    it("an unreachable backup server skips the target: one warn, no report, no backoff", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        let reachable = false;
        let probes = 0;
        const { scheduler, runs, tracker, recorded, lines } = makeLoop({
            targets: [target],
            reachable: async () => {
                probes += 1;
                return reachable
                    ? { ok: true, failure: null, detail: "" }
                    : { ok: false, failure: "no-link", detail: "this machine has no network interface up" };
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual([]);
        // Not a failed run: nothing was learned about the target.
        expect(recorded).toEqual([]);
        expect(tracker.failuresFor("web")).toBe(0);
        expect(tracker.untilFor("web")).toBeNull();
        const warned = lines.filter((line) => line.includes("not reachable"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain("WARN");
        expect(warned[0]).toContain("kind=no-link");
        // The outage is logged on its EDGES: ten more ticks stay silent.
        for (let i = 0; i < 10; i += 1) {
            await vi.advanceTimersByTimeAsync(30_000);
        }
        expect(probes).toBeGreaterThan(1);
        expect(lines.filter((line) => line.includes("not reachable"))).toHaveLength(1);
        expect(warned[0]).toContain("there is NO successful backup on record");
        expect(lines.filter((line) => line.includes("ERROR"))).toEqual([]);

        // And with no backoff to serve, the FIRST tick after the network
        // returns runs the window that was missed.
        reachable = true;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(runs).toEqual(["web"]);
        expect(lines.filter((line) => line.includes("reachable again"))).toHaveLength(1);
        scheduler.stop();
        await loop;
    });

    // The probe may only DELAY a backup. An answering-but-refusing host, or any
    // inconclusive probe, must pass so the real condition still reaches ssh and
    // its classifier - a wrong "unreachable" silently stops backups, which is
    // worse than every log line it would save.
    it("a reachable probe never suppresses a real failure", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, recorded, lines } = makeLoop({
            targets: [target],
            reachable: async () => ({ ok: true, failure: null, detail: "" }),
            lastFulfilledAt: async () => {
                throw new Error("ssh: Permission denied (publickey).");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].status).toBe("failed");
        // A permanent cause keeps its ERROR level - this is the line that must
        // still stand out once the network noise is gone.
        const failure = lines.filter((line) => line.includes("could not list the snapshots"));
        expect(failure).toHaveLength(1);
        expect(failure[0]).toContain("ERROR");
        scheduler.stop();
        await loop;
    });

    // The sibling of the rule above: a due check that failed for a TRANSIENT
    // reason is a warning, not an error. It still records a failed run (the
    // backoff has to space the retries out), but the level says who has to act.
    it("a transient due-check failure logs at warn; the run is still recorded as failed", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, recorded, tracker, lines } = makeLoop({
            targets: [target],
            lastSuccessAt: new Date("2026-08-10T11:00:00Z"),
            lastFulfilledAt: async () => {
                throw new SshError("ssh web timed out after 60000ms", { retriable: true });
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].status).toBe("failed");
        expect(tracker.failuresFor("web")).toBe(1);
        expect(lines.filter((line) => line.includes("ERROR"))).toEqual([]);
        const warned = lines.filter((line) => line.includes("could not reach the backup server"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain("WARN");
        scheduler.stop();
        await loop;
    });

    // Regression: the due check's listing is an ssh round-trip for a push
    // target, so archive host down / key revoked / jail script renamed all land
    // in its catch - which logged a warn and continued BEFORE runTarget, so no
    // report was ever written. consecutiveFailures stayed 0, backoff never
    // engaged, and `status` kept reporting the last success while nothing ran.
    it("a failing due check is recorded as a failed run and climbs the failure count", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, runs, tracker, recorded } = makeLoop({
            targets: [target],
            lastFulfilledAt: async () => {
                throw new Error("ssh: connect to host archive port 22: Connection refused");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(runs).toEqual([]);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].status).toBe("failed");
        expect(recorded[0].reason).toBe("due-check-failed");
        expect(recorded[0].error).toContain("Connection refused");
        expect(tracker.failuresFor("web")).toBe(1);
        // And the failure now delays the retry instead of hammering every tick.
        expect(tracker.untilFor("web")).not.toBeNull();
        scheduler.stop();
        await loop;
    });

    // Regression: the sibling of the due-check catch above logged "target run
    // threw unexpectedly" and wrote NO report, so the identical silent failure
    // was still live on that path - reachable whenever the local rsync becomes
    // unusable (uninstalled, downgraded below the 3.2.5 floor, sandboxed away by
    // ProtectSystem=strict), when the report write itself fails, or on any
    // unexpected throw. Demonstrated with a throwing rsync probe: three ticks
    // logged an error each and the persisted state still read lastResult
    // "success", consecutiveFailures 0.
    it("an unexpected throw out of runTarget is recorded as a failed run too", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, tracker, recorded } = makeLoop({
            targets: [target],
            outcome: () => {
                throw new Error("rsync 3.1.3 is below the 3.2.5 floor");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(recorded).toHaveLength(1);
        expect(recorded[0].status).toBe("failed");
        // Distinguishable from the due-check path.
        expect(recorded[0].reason).toBe("run-threw");
        expect(recorded[0].error).toContain("3.2.5 floor");
        expect(tracker.failuresFor("web")).toBe(1);
        expect(tracker.untilFor("web")).not.toBeNull();
        scheduler.stop();
        await loop;
    });

    // The field report this whole change came from: a leaked lock blocked one
    // target for 24 h and the daemon logged the identical warn line on every
    // 30 s tick - hundreds of them, none with anything in it to act on. The
    // reachability path next door has been edge-triggered for exactly this
    // reason since it was written; the lock path never got the same treatment.
    it("a lock held for many ticks logs ONCE, then escalates with the command that clears it", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log, lines } = captureLogger("info");
        const tracker = new BackoffTracker(log);
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => null,
            runTarget: async () => {
                throw new LockHeldError("another backupkit holds it (created 2026-08-24T09:12:23Z)");
            },
            recordOutcome: async () => undefined,
        });
        const loop = scheduler.start();
        for (let tick = 0; tick < 25; tick += 1) {
            await vi.advanceTimersByTimeAsync(30_000);
        }
        scheduler.stop();
        await loop;

        const skips = lines.filter((line) => line.includes("the archive is locked"));
        expect(skips).toHaveLength(1);
        const escalations = lines.filter((line) => line.includes("NOT BACKED UP"));
        expect(escalations).toHaveLength(1);
        expect(escalations[0]).toContain("ERROR");
        expect(escalations[0]).toContain("`backupkit unlock web` says who holds it, and clears it when that one is gone");
        expect(escalations[0]).toContain("there is NO successful backup on record");
    });

    // What actually happened: one leaked lock, one warning, one error an hour
    // later, and then 25 days of silence while nothing was backed up. A target
    // that is due and blocked has to keep saying so, whatever blocks it.
    describe("a target that stays behind keeps saying so", () => {
        const LAST = new Date("2026-08-09T12:00:00Z");
        const errors = (lines: string[]): string[] => lines.filter((line) => line.includes(" ERROR ") && line.includes("NOT BACKED UP"));

        /** Run the loop for `ms`, then stop it. */
        async function runFor(scheduler: Scheduler, ms: number): Promise<void> {
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(ms);
            scheduler.stop();
            await loop;
        }

        it.each([
            {
                blocked: "a held lock",
                over: {
                    outcome: () => {
                        throw new LockHeldError("held by another");
                    },
                },
                why: "held by another",
            },
            {
                blocked: "an unreachable server",
                over: { reachable: async () => ({ ok: false as const, failure: "unreachable" as const, detail: "no answer" }) },
                why: "no answer",
            },
            {
                blocked: "a full disk",
                over: { outcome: (name: string) => ({ ...report(name, "skipped", null), reason: "disk-low" as const, error: "need 9 bytes" }) },
                why: "need 9 bytes",
            },
        ])("$blocked: an error at least every REMIND_MS, with the last success and the reason", async ({ over, why }) => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                ...over,
            });
            await runFor(scheduler, 3 * REMIND_MS + 3_600_000);
            const reminders = errors(lines).filter((line) => line.includes(why));
            expect(reminders.length).toBeGreaterThanOrEqual(3);
            expect(reminders.length).toBeLessThanOrEqual(5);
            expect(reminders.at(-1)).toContain("last successful backup was 1d 18h ago (2026-08-09T12:00:00Z)");
        });

        // NTP corrects a clock that ran ahead: the last line is then dated in
        // the future, and "at most every 6 hours" meant silence until that date.
        it("a clock that is set back does not silence the reminders", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                reachable: async () => ({ ok: false, failure: "unreachable", detail: "no answer" }),
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(0);
            expect(errors(lines)).toHaveLength(0);
            vi.setSystemTime(new Date("2026-08-10T02:00:00Z"));
            await vi.advanceTimersByTimeAsync(30_000);
            expect(errors(lines)).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(errors(lines)).toHaveLength(1);
            scheduler.stop();
            await loop;
        });

        // Each new reason is a warning of its own, and each one used to put the
        // next error off by another 6 h: 13 h without one, measured.
        it("a target whose reason keeps changing still gets its error every REMIND_MS", async () => {
            const start = Date.now();
            /** Offline and locked by turns, every two hours. */
            const offline = (): boolean => Math.floor((Date.now() - start) / 7_200_000) % 2 === 1;
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastSuccessAt: LAST,
                reachable: async () =>
                    offline() ? { ok: false, failure: "unreachable", detail: "no answer" } : { ok: true, failure: null, detail: "" },
                outcome: () => {
                    throw new LockHeldError(`held since ${Math.floor((Date.now() - start) / 480_000)}`);
                },
            });
            await runFor(scheduler, 4 * REMIND_MS + 60_000);
            expect(errors(lines).length).toBeGreaterThanOrEqual(4);
        });

        // `start` after a reboot inherits up to 6 h of backoff. Without this
        // the terminal shows a started scheduler and nothing else.
        it("a fresh process says at once that a target is behind and why, while it waits out the backoff", async () => {
            const { scheduler, lines, runs } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                failures: { count: 9, at: new Date("2026-08-10T11:59:00Z"), error: "the ssh-agent is empty" },
            });
            await runFor(scheduler, 3_600_000);
            expect(runs).toEqual([]);
            expect(errors(lines)).toHaveLength(1);
            expect(errors(lines)[0]).toContain("last successful backup was 1d ago");
            // The key can be there by now: `start` gave a reason of the day before as that of today.
            expect(errors(lines)[0]).toContain("NOT BACKED UP, next try in 5h 59m - ");
            expect(errors(lines)[0]).toContain('error="last tried 1m ago: the ssh-agent is empty"');
        });

        // A clock that was corrected by a minute since is no reason for "-60s ago".
        it("a failure dated a little ahead of the clock was a moment ago", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                failures: { count: 9, at: new Date("2026-08-10T12:01:00Z"), error: "the disk is full" },
            });
            await runFor(scheduler, 1_000);
            expect(errors(lines)[0]).toContain('error="last tried 0ms ago: the disk is full"');
        });

        // "Fix: ssh-add", said the line, and after it nothing happened for up to 6 hours.
        it("a target whose failure has been repaired is tried on the next tick, and waits again when that fails too", async () => {
            let repaired = false;
            const asked: string[] = [];
            const { scheduler, runs, tracker } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                failures: { count: 9, at: new Date("2026-08-10T11:59:00Z"), error: "the ssh-agent is empty" },
                outcome: () => report("web", "failed", null),
                repaired: (name) => {
                    asked.push(name);
                    return repaired;
                },
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(asked).toEqual(["web", "web", "web"]);
            expect(runs).toEqual([]);
            repaired = true;
            await vi.advanceTimersByTimeAsync(30_000);
            expect(runs).toEqual(["web"]);
            repaired = false;
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(runs).toEqual(["web"]);
            expect(tracker.failuresFor("web")).toBe(10);
            scheduler.stop();
            await loop;
        });

        it("a target that has its backup is not asked about a repair", async () => {
            const asked: string[] = [];
            const { scheduler, runs } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: new Date("2026-08-10T12:00:00Z"),
                failures: { count: 1, at: new Date("2026-08-10T12:00:00Z"), error: "the ssh-agent is empty" },
                repaired: (name) => asked.push(name) > 0,
            });
            await runFor(scheduler, 60_000);
            expect([asked, runs]).toEqual([[], []]);
        });

        // A lock or a full disk that has kept it from running since is the reason that is given, with the time of the failure before it.
        it("the reason of a skip that came after the last failure has the time of that skip", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                failures: { count: 9, at: new Date("2026-08-10T11:59:00Z"), error: "the disk is full", errorAt: new Date("2026-08-10T11:59:30Z") },
            });
            await runFor(scheduler, 60_000);
            expect(errors(lines)[0]).toContain('error="last tried 30s ago: the disk is full"');
        });

        it("a target that is up to date is never reported, and needs no network to know it", async () => {
            let probes = 0;
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                newest: { web: "2026-08-10T000000Z" },
                // Reachable for the first look only; offline ever after.
                reachable: async () => {
                    probes += 1;
                    return probes === 1 ? { ok: true, failure: null, detail: "" } : { ok: false, failure: "no-link", detail: "offline" };
                },
            });
            await runFor(scheduler, 11 * 3_600_000);
            expect(probes).toBe(1);
            expect(lines).toEqual([]);
        });

        it("a dropped link that returns within minutes is not worth a line; a lasting one is", async () => {
            let offline = false;
            const { scheduler, lines, runs } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                reachable: async () =>
                    offline ? { ok: false, failure: "dns", detail: "no DNS" } : { ok: true, failure: null, detail: "" },
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(0);
            expect(runs).toHaveLength(1);
            offline = true;
            // Due again at 13:00, and offline for four minutes of it.
            await vi.advanceTimersByTimeAsync(3_600_000 + 4 * 60_000);
            expect(lines.filter((line) => line.includes("reachable"))).toEqual([]);
            offline = false;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(runs).toHaveLength(2);
            expect(lines.filter((line) => line.includes("reachable"))).toEqual([]);
            // The next one lasts.
            offline = true;
            await vi.advanceTimersByTimeAsync(3_600_000 + 10 * 60_000);
            expect(lines.filter((line) => line.includes("not reachable"))).toHaveLength(1);
            scheduler.stop();
            await loop;
        });

        // Ten TICKS, and a tick lasts as long as the backups in it: next to an
        // hourly target that takes 65 minutes an outage was silent for ten hours.
        it("an outage is timed by the clock, however long another target's runs take", async () => {
            let offline = false;
            const { log, lines } = captureLogger("debug");
            const scheduler = new Scheduler({
                targets: [makeTarget({ name: "web", schedule: HOURLY }), makeTarget({ name: "big", schedule: HOURLY })],
                log,
                now: () => new Date(),
                tickMs: 30_000,
                backoff: new BackoffTracker(log),
                lastFulfilledAt: async () => null,
                reachable: async (target) =>
                    offline && target.name === "web" ? { ok: false, failure: "dns", detail: "no DNS" } : { ok: true, failure: null, detail: "" },
                runTarget: async (target) => {
                    const started = new Date().toISOString();
                    await new Promise((resolve) => setTimeout(resolve, target.name === "big" ? 65 * 60_000 : 0));
                    return { ...report(target.name, "success", null), startedAt: started };
                },
                recordOutcome: async () => undefined,
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(60_000);
            offline = true;
            // Seen offline at 13:05, and again when `big` is done at 14:10.
            await vi.advanceTimersByTimeAsync(135 * 60_000);
            expect(lines.filter((line) => line.includes("target=web") && line.includes("not reachable"))).toHaveLength(1);
            scheduler.stop();
            await vi.advanceTimersByTimeAsync(65 * 60_000);
            await loop;
        });

        // The advised `backupkit run --force` had saved this window's backup, and
        // the daemon next to it said NOT BACKED UP every 6 h with yesterday's date.
        it("a backup made by hand meanwhile is looked up before a target whose server is gone is called behind", async () => {
            let saved = false;
            let reads = 0;
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastSuccessAt: LAST,
                refresh: (tracker) => {
                    reads += 1;
                    if (saved) {
                        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: new Date("2026-08-10T12:30:00Z") });
                    }
                },
                reachable: async () => ({ ok: false, failure: "unreachable", detail: "no answer" }),
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(20 * 60_000);
            expect(lines.filter((line) => line.includes("target=web")).length).toBeGreaterThan(0);
            saved = true;
            const before = lines.length;
            const readsBefore = reads;
            // Up to the end of the window, past the next reminder.
            await vi.advanceTimersByTimeAsync(REMIND_MS + 3_600_000);
            expect(lines.slice(before).filter((line) => /NOT BACKED UP|not reachable/.test(line))).toEqual([]);
            // Read when a line was due, not on every tick.
            expect(reads - readsBefore).toBeLessThanOrEqual(1);
            scheduler.stop();
            await loop;
        });

        // The first tick comes after the opening pass, which can take hours.
        it("nor is one that waits out a failure from before that backup", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastSuccessAt: LAST,
                failures: { count: 6, at: new Date("2026-08-10T11:59:00Z"), error: "key refused" },
                refresh: (tracker) => tracker.sawBackup("web", new Date("2026-08-10T11:59:30Z"), true),
            });
            await runFor(scheduler, REMIND_MS);
            expect(errors(lines)).toEqual([]);
        });

        // It was read only when a line was due. A backup made by hand on Monday
        // left the daemon waiting out Monday's failure on Tuesday morning.
        it("a backup made by hand ends the wait: the next window runs on time", async () => {
            let made: Date | null = null;
            const { scheduler, runs } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                failures: { count: 6, at: new Date("2026-08-10T11:59:00Z"), error: "key refused" },
                refresh: (tracker) => {
                    if (made !== null) {
                        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: made });
                    }
                },
                lastFulfilledAt: async () => made,
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(30 * 60_000);
            expect(runs).toEqual([]);
            made = new Date();
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(runs).toContain("web");
            scheduler.stop();
            await loop;
        });

        // Yesterday's backup is in the loop's memory. The disk was plugged in, the
        // backup made by hand, and the disk put away before the next tick: every
        // retry of the day failed on the missing disk.
        it("a backup made by hand, with the disk away again, is not tried once more", async () => {
            const made = new Date("2026-08-11T00:00:20Z");
            let byHand = false;
            const { scheduler, runs } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                newest: { web: "2026-08-10T000010Z" },
                refresh: (tracker) => {
                    if (byHand) {
                        tracker.rehydrate("web", { ...deriveBackoff([]), lastSuccessAt: made });
                    }
                },
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(60_000);
            byHand = true;
            vi.setSystemTime(new Date("2026-08-11T00:01:00Z"));
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(runs).toEqual([]);
            // The window after it runs as usual.
            vi.setSystemTime(new Date("2026-08-12T00:00:00Z"));
            await vi.advanceTimersByTimeAsync(60_000);
            expect(runs).toEqual(["web"]);
            scheduler.stop();
            await loop;
        });

        it("a stop in the middle of a due check is not a failed run", async () => {
            const { scheduler, recorded, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastFulfilledAt: async () => {
                    scheduler.stop();
                    throw new Error("aborted");
                },
            });
            await scheduler.start();
            expect(recorded).toEqual([]);
            expect(errors(lines)).toEqual([]);
        });

        it("a held lock is not called a missing backup when this window's was made before it", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastSuccessAt: LAST,
                refresh: (tracker) => tracker.sawBackup("web", new Date("2026-08-10T11:00:00Z"), true),
                outcome: () => {
                    throw new LockHeldError("held by another");
                },
            });
            await runFor(scheduler, REMIND_MS + 3_600_000);
            expect(errors(lines)).toEqual([]);
        });

        it("a server found gone when the reminder is due is one line, not a warning and then an error", async () => {
            let offline = false;
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: HOURLY })],
                lastSuccessAt: LAST,
                outcome: (name) => ({ ...report(name, "failed", null), error: "link dropped" }),
                reachable: async () =>
                    offline ? { ok: false, failure: "unreachable", detail: "no answer" } : { ok: true, failure: null, detail: "" },
            });
            const loop = scheduler.start();
            // Failures 1 to 6, the last at 19:45; the next try is at 01:45.
            await vi.advanceTimersByTimeAsync(8 * 3_600_000);
            offline = true;
            const before = lines.length;
            await vi.advanceTimersByTimeAsync(REMIND_MS);
            const said = lines.slice(before).filter((line) => line.includes("target=web"));
            expect(said).toHaveLength(1);
            // What is wrong now, not at the last try.
            expect(said[0]).toMatch(/ ERROR NOT BACKED UP - .*not reachable: no answer/);
            expect(said[0]).not.toContain('error="at ');
            scheduler.stop();
            await loop;
        });

        it("what the opening pass of `start --force` printed is not repeated by the first tick, but is by the reminder", async () => {
            const { scheduler, lines } = makeLoop({
                targets: [makeTarget({ name: "web", schedule: DAILY })],
                lastSuccessAt: LAST,
                failures: { count: 6, at: new Date("2026-08-10T12:00:00Z"), error: "key refused" },
                saidAt: new Map([["web", Date.parse("2026-08-10T12:00:00Z")]]),
            });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(REMIND_MS - 60_000);
            expect(lines).toEqual([]);
            scheduler.stop();
            await loop;
        });
    });

    // Said right under "NOT BACKED UP, failed 3 times in a row".
    it("a lock that cleared into a failed run does not claim to be backing up again", async () => {
        let held = true;
        const { scheduler, lines } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: HOURLY })],
            outcome: (name) => {
                if (held) {
                    throw new LockHeldError("another backupkit holds it");
                }
                return { ...report(name, "failed", null), error: "link dropped" };
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        held = false;
        await vi.advanceTimersByTimeAsync(30_000);
        scheduler.stop();
        await loop;
        const [cleared] = lines.filter((line) => line.includes("destination lock cleared"));
        expect(cleared).toMatch(/the destination lock cleared target=web$/);
    });

    it("a lock that cleared because the other run made the backup says that, not 'backing up again'", async () => {
        let held = true;
        const { scheduler, lines } = makeLoop({
            targets: [makeTarget({ name: "web", schedule: HOURLY })],
            outcome: (name) => {
                if (held) {
                    throw new LockHeldError("another backupkit holds it");
                }
                return { ...report(name, "skipped", null), reason: "window" };
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        held = false;
        await vi.advanceTimersByTimeAsync(30_000);
        scheduler.stop();
        await loop;
        const cleared = lines.filter((line) => line.includes("destination lock cleared"));
        expect(cleared).toHaveLength(1);
        expect(cleared[0]).toContain("the other run made this backup");
    });

    it("the lock clearing is reported, and a later episode logs again", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log, lines } = captureLogger("info");
        const tracker = new BackoffTracker(log);
        let held = true;
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => null,
            runTarget: async () => {
                if (held) {
                    throw new LockHeldError("another backupkit holds it");
                }
                return report("web", "success", null);
            },
            recordOutcome: async () => undefined,
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(30_000);
        held = false;
        await vi.advanceTimersByTimeAsync(30_000);
        scheduler.stop();
        await loop;

        expect(lines.filter((line) => line.includes("the archive is locked"))).toHaveLength(1);
        expect(lines.filter((line) => line.includes("destination lock cleared"))).toHaveLength(1);
    });

    // The other run made the backup, so nothing came through this loop that ended
    // the episode. The lock of a dead host at the next window was then no news: no
    // warning, no error after ten minutes, and six hours of silence.
    it("a lock that somebody else's backup ended is news again at the next window", async () => {
        const told: string[] = [];
        const { log, lines } = captureLogger("info");
        const tracker = new BackoffTracker(log);
        let made: Date | null = null;
        const scheduler = new Scheduler({
            targets: [makeTarget({ name: "web", schedule: HOURLY })],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => null,
            refresh: async () => Number(made !== null && tracker.sawBackup("web", made, true)),
            notDue: (target) => void told.push(target.name),
            runTarget: async () => {
                throw new LockHeldError("another backupkit holds it");
            },
            recordOutcome: async () => undefined,
        });
        const count = (text: string): number => lines.filter((line) => line.includes(text)).length;
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        expect([count("the archive is locked"), count("NOT BACKED UP")]).toEqual([1, 1]);
        expect(told).toEqual([]);
        made = new Date();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(told).toEqual(["web"]);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        scheduler.stop();
        await loop;
        expect([count("the archive is locked"), count("NOT BACKED UP")]).toEqual([2, 2]);
        // It was not seen to be free, so nothing says that it is.
        expect(count("destination lock cleared")).toBe(0);
    });

    it("a lock-held throw stays a warn-and-skip: no failure report, no backoff", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, tracker, recorded } = makeLoop({
            targets: [target],
            outcome: () => {
                throw new LockHeldError("another backupkit holds it");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(recorded).toEqual([]);
        expect(tracker.failuresFor("web")).toBe(0);
        scheduler.stop();
        await loop;
    });

    it("a failing report write after an unexpected throw never ends the daemon loop", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log } = captureLogger("error");
        const tracker = new BackoffTracker(log);
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => null,
            runTarget: async () => {
                throw new Error("rsync vanished");
            },
            recordOutcome: async () => {
                throw new Error("state dir is read-only");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        scheduler.stop();
        await expect(loop).resolves.toBeUndefined();
    });

    it("a failing report write never ends the daemon loop", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { log } = captureLogger("error");
        const tracker = new BackoffTracker(log);
        const scheduler = new Scheduler({
            targets: [target],
            log,
            now: () => new Date(),
            tickMs: 30_000,
            backoff: tracker,
            lastFulfilledAt: async () => {
                throw new Error("archive unreachable");
            },
            runTarget: async () => report("web", "success", null),
            recordOutcome: async () => {
                throw new Error("state dir is read-only");
            },
        });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        scheduler.stop();
        await expect(loop).resolves.toBeUndefined();
    });

    // The hourly successes of one target pushed the failure of another off the screen.
    describe("the line about all targets after a pass", () => {
        const LAST = new Date("2026-08-08T10:00:00Z");
        const web = makeTarget({ name: "web", schedule: HOURLY });
        const db = makeTarget({ name: "db", schedule: DAILY });
        /** What is on record of a target that backed up at `lastSuccessAt`. */
        const history = (lastSuccessAt: Date | null, more: Partial<ReturnType<typeof deriveBackoff>> = {}) => ({ ...deriveBackoff([]), lastSuccessAt, ...more });
        /** Failures that make it wait beyond the end of the test. */
        const failing = { consecutiveFailures: 6, lastFailedAt: new Date("2026-08-10T11:59:00Z"), lastError: "disk full" };

        /** One tick, and the lines about more than one target. */
        async function pass(loop: ReturnType<typeof makeLoop>): Promise<string[]> {
            const running = loop.scheduler.start();
            await vi.advanceTimersByTimeAsync(0);
            loop.scheduler.stop();
            await running;
            return loop.lines.filter((line) => !line.includes("target=")).map((line) => line.replace(/^\S+ /, ""));
        }

        it("says that all are backed up, and when the next backup is", async () => {
            expect(await pass(makeLoop({ targets: [web, db] }))).toEqual(["INFO both targets are backed up - next backup in 1h"]);
            const third = makeTarget({ name: "api", schedule: DAILY });
            expect(await pass(makeLoop({ targets: [db, third, { ...web, enabled: false }, { ...db, name: "x" }] }))).toEqual([
                "INFO all 3 targets are backed up - next backup in 12h",
            ]);
        });

        it("names every target that is behind, whichever one was backed up just now", async () => {
            const loop = makeLoop({ targets: [web, db, { ...db, name: "new" }, { ...db, name: "odd" }, { ...db, name: "lost" }] });
            loop.tracker.rehydrate("db", history(LAST, failing));
            loop.tracker.rehydrate("new", history(null, failing));
            loop.tracker.rehydrate("odd", history(new Date("2029-01-01T00:00:00Z"), failing));
            loop.tracker.rehydrate("lost", history(null, failing));
            loop.tracker.unreadable("lost");
            expect(await pass(loop)).toEqual([
                "ERROR NOT BACKED UP: db (last backup 2d 2h ago), new (never backed up), odd (last backup dated in the future), lost (last backup not known) - 4 of 5 targets",
            ]);
            expect(loop.runs).toEqual(["web"]);
        });

        it("is an error only when a retry was not going to fix it", async () => {
            const loop = makeLoop({ targets: [web, db], outcome: (name) => report(name, name === "db" ? "failed" : "success", null) });
            loop.tracker.rehydrate("db", history(new Date("2026-08-09T10:00:00Z")));
            vi.setSystemTime(new Date("2026-08-10T03:00:00Z"));
            expect(await pass(loop)).toEqual(["WARN not backed up yet: db (last backup 17h ago) - 1 of 2 targets"]);
            // Two that failed, and nothing that worked.
            const both = makeLoop({ targets: [web, db], lastSuccessAt: new Date("2026-08-09T10:00:00Z"), outcome: (name) => report(name, "failed", null) });
            both.tracker.rehydrate("web", history(new Date("2026-08-10T01:00:00Z")));
            expect(await pass(both)).toEqual(["WARN not backed up yet: web (last backup 2h ago), db (last backup 17h ago) - 2 of 2 targets"]);
            const often = makeLoop({ targets: [web, db] });
            often.tracker.rehydrate("db", history(new Date("2026-08-09T10:00:00Z"), { consecutiveFailures: 5, lastFailedAt: new Date("2026-08-10T02:59:00Z") }));
            expect(await pass(often)).toEqual(["ERROR NOT BACKED UP: db (last backup 17h ago) - 1 of 2 targets"]);
            // Not one failure on record, and overdue all the same: behind a lock, or a server that is offline.
            vi.setSystemTime(new Date("2026-08-10T12:00:00Z"));
            const offline = makeLoop({
                targets: [web, db],
                lastSuccessAt: new Date("2026-08-09T10:00:00Z"),
                reachable: async (target) => ({ ok: target.name === "web", failure: target.name === "web" ? null : "dns", detail: "no DNS" }),
            });
            expect(await pass(offline)).toEqual(["ERROR NOT BACKED UP: db (last backup 1d 2h ago) - 1 of 2 targets"]);
        });

        it("a backup with a problem is not green, also when it was made before this process", async () => {
            const said = "WARN both targets are backed up, next backup in 1h - but look at db: ";
            expect(await pass(makeLoop({ targets: [web, db], outcome: (name) => report(name, name === "db" ? "warning" : "success", null) }))).toEqual([`${said}see \`backupkit status\``]);
            const loop = makeLoop({ targets: [web, db], newest: { db: "2026-08-10T000000Z" } });
            loop.tracker.rehydrate("db", history(new Date("2026-08-10T00:00:00Z"), { lastWarning: "NOT complete - missing /a" }));
            // The reason itself: "has a problem" sent people to another command every hour.
            expect(await pass(loop)).toEqual([`${said}NOT complete - missing /a`]);
            // Found in the archive again, it is the same backup. Another one is not.
            loop.tracker.sawBackup("db", new Date("2026-08-10T00:00:00Z"), true);
            expect(loop.tracker.isFlawed("db")).toBe(true);
            loop.tracker.sawBackup("db", new Date("2026-08-10T01:00:00Z"), true);
            expect(loop.tracker.isFlawed("db")).toBe(false);
            loop.tracker.record("db", "warning", new Date());
            loop.tracker.record("db", "success", new Date());
            expect(loop.tracker.isFlawed("db")).toBe(false);
            expect(loop.tracker.isFlawed("nobody")).toBe(false);
        });

        it("only names them when there are more with a problem", async () => {
            const loop = makeLoop({ targets: [web, db], newest: { db: "2026-08-10T000000Z" }, outcome: (name) => report(name, "warning", null) });
            loop.tracker.rehydrate("db", history(new Date("2026-08-10T00:00:00Z"), { lastWarning: "NOT complete" }));
            expect(await pass(loop)).toEqual(["WARN both targets are backed up, next backup in 1h - but look at web, db: see `backupkit status`"]);
        });

        // `prune --force` in another terminal accepted a smaller source, and `start` went on about it every hour until the next day.
        it("says nothing any more of a problem that somebody has dealt with in another process", async () => {
            const at = new Date("2026-08-10T00:00:00Z");
            const loop = makeLoop({ targets: [web, db], newest: { db: "2026-08-10T000000Z" }, refresh: (tracker) => tracker.rehydrate("db", history(at)) });
            loop.tracker.rehydrate("db", history(at, { lastWarning: "far fewer files" }));
            expect(await pass(loop)).toEqual(["INFO both targets are backed up - next backup in 1h"]);
        });

        it("counts a run that failed before it could start", async () => {
            const loop = makeLoop({
                targets: [web, db],
                lastFulfilledAt: async () => {
                    throw new Error("no answer");
                },
            });
            expect(await pass(loop)).toEqual(["ERROR NOT BACKED UP: web (never backed up), db (never backed up) - 2 of 2 targets"]);
        });

        it("is left out where the line above it says the same, and when nothing ran", async () => {
            // The only one that is behind has just said so.
            const own = makeLoop({ targets: [web, db], newest: { web: "2026-08-10T120000Z" }, outcome: (name) => report(name, "failed", null) });
            own.tracker.rehydrate("web", history(new Date("2026-08-10T12:00:00Z")));
            expect(await pass(own)).toEqual([]);
            expect(own.runs).toEqual(["db"]);
            // A single target.
            expect(await pass(makeLoop({ targets: [web] }))).toEqual([]);
            expect(await pass(makeLoop({ targets: [web, { ...db, enabled: false }] }))).toEqual([]);
            // Nothing was due, or nothing came of it.
            expect(await pass(makeLoop({ targets: [web, db], newest: { web: "2026-08-10T120000Z", db: "2026-08-10T120000Z" } }))).toEqual([]);
            expect(await pass(makeLoop({ targets: [web, db], outcome: (name) => report(name, "aborted", null) }))).toEqual([]);
        });

        it("is about this pass only", async () => {
            const { scheduler, lines } = makeLoop({ targets: [web, { ...db, schedule: HOURLY }] });
            const loop = scheduler.start();
            await vi.advanceTimersByTimeAsync(59 * 60_000);
            expect(lines).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(lines).toHaveLength(2);
            scheduler.stop();
            await loop;
        });
    });

    it("stop() ends the loop promptly", async () => {
        const target = makeTarget({ name: "web", schedule: HOURLY });
        const { scheduler, runs } = makeLoop({ targets: [target] });
        const loop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        scheduler.stop();
        await loop;
        await vi.advanceTimersByTimeAsync(10 * 3_600_000);
        expect(runs).toEqual(["web"]);
    });
});
