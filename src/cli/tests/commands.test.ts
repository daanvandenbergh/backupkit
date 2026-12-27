/**
 * Command behavior against the fake engine: run (force/dry-run/failure exit),
 * list and status (aligned ANSI-free columns, --json documents), restore
 * (required arguments, success line), prune (plan printing with reasons,
 * dry-run stop, deletion-error exit), and check (versions, alias resolution,
 * jail lines + install instruction, failure exit).
 */

import { userInfo } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedTarget } from "../../config/types.js";
import type { TargetStatus } from "../../engine/types.js";
import { SshError } from "../../shared/errors.js";
import type { ResolvedRemote } from "../../shared/types.js";
import { logStyleFor } from "../internal/context.js";
import { main } from "../main.js";
import { fakeDeps, makeConfig, makeRunReport, makeTarget, type FakeDeps, type FakeEngine } from "./fakes.js";

describe("run", () => {
    it("passes force/dry-run/targets to the engine and reports per-target lines", async () => {
        const h = fakeDeps();
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [makeRunReport(), makeRunReport({ target: "db", status: "skipped", reason: "disk-low", snapshot: null })],
        };
        expect(await main(["run", "web", "--force", "--dry-run"], h.deps)).toBe(1);
        expect(h.engine.calls[0]).toEqual({ method: "run", options: { targets: ["web"], force: true, dryRun: true } });
        expect(h.out).toEqual([
            "db: Warning: NOT backed up, not enough free disk space",
            "Warning: 1 of 2 targets NOT backed up: db, 1 target backed up.",
        ]);
    });

    it.each([
        { deltaBytes: 1500, deletedFiles: 30, does: " (a real run would copy about 1.5 KiB and delete 30 files and folders that the source does not have)" },
        { deltaBytes: 0, deletedFiles: 1, does: " (a real run would delete 1 file or folder that the source does not have)" },
        { deltaBytes: 1500, deletedFiles: undefined, does: " (a real run would copy about 1.5 KiB)" },
        { deltaBytes: 0, deletedFiles: 0, does: "" },
    ])("a dry run says what a real one would copy and delete: $deltaBytes, $deletedFiles", async ({ does, ...sizes }) => {
        const h = fakeDeps();
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 9, ...sizes };
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [makeRunReport({ status: "success", reason: "dry-run", snapshot: null, stats })] };
        expect(await main(["run", "--dry-run"], h.deps)).toBe(0);
        expect(h.out[0]).toBe(`web: dry run, nothing was written${does}`);
    });

    it("a dry run says that there is nothing to back up", async () => {
        const h = fakeDeps();
        const stats = { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, folders: 1, deltaBytes: 0 };
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [makeRunReport({ status: "success", reason: "dry-run", snapshot: null, stats, error: "no files" })] };
        expect(await main(["run", "--dry-run"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("web: Warning: dry run, nothing was written, and there is nothing to back up - no files");
    });

    // A cron wrapper got one exit 1 and then 0 for every pass that sat out the
    // wait after that failure, or a full disk, with nothing backed up.
    it.each([
        ["skipped", "disk-low", 1],
        ["skipped", "backoff", 1],
        ["aborted", "aborted", 1],
        ["skipped", "window", 0],
    ] as const)("exits by whether the target is backed up: %s/%s -> %i", async (status, reason, code) => {
        const h = fakeDeps();
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [makeRunReport({ status, reason, snapshot: null })] };
        expect(await main(["run"], h.deps)).toBe(code);
    });

    it("says what is wrong with a backup that was saved anyway - the engine's own error line is muted", async () => {
        const h = fakeDeps();
        const target = makeRunReport({ status: "warning", snapshot: "2026-08-10T120000Z", error: "2 older snapshots appeared" });
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [target] };
        expect(await main(["run"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("web: Warning: backed up into snapshot 2026-08-10T120000Z - 2 older snapshots appeared");
    });

    it("exits 1 when any target failed", async () => {
        const h = fakeDeps();
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [makeRunReport({ status: "failed", error: "transfer exhausted", snapshot: null })],
        };
        expect(await main(["run"], h.deps)).toBe(1);
        expect(h.out).toEqual([
            "web: FAILED - transfer exhausted",
            "FAILED - 1 of 1 target NOT backed up: web. See above or run: backupkit status",
        ]);
    });

    // A cron wrapper retries on 3 and alarms on 1. The lock used to be thrown
    // out of the pass, taking the row of a target that had FAILED with it.
    it("exits 3 when another run holds a target, with every other row still printed", async () => {
        const h = fakeDeps();
        const held = { target: "db", status: "skipped", reason: "lock-held", snapshot: null, error: "another backupkit holds /srv/db" } as const;
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [makeRunReport({ status: "failed", error: "key refused", snapshot: null }), makeRunReport(held)],
        };
        expect(await main(["run"], h.deps)).toBe(3);
        expect(h.out).toEqual([
            "web: FAILED - key refused",
            "db: Warning: NOT backed up, the archive is locked (another backupkit holds /srv/db)",
            // Both: it said 1 of 2, and only the failed one was counted.
            "FAILED - 2 of 2 targets NOT backed up: web, db. See above or run: backupkit status",
        ]);
    });

    // The question a failure raises first. The engine's own error lines are
    // muted for this verb, so if the row does not say it, nothing does.
    it.each([
        ["2026-07-14T03:15:00.000Z", "last successful backup was 27d ago (2026-07-14T03:15:00Z)"],
        [null, "there is NO successful backup on record"],
    ])("a target that was not backed up says when it last was (%s)", async (lastSuccessAt, sentence) => {
        const h = fakeDeps();
        const over = { snapshot: null, lastSuccessAt, finishedAt: "2026-08-10T03:15:00.000Z" };
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [
                makeRunReport({ ...over, status: "failed", error: "key refused" }),
                makeRunReport({ ...over, target: "db", status: "skipped", reason: "backoff", error: "failed 2 times in a row, next try X" }),
                makeRunReport({ ...over, target: "api", status: "aborted", reason: "aborted" }),
            ],
        };
        expect(await main(["run"], h.deps)).toBe(1);
        expect(h.out.slice(0, 3)).toEqual([
            `web: FAILED - key refused - ${sentence}`,
            `db: Warning: NOT backed up, waiting after a failure (failed 2 times in a row, next try X) - ${sentence}`,
            `api: Warning: stopped before it finished, nothing was lost - ${sentence}`,
        ]);
    });

    it("a pass that only skipped already-covered targets is neither green nor yellow", async () => {
        const h = fakeDeps();
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [makeRunReport({ status: "skipped", reason: "window", snapshot: null })],
        };
        expect(await main(["run"], h.deps)).toBe(0);
        expect(h.out).toEqual([
            "web: skipped, already backed up in this schedule window",
            "Done. 1 skipped.",
        ]);
    });

    it("a warning target names what is missing and the closing line says the backup is incomplete", async () => {
        const h = fakeDeps();
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [makeRunReport({ status: "warning", skippedFiles: ["/home/x/.gnupg/S.gpg-agent"] })],
        };
        expect(await main(["run"], h.deps)).toBe(0);
        expect(h.out).toEqual([
            "web: Warning: backed up into snapshot 2026-08-10T031500Z - but 1 path could not be read, so it is not in the backup: /home/x/.gnupg/S.gpg-agent",
            "Warning: 1 target backed up with problems (see above): web.",
        ]);
    });

    it("a warning target counts every missing path, not the ones the report names, and the merged names", async () => {
        const h = fakeDeps();
        h.engine.runReport = {
            startedAt: "s",
            finishedAt: "f",
            targets: [
                makeRunReport({ status: "warning", skippedFiles: ["/a", "/b"], skippedCount: 3000 }),
                makeRunReport({ status: "warning", mergedNames: 1 }),
                makeRunReport({ status: "warning", mergedNames: 2 }),
                // A mirror still holds the file as an earlier run copied it.
                makeRunReport({ status: "warning", snapshot: null, skippedFiles: ["/a"] }),
            ],
        };
        expect(await main(["run"], h.deps)).toBe(0);
        expect(h.out[0]).toContain("but 3000 paths could not be read, so they are not in the backup: /a and 2999 more");
        expect(h.out[1]).toContain("but 1 name that differs from another only in upper and lower case or in how an accent is written is not in the backup");
        expect(h.out[2]).toContain("but 2 names that differ from another only in upper and lower case or in how an accent is written are not in the backup");
        expect(h.out[3]).toContain("but 1 path could not be read, so the copy has at most an older version: /a");
    });

    it("says so when nothing was due and wires signal handling to engine.stop", async () => {
        const h = fakeDeps();
        expect(await main(["run"], h.deps)).toBe(0);
        expect(h.out).toEqual([
            "Nothing to do - every target is already backed up for this schedule window. " +
                "Run `backupkit status` to see when they are next due, or `backupkit run --force` to back them up again now.",
        ]);
        expect(h.stops).toHaveLength(1);
        await h.stops[0]();
        expect(h.engine.calls.map((call) => call.method)).toContain("stop");
    });

    // "every target is already backed up" was said about targets that never are.
    it.each([
        { enabled: [false, false], argv: ["run"], says: 'Nothing was backed up - every target is disabled ("enabled": false).' },
        { enabled: [false, false], argv: ["run", "--force"], says: 'Nothing was backed up - every target is disabled ("enabled": false).' },
        { enabled: [true, false], argv: ["run"], says: "Nothing to do - every enabled target is already backed up" },
        { enabled: [true, true], argv: ["run", "db"], says: "Nothing to do - every target you named is already backed up" },
        { enabled: [false, false], argv: ["run", "db"], says: "Nothing to do - every target you named is already backed up" },
    ])("an empty pass is described as what it was: $argv, enabled $enabled", async ({ enabled, argv, says }) => {
        const targets = ["web", "db"].map((name, i) => makeTarget({ name, enabled: enabled[i] }));
        const h = fakeDeps({ config: makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets }) });
        expect(await main(argv, h.deps)).toBe(0);
        expect(h.out).toHaveLength(1);
        expect(h.out[0]).toContain(says);
    });

    it("a target the run was stopped before is named, and is not a success", async () => {
        const h = fakeDeps();
        const over = { target: "db", status: "skipped", reason: "aborted", snapshot: null, lastSuccessAt: null } as const;
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [makeRunReport(), makeRunReport(over)] };
        expect(await main(["run"], h.deps)).toBe(1);
        expect(h.out).toEqual([
            "db: Warning: NOT backed up, the run was stopped before its turn - there is NO successful backup on record",
            "Warning: 1 of 2 targets NOT backed up: db, 1 target backed up.",
        ]);
    });
});

