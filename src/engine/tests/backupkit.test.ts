/**
 * Class-level Backupkit tests over real temp directories with fake spawn and
 * transfer seams: run (due-ness, force, dry-run, backoff, report
 * persistence), status rows, listSnapshots, prune, preflight (all-alias
 * spawns no agent), check's local probes + jail-line data, and the
 * start/stop/abort flow.
 */

import { exec } from "../../exec/exec.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Backupkit, defaultRuntimeDir, type BackupkitDeps } from "../backupkit.js";
import { readTargetReports, writeTargetReport } from "../internal/reports.js";
import { ConfigError, SshError, TransferError } from "../../shared/errors.js";
import { loadConfig } from "../../config/config.js";
import type { ResolvedTarget } from "../../config/types.js";
import type { ResolvedRemote } from "../../shared/types.js";
import type { TargetRunReport } from "../types.js";
import {
    captureLogger,
    makeConfig,
    makeExecResult,
    makeKit,
    makeRemote,
    makeReport,
    makeStats,
    makeTarget,
    makeTransferResult,
    type KitFixture,
} from "./fakes.js";

describe("defaultRuntimeDir", () => {
    it("uses /run/backupkit for root on linux (systemd RuntimeDirectory owns it)", () => {
        expect(defaultRuntimeDir({}, 0, "/root", "linux")).toBe("/run/backupkit");
    });

    it("uses /var/db/backupkit/agent for root on macOS (/run absent, /var/run group-writable)", () => {
        expect(defaultRuntimeDir({}, 0, "/var/root", "darwin")).toBe("/var/db/backupkit/agent");
    });

    it("prefers XDG_RUNTIME_DIR for a non-root user, platform-independent", () => {
        expect(defaultRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/501" }, 501, "/home/u", "linux")).toBe(
            "/run/user/501/backupkit",
        );
        expect(defaultRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/501" }, 501, "/home/u", "darwin")).toBe(
            "/run/user/501/backupkit",
        );
    });

    it("falls back to ~/.backupkit/run for a non-root user without XDG_RUNTIME_DIR", () => {
        expect(defaultRuntimeDir({}, 501, "/Users/u", "darwin")).toBe("/Users/u/.backupkit/run");
    });
});

