/**
 * What a run leaves behind, and what is made of it later: the rows of a
 * one-shot pass, the run reports `status` and the backoff are derived from,
 * and the last-success date every failure line carries. Everything here failed
 * SILENTLY once - a target that was not being backed up, or was, and nothing
 * said which.
 */

import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedTarget } from "../../config/types.js";
import { SshError, TransferError } from "../../shared/errors.js";
import type { ResolvedRemote } from "../../shared/types.js";
import type { RemoteEndpoint } from "../../ssh/reach.js";
import { Backupkit, type BackupkitDeps } from "../backupkit.js";
import type { TargetRunReport } from "../types.js";
import { captureLogger, makeConfig, makeKit, makeStats, makeTarget, makeTransferResult, type KitFixture } from "./fakes.js";

describe("run history", () => {
    const fixtures: KitFixture[] = [];

    /** Build a kit and have it cleaned up. */
    async function kit(params: Parameters<typeof makeKit>[0] = {}): Promise<KitFixture> {
        const fixture = await makeKit(params);
        fixtures.push(fixture);
        return fixture;
    }

    afterEach(async () => {
        for (const fixture of fixtures.splice(0)) {
            await chmod(join(fixture.stateDir, "runs", "web"), 0o700).catch(() => undefined);
            await rm(fixture.root, { recursive: true, force: true });
        }
    });

    /** A second engine over the same directories: what a restart, or another terminal, sees. */
    function again(fixture: KitFixture, deps: Partial<BackupkitDeps> = {}, over: Partial<ResolvedTarget> = {}): Backupkit {
        return new Backupkit(
            makeConfig({
                configPath: join(fixture.root, "config.jsonc"),
                stateDir: fixture.stateDir,
                targets: [{ ...fixture.target, ...over }],
            }),
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.2.7" }),
                estimate: async () => makeStats(),
                transfer: goodTransfer,
                ...deps,
            },
        );
    }

    /** A transfer that writes its partial. */
    const goodTransfer: BackupkitDeps["transfer"] = async (params) => {
        await mkdir(params.spec.dst.path, { recursive: true });
        return makeTransferResult();
    };

    /** A transfer the server refuses. */
    const badTransfer = async (): Promise<never> => {
        throw new TransferError("key refused", { exitCode: 255, retriable: false, stderrTail: "" });
    };

    /** The reports on disk for `web`, oldest first. */
    async function reports(fixture: KitFixture): Promise<TargetRunReport[]> {
        const dir = join(fixture.stateDir, "runs", "web");
        const names = (await readdir(dir)).sort();
        return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8")) as TargetRunReport));
    }

    /** A second local target, `api`. */
    const withApi = (root: string): ResolvedTarget[] => {
        const path = join(root, "api-archive");
        return [makeTarget({ name: "api", destination: path, dst: { kind: "local", path } })];
    };

    describe("a one-shot pass", () => {
        // No rsync on this machine: `run` died on the first target, left no
        // report and named no other one, while the scheduler recorded each.
        it("records a target that throws as failed, and goes on to the next", async () => {
            const fixture = await kit({
                extraTargets: withApi,
                deps: {
                    probeRsync: async () => {
                        throw new Error("no usable rsync found");
                    },
                },
            });
            const { targets } = await fixture.kit.run({ force: true });
            expect(targets.map((t) => [t.target, t.status, t.reason, t.error])).toEqual([
                ["web", "failed", "run-threw", "no usable rsync found"],
                ["api", "failed", "run-threw", "no usable rsync found"],
            ]);
            expect((await fixture.kit.status()).map((row) => [row.consecutiveFailures, row.lastError])).toEqual([
                [1, "no usable rsync found"],
                [1, "no usable rsync found"],
            ]);
        });

        it("a dry run that throws says so and records nothing", async () => {
            const fixture = await kit({
                deps: {
                    probeRsync: async () => {
                        throw new Error("no usable rsync found");
                    },
                },
            });
            const { targets } = await fixture.kit.run({ dryRun: true });
            expect(targets.map((t) => [t.status, t.error])).toEqual([["failed", "no usable rsync found"]]);
            await expect(reports(fixture)).rejects.toThrow(/ENOENT/);
        });

        // Ctrl-C while the server was being asked for its version counted as a
        // failure: the next start waited 15 minutes before trying again.
        it("a stop during the server probe is a stop, not a failure", async () => {
            const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };
            const fixture: KitFixture = await kit({
                target: { src: { kind: "remote", remote, path: "/srv/data" } },
                deps: {
                    probeRemote: async () => {
                        void fixture.kit.stop();
                        throw new SshError("aborted", { retriable: true });
                    },
                },
            });
            const { targets } = await fixture.kit.run({ force: true });
            expect(targets.map((t) => [t.status, t.reason])).toEqual([["aborted", "aborted"]]);
            expect((await fixture.kit.status())[0].consecutiveFailures).toBe(0);
        });
    });

    describe.skipIf(process.getuid?.() === 0)("a state directory that cannot be written", () => {
        /** Make the history of `web` read-only. */
        async function freeze(fixture: KitFixture): Promise<void> {
            const dir = join(fixture.stateDir, "runs", "web");
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await chmod(dir, 0o500);
        }

        // A saved backup was reported as "FAILED on an unexpected error" every
        // 30 s, a mirror was sent again each time, and `run` lost its later targets.
        it("does not turn a good backup into a failed one, and is said once per episode", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ extraTargets: withApi, deps: { logger: log } });
            await fixture.kit.preflight();
            await freeze(fixture);
            const { targets } = await fixture.kit.run({ force: true });
            expect(targets.map((t) => [t.target, t.status])).toEqual([
                ["web", "success"],
                ["api", "success"],
            ]);
            fixture.clock.now = new Date("2026-08-10T12:01:00Z");
            await fixture.kit.run({ force: true });
            const said = (): string[] => lines.filter((line) => line.includes("could not save this run in the history"));
            expect(said()).toHaveLength(1);
            expect(said()[0]).toContain("target=web");
            expect(said()[0]).toContain("permission denied");
            // Fixed, then broken again: a new episode.
            await chmod(join(fixture.stateDir, "runs", "web"), 0o700);
            fixture.clock.now = new Date("2026-08-10T12:02:00Z");
            await fixture.kit.run({ force: true });
            await freeze(fixture);
            fixture.clock.now = new Date("2026-08-10T12:03:00Z");
            await fixture.kit.run({ force: true });
            expect(said()).toHaveLength(2);
        });

        it("still spaces out the retries of a failing target", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await fixture.kit.preflight();
            await freeze(fixture);
            expect((await fixture.kit.run()).targets[0].status).toBe("failed");
            fixture.clock.now = new Date("2026-08-10T12:05:00Z");
            expect((await fixture.kit.run()).targets[0].reason).toBe("backoff");
            fixture.clock.now = new Date("2026-08-10T12:15:00Z");
            expect((await fixture.kit.run()).targets[0].status).toBe("failed");
            // Two failures now: 30 minutes, not 15 again.
            fixture.clock.now = new Date("2026-08-10T12:44:00Z");
            const [waiting] = (await fixture.kit.run()).targets;
            expect(waiting.error).toContain("waiting after 2 failures in a row");
        });
    });

    describe.skipIf(process.getuid?.() === 0)("a run history that cannot be read", () => {
        /** A kit with one good backup whose reports belong to somebody else. */
        async function locked(): Promise<{ fixture: KitFixture; other: Backupkit; lines: string[] }> {
            const fixture = await kit();
            await fixture.kit.run({ force: true });
            await chmod(join(fixture.stateDir, "runs", "web"), 0o000);
            const { log, lines } = captureLogger("warn");
            return { fixture, other: again(fixture, { logger: log }), lines };
        }

        // `status` as another user than the daemon: "never", 0 failures.
        it("is an error from status, not a target that was never backed up", async () => {
            const { other } = await locked();
            await expect(other.status()).rejects.toThrow(/cannot read the run history of web.*sudo/);
        });

        it("fails a snapshot run with that reason, and does not claim there never was a backup", async () => {
            const { fixture, other, lines } = await locked();
            fixture.clock.now = new Date("2026-08-10T12:10:00Z");
            const [report] = (await other.run({ force: true })).targets;
            expect(report).toMatchObject({ status: "failed", error: expect.stringContaining("cannot read the run history of web") });
            expect(report.lastSuccessAt).toBeUndefined();
            expect(lines.filter((line) => line.includes("not save this run"))).toHaveLength(1);
        });

        it("does not stand between anyone and their snapshots", async () => {
            const { other, lines } = await locked();
            expect((await other.listSnapshots()).map((info) => [info.name, info.caveat])).toEqual([["2026-08-10T120000Z", null]]);
            expect(lines.filter((line) => line.includes("cannot tell which snapshots are incomplete"))).toHaveLength(1);
        });
    });

    describe("a backup that exists settles the failures before it", () => {
        it("found by the due check: status stops saying FAILED, once, and names the backup", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await fixture.kit.run();
            expect((await fixture.kit.status())[0]).toMatchObject({ consecutiveFailures: 1, lastSnapshot: null });
            // Another host's run saved this window's backup meanwhile.
            await mkdir(join(fixture.destination, "2026-08-10T121000Z"));
            fixture.clock.now = new Date("2026-08-10T12:20:00Z");
            expect((await fixture.kit.run()).targets).toEqual([]);
            const settled = {
                consecutiveFailures: 0,
                lastError: null,
                lastSuccessAt: "2026-08-10T12:10:00.000Z",
                lastSnapshot: "2026-08-10T121000Z",
                nextDueAt: "2026-08-11T00:00:00.000Z",
                overdue: false,
            };
            expect((await fixture.kit.status())[0]).toMatchObject(settled);
            expect((await reports(fixture)).map((r) => [r.status, r.reason])).toEqual([
                ["failed", null],
                ["skipped", "window"],
            ]);
            // Nothing left to settle: no report per look.
            fixture.clock.now = new Date("2026-08-10T12:21:00Z");
            await fixture.kit.run();
            expect(await reports(fixture)).toHaveLength(2);
        });

        it("a dry run looks without putting anything on record", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await fixture.kit.run();
            await mkdir(join(fixture.destination, "2026-08-10T121000Z"));
            fixture.clock.now = new Date("2026-08-10T12:20:00Z");
            await fixture.kit.run({ dryRun: true });
            expect(await reports(fixture)).toHaveLength(1);
        });

        // A `backupkit run` in another terminal ended the streak on disk, and the
        // daemon's memory went on counting: "failed 3 times in a row, NOT BACKED UP".
        it("made before them, in this window: a run that is not due does not call the target behind", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-10T12:10:00Z");
            const failing = again(fixture, { transfer: badTransfer });
            await failing.run({ force: true });
            expect((await failing.run()).targets).toEqual([]);
            // The next window has none yet, and waits.
            fixture.clock.now = new Date("2026-08-11T00:00:00Z");
            await failing.run({ force: true });
            expect((await failing.run()).targets).toMatchObject([{ status: "skipped", reason: "backoff" }]);
        });

        it("made by another process on this host: the next failure is the first again", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:30:00Z");
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:40:00Z");
            expect((await again(fixture).run({ force: true })).targets[0].status).toBe("success");
            fixture.clock.now = new Date("2026-08-11T00:00:00Z");
            const [failed] = (await fixture.kit.run({ force: true })).targets;
            expect(failed.lastSuccessAt).toBe("2026-08-10T12:40:00.000Z");
            expect((await fixture.kit.status())[0].consecutiveFailures).toBe(1);
        });
    });

    describe("the last-success date", () => {
        // The state directory was wiped, or is a new host's: the archive still knows.
        it("comes from the archive when no report has it", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await mkdir(join(fixture.destination, "2026-08-09T030000Z"));
            // A plant, or a clock that was wrong: never "the last backup".
            await mkdir(join(fixture.destination, "2029-01-01T000000Z"));
            await rm(join(fixture.stateDir, "runs"), { recursive: true, force: true });
            const [failed] = (await fixture.kit.run()).targets;
            expect(failed.status).not.toBe("success");
            expect(failed.lastSuccessAt).toBe("2026-08-09T03:00:00.000Z");
            expect((await fixture.kit.status())[0].lastSuccessAt).toBe("2026-08-09T03:00:00.000Z");
        });

        // What changed in the source during those hours is not in the backup.
        it("is when the backup STARTED, however long it took", async () => {
            let slow = true;
            const fixture: KitFixture = await kit({
                deps: {
                    transfer: async (params) => {
                        if (!slow) {
                            return badTransfer();
                        }
                        fixture.clock.now = new Date("2026-08-10T19:00:00Z");
                        return goodTransfer(params);
                    },
                },
            });
            await fixture.kit.run({ force: true });
            slow = false;
            fixture.clock.now = new Date("2026-08-10T20:00:00Z");
            const [failed] = (await fixture.kit.run({ force: true })).targets;
            expect(failed.lastSuccessAt).toBe("2026-08-10T12:00:00.000Z");
            expect((await fixture.kit.status())[0].lastSuccessAt).toBe("2026-08-10T12:00:00.000Z");
        });
    });

    describe("a clock that ran ahead", () => {
        it("one failure recorded in 2029 does not stop the backups of today", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            fixture.clock.now = new Date("2029-01-01T00:00:00Z");
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:00:00Z");
            const fresh = again(fixture);
            expect((await fresh.status())[0].nextDueAt).toBe("2026-08-10T12:00:00.000Z");
            expect((await fresh.run()).targets.map((t) => t.status)).toEqual(["success"]);
            expect((await fresh.status())[0]).toMatchObject({
                lastResult: "success",
                lastSuccessAt: "2026-08-10T12:00:00.000Z",
                consecutiveFailures: 0,
                overdue: false,
            });
        });
    });

    describe("status: overdue", () => {
        // A server that cannot be reached leaves no report: 19 days without a
        // backup read as `success` with 0 failures.
        it("is true once a window has gone 6 hours without its backup, and for a target never backed up", async () => {
            const fixture = await kit({ extraTargets: withApi });
            await fixture.kit.run({ force: true, targets: ["web"] });
            const overdue = async (at: string): Promise<boolean[]> => {
                fixture.clock.now = new Date(at);
                return (await fixture.kit.status()).map((row) => row.overdue);
            };
            expect(await overdue("2026-08-10T12:00:01Z")).toEqual([false, true]);
            expect(await overdue("2026-08-11T06:00:00Z")).toEqual([false, true]);
            expect(await overdue("2026-08-11T06:00:01Z")).toEqual([true, true]);
            expect(await overdue("2026-08-29T12:00:00Z")).toEqual([true, true]);
        });

        it("is never true for a disabled target", async () => {
            const fixture = await kit({ target: { enabled: false } });
            expect((await fixture.kit.status())[0].overdue).toBe(false);
        });
    });

    // Left over from an episode another run ended, the "already said" mark made
    // the NEXT full disk skip without a word.
    it("a second full-disk episode is announced like the first", async () => {
        const { log, lines } = captureLogger("info");
        const fixture = await kit({
            target: { minFree: { kind: "bytes", bytes: Number.MAX_SAFE_INTEGER } },
            deps: { logger: log },
        });
        const announced = (): number => lines.filter((line) => /disk|space/i.test(line) && /WARN|ERROR/.test(line)).length;
        const [first] = (await fixture.kit.run()).targets;
        expect(first).toMatchObject({ reason: "disk-low" });
        // For a person: units, not eleven digits.
        expect(first.error).not.toMatch(/\d{7}/);
        expect(announced()).toBe(1);
        // The damped skip in between repeats the numbers rather than hiding them.
        fixture.clock.now = new Date("2026-08-10T12:00:30Z");
        expect((await fixture.kit.run()).targets[0].error).toBe(first.error);
        expect(announced()).toBe(1);
        // Somebody else's backup, found inside the pipeline.
        await mkdir(join(fixture.destination, "2026-08-10T120500Z"));
        fixture.clock.now = new Date("2026-08-10T12:10:00Z");
        const pipeline = (fixture.kit as unknown as { runOne(t: ResolvedTarget, o: object): Promise<TargetRunReport> }).runOne.bind(fixture.kit);
        expect((await pipeline(fixture.target, {})).reason).toBe("window");
        fixture.clock.now = new Date("2026-08-11T00:00:00Z");
        expect((await fixture.kit.run()).targets[0].reason).toBe("disk-low");
        expect(announced()).toBe(2);
    });

    describe("the backup server's address", () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" };

        // Fixing the HostName in ~/.ssh/config while `start` ran changed nothing:
        // the daemon went on probing the old address until it was restarted.
        it("is looked up again after a probe failed, and only then", async () => {
            const fixture = await kit();
            const ssh = join(fixture.root, "ssh");
            const hostname = join(fixture.root, "hostname");
            await writeFile(hostname, "old.example");
            await writeFile(ssh, `#!/bin/sh\necho "user u\nport 22\nhostname $(cat '${hostname}')"\n`, { mode: 0o755 });
            const config = makeConfig({
                configPath: join(fixture.root, "config.jsonc"),
                stateDir: fixture.stateDir,
                targets: [{ ...fixture.target, src: { kind: "remote", remote, path: "/srv/data" } }],
            });
            const probed: (RemoteEndpoint | null | undefined)[] = [];
            let up = false;
            const engine = new Backupkit(
                { ...config, sshBin: ssh },
                {
                    now: () => fixture.clock.now,
                    runtimeDir: join(fixture.root, "run"),
                    env: {},
                    hasTty: false,
                    logger: captureLogger("error").log,
                    reach: async (_remote, options) => {
                        probed.push(options.endpoint);
                        return up ? { ok: true, failure: null, detail: "" } : { ok: false, failure: "dns", detail: "no such host" };
                    },
                },
            );
            const probe = (engine as unknown as { reachTarget(t: ResolvedTarget): Promise<unknown> }).reachTarget.bind(engine);
            await probe(config.targets[0]);
            await writeFile(hostname, "new.example");
            up = true;
            await probe(config.targets[0]);
            await writeFile(hostname, "never-looked-up.example");
            await probe(config.targets[0]);
            expect(probed.map((endpoint) => endpoint?.host)).toEqual(["old.example", "new.example", "new.example"]);
        });

        it("a server that does not answer the start-up check is asked once, not once per target", async () => {
            let probes = 0;
            const fixture = await kit({
                target: { src: { kind: "remote", remote, path: "/srv/data" } },
                extraTargets: (root) => withApi(root).map((t) => ({ ...t, src: { kind: "remote", remote, path: "/srv/api" } })),
                deps: {
                    hasTty: true,
                    probeRemote: async () => {
                        probes += 1;
                        throw new SshError("timed out", { retriable: true });
                    },
                },
            });
            await fixture.kit.preflight({ requireKeys: true });
            expect(probes).toBe(1);
        });
    });
});