/** A complete `TargetStatus` row with healthy defaults; override only what the case is about. */
function statusRow(overrides: Partial<TargetStatus> & { target: string }): TargetStatus {
    return {
        lastSnapshot: "2026-08-22T030000Z",
        lastSuccessAt: "2026-08-22T03:00:00.000Z",
        nextDueAt: "2026-08-23T03:00:00.000Z",
        lastResult: "success",
        consecutiveFailures: 0,
        due: false,
        overdue: false,
        lockHeld: false,
        lastError: null,
        lastErrorAt: null,
        lastWarning: null,
        ...overrides,
    };
}

describe("schedule preview", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    // Regression in kind: `daemon` already argued that without its start/stop
    // lines a healthy daemon is indistinguishable from one that died during
    // preflight. The same holds one step in - a scheduler with nothing due for
    // six hours printed nothing for six hours, and a person watching it could
    // not tell that from a wedged one.
    //
    // ONE sentence, never a table: the per-target breakdown is `backupkit
    // status`, and the question a scheduler's opening line has to answer is
    // "is this alive, and when does something happen".
    it.each(["start", "daemon"])("%s says when the next backup happens", async (command) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "web", nextDueAt: "2026-08-23T03:00:00.000Z" }),
            statusRow({
                target: "db",
                nextDueAt: "2026-08-22T22:09:15.000Z",
                lastResult: "failed",
                consecutiveFailures: 9,
                lastError: "boom",
                lastErrorAt: "2026-08-22T16:09:15.000Z",
                lastWarning: null,
            }),
        ];
        expect(await main([command], h.deps)).toBe(0);
        // Relative, like the status table: the question is "when does this run
        // next", and a timestamp makes the reader do that arithmetic. `db` is
        // the soonest, so it is the one named - and a time pushed out by
        // backoff needs its reason or it reads as a wrong schedule.
        expect(h.out).toContain("Next backup due now - db, the soonest of 2 targets (after 9 failures in a row).");
        expect(h.out.join("\n")).not.toContain("NEXT DUE");
    });

    // The ordinary config: every target on one schedule, all due together.
    // Naming one of them would be arbitrary, and a failure count hung off
    // "all 2 targets" would claim both are failing.
    it.each([
        { names: ["web", "db"], who: "both targets" },
        { names: ["web", "db", "api"], who: "all 3 targets" },
    ])("says '$who' when they all come due at the same instant", async ({ names, who }) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = names.map((target) =>
            statusRow({ target, nextDueAt: "2026-08-23T03:00:00.000Z", consecutiveFailures: target === "db" ? 4 : 0 }),
        );
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out).toContain(`Next backup in 3h - ${who}.`);
    });

    // "due now - docs, the soonest of 3 targets", when all three were due and another one ran first.
    it("names no soonest one when the times differ by less than the line can say", async () => {
        const h = fakeDeps();
        h.engine.statusRows = ["web", "db"].map((target, index) => statusRow({ target, nextDueAt: new Date(1_700_000_000_000 - index).toISOString() }));
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out).toContain("Next backup due now - both targets.");
    });

    // One target needs no "the soonest of 1" and no name - the started line
    // directly above already said how many are scheduled.
    it("names no target and no count when only one is scheduled", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web", nextDueAt: "2026-08-23T03:00:00.000Z" })];
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out).toContain("Next backup in 3h.");
    });

    it("keeps the failure reason on a single scheduled target", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "web", nextDueAt: "2026-08-23T03:00:00.000Z", consecutiveFailures: 1 }),
        ];
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out).toContain("Next backup in 3h (after 1 failure in a row).");
    });

    // A shrug is worse than silence: the preview is a convenience, and the
    // scheduler starts either way.
    it("stays silent rather than printing a time it cannot read", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web", nextDueAt: "not-a-timestamp" })];
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out.join("\n")).not.toContain("Next backup");
        expect(h.engine.calls.map((call) => call.method)).toContain("start");
    });

    // A disabled target has no next due time, and inventing one for it would
    // be worse than leaving it out.
    it("lists only targets that are actually scheduled", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            {
                target: "off",
                lastSnapshot: null,
                nextDueAt: null,
                lastResult: null,
                lastSuccessAt: null,
                consecutiveFailures: 0,
                due: false,
                overdue: false,
                lockHeld: false,
                lastError: null,
                lastErrorAt: null,
                lastWarning: null,
            },
        ];
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out.join("\n")).not.toContain("off");
    });

    // The preview is a convenience; the loop is the command. A status() that
    // throws must not stop the scheduler from starting.
    it("still starts the scheduler when the preview cannot be produced", async () => {
        const h = fakeDeps();
        h.engine.statusThrows = new Error("state dir unreadable");
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toContain("start");
        expect(h.err.join("\n")).toContain("could not read the current schedule");
    });
});

// With one of them, the table was gone, and nobody saw that another target had failed for days.
describe("status of a target whose run history cannot be read", () => {
    const UNREADABLE = new Error("cannot read the run history of db: EACCES");

    it.each([["status"], ["service", "status"]])("%s %s says so, and shows the others", async (...argv) => {
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web" })];
        h.engine.statusFailures = [UNREADABLE];
        expect(await main(argv, h.deps)).toBe(1);
        expect(h.err).toEqual([expect.stringMatching(/^Error: cannot read the run history of db: EACCES/)]);
        expect(h.out.join("\n")).toMatch(/TARGET[^]*\nOK +web /);
        // Not green: nothing is known of the other one.
        expect(h.out.at(-1)).toBe("FAILED - the run history of 1 target cannot be read, see the error above");
        h.engine.statusRows = [statusRow({ target: "web", overdue: true })];
        await main(argv, h.deps);
        expect(h.out.at(-1)).toBe("FAILED - 1 of 2 targets NOT backed up: web");
    });

    it("without any other, there is no table that says that nothing is configured", async () => {
        for (const argv of [["status"], ["service", "status"]]) {
            const h = fakeDeps();
            h.engine.statusFailures = [UNREADABLE, UNREADABLE];
            expect(await main(argv, h.deps)).toBe(1);
            expect(h.err).toHaveLength(2);
            expect(h.out.filter((line) => !line.startsWith("Service: "))).toEqual([]);
        }
    });

    it("a config without targets is no error", async () => {
        const h = fakeDeps();
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out).toEqual(["no targets configured"]);
    });

    it("--json has the other rows, and the exit code", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web" })];
        h.engine.statusFailures = [UNREADABLE];
        expect(await main(["status", "--json"], h.deps)).toBe(1);
        expect(JSON.parse(h.out.join("\n"))).toEqual([expect.objectContaining({ target: "web" })]);
    });
});