describe("Backupkit", () => {
    const fixtures: KitFixture[] = [];

    /** Track a fixture for cleanup. */
    function track(fixture: KitFixture): KitFixture {
        fixtures.push(fixture);
        return fixture;
    }

    afterEach(async () => {
        for (const fixture of fixtures.splice(0)) {
            await rm(fixture.root, { recursive: true, force: true });
        }
    });

    it("run --force: promotes a snapshot on disk and persists the report", async () => {
        const { kit, destination, stateDir } = track(await makeKit());
        const report = await kit.run({ force: true });
        expect(report.targets).toHaveLength(1);
        expect(report.targets[0].status).toBe("success");
        expect(report.targets[0].snapshot).toBe("2026-08-10T120000Z");
        expect(existsSync(join(destination, "2026-08-10T120000Z"))).toBe(true);
        expect(existsSync(join(destination, "2026-08-10T120000Z.partial"))).toBe(false);
        const files = await readdir(join(stateDir, "runs", "web"));
        expect(files).toEqual([expect.stringMatching(/^2026-08-10T120000Z_web\.[0-9a-f]{8}\.json$/)]);
    });

    it("run: a fulfilled window is not re-run without force", async () => {
        const { kit, clock } = track(await makeKit());
        await kit.run({ force: true });
        clock.now = new Date("2026-08-10T13:00:00Z"); // same day window
        const second = await kit.run();
        expect(second.targets).toHaveLength(0);
        const third = await kit.run({ force: true });
        expect(third.targets).toHaveLength(1);
    });

    it("run: the next window is due again", async () => {
        const { kit, clock } = track(await makeKit());
        await kit.run({ force: true });
        clock.now = new Date("2026-08-11T00:30:00Z");
        const next = await kit.run();
        expect(next.targets).toHaveLength(1);
        expect(next.targets[0].snapshot).toBe("2026-08-11T003000Z");
    });

    it("run: unknown target names are a ConfigError listing the configured ones", async () => {
        const { kit } = track(await makeKit());
        await expect(kit.run({ targets: ["nope"] })).rejects.toThrow(ConfigError);
        await expect(kit.run({ targets: ["nope"] })).rejects.toThrow(/configured: web/);
    });

    it("run --dry-run: no snapshot, no persisted report", async () => {
        const { kit, destination, stateDir } = track(await makeKit());
        const report = await kit.run({ force: true, dryRun: true });
        expect(report.targets).toHaveLength(1);
        expect(report.targets[0].reason).toBe("dry-run");
        expect(existsSync(join(destination, "2026-08-10T120000Z"))).toBe(false);
        expect(existsSync(join(stateDir, "runs", "web"))).toBe(false);
    });

    it("disabled targets never run unless explicitly named", async () => {
        const { kit } = track(await makeKit({ target: { enabled: false } }));
        expect((await kit.run({ force: true })).targets).toHaveLength(0);
        expect((await kit.run({ targets: ["web"], force: true })).targets).toHaveLength(1);
    });

    it("run: a caller that prints its own failure rows does not get the 'not backed up' line on top", async () => {
        const { log, lines } = captureLogger("warn");
        const fixture = track(
            await makeKit({
                deps: {
                    logger: log,
                    transfer: async () => {
                        throw new TransferError("key refused", { exitCode: 255, retriable: false, stderrTail: "" });
                    },
                },
            }),
        );
        await fixture.kit.run({ force: true });
        expect(lines.filter((line) => /not backed up this time|NOT BACKED UP/.test(line))).toHaveLength(1);
        lines.length = 0;
        const { targets } = await fixture.kit.run({ force: true, quietFailures: true });
        expect(lines).toEqual([]);
        // The row the caller prints instead has the date to say.
        expect(targets[0]).toMatchObject({ status: "failed", lastSuccessAt: null });
        // Only for that pass: the scheduler loop that follows is not muted.
        await fixture.kit.run({ force: true });
        expect(lines.length).toBeGreaterThan(0);
    });

    it("run: a due check that throws is a failed report, and the LATER targets still run", async () => {
        // The sibling-path rule, on the one-shot pass. The due check LISTS the
        // archive - an ssh round-trip for a push target, so a revoked key, a
        // changed host key or a renamed jail script all land there rather than
        // in the pipeline. Letting it escape `runPass` wrote NO report for this
        // target OR ANY LATER ONE, so `status` kept reporting the last success
        // with 0 failures and no backoff while nothing ran. The scheduler tick
        // has always recorded this; the pass did not.
        //
        // The listing is broken locally (the archive root is a FILE, so readdir
        // is ENOTDIR) rather than over ssh: same throw out of the same call,
        // with no network, no DNS and no retry budget in the test.
        const fixture = track(
            await makeKit({
                extraTargets: (archiveParent) => {
                    const apiArchive = join(archiveParent, "api-archive");
                    return [makeTarget({ name: "api", destination: apiArchive, dst: { kind: "local", path: apiArchive } })];
                },
            }),
        );
        await rm(fixture.destination, { recursive: true, force: true });
        await writeFile(fixture.destination, "not a directory\n", { mode: 0o600 });

        // The pass completes rather than unwinding on the first target.
        const report = await fixture.kit.run();

        // `api` sits AFTER `web` in document order: it must still have run.
        // And the failed one is IN the report. Left out of it, `backupkit run`
        // printed "every target is already backed up" and exited 0.
        expect(report.targets.map((t) => [t.target, t.status])).toEqual([
            ["web", "failed"],
            ["api", "success"],
        ]);
        expect(existsSync(join(fixture.root, "api-archive", "2026-08-10T120000Z"))).toBe(true);

        // ...and the failing target left a report, so status and the backoff
        // derivation can see it - the whole point of the guard.
        const [persisted] = await readTargetReports(fixture.stateDir, "web", captureLogger().log);
        expect(persisted.status).toBe("failed");
        expect(persisted.reason).toBe("due-check-failed");
        expect(persisted.error).toMatch(/ENOTDIR|not a directory/);

        const rows = await fixture.kit.status({ targets: ["web"] });
        expect(rows[0].lastResult).toBe("failed");
        expect(rows[0].consecutiveFailures).toBe(1);
    });

    it("a failed run enters backoff: skipped without force, rehydrated by a fresh instance", async () => {
        const failing = {
            transfer: async (): Promise<never> => {
                throw new TransferError("link down (exit 10)", { exitCode: 10, retriable: true, stderrTail: "" });
            },
        };
        const fixture = track(await makeKit({ deps: failing }));
        const first = await fixture.kit.run({ force: true });
        expect(first.targets[0].status).toBe("failed");

        // One minute later: due (no snapshot exists), but inside the 15-minute backoff.
        fixture.clock.now = new Date("2026-08-10T12:01:00Z");
        const waiting = (await fixture.kit.run()).targets;
        expect(waiting.map((t) => [t.status, t.reason, t.lastSuccessAt])).toEqual([["skipped", "backoff", null]]);
        expect(waiting[0].error).toBe(
            "failed 1 time in a row, next try 2026-08-10T12:15:00Z, or now with `backupkit run web`; the last error: link down (exit 10)",
        );
        // Said, not recorded: nothing ran, so there is nothing to put on record.
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(1);
        // Force bypasses backoff, and so does naming the target.
        expect((await fixture.kit.run({ force: true })).targets[0].status).toBe("failed");
        expect((await fixture.kit.run({ targets: ["web"] })).targets[0].status).toBe("failed");

        // A cold instance rehydrates the same state from the reports alone.
        const cold = new Backupkit(
            makeConfig({
                configPath: join(fixture.root, "config.jsonc"),
                stateDir: fixture.stateDir,
                targets: [fixture.target],
            }),
            {
                now: () => new Date("2026-08-10T12:02:00Z"),
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
            },
        );
        expect((await cold.run()).targets.map((t) => t.reason)).toEqual(["backoff"]);
    });

    it("every failed report carries the last success, so rotation can never lose it", async () => {
        let fail = false;
        const fixture = track(await makeKit());
        const kit = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [fixture.target] }), {
            now: () => fixture.clock.now,
            runtimeDir: join(fixture.root, "run"),
            env: {},
            hasTty: false,
            logger: captureLogger("error").log,
            probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
            estimate: async () => makeStats(),
            transfer: async (params) => {
                if (fail) {
                    throw new TransferError("key refused", { exitCode: 255, retriable: false, stderrTail: "" });
                }
                await mkdir(params.spec.dst.path, { recursive: true });
                return makeTransferResult();
            },
        });
        const [good] = (await kit.run({ force: true })).targets;
        expect([good.lastSuccessAt, good.baselineFiles]).toEqual([undefined, undefined]);
        fail = true;
        // More failures than reports are kept.
        for (let i = 1; i <= 52; i += 1) {
            fixture.clock.now = new Date(Date.parse("2026-08-10T12:00:00Z") + i * 3_600_000);
            const [failed] = (await kit.run({ force: true })).targets;
            expect(failed.lastSuccessAt).toBe("2026-08-10T12:00:00.000Z");
            expect(failed.baselineFiles).toBe(10);
        }
        const [row] = await kit.status();
        expect(row.consecutiveFailures).toBe(50);
        expect(row.lastSuccessAt).toBe("2026-08-10T12:00:00.000Z");
    });

    it("listSnapshots and restore name what is missing from a snapshot", async () => {
        const { log, lines } = captureLogger("warn");
        const fixture = track(
            await makeKit({
                deps: {
                    logger: log,
                    transfer: async (params) => {
                        await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                        return makeTransferResult({ status: "warning", skippedFiles: ["/srv/a", "/srv/b"] });
                    },
                },
            }),
        );
        await fixture.kit.run({ force: true });
        await mkdir(join(fixture.destination, "2026-08-01T000000Z", "docs"), { recursive: true });
        expect((await fixture.kit.listSnapshots()).map((info) => [info.name, info.caveat])).toEqual([
            ["2026-08-01T000000Z", null],
            ["2026-08-10T120000Z", "NOT complete - missing /srv/a and 1 more"],
        ]);
        lines.length = 0;
        await fixture.kit.restore({ target: "web", snapshot: "2026-08-01T000000Z", output: join(fixture.root, "out1"), dryRun: true }).catch(() => undefined);
        expect(lines).toEqual([]);
        await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out2"), dryRun: true }).catch(() => undefined);
        expect(lines.some((line) => line.includes("snapshot 2026-08-10T120000Z is NOT complete"))).toBe(true);
    });

    it("status: rows from reports - last result, failures, backoff-aware nextDueAt, lock state", async () => {
        const failing = {
            transfer: async (): Promise<never> => {
                throw new TransferError("link down (exit 10)", { exitCode: 10, retriable: true, stderrTail: "" });
            },
        };
        const fixture = track(await makeKit({ deps: failing }));
        await fixture.kit.run({ force: true });
        fixture.clock.now = new Date("2026-08-10T12:01:00Z");
        const [row] = await fixture.kit.status();
        expect(row.target).toBe("web");
        expect(row.lastResult).toBe("failed");
        expect(row.consecutiveFailures).toBe(1);
        expect(row.lastSnapshot).toBeNull();
        // nextDueAt = finishedAt + 15 min backoff (finishedAt ~= 12:00:00).
        expect(row.nextDueAt).toBe("2026-08-10T12:15:00.000Z");
        expect(row.lockHeld).toBe(false);

        await mkdir(join(fixture.destination, ".backupkit.lock"), { recursive: true });
        const [locked] = await fixture.kit.status();
        expect(locked.lockHeld).toBe(true);
    });

    it("status: a successful run surfaces the snapshot and clears failures", async () => {
        const { kit } = track(await makeKit());
        await kit.run({ force: true });
        const [row] = await kit.status();
        expect(row.lastResult).toBe("success");
        expect(row.lastSnapshot).toBe("2026-08-10T120000Z");
        expect(row.consecutiveFailures).toBe(0);
        expect(row.nextDueAt).toBe("2026-08-11T00:00:00.000Z");
    });

    it("status: a disabled target has no nextDueAt", async () => {
        const { kit } = track(await makeKit({ target: { enabled: false } }));
        const [row] = await kit.status();
        expect(row.nextDueAt).toBeNull();
    });

    it("listSnapshots: complete snapshots oldest first, junk names ignored", async () => {
        const fixture = track(await makeKit());
        for (const name of ["2026-08-02T000000Z", "2026-08-01T000000Z", "junk", "999999.partial"]) {
            await mkdir(join(fixture.destination, name), { recursive: true });
        }
        const infos = await fixture.kit.listSnapshots();
        expect(infos.map((info) => info.name)).toEqual(["2026-08-01T000000Z", "2026-08-02T000000Z"]);
        expect(infos[0].target).toBe("web");
        expect(infos[0].createdAt.toISOString()).toBe("2026-08-01T00:00:00.000Z");
        await expect(fixture.kit.listSnapshots({ targets: ["nope"] })).rejects.toThrow(ConfigError);
    });

    it("prune: dry-run plans without deleting; execution prunes all but the kept set", async () => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 1 } } }));
        for (const name of ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"]) {
            await mkdir(join(fixture.destination, name), { recursive: true });
        }
        const dry = await fixture.kit.prune({ dryRun: true });
        expect(dry.targets[0].executed).toBe(false);
        expect(dry.targets[0].plan.prune).toEqual(["2026-08-02T000000Z", "2026-08-01T000000Z"]);
        expect(existsSync(join(fixture.destination, "2026-08-01T000000Z"))).toBe(true);

        const real = await fixture.kit.prune();
        expect(real.targets[0].executed).toBe(true);
        expect(real.targets[0].errors).toEqual([]);
        expect(existsSync(join(fixture.destination, "2026-08-01T000000Z"))).toBe(false);
        expect(existsSync(join(fixture.destination, "2026-08-02T000000Z"))).toBe(false);
        expect(existsSync(join(fixture.destination, "2026-08-03T000000Z"))).toBe(true);
    });

    // It was deleted from under the restore, which then came up short.
    it("neither prune nor the pruning after a run touches a snapshot that is being restored", async () => {
        const [old, reading, newest] = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
        let whileRestoring: () => Promise<void> = async () => undefined;
        const { log, lines } = captureLogger("info");
        const fixture = track(
            await makeKit({
                target: { retention: { keepLast: 1 } },
                deps: {
                    logger: log,
                    execFn: async () => {
                        await whileRestoring();
                        return makeExecResult();
                    },
                },
            }),
        );
        for (const name of [old, reading, newest]) {
            await mkdir(join(fixture.destination, name), { recursive: true });
        }
        const there = async (): Promise<string[]> => (await readdir(fixture.destination)).filter((name) => name.endsWith("Z")).sort();
        const seen: unknown[] = [];
        whileRestoring = async () => {
            seen.push((await fixture.kit.prune()).targets[0].plan.prune, await there());
            seen.push((await fixture.kit.run({ force: true })).targets[0].status, await there());
        };
        await fixture.kit.restore({ target: "web", snapshot: reading, output: join(fixture.root, "out") });
        const made = "2026-08-10T120000Z";
        expect(seen).toEqual([[old], [reading, newest], "success", [reading, made]]);
        expect(lines.filter((line) => line.includes(`not pruning ${reading} yet - it is being restored right now`))).toHaveLength(2);
        // And it goes as soon as the restore is done.
        expect((await fixture.kit.prune()).targets[0].plan.prune).toEqual([reading]);
        expect(await there()).toEqual([made]);
    });

    // Retention selects on names, so anything that can create a snapshot-shaped
    // directory steers what prune keeps. The future-dated guard cannot see a
    // plant whose timestamp the planter chose to put in the PAST - and dating one
    // a second after each real snapshot takes every retention bucket, so prune
    // deletes the real history and keeps the plants (measured: 10 of 11).
    describe("prune: the past-dated insertion guard", () => {
        /** A fixture whose archive holds `names` and whose report history says `count` existed up to `newest`. */
        async function plantedFixture(names: string[], mark: { newest: string; count: number }) {
            const fixture = track(await makeKit({ target: { retention: { keepLast: 1 } } }));
            for (const name of names) {
                await mkdir(join(fixture.destination, name, "docs"), { recursive: true });
            }
            await writeTargetReport(fixture.stateDir, {
                runId: `${mark.newest}_web`,
                target: "web",
                direction: "pull",
                snapshot: mark.newest,
                status: "success",
                reason: null,
                startedAt: "2026-08-03T00:00:00.000Z",
                finishedAt: "2026-08-03T00:00:10.000Z",
                attempts: [],
                stats: null,
                skippedFiles: [],
                error: null,
                completeCount: mark.count,
            });
            return fixture;
        }

        const REAL_PLUS_PLANTS = [
            "2026-08-01T000000Z",
            "2026-08-01T000001Z", // planted, one second later - same bucket, sorts newer
            "2026-08-02T000000Z",
            "2026-08-02T000001Z", // planted
            "2026-08-03T000000Z",
        ];

        it("refuses to prune when snapshots appeared below the last run's newest, and deletes nothing", async () => {
            const fixture = await plantedFixture(REAL_PLUS_PLANTS, { newest: "2026-08-03T000000Z", count: 3 });

            const report = await fixture.kit.prune();

            expect(report.targets[0].executed).toBe(false);
            expect(report.targets[0].errors[0]).toContain("2 snapshot(s) appeared at or below");
            // Without its name it prunes every other target as well.
            expect(report.targets[0].errors[0]).toMatch(/`backupkit prune web --dry-run`.*`backupkit prune web --force`/);
            // Every name still on disk - including the real history prune would
            // otherwise have deleted to make room for the plants.
            for (const name of REAL_PLUS_PLANTS) {
                expect(existsSync(join(fixture.destination, name))).toBe(true);
            }
        });

        it("plans over the listing it COUNTED: a name planted while the lock is taken still trips the guard", async () => {
            // The count and the plan must come from ONE listing. Prune used to
            // list TWICE - once to count (before the lock) and once to plan
            // (inside it) - so a name appearing in the gap was never counted but
            // WAS planned over. That gap is two ssh round-trips wide on a push
            // target (ensureRoot, then the lock mkdir), and it is the whole
            // attack: retention selects purely on names, the future-dated split
            // cannot see a PAST-dated plant, so the plants take the keep slots
            // and the genuine history goes into the prune list - which this path
            // then deletes. The run pipeline has always pinned one listing.
            //
            // The clock is the seam that fires inside that gap: the lock's meta
            // write is the first `now()` of a prune, landing after the old
            // pre-lock listing and before the in-lock one.
            const real = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
            const planted = "2026-08-02T000001Z";
            let armed = false;
            let destination = "";
            const clock = { now: new Date("2026-08-10T12:00:00Z") };
            const fixture = track(
                await makeKit({
                    target: { retention: { keepLast: 1 } },
                    deps: {
                        now: () => {
                            if (armed) {
                                armed = false;
                                mkdirSync(join(destination, planted), { recursive: true });
                            }
                            return clock.now;
                        },
                    },
                }),
            );
            destination = fixture.destination;
            for (const name of real) {
                await mkdir(join(fixture.destination, name), { recursive: true });
            }
            await writeTargetReport(fixture.stateDir, {
                runId: "2026-08-03T000000Z_web",
                target: "web",
                direction: "pull",
                snapshot: "2026-08-03T000000Z",
                status: "success",
                reason: null,
                startedAt: "2026-08-03T00:00:00.000Z",
                finishedAt: "2026-08-03T00:00:10.000Z",
                attempts: [],
                stats: null,
                skippedFiles: [],
                error: null,
                completeCount: 3,
            });
            // Get preflight's own clock reads out of the way, then arm: the next
            // `now()` is the lock's, i.e. mid-prune.
            await fixture.kit.preflight();
            armed = true;

            const report = await fixture.kit.prune();

            expect(report.targets[0].executed).toBe(false);
            expect(report.targets[0].errors[0]).toContain("1 snapshot(s) appeared at or below");
            // Nothing deleted - keepLast:1 would otherwise have taken all three
            // real snapshots bar the newest, with the plant sitting in the middle.
            for (const name of [...real, planted]) {
                expect(existsSync(join(fixture.destination, name))).toBe(true);
            }
        });

        it("names the likely plants, clearly marked best-effort, so the operator knows where to look", async () => {
            const fixture = await plantedFixture(REAL_PLUS_PLANTS, { newest: "2026-08-03T000000Z", count: 3 });

            const report = await fixture.kit.prune();

            const message = report.targets[0].errors[0];
            expect(message).toContain("best effort");
            expect(message).toContain("2026-08-01T000001Z");
            expect(message).toContain("2026-08-02T000001Z");
        });

        it("--dry-run STILL prints the plan, because that is the review step the refusal sends you to", async () => {
            const fixture = await plantedFixture(REAL_PLUS_PLANTS, { newest: "2026-08-03T000000Z", count: 3 });

            const report = await fixture.kit.prune({ dryRun: true });

            expect(report.targets[0].executed).toBe(false);
            expect(report.targets[0].errors).toHaveLength(1);
            // The plan is what shows the operator that REAL snapshots are queued
            // for deletion - a refusal that also refuses to explain is a dead end.
            expect(report.targets[0].plan.prune.length).toBeGreaterThan(0);
        });

        it("--force prunes anyway: the guard informs the operator, it does not overrule them", async () => {
            const fixture = await plantedFixture(REAL_PLUS_PLANTS, { newest: "2026-08-03T000000Z", count: 3 });

            const report = await fixture.kit.prune({ force: true });

            expect(report.targets[0].executed).toBe(true);
            expect(report.targets[0].errors).toEqual([]);
        });

        // The run that found the plants recorded the poisoned count as normal.
        // One run later nothing looked wrong: 0 of 10 real snapshots were left.
        it("stays up run after run, for `run` and `prune` alike, until --force accepts what is there", async () => {
            const fixture = await plantedFixture(REAL_PLUS_PLANTS, { newest: "2026-08-03T000000Z", count: 3 });
            const names = async () => (await readdir(fixture.destination)).filter((name) => /Z$/.test(name)).sort();

            for (const minute of [1, 2, 3]) {
                fixture.clock.now = new Date(`2026-08-10T12:0${minute}:00Z`);
                const run = (await fixture.kit.run({ force: true })).targets[0];
                expect(run.status).toBe("warning");
                expect(run.historyInsertion).toMatchObject({ previousCount: 2 + minute, count: 4 + minute });
                expect((await fixture.kit.prune()).targets[0].errors).toHaveLength(1);
            }
            expect(await names()).toHaveLength(REAL_PLUS_PLANTS.length + 3);

            await fixture.kit.prune({ force: true });
            expect(await names()).toEqual(["2026-08-10T120300Z"]);
        });

        it("--force accepts an old snapshot copied back by hand, so retention works again", async () => {
            const kept = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
            const fixture = track(await makeKit({ target: { retention: { keepLast: 10 } } }));
            for (const name of kept.slice(1)) {
                await mkdir(join(fixture.destination, name, "docs"), { recursive: true });
            }
            await fixture.kit.run({ force: true });
            await mkdir(join(fixture.destination, kept[0], "docs"), { recursive: true });

            fixture.clock.now = new Date("2026-08-10T12:01:00Z");
            expect((await fixture.kit.run({ force: true })).targets[0].historyInsertion).not.toBeNull();
            await fixture.kit.prune({ force: true });
            expect(existsSync(join(fixture.destination, kept[0]))).toBe(true);

            fixture.clock.now = new Date("2026-08-10T12:02:00Z");
            const after = (await fixture.kit.run({ force: true })).targets[0];
            expect(after).toMatchObject({ status: "success", historyInsertion: null });
        });

        it("prunes normally when no names appeared - the count may shrink, it just may not grow", async () => {
            const fixture = await plantedFixture(["2026-08-02T000000Z", "2026-08-03T000000Z"], {
                newest: "2026-08-03T000000Z",
                count: 9,
            });

            const report = await fixture.kit.prune();

            expect(report.targets[0].executed).toBe(true);
            expect(report.targets[0].errors).toEqual([]);
            expect(existsSync(join(fixture.destination, "2026-08-02T000000Z"))).toBe(false);
        });

        // What it deletes makes room for as many plants, until the next run has counted.
        it("counts from what a prune without --force has left", async () => {
            const [oldest, middle, newest] = ["2026-08-01T000000Z", "2026-08-02T000000Z", "2026-08-03T000000Z"];
            const fixture = await plantedFixture([oldest, middle, newest], { newest, count: 3 });
            expect((await fixture.kit.prune()).targets[0].plan.prune).toEqual([middle, oldest]);
            await mkdir(join(fixture.destination, "2026-08-02T000001Z", "docs"), { recursive: true });
            expect((await fixture.kit.run({ force: true })).targets[0].historyInsertion).toMatchObject({ previousCount: 1, count: 2 });
        });

        it("prunes normally when there is no recorded run to count against", async () => {
            const fixture = track(await makeKit({ target: { retention: { keepLast: 1 } } }));
            for (const name of ["2026-08-01T000000Z", "2026-08-02T000000Z"]) {
                await mkdir(join(fixture.destination, name), { recursive: true });
            }

            const report = await fixture.kit.prune();

            expect(report.targets[0].executed).toBe(true);
            expect(report.targets[0].errors).toEqual([]);
        });
    });

    // A future-dated complete snapshot - one jail-accepted `mkdir -p --` from a
    // compromised push source, or one clock-skew event - used to brick the target
    // for good: it sorted newest, so every run failed clock-skew, and the store
    // refused to delete its newest snapshot so prune could never clear it.
    // Recovery needed shell on the archive host. Now `backupkit prune` clears it.
    it("a future-dated snapshot fails the run, is pruned by prune --force, and the target then runs again", async () => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 2 } } }));
        await fixture.kit.run({ force: true });
        // A compromised push source plants a future-dated directory in its own
        // archive root (the jail accepts the mkdir by design).
        const planted = join(fixture.destination, "2099-01-01T000000Z");
        await mkdir(join(planted, "docs"), { recursive: true });
        // The clock-skew guard still fires - a name from the future is
        // indistinguishable from a backwards clock, and refusing is right.
        fixture.clock.now = new Date("2026-08-10T12:01:00Z");
        const blocked = await fixture.kit.run({ force: true });
        expect(blocked.targets[0].status).toBe("failed");
        expect(blocked.targets[0].reason).toBe("clock-skew");

        const pruned = await fixture.kit.prune({ force: true });
        expect(pruned.targets[0].plan.prune).toEqual(["2099-01-01T000000Z"]);
        expect(existsSync(planted)).toBe(false);

        fixture.clock.now = new Date("2026-08-10T12:02:00Z");
        const healed = await fixture.kit.run({ force: true });
        expect(healed.targets[0].status).toBe("success");
    });

    it("prune needs no --force for a future-dated snapshot with nothing in it", async () => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 2 } } }));
        await fixture.kit.run({ force: true });
        await mkdir(join(fixture.destination, "2099-01-01T000000Z"));
        expect((await fixture.kit.prune()).targets[0]).toMatchObject({ executed: true, errors: [], plan: { prune: ["2099-01-01T000000Z"] } });
        expect(await readdir(fixture.destination)).toEqual(["2026-08-10T120000Z"]);
    });

    // Every good snapshot newer than a wrong clock looks like a plant: 10 of 12
    // were deleted, by the command the clock-skew error itself points at. With a
    // new state directory, or snapshots of a second host, it still did that: only
    // the ones in this host's own reports were a reason to refuse.
    it.each([
        ["this host's own snapshots", false],
        ["snapshots that no report knows", true],
    ])("prune refuses on a clock that is behind %s, and --force overrules", async (_whose, wiped) => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 5 } } }));
        await mkdir(join(fixture.destination, "2026-08-01T000000Z", "docs"), { recursive: true });
        for (const minute of [1, 2]) {
            fixture.clock.now = new Date(`2026-08-10T12:0${minute}:00Z`);
            await fixture.kit.run({ force: true });
        }
        if (wiped) {
            await rm(fixture.stateDir, { recursive: true });
        }
        fixture.clock.now = new Date("2026-08-05T00:00:00Z");
        const there = await readdir(fixture.destination);
        for (const dryRun of [true, false]) {
            const [target] = (await fixture.kit.prune({ dryRun })).targets;
            expect(target.executed).toBe(false);
            expect(target.errors).toEqual([expect.stringMatching(
                /clock reads 2026-08-05T00:00:00Z, but snapshot 2026-08-10T120200Z and 1 more are dated after that and have files\. Check the clock first.*Only if it is right.*`backupkit prune web --force`/,
            )]);
            expect(await readdir(fixture.destination)).toEqual(there);
        }
        expect((await fixture.kit.prune({ force: true })).targets[0].executed).toBe(true);
        expect(existsSync(join(fixture.destination, "2026-08-10T120100Z"))).toBe(false);
    });

    // `--force` overrules both guards. Who was told only about the clock had
    // checked only the clock, and deleted the real history in favour of the plants.
    it("prune names the clock and the planted snapshots at once", async () => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 1 } } }));
        await fixture.kit.run({ force: true });
        for (const name of ["2026-08-01T000000Z", "2099-01-01T000000Z"]) {
            await mkdir(join(fixture.destination, name, "docs"), { recursive: true });
        }
        const [{ errors, plan }] = (await fixture.kit.prune()).targets;
        expect(errors).toEqual([
            expect.stringContaining("snapshot 2099-01-01T000000Z is dated after that and has files"),
            expect.stringContaining("1 snapshot(s) appeared at or below 2026-08-10T120000Z"),
        ]);
        expect(plan.prune).toEqual([]);
        expect(await readdir(fixture.destination)).toHaveLength(3);
    });

    it("restore latest is the newest REAL snapshot, not a name from the future", async () => {
        const fixture = track(await makeKit({}));
        for (const name of ["2026-08-01T000000Z", "2099-01-01T000000Z"]) {
            await mkdir(join(fixture.destination, name), { recursive: true });
        }
        const output = `${fixture.destination}-restored`;
        const report = await fixture.kit.restore({ target: "web", snapshot: "latest", output });
        expect(report.snapshot).toBe("2026-08-01T000000Z");
    });

    // Its run can be too long ago to be on record, and "restored" was all it said.
    it("restoring an empty snapshot says so", async () => {
        for (const [files, snapshot, said] of [
            [0, "latest", "snapshot 2026-08-01T000000Z is EMPTY - there are no files in it"],
            [0, "2026-08-01T000000Z", "there are no files in snapshot 2026-08-01T000000Z, so "],
            [1, "2026-08-01T000000Z", null],
        ] as const) {
            const { log, lines } = captureLogger("warn");
            const fixture = track(
                await makeKit({
                    deps: {
                        logger: log,
                        execFn: async (_bin, args) => {
                            const output = args.at(-1) as string;
                            await (files === 0 ? undefined : writeFile(join(output, "a.txt"), "a"));
                            return makeExecResult();
                        },
                    },
                }),
            );
            await mkdir(join(fixture.destination, "2026-08-01T000000Z"));
            await fixture.kit.restore({ target: "web", snapshot, output: `${fixture.destination}-restored` });
            expect(lines).toEqual(said === null ? [] : [expect.stringContaining(said)]);
        }
    });

    it("an archive that is suddenly empty fails the run; --force starts a new one", async () => {
        const fixture = track(await makeKit({}));
        await fixture.kit.run({ force: true });
        await rm(fixture.destination, { recursive: true });
        fixture.clock.now = new Date("2026-08-20T12:00:00Z");
        // Not even with --force: that would start it on the system disk.
        for (const force of [false, true]) {
            const [missing] = (await fixture.kit.run({ force })).targets;
            expect(missing.status).toBe("failed");
            expect(existsSync(fixture.destination)).toBe(false);
        }
        await mkdir(fixture.destination, { mode: 0o700 });
        fixture.clock.now = new Date("2026-08-30T12:00:00Z");
        const [refused] = (await fixture.kit.run({})).targets;
        expect(refused).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        expect(refused.error).toContain("is its disk mounted?");
        // "Do not wait" is not "yes, start again": `start --force` says it too.
        expect((await fixture.kit.run({ force: true })).targets[0].status).toBe("failed");
        expect((await fixture.kit.run({ force: true, targets: ["web"] })).targets[0].status).toBe("success");
    });

    it("a future-dated snapshot that is the ONLY snapshot is never pruned away", async () => {
        const fixture = track(await makeKit({ target: { retention: { keepLast: 1 } } }));
        const planted = join(fixture.destination, "2099-01-01T000000Z");
        await mkdir(planted, { recursive: true });
        // The failed run sends people here, so "nothing to prune" is no answer.
        for (const options of [{}, { force: true }, { dryRun: true }]) {
            const [{ plan, errors }] = (await fixture.kit.prune(options)).targets;
            expect(plan.prune).toEqual([]);
            expect(errors).toEqual([expect.stringContaining(`move that folder out of ${fixture.destination} by hand, then make a new backup with: backupkit run web --force`)]);
        }
        await mkdir(join(fixture.destination, "2099-01-02T000000Z"));
        expect((await fixture.kit.prune()).targets[0].errors[0]).toMatch(/2099-01-01T000000Z, 2099-01-02T000000Z\).*move those folders/);
        expect(existsSync(planted)).toBe(true);
    });

    // Regression (the -e string had no program name): sshArgs returns ssh
    // OPTIONS only, so feeding it straight into rsync's -e made rsync try to
    // exec "-o" - "rsync: [sender] Failed to exec -o: No such file or
    // directory", exit 14 - and EVERY remote transfer, estimate and restore
    // failed. The engine is the seam that must supply the binary.
    it("the rsync -e command the engine builds starts with the ssh binary", async () => {
        const sshTokens: string[][] = [];
        const fixture = track(
            await makeKit({
                target: {
                    src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/data" },
                },
                deps: {
                    probeRemote: async () => "3.2.7",
                    transfer: async (params) => {
                        sshTokens.push([...params.spec.sshTokens]);
                        if (params.spec.dst.kind === "local") {
                            await mkdir(params.spec.dst.path, { recursive: true });
                        }
                        const result = makeTransferResult();
                        for (const attempt of result.attempts) {
                            params.attemptLog?.push(attempt);
                        }
                        return result;
                    },
                },
            }),
        );
        await fixture.kit.run({ force: true });
        expect(sshTokens).toHaveLength(1);
        expect(sshTokens[0][0]).toBe("ssh");
        expect(sshTokens[0].join(" ")).toMatch(/^ssh -o BatchMode=yes/);
        // And the argv the builder derives from it is a runnable -e command.
        const dashE = sshTokens[0].join(" ");
        expect(dashE.startsWith("-")).toBe(false);
    });

    // The `-e` value is a COMMAND STRING rsync word-splits before exec, so a
    // token carrying whitespace becomes EXTRA ssh arguments. validate.ts refuses
    // whitespace in every path that lands here, but the default knownHostsFile is
    // synthesized from configPath downstream of that gate - which is how
    // `--config "/tmp/a -o ProxyCommand=/tmp/evil/x/config.jsonc"` turned into
    // `-o ProxyCommand=...` and got executed by ssh as root. config.ts now
    // refuses such a config path; this is the boundary assertion that makes any
    // FUTURE path reintroducing whitespace fail loudly here instead of silently
    // becoming an ssh option.
    it("refuses to build an rsync -e command whose tokens carry whitespace or quotes", async () => {
        const fixture = track(
            await makeKit({
                deps: { probeRemote: async () => "3.2.7" },
            }),
        );
        await mkdir(join(fixture.root, "my dir"), { mode: 0o700 });
        const poisoned = new Backupkit(
            {
                ...makeConfig({
                    configPath: join(fixture.root, "config.jsonc"),
                    stateDir: fixture.stateDir,
                    targets: [
                        makeTarget({
                            destination: fixture.destination,
                            dst: { kind: "local", path: fixture.destination },
                            src: {
                                kind: "remote",
                                path: "/srv/data",
                                remote: {
                                    ...(await makeRemote(fixture.root)),
                                    // The shape the old default produced from a
                                    // config path containing a space.
                                    knownHostsFile: join(fixture.root, "my dir", "known_hosts"),
                                },
                            },
                        }),
                    ],
                }),
            },
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                execFn: async () => makeExecResult(),
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                probeRemote: async () => "3.2.7",
                loadKeysFn: async () => ({ sock: null, failures: new Map<string, string>() }),
                transfer: async () => {
                    throw new Error("the transfer must never start with a poisoned -e command");
                },
            },
        );
        const [row] = (await poisoned.run({ force: true })).targets;
        expect(row).toMatchObject({ status: "failed", reason: "run-threw" });
        expect(row.error).toMatch(/rsync -e command.*whitespace or quote characters/s);
    });

    // A lock nobody releases (a future-dated remote marker, an operator's
    // forgotten manual run) used to be invisible: LockHeldError escaped the
    // pipeline, the scheduler logged a warn and continued, and NO report was
    // written - so `status` kept reporting the last success with 0 failures
    // while the target had not run for weeks.
    it("a held destination lock still writes a report, so status stops reading green", async () => {
        const fixture = track(await makeKit());
        // Plant a live-looking lock: this process's pid and start time.
        const lockDir = join(fixture.destination, ".backupkit.lock");
        await mkdir(lockDir, { recursive: true });
        const { startTime } = await import("../../snapshots/internal/lock.js");
        await writeFile(
            join(lockDir, "meta"),
            JSON.stringify({
                pid: process.pid,
                ...(await startTime(process.pid)),
                hostname: hostname(),
                createdAt: fixture.clock.now.toISOString(),
            }),
        );
        const { targets } = await fixture.kit.run({ force: true });
        expect(targets.map((t) => [t.status, t.reason, t.lastSuccessAt])).toEqual([["skipped", "lock-held", null]]);
        expect(targets[0].error).toMatch(/another backupkit holds/);
        const [row] = await fixture.kit.status();
        expect(row.lastResult).toBe("skipped");
        expect(row.lockHeld).toBe(true);
        const files = await readdir(join(fixture.stateDir, "runs", "web"));
        expect(files).toHaveLength(1);
        const persisted = JSON.parse(await readFile(join(fixture.stateDir, "runs", "web", files[0]), "utf8"));
        expect(persisted.reason).toBe("lock-held");
        // ...and it says WHY. `lastResult: "skipped"` alone is what a healthy
        // already-backed-up tick reports too, so a target dead behind a leaked
        // lock read exactly like one with nothing to do.
        expect(row.lastError).not.toBeNull();
        expect(row.lastError).toMatch(/lock/i);
    });

    // ...but ONE report per episode, not one per tick. A target blocked behind
    // a lock nobody releases is re-tried every 30 s, and reports rotate at
    // REPORTS_KEPT - so 25 minutes of being stuck erased the entire 50-report
    // history that backoff rehydration and `status` derive from. The evidence
    // of what went wrong was destroyed by the reporting of it.
    it("a lock held across many runs writes ONE report, keeping the history it would otherwise erase", async () => {
        const fixture = track(await makeKit());
        // A real success first, so there is history worth not destroying.
        await fixture.kit.run({ force: true });
        const before = await readdir(join(fixture.stateDir, "runs", "web"));
        expect(before).toHaveLength(1);

        const lockDir = join(fixture.destination, ".backupkit.lock");
        await mkdir(lockDir, { recursive: true });
        const { startTime } = await import("../../snapshots/internal/lock.js");
        await writeFile(
            join(lockDir, "meta"),
            JSON.stringify({
                pid: process.pid,
                ...(await startTime(process.pid)),
                hostname: hostname(),
                createdAt: fixture.clock.now.toISOString(),
            }),
        );
        for (let attempt = 0; attempt < 5; attempt += 1) {
            fixture.clock.now = new Date(fixture.clock.now.getTime() + 30_000);
            const [row] = (await fixture.kit.run({ force: true })).targets;
            expect(row).toMatchObject({ reason: "lock-held", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        }
        const after = await readdir(join(fixture.stateDir, "runs", "web"));
        expect(after).toHaveLength(2);
        // The successful run is still on record.
        expect(after).toContain(before[0]);

        // A cron job is a new process each time. Fifty of them during one long backup pushed out everything, the report
        // of that backup as well: `status` said that there was none, and its snapshot was nobody's.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            fixture.clock.now = new Date(fixture.clock.now.getTime() + 600_000);
            (fixture.kit as unknown as { lockHeldBy: Map<string, string> }).lockHeldBy.clear();
            const [row] = (await fixture.kit.run({ force: true })).targets;
            expect(row).toMatchObject({ reason: "lock-held" });
        }
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toEqual(after);

        // Another one holds it the next day: `status` named the one of the day before.
        await writeFile(join(lockDir, "meta"), JSON.stringify({ pid: process.ppid, ...(await startTime(process.ppid)), hostname: hostname(), createdAt: fixture.clock.now.toISOString() }));
        fixture.clock.now = new Date("2026-08-11T12:00:00Z");
        await fixture.kit.run({ force: true });
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(3);
        expect((await fixture.kit.status())[0].lastError).toContain(`pid ${process.ppid}`);
    });

    // ...and a lock on ONE target must not take the rest of the pass down with
    // it. LockHeldError unwound the whole invocation, so every later target
    // never ran, got no report, and produced no log line naming it - `status`
    // then showed them with their last successful snapshot, `success`, 0
    // failures. The scheduler has had this containment all along (it catches
    // lock-held per target and continues); the one-shot path had not.
    it("a lock held on one target does not stop the later targets of a one-shot run", async () => {
        const fixture = track(
            await makeKit({
                extraTargets: (archiveParent) => {
                    const apiArchive = join(archiveParent, "api-archive");
                    return [makeTarget({ name: "api", destination: apiArchive, dst: { kind: "local", path: apiArchive } })];
                },
            }),
        );
        // A live-looking lock on the FIRST target only: this process's pid and start time.
        const lockDir = join(fixture.destination, ".backupkit.lock");
        await mkdir(lockDir, { recursive: true });
        const { startTime } = await import("../../snapshots/internal/lock.js");
        await writeFile(
            join(lockDir, "meta"),
            JSON.stringify({
                pid: process.pid,
                ...(await startTime(process.pid)),
                hostname: hostname(),
                createdAt: fixture.clock.now.toISOString(),
            }),
        );

        // Both are in the report. A lock used to be rethrown at the end of the
        // pass, which threw away the rows of the targets that had FAILED in it.
        const { targets } = await fixture.kit.run({ force: true });
        expect(targets.map((t) => [t.target, t.status, t.reason])).toEqual([
            ["web", "skipped", "lock-held"],
            ["api", "success", null],
        ]);

        // The second target ran, promoted its snapshot, and left a report.
        expect(existsSync(join(fixture.root, "api-archive", "2026-08-10T120000Z"))).toBe(true);
        expect(await readdir(join(fixture.stateDir, "runs", "api"))).toHaveLength(1);
        const [web, api] = await fixture.kit.status();
        expect([web.target, web.lastResult]).toEqual(["web", "skipped"]);
        expect([api.target, api.lastResult]).toEqual(["api", "success"]);
    });

    it("prune: a lock held on one target does not stop the later ones; alone, it is the error itself", async () => {
        const fixture = track(
            await makeKit({
                target: { retention: { keepLast: 1 } },
                extraTargets: (archiveParent) => {
                    const path = join(archiveParent, "api-archive");
                    return [makeTarget({ name: "api", destination: path, dst: { kind: "local", path }, retention: { keepLast: 1 } })];
                },
            }),
        );
        const api = join(fixture.root, "api-archive");
        for (const root of [fixture.destination, api]) {
            await mkdir(join(root, "2026-08-01T000000Z"), { recursive: true });
            await mkdir(join(root, "2026-08-02T000000Z"));
        }
        const { startTime } = await import("../../snapshots/internal/lock.js");
        const meta = { pid: process.pid, ...(await startTime(process.pid)), hostname: hostname() };
        await mkdir(join(fixture.destination, ".backupkit.lock"));
        await writeFile(join(fixture.destination, ".backupkit.lock", "meta"), JSON.stringify(meta));

        const [web, other] = (await fixture.kit.prune()).targets;
        expect(web).toMatchObject({ target: "web", plan: { keep: [], prune: [] }, executed: false });
        expect(web.errors).toEqual([expect.stringContaining("another backupkit holds")]);
        expect(other).toMatchObject({ target: "api", executed: true, errors: [] });
        expect((await readdir(api)).sort()).toEqual(["2026-08-02T000000Z"]);
        expect(existsSync(join(fixture.destination, "2026-08-01T000000Z"))).toBe(true);
        // Exit 3, "try again later", still works for the one target asked for.
        await expect(fixture.kit.prune({ targets: ["web"] })).rejects.toMatchObject({ code: "lock-held" });
    });

    it("prune: retention off (null) prunes nothing", async () => {
        const fixture = track(await makeKit({ target: { retention: null } }));
        await mkdir(join(fixture.destination, "2026-08-01T000000Z"), { recursive: true });
        const report = await fixture.kit.prune();
        expect(report.targets[0].plan.prune).toEqual([]);
        expect(report.targets[0].executed).toBe(false);
    });

    // Invariant 8 says the permission gate runs before ANY network I/O, but it
    // lived on run/start/restore/check only - listSnapshots and prune, the two
    // verbs an operator reaches for to confirm the archive is healthy, opened ssh
    // (and in prune's case issued `rm -rf`) with whatever key mode was on disk.
    // A sibling-path gap, so this is a table over EVERY engine verb that does
    // remote I/O: add a verb, add a row.
    it.each([
        ["listSnapshots", (kit: Backupkit) => kit.listSnapshots()],
        ["prune", (kit: Backupkit) => kit.prune()],
        ["prune --dry-run", (kit: Backupkit) => kit.prune({ dryRun: true })],
        ["run", (kit: Backupkit) => kit.run({ force: true })],
        ["restore", (kit: Backupkit) => kit.restore({ target: "web", snapshot: "latest", output: "/nonexistent/out" })],
    ])("%s fails closed on a group-writable config, before any store access", async (_name, call) => {
        const fixture = track(await makeKit());
        await chmod(join(fixture.root, "config.jsonc"), 0o666);
        await expect(call(fixture.kit)).rejects.toThrowError(/config file .* is group\/other-writable/);
        // Nothing was spawned: the gate is genuinely upstream of the store, not a
        // check that happens to run after the first ssh.
        expect(fixture.execCalls).toEqual([]);
    });

    it("a config file that is only included is judged the same", async () => {
        const fixture = track(await makeKit());
        const included = join(fixture.root, "base.jsonc");
        await writeFile(included, "{}\n", { mode: 0o600 });
        const config = makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [fixture.target] });
        const engine = () =>
            new Backupkit({ ...config, includedFiles: [included] }, { env: {}, hasTty: false, runtimeDir: join(fixture.root, "run"), logger: captureLogger("error").log });
        await expect(engine().preflight()).resolves.toBeUndefined();
        await chmod(included, 0o666);
        await expect(engine().run({ force: true })).rejects.toThrowError(`config file ${included} is group/other-writable`);
        expect(await readdir(fixture.destination)).toEqual([]);
    });

    // `check` was the last verb that spawned config-named binaries BEFORE the
    // trust gate: `localRsync()` runs `config.rsyncBin --version` and the ssh
    // probe runs `config.sshBin -V`, both above `await this.preflight()`. With a
    // group/other-writable config - the exact state the gate exists to refuse -
    // a local user set "rsyncBin": "/tmp/evil" and the next `backupkit check`
    // (the command `init` tells the operator to run) executed it as root. And
    // once the gate had failed, check went on to open ssh to every remote with
    // the very key and known_hosts it had just condemned, TOFU-pinning host keys
    // into an untrusted store on a TTY.
    it("check: a group-writable config reports the gate failure and spawns/probes NOTHING", async () => {
        const probed: string[] = [];
        const fixture = track(await makeKit());
        const kit = new Backupkit(
            {
                ...makeConfig({
                    configPath: join(fixture.root, "config.jsonc"),
                    stateDir: fixture.stateDir,
                    targets: [fixture.target],
                }),
                remotes: { srv: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" } },
            },
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: true,
                logger: captureLogger("error").log,
                execFn: async (bin, args) => {
                    probed.push(`${bin} ${args.join(" ")}`);
                    return makeExecResult();
                },
                probeRsync: async (bin) => {
                    probed.push(`${bin ?? "rsync"} --version`);
                    return { bin: "/fake/rsync", version: "3.4.4" };
                },
                probeRemote: async () => {
                    probed.push("remote probe");
                    return "3.2.7";
                },
            },
        );
        await chmod(join(fixture.root, "config.jsonc"), 0o666);
        const report = await kit.check();
        expect(report.ok).toBe(false);
        expect(report.errors.some((error) => /config file .* is group\/other-writable/.test(error))).toBe(true);
        // No config-named binary was spawned, and no ssh left the host.
        expect(probed).toEqual([]);
        expect(report.remotes).toEqual([]);
        expect(report.localRsync).toBeNull();
        expect(report.sshOk).toBe(false);
    });

    it("preflight: an all-alias config starts no agent and is idempotent", async () => {
        const fixture = track(await makeKit());
        await fixture.kit.preflight();
        await fixture.kit.preflight();
        // The runtime dir was created 0700; no agent socket appeared in it.
        expect(await readdir(join(fixture.root, "run"))).toEqual([]);
    });

    // Probing every remote in sequence costs an ssh connect timeout apiece, so
    // a report that only arrives complete leaves the terminal blank for the sum
    // of them. These events are what let `backupkit check` fill in as it goes.
    it("check: streams the local section then one event per remote, before it resolves", async () => {
        const fixture = track(
            await makeKit({
                target: {
                    direction: "push",
                    dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/backups" },
                    destination: "/srv/backups",
                },
            }),
        );
        const events: string[] = [];
        const report = await fixture.kit.check({
            onProgress: (event) => {
                events.push(event.kind === "local" ? "local" : `remote:${event.remote.remote}`);
            },
        });
        // The local section settles FIRST - a streaming printer relies on that
        // order to print its two local lines above every remote row.
        expect(events[0]).toBe("local");
        // ...then exactly one event per remote, matching the final report.
        expect(events.slice(1)).toEqual(report.remotes.map((remote) => `remote:${remote.remote}`));
        expect(events.slice(1)).toHaveLength(report.remotes.length);
    });

    it("check: emits the local event even when preflight fails, so a streaming caller never waits forever", async () => {
        const fixture = track(await makeKit());
        await chmod(join(fixture.root, "config.jsonc"), 0o666);
        const events: string[] = [];
        const report = await fixture.kit.check({ onProgress: (event) => events.push(event.kind) });
        expect(report.ok).toBe(false);
        // The section is settled - at nothing - and said so.
        expect(events).toEqual(["local"]);
    });

    it("check: local probes ok, no remotes, no jail lines", async () => {
        const { kit } = track(await makeKit());
        const report = await kit.check();
        expect(report.ok).toBe(true);
        expect(report.localRsync).toEqual({ bin: "/fake/rsync", version: "3.4.4" });
        expect(report.sshOk).toBe(true);
        expect(report.remotes).toEqual([]);
        expect(report.jailLines).toEqual([]);
        expect(report.errors).toEqual([]);
    });

    it("check: a refused local rsync lands in errors and clears ok", async () => {
        const { kit } = track(
            await makeKit({
                deps: {
                    probeRsync: async () => {
                        throw new TransferError("rsync too old", { exitCode: null, retriable: false, stderrTail: "" });
                    },
                },
            }),
        );
        const report = await kit.check();
        expect(report.ok).toBe(false);
        expect(report.localRsync).toBeNull();
        expect(report.errors.some((error) => error.includes("rsync too old"))).toBe(true);
    });

    it("check: alias push target gets the restriction prefix + append-your-key instruction", async () => {
        const fixture = track(
            await makeKit({
                target: {
                    direction: "push",
                    dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/backups" },
                    destination: "/srv/backups",
                },
            }),
        );
        const report = await fixture.kit.check();
        expect(report.jailLines).toHaveLength(1);
        expect(report.jailLines[0].line).toBe(
            'restrict,command="/usr/local/bin/backupkit-remote \'/srv/backups\'" ' +
                '<append the public key your ssh_config uses for "myserver": ssh-add -L, or the .pub of its IdentityFile>',
        );
    });

    // The 2.0 upgrade hazard, and the only one that fails SILENTLY. A config
    // written for 1.x still validates and still runs; it just points at the
    // shared PARENT of what is now the archive root, so the target starts a
    // second, empty archive there while the real history sits one level down -
    // invisible to `list`, never pruned, never a --link-dest base, and the next
    // run copies everything again un-hardlinked. `check` is where that has to be
    // named, because nothing else about the run looks wrong.
    describe("check: the pre-2.0 archive layout is named, not silently abandoned", () => {
        it("reports snapshots found one level below the destination, and names the config edit", async () => {
            const fixture = track(await makeKit());
            await mkdir(join(fixture.destination, "web", "2026-08-01T000000Z"), { recursive: true });

            const report = await fixture.kit.check();

            expect(report.ok).toBe(false);
            const found = report.errors.find((error) => error.includes("snapshots found one level below"));
            expect(found).toContain(join(fixture.destination, "web"));
            expect(found).toContain(`"destination": "${join(fixture.destination, "web")}"`);
        });

        it("stays quiet when the subdirectory holds nothing snapshot-shaped", async () => {
            // A target's destination may legitimately contain a directory whose
            // name happens to match the target's. Only actual snapshot names
            // there mean the pre-2.0 layout.
            const fixture = track(await makeKit());
            await mkdir(join(fixture.destination, "web", "notes"), { recursive: true });

            const report = await fixture.kit.check();

            expect(report.errors.filter((error) => error.includes("one level below"))).toEqual([]);
        });

        it("stays quiet on a mirror target, which never had a target-name level", async () => {
            const fixture = track(await makeKit({ target: { mode: "mirror", retention: null, minFree: null } }));
            await mkdir(join(fixture.destination, "web", "2026-08-01T000000Z"), { recursive: true });

            const report = await fixture.kit.check();

            expect(report.errors.filter((error) => error.includes("one level below"))).toEqual([]);
        });
    });

    // "Check passed - backupkit is ready", and every run was skipped.
    describe("check: a local destination without the free space that minFree asks for", () => {
        const HUGE = { kind: "bytes", bytes: Number.MAX_SAFE_INTEGER / 2 } as const;

        it("fails, and names the setting", async () => {
            const fixture = track(await makeKit({ target: { minFree: HUGE } }));
            const report = await fixture.kit.check();
            expect(report.ok).toBe(false);
            expect(report.errors).toEqual([expect.stringMatching(/^target web: not enough free disk space, so every run is skipped: needs 256\.0 MiB plus the .* that `minFree` keeps free, only .* free$/)]);
        });

        it.each([
            ["with the guard off", { minFree: null }],
            ["with enough", { minFree: { kind: "bytes", bytes: 0 } as const }],
            ["for a disabled target", { minFree: HUGE, enabled: false }],
            ["for a mirror", { mode: "mirror" as const, retention: null, minFree: HUGE }],
        ])("not %s", async (_label, target) => {
            expect((await track(await makeKit({ target })).kit.check()).errors).toEqual([]);
        });

        // With `minFree: false` nobody had looked at it.
        it("a disk on which nothing can be written is one problem, with the guard off as well", async () => {
            const { LocalSnapshotStore } = await import("../../snapshots/internal/local-store.js");
            const full = vi.spyOn(LocalSnapshotStore.prototype, "tryWrite").mockRejectedValue(new Error("ENOSPC: no space left on device"));
            try {
                expect((await track(await makeKit({ target: { minFree: null } })).kit.check()).errors).toEqual(["target web: ENOSPC: no space left on device"]);
                expect((await track(await makeKit({ target: { mode: "mirror", retention: null, minFree: null } })).kit.check()).errors).toEqual([]);
            } finally {
                full.mockRestore();
            }
        });

        it("says one thing at a time", async () => {
            const fixture = track(await makeKit({ target: { minFree: HUGE } }));
            await mkdir(join(fixture.destination, "web", "2026-08-01T000000Z"), { recursive: true });
            expect((await fixture.kit.check()).errors).toEqual([expect.stringContaining("one level below")]);
        });
    });

    it("check: a jail-disabled push target produces no jail line (and no .pub read error)", async () => {
        const fixture = track(
            await makeKit({
                target: {
                    direction: "push",
                    jail: false,
                    dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/backups" },
                    destination: "/srv/backups",
                },
            }),
        );
        const report = await fixture.kit.check();
        expect(report.jailLines).toEqual([]);
        expect(report.ok).toBe(true);
    });

    it("check: explicit push target embeds the real public key after the restriction prefix", async () => {
        const fixture = track(await makeKit());
        const keyPath = join(fixture.root, "id_ed25519");
        await writeFile(keyPath, "private", { mode: 0o600 });
        await writeFile(`${keyPath}.pub`, "ssh-ed25519 AAAAtest comment\n", { mode: 0o644 });
        const pushTarget = makeTarget({
            name: "push",
            direction: "push",
            destination: "/srv/backups",
            dst: {
                kind: "remote",
                remote: {
                    kind: "explicit",
                    restrictedShell: false,
                    name: "srv",
                    host: "10.0.0.1",
                    user: "backup",
                    port: 22,
                    identityFile: keyPath,
                    passphrase: null,
                    knownHostsFile: join(fixture.root, "known_hosts"),
                },
                path: "/srv/backups",
            },
        });
        const cold = new Backupkit(
            makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [pushTarget] }),
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                execFn: async () => makeExecResult(),
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                loadKeysFn: async () => ({ sock: null, failures: new Map<string, string>() }),
            },
        );
        const report = await cold.check();
        expect(report.jailLines[0].line).toBe(
            'restrict,command="/usr/local/bin/backupkit-remote \'/srv/backups\'" ssh-ed25519 AAAAtest comment',
        );
    });

    it("check: a destination with spaces and quotes is shell- and authorized_keys-safe", async () => {
        // A local-with-spaces destination is legitimate; a naive line would let the
        // space widen $ROOT and the quote break out of command="...". The generated
        // line must survive BOTH nesting layers and hand backupkit-remote the whole
        // destination as exactly one $1 argument.
        const destination = '/Volumes/My "Backups"';
        const fixture = track(
            await makeKit({
                target: {
                    direction: "push",
                    dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: destination },
                    destination,
                },
            }),
        );
        const report = await fixture.kit.check();
        const line = report.jailLines[0].line;
        expect(line).toContain(
            'restrict,command="/usr/local/bin/backupkit-remote \'/Volumes/My \\"Backups\\"\'"',
        );

        // Emulate sshd: strip the command="..." field, undo authorized_keys
        // backslash-escaping, then let a shell parse it and report $1.
        const field = /command="((?:\\.|[^"\\])*)"/.exec(line)![1].replace(/\\(["\\])/g, "$1");
        const parsed = await exec("sh", ["-c", `set -- ${field}; shift; printf %s "$1"`]);
        expect(parsed.stdout).toBe(destination);
    });

    it("start/stop: the immediate tick runs the due target, stop resolves the loop", async () => {
        const fixture = track(await makeKit({ deps: { tickMs: 20 } }));
        const loop = fixture.kit.start();
        // Poll until the first run's snapshot appears.
        const snapshot = join(fixture.destination, "2026-08-10T120000Z");
        // Generous budget, not a slow test: the loop exits the moment the
        // snapshot appears (a few ticks), and only a machine under heavy
        // parallel-test load ever gets near the ceiling. A 2 s budget made this
        // fail intermittently in a full run and never on its own.
        for (let i = 0; i < 1000 && !existsSync(snapshot); i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(existsSync(snapshot)).toBe(true);
        await fixture.kit.stop();
        await loop;
    });

    it("stop aborts an in-flight transfer and its report lands as aborted", async () => {
        // Wait for the transfer to ACTUALLY be in flight, not for a duration
        // that is usually long enough - the same flake the one-shot case below
        // documents: under a loaded parallel run a fixed 100 ms sleep landed
        // stop() before the scheduler had reached the transfer, so the run
        // finished normally and no "aborted" report was ever written.
        let started: () => void = () => {};
        const inFlight = new Promise<void>((resolve) => {
            started = resolve;
        });
        const fixture = track(
            await makeKit({
                deps: {
                    tickMs: 20,
                    transfer: async (params) =>
                        new Promise((_resolve, reject) => {
                            started();
                            params.signal?.addEventListener("abort", () =>
                                reject(new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" })),
                            );
                        }),
                },
            }),
        );
        const loop = fixture.kit.start();
        await inFlight;
        await fixture.kit.stop();
        await loop;
        const files = await readdir(join(fixture.stateDir, "runs", "web"));
        expect(files).toHaveLength(1);
        const { readFile } = await import("node:fs/promises");
        const persisted = JSON.parse(await readFile(join(fixture.stateDir, "runs", "web", files[0]), "utf8"));
        expect(persisted.status).toBe("aborted");
        // The partial stays for resume.
        expect(existsSync(join(fixture.destination, "2026-08-10T120000Z.partial"))).toBe(false); // fake transfer never created it
    });

    it("stop() aborts an in-flight one-shot run(): the report lands as aborted", async () => {
        // Regression: run() had no abort path, so a signalled `backupkit run`
        // silently kept the transfer going and orphaned the rsync child.
        let started: () => void = () => {};
        const inFlight = new Promise<void>((resolve) => {
            started = resolve;
        });
        const fixture = track(
            await makeKit({
                deps: {
                    transfer: async (params) =>
                        new Promise((_resolve, reject) => {
                            started();
                            params.signal?.addEventListener("abort", () =>
                                reject(new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" })),
                            );
                        }),
                },
            }),
        );
        const running = fixture.kit.run({ force: true });
        // Wait for the transfer to ACTUALLY be in flight, not for a duration
        // that is usually long enough. A fixed 100 ms sleep made this test
        // flaky under a loaded parallel run: the pipeline had not reached the
        // transfer yet, so stop() landed before there was anything to abort and
        // the run finished normally.
        await inFlight;
        await fixture.kit.stop();
        const report = await running;
        expect(report.targets).toHaveLength(1);
        expect(report.targets[0].status).toBe("aborted");
        const files = await readdir(join(fixture.stateDir, "runs", "web"));
        const persisted = JSON.parse(await readFile(join(fixture.stateDir, "runs", "web", files[0]), "utf8"));
        expect(persisted.status).toBe("aborted");
    });

    it("check: accept-new (TOFU pinning) only on a real TTY - a non-TTY check pins strictly", async () => {
        // Regression for invariant 5: check() hardcoded the interactive ssh
        // context, so an unattended `backupkit check` (cron, CI, `< /dev/null`)
        // silently TOFU-pinned whatever host key was presented.
        const fixture = track(await makeKit());
        const sshLog = join(fixture.root, "ssh-args.jsonl");
        const fakeSsh = join(fixture.root, "fake-ssh");
        await writeFile(
            fakeSsh,
            "#!/usr/bin/env node\n" +
                `require("node:fs").appendFileSync(${JSON.stringify(sshLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
                'process.stdout.write("rsync  version 3.2.7  protocol version 31\\n");\n',
            { mode: 0o755 },
        );
        /** A kit over one alias remote and the recording fake ssh binary, with the given TTY state. */
        function kitWithTty(hasTty: boolean): Backupkit {
            return new Backupkit(
                {
                    ...makeConfig({
                        configPath: join(fixture.root, "config.jsonc"),
                        stateDir: fixture.stateDir,
                        targets: [fixture.target],
                    }),
                    remotes: { srv: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" } },
                    sshBin: fakeSsh,
                },
                {
                    now: () => fixture.clock.now,
                    runtimeDir: join(fixture.root, "run"),
                    env: {},
                    hasTty,
                    logger: captureLogger("error").log,
                    execFn: async () => makeExecResult(),
                    probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                    // The probe travels through the check()-built runRemote closure,
                    // so the real ssh argv (and its StrictHostKeyChecking) is recorded.
                    probeRemote: async (params) => {
                        await params.runRemote(["rsync", "--version"]);
                        return "3.2.7";
                    },
                },
            );
        }
        /** The recorded ssh argv lines that carry a StrictHostKeyChecking option. */
        async function strictnessLines(): Promise<string[][]> {
            const lines = (await readFile(sshLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
            return lines.filter((argv) => argv.some((arg) => arg.startsWith("StrictHostKeyChecking")));
        }

        await kitWithTty(false).check();
        const unattended = await strictnessLines();
        expect(unattended.length).toBeGreaterThan(0);
        expect(unattended.every((argv) => argv.includes("StrictHostKeyChecking=yes"))).toBe(true);

        await rm(sshLog, { force: true });
        await kitWithTty(true).check();
        const interactive = await strictnessLines();
        expect(interactive.length).toBeGreaterThan(0);
        // Accepted once, and then asked again in the way of every backup.
        const policy = interactive.map((argv) => argv.find((arg) => arg.startsWith("StrictHostKeyChecking")));
        expect(policy).toEqual(["StrictHostKeyChecking=accept-new", "StrictHostKeyChecking=yes"]);
    });

    it("run path enforces the remote rsync floor: refusal fails the target without transfer, success is probed once", async () => {
        // Regression for invariant 11: the floor was only enforced in check(),
        // so a downgraded remote kept transferring on every run/daemon pass.
        let probeOk = false;
        let probeCount = 0;
        let transferCount = 0;
        const fixture = track(
            await makeKit({
                target: {
                    src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/data" },
                },
                deps: {
                    probeRemote: async () => {
                        probeCount += 1;
                        if (!probeOk) {
                            throw new Error("rsync too old on myserver (3.1.3 < 3.2.5) - refused");
                        }
                        return "3.2.7";
                    },
                    transfer: async (params) => {
                        transferCount += 1;
                        if (params.spec.dst.kind === "local") {
                            await mkdir(params.spec.dst.path, { recursive: true });
                        }
                        const result = makeTransferResult();
                        for (const attempt of result.attempts) {
                            params.attemptLog?.push(attempt);
                        }
                        return result;
                    },
                },
            }),
        );
        const first = await fixture.kit.run({ force: true });
        expect(first.targets[0].status).toBe("failed");
        expect(first.targets[0].reason).toBe("remote-unavailable");
        expect(first.targets[0].error).toContain("rsync too old");
        fixture.clock.now = new Date("2026-08-10T12:01:00Z");
        const second = await fixture.kit.run({ force: true });
        expect(second.targets[0].status).toBe("failed");
        expect(probeCount).toBe(2); // failures are never cached - a fixed host re-probes
        expect(transferCount).toBe(0); // never a silent transfer below the floor
        probeOk = true;
        fixture.clock.now = new Date("2026-08-10T12:02:00Z");
        expect((await fixture.kit.run({ force: true })).targets[0].status).toBe("success");
        fixture.clock.now = new Date("2026-08-10T12:03:00Z");
        expect((await fixture.kit.run({ force: true })).targets[0].status).toBe("success");
        expect(probeCount).toBe(3); // success memoized per connection identity per process
        expect(transferCount).toBe(2);
    });

    // rsync.remoteRsyncBin is per TARGET, so two targets can share one remote
    // while pointing --rsync-path at different binaries. Memoizing the probe on
    // the connection identity alone let the first target's result stand in for
    // the second's, and the second's binary - the one its transfer actually
    // uses - was never checked against the floor (invariant 11).
    it("probes each remoteRsyncBin on a shared remote: an old binary is refused even after a modern sibling passed", async () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };
        const probed: (string | null)[] = [];
        const fixture = track(
            await makeKit({
                target: { name: "modern", src: { kind: "remote", remote, path: "/srv/data" } },
                // A sibling target on the SAME remote, pinned to an old binary.
                // Its gate fails before the pipeline, so its archive stays empty.
                extraTargets: (archiveParent) => {
                    const legacyArchive = join(archiveParent, "legacy-archive");
                    return [
                        makeTarget({
                            name: "legacy",
                            destination: legacyArchive,
                            src: { kind: "remote", remote, path: "/srv/data" },
                            dst: { kind: "local", path: legacyArchive },
                            rsync: { ...makeTarget().rsync, remoteRsyncBin: "/opt/legacy/bin/rsync" },
                        }),
                    ];
                },
                deps: {
                    probeRemote: async (params) => {
                        probed.push(params.remoteRsyncBin);
                        if (params.remoteRsyncBin === "/opt/legacy/bin/rsync") {
                            throw new Error("rsync 3.1.3 on myserver is below the required floor 3.2.5");
                        }
                        return "3.2.7";
                    },
                },
            }),
        );

        const report = await fixture.kit.run({ force: true });
        expect(report.targets.map((row) => [row.target, row.status])).toEqual([
            ["modern", "success"],
            ["legacy", "failed"],
        ]);
        expect(report.targets[1].reason).toBe("remote-unavailable");
        expect(report.targets[1].error).toContain("below the required floor 3.2.5");
        // Both binaries were probed - the shared host did not mask the second.
        expect(probed).toEqual([null, "/opt/legacy/bin/rsync"]);
    });

    // "Check FAILED - 1 problem above", under a row that said "reachable"; and in the other order the whole server was
    // "NOT USABLE", with no word about which target. For a target that is off it failed for ever.
    it.each([
        { old: "the first one", bins: ["/old/rsync", null], enabled: [true, true], about: "a", probed: ["/old/rsync", null] },
        { old: "the second one", bins: [null, "/old/rsync"], enabled: [true, true], about: "b", probed: [null, "/old/rsync"] },
        { old: "one of a target that is off", bins: ["/old/rsync", null], enabled: [false, true], about: null, probed: [null] },
        { old: "the only one, of targets that are off", bins: ["/old/rsync", "/old/rsync"], enabled: [false, false], about: "", probed: ["/old/rsync"] },
    ])("check: two rsyncs on one server, of which $old is too old", async ({ bins, enabled, about, probed }) => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };
        const seen: (string | null)[] = [];
        const target = (index: number): Partial<ResolvedTarget> => ({
            name: "ab"[index],
            enabled: enabled[index],
            src: { kind: "remote", remote, path: `/srv/${index}` },
            rsync: { ...makeTarget().rsync, remoteRsyncBin: bins[index] },
        });
        const fixture = track(await makeKit());
        await mkdir(join(fixture.root, "b"), { recursive: true, mode: 0o700 });
        const targets = [0, 1].map((index) =>
            makeTarget({ ...target(index), destination: join(fixture.root, "ab"[index]), dst: { kind: "local", path: join(fixture.root, "ab"[index]) } }),
        );
        const kit = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets, remotes: [remote] }), {
            now: () => fixture.clock.now,
            runtimeDir: join(fixture.root, "run"),
            env: {},
            hasTty: false,
            logger: captureLogger("error").log,
            execFn: async () => makeExecResult(),
            probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
            probeRemote: async ({ remoteRsyncBin }) => {
                seen.push(remoteRsyncBin);
                if (remoteRsyncBin !== null) {
                    throw new Error("rsync 2.6.9 is too old");
                }
                return "3.4.4";
            },
        });
        const report = await kit.check();
        expect(seen).toEqual(probed);
        const row = report.remotes.find((one) => one.remote === "srv");
        const error = about === null ? null : `rsync 2.6.9 is too old${about === "" ? "" : ` (this is about the rsync of ${about})`}`;
        expect(row).toMatchObject({ reachable: about === null, error });
        // Each is on its row, word for word: what is only counted there is printed nowhere.
        expect(report.errors.filter((line) => line.includes("too old"))).toEqual(about === null || about === "" ? [] : [`remote srv: ${error}`]);
    });

    // The same connection for each of them, and three times the same problem, each said to be about the rsync of one target.
    it("check: a server that refuses the key is one problem, whatever number of rsyncs is used there", async () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };
        const fixture = track(await makeKit());
        const targets = ["a", "b", "c"].map((name) => ({ ...fixture.target, name, src: { kind: "remote" as const, remote, path: "/srv" }, rsync: { ...fixture.target.rsync, remoteRsyncBin: `/${name}/rsync` } }));
        const probeRemote = vi.fn(async (): Promise<never> => Promise.reject(new SshError("the server refused the key")));
        const kit = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets, remotes: [remote] }), {
            now: () => fixture.clock.now, runtimeDir: join(fixture.root, "run"), env: {}, hasTty: false, logger: captureLogger("error").log,
            execFn: async () => makeExecResult(), probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }), probeRemote,
        });
        const { errors, remotes } = await kit.check();
        expect(errors.filter((line) => line.includes("refused the key"))).toEqual(["remote srv: the server refused the key"]);
        expect(remotes[0]).toMatchObject({ reachable: false, error: "the server refused the key" });
        expect(probeRemote).toHaveBeenCalledTimes(1);
    });

    // `check` said "ready", and every backup failed: root had made the folder, as the docs show for one on this machine.
    describe.skipIf(process.getuid?.() === 0)("check: a folder on a server that no run could write in", () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };

        /** What `check` finds wrong for a push to `path` below the fixture, whose `closed` folder nobody may write in. */
        async function problems(path: string, over: Partial<ResolvedTarget> | ((own: ResolvedTarget, root: string) => Partial<ResolvedTarget>) = {}, closed = "closed", ssh = 'eval "$last"', bad = false, last: Partial<TargetRunReport> | null = null): Promise<{ errors: string[]; root: string; asked: string }> {
            const fixture = track(await makeKit());
            const { root } = fixture;
            await mkdir(join(root, "closed", "web"), { recursive: true });
            await writeFile(join(root, "ssh"), `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$last" >> ${join(root, "asked")}\n${ssh}\n`, { mode: 0o755 });
            await chmod(join(root, closed), 0o500);
            const destination = join(root, path);
            const push = { ...fixture.target, direction: "push" as const, jail: false, destination, dst: { kind: "remote" as const, remote, path: destination }, ...(typeof over === "function" ? over(fixture.target, root) : over) };
            const old = { ...push, name: "old", enabled: true, src: { kind: "remote" as const, remote, path: "/srv" }, direction: "pull" as const, dst: fixture.target.dst, destination: fixture.target.destination, mode: "snapshot" as const, retention: null, rsync: { ...push.rsync, remoteRsyncBin: "/old/rsync" } };
            const kit = new Backupkit(
                { ...makeConfig({ configPath: join(root, "config.jsonc"), stateDir: fixture.stateDir, targets: bad ? [push, old] : [push], remotes: [remote] }), sshBin: join(root, "ssh") },
                {
                    now: () => fixture.clock.now, runtimeDir: join(root, "run"), env: {}, hasTty: false, logger: captureLogger("error").log,
                    execFn: async () => makeExecResult(), probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                    probeRemote: async ({ remoteRsyncBin }) => (remoteRsyncBin !== "/old/rsync" ? "3.4.4" : Promise.reject(new Error("rsync 2.6.9 is too old"))),
                },
            );
            if (last !== null) {
                await writeTargetReport(fixture.stateDir, makeReport({ target: "web", mode: push.mode, archive: `myserver:${destination}`, status: "success", snapshot: "2026-08-09T120000Z", startedAt: "2026-08-09T12:00:00.000Z", finishedAt: "2026-08-09T12:00:10.000Z", ...last }));
            }
            const { errors } = await kit.check();
            await chmod(join(root, closed), 0o700);
            return { errors: errors.filter((line) => line.startsWith("target web")), root, asked: await readFile(join(root, "asked"), "utf8") };
        }
        const mirror = { mode: "mirror", retention: null, minFree: null } as const;

        it.each([["closed/web", "closed/web"], ["closed/new", "closed"], ["closed/a/new", "closed"]])("snapshots in %s", async (path, closed) => {
            const { errors } = await problems(path, {}, closed);
            expect(errors).toEqual([expect.stringMatching(/^target web: .*write test in the archive.*Permission denied/) as string]);
        });

        /** A server where the folder belongs to somebody else. */
        const OTHERS = `case "$last" in "'test' '-O'"*) exit 1 ;; esac; eval "$last"`;

        it("a mirror in one, or in a folder that rsync cannot make", async () => {
            for (const [path, closed, named, ssh] of [["closed/web", "closed/web", "closed/web", OTHERS], ["closed/new", "closed", "closed"], ["none/new", "closed", "none"]]) {
                const { errors, root } = await problems(path, mirror, closed, ssh);
                expect(errors).toEqual([`target web: ${join(root, named)} on the server is not there, or this account may not write in it`]);
            }
        });

        // The copy of a source that nobody may write in. Every run of it succeeds, and `check` failed for ever.
        it("not a mirror in one of its own account", async () => {
            expect((await problems("closed/web", mirror, "closed/web")).errors).toEqual([]);
        });

        it("a mirror in what is no folder", async () => {
            for (const make of ["touch", "ln -s nowhere"]) {
                const { errors, root } = await problems("file", mirror, "closed", `[ -e "$0.made" ] || { : > "$0.made"; ${make} "\${0%/*}/file"; }; eval "$last"`);
                expect(errors).toEqual([`target web: ${join(root, "file")} on the server is not a folder`]);
            }
        });

        it("is found as well when another rsync on that server is too old", async () => {
            expect((await problems("closed/web", {}, "closed/web", undefined, true)).errors).toHaveLength(1);
        });

        it("a good one leaves nothing behind, and a target that is off is not asked about", async () => {
            const { errors, root } = await problems("new/web");
            expect([errors, await readdir(join(root, "new", "web"))]).toEqual([[], []]);
            expect((await problems("web", mirror)).errors).toEqual([]);
            const off = await problems("closed/web", { enabled: false }, "closed/web");
            expect([off.errors, off.asked.includes("mkdir")]).toEqual([[], false]);
        });

        // The server was restarted, and its disk was not mounted. Every run refused, and `check` said "ready".
        it.each([{}, mirror])("one that is empty although there was a backup in it (%j)", async (over) => {
            const isMirror = "mode" in over;
            const report = isMirror ? { snapshot: null } : {};
            /** What it finds of `path`, with a run on record, on a server that has made the folder `made` in it. */
            const found = async (path: string, made: string | null, more: Partial<TargetRunReport> = {}): Promise<string[]> =>
                (await problems(path, over, "closed", `${made === null ? "" : `mkdir -p "\${0%/*}/${path}/${made}"; `}eval "$last"`, false, { ...report, ...more })).errors;
            const says = (path: string) => [expect.stringMatching(new RegExp(`/${path} is EMPTY, but this target was last backed up 2026-08-09T12:00:00Z - is its disk mounted\\?.*backupkit run web --force`))];
            expect(await found("disk", "")).toEqual(says("disk"));
            expect(await found("disk", null)).toEqual(says("disk"));
            expect(await found("disk", "2026-08-09T120000Z")).toEqual([]);
            // What a disk has by itself is no backup, and for an archive neither is anything but a snapshot.
            expect(await found("disk", "lost+found")).toEqual(says("disk"));
            expect(await found("disk", "docs")).toEqual(isMirror ? [] : says("disk"));
            // No run has saved anything yet, or the source had no files.
            expect(await found("disk", "", { status: "failed" })).toEqual([]);
            expect(await found("disk", "", { stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, folders: 1, deltaBytes: 0 } })).toEqual(isMirror ? [] : says("disk"));
        });

        it("a mirror whose folder cannot be listed says nothing about what is in it", async () => {
            const { errors } = await problems("web", mirror, "closed", 'mkdir -p "${0%/*}/web"; case "$last" in "\'ls\'"*) exit 2 ;; esac; eval "$last"', false, { snapshot: null });
            expect(errors).toEqual([]);
        });

        /** What `check` finds of a pull of a folder there, `SRC`, when `make` has made it. */
        async function pulls(make: (src: string) => void, over: Partial<ResolvedTarget> = {}, ssh?: string, last: Partial<TargetRunReport> | null = null): Promise<string[]> {
            let src = "";
            const from = ({ dst, destination }: ResolvedTarget, root: string): Partial<ResolvedTarget> => {
                src = join(root, "src dir");
                make(src);
                return { direction: "pull", source: src, src: { kind: "remote", remote, path: src }, dst, destination, ...over };
            };
            const { errors } = await problems("closed", from, "closed", ssh, false, last);
            // Its archive is empty as well.
            return errors.filter((line) => line.includes("the source")).map((line) => line.replaceAll(src, "SRC"));
        }

        // A server without a source that a typo names answered `rsync --version`, so `check` said "ready".
        it("a pull whose source is not there, is a file, or is not for this account", async () => {
            expect(await pulls((src) => mkdirSync(join(src, "a"), { recursive: true }))).toEqual([]);
            expect(await pulls(() => undefined)).toEqual(["target web: the source SRC on the server does not exist, or this account may not look there"]);
            expect(await pulls((src) => writeFileSync(src, ""))).toEqual(["target web: the source SRC on the server is a file - name the folder that it is in"]);
            expect(await pulls((src) => mkdirSync(src, 0))).toEqual([expect.stringMatching(/^target web: the source SRC on the server cannot be read by this account \(the server said: ls: .*Permission denied\)$/)]);
        });

        // `~/Documents` of a Mac that lets nobody in over ssh: its mode says yes, and `check` said "ready".
        it.each([
            ["Operation not permitted", ["target web: the source SRC on the server cannot be read by this account (the server said: ls: x: Operation not permitted)"]],
            ["Input/output error", []],
        ])("a pull whose source has the right mode and cannot be listed: %s", async (why, says) => {
            expect(await pulls(mkdirSync, {}, `case "$last" in "'ls'"*) echo "ls: x: ${why}" >&2; exit 1 ;; esac; eval "$last"`)).toEqual(says);
        });

        it("one that says so in another language is asked with `test`", async () => {
            const ssh = `case "$last" in "'ls'"*) echo "ls: x: Keine Berechtigung" >&2; exit 1 ;; esac; eval "$last"`;
            expect(await pulls((src) => mkdirSync(src, 0), {}, ssh)).toEqual([expect.stringContaining("cannot be read by this account")]);
        });

        // rsync gets such a path there, and `check` failed for ever: "refusing to send an unquotable value".
        it("a pull from a server that parses no quotes is asked about when its path can be sent there", async () => {
            const from = (path: string): Partial<ResolvedTarget> => ({ source: path, src: { kind: "remote", remote: { ...remote, restrictedShell: true }, path } });
            expect(await pulls(() => undefined, from("/srv/caf\u00e9"))).toEqual([]);
            expect(await pulls(() => undefined, from("/srv/no-such-folder"))).toEqual(["target web: the source /srv/no-such-folder on the server does not exist, or this account may not look there"]);
            // No run could make a folder of that name.
            const push = (own: ResolvedTarget, root: string): Partial<ResolvedTarget> => ({ dst: { kind: "remote", remote: { ...remote, restrictedShell: true }, path: join(root, "caf\u00e9") } });
            expect((await problems("caf\u00e9", push)).errors).toEqual([expect.stringContaining("refusing to send an unquotable value")]);
        });

        it("no false alarm for one that only the program for sudo can read, or on a server that knows few commands", async () => {
            const { rsync } = track(await makeKit()).target;
            expect(await pulls((src) => mkdirSync(src, 0), { rsync: { ...rsync, remoteRsyncBin: "/opt/sudo-rsync" } })).toEqual([]);
            expect(await pulls(() => undefined, {}, "echo 'Command not found.' >&2; exit 1")).toEqual([]);
            expect(await pulls(mkdirSync, {}, `case "$last" in "'ls'"*) exit 1 ;; esac; eval "$last"`)).toEqual([]);
            expect(await pulls((src) => mkdirSync(src, 0), {}, `case "$last" in "'ls'"*) exit 127 ;; esac; eval "$last"`)).toEqual([]);
        });

        it("a pull whose source is empty and was not: is its disk mounted?", async () => {
            const says = [expect.stringMatching(/^target web: the source myserver:SRC is EMPTY, so every run is refused - is its disk mounted\?$/)];
            const had = { archive: undefined, stats: { filesTransferred: 3, bytesTransferred: 9, totalFiles: 4, folders: 1, deltaBytes: 9 } };
            expect(await pulls(mkdirSync)).toEqual([]);
            expect(await pulls(mkdirSync, {}, undefined, had)).toEqual(says);
            expect(await pulls(mkdirSync, {}, undefined, { ...had, stats: { ...had.stats, totalFiles: 1 } })).toEqual([]);
            expect(await pulls(mkdirSync, mirror)).toEqual(says);
        });

        // A storage box knows a handful of commands.
        it("a server without `test` or `df` says nothing about a mirror", async () => {
            const { errors } = await problems("web", mirror, "closed", 'case "$last" in *test*|*df*) echo "Command not found." >&2; exit 1 ;; esac; eval "$last"');
            expect(errors).toEqual([]);
        });
    });

    it("an un-primeable key fails only that remote's targets: preflight succeeds, siblings run, check reports it", async () => {
        // Regression: one prompt key with no TTY used to reject preflight and
        // crash-loop the daemon, taking every healthy target down with it.
        let probeCount = 0;
        const fixture = track(await makeKit());
        const remote: ResolvedRemote = { ...(await makeRemote(fixture.root)), passphrase: { kind: "prompt", value: "" } };
        await mkdir(join(fixture.root, "rweb"), { mode: 0o700 });
        const remoteTarget = makeTarget({
            name: "rweb",
            src: { kind: "remote", remote, path: "/srv/data" },
            dst: { kind: "local", path: join(fixture.root, "rweb") },
            destination: join(fixture.root, "rweb"),
        });
        const kit = new Backupkit(
            makeConfig({
                configPath: join(fixture.root, "config.jsonc"),
                stateDir: fixture.stateDir,
                targets: [remoteTarget, fixture.target],
                remotes: [remote],
            }),
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                execFn: async () => makeExecResult(),
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                probeRemote: async () => {
                    probeCount += 1;
                    return "3.2.7";
                },
                loadKeysFn: async () => ({
                    sock: null,
                    failures: new Map([
                        ["srv", 'key /fake/id is encrypted and not loaded; run "backupkit check" in a terminal, then restart the service'],
                    ]),
                }),
                transfer: async (params) => {
                    if (params.spec.dst.kind === "local") {
                        await mkdir(params.spec.dst.path, { recursive: true });
                    }
                    return makeTransferResult();
                },
                estimate: async () => makeStats(),
            },
        );
        await expect(kit.preflight()).resolves.toBeUndefined();
        const report = await kit.run({ force: true });
        expect(report.targets.map((t) => [t.target, t.status])).toEqual([
            ["rweb", "failed"],
            ["web", "success"],
        ]);
        expect(report.targets[0].reason).toBe("remote-unavailable");
        expect(report.targets[0].error).toContain("backupkit check");
        expect(probeCount).toBe(0); // the key gate fails before any remote probe
        // The failed report is persisted, so status/backoff derive from it.
        expect(await readdir(join(fixture.stateDir, "runs", "rweb"))).toHaveLength(1);
        // check() still surfaces the priming failure loudly.
        const checkReport = await kit.check();
        expect(checkReport.ok).toBe(false);
        expect(checkReport.errors.some((error) => error.includes("remote srv"))).toBe(true);
    });

    // `backupkit start` at a terminal passes requireKeys: a key that did not
    // load must stop startup, naming every affected remote - not schedule
    // with that key's targets failing on every tick. If the throw goes, start
    // silently reverts to the half-blind scheduler.
    it("requireKeys at a TTY: any key-priming failure throws, naming each remote, and the memo clears for a retry", async () => {
        let loads = 0;
        const fixture = track(
            await makeKit({
                remote: "src",
                extraTargets: async (root) => [
                    makeTarget({
                        name: "db",
                        src: { kind: "remote", remote: await makeRemote(root, "nas"), path: "/srv/db" },
                        dst: { kind: "local", path: join(root, "db") },
                        destination: join(root, "db"),
                    }),
                ],
                deps: {
                    hasTty: true,
                    loadKeysFn: async () => {
                        loads += 1;
                        return {
                            sock: null,
                            failures: new Map([
                                ["srv", "ssh-add /k/a failed (exit 1)"],
                                ["nas", "ssh-add /k/b failed (exit 1)"],
                            ]),
                        };
                    },
                },
            }),
        );
        const attempt = fixture.kit.preflight({ requireKeys: true });
        await expect(attempt).rejects.toBeInstanceOf(SshError);
        await expect(attempt).rejects.toThrow(
            'a remote cannot be used, so the scheduler was not started - ' +
                'remote "srv": ssh-add /k/a failed (exit 1); remote "nas": ssh-add /k/b failed (exit 1). ' +
                "Fix that (or retype the passphrase) and start again.",
        );
        // A failed preflight is not memoized: the next call primes again.
        await expect(fixture.kit.preflight({ requireKeys: true })).rejects.toBeInstanceOf(SshError);
        expect(loads).toBe(2);
    });

    // The hole that gate left open: an ssh-ALIAS remote has no key backupkit
    // loads, so an empty ssh-agent went unnoticed and `start` scheduled a
    // target that then failed on every tick for eleven days.
    describe("requireKeys: a backup server that will refuse every run", () => {
        const alias: ResolvedRemote = { kind: "alias", restrictedShell: true, name: "nas", alias: "nas" };

        /** An engine over one alias target, with the server's answer scripted. */
        async function aliasKit(options: { answer: Error | null; hasTty?: boolean; up?: boolean; enabled?: boolean }) {
            let probes = 0;
            const { log, lines } = captureLogger("warn");
            const fixture = track(
                await makeKit({
                    target: { dst: { kind: "remote", remote: alias, path: "/backups/web" }, enabled: options.enabled ?? true },
                    deps: {
                        logger: log,
                        hasTty: options.hasTty ?? true,
                        reach: async () =>
                            options.up === false
                                ? { ok: false, failure: "no-link", detail: "offline" }
                                : { ok: true, failure: null, detail: "" },
                        probeRemote: async () => {
                            probes += 1;
                            if (options.answer !== null) {
                                throw options.answer;
                            }
                            return "3.2.7";
                        },
                    },
                }),
            );
            return { kit: fixture.kit, lines, probes: () => probes };
        }
        const refused = new SshError("the SSH key needs a passphrase and the ssh-agent is empty. Fix: ssh-add /k/id", { retriable: false });

        it("stops the start at a terminal, naming the server and the fix", async () => {
            const { kit } = await aliasKit({ answer: refused });
            const attempt = kit.preflight({ requireKeys: true });
            await expect(attempt).rejects.toBeInstanceOf(SshError);
            await expect(attempt).rejects.toThrow('remote "nas": the SSH key needs a passphrase and the ssh-agent is empty. Fix: ssh-add /k/id');
        });

        it.each([
            { label: "the server accepts us", options: { answer: null }, probes: 1 },
            // What the scheduler is there to wait out.
            { label: "the failure is temporary", options: { answer: new SshError("timed out", { retriable: true }) }, probes: 1 },
            { label: "the machine is offline", options: { answer: refused, up: false }, probes: 0 },
            // Under a supervisor nobody is there to fix it: a throw is a crash loop.
            { label: "there is no terminal", options: { answer: refused, hasTty: false }, probes: 0 },
            { label: "the target is disabled", options: { answer: refused, enabled: false }, probes: 0 },
        ])("does not stop it when $label", async ({ options, probes }) => {
            const made = await aliasKit(options);
            await expect(made.kit.preflight({ requireKeys: true })).resolves.toBeUndefined();
            expect(made.probes()).toBe(probes);
        });

        // `start` refused, naming the `ssh-add`. After that it started, showed the old failure, and waited an hour.
        it("a start by a person tries what failed before at once, and any other start waits", async () => {
            const failed = async (hasTty: boolean, requireKeys: boolean) => {
                let working = false;
                const fixture = track(
                    await makeKit({
                        deps: {
                            hasTty,
                            transfer: async (params) => {
                                if (!working) {
                                    throw new TransferError("no key", { exitCode: 255, retriable: false, stderrTail: "" });
                                }
                                await mkdir(params.spec.dst.path, { recursive: true });
                                await writeFile(join(params.spec.dst.path, "a.txt"), "alpha\n");
                                return makeTransferResult();
                            },
                        },
                    }),
                );
                for (const minute of [0, 1, 2]) {
                    fixture.clock.now = new Date(Date.UTC(2026, 7, 10, 12, minute));
                    await fixture.kit.run({ force: true });
                }
                working = true;
                await fixture.kit.preflight({ requireKeys });
                const [{ nextDueAt, consecutiveFailures }] = await fixture.kit.status();
                const [row] = (await fixture.kit.run()).targets;
                return { nextDueAt, consecutiveFailures, status: row.status, reason: row.reason };
            };
            expect(await failed(true, true)).toEqual({ nextDueAt: "2026-08-10T12:02:00.000Z", consecutiveFailures: 3, status: "success", reason: null });
            const waits = { nextDueAt: "2026-08-10T13:02:00.000Z", consecutiveFailures: 3, status: "skipped", reason: "backoff" };
            // Under a supervisor that starts it again and again, the wait is all that spares the server.
            expect(await failed(false, true)).toEqual(waits);
            // `backupkit run`, and the service.
            expect(await failed(true, false)).toEqual(waits);
        });

        it("a scheduler that waits for want of a key goes on by itself after the ssh-add", async () => {
            const { root, kit, target, destination } = track(
                await makeKit({
                    target: { dst: { kind: "remote", remote: { ...alias, restrictedShell: false }, path: "/unused" }, jail: false },
                    // A server that lets in whoever has the key in the agent.
                    ssh: 'case "$1" in -G) echo "identityfile $PWD/id"; exit 0;; esac; [ -e loaded ] || { echo "Permission denied (publickey)." >&2; exit 255; }; for last; do :; done; eval "$last"',
                    deps: {
                        hasTty: false,
                        tickMs: 20,
                        env: { SSH_AUTH_SOCK: "/fake.sock" },
                        probeRemote: async ({ runRemote }) => (await runRemote(["echo", "3.2.7"])).stdout.trim(),
                        transfer: async (params) => {
                            await mkdir(params.spec.dst.path, { recursive: true });
                            await writeFile(join(params.spec.dst.path, "a.txt"), "alpha\n");
                            return makeTransferResult();
                        },
                    },
                }),
            );
            target.dst.path = destination;
            await writeFile(join(root, "id"), "locked");
            await writeFile(join(root, "ssh-keygen"), '#!/bin/sh\n[ "$1" = -lf ] && { echo "256 SHA256:MINE key"; exit 0; }\necho "incorrect passphrase supplied" >&2; exit 255\n', { mode: 0o700 });
            await writeFile(join(root, "ssh-add"), `#!/bin/sh\n[ -e '${root}/loaded' ] && { echo "256 SHA256:MINE key"; exit 0; }\nexit 1\n`, { mode: 0o700 });
            vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
            const loop = kit.start();
            try {
                await vi.waitFor(async () => expect((await kit.status())[0].lastError).toContain("the ssh-agent is empty. Fix: ssh-add"), 10_000);
                await new Promise((resolve) => setTimeout(resolve, 300));
                // It waits: one failure on record, however many ticks went by.
                expect((await kit.status())[0]).toMatchObject({ consecutiveFailures: 1, nextDueAt: "2026-08-10T12:15:00.000Z" });
                await writeFile(join(root, "loaded"), "");
                await vi.waitFor(async () => expect((await kit.status())[0]).toMatchObject({ lastResult: "success", consecutiveFailures: 0, lastError: null }), 10_000);
            } finally {
                await kit.stop();
                await loop;
                vi.unstubAllEnvs();
            }
        });

        it("a stop() during the check ends it without an error", async () => {
            const made = await aliasKit({ answer: null });
            const kit = track(
                await makeKit({
                    target: { dst: { kind: "remote", remote: alias, path: "/backups/web" } },
                    deps: {
                        hasTty: true,
                        probeRemote: async () => {
                            await kit.kit.stop();
                            throw refused;
                        },
                    },
                }),
            );
            await expect(kit.kit.preflight({ requireKeys: true })).resolves.toBeUndefined();
            expect(made.probes()).toBe(0);
        });
    });

    // The other side of the gate: without a TTY (`start` under the user's own
    // supervisor), without requireKeys (run, check, daemon), or with nothing
    // failed, priming stays fault-isolated - a throw there is a crash loop.
    it.each([
        { label: "requireKeys without a TTY", hasTty: false, requireKeys: true, failed: true },
        { label: "a TTY without requireKeys", hasTty: true, requireKeys: false, failed: true },
        { label: "requireKeys at a TTY with every key loaded", hasTty: true, requireKeys: true, failed: false },
    ])("$label: preflight resolves", async ({ hasTty, requireKeys, failed }) => {
        const fixture = track(
            await makeKit({
                remote: "src",
                deps: {
                    hasTty,
                    probeRemote: async () => "3.2.7",
                    loadKeysFn: async () => ({
                        sock: null,
                        failures: new Map(failed ? [["srv", "ssh-add /k/a failed (exit 1)"]] : []),
                    }),
                },
            }),
        );
        await expect(fixture.kit.preflight({ requireKeys })).resolves.toBeUndefined();
    });

    it("a forced first-run failure enters backoff once, not twice (no rehydrate-after-write double count)", async () => {
        const fixture = track(
            await makeKit({
                deps: {
                    transfer: async (): Promise<never> => {
                        throw new TransferError("link down (exit 10)", { exitCode: 10, retriable: true, stderrTail: "" });
                    },
                },
            }),
        );
        const first = await fixture.kit.run({ force: true });
        expect(first.targets[0].status).toBe("failed");
        // One failure = a 15-minute backoff. At +20 min the target must be
        // retried; the double-count bug inflated it to 30 min and skipped this.
        fixture.clock.now = new Date("2026-08-10T12:20:00Z");
        const retry = await fixture.kit.run();
        expect(retry.targets).toHaveLength(1);
    });

    it("disk-low damping: full re-evaluation at most every 5 minutes, one persisted report per episode, force bypasses", async () => {
        let estimateCalls = 0;
        const fixture = track(
            await makeKit({
                target: { minFree: { kind: "bytes", bytes: Number.MAX_SAFE_INTEGER } },
                deps: {
                    estimate: async () => {
                        estimateCalls += 1;
                        return makeStats();
                    },
                },
            }),
        );
        const first = await fixture.kit.run({ force: true });
        expect(first.targets[0].status).toBe("skipped");
        expect(first.targets[0].reason).toBe("disk-low");
        expect(estimateCalls).toBe(1);
        // 30 s later (one scheduler tick): still due, but the guard is damped -
        // no lock, no estimate, no second persisted report.
        fixture.clock.now = new Date("2026-08-10T12:00:30Z");
        const tick = await fixture.kit.run();
        expect(tick.targets[0].reason).toBe("disk-low");
        expect(estimateCalls).toBe(1);
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(1);
        // After the re-check interval the guard re-evaluates in full...
        fixture.clock.now = new Date("2026-08-10T12:06:00Z");
        await fixture.kit.run();
        expect(estimateCalls).toBe(2);
        // ...but a repeat disk-low skip is still not persisted (one report per episode).
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(1);
        // force bypasses the damping entirely.
        fixture.clock.now = new Date("2026-08-10T12:06:30Z");
        await fixture.kit.run({ force: true });
        expect(estimateCalls).toBe(3);
        // A cron job is a new process each time: fifty of them pushed out the report that says what is missing in the only backup there is.
        const { diskLowTargets, diskLowCheckedAt } = fixture.kit as unknown as { diskLowTargets: Set<string>; diskLowCheckedAt: Map<string, unknown> };
        diskLowTargets.clear();
        diskLowCheckedAt.clear();
        fixture.clock.now = new Date("2026-08-10T12:20:00Z");
        // Only the first of them said that there is no backup at all.
        expect((await fixture.kit.run()).targets[0]).toMatchObject({ reason: "disk-low", lastSuccessAt: null });
        expect(estimateCalls).toBe(4);
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(1);

        // Somebody runs `prune` for that full disk, and it holds the lock while this looks again: `status` named that lock
        // until the next backup, and not the disk.
        const lock = join(fixture.destination, ".backupkit.lock");
        await mkdir(lock);
        const { startTime } = await import("../../snapshots/internal/lock.js");
        await writeFile(join(lock, "meta"), JSON.stringify({ pid: process.pid, ...(await startTime(process.pid)), hostname: hostname(), createdAt: fixture.clock.now.toISOString() }));
        fixture.clock.now = new Date("2026-08-10T12:26:00Z");
        expect((await fixture.kit.run()).targets[0].reason).toBe("lock-held");
        expect((await fixture.kit.status())[0].lastError).toMatch(/another backupkit holds/);
        await rm(lock, { recursive: true });
        for (const minute of [32, 38]) {
            fixture.clock.now = new Date(`2026-08-10T12:${minute}:00Z`);
            expect((await fixture.kit.run()).targets[0].reason).toBe("disk-low");
            expect((await fixture.kit.status())[0].lastError).toMatch(/^not enough free disk space: needs .*`minFree`/);
        }
        expect(await readdir(join(fixture.stateDir, "runs", "web"))).toHaveLength(3);
    });

    // The daemon wires SIGTERM/SIGINT to stop() BEFORE preflight, and both
    // preflight and backoff rehydration do real I/O. A stop landing in that
    // window used to be a no-op: the process ignored the signal and then went
    // on to start backing up, so systemd waited out TimeoutStopSec and killed it.
    // `check` and `run` read the new config. The scheduler went on with the old one, all green, without the target that was added.
    it("a config that is changed while the scheduler runs is said once, also for an included file", async () => {
        const { log, lines } = captureLogger();
        const fixture = track(await makeKit({ deps: { tickMs: 20, logger: log } }));
        const files = [join(fixture.root, "config.jsonc"), join(fixture.root, "base.jsonc")];
        for (const file of files) {
            await writeFile(file, "{}", { mode: 0o600 });
        }
        const { kit } = fixture;
        Object.assign((kit as unknown as { config: object }).config, { configPath: files[0], includedFiles: [files[1]] });
        const said = () => lines.filter((line) => line.includes("the config was changed")).length;
        const started = kit.start();
        await vi.waitFor(() => expect(existsSync(join(fixture.destination, "2026-08-10T120000Z"))).toBe(true), 10_000);
        expect(said()).toBe(0);
        for (const [index, file] of files.entries()) {
            await utimes(file, new Date(), new Date(1_700_000_000_000 + index));
            await vi.waitFor(() => expect(said()).toBe(index + 1), 10_000);
        }
        // Other rights, the same content.
        await chmod(files[0], 0o400);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(said()).toBe(2);
        // It has another name now, or is in another folder. That is said, once.
        await rm(files[0]);
        await vi.waitFor(() => expect(said()).toBe(3), 10_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(said()).toBe(3);
        await kit.stop();
        await started;
        await writeFile(files[0], "{ }");
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(said()).toBe(3);
    });

    // It went on with the old config, by which a mirror emptied a disk that the new one had put snapshots on.
    describe("whether the config still says the same of a target", () => {
        /** The entry of the target `web` in the file, with what a test changes. */
        const entry = (over: object = {}) => ({ mode: "mirror", direction: "pull", remote: "srv", source: "/data", destination: "/disk", exclude: ["a"], ...over });
        const snapshots = { mode: "snapshot", retention: { keepLast: 3 } };
        const other = { ...entry(), destination: "/elsewhere" };

        it.each([
            { name: "the same", was: entry(), is: { web: entry() }, changed: false },
            { name: "another target was added", was: entry(), is: { web: entry(), db: other }, changed: false },
            { name: "another time", was: entry(), is: { web: entry({ schedule: { interval: "week" } }) }, changed: false },
            { name: "another destination", was: entry(), is: { web: entry({ destination: "/disk/web" }) }, changed: true },
            { name: "another source", was: entry(), is: { web: entry({ source: "/data/web" }) }, changed: true },
            { name: "one more exclude", was: entry(), is: { web: entry({ exclude: ["a", "b"] }) }, changed: true },
            { name: "it is off", was: entry(), is: { web: entry({ enabled: false }) }, changed: true },
            { name: "it makes snapshots", was: entry(), is: { web: entry(snapshots) }, changed: true },
            { name: "it has another name", was: entry(), is: { db: entry() }, changed: true },
            { name: "nobody can read it", was: entry(), is: "{", changed: true },
            { name: "snapshots: the same", was: entry(snapshots), is: { web: entry(snapshots) }, changed: false },
            { name: "snapshots: another destination", was: entry(snapshots), is: { web: entry({ ...snapshots, destination: "/disk/web" }) }, changed: false },
            { name: "snapshots: more are kept", was: entry(snapshots), is: { web: entry({ mode: "snapshot", retention: { keepLast: 9 } }) }, changed: true },
            { name: "snapshots: it is a mirror", was: entry(snapshots), is: { web: entry() }, changed: true },
        ])("$name: $changed", async ({ was, is, changed }) => {
            const fixture = track(await makeKit({}));
            const { kit } = fixture;
            const file = join(fixture.root, "config.jsonc");
            const write = (targets: object | string) =>
                writeFile(file, typeof targets === "string" ? targets : JSON.stringify({ remotes: { srv: { alias: "srv" } }, targets }), { mode: 0o600 });
            await write({ web: was });
            const [target] = loadConfig(file).targets;
            Object.assign((kit as unknown as { config: object }).config, { configPath: file, includedFiles: [] });
            await kit.preflight();
            const outdated = () => kit["outdated"](target);
            expect(await outdated()).toBe(false);
            await write(is);
            await utimes(file, new Date(), new Date(1_700_000_000_000));
            expect(await outdated()).toBe(changed);
            // It is said once that the config was changed, and that does not make it the one that is used.
            await kit["lookAtConfig"](new AbortController().signal);
            expect(await outdated()).toBe(changed);
            // It has another name, `config.jsonc` for `config.json`, or is in /etc now.
            await rm(file);
            expect(await outdated()).toBe(true);
            await kit["lookAtConfig"](new AbortController().signal);
            expect(await outdated()).toBe(true);
        });


        // The daemon goes on with the config that it read, also when others could write to the file at first.
        it("a second preflight does not take the changed file for the one that was read", async () => {
            const fixture = track(await makeKit({}));
            const { kit } = fixture;
            const file = join(fixture.root, "config.jsonc");
            const write = (web: object) => writeFile(file, JSON.stringify({ remotes: { srv: { alias: "srv" } }, targets: { web } }), { mode: 0o600 });
            await write(entry());
            const [target] = loadConfig(file).targets;
            Object.assign((kit as unknown as { config: object }).config, { configPath: file, includedFiles: [] });
            await chmod(file, 0o666);
            await expect(kit.preflight()).rejects.toThrow("writable");
            await write(entry({ destination: "/disk/web" }));
            await utimes(file, new Date(), new Date(1_700_000_000_000));
            await chmod(file, 0o600);
            await kit.preflight();
            expect(await kit["outdated"](target)).toBe(true);
        });
    });

    // The first `--force` pass can take hours, and what was added to the config meanwhile got no backup and no word.
    it("also one that was changed before the scheduler began, after the config was read", async () => {
        const { log, lines } = captureLogger();
        const fixture = track(await makeKit({ deps: { tickMs: 20, logger: log } }));
        const config = join(fixture.root, "config.jsonc");
        await writeFile(config, "{}", { mode: 0o600 });
        const { kit } = fixture;
        await kit.preflight();
        await utimes(config, new Date(), new Date(1_700_000_000_000));
        const timers = vi.spyOn(globalThis, "setInterval");
        const cleared = vi.spyOn(globalThis, "clearInterval");
        const started = kit.start();
        const said = () => lines.filter((line) => line.includes("WARN") && line.includes("the config was changed")).length;
        await vi.waitFor(() => expect(said()).toBe(1), 10_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(said()).toBe(1);
        await kit.stop();
        await started;
        // A timer that is left keeps the process alive.
        const timer = timers.mock.calls.findIndex(([, ms]) => ms === 20);
        expect(cleared).toHaveBeenCalledWith(timers.mock.results[timer].value);
        timers.mockRestore();
        cleared.mockRestore();
    });

    // `check` passed, and the first run failed.
    it("check: a push whose source is not there, or is a file, is not ready", async () => {
        const fixture = track(await makeKit());
        expect((await fixture.kit.check()).ok).toBe(true);
        await rm(fixture.source, { recursive: true });
        expect(await fixture.kit.check()).toMatchObject({ ok: false, errors: [`target web: the source ${fixture.source} does not exist`] });
        await writeFile(fixture.source, "x");
        expect((await fixture.kit.check()).errors).toEqual([expect.stringContaining("is a file")]);
        fixture.target.enabled = false;
        expect((await fixture.kit.check()).ok).toBe(true);
    });

    // Every run said "is its disk mounted?", and `check` said "ready".
    it.each(["snapshot", "mirror"] as const)("check: a push whose source is empty is not ready when it had files (%s)", async (mode) => {
        const fixture = track(await makeKit({ target: mode === "mirror" ? { mode, retention: null, minFree: null } : {} }));
        const says = [`target web: the source ${fixture.source} is EMPTY, so every run is refused - is its disk mounted?`];
        const empty = async (): Promise<void> => {
            await rm(fixture.source, { recursive: true });
            await mkdir(fixture.source);
        };
        await empty();
        // It can have no files yet. But a mirror of nothing is refused at any time.
        expect((await fixture.kit.check()).errors).toEqual(mode === "mirror" ? says : []);
        await writeFile(join(fixture.source, "a"), "x");
        expect((await fixture.kit.check()).errors).toEqual([]);
        await writeTargetReport(fixture.stateDir, makeReport({ target: "web", mode, archive: fixture.destination, snapshot: null, stats: { filesTransferred: 1, bytesTransferred: 1, totalFiles: 2, folders: 1, deltaBytes: 1 } }));
        expect((await fixture.kit.check()).errors.filter((line) => line.includes("the source"))).toEqual([]);
        await empty();
        expect((await fixture.kit.check()).errors).toContain(says[0]);
    });

    // It ran as root once, with a `stateDir` of its own. Every run of a person was refused.
    it.skipIf(process.getuid?.() === 0)("check: a run history that this user cannot read is not ready, and is said once", async () => {
        const fixture = track(await makeKit());
        const runs = join(fixture.stateDir, "runs", "web");
        await mkdir(runs, { recursive: true });
        await chmod(fixture.stateDir, 0o700);
        await chmod(runs, 0);
        expect((await fixture.kit.check()).errors).toEqual([expect.stringMatching(/^target web: cannot read the run history of web: /)]);
        // Of an empty archive the history says whether that is right.
        await mkdir(join(fixture.destination, "2026-08-09T120000Z"));
        expect((await fixture.kit.check()).errors).toEqual([expect.stringMatching(/^target web: cannot read the run history of web: /)]);
        fixture.target.enabled = false;
        expect((await fixture.kit.check()).ok).toBe(true);
        await chmod(runs, 0o700);
    });

    it("a stop that lands before the scheduler exists prevents the loop from starting", async () => {
        const fixture = track(await makeKit({ deps: { tickMs: 20 } }));
        await fixture.kit.stop();
        await fixture.kit.start();
        // Left behind it would end the next preflight before it began.
        expect(fixture.kit).toMatchObject({ abortController: null });
        // No tick ran: nothing was backed up, and the loop resolved immediately.
        expect(existsSync(join(fixture.destination, "2026-08-10T120000Z"))).toBe(false);
        expect(existsSync(join(fixture.stateDir, "runs", "web"))).toBe(false);

        // A later start is unaffected - the request applies to that one stop.
        const started = fixture.kit.start();
        await vi.waitFor(() => expect(existsSync(join(fixture.destination, "2026-08-10T120000Z"))).toBe(true), 10_000);
        await fixture.kit.stop();
        await started;
    });

    /**
     * A kit whose `logging.file` sink is the REAL one (no logger override), over
     * a temp tree whose config file, state dir and destination root all pass the
     * permission preflight - so a test can drive the trust gate on purpose.
     */
    async function logSinkKit(params: { root: string; logFile: string; deps?: Partial<BackupkitDeps> }): Promise<Backupkit> {
        const configPath = join(params.root, "config.jsonc");
        await writeFile(configPath, "{}\n", { mode: 0o600 });
        const destination = join(params.root, "archive");
        await mkdir(destination, { recursive: true, mode: 0o700 });
        const config = makeConfig({
            configPath,
            stateDir: join(params.root, "state"),
            targets: [makeTarget({ destination, dst: { kind: "local", path: destination } })],
        });
        config.logging = { level: "info", file: params.logFile };
        config.warnings = ["a config warning, logged from the constructor"];
        return new Backupkit(config, {
            now: () => new Date("2026-08-10T12:00:00Z"),
            runtimeDir: join(params.root, "run"),
            env: {},
            hasTty: false,
            ...params.deps,
        });
    }

    // A full disk or a killed process had cut the last line off, and the next one was glued to it: neither could be read by a program.
    it("logging.file starts on a line of its own after half a one", async () => {
        const root = await mkdtemp(join(tmpdir(), "backupkit-logcut-"));
        const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            const logFile = join(root, "backupkit.log");
            for (const [before, after] of [["2026-08-10T11:00:00.000Z INFO ba", "2026-08-10T11:00:00.000Z INFO ba\n"], ["whole\n", "whole\n"], ["", ""]]) {
                await writeFile(logFile, before, { mode: 0o600 });
                await (await logSinkKit({ root, logFile })).preflight();
                expect(await readFile(logFile, "utf8")).toBe(`${after}2026-08-10T12:00:00.000Z WARN a config warning, logged from the constructor\n`);
            }
            // One that may be written and not read gets its lines all the same.
            await chmod(logFile, 0o200);
            await (await logSinkKit({ root, logFile })).preflight();
            await chmod(logFile, 0o600);
            expect((await readFile(logFile, "utf8")).split("\n")).toHaveLength(3);
        } finally {
            out.mockRestore();
            err.mockRestore();
            await rm(root, { recursive: true, force: true });
        }
    });

    // The constructor used to wire the sink and then immediately emit
    // config.warnings, so the FIRST thing any verb did as root was
    // openSync(logging.file, O_CREAT, 0600) + a write - before the config-file
    // permission row and before checkLoggingFile. With a group/other-writable
    // config an attacker set "logging": {"file": "/etc/ld.so.preload"} and a bare
    // `backupkit status` created a root-owned 0600 file at an arbitrary path, or
    // appended to an existing root-owned one (a line in /etc/sudoers.d/* makes
    // sudo refuse everything). Invariant 8: nothing privileged before the gate.
    it("logging.file is not opened until the permission gate has judged the path", async () => {
        const root = await mkdtemp(join(tmpdir(), "backupkit-logdefer-"));
        try {
            const victimDir = join(root, "victim");
            await mkdir(victimDir, { recursive: true, mode: 0o700 });
            const planted = join(victimDir, "planted.conf");
            const kit = await logSinkKit({ root, logFile: planted });
            // Construction logs the config warnings - and creates nothing.
            expect(existsSync(planted)).toBe(false);

            // A FAILED gate keeps it that way: the config the path came from is
            // precisely what is not trusted.
            await chmod(join(root, "config.jsonc"), 0o666);
            await expect(kit.preflight()).rejects.toThrowError(/config file .* is group\/other-writable/);
            expect(existsSync(planted)).toBe(false);

            // Once the gate passes, the buffered lines land - in a 0600 file.
            await chmod(join(root, "config.jsonc"), 0o600);
            await kit.preflight();
            expect((await stat(planted)).mode & 0o777).toBe(0o600);
            expect(await readFile(planted, "utf8")).toContain("a config warning, logged from the constructor");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    // The sink appends as the daemon's uid - root, under the shipped unit. A
    // local user who can plant a symlink at the log path would otherwise turn
    // every log line into a root-privileged append to a file of their choosing,
    // and the default 0666 & ~umask would leave config- and remote-derived text
    // world-readable. O_NOFOLLOW makes the open fail (ELOOP) instead - and that
    // failure must never escape the call site that logged (a log line thrown out
    // of the scheduler's own error handler would end the daemon), so it is one
    // stderr notice.
    it("logging.file never follows a symlink, and a failed open is reported instead of thrown", async () => {
        const root = await mkdtemp(join(tmpdir(), "backupkit-logsymlink-"));
        try {
            const victim = join(root, "victim");
            await writeFile(victim, "untouched\n", { mode: 0o600 });
            const logPath = join(root, "backupkit.log");
            await symlink(victim, logPath);
            const kit = await logSinkKit({ root, logFile: logPath });

            const written: string[] = [];
            const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
                written.push(String(chunk));
                return true;
            });
            try {
                // The flush happens here, inside the preflight - and resolves.
                await expect(kit.preflight()).resolves.toBeUndefined();
            } finally {
                spy.mockRestore();
            }

            // The symlink target is byte-identical: nothing was written through it.
            expect(await readFile(victim, "utf8")).toBe("untouched\n");
            const notice = written.filter((line) => line.includes("logging.file"));
            expect(notice).toHaveLength(1);
            expect(notice[0]).toContain("is not writable");
            expect(notice[0]).toContain("log lines are missing from it until it can be written again");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    // One write that failed - a disk full for a minute - ended the file for the
    // life of the process: its last line was "backup finished", through weeks of
    // failures.
    it("logging.file is tried again on every line: one notice per episode, and the file says what it lacks", async () => {
        const root = await mkdtemp(join(tmpdir(), "backupkit-loggap-"));
        const written: string[] = [];
        const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        });
        try {
            const logFile = join(root, "backupkit.log");
            const kit = await logSinkKit({ root, logFile, deps: { probeRsync: async () => Promise.reject(new Error("no rsync")) } });
            /** One failing run: three log lines or so. */
            const fail = async (): Promise<void> => void (await kit.run({ force: true }));
            const text = (): Promise<string> => readFile(logFile, "utf8");
            const notices = (): string[] => written.filter((line) => line.includes("logging.file"));
            await fail();
            const perRun = (await text()).trimEnd().split("\n").length - 1; // the config warning
            expect(perRun).toBeGreaterThan(0);
            for (let episode = 1; episode <= 2; episode += 1) {
                // A directory in its place: refused for every user, root too.
                await rm(logFile);
                await mkdir(logFile);
                await fail();
                await fail();
                expect(notices()).toHaveLength(episode);
                await rm(logFile, { recursive: true });
                // All that a full disk had room for.
                await writeFile(logFile, "half a li", { mode: 0o600 });
                await fail();
                const [half, ...lines] = (await text()).trimEnd().split("\n");
                expect(half).toBe("half a li");
                expect(lines[0]).toBe(`2026-08-10T12:00:00.000Z WARN ${2 * perRun} log lines are missing here - this file could not be written`);
                expect(lines).toHaveLength(1 + perRun);
            }
        } finally {
            out.mockRestore();
            spy.mockRestore();
            await rm(root, { recursive: true, force: true });
        }
    });
});

/**
 * Mirror targets at the engine level: the in-place destination, window dedup
 * driven by the run reports instead of an archive listing, and the four verbs
 * that only make sense over a snapshot archive.
 */
describe("Backupkit mirror targets", () => {
    const fixtures: KitFixture[] = [];

    /** Track a fixture for cleanup. */
    function track(fixture: KitFixture): KitFixture {
        fixtures.push(fixture);
        return fixture;
    }

    /** A kit whose single target mirrors into the fixture's archive root. */
    async function mirrorKit(target: Partial<ResolvedTarget> = {}): Promise<KitFixture> {
        return track(await makeKit({ target: { mode: "mirror", retention: null, minFree: null, ...target } }));
    }

    afterEach(async () => {
        for (const fixture of fixtures.splice(0)) {
            await rm(fixture.root, { recursive: true, force: true });
        }
    });

    it("run --force: writes the destination in place - no target subdirectory, no snapshot", async () => {
        const { kit, destination, stateDir } = await mirrorKit();
        const report = await kit.run({ force: true });
        expect(report.targets[0].status).toBe("success");
        expect(report.targets[0].snapshot).toBeNull();
        // The fake transfer writes into whatever dst the pipeline chose.
        expect(existsSync(join(destination, "a.txt"))).toBe(true);
        expect(existsSync(join(destination, "web"))).toBe(false);
        // No lock directory is ever created inside the mirrored tree - it would
        // be deleted by the transfer's own --delete on the next run.
        expect(existsSync(join(destination, ".backupkit.lock"))).toBe(false);
        expect(await readdir(join(stateDir, "runs", "web"))).toEqual([expect.stringMatching(/^2026-08-10T120000Z_web\.[0-9a-f]{8}\.json$/)]);
    });

    // A mirror writes no snapshot, so its run reports are the ONLY record that
    // the window was fulfilled. Without that record it would re-run every tick.
    it("run: the window is fulfilled by the run report, not by an archive listing", async () => {
        const { kit, clock } = await mirrorKit();
        await kit.run({ force: true });
        clock.now = new Date("2026-08-10T13:00:00Z"); // same day window
        expect((await kit.run()).targets).toHaveLength(0);
        clock.now = new Date("2026-08-11T00:30:00Z"); // next window
        expect((await kit.run()).targets).toHaveLength(1);
    });

    it("status: the row is dated from the last completed run and never reports a lock", async () => {
        const { kit } = await mirrorKit();
        await kit.run({ force: true });
        const [row] = await kit.status();
        expect(row.lastSnapshot).toBeNull();
        expect(row.lastResult).toBe("success");
        expect(row.lockHeld).toBe(false);
        // Fulfilled for today, so the next daily window's anchor.
        expect(row.nextDueAt).toBe("2026-08-11T00:00:00.000Z");
    });

    it("listSnapshots and prune skip a mirror rather than reading its tree as an archive", async () => {
        const fixture = await mirrorKit();
        // Directories inside the mirrored tree that happen to look like
        // snapshots are the USER'S OWN FILES - never archive entries.
        await mkdir(join(fixture.destination, "2026-08-02T000000Z"), { recursive: true });
        expect(await fixture.kit.listSnapshots()).toEqual([]);
        expect((await fixture.kit.prune()).targets).toEqual([]);
        expect(existsSync(join(fixture.destination, "2026-08-02T000000Z"))).toBe(true);
    });

    it("restore refuses a mirror and points at the destination", async () => {
        const fixture = await mirrorKit();
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/is a mirror/);
    });

    it("unlock reports a mirror that nobody writes to as holding nothing", async () => {
        const { kit } = await mirrorKit();
        expect(await kit.unlock()).toEqual([{ target: "web", status: "none", detail: "" }]);
        await kit.run({ force: true });
        expect(await kit.unlock()).toEqual([{ target: "web", status: "none", detail: "" }]);
    });

    // The hourly cron job, while the first copy of a disk image took all night: each new rsync deleted what the one before had of it,
    // and that one failed after hours: "the disk of the copy takes this name for another one".
    describe("while another run mirrors to the same place", () => {
        /** A mirror in the middle of its transfer; `over` is for the target of the second engine, and `count` how many transfers were begun. */
        async function busy(over: Partial<ResolvedTarget> = {}) {
            let finish = (): void => undefined;
            const going = new Promise<void>((resolve) => (finish = resolve));
            let count = 0;
            const transfer: BackupkitDeps["transfer"] = async () => {
                count += 1;
                await (count === 1 ? going : undefined);
                return makeTransferResult();
            };
            const fixture = track(await makeKit({ target: { mode: "mirror", retention: null, minFree: null }, deps: { transfer } }));
            const first = fixture.kit.run({ force: true });
            await vi.waitFor(() => expect(count).toBe(1), 30_000);
            const target = { ...fixture.target, ...over } as ResolvedTarget;
            const { log, lines } = captureLogger("info");
            const other = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [target] }), {
                now: () => fixture.clock.now, runtimeDir: join(fixture.root, "run"), env: {}, hasTty: false, logger: log, transfer,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }), estimate: async () => makeStats(),
            });
            return { fixture, first, finish, other, lines, count: () => count };
        }

        it.each([{}, { force: true }, { force: true, targets: ["web"] }])("no second one is started, and the first is saved: run(%j)", async (options) => {
            const { fixture, first, finish, other, count } = await busy();
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            const { targets } = await other.run(options);
            expect(targets).toMatchObject([{ status: "skipped", reason: "lock-held", error: expect.stringMatching(/^another backupkit holds .*\/mirrors\/[0-9a-f]{8}\/\.backupkit\.lock \(pid \d+ on /) as string }]);
            expect((await other.status())[0]).toMatchObject({ lockHeld: true, due: true });
            expect(await other.unlock()).toMatchObject([{ status: "held" }]);
            // One that writes nothing is in nobody's way.
            expect((await other.run({ force: true, dryRun: true })).targets).toMatchObject([{ status: "success", reason: "dry-run" }]);
            finish();
            expect((await first).targets).toMatchObject([{ status: "success" }]);
            expect(count()).toBe(1);
            expect((await other.status())[0]).toMatchObject({ lockHeld: false, due: false });
            expect((await other.run()).targets).toEqual([]);
        });

        it("under another name as well, but not to another place", async () => {
            const { fixture, first, finish, other } = await busy({ name: "www" });
            expect((await other.run({ force: true })).targets).toMatchObject([{ target: "www", reason: "lock-held" }]);
            const elsewhere = join(fixture.root, "elsewhere");
            await mkdir(elsewhere, { mode: 0o700 });
            const third = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [{ ...fixture.target, destination: elsewhere, dst: { kind: "local", path: elsewhere } }] }), {
                now: () => fixture.clock.now, runtimeDir: join(fixture.root, "run"), env: {}, hasTty: false, logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }), estimate: async () => makeStats(), transfer: async () => makeTransferResult(),
            });
            expect((await third.run({ force: true })).targets).toMatchObject([{ status: "success" }]);
            finish();
            await first;
        });

        it.each(["a symlink to it", "its name in capitals"])("nor to the same place by %s", async (how) => {
            const fixture = track(await makeKit({ target: { mode: "mirror", retention: null, minFree: null } }));
            const path = how === "a symlink to it" ? join(fixture.root, "link") : join(dirname(fixture.destination), basename(fixture.destination).toUpperCase());
            await symlink(fixture.destination, path).catch(() => undefined);
            const lockOf = (at: string): Promise<string> =>
                (fixture.kit as unknown as { mirrorLock: (target: ResolvedTarget) => Promise<string> }).mirrorLock({ ...fixture.target, destination: at, dst: { kind: "local", path: at } });
            expect(await lockOf(path)).toBe(await lockOf(fixture.destination));
            // One that is not there has a lock all the same.
            expect(await lockOf(join(fixture.root, "nowhere"))).not.toBe(await lockOf(fixture.destination));
        });

        it("one that was killed is in nobody's way", async () => {
            const { fixture, first, finish, other, lines } = await busy();
            finish();
            await first;
            const [place] = await readdir(join(fixture.stateDir, "mirrors"));
            const lock = join(fixture.stateDir, "mirrors", place, ".backupkit.lock");
            await mkdir(lock);
            await writeFile(join(lock, "meta"), JSON.stringify({ pid: 2 ** 30, pidStartTime: "x", hostname: hostname(), createdAt: new Date().toISOString() }));
            expect((await other.run({ force: true })).targets).toMatchObject([{ status: "success" }]);
            expect(lines.join("")).toContain("removed the stale lock");
            expect(existsSync(lock)).toBe(false);
        });

        // It has never stopped a backup: that is only its history.
        it.skipIf(process.getuid?.() === 0)("a state directory that cannot be written is no reason to stop", async () => {
            const { kit, stateDir, destination } = await mirrorKit();
            await mkdir(stateDir, { recursive: true, mode: 0o700 });
            await chmod(stateDir, 0o500);
            const { targets } = await kit.run({ force: true });
            await chmod(stateDir, 0o700);
            expect(targets).toMatchObject([{ status: "success" }]);
            expect(existsSync(join(destination, "a.txt"))).toBe(true);
        });

        it("what goes wrong in the run itself is not tried again without the lock", async () => {
            const { kit, target } = await mirrorKit();
            let asked = 0;
            const { aloneIn } = kit as unknown as { aloneIn: (target: ResolvedTarget, mirror: () => Promise<never>) => Promise<never> };
            await expect(aloneIn.call(kit, target, async () => {
                asked += 1;
                throw new Error("a bug");
            })).rejects.toThrow("a bug");
            expect(asked).toBe(1);
            asked = 0;
            vi.spyOn(kit as unknown as { folderOf: () => Promise<null> }, "folderOf").mockImplementation(async () => {
                asked += 1;
                throw new Error("EIO");
            });
            expect((await kit.run({ force: true })).targets).toMatchObject([{ status: "failed", error: "EIO" }]);
            expect(asked).toBe(1);
        });
    });
});