describe("daemon", () => {
    it("preflights, starts, and wires signals", async () => {
        const h = fakeDeps();
        expect(await main(["daemon"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "status", "start"]);
        expect(h.stops).toHaveLength(1);
    });

    it("brackets the scheduler loop with a start and a stop line", async () => {
        const h = fakeDeps();
        expect(await main(["daemon"], h.deps)).toBe(0);
        expect(h.out).toEqual(["Daemon started - scheduling 1 of 1 configured target.", "Daemon stopped cleanly."]);
    });

    it("a stop while it is still connecting: it does not say that it started", async () => {
        const h = fakeDeps();
        const preflight = h.engine.preflight.bind(h.engine);
        h.engine.preflight = async (options) => {
            await preflight(options);
            await h.stops[0]();
        };
        expect(await main(["daemon"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "stop"]);
        expect(h.out).toEqual(["Stopped before the scheduler started."]);
    });

    // The service is the ONE caller that must refuse a passphrase-protected
    // key: it has no terminal to unlock one on, and no later tick can fix it.
    // If this flag stops being passed, the daemon silently reverts to failing
    // every target on every tick instead of refusing to start.
    it("preflights in SERVICE mode", async () => {
        const h = fakeDeps();
        await main(["daemon"], h.deps);
        expect(h.engine.calls[0]).toEqual({ method: "preflight", options: { serviceMode: true } });
    });
});

describe("start", () => {
    // LOCAL mode (no serviceMode: encrypted keys are prompted for, not
    // refused) WITH requireKeys: at a terminal a key that did not load stops
    // startup. Drop the flag and start silently schedules half-blind again.
    it("preflights in LOCAL mode requiring every key, then schedules", async () => {
        const h = fakeDeps();
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.engine.calls[0]).toEqual({ method: "preflight", options: { requireKeys: true } });
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "status", "start"]);
        expect(h.stops).toHaveLength(1);
    });

    it("a preflight that refuses an unloaded key exits 1 before announcing or entering the loop", async () => {
        const h = fakeDeps();
        h.engine.failure = new SshError('not every SSH key could be loaded into the agent - remote "srv": bad');
        expect(await main(["start"], h.deps)).toBe(1);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight"]);
        expect(h.out).toEqual([]);
        expect(h.err.join("\n")).toContain('Error: not every SSH key could be loaded into the agent - remote "srv": bad');
    });

    it("start --force with every target disabled has no opening pass to report", async () => {
        const targets = [makeTarget({ enabled: false })];
        const h = fakeDeps({ config: makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets }) });
        expect(await main(["start", "--force"], h.deps)).toBe(0);
        // It printed "Done. ." here.
        expect(h.out).toEqual([expect.stringContaining("0 of 1 configured target scheduled"), "Scheduler stopped cleanly."]);
        expect(h.engine.calls.map((call) => call.method)).not.toContain("run");
    });

    it("Ctrl-C while it is still connecting: the opening pass does not run any more", async () => {
        const h = fakeDeps();
        const preflight = h.engine.preflight.bind(h.engine);
        h.engine.preflight = async (options) => {
            await preflight(options);
            await h.stops[0]();
        };
        expect(await main(["start", "--force"], h.deps)).toBe(0);
        // Nor does it say that a scheduler started.
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "stop"]);
        expect(h.out).toEqual(["Stopped before the scheduler started."]);
    });

    it("says the schedule only lives as long as this process", async () => {
        const h = fakeDeps();
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.out[0]).toContain("Backups run while this process stays alive");
        expect(h.out[1]).toBe("Scheduler stopped cleanly.");
    });

    it("--force backs every target up once before scheduling", async () => {
        const h = fakeDeps();
        h.engine.runReport = { startedAt: "s", finishedAt: "f", targets: [makeRunReport()] };
        expect(await main(["start", "--force"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "run", "status", "start"]);
        expect(h.engine.calls[1]).toEqual({ method: "run", options: { force: true, quietFailures: true } });
        expect(h.out).toEqual([
            h.out[0],
            "Running every target once now (--force), then scheduling.",
            "Success: 1 target backed up.",
            "Scheduler stopped cleanly.",
        ]);
    });

    // The scheduler is the point of this command: a held lock (or any other
    // failing pass) must not leave the operator with no scheduler at all.
    it("--force still starts the scheduler when the immediate pass throws", async () => {
        const h = fakeDeps();
        h.engine.runFailure = new Error("destination lock held");
        expect(await main(["start", "--force"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["preflight", "run", "status", "start"]);
        expect(h.err).toEqual(["Error: the first --force pass failed - destination lock held"]);
    });

    it("does not run a pass without --force", async () => {
        const h = fakeDeps();
        expect(await main(["start"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).not.toContain("run");
    });
});

/** Deps over a config with these targets. */
function withTargets(...targets: Partial<ResolvedTarget>[]): FakeDeps {
    return fakeDeps({
        config: makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets: targets.map(makeTarget) }),
    });
}

describe("list", () => {
    /** One snapshot of a target. */
    const snapshotOf = (target: string) => ({ target, name: "2026-08-10T031500Z", createdAt: new Date("2026-08-10T03:15:00Z"), caveat: null });

    it("prints aligned ANSI-free columns", async () => {
        const h = withTargets({ name: "web" }, { name: "database-long-name" });
        h.engine.snapshots = [
            { target: "web", name: "2026-08-10T031500Z", createdAt: new Date("2026-08-10T03:15:00Z"), caveat: null },
            { target: "database-long-name", name: "2026-08-09T031500Z", createdAt: new Date("2026-08-09T03:15:00Z"), caveat: null },
        ];
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out[0]).toMatch(/^TARGET\s+SNAPSHOT\s+AGE$/);
        expect(h.out[1]).toContain("web");
        // AGE, not a second rendering of the timestamp already in the name.
        expect(h.out.join("\n")).not.toContain("2026-08-10T03:15:00Z");
        // Columns align: the snapshot column starts at the same index in every row.
        const start = h.out[1].indexOf("2026-08-10T031500Z");
        expect(h.out[2].indexOf("2026-08-09T031500Z")).toBe(start);
        expect(h.out.join("\n")).not.toContain("[");
    });

    // Choosing what to restore is the one moment this matters most.
    it("names every snapshot that is not a complete backup, under the table", async () => {
        const h = fakeDeps();
        const at = (name: string, caveat: string | null) => ({ target: "web", name, createdAt: new Date("2026-08-10T03:15:00Z"), caveat });
        h.engine.snapshots = [at("2026-08-09T031500Z", "NOT complete - missing /srv/a and 2 more"), at("2026-08-10T031500Z", null)];
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out).toHaveLength(4);
        expect(h.out[3]).toBe("web: Warning: snapshot 2026-08-09T031500Z is NOT complete - missing /srv/a and 2 more");
    });

    it("prints the no-backups hint on an empty listing", async () => {
        const h = fakeDeps();
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out).toEqual(["No snapshots yet. Create the first one with: backupkit run"]);
    });

    // The server's disk was not mounted, and that was the answer to somebody who needed a file back.
    it("says when the last backup was of an archive that is empty now", async () => {
        const h = withTargets({ name: "web" }, { name: "api" }, { name: "db" });
        h.engine.statusRows = [statusRow({ target: "web", lastSuccessAt: "2026-08-09T03:15:00.000Z" })];
        const lost = "web: Warning: the archive is EMPTY, but this target was last backed up 2026-08-09T03:15:00Z - is its disk mounted, or was a new archive begun there that has no backup yet?";
        expect(await main(["list", "web"], h.deps)).toBe(0);
        expect(h.out).toEqual([lost]);
        h.out.length = 0;
        expect(await main(["list", "web", "api"], h.deps)).toBe(0);
        // "No snapshots yet" was the first line, as if for both.
        expect(h.out).toEqual(["api: no snapshots yet", lost]);
        // `[]` was all that a script got to see of it.
        h.out.length = 0;
        expect(await main(["list", "web", "api", "--json"], h.deps)).toBe(0);
        expect([h.out, h.err]).toEqual([["[]"], [lost]]);
        h.err.length = 0;
        h.out.length = 0;
        h.engine.snapshots = [{ target: "db", name: "2026-08-10T031500Z", createdAt: new Date("2026-08-10T03:15:00Z"), caveat: null }];
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out.slice(2)).toEqual(["api: no snapshots yet", lost]);
        expect(h.engine.calls.at(-1)).toMatchObject({ method: "status", options: { targets: ["web", "api"] } });
        // Not at the price of the list, and nothing but the list for a script.
        h.out.length = 0;
        h.engine.statusThrows = new Error("EACCES");
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out.slice(2)).toEqual(["web: no snapshots yet", "api: no snapshots yet"]);
        expect(await main(["list", "--json"], h.deps)).toBe(0);
        expect(h.err).toEqual([]);
    });

    it("emits one JSON document with --json", async () => {
        const h = fakeDeps();
        h.engine.snapshots = [{ target: "web", name: "2026-08-10T031500Z", createdAt: new Date("2026-08-10T03:15:00Z"), caveat: null }];
        expect(await main(["list", "--json"], h.deps)).toBe(0);
        const parsed = JSON.parse(h.out.join("\n")) as { target: string; name: string }[];
        expect(parsed).toHaveLength(1);
        expect(parsed[0].name).toBe("2026-08-10T031500Z");
    });

    it("names each target that has no snapshot yet, when others have one", async () => {
        const h = withTargets({ name: "web" }, { name: "db" }, { name: "usb" }, { name: "photos", mode: "mirror", dst: { kind: "local", path: "/srv/photos" } });
        h.engine.snapshots = [snapshotOf("web")];
        h.engine.listFailures = { usb: new SshError("gone") };
        expect(await main(["list"], h.deps)).toBe(1);
        expect(h.out).toHaveLength(3);
        expect(h.out[2]).toBe("db: no snapshots yet");
        const json = withTargets({ name: "web" }, { name: "db" });
        json.engine.snapshots = [snapshotOf("web")];
        expect(await main(["list", "--json"], json.deps)).toBe(0);
        expect(JSON.parse(json.out.join("\n"))).toHaveLength(1);
    });

    // One disk that was not plugged in hid the snapshots of every other target.
    describe("an archive that cannot be opened", () => {
        const gone = new SshError("destination root /mnt/usb does not exist");

        it("is said, by name, and the others are listed all the same - exit 1", async () => {
            const h = withTargets({ name: "usb" }, { name: "web" });
            h.engine.snapshots = [snapshotOf("web")];
            h.engine.listFailures = { usb: gone };
            expect(await main(["list"], h.deps)).toBe(1);
            expect(h.err).toEqual(["Error: could not list usb: destination root /mnt/usb does not exist"]);
            expect(h.out[1]).toContain("web");
        });

        it("leaves --json one document, of what could be listed", async () => {
            const h = withTargets({ name: "usb" }, { name: "web" });
            h.engine.snapshots = [snapshotOf("web")];
            h.engine.listFailures = { usb: gone };
            expect(await main(["list", "--json"], h.deps)).toBe(1);
            expect(JSON.parse(h.out.join("\n"))).toMatchObject([{ target: "web" }]);
        });

        // A script that reads it got nothing at all, which is no JSON.
        it("also when there is only one target, and that one cannot be listed", async () => {
            const h = withTargets({ name: "usb" });
            h.engine.listFailures = { usb: gone };
            expect(await main(["list", "--json"], h.deps)).toBe(1);
            expect([h.out, h.err]).toEqual([["[]"], ["Error: destination root /mnt/usb does not exist"]]);
            const table = withTargets({ name: "usb" });
            table.engine.listFailures = { usb: gone };
            expect(await main(["list"], table.deps)).toBe(1);
            expect(table.out).toEqual([]);
        });

        it("says one cause once, and never 'No snapshots yet' for what it could not look at", async () => {
            const h = withTargets({ name: "usb" }, { name: "usb2" });
            h.engine.listFailures = { usb: gone, usb2: gone };
            expect(await main(["list"], h.deps)).toBe(1);
            expect(h.err).toEqual(["Error: could not list usb, usb2: destination root /mnt/usb does not exist"]);
            expect(h.out).toEqual([]);
        });

        it("does not hide that another one has no snapshots yet", async () => {
            const h = withTargets({ name: "usb" }, { name: "web" });
            h.engine.listFailures = { usb: gone };
            expect(await main(["list"], h.deps)).toBe(1);
            expect(h.out).toEqual(["web: no snapshots yet"]);
        });

        it("gives a single target its own error", async () => {
            const h = withTargets({ name: "usb" }, { name: "web" });
            h.engine.listFailures = { usb: gone };
            expect(await main(["list", "usb"], h.deps)).toBe(1);
            expect(h.err.join("\n")).toContain("destination root /mnt/usb does not exist");
            expect(h.err.join("\n")).not.toContain("could not list");
        });
    });

    // "No snapshots yet. Create the first one with: backupkit run" sent people
    // who asked for a mirror round in circles.
    it.each([
        { asked: ["list", "photos"], out: ["photos: a mirror has no snapshots, only the one live copy in /srv/photos"] },
        { asked: ["list"], out: ["No snapshots yet. Create the first one with: backupkit run"] },
        { asked: ["list", "photos", "--json"], out: ["[]"] },
    ])("says what a mirror is when one is asked for: $asked", async ({ asked, out }) => {
        const h = withTargets({ name: "web" }, { name: "photos", mode: "mirror", dst: { kind: "local", path: "/srv/photos" } });
        expect(await main(asked, h.deps)).toBe(0);
        expect(h.out).toEqual(out);
    });

    it("says it for every mirror when there is nothing else", async () => {
        const h = withTargets({ name: "photos", mode: "mirror", dst: { kind: "local", path: "/srv/photos" } });
        expect(await main(["list"], h.deps)).toBe(0);
        expect(h.out).toEqual(["photos: a mirror has no snapshots, only the one live copy in /srv/photos"]);
    });
});

describe("status", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    // The question `status` exists to answer is "are my backups current", and
    // nothing in the table answered it. `lastSnapshot` came closest and only
    // half counted: it is a NAME, so the reader does the date arithmetic, and a
    // MIRROR target writes no snapshot at all, so its column was always empty.
    it("shows how long ago each target last actually backed up", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "fresh", lastSuccessAt: "2026-08-22T20:00:00.000Z" }),
            statusRow({ target: "stale", lastSuccessAt: "2026-08-19T04:00:00.000Z" }),
            // A mirror: no snapshot to name, and this column is its only signal.
            statusRow({ target: "mirror", lastSnapshot: null, lastSuccessAt: "2026-08-22T00:00:00.000Z" }),
            statusRow({ target: "virgin", lastSuccessAt: null }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        const row = (name: string): string => h.out.find((line) => line.split(/\s+/)[1] === name) as string;
        expect(row("fresh")).toContain("4h ago");
        expect(row("stale")).toContain("3d 20h ago");
        expect(row("mirror")).toContain("1d ago");
        // Not "-" and not an empty cell: a target that has never once succeeded
        // is the single most important thing this column can say.
        expect(row("virgin")).toContain("never");
    });

    // A clock that was wrong must neither render a negative age nor pass for a
    // backup made just now.
    it("a success dated in the future says so, and is only \"just now\" within an ordinary correction", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "ahead", lastSuccessAt: "2026-09-01T00:00:00.000Z" }),
            statusRow({ target: "tick", lastSuccessAt: "2026-08-23T00:00:02.000Z" }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out[1]).toContain("in the future");
        expect(h.out[2]).toContain("just now");
        // A negative duration would render as "-<something> ago".
        expect(h.out.join("\n")).not.toContain(" ago");
    });

    // The twin of the LAST SUCCESS column, and the reason the two formatters
    // are separate: a due time already PASSED is ordinary - the target is
    // waiting for the next tick, at most 30 s away - where a success in the
    // future is a broken clock. One signed formatter would have to pick one of
    // those readings and be wrong about the other.
    it("shows how long until each target is next due", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-08-23T00:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "soon", nextDueAt: "2026-08-23T03:00:00.000Z" }),
            statusRow({ target: "later", nextDueAt: "2026-08-26T04:00:00.000Z" }),
            // Already passed: due on the next tick, not an error.
            statusRow({ target: "overdue", nextDueAt: "2026-08-22T23:00:00.000Z" }),
            // Disabled targets have no next due time, and inventing one is worse.
            statusRow({ target: "off", nextDueAt: null }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        const row = (name: string): string => h.out.find((line) => line.split(/\s+/)[1] === name) as string;
        expect(row("soon")).toContain("in 3h");
        expect(row("later")).toContain("in 3d 4h");
        expect(row("overdue")).toContain("due now");
        // The NEXT DUE cell is a bare dash - the LOCK column's dash makes a
        // whole-line search useless, so match the column itself.
        expect(row("off").split(/\s{2,}/)[4]).toBe("-");
    });

    // The table answers everything except the question a person opens `status`
    // to ask. `failed 9` and a next-due six hours out said something was wrong,
    // how badly, and nothing about WHAT - so the only way to find out was to go
    // and read the log.
    it("explains WHY a target is failing, under the table", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            {
                target: "web",
                lastSnapshot: null,
                nextDueAt: "2026-08-22T22:09:15.000Z",
                lastResult: "failed",
                lastSuccessAt: null,
                consecutiveFailures: 9,
                due: true,
                overdue: false,
                lockHeld: false,
                lastError: "the destination filesystem is FULL (rsync exit 11)",
                lastErrorAt: "2026-08-22T16:09:15.000Z",
                lastWarning: null,
            },
            {
                target: "db",
                lastSnapshot: "2026-08-22T030000Z",
                nextDueAt: "2026-08-23T03:00:00.000Z",
                lastResult: "success",
                lastSuccessAt: null,
                consecutiveFailures: 0,
                due: false,
                overdue: false,
                lockHeld: false,
                lastError: null,
                lastErrorAt: null,
                lastWarning: null,
            },
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        const out = h.out.join("\n");
        // FAILED where the painter looks for it, and the last good backup first.
        expect(h.out).toContain("web: FAILED - there is NO successful backup on record, failed 9 times in a row");
        expect(h.out).toContain("  2026-08-22T16:09:15Z: the destination filesystem is FULL (rsync exit 11)");
        // The way out is in the message, not in the docs. Never `--force`: what
        // failed may be a guard that refused to empty a mirror.
        expect(out).toContain("; `backupkit run web` tries it now.");
        expect(out).not.toContain("--force");
        // A healthy target gets no block - the section is for what needs doing.
        expect(out).not.toContain("db: FAILED");
    });

    // Nothing failed, so there was nothing to show: 19 days without a backup
    // read as `success`, 0 failures.
    it("a target nobody is backing up gets a block of its own", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-09-10T03:00:00Z"));
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "web", due: false, overdue: true }),
            statusRow({ target: "db", due: true, overdue: true, lastError: "key refused", consecutiveFailures: 2, nextDueAt: "2026-09-10T03:00:00.000Z" }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out).toContain("web: NOT BACKED UP - last successful backup was 19d ago (2026-08-22T03:00:00Z)");
        expect(h.out.find((line) => line.includes("No failed run"))).toBe(
            "  No failed run is on record, and one can be going on right now. If not: is `backupkit start`, the service or your cron job running, was it started again after the last change of the config, " +
                "and can it reach the server? `backupkit run web` backs it up now, or says what is wrong.",
        );
        // A known failure explains itself; one block per target.
        expect(h.out.filter((line) => line.startsWith("db: "))).toEqual([
            "db: FAILED - last successful backup was 19d ago (2026-08-22T03:00:00Z), failed 2 times in a row",
        ]);
        expect(h.out).toContain("  Another try is due now; `backupkit run db` tries it now.");
    });

    // The snapshots of another target, whose `destination` was copied along, or of this one, whose run history is gone.
    it("a snapshot that nobody is known to have made is no backup, and is named", async () => {
        const h = fakeDeps();
        const row = { lastSuccessAt: null, lastSnapshot: "2026-08-22T030000Z", due: true, overdue: true };
        h.engine.statusRows = [
            statusRow({ ...row, target: "web" }),
            statusRow({ ...row, target: "db", lastError: "key refused", consecutiveFailures: 1 }),
            statusRow({ ...row, target: "api", lastSnapshot: null }),
            // Of this target: a run is known to have made it, however long ago.
            statusRow({ ...row, target: "old", lastSuccessAt: "2026-08-22T03:00:00.000Z" }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        const said = expect.stringContaining("  No run of this target is known to have made the newest snapshot there, 2026-08-22T030000Z: another target can");
        const at = (start: string): number => h.out.findIndex((line) => line.startsWith(start));
        expect(h.out.slice(at("web: NOT"), at("web: NOT") + 2)).toEqual(["web: NOT BACKED UP - there is NO successful backup on record", said]);
        expect(h.out.slice(at("db: FAILED"), at("db: FAILED") + 3)).toEqual([expect.any(String), expect.stringContaining("key refused"), said]);
        expect(h.out.filter((line) => line.includes("is known to have made"))).toHaveLength(2);
    });

    // The table said "warning", and nothing said which file is in no backup.
    it("a backup with a problem says what is wrong, also when runs have failed since", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            statusRow({ target: "web", lastResult: "warning", lastWarning: "NOT complete - missing /srv/private.db" }),
            statusRow({ target: "db", lastResult: "failed", lastWarning: "NOT complete - missing /a", lastError: "key refused" }),
            statusRow({ target: "api", lastWarning: "x".repeat(900) }),
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        const at = h.out.indexOf("web: Warning: the last backup has a problem");
        expect(h.out.slice(at - 1, at + 2)).toEqual(["", "web: Warning: the last backup has a problem", "  NOT complete - missing /srv/private.db"]);
        // Next to snapshots of something else nothing is deleted, the disk gets full, and `status` said only that.
        const db = h.out.indexOf("db: Warning: the last backup has a problem");
        expect(h.out.slice(db - 1, db + 3)).toEqual(["", "db: Warning: the last backup has a problem", "  NOT complete - missing /a", ""]);
        expect(h.out.slice(db + 3).join("\n")).toMatch(/^db: FAILED .*\n.*key refused/);
        expect(h.out.at(-3)).toBe(`  ${"x".repeat(800)}...`);
        expect(h.out.at(-1)).toBe("Warning: all 3 targets are backed up, but look at web, db, api");
    });

    // A skip (a full disk) counts no failure, and got no explanation at all.
    it.each([1, 0])("a failed extra run does not ask for another one: this window has its backup (%i failures)", async (consecutiveFailures) => {
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web", lastResult: "failed", lastError: "key refused", consecutiveFailures })];
        await main(["status"], h.deps);
        expect(h.out.at(-3)).toMatch(/^ {2}That was an extra run: this schedule window has its backup, the next one is due .* \(2026-08-23T03:00:00Z\)\.$/);
    });

    it("says nothing extra when every target is healthy", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            {
                target: "web",
                lastSnapshot: "2026-08-22T030000Z",
                nextDueAt: "2026-08-23T03:00:00.000Z",
                lastResult: "success",
                lastSuccessAt: null,
                consecutiveFailures: 0,
                due: false,
                overdue: false,
                lockHeld: false,
                lastError: null,
                lastErrorAt: null,
                lastWarning: null,
            },
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out.slice(2)).toEqual(["", "Success: the target is backed up"]);
    });

    // A table of ten rows has to be read. The first column and the last line are seen.
    it.each([
        { rows: [{}, {}], states: ["OK", "OK"], says: "Success: both targets are backed up" },
        { rows: [{}, {}, {}], states: ["OK", "OK", "OK"], says: "Success: all 3 targets are backed up" },
        // Due, but not for long: the next tick makes it.
        { rows: [{ due: true }], states: ["OK"], says: "Success: the target is backed up" },
        { rows: [{}, { lastWarning: "NOT complete" }], states: ["OK", "WARNING"], says: "Warning: both targets are backed up, but look at t1" },
        // An extra run failed: this window has its backup.
        { rows: [{ lastError: "key refused" }], states: ["WARNING"], says: "Warning: the target is backed up, but look at t0" },
        { rows: [{ lastError: "key refused", due: true }, { lastWarning: "x" }], states: ["FAILED", "WARNING"], says: "FAILED - 1 of 2 targets NOT backed up: t0" },
        { rows: [{ overdue: true }, { overdue: true, due: true }], states: ["FAILED", "FAILED"], says: "FAILED - 2 of 2 targets NOT backed up: t0, t1" },
        // A disabled one is not counted, whatever happened to it.
        { rows: [{}, { nextDueAt: null, lastError: "key refused" }], states: ["OK", "-"], says: "Success: the target is backed up" },
    ])("says at a glance where all of them stand: $says", async ({ rows, states, says }) => {
        const h = fakeDeps();
        h.engine.statusRows = rows.map((row, i) => statusRow({ target: `t${i}`, ...row }));
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out.slice(1, 1 + rows.length).map((line) => line.split(/\s+/)[0])).toEqual(states);
        expect(h.out.slice(-2)).toEqual(["", says]);
    });

    it("gives no verdict when every target is disabled", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [statusRow({ target: "web", nextDueAt: null })];
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out).toHaveLength(2);
    });
    it("prints aligned rows with placeholder dashes", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            {
                target: "web",
                lastSnapshot: "2026-08-10T031500Z",
                nextDueAt: "2026-08-11T00:00:00.000Z",
                lastResult: "success",
                lastSuccessAt: null,
                consecutiveFailures: 0,
                due: false,
                overdue: false,
                lockHeld: false,
                lastError: null,
                lastErrorAt: null,
                lastWarning: null,
            },
            { target: "db", lastSnapshot: null, nextDueAt: null, lastResult: null, lastSuccessAt: null, consecutiveFailures: 3, due: false, overdue: false, lockHeld: true, lastError: null, lastErrorAt: null, lastWarning: null },
        ];
        expect(await main(["status"], h.deps)).toBe(0);
        expect(h.out[0]).toMatch(/^STATE {5}TARGET\s+LAST SNAPSHOT\s+LAST SUCCESS\s+NEXT DUE\s+FAILS\s+LOCK$/);
        expect(h.out[2]).toContain("db");
        expect(h.out[2]).toContain("held");
        expect(h.out[2]).toContain("-");
        expect(h.out.join("\n")).not.toContain("[");
    });

    it("emits one JSON document with --json", async () => {
        const h = fakeDeps();
        h.engine.statusRows = [
            { target: "web", lastSnapshot: null, nextDueAt: null, lastResult: null, lastSuccessAt: null, consecutiveFailures: 0, due: false, overdue: false, lockHeld: false, lastError: null, lastErrorAt: null, lastWarning: null },
        ];
        expect(await main(["status", "--json"], h.deps)).toBe(0);
        expect(JSON.parse(h.out.join("\n"))).toEqual(h.engine.statusRows);
    });
});

describe("restore", () => {
    it("requires TARGET, SNAPSHOT, and --output", async () => {
        const missingArgs = fakeDeps();
        expect(await main(["restore", "web", "--output", "/tmp/x"], missingArgs.deps)).toBe(64);
        expect(missingArgs.err[0]).toContain("TARGET and SNAPSHOT");

        const missingOutput = fakeDeps();
        expect(await main(["restore", "web", "latest"], missingOutput.deps)).toBe(64);
        expect(missingOutput.err[0]).toContain("--output");
    });

    it("calls the engine and prints the restored line (verified marker included)", async () => {
        const h = fakeDeps();
        h.engine.restoreReport = { target: "web", snapshot: "2026-08-10T031500Z", output: "/tmp/out", verified: true, plan: null };
        expect(await main(["restore", "web", "latest", "--output", "/tmp/out", "--verify"], h.deps)).toBe(0);
        // Ctrl-C and `kill` go to the engine, which ends rsync and says what is left.
        expect(h.stops).toHaveLength(1);
        await h.stops[0]();
        expect(h.engine.calls.at(-1)?.method).toBe("stop");
        expect(h.engine.calls[0]).toEqual({
            method: "restore",
            options: { target: "web", snapshot: "latest", output: "/tmp/out", verify: true, dryRun: false },
        });
        expect(h.out).toEqual(["Restored snapshot 2026-08-10T031500Z of web to /tmp/out (contents verified)"]);
    });

    it("--dry-run reports the projected copy and says nothing was written", async () => {
        const h = fakeDeps();
        h.engine.restoreReport = {
            target: "web",
            snapshot: "2026-08-10T031500Z",
            output: "/tmp/out",
            verified: false,
            plan: { files: 1, bytes: 2048 },
        };
        expect(await main(["restore", "web", "latest", "--output", "/tmp/out", "--dry-run"], h.deps)).toBe(0);
        expect(h.engine.calls[0]).toEqual({
            method: "restore",
            options: { target: "web", snapshot: "latest", output: "/tmp/out", verify: false, dryRun: true },
        });
        expect(h.out).toEqual([
            "Would restore snapshot 2026-08-10T031500Z of web to /tmp/out: 1 file, 2.0 KiB",
            "Dry run - nothing was written. Drop --dry-run to restore.",
        ]);
    });

    it("--dry-run with an unparsable stats block still reports the plan, without a size", async () => {
        const h = fakeDeps();
        expect(await main(["restore", "web", "latest", "--output", "/tmp/out", "--dry-run"], h.deps)).toBe(0);
        expect(h.out[0]).toBe(
            "Would restore snapshot 2026-08-10T031500Z of web to /tmp/out: size unknown (rsync printed no stats)",
        );
    });

    it("refuses --dry-run with --verify instead of silently ignoring one", async () => {
        const h = fakeDeps();
        expect(await main(["restore", "web", "latest", "--output", "/tmp/out", "--dry-run", "--verify"], h.deps)).toBe(
            64,
        );
        expect(h.engine.calls).toEqual([]);
        expect(h.err.join("\n")).toContain("nothing to verify");
    });
});

describe("prune", () => {
    it("prints the plan with keep reasons; --dry-run stops after planning", async () => {
        const h = fakeDeps();
        h.engine.pruneReport = {
            targets: [
                {
                    target: "web",
                    plan: {
                        keep: [{ name: "2026-08-10T031500Z", reasons: ["newest", "last"] }],
                        prune: ["2026-08-01T031500Z"],
                    },
                    executed: false,
                    errors: [],
                },
            ],
        };
        expect(await main(["prune", "--dry-run"], h.deps)).toBe(0);
        expect(h.engine.calls[0]).toEqual({
            method: "prune",
            options: { targets: undefined, dryRun: true, force: false },
        });
        expect(h.out).toEqual([
            "web:",
            "    keep   2026-08-10T031500Z  (newest, last)",
            "    prune  2026-08-01T031500Z",
            // A closing line, like every other verb - the per-target rows scroll.
            "Dry run - nothing was deleted. 1 snapshot would be removed; drop --dry-run to apply this plan.",
        ]);
    });

    it("exits 1 when a deletion failed", async () => {
        const h = fakeDeps();
        h.engine.pruneReport = {
            targets: [
                {
                    target: "web",
                    plan: { keep: [{ name: "2026-08-10T031500Z", reasons: ["newest"] }], prune: ["2026-08-01T031500Z"] },
                    executed: true,
                    errors: ["2026-08-01T031500Z: permission denied"],
                },
            ],
        };
        expect(await main(["prune"], h.deps)).toBe(1);
        expect(h.err[0]).toContain("Error: could not prune web: 2026-08-01T031500Z: permission denied");
        expect(h.out.at(-1)).toBe("Done, with 1 error - see above.");
        h.out.length = 0;
        expect(await main(["prune", "--dry-run"], h.deps)).toBe(1);
        expect(h.out.at(-1)).toBe("Dry run - nothing was deleted. It had 1 error - see above.");
    });

    // "Done. Nothing was pruned." was all there was to read.
    it.each([
        { asked: ["prune", "photos"], first: "photos: a mirror has no snapshots to prune, only the one live copy in /srv/photos" },
        { asked: ["prune"], first: "Done. Nothing was pruned." },
        { asked: ["prune", "web"], first: "Done. Nothing was pruned." },
    ])("says what a mirror is when one is asked for: $asked", async ({ asked, first }) => {
        const h = withTargets({ name: "web" }, { name: "photos", mode: "mirror", dst: { kind: "local", path: "/srv/photos" } });
        h.engine.pruneReport = { targets: [] };
        expect(await main(asked, h.deps)).toBe(0);
        expect(h.out[0]).toBe(first);
        expect(h.out.at(-1)).toBe("Done. Nothing was pruned.");
    });

    // "every snapshot is still within retention", right below a line about one that was held back.
    it("does not say why there is nothing to prune", async () => {
        const h = fakeDeps();
        const keep = [{ name: "2026-08-10T031500Z", reasons: ["newest"] }];
        h.engine.pruneReport = { targets: [{ target: "web", plan: { keep, prune: [] }, executed: false, errors: [] }] };
        expect(await main(["prune"], h.deps)).toBe(0);
        expect(h.out).toEqual(["web:", "    keep   2026-08-10T031500Z  (newest)", "    Nothing to prune now.", "Done. Nothing was pruned."]);
    });
});

describe("unlock", () => {
    it("reports each outcome and passes --force through", async () => {
        const h = fakeDeps();
        h.engine.unlockRows = [
            { target: "web", status: "none", detail: "" },
            { target: "db", status: "removed", detail: "created 2026-08-10T02:15:02Z, past the 24h TTL" },
        ];
        expect(await main(["unlock", "--force"], h.deps)).toBe(0);
        expect(h.engine.calls[0]).toEqual({ method: "unlock", options: { targets: undefined, force: true } });
        expect(h.out).toEqual([
            "web: no lock held",
            "db: lock cleared (created 2026-08-10T02:15:02Z, past the 24h TTL)",
        ]);
        expect(h.err).toEqual([]);
    });

    it("exits 1 naming the holder and --force when the lock is live", async () => {
        const h = fakeDeps();
        h.engine.unlockRows = [{ target: "web", status: "held", detail: "pid 4242 on mbprodaan" }];
        expect(await main(["unlock"], h.deps)).toBe(1);
        expect(h.engine.calls[0]).toEqual({ method: "unlock", options: { targets: undefined, force: false } });
        expect(h.err[0]).toBe(
            "Error: web is locked by a backupkit that seems to be running (pid 4242 on mbprodaan). " +
                "Stop it, or clear the lock with `backupkit unlock web --force` when you are sure that it is gone.",
        );
        // The config that was named here has to be named there too.
        expect(await main(["unlock", "--config", "/srv/my conf.jsonc"], h.deps)).toBe(1);
        expect(h.err.at(-1)).toContain("`backupkit unlock web --force --config '/srv/my conf.jsonc'`");
    });

    // It ended with `--force`, which this user cannot do: EACCES.
    it("does not advise --force for the lock of another user", async () => {
        const h = fakeDeps();
        const detail = "taken by another user, uid 502; if that run is gone, that user or root can clear the lock with `backupkit unlock web`";
        h.engine.unlockRows = [{ target: "web", status: "held", detail }];
        expect(await main(["unlock"], h.deps)).toBe(1);
        expect(h.err).toEqual([`Error: web is locked by a backupkit that seems to be running (${detail}).`]);
    });

    it("exits 1 when a target could not be reached", async () => {
        const h = fakeDeps();
        h.engine.unlockRows = [{ target: "web", status: "failed", detail: "ssh: connection refused" }];
        expect(await main(["unlock", "web"], h.deps)).toBe(1);
        expect(h.err[0]).toBe("Error: could not unlock web: ssh: connection refused");
    });
});

describe("check", () => {
    it("prints versions, alias resolution, and jail lines with the install instruction", async () => {
        const h = fakeDeps();
        h.engine.checkReport = {
            ok: true,
            localRsync: { bin: "/opt/homebrew/bin/rsync", version: "3.2.7" },
            sshOk: true,
            remotes: [
                { remote: "example", kind: "explicit", reachable: true, rsyncVersion: "3.2.7", resolved: null, error: null },
                {
                    remote: "myserver",
                    kind: "alias",
                    reachable: true,
                    rsyncVersion: "3.4.1",
                    resolved: { hostname: "10.0.0.9", user: "backup", port: "2222" },
                    error: null,
                },
            ],
            jailLines: [
                {
                    target: "push-www",
                    remote: "example",
                    line: 'restrict,command="/usr/local/bin/backupkit-remote /srv/backups" ssh-ed25519 AAAA',
                    sharesKeyWith: [],
                },
            ],
            encryptedKeys: [],
            errors: [],
        };
        expect(await main(["check"], h.deps)).toBe(0);
        const text = h.out.join("\n");
        expect(text).toContain("Local rsync: /opt/homebrew/bin/rsync 3.2.7");
        expect(text).toContain("Remote example (explicit): reachable, rsync 3.2.7");
        expect(text).toContain("Remote myserver (alias, backup@10.0.0.9:2222): reachable, rsync 3.4.1");
        expect(text).toContain('restrict,command="/usr/local/bin/backupkit-remote /srv/backups" ssh-ed25519 AAAA');
        expect(text).toContain("# target push-www via remote example");
        expect(text).toContain("/usr/local/bin/backupkit-remote");
        expect(text).toContain("Push jail (recommended, optional)");
        expect(text).toContain('set "jail": false');
        expect(text).toContain("Check passed - backupkit is ready.");
        expect(text).not.toContain("log in with the same key");
    });

    // Two lines with one key: the server uses the first only, and nothing said so.
    it("warns once for each group of targets that share a key", async () => {
        const h = fakeDeps();
        const line = (target: string, ...sharesKeyWith: string[]) => ({ target, remote: "srv", line: `restrict ${target}`, sharesKeyWith });
        h.engine.checkReport = { ...h.engine.checkReport, jailLines: [line("a", "c"), line("b"), line("c", "a"), line("d", "e"), line("e", "d")] };
        expect(await main(["check"], h.deps)).toBe(0);
        expect(h.out.filter((entry) => entry.startsWith("Warning:"))).toEqual([
            expect.stringMatching(/^Warning: targets a, c log in with the same key\..*Give each its own entry in "remotes", with its own key\.$/),
            expect.stringContaining("targets d, e log in"),
        ]);
    });

    // The files of ten accounts, all of them of the account "backup" after a restore.
    it.each([
        { what: "root pushes to another account", over: {}, euid: 0, user: "backup", says: true },
        { what: "root pushes to root", over: {}, euid: 0, user: "root", says: false },
        { what: "nobody knows the account of an alias", over: {}, euid: 0, user: null, says: false },
        { what: "somebody pushes their own files", over: {}, euid: 501, user: "backup", says: false },
        { what: "owners are not asked for", over: { preserveOwnership: false }, euid: 0, user: "backup", says: false },
        // The account of an alias was taken for that of a push: "Pull instead", of a pull.
        { what: "it is a pull", over: {}, direction: "pull" as const, euid: 0, user: "backup", says: false },
        { what: "the target is switched off", over: {}, enabled: false, euid: 0, user: "backup", says: false },
    ])("says whose the files on the server are: $what", async ({ over, enabled = true, direction = "push" as const, euid, user, says }) => {
        for (const kind of ["alias", "explicit"] as const) {
            if (kind === "explicit" && user === null) {
                continue;
            }
            const remote = (
                kind === "alias" ? { kind, restrictedShell: false, name: "srv", alias: "myserver" } : { kind, restrictedShell: false, name: "srv", host: "h", user, port: 22 }
            ) as ResolvedRemote;
            const base = makeTarget({ name: "www", direction, remoteName: "srv", dst: { kind: "remote", remote, path: "/srv/b" }, destination: "/srv/b" });
            const targets = [{ ...base, enabled, rsync: { ...base.rsync, ...over } }];
            const h = fakeDeps({ euid, config: { ...makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets }), remotes: { srv: remote } } });
            const resolved = kind === "alias" && user !== null ? { hostname: "h", user, port: "22", proxied: false } : null;
            h.engine.checkReport = { ...h.engine.checkReport, remotes: [{ remote: "srv", kind, reachable: true, rsyncVersion: "3.4.1", resolved, error: null }] };
            await main(["check"], h.deps);
            expect(h.out.filter((line) => line.includes("Note: push target www logs in as"))).toHaveLength(says ? 1 : 0);
        }
    });

    it("prints a note for each jail-disabled push target instead of a jail line", async () => {
        const target = makeTarget({
            name: "push-www",
            direction: "push",
            jail: false,
            dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/backups" },
            destination: "/srv/backups",
        });
        const h = fakeDeps({ config: makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets: [target] }) });
        expect(await main(["check"], h.deps)).toBe(0);
        const text = h.out.join("\n");
        expect(text).not.toContain("Push jail (recommended, optional)");
        expect(text).toContain(
            'Warning: push target push-www has the jail disabled ("jail": false) - its key gets whatever access the server grants it.',
        );
    });

    // The closing lines are the operator's next command, so they must load the
    // config this check just blessed. Only /etc/backupkit is found without
    // --config, and only by root - so a checked ~/.backupkit config that
    // suggested a bare `sudo backupkit service install` sent the operator to
    // install a service over root's /etc copy, or over nothing at all.
    describe("what to do next", () => {
        it("names the checked config on both suggestions when it is not the system one", async () => {
            const h = fakeDeps({
                config: makeConfig({
                    configPath: "/Users/dan/.backupkit/config.jsonc",
                    stateDir: "/tmp/state",
                    targets: [makeTarget()],
                }),
            });
            expect(await main(["check"], h.deps)).toBe(0);
            const text = h.out.join("\n");
            expect(text).toContain("backupkit start --config /Users/dan/.backupkit/config.jsonc");
            expect(text).toContain("sudo backupkit service install --config /Users/dan/.backupkit/config.jsonc");
        });

        // `service start` without it changed the service to the config.jsonc next to it, and this one was never backed up.
        it.each([
            ["/etc/backupkit/web.jsonc", " --config /etc/backupkit/web.jsonc"],
            ["/etc/backupkit/config.json", ""],
            ["/home/R&D/config.jsonc", " --config '/home/R&D/config.jsonc'"],
        ])("a config %s", async (configPath, flag) => {
            const h = fakeDeps({ config: makeConfig({ configPath, stateDir: "/var/lib/backupkit", targets: [makeTarget()] }) });
            expect(await main(["check"], h.deps)).toBe(0);
            expect(h.out).toContain(`    in this session:   backupkit start${flag}`);
            expect(h.out).toContain(`    as a root service: sudo backupkit service install${flag}`);
        });

        it("omits --config for a config in /etc/backupkit, which every identity finds", async () => {
            const h = fakeDeps();
            expect(await main(["check"], h.deps)).toBe(0);
            const text = h.out.join("\n");
            expect(h.out).toContain("    in this session:   backupkit start");
            expect(h.out).toContain("    as a root service: sudo backupkit service install");
            expect(text).not.toContain("--config");
        });

        it("offers only `start` when a key is passphrase-protected, and says why", async () => {
            const h = fakeDeps();
            h.engine.checkReport = { ...h.engine.checkReport, encryptedKeys: [{ remote: "box", key: "/keys/id_ed25519" }] };
            expect(await main(["check"], h.deps)).toBe(0);
            const text = h.out.join("\n");
            expect(text).toContain("backupkit start");
            expect(text).toContain("as a root service: NOT POSSIBLE");
            expect(text).toContain('/keys/id_ed25519 (remote "box")');
            // Still a PASS: an encrypted key is a valid config, not an error.
            expect(text).toContain("Check passed");
            expect(h.err).toEqual([]);
        });

        // The service saved the home of root every day, and `status` called that a success.
        describe("a config with `~` in it", () => {
            const homePaths = ["targets.web.source", "stateDir"];
            /** What `check` says of a service, for one user with one HOME. */
            const lineFor = async (euid: number, home: string | undefined, paths = homePaths): Promise<string | undefined> => {
                const base = makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets: [makeTarget()] });
                const h = fakeDeps({ euid, env: home === undefined ? {} : { HOME: home }, config: { ...base, homePaths: paths } });
                expect(await main(["check"], h.deps)).toBe(0);
                expect(h.out).toContain("    in this session:   backupkit start");
                return h.out.find((line) => line.startsWith("    as a root service:"));
            };
            const command = "    as a root service: sudo backupkit service install";
            const notYet = `    as a root service: NOT YET - "~" in targets.web.source, stateDir is root's own home for a service. Write the whole path first.`;

            it("is no config for a service yet, when it was checked in another home than root's", async () => {
                expect(await lineFor(501, "/home/dan")).toBe(notYet);
                expect(await lineFor(501, userInfo().homedir)).toBe(notYet);
                // `sudo` on a Mac keeps HOME.
                expect(await lineFor(0, "/Users/dan")).toBe(notYet);
            });

            it("is one when root checked it in its own home, or without any `~`", async () => {
                expect(await lineFor(0, userInfo().homedir)).toBe(command);
                expect(await lineFor(501, "/home/dan", [])).toBe(command);
            });
        });

        it("warns that a root service resolves ssh_config aliases against ROOT's ssh_config", async () => {
            const box = { kind: "alias" as const, restrictedShell: false, name: "box", alias: "box" };
            const textFor = async (over: Partial<ResolvedTarget>, euid?: number): Promise<string> => {
                const base = makeConfig({ configPath: "/etc/backupkit/config.jsonc", stateDir: "/var/lib/backupkit", targets: [makeTarget(over)] });
                const h = fakeDeps({ config: { ...base, remotes: { box } }, ...(euid === undefined ? {} : { euid }) });
                expect(await main(["check"], h.deps)).toBe(0);
                return h.out.join("\n");
            };
            expect(await textFor({ remoteName: "box" }, 501)).toContain("Note: 1 remote (box) resolves through ssh_config. This check used YOURS; a root service uses root's ssh_config");
            // With sudo it was root's that was used, and it said this again. Nor of a remote that nothing uses.
            expect(await textFor({ remoteName: "box" }, 0)).not.toContain("ssh_config");
            expect(await textFor({ remoteName: "other" }, 501)).not.toContain("ssh_config");
            expect(await textFor({ remoteName: "box", enabled: false }, 501)).not.toContain("ssh_config");
        });

        // sudo handed on the agent of whoever ran it: "Check passed", and the service, which has none, failed every night.
        it("says that a root service has no such agent when this check had one", async () => {
            const box = { kind: "alias" as const, restrictedShell: false, name: "box", alias: "box" };
            const textFor = async (over: Partial<ResolvedTarget>, env: Record<string, string>, euid = 0): Promise<string> => {
                const base = makeConfig({ configPath: "/srv/backupkit.jsonc", stateDir: "/var/lib/backupkit", targets: [makeTarget({ remoteName: "box", ...over })] });
                const h = fakeDeps({ config: { ...base, remotes: { box } }, euid, env });
                expect(await main(["check"], h.deps)).toBe(0);
                return h.out.join("\n");
            };
            const agent = { SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1" };
            expect(await textFor({}, agent)).toContain(
                "Note: this check could use the keys in the ssh-agent of this session for 1 remote (box), and a service has no such agent. See whether it works without: sudo env -u SSH_AUTH_SOCK backupkit check --config /srv/backupkit.jsonc",
            );
            for (const [over, env, euid] of [[{}, {}, 0], [{ remoteName: "other" }, agent, 0], [{ enabled: false }, agent, 0], [{}, agent, 501]] as const) {
                expect(await textFor(over, env, euid)).not.toContain("no such agent");
            }
        });

        it("says nothing about aliases for an all-explicit config", async () => {
            const h = fakeDeps();
            expect(await main(["check"], h.deps)).toBe(0);
            expect(h.out.join("\n")).not.toContain("ssh_config");
        });
    });

    it("exits 1 and surfaces every error when a probe failed - each stated ONCE", async () => {
        const h = fakeDeps();
        h.engine.checkReport = {
            ok: false,
            localRsync: null,
            sshOk: false,
            remotes: [{ remote: "example", kind: "explicit", reachable: false, rsyncVersion: null, resolved: null, error: "host unreachable" }],
            jailLines: [],
            encryptedKeys: [],
            errors: ["rsync too old", "remote example: host unreachable"],
        };
        expect(await main(["check"], h.deps)).toBe(1);
        // Both problems are COUNTED...
        expect(h.out.join("\n")).toContain("Check FAILED - 2 problems above need fixing");
        // ...but the remote's failure was already on its own row as
        // `NOT USABLE - host unreachable`, so the closing block carries only
        // the error no row showed. Saying it twice is what made the output a wall.
        expect(h.out.join("\n")).toContain("Remote example (explicit): NOT USABLE - host unreachable");
        expect(h.err).toEqual(["Error: rsync too old"]);
    });
});

// "Local ssh: NOT USABLE" for a config file with the wrong mode sent people to
// reinstall programs that were fine.
describe("check that tested nothing", () => {
    it.each([false, true])("says so, and not that rsync and ssh are broken (streamed: %s)", async (streamed) => {
        const h = fakeDeps();
        h.engine.streamCheckProgress = streamed;
        h.engine.checkReport = {
            ok: false,
            localRsync: null,
            sshOk: false,
            untested: true,
            remotes: [],
            jailLines: [],
            encryptedKeys: [],
            errors: ["config file /c is group/other-writable"],
        };
        expect(await main(["check"], h.deps)).toBe(1);
        expect(h.out.slice(1, 3)).toEqual([
            "Local rsync: not tested (see the errors below)",
            "Local ssh:   not tested (see the errors below)",
        ]);
        expect(h.err).toEqual(["Error: config file /c is group/other-writable"]);
    });
});

describe("check streams its report instead of printing it all at the end", () => {
    /** A report with two remotes, one of them unreachable. */
    function twoRemotes(): FakeEngine["checkReport"] {
        return {
            ok: false,
            localRsync: { bin: "/usr/bin/rsync", version: "3.2.7" },
            sshOk: true,
            remotes: [
                { remote: "fast", kind: "explicit", reachable: true, rsyncVersion: "3.2.7", resolved: null, error: null },
                { remote: "down", kind: "alias", reachable: false, rsyncVersion: null, resolved: null, error: "no answer" },
            ],
            jailLines: [],
            encryptedKeys: [],
            errors: ["remote down: no answer"],
        };
    }

    it("prints each row from onProgress, and the end-of-report replay adds no duplicates", async () => {
        const h = fakeDeps();
        h.engine.checkReport = twoRemotes();
        h.engine.streamCheckProgress = true;
        expect(await main(["check"], h.deps)).toBe(1);
        const out = h.out.join("\n");
        expect(out).toContain("Local rsync: /usr/bin/rsync 3.2.7");
        expect(out).toContain("Remote fast (explicit): reachable, rsync 3.2.7");
        expect(out).toContain("Remote down (alias): NOT USABLE, but no enabled target uses it - no answer");
        // Idempotence is the whole safety of streaming + replaying: every line
        // appears exactly once.
        expect(h.out.filter((line) => line.startsWith("Local rsync:"))).toHaveLength(1);
        expect(h.out.filter((line) => line.startsWith("Local ssh:"))).toHaveLength(1);
        expect(h.out.filter((line) => line.startsWith("Remote "))).toHaveLength(2);
    });

    it("an engine that IGNORES onProgress prints byte-identical output", async () => {
        const streamed = fakeDeps();
        streamed.engine.checkReport = twoRemotes();
        streamed.engine.streamCheckProgress = true;
        await main(["check"], streamed.deps);

        const silent = fakeDeps();
        silent.engine.checkReport = twoRemotes();
        silent.engine.streamCheckProgress = false;
        await main(["check"], silent.deps);

        // The callback is a LATENCY optimization, never the source of truth.
        expect(streamed.out).toEqual(silent.out);
        expect(streamed.err).toEqual(silent.err);
    });
});

describe("logStyleFor - who is reading the log lines", () => {
    it("an interactive verb gets human console lines and hides nothing", () => {
        expect(logStyleFor()).toEqual({ human: true, timestamps: false, consoleMute: undefined });
        expect(logStyleFor({})).toEqual({ human: true, timestamps: false, consoleMute: undefined });
    });

    it("a verb left running for weeks puts the time on every line", () => {
        expect(logStyleFor({ longRunning: true })).toEqual({ human: true, timestamps: true, consoleMute: undefined });
    });

    it("a verb that prints its own failure report mutes error lines on the console", () => {
        // `backupkit run` prints `<target>: FAILED - <error>`. Without this the
        // same sentence appeared twice, once as an ERROR log line directly above
        // the report row - which is exactly what made the output unreadable.
        expect(logStyleFor({ printsFailures: true })).toEqual({ human: true, timestamps: false, consoleMute: ["error"] });
    });

    // `loaded key ... into the agent` stood in front of the document, and `jq` failed.
    it("with --json nothing but the document goes to stdout", () => {
        expect(logStyleFor({ json: true })).toEqual({ human: true, timestamps: false, consoleMute: undefined, stdout: process.stderr });
        expect(logStyleFor({ json: false })).toEqual({ human: true, timestamps: false, consoleMute: undefined, stdout: undefined });
    });

    it.each(["list", "status"])("%s asks for that", async (verb) => {
        for (const json of [true, false]) {
            const h = fakeDeps();
            const load = vi.spyOn(h.deps, "loadContext");
            await main(json ? [verb, "--json"] : [verb], h.deps);
            expect(load).toHaveBeenCalledWith(undefined, { json });
        }
    });

    it.each(["run", "check", "unlock"])("%s is such a verb", async (verb) => {
        const h = fakeDeps();
        const load = h.deps.loadContext;
        let asked: unknown;
        h.deps.loadContext = (configArg, options) => {
            asked = options;
            return load(configArg, options);
        };
        await main([verb], h.deps);
        expect(asked).toEqual({ printsFailures: true });
    });

    it("the service keeps the MACHINE format - its console is the journal", () => {
        expect(logStyleFor({ service: true })).toBeUndefined();
        expect(logStyleFor({ service: true, printsFailures: true })).toBeUndefined();
    });
});
