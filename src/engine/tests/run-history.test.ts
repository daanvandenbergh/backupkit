/**
 * What a run leaves behind, and what is made of it later: the rows of a
 * one-shot pass, the run reports `status` and the backoff are derived from,
 * and the last-success date every failure line carries. Everything here failed
 * SILENTLY once - a target that was not being backed up, or was, and nothing
 * said which.
 */

import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedTarget } from "../../config/types.js";
import { SshError, TransferError } from "../../shared/errors.js";
import type { ResolvedRemote } from "../../shared/types.js";
import { LocalSnapshotStore } from "../../snapshots/internal/local-store.js";
import { RemoteSnapshotStore } from "../../snapshots/internal/remote-store.js";
import type { RemoteEndpoint } from "../../ssh/reach.js";
import { defaultPermissionDeps } from "../../ssh/permissions.js";
import { Backupkit, type BackupkitDeps } from "../backupkit.js";
import { keepsNumbers } from "../internal/places.js";
import { forgetAhead, readTargetReports, REPORTS_KEPT, STOPPED_WHILE_SAVING, writeTargetReport } from "../internal/reports.js";
import { REMIND_MS } from "../internal/scheduler.js";
import type { TargetRunReport } from "../types.js";
import { captureLogger, makeConfig, makeExecResult, makeKit, makeRemote, makeReport, makeStats, makeTarget, makeTransferResult, type KitFixture } from "./fakes.js";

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
    function again(fixture: KitFixture, deps: Partial<BackupkitDeps> = {}, over: Partial<ResolvedTarget> = {}, more: ResolvedTarget[] = []): Backupkit {
        const ssh = join(fixture.root, "ssh");
        return new Backupkit(
            {
                ...makeConfig({
                    configPath: join(fixture.root, "config.jsonc"),
                    stateDir: fixture.stateDir,
                    targets: [{ ...fixture.target, ...over }, ...more],
                }),
                sshBin: existsSync(ssh) ? ssh : null,
            },
            {
                now: () => fixture.clock.now,
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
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

    /** One that puts something in it, so that nobody takes the snapshot for one of a source that was away. */
    const savesFile: BackupkitDeps["transfer"] = async (params) => {
        await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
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

        // The server down during `run --dry-run`: on record as a failure, and the
        // real run after it said "waiting after 1 failure in a row", exit 1.
        it("a dry run whose due check fails puts nothing on record, and the next run just runs", async () => {
            const fixture = await kit();
            await rm(fixture.destination, { recursive: true });
            const { targets } = await fixture.kit.run({ dryRun: true });
            expect(targets).toMatchObject([{ status: "failed", reason: "due-check-failed", lastSuccessAt: null }]);
            await expect(reports(fixture)).rejects.toThrow(/ENOENT/);
            await mkdir(fixture.destination, { mode: 0o700 });
            expect((await fixture.kit.run()).targets.map((t) => t.status)).toEqual(["success"]);
        });

        it("a dry run of a mirror that is refused names the last backup, also with --force, which asks nobody whether one is due", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null }, deps: { transfer: savesFile } });
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-10T15:00:00Z");
            const empty = again(fixture, { estimate: async () => makeStats({ totalFiles: 1, folders: 1 }) });
            expect((await empty.run({ dryRun: true, force: true })).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });

        it("a dry run that is stopped puts nothing on record either", async () => {
            const fixture: KitFixture = await kit({
                deps: {
                    probeRsync: async () => {
                        void fixture.kit.stop();
                        throw new Error("aborted");
                    },
                },
            });
            expect((await fixture.kit.run({ dryRun: true })).targets.map((t) => t.status)).toEqual(["aborted"]);
            await expect(reports(fixture)).rejects.toThrow(/ENOENT/);
        });

        // "Nothing to do - every target is already backed up", exit 0.
        it("names every due target it did not get to when it is stopped, and no other", async () => {
            const fixture: KitFixture = await kit({
                extraTargets: withApi,
                deps: {
                    probeRsync: async () => {
                        void fixture.kit.stop();
                        throw new Error("aborted");
                    },
                },
            });
            const rows = async (options: object = {}): Promise<unknown[]> =>
                (await fixture.kit.run(options)).targets.map((t) => [t.target, t.status, t.reason]);
            expect(await rows()).toEqual([
                ["web", "aborted", "aborted"],
                ["api", "skipped", "aborted"],
            ]);
            // Nothing happened to `api`, so nothing is on record about it.
            expect(existsSync(join(fixture.stateDir, "runs", "api"))).toBe(false);
            const [api] = withApi(fixture.root);
            await again(fixture, {}, api).run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:01:00Z");
            /** What a new process, stopped at its first target, has a row for. */
            const names = async (options: object = {}): Promise<string[]> => {
                const fresh = new Backupkit((fixture.kit as unknown as { config: ReturnType<typeof makeConfig> }).config, {
                    now: () => fixture.clock.now,
                    runtimeDir: join(fixture.root, "run"),
                    env: {},
                    hasTty: false,
                    logger: captureLogger("error").log,
                    probeRsync: async () => {
                        void fresh.stop();
                        throw new Error("aborted");
                    },
                });
                return (await fresh.run(options)).targets.map((t) => t.target);
            };
            expect(await names()).toEqual(["web"]);
            expect(await names({ force: true })).toEqual(["web", "api"]);
            // Its backup is on the disk that was there before.
            await rm(api.destination, { recursive: true });
            await mkdir(api.destination, { mode: 0o700 });
            expect(await names()).toEqual(["web"]);
            const own = { target: "api", archive: api.destination, mode: "snapshot" as const, snapshot: null, lastSuccessAt: "2026-08-10T12:00:00.000Z" };
            await writeTargetReport(fixture.stateDir, makeReport({ ...own, runId: "2026-08-10T120030Z_api", status: "aborted", reason: "aborted", startedAt: "2026-08-10T12:00:30.000Z", startedOver: true }));
            expect(await names()).toEqual(["web", "api"]);
        });

        // One `ssh-add` that timed out while the machine started kept a target
        // without backups until the daemon was restarted.
        it("a key that could not be loaded is tried again by the next attempt", async () => {
            const asked: string[][] = [];
            let failure: string | null = "ssh-add timed out";
            const fixture = await kit({
                remote: "src",
                deps: {
                    probeRemote: async () => "3.2.7",
                    loadKeysFn: async (remotes) => {
                        asked.push(remotes.map((r) => r.name));
                        return { sock: "/s", failures: new Map(failure === null ? [] : [["srv", failure]]) };
                    },
                },
            });
            expect((await fixture.kit.run({ targets: ["web"] })).targets).toMatchObject([{ status: "failed", error: "ssh-add timed out" }]);
            failure = "key refused";
            expect((await fixture.kit.run({ targets: ["web"] })).targets).toMatchObject([{ status: "failed", error: "key refused" }]);
            failure = null;
            expect((await fixture.kit.run({ targets: ["web"] })).targets).toMatchObject([{ status: "success" }]);
            const loads = asked.length;
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await fixture.kit.run()).targets).toMatchObject([{ status: "success" }]);
            // Looked at once more, because the agent can lose it. `loadKeys` adds no key that is still there.
            expect(asked).toHaveLength(loads + 1);
        });

        // A push target lists its archive over SSH before the run itself starts.
        it("a push target tries its key again to look whether it is due", async () => {
            let loads = 0;
            const fixture = await kit({
                remote: "dst",
                ssh: "echo 'Permission denied (publickey).' >&2; exit 255",
                deps: {
                    loadKeysFn: async () => {
                        loads += 1;
                        return { sock: "/s", failures: new Map([["srv", "ssh-add timed out"]]) };
                    },
                },
            });
            expect((await fixture.kit.run()).targets).toMatchObject([{ status: "failed", reason: "due-check-failed" }]);
            // At startup, and once more before the archive was asked.
            expect(loads).toBe(2);
        });

        // The look went on for minutes after Ctrl-C, and was then recorded as a failure.
        it("a stop while the archive of a push target is being listed ends it, and nothing failed", async () => {
            const remote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" } as const;
            const fixture = await kit({
                target: { direction: "push", dst: { kind: "remote", remote, path: "/srv/web" } },
                ssh: "touch asked; exec sleep 15",
            });
            const run = fixture.kit.run();
            await vi.waitFor(() => expect(existsSync(join(fixture.root, "asked"))).toBe(true), 30_000);
            const stopped = Date.now();
            await fixture.kit.stop();
            expect((await run).targets).toMatchObject([{ status: "aborted", reason: "aborted" }]);
            expect(Date.now() - stopped).toBeLessThan(5_000);
            await expect(reports(fixture)).rejects.toThrow(/ENOENT/);
        });

        it("the run is on record while old snapshots are being deleted", async () => {
            const fixture: KitFixture = await kit({ target: { retention: { keepLast: 1 } } });
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const during: (string | null)[] = [];
            const remove = vi.spyOn(LocalSnapshotStore.prototype, "remove").mockImplementation(async () => {
                during.push(...(await reports(fixture)).map((r) => r.snapshot));
            });
            await fixture.kit.run();
            remove.mockRestore();
            expect(during).toContain("2026-08-11T120000Z");
            // The final report replaced it.
            expect(await reports(fixture)).toHaveLength(2);
        });

        // The signal handler is wired before the pass; the first Ctrl-C was lost
        // while the keys were loaded, and everything was backed up regardless.
        it("a stop while the keys are being loaded starts nothing", async () => {
            const fixture: KitFixture = await kit({
                remote: "src",
                deps: {
                    loadKeysFn: async () => {
                        void fixture.kit.stop();
                        return { sock: null, failures: new Map() };
                    },
                },
            });
            expect((await fixture.kit.run()).targets).toMatchObject([{ status: "skipped", reason: "aborted" }]);
            expect(await readdir(fixture.destination)).toEqual([]);
        });
    });

    // One unplugged disk made the permission preflight throw: `run`, `start` and
    // the service exited 1 and NO target was backed up, with nothing in `status`.
    describe("a destination folder that is not there", () => {
        /** `web` without its folder, next to a healthy `api`. */
        async function unplugged(deps: Partial<BackupkitDeps> = {}): Promise<KitFixture> {
            const fixture = await kit({ extraTargets: withApi, deps });
            await rm(fixture.destination, { recursive: true });
            return fixture;
        }

        it.each([
            { options: {}, reason: "due-check-failed" },
            { options: { force: true }, reason: "destination-unavailable" },
        ])("is that target's own failed run, never created, and the others go on: $options", async ({ options, reason }) => {
            const { log, lines } = captureLogger("info");
            const fixture = await unplugged({ logger: log });
            const { targets } = await fixture.kit.run(options);
            expect(targets.map((t) => [t.target, t.status, t.reason])).toEqual([
                ["web", "failed", reason],
                ["api", "success", null],
            ]);
            expect(targets[0].error).toContain("does not exist - plug in or mount its disk");
            expect(existsSync(fixture.destination)).toBe(false);
            const [web] = await fixture.kit.status();
            expect(web).toMatchObject({ lastResult: "failed", consecutiveFailures: 1, lastError: targets[0].error });
            const said = lines.filter((line) => line.includes("target=web") && line.includes(" ERROR "));
            expect(said[0]).toContain("does not exist - plug in or mount its disk");
            expect(said[1]).toContain("NOT BACKED UP, next try in 15m - there is NO successful backup on record");
            // Plugged in again: the same process picks it up.
            await mkdir(fixture.destination, { mode: 0o700 });
            fixture.clock.now = new Date("2026-08-10T12:15:00Z");
            expect((await fixture.kit.run()).targets.map((t) => [t.target, t.status])).toEqual([["web", "success"]]);
        });

        it("fails a mirror the same way", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null } });
            await rm(fixture.destination, { recursive: true });
            expect((await fixture.kit.run()).targets).toMatchObject([{ status: "failed", reason: "destination-unavailable" }]);
            expect(existsSync(fixture.destination)).toBe(false);
        });

        it("is no failure while this window's backup is on record: the disk was put away after it", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            await rm(fixture.destination, { recursive: true });
            fixture.clock.now = new Date("2026-08-10T18:00:00Z");
            const fresh = again(fixture);
            expect((await fresh.run()).targets).toEqual([]);
            expect((await fresh.status())[0]).toMatchObject({ lastResult: "success", lastError: null });
            fixture.clock.now = new Date("2026-08-11T00:00:00Z");
            expect((await again(fixture).run()).targets).toMatchObject([{ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" }]);
        });

        // Safe or not is that target's business too, and still fails closed.
        it.skipIf(process.getuid?.() === 0)("one that others can write to is never written to, by a run or anything else", async () => {
            const fixture = await kit({ extraTargets: withApi });
            await chmod(fixture.destination, 0o777);
            const { targets } = await fixture.kit.run({ force: true });
            expect(targets.map((t) => [t.target, t.status])).toEqual([
                ["web", "failed"],
                ["api", "success"],
            ]);
            expect(await readdir(fixture.destination)).toEqual([]);
            const refused = /destination root .* is group\/other-writable/;
            await expect(fixture.kit.listSnapshots()).rejects.toThrow(refused);
            await expect(fixture.kit.prune({ targets: ["web"] })).rejects.toThrow(refused);
            await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).rejects.toThrow(refused);
            expect(await fixture.kit.unlock()).toMatchObject([
                { target: "web", status: "failed", detail: expect.stringMatching(refused) },
                { target: "api", status: "none" },
            ]);
            // The other archive is as usable as before.
            expect(await fixture.kit.listSnapshots({ targets: ["api"] })).toHaveLength(1);
        });

        it("does not keep `prune` from the other archives", async () => {
            const { kit: backupkit } = await unplugged();
            await backupkit.run();
            expect((await backupkit.prune()).targets).toMatchObject([
                { target: "web", errors: [expect.stringContaining("does not exist - plug in or mount its disk")], executed: false },
                { target: "api", errors: [], plan: { keep: [expect.anything()] } },
            ]);
        });

        it("fails `check`, by name", async () => {
            const { ok, errors } = await (await unplugged()).kit.check();
            expect(ok).toBe(false);
            expect(errors.filter((line) => line.includes("destination root"))).toEqual([
                expect.stringMatching(/^target web: destination root .* does not exist/),
            ]);
        });
    });

    // Three simulated days of `start --force` hung on its first target: one
    // "backing up" line, and no other target ran. Only the scheduler's own runs
    // were timed.
    describe("work that hangs is reported while it hangs", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        /** Start `begin`, wait for it to hang, let a day go by, and return the lines about it; then let it finish. */
        async function hangForADay(
            fixture: KitFixture,
            lines: string[],
            hung: { reached: boolean; release: () => void },
            begin: () => Promise<unknown>,
        ): Promise<string[]> {
            vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
            const work = begin();
            await vi.waitFor(() => expect(hung.reached).toBe(true), 30_000);
            for (let hours = 6; hours <= 24; hours += 6) {
                fixture.clock.now = new Date(Date.parse("2026-08-10T12:00:00Z") + hours * 3_600_000);
                vi.advanceTimersByTime(REMIND_MS);
            }
            const said = lines.filter((line) => line.includes("no other target runs until it ends"));
            hung.release();
            await work;
            vi.advanceTimersByTime(4 * REMIND_MS);
            expect(lines.filter((line) => line.includes("no other target runs until it ends"))).toHaveLength(said.length);
            return said;
        }

        /** Something that hangs until it is released. */
        function hanging(): { reached: boolean; release: () => void; wait: () => Promise<void> } {
            const hung = {
                reached: false,
                release: (): void => undefined,
                wait: (): Promise<void> => {
                    hung.reached = true;
                    return new Promise((resolve) => {
                        hung.release = resolve;
                    });
                },
            };
            return hung;
        }

        it.each([
            { options: { force: true }, levels: ["WARN", "WARN", "WARN", "ERROR"] },
            // Its caller mutes errors and prints rows - when the pass is over.
            { options: { force: true, quietFailures: true }, levels: ["WARN", "WARN", "WARN", "WARN"] },
        ])("a run, whoever started it: $options", async ({ options, levels }) => {
            const { log, lines } = captureLogger("info");
            const hung = hanging();
            const fixture = await kit({
                deps: {
                    logger: log,
                    transfer: async (params) => {
                        await hung.wait();
                        return goodTransfer(params);
                    },
                },
            });
            const said = await hangForADay(fixture, lines, hung, () => fixture.kit.run(options));
            expect(said.map((line) => line.split(" ")[1])).toEqual(levels);
            expect(said[1]).toContain("this backup is still running after 12h");
            expect(said[1]).toContain("there is NO successful backup on record");
        });

        it("the due check, on an archive whose mount is dead", async () => {
            const { log, lines } = captureLogger("info");
            const hung = hanging();
            const real = defaultPermissionDeps();
            const fixture: KitFixture = await kit({
                deps: {
                    logger: log,
                    permissionDeps: {
                        ...real,
                        stat: async (path) => {
                            if (path.endsWith("/archive") && !hung.reached) {
                                await hung.wait();
                            }
                            return real.stat(path);
                        },
                    },
                },
            });
            const said = await hangForADay(fixture, lines, hung, () => fixture.kit.run());
            expect(said).toHaveLength(4);
            expect(said[0]).toContain("the archive has still not answered after 6h");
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

        // Those that a run had made and not written down were nobody's afterwards, and stayed for good.
        it("retention goes on with what this process has made, also after there is room again", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 3 } }, deps: { transfer: savesFile } });
            const at = async (minute: number): Promise<string[]> => {
                fixture.clock.now = new Date(Date.UTC(2026, 7, 10, 12, minute));
                expect((await fixture.kit.run({ force: true })).targets[0].status).toBe("success");
                return (await readdir(fixture.destination)).filter((name) => name.startsWith("2026")).sort();
            };
            /** Those of these minutes. */
            const of = (...minutes: number[]): string[] => minutes.map((minute) => `2026-08-10T120${minute}00Z`);
            await at(0);
            await at(1);
            await at(2);
            await freeze(fixture);
            await at(3);
            await at(4);
            expect(await at(5)).toEqual(of(3, 4, 5));
            await chmod(join(fixture.stateDir, "runs", "web"), 0o700);
            expect(await at(6)).toEqual(of(4, 5, 6));
            // From then on it is on record for everybody.
            fixture.clock.now = new Date(Date.UTC(2026, 7, 10, 12, 7));
            expect((await again(fixture, { transfer: savesFile }).run({ force: true })).targets[0].others).toBeUndefined();
            expect((await readdir(fixture.destination)).filter((name) => name.startsWith("2026")).sort()).toEqual(of(5, 6, 7));
        });

        // Each run is a process of its own there, and none knows what the others have made.
        it("without that, retention leaves them alone, says so once, and `prune --force` takes them back", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ target: { retention: { keepLast: 3 } } });
            const at = async (minute: number): Promise<TargetRunReport> => {
                fixture.clock.now = new Date(Date.UTC(2026, 7, 10, 12, minute));
                lines.length = 0;
                return (await again(fixture, { transfer: savesFile, logger: log }).run({ force: true })).targets[0];
            };
            await at(0);
            await at(1);
            await freeze(fixture);
            await at(2);
            await at(3);
            await at(4);
            await chmod(join(fixture.stateDir, "runs", "web"), 0o700);
            const left = ["2026-08-10T120200Z", "2026-08-10T120300Z"];
            expect(await at(5)).toMatchObject({ status: "success", others: left });
            expect(lines).toEqual([expect.stringContaining("2 snapshots came since the last run on record, and nothing says that this target made them, so retention leaves them alone - if they are backups of this target, accept them with `backupkit prune web --force`")]);
            expect(await at(6)).toMatchObject({ status: "success", others: left });
            expect(lines).toEqual([]);
            await again(fixture).prune({ force: true });
            expect((await at(7)).others).toBeUndefined();
            expect((await readdir(fixture.destination)).filter((name) => name.startsWith("2026")).sort()).toEqual(["2026-08-10T120500Z", "2026-08-10T120600Z", "2026-08-10T120700Z"]);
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
            expect(waiting.error).toContain("failed 2 times in a row");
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

        it("has no row when somebody listens for that, and does not take those of the others along", async () => {
            const { fixture } = await locked();
            const kit = again(fixture);
            const { config } = kit as unknown as { config: { targets: { name: string }[] } };
            config.targets.push({ ...config.targets[0], name: "db" });
            const errors: unknown[] = [];
            const rows = await kit.status({ onError: (error) => errors.push(error) });
            expect(rows.map(({ target }) => target)).toEqual(["db"]);
            expect(errors.map(String)).toEqual([expect.stringMatching(/cannot read the run history of web/)]);
        });

        it("fails a snapshot run with that reason, and does not claim there never was a backup", async () => {
            const { fixture, other, lines } = await locked();
            fixture.clock.now = new Date("2026-08-10T12:10:00Z");
            const [report] = (await other.run({ force: true })).targets;
            expect(report).toMatchObject({ status: "failed", error: expect.stringContaining("cannot read the run history of web") });
            // The archive has one, and nobody can tell whose it is.
            expect(report.lastSuccessAt).toBeUndefined();
            expect(lines.join("\n")).toContain("when it was last backed up is not known, because its run history cannot be read");
            expect(lines.filter((line) => line.includes("not save this run"))).toHaveLength(1);
        });

        it("does not hide why the archive cannot be reached", async () => {
            const { fixture, other, lines } = await locked();
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            await rename(fixture.destination, `${fixture.destination}.away`);
            const [report] = (await other.run()).targets;
            expect(report).toMatchObject({ status: "failed", error: expect.stringContaining("does not exist - plug in or mount its disk") });
            expect(lines.join("\n")).not.toContain("NO successful backup");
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
            fixture.clock.now = new Date("2026-08-09T12:00:00Z");
            await again(fixture, { transfer: goodTransfer }).run();
            fixture.clock.now = new Date("2026-08-10T12:00:00Z");
            await fixture.kit.run();
            expect((await fixture.kit.status())[0]).toMatchObject({ consecutiveFailures: 1, lastSnapshot: "2026-08-09T120000Z" });
            // Another host's run saved this window's backup meanwhile.
            await mkdir(join(fixture.destination, "2026-08-10T121000Z", "docs"), { recursive: true });
            fixture.clock.now = new Date("2026-08-10T12:20:00Z");
            // That it has the files of this source is found out once. From then on it is on record.
            expect((await fixture.kit.run()).targets).toMatchObject([{ status: "skipped", reason: "window" }]);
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
                ["success", null],
                ["failed", null],
                ["skipped", "window"],
            ]);
            // Nothing left to settle: no report per look.
            fixture.clock.now = new Date("2026-08-10T12:21:00Z");
            await fixture.kit.run();
            expect(await reports(fixture)).toHaveLength(3);
        });

        // Moving from `start` to the service changes the state dir, and fifty
        // failures reported by 2.5.0 leave no date of a success.
        it("with nothing on record, a local archive is asked itself", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            await rm(join(fixture.stateDir, "runs"), { recursive: true });
            await mkdir(join(fixture.destination, "2099-01-01T000000Z"));
            // Due, though: nobody knows whose backup that is, see "a copied destination".
            const row = { lastSnapshot: "2026-08-10T120000Z", lastSuccessAt: null, due: true, overdue: true };
            expect((await again(fixture).status())[0]).toMatchObject(row);
            await rm(fixture.destination, { recursive: true });
            expect((await again(fixture).status())[0]).toMatchObject({ lastSnapshot: null, lastSuccessAt: null, due: true });
        });

        // Version 2.5.0 saved a snapshot when the source was missing, or was the
        // empty folder that a disk leaves behind. The
        // reports are read as failures, but the archive had the last word: `run`
        // said "already backed up", and `status` gave that day as the last success.
        const EMPTY = "2026-08-11T120000Z";
        /** What 2.5.0 wrote down for a missing source, and for an empty folder in its place. */
        const SOURCELESS: [string, Partial<TargetRunReport>][] = [
            ["a missing source", { stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 0, deltaBytes: 0 } }],
            [
                "a disk that was not mounted",
                {
                    stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 1, deltaBytes: 0 },
                    contentCollapse: { files: 1, previousFiles: 5 },
                },
            ],
        ];

        it.each(SOURCELESS)("an empty snapshot of 2.5.0, of %s, is no backup, for run, status, list, restore and prune", async (_what, found) => {
            /** Two good days, then one of 2.5.0 without a source. */
            const upgraded = async () => {
                const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                for (const day of ["09", "10"]) {
                    fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                    await fixture.kit.run({ force: true });
                }
                await mkdir(join(fixture.destination, EMPTY));
                const [good] = await readTargetReports(fixture.stateDir, "web", captureLogger().log);
                await writeTargetReport(fixture.stateDir, {
                    ...good, runId: `${EMPTY}_web`, snapshot: EMPTY, status: "warning", completeCount: 3,
                    startedAt: "2026-08-11T12:00:00.000Z", finishedAt: "2026-08-11T12:00:01.000Z", ...found,
                });
                fixture.clock.now = new Date("2026-08-11T18:00:00Z");
                return fixture;
            };
            const read = await upgraded();
            const last = { lastSnapshot: "2026-08-10T120000Z", lastSuccessAt: "2026-08-10T12:00:00.000Z", due: true };
            expect((await again(read).status())[0]).toMatchObject({ ...last, lastResult: "failed", consecutiveFailures: 1 });
            expect((await again(read).listSnapshots()).map(({ name, caveat }) => [name, caveat === null])).toEqual([
                ["2026-08-09T120000Z", true], ["2026-08-10T120000Z", true], [EMPTY, false],
            ]);
            expect((await again(read, { execFn: async () => makeExecResult() }).restore({ target: "web", snapshot: "latest", output: `${read.destination}-out` })).snapshot).toBe("2026-08-10T120000Z");
            // With no report of a success left, the archive is asked, and answers the same.
            for (const name of await readdir(join(read.stateDir, "runs", "web"))) {
                if (!name.includes(EMPTY)) {
                    await rm(join(read.stateDir, "runs", "web", name));
                }
            }
            expect((await again(read).status())[0]).toMatchObject(last);
            for (const dryRun of [true, false]) {
                const [{ plan, errors }] = (await again(read).prune({ dryRun, force: true })).targets;
                expect([plan.prune, plan.keep.map(({ name }) => name), errors]).toEqual([
                    [EMPTY], ["2026-08-10T120000Z", "2026-08-09T120000Z"], [],
                ]);
            }
            expect(await readdir(read.destination)).toEqual(["2026-08-09T120000Z", "2026-08-10T120000Z"]);

            // Due although the archive has a snapshot of this window.
            const run = await upgraded();
            expect((await again(run).run()).targets).toMatchObject([{ status: "success", snapshot: "2026-08-11T180000Z" }]);
            expect(await readdir(run.destination)).toEqual(["2026-08-10T120000Z", "2026-08-11T180000Z"]);
        });

        it("the warning about the last backup on record is not about a later one in the archive", async () => {
            const fixture = await kit({ deps: {
                transfer: async ({ spec }) => {
                    await mkdir(spec.dst.path, { recursive: true });
                    await writeFile(join(spec.dst.path, "a.txt"), "a");
                    return makeTransferResult({ status: "warning", skippedFiles: ["/srv/b"] });
                },
            } });
            await fixture.kit.run({ force: true });
            const [row] = await again(fixture).status();
            expect(row).toMatchObject({ lastSuccessAt: "2026-08-10T12:00:00.000Z", lastWarning: expect.stringContaining("/srv/b") as string });
            await mkdir(join(fixture.destination, EMPTY));
            await writeFile(join(fixture.destination, EMPTY, "a.txt"), "a");
            fixture.clock.now = new Date("2026-08-11T18:00:00Z");
            await again(fixture).run();
            expect((await again(fixture).status())[0]).toMatchObject({ lastSuccessAt: "2026-08-11T12:00:00.000Z", lastWarning: null });
        });

        // 2.5.0 took over what a killed run had copied, and saved it on the next day
        // without looking. It was deleted as empty, with the only copy of a file.
        it.each(SOURCELESS)("a snapshot of 2.5.0 with files in it is kept, and named, also when its run found %s", async (_what, found) => {
            const { log, lines } = captureLogger("info");
            const fixture = await kit({ target: { retention: { keepLast: 1 } }, deps: { logger: log } });
            await fixture.kit.run({ force: true });
            const [good] = await readTargetReports(fixture.stateDir, "web", captureLogger().log);
            const real = good.snapshot as string;
            await mkdir(join(fixture.destination, EMPTY));
            await writeFile(join(fixture.destination, EMPTY, "thesis.txt"), "the only copy");
            await writeTargetReport(fixture.stateDir, {
                ...good, runId: `${EMPTY}_web`, snapshot: EMPTY, status: "warning", completeCount: 2,
                startedAt: "2026-08-11T12:00:00.000Z", finishedAt: "2026-08-11T12:00:01.000Z", ...found,
            });
            fixture.clock.now = new Date("2026-08-11T18:00:00Z");
            for (const dryRun of [true, false]) {
                const [{ plan }] = (await fixture.kit.prune({ dryRun, force: true })).targets;
                expect(plan).toEqual({
                    keep: [{ name: EMPTY, reasons: ["not complete, not deleted"] }, { name: real, reasons: ["newest", "last"] }],
                    prune: [],
                });
            }
            expect((await fixture.kit.listSnapshots()).map(({ caveat }) => caveat)).toEqual([
                null, "NOT complete - the source was missing or empty when it was saved",
            ]);
            const restored = await again(fixture, { logger: log, execFn: async () => makeExecResult() })
                .restore({ target: "web", snapshot: "latest", output: `${fixture.destination}-out` });
            expect(restored.snapshot).toBe(real);
            expect(lines.join("\n")).toContain(`there is a newer snapshot than ${real}, but the source was missing or empty when it was saved, so it is no backup: ${EMPTY}`);
            expect((await fixture.kit.run({ force: true })).targets[0]).toMatchObject({ status: "success" });
            expect(await readdir(fixture.destination)).toEqual([EMPTY, "2026-08-11T180000Z"]);
            expect(await readdir(join(fixture.destination, EMPTY))).toEqual(["thesis.txt"]);
            // From now on it is an older one, and nobody asks about it.
            lines.length = 0;
            await rm(`${fixture.destination}-out`, { recursive: true });
            await again(fixture, { logger: log, execFn: async () => makeExecResult() })
                .restore({ target: "web", snapshot: "latest", output: `${fixture.destination}-out` });
            expect(lines.join("\n")).not.toContain("there is a newer snapshot");
        });

        // Every empty snapshot looked like a backup once no report spoke against it:
        // fourteen days of them pushed out the last real one, each with exit 0.
        describe("the run reports do not have to know that a snapshot is empty", () => {
            const REAL = ["2026-08-01T000000Z", "2026-08-02T000000Z"];
            const EMPTIES = ["2026-08-07T000000Z", "2026-08-08T000000Z", "2026-08-09T000000Z"];
            /** The report 2.5.0 wrote for `snapshot`, of a source with `files` files. */
            const old = (snapshot: string, files: number, unread: string[] = []): TargetRunReport =>
                makeReport({
                    snapshot, runId: `${snapshot}_web`, status: files > 1 && unread.length === 0 ? "success" : "warning", skippedFiles: unread,
                    stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: files, deltaBytes: 0 },
                    startedAt: `${snapshot.slice(0, 10)}T00:00:00.000Z`, finishedAt: `${snapshot.slice(0, 10)}T00:00:01.000Z`,
                });
            /** Which reports are left of those days, and how. */
            const LEFT: [string, TargetRunReport[]][] = [
                ["all of them, of a source with one file", [...REAL.map((name) => old(name, 2)), ...EMPTIES.map((name) => old(name, 1))]],
                ["only those of the empty ones", EMPTIES.map((name) => old(name, 1))],
                // The source listed its files, and not one could be read.
                ["all of them, of files that could not be read", [...REAL.map((name) => old(name, 3)), ...EMPTIES.map((name) => old(name, 3, ["/a", "/b"]))]],
                ["none", []],
            ];

            /** An archive on this disk, or behind an ssh that runs its command here, with those snapshots and reports. */
            async function upgraded(left: TargetRunReport[], where: "local" | "remote", deps: Partial<BackupkitDeps> = {}): Promise<{ fixture: KitFixture; archive: string }> {
                const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" };
                // Not in the temp folder itself: that one is open to everybody on Linux, and a run refuses such a place.
                const parent = await mkdtemp(join(tmpdir(), "bk-upgraded-"));
                archives.push(parent);
                const archive = join(parent, "archive");
                await mkdir(archive, { mode: 0o700 });
                const fixture = await kit({
                    target: {
                        retention: { keepLast: 3 }, destination: archive,
                        ...(where === "local" ? { dst: { kind: "local", path: archive } } : { direction: "push", jail: false, dst: { kind: "remote", remote, path: archive } }),
                    },
                    ssh: 'for last; do :; done; eval "$last"',
                    deps: { transfer: async (params) => {
                        await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                        return makeTransferResult();
                    }, ...deps },
                });
                for (const name of REAL) {
                    await mkdir(join(archive, name, "docs"), { recursive: true });
                }
                for (const name of EMPTIES) {
                    await mkdir(join(archive, name));
                }
                for (const report of left) {
                    await writeTargetReport(fixture.stateDir, report);
                }
                fixture.clock.now = new Date("2026-08-09T18:00:00Z");
                return { fixture, archive };
            }
            const archives: string[] = [];
            /** The snapshots that are there. */
            const names = async (archive: string): Promise<string[]> => (await readdir(archive)).filter((name) => name.endsWith("Z")).sort();
            /** A source that lost its files: the disk is still away. */
            const away: Partial<BackupkitDeps> = {
                transfer: async (params) => {
                    await mkdir(params.spec.dst.path, { recursive: true });
                    return makeTransferResult({ stats: makeStats({ totalFiles: 1 }) });
                },
            };

            afterEach(async () => {
                for (const archive of archives.splice(0)) {
                    await rm(archive, { recursive: true, force: true });
                }
            });

            for (const where of ["local", "remote"] as const) {
                it.each(LEFT)(`a run deletes the empty ones and no other, with %s left (${where})`, async (_what, left) => {
                    const { fixture, archive } = await upgraded(left, where);
                    expect((await fixture.kit.run()).targets).toMatchObject([{ status: "success", lookedUpTo: "2026-08-09T180000Z" }]);
                    expect(await names(archive)).toEqual([...REAL, "2026-08-09T180000Z"]);
                });

                it.each(LEFT)(`a source that is still away is refused, and the date is that of the real one, with %s left (${where})`, async (_what, left) => {
                    const { fixture, archive } = await upgraded(left, where, away);
                    const real = "2026-08-02T00:00:00.000Z";
                    expect((await fixture.kit.run()).targets).toMatchObject([{ status: "failed", reason: "content-collapse", lastSuccessAt: real }]);
                    expect(await names(archive)).toEqual(REAL);
                    expect((await again(fixture).status())[0]).toMatchObject({ lastSnapshot: REAL[1], lastSuccessAt: real, lastResult: "failed" });
                });

                it.each(LEFT)(`prune and restore go by what is in them, with %s left (${where})`, async (_what, left) => {
                    const { log, lines } = captureLogger("warn");
                    const { fixture, archive } = await upgraded(left, where, { logger: log, probeRemote: async () => "3.2.7", execFn: async () => makeExecResult() });
                    const restored = await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") });
                    expect(restored.snapshot).toBe(REAL[1]);
                    expect(lines.join("\n")).toContain(`there is a newer snapshot than ${REAL[1]}`);
                    for (const dryRun of [true, false]) {
                        const [{ plan, errors }] = (await fixture.kit.prune({ dryRun })).targets;
                        expect([plan.prune, plan.keep.map(({ name }) => name), errors]).toEqual([[...EMPTIES].reverse(), [...REAL].reverse(), []]);
                    }
                    expect(await names(archive)).toEqual(REAL);
                });
            }

            it("status and list ask an archive on this disk themselves", async () => {
                for (const [, left] of LEFT) {
                    const { fixture } = await upgraded(left, "local");
                    expect((await fixture.kit.status())[0]).toMatchObject({ lastSnapshot: REAL[1], due: true });
                    expect((await again(fixture, {}, fixture.target).listSnapshots()).map(({ caveat }) => caveat)).toEqual([
                        null, null, ...EMPTIES.map(() => "EMPTY - there are no files in it"),
                    ]);
                }
            });

            it("on this disk one that comes in later is found as well, and the archive wins over an older date in a report", async () => {
                const { fixture, archive } = await upgraded(LEFT[0][1], "local");
                await fixture.kit.run();
                await mkdir(join(archive, "2026-08-02T060000Z"));
                await mkdir(join(archive, "2026-08-10T060000Z"));
                expect((await again(fixture).listSnapshots()).filter(({ caveat }) => caveat !== null).map(({ name }) => name)).toEqual([
                    "2026-08-02T060000Z", "2026-08-10T060000Z",
                ]);
                const carried = { ...old("2026-08-03T000000Z", 1), snapshot: null, status: "failed" as const, lastSuccessAt: "2026-08-01T00:00:00.000Z" };
                const lost = await upgraded([carried, old(EMPTIES[0], 1)], "local");
                expect((await lost.fixture.kit.status())[0].lastSnapshot).toBe(REAL[0]);
            });

            // The daemon had read "last backup: yesterday" at its start, and went on writing it down.
            it("what a daemon took for the last backup at its start is corrected", async () => {
                const { fixture } = await upgraded(LEFT[1][1], "remote", away);
                expect((await fixture.kit.status())[0].lastSnapshot).toBe("2026-08-09T000000Z");
                expect((await fixture.kit.run({ force: true })).targets[0].lastSuccessAt).toBe("2026-08-02T00:00:00.000Z");
                const [saved] = (await reports(fixture)).slice(-1);
                expect(saved).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-02T00:00:00.000Z" });
            });

            // `lookedUpTo` was about the server that this target had been moved to.
            it("what was looked at in another archive says nothing about this one", async () => {
                const elsewhere = { ...old("2026-08-08T120000Z", 3), lookedUpTo: "2026-08-08T120000Z", archive: "other:/srv/backups" };
                const { fixture, archive } = await upgraded([elsewhere], "remote", { probeRemote: async () => "3.2.7", execFn: async () => makeExecResult() });
                expect((await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).snapshot).toBe(REAL[1]);
                expect((await fixture.kit.prune({ force: true })).targets[0].plan.prune).toEqual([...EMPTIES].reverse());
                expect(await names(archive)).toEqual(REAL);
                const here = await upgraded([{ ...elsewhere, archive: "srv:/nowhere" }], "remote");
                const asked = vi.spyOn(RemoteSnapshotStore.prototype, "isEmpty");
                await writeTargetReport(here.fixture.stateDir, { ...elsewhere, archive: `srv:${here.archive}` });
                await again(here.fixture, {}, here.fixture.target).prune({ dryRun: true });
                expect(asked.mock.calls.map(([name]) => name)).toEqual([EMPTIES[2]]);
                asked.mockRestore();
            });

            it("one that has something in it by now is looked into again", async () => {
                const { log, lines } = captureLogger("warn");
                const { fixture, archive } = await upgraded([], "local", { logger: log });
                await fixture.kit.status();
                await mkdir(join(archive, EMPTIES[1], "docs"));
                expect((await fixture.kit.run({ force: true })).targets[0]).toMatchObject({ status: "success", error: null });
                expect(await names(archive)).toContain(EMPTIES[1]);
                fixture.clock.now = new Date("2026-08-10T18:00:00Z");
                expect((await fixture.kit.run({ force: true })).targets[0]).toMatchObject({ status: "success", error: null });
                expect(lines).toEqual([]);
            });

            it("a date out of the archive does not end a row of failures", async () => {
                const { log, lines } = captureLogger("warn");
                const { fixture } = await upgraded([], "remote", { ...away, logger: log });
                for (const hour of [18, 19, 20]) {
                    fixture.clock.now = new Date(`2026-08-09T${hour}:00:00Z`);
                    await fixture.kit.run({ force: true });
                }
                expect(lines.at(-1)).toContain("3 times in a row");
            });

            it("a server is asked about each snapshot once, also by the next process", async () => {
                const { fixture, archive } = await upgraded([], "remote");
                const asked = vi.spyOn(RemoteSnapshotStore.prototype, "isEmpty");
                try {
                    await fixture.kit.run();
                    // Each one once, and an empty one again right before it is deleted.
                    expect(asked.mock.calls.map(([name]) => name).sort()).toEqual([...REAL, ...EMPTIES, ...EMPTIES].sort());
                    asked.mockClear();
                    fixture.clock.now = new Date("2026-08-11T18:00:00Z");
                    await again(fixture, {}, { ...fixture.target }).run();
                    expect(asked).not.toHaveBeenCalled();
                    expect(await names(archive)).toHaveLength(3);
                } finally {
                    asked.mockRestore();
                }
            });
        });

        it("prune --force never leaves only a snapshot without a source, and names no other backup as such", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } } });
            await fixture.kit.run({ force: true });
            const [good] = await readTargetReports(fixture.stateDir, "web", captureLogger().log);
            const ahead = good.snapshot as string;
            const BEFORE = "2020-01-01T000000Z";
            await mkdir(join(fixture.destination, BEFORE));
            await writeTargetReport(fixture.stateDir, {
                ...good, ...SOURCELESS[0][1], runId: `${BEFORE}_web`, snapshot: BEFORE, status: "warning",
                startedAt: "2020-01-01T00:00:00.000Z", finishedAt: "2020-01-01T00:00:01.000Z",
            });
            // The clock was ahead when the only real backup was made.
            fixture.clock.now = new Date("2020-01-02T00:00:00Z");
            for (const dryRun of [true, false]) {
                const [{ plan, errors }] = (await fixture.kit.prune({ dryRun, force: true })).targets;
                expect(errors).toEqual([expect.stringContaining(`every good snapshot is dated in the future (${ahead})`)]);
                expect(plan.prune).toEqual([]);
                expect(plan.keep).toEqual(dryRun ? [{ name: ahead, reasons: ["future-dated"] }, { name: BEFORE, reasons: ["no other backup"] }] : []);
            }
            expect(await readdir(fixture.destination)).toEqual([BEFORE, ahead]);
            // Alone, they all stay too.
            await rm(join(fixture.destination, ahead), { recursive: true });
            expect((await fixture.kit.prune({ force: true })).targets[0]).toMatchObject({
                errors: [], plan: { keep: [{ name: BEFORE, reasons: ["no other backup"] }], prune: [] },
            });
        });

        // Every later run said "2 older snapshots appeared" and pruned nothing,
        // and the `prune --force` it advised set the same mark again.
        it("prune does not count from a snapshot dated in the future that it keeps", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            const AHEAD = "2026-09-13T120000Z";
            await fixture.kit.run({ force: true });
            await mkdir(join(fixture.destination, AHEAD, "docs"), { recursive: true });
            await writeTargetReport(fixture.stateDir, makeReport({
                ...SOURCELESS[0][1], runId: `${AHEAD}_web`, snapshot: AHEAD, status: "warning",
                startedAt: "2026-09-13T12:00:00.000Z", finishedAt: "2026-09-13T12:00:01.000Z",
            }));
            await again(fixture).prune({ force: true });
            for (const day of ["11", "12", "13"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                expect((await again(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "success", error: null, historyInsertion: null });
            }
            expect((await readdir(fixture.destination)).sort()).toEqual(["2026-08-12T120000Z", "2026-08-13T120000Z", AHEAD]);
        });

        // When its day came, that window "had its backup".
        it("prune forgets the run of a snapshot dated in the future with the snapshot", async () => {
            const fixture = await kit();
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-09-13T12:00:00Z");
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            expect((await again(fixture).prune({ force: true })).targets[0].plan.prune).toEqual(["2026-09-13T120000Z"]);
            expect((await reports(fixture)).map(({ snapshot }) => snapshot)).toEqual(["2026-08-10T120000Z"]);
        });

        it.skipIf(process.getuid?.() === 0)("a prune whose history cannot be written says so, and reports what it deleted", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ target: { retention: { keepLast: 1 } }, deps: { logger: log } });
            await fixture.kit.run({ force: true });
            await mkdir(join(fixture.destination, "2026-08-01T000000Z", "docs"), { recursive: true });
            await chmod(join(fixture.stateDir, "runs", "web"), 0o500);
            expect((await fixture.kit.prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [], plan: { prune: ["2026-08-01T000000Z"] } });
            expect(lines).toEqual([expect.stringContaining("could not correct the run history, so `backupkit status` can be out of date")]);
        });

        it("a mirror that somebody emptied on purpose, with --force, is no failure", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            const [good] = await readTargetReports(fixture.stateDir, "web", captureLogger().log);
            const forced = { ...good, ...SOURCELESS[1][1], snapshot: null, runId: `${EMPTY}_web`, status: "warning" as const };
            await writeTargetReport(fixture.stateDir, { ...forced, startedAt: "2026-08-11T12:00:00.000Z", finishedAt: "2026-08-11T12:00:01.000Z" });
            expect((await readTargetReports(fixture.stateDir, "web", captureLogger().log))[0]).toMatchObject({ snapshot: null, status: "warning" });
        });

        it("a source that really is empty stays a backup", async () => {
            const fixture = await kit({
                deps: {
                    transfer: async (params) => {
                        await goodTransfer(params);
                        return makeTransferResult({ stats: makeStats({ totalFiles: 1 }) });
                    },
                },
            });
            const [{ snapshot }] = (await fixture.kit.run()).targets;
            expect((await again(fixture).status())[0]).toMatchObject({ lastSnapshot: snapshot, due: false });
            expect((await again(fixture).listSnapshots())[0].caveat).toBe("EMPTY - there are no files in it");
        });

        it("a report without a list of skipped files is read as one with none", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            const dir = join(fixture.stateDir, "runs", "web");
            const [name] = await readdir(dir);
            const { skippedFiles: _gone, ...rest } = JSON.parse(await readFile(join(dir, name), "utf8")) as TargetRunReport;
            await writeFile(join(dir, name), JSON.stringify(rest));
            expect((await again(fixture).listSnapshots())[0].caveat).toBeNull();
        });

        // `run` said "already backed up" and `status` NOT BACKED UP, advising that
        // `run`, until the next window: a month, on a monthly schedule.
        it("made by another host, with no failure before it: status and run agree, and the log names it", async () => {
            const fixture = await kit();
            fixture.clock.now = new Date("2026-08-09T12:00:00Z");
            await fixture.kit.run();
            await mkdir(join(fixture.destination, "2026-08-10T120000Z", "docs"), { recursive: true });
            fixture.clock.now = new Date("2026-08-10T19:00:00Z");
            const { log, lines } = captureLogger("info");
            await again(fixture, { logger: log }).run({ dryRun: true });
            expect(await reports(fixture)).toHaveLength(1);
            const moved = again(fixture, { logger: log });
            expect((await moved.run()).targets).toMatchObject([{ status: "skipped", reason: "window" }]);
            expect((await moved.run()).targets).toEqual([]);
            expect((await moved.status())[0]).toMatchObject({
                lastSnapshot: "2026-08-10T120000Z",
                lastSuccessAt: "2026-08-10T12:00:00.000Z",
                overdue: false,
                nextDueAt: "2026-08-11T00:00:00.000Z",
            });
            // The dry run found it as well.
            const said = expect.stringContaining("already in the archive - snapshot 2026-08-10T120000Z");
            expect(lines).toEqual([said, said]);
            // Once: the next process finds it on record.
            await again(fixture, { logger: log }).run();
            expect([lines.length, (await reports(fixture)).length]).toEqual([2, 2]);
        });

        // Each hourly `run` of an evening with the server off counted as a failure,
        // and the backup of the next day then waited for them.
        it.each([
            { name: "cannot be listed", away: (archive: string) => chmod(archive, 0o000) },
            { name: "is an empty mount point", away: async (archive: string) => (await rename(archive, `${archive}.away`), mkdir(archive)) },
            { name: "is gone", away: (archive: string) => rename(archive, `${archive}.away`) },
        ])("nothing is due and the archive $name: nothing failed", async ({ away }) => {
            const fixture = await kit();
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-10T20:00:00Z");
            await away(fixture.destination);
            expect((await again(fixture).run()).targets).toEqual([]);
            expect(await reports(fixture)).toHaveLength(1);
            // The next day it is due, and that is a failure.
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await again(fixture).run()).targets).toMatchObject([{ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" }]);
            await chmod(fixture.destination, 0o700).catch(() => undefined);
        });

        // The daemon had failed, the owner ran the advised `run --force`, and the
        // daemon repeated NOT BACKED UP with yesterday's date all the same.
        it("made by hand next to a running scheduler: that stops saying NOT BACKED UP", async () => {
            const { log, lines } = captureLogger("warn");
            let up = true;
            let probes = 0;
            const fixture = await kit({
                deps: {
                    logger: log,
                    tickMs: 5,
                    transfer: badTransfer,
                    probeRemote: async () => "3.2.7",
                    reach: async () => {
                        probes += 1;
                        return up ? { ok: true, failure: null, detail: "" } : { ok: false, failure: "unreachable", detail: "no answer" };
                    },
                },
                target: {
                    src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/data" },
                },
            });
            const local = { src: fixture.target.dst };
            const loop = fixture.kit.start();
            await vi.waitFor(async () => expect(await reports(fixture)).toHaveLength(1), 30_000);
            up = false;
            fixture.clock.now = new Date("2026-08-10T12:05:00Z");
            expect((await again(fixture, {}, local).run({ force: true })).targets[0].status).toBe("success");
            const before = lines.length;
            // The outage is seen, and then has lasted longer than a blip.
            fixture.clock.now = new Date("2026-08-10T19:00:00Z");
            await vi.waitFor(() => expect(probes).toBeGreaterThan(1), 30_000);
            const seen = probes;
            fixture.clock.now = new Date("2026-08-10T19:06:00Z");
            await vi.waitFor(() => expect(probes).toBeGreaterThan(seen), 30_000);
            await new Promise((resolve) => setTimeout(resolve, 50));
            await fixture.kit.stop();
            await loop;
            expect(lines.slice(before)).toEqual([]);
        });

        // `start --force`: the FAILED row, then the same again as "Error: NOT
        // BACKED UP", without the reason.
        it.each([
            { quietFailures: true, repeated: 0 },
            { quietFailures: false, repeated: 1 },
        ])("a failure its caller already printed is not repeated by the first tick (quiet: $quietFailures)", async ({ quietFailures, repeated }) => {
            const { log, lines } = captureLogger("error");
            const fixture = await kit({ deps: { logger: log, tickMs: 5, transfer: badTransfer } });
            await fixture.kit.run({ force: true, quietFailures });
            const before = lines.length;
            const loop = fixture.kit.start();
            await new Promise((resolve) => setTimeout(resolve, 60));
            await fixture.kit.stop();
            await loop;
            expect(lines.slice(before)).toHaveLength(repeated);
            // And when it does speak, it says why.
            for (const line of lines.slice(before)) {
                expect(line).toContain("key refused");
            }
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

    describe("what a run is compared with", () => {
        /** The snapshots in an archive. */
        const names = async (archive: string): Promise<string[]> => (await readdir(archive)).filter((name) => name.endsWith("Z")).sort();
        /** Put a snapshot with something in it into an archive, without a run. */
        const plant = (archive: string, name: string): Promise<unknown> => mkdir(join(archive, name, "docs"), { recursive: true });
        /** Set the clock to `day` of August, at `time`. */
        const at = (fixture: KitFixture, day: number, time = "12:00:00"): void => {
            fixture.clock.now = new Date(`2026-08-${String(day).padStart(2, "0")}T${time}Z`);
        };
        /** Fifty-one runs that fail, on that day: more than there are reports kept. */
        async function outage(fixture: KitFixture, day: number): Promise<void> {
            const failing = again(fixture, { transfer: badTransfer });
            for (let minute = 0; minute <= REPORTS_KEPT; minute += 1) {
                at(fixture, day, `13:${String(minute).padStart(2, "0")}:00`);
                expect((await failing.run({ force: true })).targets[0].status).toBe("failed");
            }
            expect((await reports(fixture)).every(({ status }) => status === "failed")).toBe(true);
        }

        // The next good run deleted 6 of 10 real snapshots, and kept 5 planted ones.
        it.each(["before", "after"])("snapshots that appear %s an outage of fifty runs are found when it is over", async (when) => {
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            for (const day of [10, 11]) {
                at(fixture, day);
                await fixture.kit.run({ force: true });
            }
            const real = await names(fixture.destination);
            const planted = real.map((name) => name.replace("120000", "120001"));
            const add = (): Promise<unknown> => Promise.all([planted[0], "2026-08-09T120001Z"].map((name) => plant(fixture.destination, name)));
            if (when === "before") {
                await add();
                at(fixture, 12);
                expect((await fixture.kit.run({ force: true })).targets[0].historyInsertion).toMatchObject({ previousCount: 2, count: 4 });
            }
            await outage(fixture, 13);
            if (when === "after") {
                await add();
            }
            expect((await again(fixture).prune()).targets[0].errors).toEqual([expect.stringContaining("2 snapshot(s) appeared at or below 2026-08-11T120000Z")]);
            for (const [index, day] of [14, 15].entries()) {
                at(fixture, day);
                // Those of the runs since are known to be its own.
                const previousCount = (when === "before" ? 3 : 2) + index;
                expect((await again(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", historyInsertion: { previousCount, count: previousCount + 2 } });
            }
            expect(await names(fixture.destination)).toEqual(expect.arrayContaining(real));
            // And it can be accepted during such an outage as well.
            await outage(fixture, 16);
            expect((await again(fixture).prune({ force: true })).targets[0].errors).toEqual([]);
            at(fixture, 17);
            expect((await again(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "success", historyInsertion: null });
        });

        // Every swap was "the source may have planted them", and nothing was pruned.
        it("two disks that take turns at one destination are each compared with themselves", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 3 } } });
            const [mounted, away] = [fixture.destination, `${fixture.destination}-away`];
            await mkdir(away, { mode: 0o700 });
            const swap = async (): Promise<void> => {
                await rename(mounted, `${mounted}-swap`);
                await rename(away, mounted);
                await rename(`${mounted}-swap`, away);
            };
            for (let day = 1; day <= 12; day += 1) {
                if ([4, 5, 9].includes(day)) {
                    await swap();
                }
                at(fixture, day);
                // --force by name: the second disk is empty the first time.
                expect((await fixture.kit.run({ force: true, targets: ["web"] })).targets[0]).toMatchObject({ status: "success", historyInsertion: null });
            }
            /** The snapshots of these days. */
            const of = (...days: string[]): string[] => days.map((day) => `2026-08-${day}T120000Z`);
            expect([await names(mounted), await names(away)]).toEqual([of("10", "11", "12"), of("06", "07", "08")]);
            // Foreign ones are still found on either, and accepting them on one says nothing about the other.
            await swap();
            await plant(mounted, "2026-08-06T000000Z");
            expect((await again(fixture).prune()).targets[0].errors).toEqual([expect.stringContaining("1 snapshot(s) appeared at or below 2026-08-08T120000Z")]);
            expect((await again(fixture).prune({ force: true })).targets[0]).toMatchObject({ errors: [], plan: { prune: ["2026-08-06T000000Z"] } });
            await swap();
            await plant(mounted, "2026-08-12T000000Z");
            expect((await again(fixture).prune()).targets[0].errors).toEqual([expect.stringContaining("1 snapshot(s) appeared at or below 2026-08-12T120000Z")]);
        });

        describe("after a source has shrunk", () => {
            let files = 101;
            /** Another process, whose source has `files` files. */
            const engine = (fixture: KitFixture, deps: Partial<BackupkitDeps> = {}, over: Partial<ResolvedTarget> = {}): Backupkit =>
                again(fixture, {
                    transfer: async (params) => {
                        await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                        return makeTransferResult({ stats: makeStats({ totalFiles: files }) });
                    },
                    ...deps,
                }, over);
            /** A target with five snapshots of 101 files and one of 21, and keepLast 2 that was off for the last. */
            async function shrunk(): Promise<KitFixture> {
                const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                files = 101;
                for (const day of [1, 2, 3]) {
                    at(fixture, day);
                    await engine(fixture).run({ force: true });
                }
                files = 21;
                at(fixture, 4);
                expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", contentCollapse: { previousFiles: 101, files: 21 } });
                expect(await names(fixture.destination)).toHaveLength(3);
                return fixture;
            }
            /** The outcome of the next run, on the 5th. */
            async function next(fixture: KitFixture): Promise<{ status: string; left: number }> {
                at(fixture, 5);
                const { status } = (await engine(fixture).run({ force: true })).targets[0];
                return { status, left: (await names(fixture.destination)).length };
            }

            // Fifty reports are kept. After the 50th shrunken run there was nothing
            // left to compare with, and the good snapshots were deleted.
            it("it stays off for as many runs as it takes, until a person has looked", async () => {
                const fixture = await shrunk();
                for (let run = 1; run <= 55; run += 1) {
                    fixture.clock.now = new Date(Date.UTC(2026, 7, 5, run));
                    const [report] = (await engine(fixture).run({ force: true })).targets;
                    expect([report.status, report.contentCollapse]).toEqual(["warning", { previousFiles: 101, previousFolders: 0, files: 21, since: "2026-08-04T120000Z" }]);
                }
                expect((await names(fixture.destination)).slice(0, 2)).toEqual(["2026-08-02T120000Z", "2026-08-03T120000Z"]);
                expect((await engine(fixture).status())[0].lastWarning).toContain("no old ones are deleted");
                // Of 56 snapshots with 21 files the reports know 50, and the one without a mark was the one to pick.
                const caveats = (await engine(fixture).listSnapshots()).map(({ caveat }) => caveat);
                expect(caveats.slice(0, 2)).toEqual([null, null]);
                expect(caveats.slice(2, 8)).toEqual(Array(6).fill("possibly NOT complete - it has far fewer files than an earlier one, which had 101"));
                expect(new Set(caveats.slice(8))).toEqual(new Set(["possibly NOT complete - it has 21 files, an earlier one had 101"]));
                await engine(fixture).prune({ force: true });
                expect((await engine(fixture).status())[0].lastWarning).toBeNull();
                expect((await engine(fixture).listSnapshots()).map(({ caveat }) => caveat)).toEqual([null, null]);
                fixture.clock.now = new Date("2026-08-09T12:00:00Z");
                expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "success", contentCollapse: null });
            });

            // It deleted the last snapshots that had everything, and then said what it had accepted.
            it("a prune without --force deletes nothing, and says why, also in a dry run", async () => {
                const fixture = await shrunk();
                const before = await names(fixture.destination);
                for (const dryRun of [true, false]) {
                    const [{ errors, executed, plan }] = (await engine(fixture).prune({ dryRun })).targets;
                    expect([executed, plan.prune]).toEqual([false, dryRun ? ["2026-08-02T120000Z"] : []]);
                    expect(errors).toEqual([
                        "the last backup has 21 files where an earlier one had 101, so pruning now may delete the last snapshots that have everything. Look at " +
                            "the source first: a folder or a disk may be missing there. Only if it really is that much smaller, or you added to \"exclude\", prune and accept it with `backupkit prune web --force`.",
                    ]);
                }
                expect(await names(fixture.destination)).toEqual(before);
                expect((await next(fixture)).status).toBe("warning");
            });

            // "prune" spoke of "the last backup", and `status` of nothing.
            it("status says it after somebody has deleted the small one as well", async () => {
                const fixture = await shrunk();
                await rm(join(fixture.destination, "2026-08-04T120000Z"), { recursive: true });
                expect((await engine(fixture).status())[0]).toMatchObject({ lastSuccessAt: "2026-08-03T12:00:00.000Z", lastWarning: expect.stringContaining("no old ones are deleted until you accept that") });
                expect((await engine(fixture).prune()).targets[0]).toMatchObject({ executed: false });
                await engine(fixture).prune({ force: true });
                expect((await engine(fixture).status())[0].lastWarning).toBeNull();
            });

            // `start` keeps what it knows in memory, and said for a day what had been accepted in another terminal.
            it("a running start says what the problem is, and nothing any more once another process has accepted it", async () => {
                const fixture = await shrunk();
                const path = join(fixture.root, "other");
                await mkdir(path, { mode: 0o700 });
                const other: ResolvedTarget = { ...fixture.target, name: "other", destination: path, dst: { kind: "local", path }, schedule: { ...fixture.target.schedule, interval: "hour" } };
                const { log, lines } = captureLogger("info");
                const daemon = again(fixture, { logger: log, tickMs: 5 }, { schedule: { ...fixture.target.schedule, interval: "day" } }, [other]);
                const verdicts = (): string[] => lines.filter((line) => line.includes("both targets are backed up"));
                const loop = daemon.start();
                await vi.waitFor(() => expect(verdicts()).toHaveLength(1), 30_000);
                expect(verdicts()[0]).toMatch(/ WARN .* look at web: this snapshot has 21 files where an earlier one had 101 .* or added to "exclude" since/);
                await engine(fixture).prune({ force: true });
                fixture.clock.now = new Date(fixture.clock.now.getTime() + 3_600_000);
                await vi.waitFor(() => expect(verdicts()).toHaveLength(2), 30_000);
                await daemon.stop();
                await loop;
                expect(verdicts()[1]).toMatch(/ INFO both targets are backed up - next backup in /);
            });

            // The disk is full, which nothing is deleted from any more, and that is all the reports say.
            it("nor after fifty runs that failed since", async () => {
                const fixture = await shrunk();
                for (let run = 0; run < 52; run += 1) {
                    fixture.clock.now = new Date(Date.UTC(2026, 7, 5, run));
                    await engine(fixture, { transfer: badTransfer }).run({ force: true });
                }
                expect((await reports(fixture)).every((report) => report.status === "failed")).toBe(true);
                // `status` had nothing but the failure to say, and `restore latest` put back the 21 files without a word.
                expect((await engine(fixture).status())[0]).toMatchObject({ lastError: expect.any(String), lastWarning: expect.stringContaining("21 files where an earlier one had 101") });
                expect((await engine(fixture).listSnapshots()).map(({ caveat }) => caveat?.slice(0, 21) ?? null)).toEqual([null, null, "possibly NOT complete"]);
                expect((await engine(fixture).prune()).targets[0]).toMatchObject({ executed: false, errors: [expect.stringContaining("21 files where an earlier one had 101")] });
                expect((await engine(fixture).prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                fixture.clock.now = new Date("2026-08-09T12:00:00Z");
                expect((await engine(fixture).run({ force: true })).targets[0].status).toBe("success");
                expect((await engine(fixture).status())[0].lastWarning).toBeNull();
            });

            // An archive that only grows is what somebody moves to a bigger disk. The first run there knew of no shrink, and deleted
            // every snapshot that had everything, under "Success".
            describe("and the archive is moved to another `destination`", () => {
                const remote = { probeRemote: async () => "3.2.7", loadKeysFn: async () => ({ sock: null, failures: new Map() }) };

                /** The archive of `fixture` copied to another place, on this machine or on a server, and the engine for it there. */
                async function moved(fixture: KitFixture, where: string) {
                    const path = join(fixture.root, "bigger");
                    await cp(fixture.destination, path, { recursive: true, preserveTimestamps: true });
                    await chmod(path, 0o700);
                    const local: Partial<ResolvedTarget> = { destination: path, dst: { kind: "local", path } };
                    const server = where === "server" ? await makeRemote(fixture.root) : null;
                    const over = server === null ? local : { ...local, dst: { kind: "remote" as const, remote: server, path }, direction: "push" as const, jail: false as const };
                    return { path, there: (deps: Partial<BackupkitDeps> = {}) => engine(fixture, { ...remote, ...deps }, over) };
                }
                /** The one of `shrunk`, with a server that runs what it is sent. */
                async function start(): Promise<KitFixture> {
                    const fixture = await shrunk();
                    await writeFile(join(fixture.root, "ssh"), '#!/bin/sh\nfor last; do :; done; eval "$last"\n', { mode: 0o755 });
                    return fixture;
                }
                const says = expect.stringContaining("21 files where an earlier one had 101") as string;

                it.each(["disk", "server"])("no full one is deleted there until somebody accepts it (%s)", async (where) => {
                    const fixture = await start();
                    const { path, there } = await moved(fixture, where);
                    const before = await names(path);
                    expect((await there().prune()).targets[0]).toMatchObject({ executed: false, errors: [says] });
                    expect((await there().listSnapshots()).map(({ caveat }) => caveat?.slice(0, 21) ?? null)).toEqual([null, null, "possibly NOT complete"]);
                    at(fixture, 5);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "warning", error: says });
                    // By its own reports from here on.
                    at(fixture, 6);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "warning", error: says });
                    expect((await names(path)).slice(0, before.length)).toEqual(before);
                    expect((await there().prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                    at(fixture, 7);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "success", error: null });
                    expect(await names(path)).toHaveLength(2);
                });

                // The copy to the bigger disk was not ready, and one run came in between: then every full one was deleted, as "Success".
                it.each(["disk", "server"])("also when a run came before the archive was there (%s)", async (where) => {
                    const fixture = await start();
                    const { path, there } = await moved(fixture, where);
                    // Or, on a server, the key was not in its place.
                    const [away, back] = where === "disk" ? [path, `${path}-copying`] : [join(fixture.root, "ssh"), join(fixture.root, "ssh-off")];
                    await rename(away, back);
                    at(fixture, 5);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "failed" });
                    await rename(back, away);
                    at(fixture, 6);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "warning", error: says });
                    expect((await there().prune()).targets[0]).toMatchObject({ executed: false, errors: [says] });
                    expect(await names(path)).toHaveLength(4);
                    expect((await there().prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                    expect(await names(path)).toHaveLength(2);
                });

                // Its own reports of the time before knew none of the snapshots any more, and said that 21 files were enough.
                it("and back again, after all that was there before is gone", async () => {
                    const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                    files = 30;
                    for (const day of [1, 2]) {
                        at(fixture, day);
                        await engine(fixture).run({ force: true });
                    }
                    const { path, there } = await moved(fixture, "disk");
                    files = 101;
                    for (const day of [3, 4, 5]) {
                        at(fixture, day);
                        await there().run({ force: true });
                    }
                    files = 21;
                    at(fixture, 6);
                    expect((await there().run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: says });
                    await rm(fixture.destination, { recursive: true });
                    await rename(path, fixture.destination);
                    at(fixture, 7);
                    expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: says });
                    expect(await names(fixture.destination)).toHaveLength(4);
                });

                // Every old report here knew one of them, and those of the other place did not count then: "Success", and the full ones went.
                describe("and back again, where the first ones still are", () => {
                    /** Thirty files here, then a hundred there and a shrink, or a snapshot of something else; and all of it back here. */
                    async function returned(what: "shrink" | "foreign"): Promise<KitFixture> {
                        const fixture = await kit({ target: { retention: { keepLast: 5 } } });
                        files = 30;
                        for (const day of [1, 2]) {
                            at(fixture, day);
                            await engine(fixture).run({ force: true });
                        }
                        const { path, there } = await moved(fixture, "disk");
                        files = what === "shrink" ? 101 : 30;
                        for (const day of [3, 4]) {
                            at(fixture, day);
                            expect((await there().run({ force: true })).targets[0].status).toBe("success");
                        }
                        if (what === "shrink") {
                            files = 21;
                        } else {
                            await plant(path, "2026-08-02T000000Z");
                        }
                        at(fixture, 5);
                        expect((await there().run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: what === "shrink" ? says : appeared });
                        await rm(fixture.destination, { recursive: true });
                        await rename(path, fixture.destination);
                        return fixture;
                    }
                    const appeared = expect.stringContaining("1 older snapshot appeared") as string;
                    const refuses = { shrink: says, foreign: expect.stringContaining("1 snapshot(s) appeared at or below") as string };
                    const warns = { shrink: says, foreign: appeared };

                    it.each(["shrink", "foreign"] as const)("prune refuses before any run here (%s)", async (what) => {
                        const fixture = await returned(what);
                        expect((await engine(fixture).prune()).targets[0]).toMatchObject({ executed: false, errors: [refuses[what]] });
                        const logger = captureLogger("info");
                        expect((await engine(fixture, { logger: logger.log }).prune({ force: true })).targets[0]).toMatchObject({ errors: [] });
                        // The reports of this place have nothing to accept: that is no reason to say nothing.
                        expect(logger.lines.some((line) => line.includes("the smaller source is accepted: later backups are compared with its 21 files"))).toBe(what === "shrink");
                    });

                    it.each(["shrink", "foreign"] as const)("the next runs warn, and delete nothing (%s)", async (what) => {
                        const fixture = await returned(what);
                        const before = await names(fixture.destination);
                        for (const day of [6, 7, 8]) {
                            at(fixture, day);
                            const [report] = (await engine(fixture).run()).targets;
                            expect(report).toMatchObject({ status: "warning", error: warns[what] });
                            // What this run has written down of itself meanwhile is no run here: the shrink began at the other place.
                            expect(report.contentCollapse?.since).toBe(what === "shrink" ? "2026-08-05T120000Z" : undefined);
                        }
                        expect((await names(fixture.destination)).slice(0, before.length)).toEqual(before);
                        expect((await engine(fixture).prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                        at(fixture, 9);
                        expect((await engine(fixture).run()).targets[0]).toMatchObject({ status: "success", error: null });
                    });

                    // It has the backup of this window, or it never got to look.
                    it.each([
                        ["shrink", "looked"],
                        ["foreign", "looked"],
                        ["shrink", "failed"],
                        ["foreign", "failed"],
                        ["shrink", "was killed"],
                        ["foreign", "was killed"],
                    ] as const)("nor is it forgotten after a run here that only %s... %s", async (what, how) => {
                        const fixture = await returned(what);
                        at(fixture, 5, "18:00:00");
                        if (how === "looked") {
                            const [report] = (await engine(fixture).run()).targets;
                            expect(report).toMatchObject({ status: "skipped", reason: "window" });
                            // With the folder that it has looked into.
                            expect(report.folders?.[0]).toBe((await engine(fixture)["folderOf"](fixture.target))?.id);
                        } else if (how === "failed") {
                            expect((await engine(fixture, { transfer: badTransfer }).run({ force: true })).targets[0].status).toBe("failed");
                        } else {
                            // Right after its snapshot had got its name: this is what it leaves.
                            expect((await engine(fixture).run({ force: true })).targets[0].status).toBe("warning");
                            const dir = join(fixture.stateDir, "runs", "web");
                            const last = join(dir, (await readdir(dir)).sort().at(-1) as string);
                            const done = JSON.parse(await readFile(last, "utf8")) as TargetRunReport;
                            const { previousNewest: newest, previousCount: count } = done.historyInsertion ?? {};
                            const knew = done.contentCollapse ? { baselineFiles: 101, openCollapse: done.contentCollapse } : { baselineFiles: 30, historyMark: { newest, count } };
                            const killed = { ...done, status: "aborted", reason: "unfinished", maybeSaved: true, contentCollapse: null, historyInsertion: null, completeCount: null, ...knew };
                            await writeFile(last, JSON.stringify(killed), { mode: 0o600 });
                        }
                        // After a run that was killed it said nothing until the next one.
                        expect((await engine(fixture).status())[0]).toMatchObject({ lastWarning: warns[what] });
                        expect((await engine(fixture).prune()).targets[0]).toMatchObject({ executed: false, errors: [refuses[what]] });
                        expect((await engine(fixture).prune({ force: true })).targets[0]).toMatchObject({ errors: [] });
                        expect((await engine(fixture).prune()).targets[0]).toMatchObject({ errors: [] });
                        expect((await engine(fixture).status())[0]).toMatchObject({ lastWarning: null });
                    });
                });

                // Its runs had counted more by then than there is in the copy, so the ones that somebody had put there were not too many any more,
                // took the places of the real ones, and those were deleted, under "Success".
                describe("a copy that is older than the last runs, with snapshots of something else in it", () => {
                    /** The archive of four days with two planted ones, copied; and three more days at the old place. */
                    async function late(): Promise<{ fixture: KitFixture; there: (deps?: BackupkitDeps) => Backupkit; path: string }> {
                        const fixture = await kit({ target: { retention: { keepLast: 4 } } });
                        files = 21;
                        for (const day of [1, 2, 3]) {
                            at(fixture, day);
                            await engine(fixture).run({ force: true });
                        }
                        await plant(fixture.destination, "2026-07-30T000000Z");
                        await plant(fixture.destination, "2026-07-31T000000Z");
                        at(fixture, 4);
                        expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: two });
                        const { path, there } = await moved(fixture, "disk");
                        for (const day of [5, 6, 7]) {
                            at(fixture, day);
                            expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: two });
                        }
                        at(fixture, 8);
                        return { fixture, there, path };
                    }
                    const two = expect.stringContaining("2 older snapshots appeared") as string;

                    it.each(["run", "prune"])("%s: another disk", async (first) => {
                        const { there, path } = await late();
                        const before = await names(path);
                        expect((await there().prune({ dryRun: true })).targets[0].errors).toHaveLength(1);
                        if (first === "prune") {
                            expect((await there().prune()).targets[0]).toMatchObject({ executed: false });
                        }
                        expect((await there().run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: two });
                        expect(await names(path)).toEqual([...before, "2026-08-08T120000Z"]);
                    });

                    it("and put back in the same place", async () => {
                        const { fixture, path } = await late();
                        const before = await names(path);
                        await rm(fixture.destination, { recursive: true });
                        await rename(path, fixture.destination);
                        expect((await engine(fixture).prune()).targets[0]).toMatchObject({ executed: false });
                        expect((await engine(fixture).run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: two });
                        expect(await names(fixture.destination)).toEqual([...before, "2026-08-08T120000Z"]);
                    });
                });

                // Then only the date of its last backup is left of the runs there, and an older snapshot is one that the first place knows.
                it("and is not judged by the first place again after fifty failures there", async () => {
                    const fixture = await kit({ target: { retention: { keepLast: 9 } } });
                    files = 101;
                    for (const day of [1, 2]) {
                        at(fixture, day);
                        await engine(fixture).run({ force: true });
                    }
                    const { there } = await moved(fixture, "disk");
                    files = 21;
                    at(fixture, 3);
                    expect((await there().run({ force: true })).targets[0]).toMatchObject({ status: "warning", error: says });
                    expect((await there().prune({ force: true })).targets[0].errors).toEqual([]);
                    for (let run = 0; run < 51; run += 1) {
                        fixture.clock.now = new Date(Date.UTC(2026, 7, 4, 0, run));
                        await there({ transfer: badTransfer }).run({ force: true });
                    }
                    at(fixture, 5);
                    expect((await there().run({ force: true })).targets[0]).toMatchObject({ status: "success", error: null });
                });

                // It had compared them, so they are known to be of this target: `prune` left all of them alone.
                it("and is known there after a first run that could not list it any more", async () => {
                    const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                    files = 21;
                    for (const day of [1, 2]) {
                        at(fixture, day);
                        await engine(fixture).run({ force: true });
                    }
                    const { there } = await moved(fixture, "disk");
                    at(fixture, 3);
                    const all = LocalSnapshotStore.prototype.listComplete;
                    const list = vi.spyOn(LocalSnapshotStore.prototype, "listComplete").mockImplementation(async function (this: LocalSnapshotStore) {
                        const found = await all.call(this);
                        return found.includes("2026-08-03T120000Z") ? Promise.reject(new Error("EIO")) : found;
                    });
                    const [report] = (await there().run({ force: true })).targets;
                    list.mockRestore();
                    expect(report).toMatchObject({ status: "warning", completeCount: null, error: expect.stringContaining("could not list the snapshots after saving") });
                    expect((await there().prune({ dryRun: true })).targets[0].plan.prune).toEqual(["2026-08-01T120000Z"]);
                });

                // "7 older snapshots appeared", and `--force` accepted those, and deleted every full one of them.
                it("prune says so as well when the snapshots came after the first run there", async () => {
                    const fixture = await start();
                    const path = join(fixture.root, "new");
                    await mkdir(path, { mode: 0o700 });
                    const there = engine(fixture, {}, { destination: path, dst: { kind: "local", path } });
                    at(fixture, 5);
                    expect((await there.run()).targets[0]).toMatchObject({ status: "success" });
                    expect((await there.prune({ dryRun: true })).targets[0]).toMatchObject({ errors: [] });
                    await cp(fixture.destination, path, { recursive: true, preserveTimestamps: true });
                    await chmod(path, 0o700);
                    expect((await there.prune({ dryRun: true })).targets[0].errors).toEqual([says, expect.stringContaining("3 snapshot(s) appeared at or below")]);
                });

                it.each(["disk", "server"])("the first run there compares with the last one before the move (%s)", async (where) => {
                    const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                    await writeFile(join(fixture.root, "ssh"), '#!/bin/sh\nfor last; do :; done; eval "$last"\n', { mode: 0o755 });
                    files = 101;
                    for (const day of [2, 3, 4]) {
                        at(fixture, day);
                        await engine(fixture).run({ force: true });
                    }
                    const { path, there } = await moved(fixture, where);
                    files = 21;
                    at(fixture, 5);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "warning", contentCollapse: { previousFiles: 101, files: 21 } });
                    expect(await names(path)).toHaveLength(3);
                });

                it.each(["disk", "server"])("it can be accepted before the first run there (%s)", async (where) => {
                    const fixture = await start();
                    const { path, there } = await moved(fixture, where);
                    expect((await there().prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                    at(fixture, 5);
                    expect((await there().run()).targets[0]).toMatchObject({ status: "success", error: null });
                    expect(await names(path)).toHaveLength(2);
                });

                // Another target had written to that copy last. `prune --force` had accepted it, and the run after it asked for that again.
                it.each(["disk", "server"])("what is accepted there is accepted before the first run as well (%s)", async (where) => {
                    const fixture = await start();
                    const { path, there } = await moved(fixture, where);
                    await mkdir(join(path, "2026-08-04T180000Z", "db"), { recursive: true });
                    const other = { estimate: async () => makeStats({ filesTransferred: 10 }) };
                    expect((await there(other).prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                    for (const day of [5, 6]) {
                        at(fixture, day);
                        expect((await there(other).run()).targets[0]).toMatchObject({ status: "success", error: null });
                        expect(await names(path)).toHaveLength(2);
                    }
                    // It says nothing about the place that it came from.
                    await mkdir(join(fixture.destination, "2026-08-04T180000Z", "db"), { recursive: true });
                    at(fixture, 7);
                    expect((await engine(fixture, { ...other }).run()).targets[0]).toMatchObject({ status: "warning", historyInsertion: { strangers: ["2026-08-04T180000Z"] } });
                });

                it("also when every run since has failed, there and here", async () => {
                    const fixture = await start();
                    for (let run = 0; run < 52; run += 1) {
                        fixture.clock.now = new Date(Date.UTC(2026, 7, 5, run));
                        await engine(fixture, { transfer: badTransfer }).run({ force: true });
                    }
                    const { path, there } = await moved(fixture, "disk");
                    // Its own report is long gone.
                    expect((await there().listSnapshots()).at(-1)?.caveat).toContain("possibly NOT complete");
                    fixture.clock.now = new Date("2026-08-08T12:00:00Z");
                    expect((await there({ transfer: badTransfer }).run()).targets[0].status).toBe("failed");
                    expect((await there().prune()).targets[0]).toMatchObject({ executed: false, errors: [says] });
                    fixture.clock.now = new Date("2026-08-09T12:00:00Z");
                    expect((await there().run()).targets[0]).toMatchObject({ status: "warning", error: says });
                    expect(await names(path)).toHaveLength(4);
                });

                // Another source for another archive: there is nothing to compare.
                it("a new archive has nothing to do with it", async () => {
                    const fixture = await start();
                    const path = join(fixture.root, "new");
                    await mkdir(path, { mode: 0o700 });
                    at(fixture, 5);
                    const there = engine(fixture, {}, { destination: path, dst: { kind: "local", path } });
                    expect((await there.run()).targets[0]).toMatchObject({ status: "success", error: null, contentCollapse: null });
                });
            });

            // It had read the reports, and waited for the lock of the run that found the shrink.
            it("nor when that run ends while it waits for the lock", async () => {
                const fixture = await kit({ target: { retention: { keepLast: 3 } } });
                files = 101;
                for (const day of [1, 2, 3]) {
                    at(fixture, day);
                    await engine(fixture).run({ force: true });
                }
                files = 21;
                at(fixture, 4);
                const lock = LocalSnapshotStore.prototype.withLock;
                const waits = vi.spyOn(LocalSnapshotStore.prototype, "withLock").mockImplementationOnce(async function (this: LocalSnapshotStore, body) {
                    // Up to where the run lets go of its lock: what it does after that comes too late.
                    const write = vi.spyOn(Backupkit.prototype as unknown as { persistReport: () => Promise<void> }, "persistReport").mockResolvedValue();
                    await engine(fixture).run({ force: true });
                    write.mockRestore();
                    return lock.call(this, body) as never;
                });
                const { log, lines } = captureLogger("info");
                const [pruned] = (await engine(fixture, { logger: log }).prune()).targets;
                waits.mockRestore();
                expect(pruned).toMatchObject({ executed: false, errors: [expect.stringContaining("21 files where an earlier one had 101")] });
                expect(lines.join("\n")).not.toContain("accepted");
                expect(await names(fixture.destination)).toHaveLength(4);
            });

            it("a prune without --force accepts nothing, whatever a report says by then", async () => {
                const fixture = await shrunk();
                const refusals = vi.spyOn(Backupkit.prototype as unknown as { pruneRefusals: () => string[] }, "pruneRefusals").mockReturnValue([]);
                await engine(fixture).prune();
                refusals.mockRestore();
                expect((await next(fixture)).status).toBe("warning");
            });

            it("a shrink without a count cannot be accepted, and that is said", async () => {
                const fixture = await shrunk();
                const [last] = (await reports(fixture)).slice(-1);
                await writeTargetReport(fixture.stateDir, { ...last, contentCollapse: { previousFiles: 101, files: null } });
                const { log, lines } = captureLogger("info");
                expect((await engine(fixture, { logger: log }).prune({ force: true })).targets[0].errors).toEqual([]);
                expect(lines.filter((line) => line.includes("accepted"))).toEqual([expect.stringContaining("the smaller source is not accepted yet")]);
            });

            // It said to run `backupkit prune`, and went on saying so for 50 runs after it.
            it("a prune with --force accepts it, says so once, and old snapshots are deleted again", async () => {
                const options = { force: true };
                const fixture = await shrunk();
                const { log, lines } = captureLogger("info");
                await engine(fixture, { logger: log }).prune(options);
                expect(lines.filter((line) => line.includes("accepted"))).toEqual([expect.stringContaining("later backups are compared with its 21 files")]);
                expect(await next(fixture)).toEqual({ status: "success", left: 2 });
                lines.length = 0;
                await engine(fixture, { logger: log }).prune(options);
                expect(lines).toEqual([]);
                // From here on it is what a later shrink is measured against.
                files = 3;
                at(fixture, 6);
                expect((await engine(fixture).run({ force: true })).targets[0].contentCollapse).toEqual({ previousFiles: 21, previousFolders: 0, files: 3, since: "2026-08-06T120000Z" });
            });

            it("also when there is nothing to delete, or no retention", async () => {
                const fixture = await shrunk();
                await rm(join(fixture.destination, "2026-08-02T120000Z"), { recursive: true });
                expect((await again(fixture, {}, { retention: null }).prune({ force: true })).targets[0]).toMatchObject({ executed: false, errors: [] });
                expect((await next(fixture)).status).toBe("success");
            });

            it("it is that of this archive, also when a target of the same name was backed up to another one since", async () => {
                const fixture = await shrunk();
                await writeTargetReport(fixture.stateDir, makeReport({
                    runId: "2026-08-04T120030Z_web", archive: "srv:/b", snapshot: "2026-08-04T120030Z",
                    startedAt: "2026-08-04T12:00:30.000Z", finishedAt: "2026-08-04T12:00:31.000Z",
                }));
                await engine(fixture).prune({ force: true });
                expect((await next(fixture)).status).toBe("success");
            });

            it("a dry run accepts nothing", async () => {
                const fixture = await shrunk();
                await engine(fixture).prune({ dryRun: true, force: true });
                expect(await next(fixture)).toEqual({ status: "warning", left: 4 });
            });

            it("a prune that is refused accepts nothing", async () => {
                const fixture = await shrunk();
                await plant(fixture.destination, "2026-08-01T000000Z");
                // Both reasons at once: --force overrules both.
                expect((await engine(fixture).prune()).targets[0].errors).toEqual([expect.stringContaining("21 files"), expect.stringContaining("snapshot(s) appeared")]);
                expect((await next(fixture)).status).toBe("warning");
                expect((await reports(fixture)).at(-1)?.contentCollapse).toEqual({ previousFiles: 101, previousFolders: 0, files: 21, since: "2026-08-04T120000Z" });
            });

            it.skipIf(process.getuid?.() === 0)("a prune that fails accepts nothing", async () => {
                const fixture = await shrunk();
                const remove = vi.spyOn(LocalSnapshotStore.prototype, "remove").mockRejectedValue(new Error("EPERM"));
                try {
                    expect((await engine(fixture).prune({ force: true })).targets[0].errors).toEqual([expect.stringContaining("EPERM")]);
                } finally {
                    remove.mockRestore();
                }
                expect((await next(fixture)).status).toBe("warning");
            });

            it.skipIf(process.getuid?.() === 0)("a prune that cannot write it down does not say that it did", async () => {
                const fixture = await shrunk();
                const { log, lines } = captureLogger("info");
                await chmod(join(fixture.stateDir, "runs", "web"), 0o500);
                await engine(fixture, { logger: log }).prune({ force: true });
                expect(lines.join("\n")).toContain("could not correct the run history");
                expect(lines.join("\n")).not.toContain("accepted");
            });
        });
    });

    describe("a report about another archive", () => {
        /** The same target with its archive (or its copy) in another folder next to it. */
        async function elsewhere(fixture: KitFixture): Promise<Partial<ResolvedTarget>> {
            const path = join(fixture.root, "other");
            await mkdir(path, { recursive: true, mode: 0o700 });
            return { destination: path, dst: { kind: "local", path } };
        }
        /** Seams for a source with `files` files. */
        const source = (files: number): Partial<BackupkitDeps> => ({
            estimate: async () => makeStats({ totalFiles: files }),
            transfer: async (params) => {
                await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                return makeTransferResult({ stats: makeStats({ totalFiles: files }) });
            },
        });

        // `run --config B` said "already backed up" with exit 0, for ever: the
        // target of the same name in config A had been. The archive of B was empty.
        it.each(["snapshot", "mirror"] as const)("does not count: two configs with a %s target of one name are both backed up", async (mode) => {
            const over: Partial<ResolvedTarget> = mode === "mirror" ? { mode, retention: null, minFree: null } : { retention: { keepLast: 2 } };
            const fixture = await kit({ target: over });
            const other = { ...over, ...(await elsewhere(fixture)) };
            for (const day of [10, 11, 12, 13]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                // In the same second, as cron starts them. The one source is far smaller.
                expect((await again(fixture, source(100)).run()).targets).toMatchObject([{ status: "success", error: null }]);
                expect((await again(fixture, source(10), other).status())[0]).toMatchObject({ due: true, consecutiveFailures: 0 });
                expect((await again(fixture, source(10), other).run()).targets).toMatchObject([{ status: "success", error: null }]);
            }
            expect(await reports(fixture)).toHaveLength(8);
            if (mode === "snapshot") {
                for (const archive of [fixture.destination, join(fixture.root, "other")]) {
                    expect((await readdir(archive)).filter((name) => name.endsWith("Z")).sort()).toEqual(["2026-08-12T120000Z", "2026-08-13T120000Z"]);
                }
            }
        });

        // What tells the folder of a mirror: its number and when it was made. A server is asked in the way of Linux, and then
        // in that of a Mac.
        it.each([
            { name: "this machine", ssh: null, folders: [expect.stringMatching(/^\d+:\d{12,} \/\S+$/)] },
            { name: "Linux", ssh: 'case "$last" in *stat*-c*) echo 12:1700000000;; *) exit 1;; esac', folders: [expect.stringMatching(/^12:1700000000 \//)] },
            { name: "a Mac", ssh: 'case "$last" in *stat*-f*) echo 13:1700000001;; *) exit 1;; esac', folders: [expect.stringMatching(/^13:1700000001 \//)] },
            { name: "an older Linux", ssh: 'case "$last" in *stat*-c*) echo 12:0;; *) exit 1;; esac', folders: undefined },
            { name: "BusyBox", ssh: 'case "$last" in *stat*-c*) echo "12:?";; *) exit 1;; esac', folders: undefined },
            { name: "a server without stat", ssh: "exit 127", folders: undefined },
        ])("the folder of a mirror is on record: $name", async ({ ssh, folders }) => {
            const over: Partial<ResolvedTarget> = { mode: "mirror", retention: null, minFree: null };
            const fixture = await kit({ target: over, ...(ssh === null ? {} : { ssh: `for last; do :; done; ${ssh}` }) });
            if (ssh !== null) {
                Object.assign(over, { direction: "push", jail: false, dst: { kind: "remote", remote: await makeRemote(fixture.root), path: join(fixture.root, "far") } });
            }
            const seams = { ...source(10), probeRemote: async () => "3.2.7", loadKeysFn: async () => ({ sock: null, failures: new Map() }) };
            expect((await again(fixture, seams, over).run()).targets).toMatchObject([{ status: "success", error: null }]);
            expect((await reports(fixture))[0].folders).toEqual(folders);
        });

        it("the folder of a local archive is on record as well, and none of one on a server", async () => {
            const fixture = await kit({});
            await fixture.kit.run();
            const { ino, birthtimeNs } = await stat(fixture.destination, { bigint: true });
            expect((await reports(fixture))[0].folders).toEqual([expect.stringMatching(new RegExp(`^${ino}:${birthtimeNs} /`))]);
        });

        // It waited for up to 6 hours after the restart that the refusal had asked for, and said again that it had to be started again.
        it("what an old config refused is no failure to a process that has read the one of now", async () => {
            const refused = { status: "failed" as const, reason: "config-changed" as const, error: "the config was changed or moved", snapshot: null, mode: "mirror" as const };
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null } });
            const archive = fixture.destination;
            await writeTargetReport(fixture.stateDir, makeReport({ mode: "mirror", archive, snapshot: null, runId: "a", startedAt: "2026-08-09T12:00:00.000Z", finishedAt: "2026-08-09T12:00:01.000Z" }));
            for (const [index, hour] of ["10", "11"].entries()) {
                const at = `2026-08-10T${hour}:55:00.000Z`;
                await writeTargetReport(fixture.stateDir, makeReport({ ...refused, archive, runId: `b${index}`, startedAt: at, finishedAt: at, lastSuccessAt: "2026-08-09T15:00:00.000Z" }));
            }
            const target = fixture.kit["config"].targets[0];
            const config = join(fixture.root, "config.jsonc");
            await writeFile(config, "{}", { mode: 0o600 });
            // `status` has not looked at the config, and shows what is on record.
            expect((await fixture.kit.status())[0]).toMatchObject({ consecutiveFailures: 2, lastError: refused.error, lastSuccessAt: "2026-08-09T15:00:00.000Z" });
            await fixture.kit.preflight();
            // `start` says when the next backup is.
            expect((await fixture.kit.status())[0]).toMatchObject({ consecutiveFailures: 0, lastError: null, lastSuccessAt: "2026-08-09T15:00:00.000Z" });
            const outdated = vi.spyOn(fixture.kit as unknown as { outdated: () => Promise<boolean> }, "outdated");
            // The scheduler that refused it waits, as after any failure.
            outdated.mockResolvedValue(true);
            expect(await fixture.kit["historyOf"](target, undefined, true)).toMatchObject({ consecutiveFailures: 2 });
            outdated.mockRestore();
            // And it runs at once, up to the guard about the smaller source of this test.
            expect((await fixture.kit.run()).targets[0]).toMatchObject({ reason: "content-collapse" });
        });

        // The power went while a mirror of a folder with mode 0775 ran, and every run after it was refused until a `chmod` by hand.
        it("the top folder of a copy that a killed run left open for a group is closed by the next one", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null }, deps: source(10) });
            const mode = async (): Promise<number> => (await stat(fixture.destination)).mode & 0o777;
            const engine = () => again(fixture, source(10));
            await chmod(fixture.destination, 0o775);
            // Nobody has written down that it is ours.
            const refused = { status: "failed", error: expect.stringContaining("is group/other-writable") as string };
            expect((await engine().run()).targets[0]).toMatchObject(refused);
            expect((await engine().check()).errors).toEqual([expect.stringContaining("is group/other-writable")]);
            await chmod(fixture.destination, 0o755);
            await engine().run({ force: true });
            await chmod(fixture.destination, 0o775);
            // Only a run that writes to it changes it.
            expect((await engine().check()).errors).toEqual([]);
            expect((await engine().run({ force: true, dryRun: true })).targets[0].status).not.toBe("failed");
            expect(await mode()).toBe(0o775);
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await engine().run()).targets[0]).toMatchObject({ status: "success" });
            expect(await mode()).toBe(0o755);
            // Another folder in its place is not ours, and neither is an archive of snapshots.
            await rename(fixture.destination, join(fixture.root, "away"));
            await mkdir(fixture.destination);
            await chmod(fixture.destination, 0o775);
            fixture.clock.now = new Date("2026-08-12T12:00:00Z");
            expect((await engine().run()).targets[0]).toMatchObject(refused);
            await rm(fixture.destination, { recursive: true });
            await rename(join(fixture.root, "away"), fixture.destination);
            await chmod(fixture.destination, 0o775);
            const archive = () => again(fixture, { transfer: savesFile }, { mode: "snapshot" });
            await chmod(fixture.destination, 0o755);
            expect((await archive().run()).targets[0].status).toBe("success");
            await chmod(fixture.destination, 0o775);
            expect((await archive().run({ force: true })).targets[0]).toMatchObject(refused);
            expect(await mode()).toBe(0o775);
        });

        // The top of nearly every disk has number 2, so another disk in its place was taken for the copy.
        it("the number of the top of a disk alone does not make a folder this target's own", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null }, deps: source(10) });
            let id = "2:100 /src";
            const folderOf = vi.spyOn(Backupkit.prototype as unknown as { folderOf: () => Promise<{ id: string; lasting: boolean }> }, "folderOf");
            folderOf.mockImplementation(async () => ({ id, lasting: true }));
            try {
                await again(fixture, source(10)).run();
                await chmod(fixture.destination, 0o775);
                const errors = async (): Promise<string[]> => (await again(fixture, source(10)).check()).errors;
                expect(await errors()).toEqual([]);
                id = "2:200 /src";
                expect(await errors()).toEqual([expect.stringContaining("is group/other-writable")]);
            } finally {
                folderOf.mockRestore();
            }
        });

        // Only the runs that write to the copy count, and what they have on record is whole when they are killed.
        it.each([
            { mode: "mirror" as const, retention: null, minFree: null },
            { mode: "snapshot" as const },
        ])("a run that is killed has handed on what it knew: $mode", async (over) => {
            const fixture = await kit({ target: over });
            await again(fixture, source(10)).run();
            const [before] = await reports(fixture);
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const killed: (TargetRunReport | undefined)[] = [];
            /** What is on disk of the run that goes on now. */
            const look = async (): Promise<void> => {
                killed.push((await reports(fixture)).find(({ startedAt }) => startedAt.startsWith("2026-08-11")));
            };
            const promote = LocalSnapshotStore.prototype.promote;
            const spy = vi.spyOn(LocalSnapshotStore.prototype, "promote").mockImplementation(async function (this: LocalSnapshotStore, name) {
                await look();
                return promote.call(this, name);
            });
            await again(fixture, { ...source(10), transfer: async (params) => {
                await look();
                return (source(10).transfer as NonNullable<BackupkitDeps["transfer"]>)(params);
            } }).run();
            spy.mockRestore();
            // While it copies, and while a snapshot gets its name.
            const states = [{ status: "aborted", reason: "unfinished" }, ...(over.mode === "mirror" ? [] : [{ status: "failed", reason: null }])];
            expect(killed).toMatchObject(
                states.map((state) => ({
                    ...state,
                    mode: over.mode,
                    archive: fixture.destination,
                    lastSuccessAt: "2026-08-10T12:00:00.000Z",
                    folders: before.folders,
                    baselineFiles: 10,
                    ...(over.mode === "mirror" ? {} : { historyMark: { newest: "2026-08-10T120000Z", count: 1 } }),
                })),
            );
            expect((await reports(fixture)).map(({ status }) => status)).toEqual(["success", "success"]);
        });

        it("a folder that cannot be asked is none, and no error", async () => {
            const { kit: engine, destination } = await kit({});
            const target = makeTarget({ dst: { kind: "local", path: join(destination, "gone") } });
            expect(await engine["folderOf"](target)).toBeNull();
        });

        // The same path on two servers behind one address is another source.
        it("the folder of a mirror goes with its source, port and all, and only some disks never give a number again", async () => {
            const { kit: engine, destination, root } = await kit({});
            const remote = (await makeRemote(root)) as Extract<ResolvedRemote, { kind: "explicit" }>;
            const from = async (port: number) =>
                (await engine["folderOf"](makeTarget({ mode: "mirror", dst: { kind: "local", path: destination }, src: { kind: "remote", remote: { ...remote, port }, path: "/data" } })));
            const [plain, other] = [await from(22), await from(2222)];
            expect(plain?.id).toMatch(/^\d+:\d+ \S+:\/data$/);
            expect(other?.id).toBe(`${plain?.id} (port 2222)`);
            expect(plain?.lasting).toBe(await keepsNumbers(destination));
            // The numbers of one system mean nothing on another.
            vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
            try {
                expect((await from(22))?.lasting).toBe(false);
            } finally {
                vi.restoreAllMocks();
            }
        });

        // A mirror of an archive has the snapshots of its source. Any other one was made there, and its next run deleted it.
        it("counts the snapshots in the copy of a mirror, and which of them it cannot have put there", async () => {
            const mirror: Partial<ResolvedTarget> = { mode: "mirror", retention: null, minFree: null };
            const fixture = await kit({ target: mirror });
            const target = { ...fixture.target, ...mirror } as ResolvedTarget;
            const from = join(fixture.root, "an-archive");
            const at = { ...target, src: { kind: "local" as const, path: from } };
            const under = async () => again(fixture)["snapshotsUnder"](at);
            await mkdir(join(from, "2026-08-11T000000Z"), { recursive: true });
            expect(await under()).toEqual({ all: 0, strange: 0 });
            for (const name of ["2026-08-01T000000Z", "2026-08-11T000000Z", "2026-08-12T000000Z", "2026-08-12T000000Z.partial", "docs"]) {
                await mkdir(join(fixture.destination, name));
            }
            // It was never mirrored: nobody knows whose they are.
            expect(await under()).toEqual({ all: 3, strange: 3 });
            await writeTargetReport(fixture.stateDir, makeReport({
                mode: "mirror", archive: fixture.destination, snapshot: null, finishedAt: "2026-08-10T12:00:00.000Z",
                attempts: [{ exitCode: 0, class: "ok", durationMs: 1, stderrTail: "" }],
            }));
            // Of the two that are later, the source has one: the clock of the machine that made it runs ahead.
            expect(await under()).toEqual({ all: 3, strange: 1 });
            // Without its source nobody can say that.
            const later = ["2026-08-11T000000Z", "2026-08-12T000000Z"];
            const list = vi.spyOn(LocalSnapshotStore.prototype, "listComplete").mockResolvedValueOnce(later).mockRejectedValueOnce(new Error("EACCES"));
            expect(await under()).toEqual({ all: 2, strange: 2 });
            list.mockRestore();
            await rm(from, { recursive: true });
            expect(await under()).toEqual({ all: 3, strange: 2 });
        });

        // Two disks that take turns once a week, and a run every hour: 50 reports know nothing of the other one.
        it("every run of a mirror hands on the folders of the ones before it, up to 20", async () => {
            const over: Partial<ResolvedTarget> = { mode: "mirror", retention: null, minFree: null };
            const fixture = await kit({ target: over });
            const others = Array.from({ length: 25 }, (_, index) => `${index}:1 /src`);
            await writeTargetReport(fixture.stateDir, makeReport({
                mode: "mirror", archive: fixture.destination, snapshot: null, folders: others, runId: "2026-08-09T120000Z_web", stats: null,
                startedAt: "2026-08-09T12:00:00.000Z", finishedAt: "2026-08-09T12:00:00.000Z",
            }));
            const away = async (): Promise<never> => Promise.reject(new TransferError("away", { exitCode: 12, retriable: true, stderrTail: "" }));
            await again(fixture, { estimate: away }).run();
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            await again(fixture, source(10)).run();
            const [failed, good] = (await reports(fixture)).slice(-2);
            expect([failed.status, failed.folders]).toEqual(["failed", others.slice(0, 20)]);
            expect([good.status, good.error, good.folders]).toEqual(["success", null, [expect.not.stringMatching(/^\d+:1 /), ...others.slice(0, 19)]]);
        });

        it("does not make the target one that fails, or that is waited for", async () => {
            const fixture = await kit();
            await again(fixture, { transfer: badTransfer }).run();
            const moved = again(fixture, {}, await elsewhere(fixture));
            expect((await moved.status())[0]).toMatchObject({ lastResult: null, consecutiveFailures: 0, lastError: null });
            fixture.clock.now = new Date("2026-08-10T12:01:00Z");
            expect((await moved.run()).targets).toMatchObject([{ status: "success" }]);
        });

        // The archive went to a bigger disk, and the config with it.
        it("a moved archive goes on as it was: nothing refused, no alarm, and its caveats are still known", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            for (const day of ["08", "09", "10"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                const missing = day === "10" ? { status: "warning" as const, skippedFiles: ["/a"] } : {};
                await again(fixture, { transfer: async (params) => {
                    await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                    return makeTransferResult({ stats: makeStats({ totalFiles: 9 }), ...missing });
                } }).run();
            }
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            const moved = again(fixture, { logger: log }, over);
            expect((await moved.status())[0]).toMatchObject({ lastSnapshot: "2026-08-10T120000Z", due: false, overdue: false, consecutiveFailures: 0 });
            expect((await moved.listSnapshots()).map(({ caveat }) => caveat)).toEqual([null, "NOT complete - missing /a"]);
            // The first run looks whether it is the same one, and puts that on record. `status` can only read that of a server.
            expect((await moved.run()).targets).toMatchObject([{ status: "skipped", reason: "window", lastSuccessAt: "2026-08-10T12:00:00.000Z" }]);
            expect((await again(fixture, {}, over).run()).targets).toEqual([]);
            expect((await moved.prune()).targets[0]).toMatchObject({ executed: false, errors: [] });
            // All of it goes with the one that was compared: "left 1 snapshot alone that no run of this target is known to have made".
            expect((await again(fixture, {}, { ...over, retention: { keepLast: 1 } }).prune({ dryRun: true })).targets[0].plan.prune).toEqual(["2026-08-09T120000Z"]);
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await again(fixture, { logger: log }, over).run()).targets).toMatchObject([{ status: "success", error: null }]);
            // What stands for "the place it came from" stays out of the reports.
            const folders = (await reports(fixture)).flatMap((report) => report.folders ?? []);
            expect(folders.length).toBeGreaterThan(0);
            expect(folders).not.toContain("moved");
            expect(lines).toEqual([]);
        });

        it("one that somebody put in a moved archive is not taken along by the look at the newest", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } } });
            for (const day of ["09", "10"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await again(fixture, { transfer: savesFile }, { retention: null }).run();
            }
            const over = await elsewhere(fixture);
            const path = join(fixture.root, "other");
            await rm(path, { recursive: true });
            await rename(fixture.destination, path);
            await cp(join(path, "2026-08-10T120000Z"), join(path, "2026-08-09T130000Z"), { recursive: true });
            expect((await again(fixture, {}, over).run()).targets).toMatchObject([{ status: "skipped", reason: "window" }]);
            const looked = (await reports(fixture)).filter(({ status }) => status === "skipped");
            expect(looked).toHaveLength(1);
            // What was known before: one up to that day, and there are two now.
            expect(looked[0].historyMark).toMatchObject({ newest: "2026-08-09T120000Z", count: 1 });
            await again(fixture, {}, over).prune();
            expect((await readdir(path)).filter((name) => name.endsWith("Z"))).toHaveLength(3);
        });

        // A plain `prune` there forgot about it, gave it a place in the plan, and deleted one of its own too early.
        it("what was left alone in a moved archive still is, for a `prune` before the first run there", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`));
            for (const at of ["08", "09"]) {
                day(at);
                await again(fixture, { transfer: savesFile }).run();
            }
            // Between two runs: nobody has compared it.
            await cp(join(fixture.destination, "2026-08-09T120000Z"), join(fixture.destination, "2026-08-09T180000Z"), { recursive: true });
            await cp(join(fixture.destination, "2026-08-09T120000Z"), join(fixture.destination, "2026-08-09T190000Z"), { recursive: true });
            day("10");
            await again(fixture, { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 1 }) }).run();
            const over = await elsewhere(fixture);
            const path = join(fixture.root, "other");
            await rm(path, { recursive: true });
            await rename(fixture.destination, path);
            const plan = async (keepLast: number): Promise<string[]> => (await again(fixture, {}, { ...over, retention: { keepLast } }).prune({ dryRun: true })).targets[0].plan.prune;
            expect(await plan(1)).not.toContain("2026-08-09T180000Z");
            expect(await plan(1)).toContain("2026-08-09T190000Z");
            expect(await plan(2)).toEqual([]);
        });

        // With a warning open since before them, no history has counted them: they were called those of somebody else.
        it("the last ones that this target made before the archive was moved are its own, for a `prune` before the first run there", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } } });
            const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`));
            for (const at of ["01", "02"]) {
                day(at);
                await again(fixture, { transfer: savesFile }, { retention: null }).run();
            }
            await cp(join(fixture.destination, "2026-08-01T120000Z"), join(fixture.destination, "2026-07-01T120000Z"), { recursive: true });
            for (const at of ["03", "04"]) {
                day(at);
                expect((await again(fixture, { transfer: savesFile }).run()).targets[0]).toMatchObject({ status: "warning" });
            }
            const plan = async (over = {}): Promise<string[]> => (await again(fixture, {}, over).prune({ dryRun: true })).targets[0].plan.prune;
            const before = await plan();
            expect(before).toContain("2026-08-03T120000Z");
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            expect(await plan({ ...over, retention: { keepLast: 1 } })).toEqual(before);
        });

        // Every 30 seconds a dry run, and after half an hour the reports of the last 50 backups were gone.
        it("an archive that was copied while a warning was open is compared once, and stays in its warning", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 5 } } });
            // A clock has more than whole seconds, and the name of a snapshot has not: it was compared again at every run.
            const day = (at: string, hour = "12"): void => void (fixture.clock.now = new Date(`2026-08-${at}T${hour}:00:00.123Z`));
            for (const at of ["01", "02"]) {
                day(at);
                await again(fixture, { transfer: savesFile }).run();
            }
            await cp(join(fixture.destination, "2026-08-01T120000Z"), join(fixture.destination, "2026-07-01T120000Z"), { recursive: true });
            day("03");
            expect((await again(fixture, { transfer: savesFile }).run()).targets[0]).toMatchObject({ status: "warning", error: expect.stringContaining("1 older snapshot appeared") as string });
            await rename(fixture.destination, `${fixture.destination}-old`);
            await cp(`${fixture.destination}-old`, fixture.destination, { recursive: true, preserveTimestamps: true });
            await chmod(fixture.destination, 0o700);
            const estimate = vi.fn(async () => makeStats({ filesTransferred: 1 }));
            for (const hour of ["13", "14", "15", "16"]) {
                day("03", hour);
                await again(fixture, { transfer: savesFile, estimate }).run();
            }
            // One to compare, and that is all: nothing was due.
            expect(estimate).toHaveBeenCalledTimes(1);
            // Said once, by the last backup or by the run that only looked.
            expect((await again(fixture).status())[0].lastWarning?.match(/1 older snapshot appeared/g)).toHaveLength(1);
            expect((await again(fixture).prune()).targets[0]).toMatchObject({ executed: false, errors: [expect.stringContaining("appeared at or below")] });
            day("04");
            expect((await again(fixture, { transfer: savesFile, estimate }).run()).targets[0]).toMatchObject({ status: "warning", error: expect.stringContaining("1 older snapshot appeared") as string });
        });

        // It said "3 older snapshots" and "1 older snapshot" in one breath, and went on when none was left.
        it("status counts the foreign ones that are there now, after somebody has deleted some", async () => {
            const fixture = await kit();
            for (const at of ["01", "02"]) {
                fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`);
                await again(fixture, { transfer: savesFile }).run();
            }
            const foreign = ["01T130000Z", "01T140000Z", "01T150000Z"].map((name) => join(fixture.destination, `2026-08-${name}`));
            for (const path of foreign) {
                await mkdir(join(path, "db"), { recursive: true });
            }
            fixture.clock.now = new Date("2026-08-03T12:00:00Z");
            const other = async () => makeStats({ filesTransferred: 10 });
            expect((await again(fixture, { transfer: savesFile, estimate: other }).run()).targets[0]).toMatchObject({ status: "warning", error: expect.stringContaining("3 older snapshots") });
            const warning = async (): Promise<string | null> => (await again(fixture).status())[0].lastWarning;
            expect((await warning())?.match(/\d older snapshots?/g)).toEqual(["3 older snapshots"]);
            for (const path of foreign.slice(0, 2)) {
                await rm(path, { recursive: true });
            }
            expect((await warning())?.match(/\d older snapshots?/g)).toEqual(["1 older snapshot"]);
            // The disk is away: what was wrong then is all there is to say.
            await rename(fixture.destination, `${fixture.destination}.away`);
            await mkdir(fixture.destination, { mode: 0o700 });
            expect((await warning())?.match(/\d older snapshots?/g)).toEqual(["3 older snapshots"]);
            await rm(fixture.destination, { recursive: true });
            await rename(`${fixture.destination}.away`, fixture.destination);
            await rm(foreign[2], { recursive: true });
            expect(await warning()).toBeNull();
        });

        // A run that failed, and an accepting `prune`, have the folder that they were about on record. After a rename on its disk it
        // still has that number, so an older report was the one about it, and the snapshots of something else were nobody's.
        it.each(["a run that failed", "an accepting prune"])("an archive that was renamed on its disk stays in its warning after %s", async (what) => {
            const fixture = await kit({ target: { retention: { keepLast: 3 } } });
            const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}:00Z`));
            for (const at of ["01T12:00", "02T12:00", "03T12:00"]) {
                day(at);
                await again(fixture, { transfer: savesFile }).run();
            }
            day("04T05:00");
            if (what === "a run that failed") {
                expect((await again(fixture, { transfer: badTransfer }).run({ force: true })).targets[0].status).toBe("failed");
            } else {
                expect((await again(fixture).prune({ force: true })).targets[0].errors).toEqual([]);
            }
            await mkdir(join(fixture.destination, "2026-08-04T060000Z", "db"), { recursive: true });
            day("04T12:00");
            const other = async () => makeStats({ filesTransferred: 10 });
            const foreign = expect.stringContaining("1 older snapshot that no run of this target is known to have made here") as string;
            expect((await again(fixture, { transfer: savesFile, estimate: other }).run()).targets[0]).toMatchObject({ status: "warning", error: foreign });
            const over = await elsewhere(fixture);
            const path = join(fixture.root, "other");
            await rm(path, { recursive: true });
            await rename(fixture.destination, path);
            const before = await readdir(path);
            expect((await again(fixture, {}, over).prune()).targets[0]).toMatchObject({ executed: false, errors: [foreign] });
            for (const at of ["05T12:00", "06T12:00"]) {
                day(at);
                expect((await again(fixture, { transfer: savesFile }, over).run()).targets[0]).toMatchObject({ status: "warning", error: foreign });
            }
            expect(await readdir(path)).toEqual(expect.arrayContaining(before));
        });

        // "NOT BACKED UP", four failures in one night, with the backup of that night in the archive.
        it("a moved archive whose source is off by now has the backup of this window", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            const estimate = vi.fn(async (): Promise<never> => Promise.reject(new TransferError("no route to host", { exitCode: 255, retriable: true, stderrTail: "" })));
            const engine = (): Backupkit => again(fixture, { transfer: savesFile, estimate }, over);
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            expect((await engine().run()).targets).toMatchObject([{ status: "skipped", reason: "window", lastSuccessAt: "2026-08-10T12:00:00.000Z" }]);
            // Not again in this window, unless somebody asks for it.
            fixture.clock.now = new Date("2026-08-10T14:00:00Z");
            expect((await engine().run()).targets).toEqual([]);
            expect(estimate).toHaveBeenCalledTimes(1);
            expect((await engine().status())[0]).toMatchObject({ due: false, consecutiveFailures: 0, lastSuccessAt: "2026-08-10T12:00:00.000Z" });
            expect((await engine().run({ force: true })).targets[0]).toMatchObject({ status: "failed" });
            // The next one has no backup yet, and that is a failure.
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await engine().run()).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
            // Only its name was seen until now, and it is of something else: two targets whose `destination` was exchanged.
            fixture.clock.now = new Date("2026-08-11T18:00:00Z");
            expect((await again(fixture, { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) }, over).run({ force: true })).targets[0]).toMatchObject({
                status: "warning",
                error: expect.stringContaining("there is 1 older snapshot that no run of this target is known to have made here") as string,
            });
        });

        // The report has the time of that run to the millisecond, and the snapshot to the second.
        it("and it is not asked again in this window, for a copy in the same place", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            fixture.clock.now = new Date("2026-08-10T12:00:00.123Z");
            await fixture.kit.run();
            await rename(fixture.destination, `${fixture.destination}-old`);
            await cp(`${fixture.destination}-old`, fixture.destination, { recursive: true, preserveTimestamps: true });
            await chmod(fixture.destination, 0o700);
            const estimate = vi.fn(async (): Promise<never> => Promise.reject(new TransferError("no route to host", { exitCode: 255, retriable: true, stderrTail: "" })));
            for (const hour of [13, 14, 15]) {
                fixture.clock.now = new Date(`2026-08-10T${hour}:00:00.123Z`);
                await again(fixture, { estimate }).run();
            }
            expect(estimate).toHaveBeenCalledTimes(1);
        });

        // rsync ends as if the link had dropped, and the target counted as backed up by an archive that nobody had looked at.
        it("a stop while a moved archive is compared is a stop", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            const engine = again(fixture, { estimate: async () => estimate() }, over);
            const estimate = async (): Promise<never> => {
                void engine.stop();
                throw new TransferError("rsync was stopped", { exitCode: 20, retriable: true, stderrTail: "" });
            };
            expect((await engine.run()).targets[0]).toMatchObject({ status: "aborted" });
            // So the next one looks.
            expect((await again(fixture, { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) }, over).run()).targets[0]).toMatchObject({ status: "warning" });
        });

        // The same for a process that has just started: it asks the server for its rsync before anything else.
        it("nor is a server that does not answer at all a failure in the window that has its backup", async () => {
            const { log, lines } = captureLogger("info");
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            let error: Error = new SshError("no route to host", { retriable: true });
            const src: ResolvedTarget["src"] = { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/srv/data" };
            const probeRemote = vi.fn(async (): Promise<never> => Promise.reject(error));
            const engine = (more: Partial<ResolvedTarget> = {}): Backupkit => again(fixture, { transfer: savesFile, probeRemote, logger: log }, { ...over, src, ...more });
            const at = (time: string): void => void (fixture.clock.now = new Date(`2026-08-${time}:00Z`));
            at("10T13:00");
            // One that will not go away by itself, and one that somebody asks for.
            error = new SshError("key refused", { retriable: false });
            expect((await engine().run()).targets[0]).toMatchObject({ status: "failed" });
            error = new SshError("no route to host", { retriable: true });
            at("10T13:10");
            expect((await engine().run({ force: true })).targets[0]).toMatchObject({ status: "failed" });
            at("10T20:00");
            expect((await engine().run()).targets).toMatchObject([{ status: "skipped", reason: "window", lastSuccessAt: "2026-08-10T12:00:00.000Z", folders: ["moved"] }]);
            expect(lines.filter((line) => line.includes("this window's backup is already in the archive - snapshot 2026-08-10T120000Z"))).toHaveLength(1);
            const asked = probeRemote.mock.calls.length;
            at("10T21:00");
            expect((await engine().run()).targets).toEqual([]);
            expect(probeRemote).toHaveBeenCalledTimes(asked);
            at("11T12:00");
            expect((await engine().run()).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });

        // Of another machine, or put there: nothing says that this target has a backup of today.
        it("a snapshot that no run of this target has made is no backup while the source is off", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            await cp(join(fixture.destination, "2026-08-10T120000Z"), join(fixture.destination, "2026-08-11T120000Z"), { recursive: true });
            fixture.clock.now = new Date("2026-08-11T13:00:00Z");
            const estimate = async (): Promise<never> => Promise.reject(new TransferError("no route to host", { exitCode: 255, retriable: true, stderrTail: "" }));
            expect((await again(fixture, { estimate }).run()).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });

        it("asks again when it is about another snapshot by now", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            await again(fixture, { transfer: savesFile }).run({ force: true });
            const over = await elsewhere(fixture);
            const path = join(fixture.root, "other");
            const estimate = vi.fn(async (): Promise<never> => Promise.reject(new TransferError("no route to host", { exitCode: 255, retriable: true, stderrTail: "" })));
            for (const [hour, asked] of [["12", 1], ["13", 2]] as const) {
                await rename(join(fixture.destination, `2026-08-10T${hour}0000Z`), join(path, `2026-08-10T${hour}0000Z`));
                for (const minute of ["10", "20"]) {
                    fixture.clock.now = new Date(`2026-08-10T1${hour === "12" ? 4 : 5}:${minute}:00Z`);
                    await again(fixture, { estimate }, over).run();
                    expect(estimate).toHaveBeenCalledTimes(asked);
                }
            }
        });

        it("a moved archive that cannot be compared for a reason that lasts says so", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const over = await elsewhere(fixture);
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            expect((await again(fixture, { estimate: badTransfer }, over).run()).targets[0]).toMatchObject({ status: "failed", error: expect.stringContaining("key refused") as string });
        });

        // Another server with the same files in the same folders, such as a second WordPress.
        it("only a snapshot with the name of a backup of ours is told by the names of its files, also where a disk has no lasting numbers", async () => {
            vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
            try {
                const fixture = await kit();
                await cp(fixture.source, join(fixture.destination, "2026-08-10T110000Z"), { recursive: true });
                const report = (await again(fixture, { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) }).run()).targets[0];
                expect(report).toMatchObject({ status: "warning", error: expect.stringContaining("1 older snapshot") as string });
            } finally {
                vi.restoreAllMocks();
            }
        });

        // The block of `web` was copied to make `db`, and its `destination` with it: 11 of the 12 snapshots of `web`
        // were deleted by the first run of `db`.
        it("the archive of another target: its snapshots stay until somebody says that they may go", async () => {
            const all = (files: number): Partial<BackupkitDeps> => ({
                transfer: savesFile, estimate: async () => makeStats({ totalFiles: 10, filesTransferred: files }),
            });
            const fixture = await kit({ target: { retention: { keepLast: 9 } } });
            const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`));
            for (const at of ["01", "02", "03", "04"]) {
                day(at);
                await again(fixture, all(3)).run();
            }
            const db = (files: number) => again(fixture, all(files), { name: "db", retention: { keepLast: 2 } });
            const left = async (): Promise<number> => (await readdir(fixture.destination)).filter((name) => name.endsWith("Z")).length;
            const said = "there are 4 older snapshots that no run of this target is known to have made here - no old ones are deleted; " +
                "is \"destination\" right, and is it the right disk? Give each target its own, or accept them with `backupkit prune db --force`";
            day("05");
            expect((await db(10).run()).targets[0]).toMatchObject({ status: "warning", error: said });
            // Nor by the next one, which has nearly everything in common with the first.
            day("06");
            expect((await db(0).run()).targets[0]).toMatchObject({ status: "warning", error: said });
            const which = ". The newest of them: 2026-08-04T120000Z, 2026-08-03T120000Z, 2026-08-02T120000Z, 2026-08-01T120000Z";
            expect((await db(0).prune()).targets[0]).toMatchObject({ executed: false, errors: [said + which] });
            expect(await left()).toBe(6);
            expect((await db(0).status())[0].lastWarning).toBe(said);
            expect((await db(0).prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
            // It asked for the same again until the next backup.
            expect((await db(0).status())[0].lastWarning).toBeNull();
            day("07");
            expect((await db(0).run()).targets[0]).toMatchObject({ status: "success", error: null });
            expect(await left()).toBe(2);
        });

        // A name is a time in whole seconds, and two targets of one `run` often make the same one. Each knew the newest snapshot of the
        // other by its name, took that archive for its own, and deleted a good snapshot of the other one on every run, under "Success".
        describe("two targets whose snapshots have the same names", () => {
            /** What each of them copies: a folder with its name. As good as nothing of it is in a snapshot of the other. */
            const seams = (name: string): Partial<BackupkitDeps> => ({
                probeRemote: async () => "3.2.7",
                loadKeysFn: async () => ({ sock: null, failures: new Map() }),
                transfer: async (params) => {
                    await mkdir(join(params.spec.dst.path, name), { recursive: true });
                    return makeTransferResult();
                },
                estimate: async ({ spec }) => {
                    const known = spec.linkDestBase !== null && existsSync(join(dirname(spec.dst.path), spec.linkDestBase, name));
                    return makeStats(known ? { filesTransferred: 1 } : { filesTransferred: 10, createdFiles: 10 });
                },
            });
            /** Both after four good days, each with its own archive: how to run them, and what is there. */
            async function world(where: "local" | "remote") {
                const fixture = await kit({ ssh: 'for last; do :; done; eval "$last"' });
                const places = [fixture.destination, join(fixture.root, "db-archive")];
                // Linux gives what is made within one tick of 4 ms the same birth time, and that is all that tells these two apart.
                await new Promise((resolve) => setTimeout(resolve, 20));
                await mkdir(places[1], { mode: 0o700 });
                const remote = where === "remote" ? await makeRemote(fixture.root) : null;
                const engine = (index: number): Backupkit => {
                    const path = places[index];
                    const name = ["web", "db"][index];
                    const over: Partial<ResolvedTarget> = { name, destination: path, dst: { kind: "local", path }, retention: { keepLast: 2 } };
                    return again(fixture, seams(name), remote === null ? over : { ...over, dst: { kind: "remote", remote, path }, direction: "push", jail: false });
                };
                const days = async (...list: string[]) => {
                    const last: TargetRunReport[] = [];
                    for (const day of list) {
                        fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                        last.splice(0, 2, (await engine(0).run()).targets[0], (await engine(1).run()).targets[0]);
                    }
                    return last;
                };
                const there = async (index: number): Promise<string[]> => (await readdir(places[index])).filter((name) => name.endsWith("Z")).map((name) => name.slice(8, 10)).sort();
                expect((await days("01", "02", "03", "04")).map(({ status }) => status)).toEqual(["success", "success"]);
                expect(await there(0)).toEqual(["03", "04"]);
                return { fixture, places, engine, days, there };
            }
            const said = (count: number): unknown =>
                expect.stringContaining(`there ${count === 1 ? "is 1 older snapshot" : `are ${count} older snapshots`} that no run of this target is known to have made here - no old ones are deleted`);
            const strange = (count: number) => ({ status: "warning", error: said(count) });

            it.each(["local", "remote"] as const)("and whose destinations are exchanged in the config, and put right again (%s)", async (where) => {
                const { fixture, places, engine, days, there } = await world(where);
                places.reverse();
                // In the same window: the newest one has the name of its last backup, and is not that.
                fixture.clock.now = new Date("2026-08-04T13:00:00Z");
                expect((await engine(0).run()).targets).toMatchObject([strange(2)]);
                expect(await days("05", "06")).toMatchObject([strange(2), strange(2)]);
                expect([await there(0), await there(1)]).toEqual([["03", "04", "04", "05", "06"], ["03", "04", "05", "06"]]);
                expect((await engine(0).prune()).targets[0]).toMatchObject({ executed: false, errors: [said(2)] });
                places.reverse();
                expect((await engine(0).status())[0]).toMatchObject({ lastSnapshot: "2026-08-04T120000Z", due: true });
                expect(await days("07")).toMatchObject([strange(2), strange(3)]);
                expect(await there(0)).toEqual(["03", "04", "05", "06", "07"]);
                expect((await engine(0).prune({ force: true })).targets[0]).toMatchObject({ executed: true, errors: [] });
                expect(await there(0)).toEqual(["06", "07"]);
                expect((await days("08"))[0]).toMatchObject({ status: "success", error: null });
            });

            it("and whose disks come up in each other's place", async () => {
                const { places, engine, days, there } = await world("local");
                const swap = async (): Promise<void> => {
                    await rename(places[0], `${places[0]}-away`);
                    await rename(places[1], places[0]);
                    await rename(`${places[0]}-away`, places[1]);
                };
                await swap();
                // Before a run has looked at it, `prune` leaves all of it alone.
                expect((await engine(0).prune()).targets[0]).toMatchObject({ errors: [], plan: { prune: [] } });
                expect(await days("05", "06")).toMatchObject([strange(2), strange(2)]);
                expect(await there(0)).toEqual(["03", "04", "05", "06"]);
                await swap();
                // Its own are still its own, and the two that the other one has put there are not.
                expect(await days("07")).toMatchObject([strange(2), strange(2)]);
                expect(await there(0)).toEqual(["03", "04", "05", "06", "07"]);
            });

            // It warned every day, and after that change it took all of them for its own.
            it.each(["local", "remote"] as const)("and one of the archives is moved after that (%s)", async (where) => {
                const { places, days, there } = await world(where);
                places.reverse();
                expect(await days("05")).toMatchObject([strange(2), strange(2)]);
                const from = places[0];
                places[0] = `${from}-moved`;
                await cp(from, places[0], { recursive: true, preserveTimestamps: true });
                await chmod(places[0], 0o700);
                expect((await days("06", "07"))[0]).toMatchObject(strange(2));
                expect(await there(0)).toEqual(["03", "04", "05", "06", "07"]);
            });

            // exFAT, or a share: Linux gives their folders another number when they are mounted again, so that said nothing.
            it("and whose disks come up in each other's place, on disks that do not keep the number of a folder", async () => {
                vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
                try {
                    const { places, days, there } = await world("local");
                    await rename(places[0], `${places[0]}-away`);
                    await rename(places[1], places[0]);
                    await rename(`${places[0]}-away`, places[1]);
                    expect(await days("05", "06")).toMatchObject([strange(2), strange(2)]);
                    expect(await there(0)).toEqual(["03", "04", "05", "06"]);
                } finally {
                    vi.restoreAllMocks();
                }
            });

            it("what somebody has accepted on one disk says nothing about the other", async () => {
                const { places, engine, days, there } = await world("local");
                const own = `${places[0]}-own`;
                await rename(places[0], own);
                // One less than on its own disk, which then had "one too many".
                await rm(join(places[1], "2026-08-03T120000Z"), { recursive: true });
                await rename(places[1], places[0]);
                expect((await engine(0).prune({ force: true })).targets[0]).toMatchObject({ plan: { prune: [] }, errors: [] });
                await rename(places[0], places[1]);
                await rename(own, places[0]);
                expect(await days("05")).toMatchObject([{ status: "success", error: null }, { status: "success", error: null }]);
                expect([await there(0), await there(1)]).toEqual([["04", "05"], ["04", "05"]]);
            });

            it("and does not take back what was wrong with the other", async () => {
                const { places, engine, days, there } = await world("local");
                await mkdir(join(places[0], "2026-08-02T120000Z"));
                await writeFile(join(places[0], "2026-08-02T120000Z", "old"), "x");
                expect((await days("05"))[0]).toMatchObject({ status: "warning" });
                const own = `${places[0]}-own`;
                await rename(places[0], own);
                await rename(places[1], places[0]);
                await engine(0).prune({ force: true });
                await rename(places[0], places[1]);
                await rename(own, places[0]);
                expect((await engine(0).status())[0].lastWarning).toContain("1 older snapshot appeared");
                expect((await days("06"))[0]).toMatchObject({ status: "warning" });
                expect(await there(0)).toEqual(["02", "03", "04", "05", "06"]);
            });
        });

        // A bigger disk in the place of the old one: another folder, with the same snapshots.
        it.each([
            { how: "with its file times", copied: 1, after: { status: "success", error: null }, left: 2 },
            { how: "without them, which nobody can tell from the archive of something else", copied: 10, after: { status: "warning" }, left: 4 },
        ])("an archive that was copied to another disk in the same place, $how", async ({ copied, after, left }) => {
            const seams = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: copied }) };
            const fixture = await kit({ target: { retention: { keepLast: 3 } }, deps: seams });
            const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`));
            for (const at of ["01", "02", "03"]) {
                day(at);
                await again(fixture, seams).run();
            }
            await rename(fixture.destination, `${fixture.destination}-old`);
            await cp(`${fixture.destination}-old`, fixture.destination, { recursive: true, preserveTimestamps: true });
            await chmod(fixture.destination, 0o700);
            const engine = () => again(fixture, seams, { retention: { keepLast: 2 } });
            expect((await engine().status())[0]).toMatchObject({ due: false, lastSnapshot: "2026-08-03T120000Z" });
            day("04");
            expect((await engine().run()).targets[0]).toMatchObject(after);
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(left);
        });

        // Plugged in again it is the same folder, by the time that it was made (`folder-id.test.ts`).
        it.each([true, false])("one that was copied, with a source of which every file has changed, has to be accepted (a disk that keeps its numbers: %s)", async (lasting) => {
            if (!lasting) {
                vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
            }
            try {
                const seams = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) };
                const fixture = await kit({ target: { retention: { keepLast: 2 } } });
                const day = (at: string): void => void (fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`));
                for (const at of ["01", "02", "03"]) {
                    day(at);
                    await again(fixture, { transfer: savesFile }).run();
                }
                await rename(fixture.destination, `${fixture.destination}-old`);
                await cp(`${fixture.destination}-old`, fixture.destination, { recursive: true, preserveTimestamps: true });
                await chmod(fixture.destination, 0o700);
                for (const at of ["04", "05"]) {
                    day(at);
                    expect((await again(fixture, seams).run()).targets[0]).toMatchObject({ status: "warning" });
                }
                expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(4);
            } finally {
                vi.restoreAllMocks();
            }
        });

        // One at the office and one at home, made equal at every swap: "2 snapshots came since the last run on record, and nothing
        // says that this target made them", of its own. They stayed for good.
        it("two disks that take turns and are made equal then", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ target: { retention: { keepLast: 3 } } });
            const seams = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 1 }), logger: log };
            const [mounted, away, third] = [fixture.destination, `${fixture.destination}-away`, `${fixture.destination}-third`];
            await mkdir(away, { mode: 0o700 });
            const of = async (): Promise<string[]> => (await readdir(mounted)).filter((name) => name.endsWith("Z")).map((name) => name.slice(8, 10)).sort();
            const days = async (...list: string[]): Promise<void> => {
                for (const day of list) {
                    fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                    expect((await again(fixture, seams).run()).targets[0]).toMatchObject({ status: "success", error: null });
                }
            };
            /** The folder of the other disk stays the same one, with what is on this one now. */
            const swap = async (): Promise<void> => {
                for (const name of await readdir(away)) {
                    await rm(join(away, name), { recursive: true });
                }
                await cp(mounted, away, { recursive: true, preserveTimestamps: true });
                await rename(mounted, third);
                await rename(away, mounted);
                await rename(third, away);
            };
            await days("01", "02", "03");
            for (const [before, first, second] of [["03", "04", "05"], ["05", "06", "07"], ["07", "08", "09"], ["09", "10", "11"]]) {
                await swap();
                await days(first, second);
                expect(await of()).toEqual([before, first, second]);
            }
            expect(lines).toEqual([]);
        });

        // The one that another machine made on Aug 12 was in the archive, and `failed` said Aug 10.
        it("a run that did not succeed names the last backup in the archive, not the last one that this process knew", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            const engine = again(fixture, { transfer: savesFile });
            await engine.run();
            await mkdir(join(fixture.destination, "2026-08-12T110000Z", "docs"), { recursive: true });
            fixture.clock.now = new Date("2026-08-13T12:00:00Z");
            const empty = again(fixture, { transfer: savesFile, estimate: async () => makeStats({ totalFiles: 1, filesTransferred: 0 }) });
            await empty.status();
            expect((await empty.run({ dryRun: true })).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-12T11:00:00.000Z" });
        });

        // "skipped, disk-low" of a real run that had not looked, without a line or a report of it.
        it("what a dry run finds out about the disk is not held against the next real run", async () => {
            const { log, lines } = captureLogger("info");
            const fixture = await kit({ target: { minFree: { kind: "bytes", bytes: 100 } } });
            const free = vi.spyOn(LocalSnapshotStore.prototype, "freeBytes").mockResolvedValue(1);
            try {
                const engine = again(fixture, { transfer: savesFile, logger: log });
                expect((await engine.run({ dryRun: true })).targets[0]).toMatchObject({ status: "skipped", reason: "disk-low" });
                expect((await engine.run()).targets[0]).toMatchObject({ status: "skipped", reason: "disk-low" });
                expect(lines.filter((line) => line.includes("not enough free disk space"))).toHaveLength(2);
                expect(await reports(fixture)).toHaveLength(1);
                // This one is: every look costs a dry run.
                const asked = free.mock.calls.length;
                fixture.clock.now = new Date(fixture.clock.now.getTime() + 60_000);
                expect((await engine.run()).targets[0]).toMatchObject({ status: "skipped", reason: "disk-low" });
                expect(free.mock.calls).toHaveLength(asked);
                // Nor does a dry run that finds the same end it: the error was in the log again after each.
                expect((await engine.run({ dryRun: true, force: true })).targets[0]).toMatchObject({ status: "skipped", reason: "disk-low" });
                const looked = free.mock.calls.length;
                expect((await engine.run()).targets[0]).toMatchObject({ status: "skipped", reason: "disk-low" });
                expect(free.mock.calls).toHaveLength(looked);
                // A dry run that finds room ends the wait.
                free.mockResolvedValue(Number.MAX_SAFE_INTEGER);
                expect((await engine.run({ dryRun: true, force: true })).targets[0]).toMatchObject({ status: "success", reason: "dry-run" });
                expect((await engine.run()).targets[0]).toMatchObject({ status: "success" });
            } finally {
                vi.restoreAllMocks();
            }
        });

        // The config of one server on another one, with the same schedule: `db` never had a first run, `run` said that there
        // was nothing to do, and `status` showed the snapshot of `web` as its last backup.
        it.each([
            { kind: "local", strange: true },
            { kind: "local", strange: false },
            { kind: "remote", strange: true },
            { kind: "remote", strange: false },
        ])("a copied destination: the backup of another target is not the one of this one ($kind, nothing in common: $strange)", async ({ kind, strange }) => {
            const fixture = await kit({ target: { retention: null }, ssh: 'for last; do :; done; eval "$last"' });
            await again(fixture, { transfer: savesFile }).run();
            const over: Partial<ResolvedTarget> = { name: "db", retention: null };
            if (kind === "remote") {
                over.dst = { kind: "remote", remote: await makeRemote(fixture.root), path: fixture.destination };
                over.direction = "push";
                over.jail = false;
            }
            const seams = {
                transfer: savesFile, probeRemote: async () => "3.2.7", loadKeysFn: async () => ({ sock: null, failures: new Map() }),
                estimate: async () => makeStats({ filesTransferred: strange ? 10 : 3 }),
            };
            const db = () => again(fixture, seams, over);
            fixture.clock.now = new Date("2026-08-10T12:00:01Z");
            expect((await db().status())[0]).toMatchObject({ due: true, lastSuccessAt: null, nextDueAt: fixture.clock.now.toISOString() });
            const said = expect.stringContaining("1 older snapshot that no run of this target is known to have made here") as string;
            const made = (snapshot: string) => (strange ? { target: "db", snapshot, status: "warning" } : { target: "db", status: "skipped", reason: "window" });
            expect((await db().run()).targets).toMatchObject([strange ? { ...made("2026-08-10T120001Z"), error: said } : made("")]);
            expect((await db().run()).targets).toEqual([]);
            const last = strange ? "2026-08-10T120001Z" : "2026-08-10T120000Z";
            expect((await db().status())[0]).toMatchObject({ due: false, lastSnapshot: last });
            // It is asked of every new one, also after somebody has accepted those that were there.
            for (const day of ["11", "12"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await mkdir(join(fixture.destination, `2026-08-${day}T110000Z`, "docs"), { recursive: true });
                expect((await db().run()).targets).toMatchObject([made(`2026-08-${day}T120000Z`)]);
                expect((await db().run()).targets).toEqual([]);
                expect((await db().prune({ force: true })).targets[0]).toMatchObject({ errors: [] });
            }
        });

        // A second machine with the same files, and between two of its snapshots one of a target with other files. Only the
        // newest is ever looked at, so that one counted as our own, and retention deleted it without a word.
        // Seen only after the transfer, it was left alone for good, and no line ever said so.
        it("one that comes during the transfer is named as well, once", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const plants: BackupkitDeps["transfer"] = async (params) => {
                await mkdir(join(fixture.destination, "2026-08-10T180000Z", "docs"), { recursive: true });
                return savesFile(params);
            };
            for (const [day, transfer] of [[11, plants], [12, savesFile]] as const) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                expect((await again(fixture, { transfer, logger: log }).run()).targets[0]).toMatchObject({ status: "success", others: ["2026-08-10T180000Z"] });
            }
            expect(lines).toEqual([expect.stringContaining("1 snapshot came since the last run on record")]);
        });

        it("a snapshot that nobody has looked at is left alone, until somebody accepts it", async () => {
            const seams = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 1 }) };
            const fixture = await kit({ target: { retention: { keepLast: 2 } }, deps: seams });
            const engine = () => again(fixture, seams);
            const there = async (): Promise<string[]> => (await readdir(fixture.destination)).filter((name) => name.endsWith("Z")).sort();
            await engine().run();
            const [first, other, mate] = ["2026-08-10T120000Z", "2026-08-10T180000Z", "2026-08-10T190000Z"];
            for (const name of [other, mate]) {
                await mkdir(join(fixture.destination, name, "docs"), { recursive: true });
            }
            // Before a run has seen them, `prune` knows no more of either.
            fixture.clock.now = new Date("2026-08-10T20:00:00Z");
            const plan = (await engine().prune({ dryRun: true })).targets[0].plan;
            expect(plan.prune).toEqual([]);
            expect(plan.keep.filter(({ reasons }) => reasons.includes("not known to be of this target, left alone")).map(({ name }) => name)).toEqual([mate, other]);
            const day = async (at: string) => {
                fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`);
                return (await engine().run()).targets[0];
            };
            const seen = captureLogger("warn");
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const [eleventh] = (await again(fixture, { ...seams, logger: seen.log }).run()).targets;
            expect(eleventh).toMatchObject({ status: "success", error: null, historyInsertion: null, others: [other] });
            expect(seen.lines).toEqual([expect.stringContaining("1 snapshot came since the last run on record, and nothing says that this target made it, so retention leaves it alone - if it is a backup of this target, accept it with")]);
            expect(await there()).toEqual([other, mate, "2026-08-11T120000Z"]);
            for (const at of ["12", "13"]) {
                expect(await day(at)).toMatchObject({ status: "success", error: null, others: [other] });
            }
            expect(await there()).toEqual([other, "2026-08-12T120000Z", "2026-08-13T120000Z"]);
            expect(first < other).toBe(true);
            // Through failures and all, and it is no last backup.
            fixture.clock.now = new Date("2026-08-13T13:00:00Z");
            expect((await again(fixture, { ...seams, transfer: badTransfer }).run({ force: true })).targets[0].status).toBe("failed");
            expect((await engine().prune()).targets[0]).toMatchObject({ errors: [], plan: { prune: [] } });
            expect((await engine().status())[0].lastSnapshot).toBe("2026-08-13T120000Z");
            const { log, lines } = captureLogger("info");
            const pruned = again(fixture, { ...seams, logger: log });
            await pruned.prune();
            expect(lines).toEqual([expect.stringContaining("left 1 snapshot alone that no run of this target is known to have made - `backupkit prune web --force` accepts it")]);
            lines.length = 0;
            expect((await pruned.prune({ force: true })).targets[0].plan.prune).toEqual([other]);
            expect(lines.join("\n")).not.toContain("alone");
            expect((await day("14")).others).toBeUndefined();
        });

        // The other target had accepted all of them with `prune --force`, which deleted every one of this target. Its own plain
        // `prune` then went by its rules over what was left, and deleted the backups of the other one.
        it("a prune deletes nothing from an archive that no run on record was about", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } }, deps: { transfer: savesFile } });
            await fixture.kit.run();
            await rm(join(fixture.destination, "2026-08-10T120000Z"), { recursive: true });
            const foreign = ["2026-08-11T120000Z", "2026-08-12T120000Z"];
            for (const name of foreign) {
                await mkdir(join(fixture.destination, name, "docs"), { recursive: true });
            }
            fixture.clock.now = new Date("2026-08-12T13:00:00Z");
            const { log, lines } = captureLogger("info");
            expect((await again(fixture, { logger: log }).prune()).targets[0]).toMatchObject({ errors: [], plan: { prune: [] } });
            expect(lines).toEqual([expect.stringMatching(/left 2 snapshots alone .* accepts them.*newest=2026-08-12T120000Z/)]);
            expect((await again(fixture).prune({ force: true })).targets[0].plan.prune).toEqual([foreign[0]]);
        });

        // There are only 50 reports. After that its own good backups were called foreign as well, in a warning that asks to
        // delete them, and nothing was pruned any more when the foreign ones had gone.
        it("its own backups stay its own next to foreign ones, however many runs ago they were made", async () => {
            let common = 1;
            const seams = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: common }) };
            const fixture = await kit({ target: { retention: { keepLast: 3 }, schedule: { interval: "hour", intervalCount: 1, at: "00:00", on: "mon", dayOfMonth: 1 } } });
            const engine = () => again(fixture, seams);
            const run = async (hours: number, minutes = 0) => {
                fixture.clock.now = new Date(Date.parse("2026-08-10T12:00:00Z") + hours * 3_600_000 + minutes * 60_000);
                return (await engine().run()).targets[0];
            };
            await run(0);
            const foreign = join(fixture.destination, "2026-08-10T123000Z");
            await mkdir(join(foreign, "docs"), { recursive: true });
            common = 10;
            expect(await run(1)).toMatchObject({ historyInsertion: { strangers: ["2026-08-10T123000Z"], previousCount: 1, count: 2 } });
            common = 1;
            for (let hour = 2; hour < REPORTS_KEPT + 10; hour += 1) {
                expect((await run(hour)).historyInsertion).toMatchObject({ strangers: ["2026-08-10T123000Z"] });
            }
            // The first one of all is no longer in any report.
            const late = join(fixture.destination, "2026-08-12T233000Z");
            await mkdir(join(late, "docs"), { recursive: true });
            common = 10;
            const found = await run(REPORTS_KEPT + 10);
            expect(found.historyInsertion).toMatchObject({ strangers: ["2026-08-10T123000Z", "2026-08-12T233000Z"], previousCount: REPORTS_KEPT + 10 });
            await rm(foreign, { recursive: true });
            await rm(late, { recursive: true });
            common = 1;
            expect(await run(REPORTS_KEPT + 11)).toMatchObject({ status: "success", error: null, historyInsertion: null });
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(3);
        });

        // The one that was there first lost its history: its retention took the snapshots of the other one for its newest.
        it.each([true, false])("both that write to one archive notice it, and nothing of either is deleted (%s first)", async (first) => {
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            const engine = (name: string, state: string): Backupkit => {
                const over = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) };
                const config = makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: join(fixture.root, state), targets: [{ ...fixture.target, name }] });
                return new Backupkit(config, { ...over, now: () => fixture.clock.now, runtimeDir: join(fixture.root, "run"), env: {}, hasTty: false,
                    logger: captureLogger("error").log, probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }) });
            };
            for (const day of ["01", "02"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await engine("web", "state").run();
            }
            const found: (string | null)[][] = [];
            for (const day of ["03", "04", "05"]) {
                for (const name of first ? ["db", "web"] : ["web", "db"]) {
                    fixture.clock.now = new Date(fixture.clock.now.getTime() + 1000);
                    fixture.clock.now = new Date(`2026-08-${day}T12:00:${name === "db" === first ? "00" : "01"}Z`);
                    const [report] = (await engine(name, name === "db" ? "state-db" : "state").run()).targets;
                    found.push([name, report.status, report.snapshot]);
                    expect(report.lastSuccessAt).toBeUndefined();
                }
            }
            // Every one of them is backed up in every window, and says that something is wrong once there is something to see.
            expect(found.map(([, , snapshot]) => snapshot)).not.toContain(null);
            expect(found.slice(2).map(([, status]) => status)).toEqual(["warning", "warning", "warning", "warning"]);
            // `web` deleted one of its own on the third day, before the other had come.
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(first ? 8 : 7);
        });

        // A state directory that takes nothing: the next `run` cannot know that this window has its backup, and made another.
        it.skipIf(process.getuid?.() === 0)("no run can be put on record: one backup in a window is still enough", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            const runs = join(fixture.stateDir, "runs", "web");
            await mkdir(runs, { recursive: true, mode: 0o700 });
            await chmod(runs, 0o500);
            await fixture.kit.run();
            const looks = vi.fn(async () => makeStats());
            const next = again(fixture, { transfer: savesFile, estimate: looks });
            expect((await next.run()).targets).toMatchObject([{ status: "skipped", reason: "window" }]);
            // The process that found out remembers it: a daemon asks every 30 seconds.
            expect((await next.run()).targets).toEqual([]);
            expect(looks).toHaveBeenCalledTimes(1);
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(1);
        });

        // The link dropped right after the snapshot was saved: that one is ours, and one a window is enough.
        it("a first backup that nobody could count is still the one of its window", async () => {
            const fixture = await kit();
            await again(fixture, { transfer: savesFile }).run();
            const [name] = await readdir(join(fixture.stateDir, "runs", "web"));
            const path = join(fixture.stateDir, "runs", "web", name);
            await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), completeCount: null }));
            fixture.clock.now = new Date("2026-08-10T12:00:01Z");
            expect((await again(fixture).status())[0]).toMatchObject({ due: false });
            expect((await again(fixture).run()).targets).toEqual([]);
            // Nor does it become the one of another target on a day that everything has changed.
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const changed = { transfer: savesFile, estimate: async () => makeStats({ filesTransferred: 10 }) };
            expect((await again(fixture, changed).run()).targets[0]).toMatchObject({ status: "success", error: null });
        });

        // Such as the folders for uploads that nobody has sent yet.
        it("a new target whose source has only folders so far is backed up, and says that there are no files, until there are", async () => {
            const fixture = await kit();
            const stats = { totalFiles: 3, folders: 3, filesTransferred: 0 };
            const seams = {
                estimate: async () => makeStats(stats),
                transfer: (async (params) => {
                    await mkdir(join(params.spec.dst.path, "incoming", "today"), { recursive: true });
                    return makeTransferResult({ stats: makeStats(stats) });
                }) as BackupkitDeps["transfer"],
            };
            for (const day of ["10", "11", "12"]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                expect((await again(fixture, seams).run()).targets[0]).toMatchObject({ status: "warning", error: expect.stringContaining("there were no files in the source") });
                expect((await again(fixture, seams).listSnapshots()).at(-1)?.caveat).toContain("EMPTY");
            }
            stats.totalFiles = 5;
            fixture.clock.now = new Date("2026-08-13T12:00:00Z");
            expect((await again(fixture, seams).run()).targets[0]).toMatchObject({ status: "success", error: null, contentCollapse: null });
            // And from here on they are gone again.
            stats.totalFiles = 3;
            fixture.clock.now = new Date("2026-08-14T12:00:00Z");
            expect((await again(fixture, seams).run()).targets[0]).toMatchObject({ status: "failed", reason: "content-collapse" });
        });

        // 90 of 100 dumps had gone, next to 100 folders that were still there.
        it("what has shrunk is told by the files, not by the folders, and by both next to a run of an earlier version", async () => {
            const fixture = await kit();
            const run = async (day: string, stats: { totalFiles: number; folders: number }) => {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                const seams = {
                    estimate: async () => makeStats(stats),
                    transfer: (async (params) => {
                        await savesFile(params);
                        return makeTransferResult({ stats: makeStats(stats) });
                    }) as BackupkitDeps["transfer"],
                };
                return (await again(fixture, seams).run()).targets[0];
            };
            expect(await run("10", { totalFiles: 201, folders: 101 })).toMatchObject({ status: "success" });
            expect(await run("11", { totalFiles: 111, folders: 101 })).toMatchObject({ status: "warning", contentCollapse: { previousFiles: 100, previousFolders: 101, files: 10 } });
            // They are back: the count that the shrink was compared with was handed on in the same way.
            expect(await run("12", { totalFiles: 151, folders: 101 })).toMatchObject({ status: "success", contentCollapse: null });
            const dir = join(fixture.stateDir, "runs", "web");
            for (const name of await readdir(dir)) {
                const report = JSON.parse(await readFile(join(dir, name), "utf8")) as TargetRunReport;
                await writeFile(join(dir, name), JSON.stringify({ ...report, stats: { ...report.stats, folders: undefined }, storedFiles: undefined }));
            }
            // Version 2.5.0 did not count them apart: 60 files and 50 folders are no shrink next to 151 of both.
            expect(await run("13", { totalFiles: 110, folders: 50 })).toMatchObject({ status: "success", contentCollapse: null });
            expect(await run("14", { totalFiles: 75, folders: 50 })).toMatchObject({ status: "warning", contentCollapse: { previousFiles: 60, files: 25 } });
        });

        // "there is NO successful backup on record", next to an archive with one of an hour ago.
        it("a dry run that finds the last backup in the archive says when it was, also when no report does", async () => {
            const fixture = await kit();
            await again(fixture, { transfer: savesFile }).run();
            await rm(join(fixture.stateDir, "runs"), { recursive: true });
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const estimate: BackupkitDeps["estimate"] = async ({ compare }) => makeStats({ filesTransferred: 1, totalFiles: compare === true ? 10 : 0 });
            const [report] = (await again(fixture, { estimate }).run({ dryRun: true })).targets;
            expect(report).toMatchObject({ status: "failed", reason: "content-collapse", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });

        it("a target with a new name goes on with its own archive", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 2 } } });
            for (const at of ["01", "02", "03"]) {
                fixture.clock.now = new Date(`2026-08-${at}T12:00:00Z`);
                const [report] = (await again(fixture, {}, at === "03" ? { name: "www" } : {}).run()).targets;
                expect(report).toMatchObject({ status: "success", error: null });
            }
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(2);
        });

        // Two servers behind one router: the second had "had its backup", and then lost what was on it.
        it("another port is another server", async () => {
            const over: Partial<ResolvedTarget> = { mode: "mirror", retention: null, minFree: null, direction: "push", jail: false };
            // With a key of its own, and nobody who loads it: the real one started an ssh-agent that outlived the test.
            const fixture = await kit({ target: over, ssh: "exit 1" });
            const seams = { ...source(10), probeRemote: async () => "3.2.7", loadKeysFn: async () => ({ sock: null, failures: new Map() }) };
            const on = async (port: number) =>
                again(fixture, seams, { ...over, dst: { kind: "remote", remote: { ...(await makeRemote(fixture.root)), port }, path: "/srv/www" } });
            await (await on(22)).run({ force: true });
            await (await on(2202)).run({ force: true });
            const archives = (await reports(fixture)).map(({ archive }) => archive);
            expect(archives).toEqual([expect.stringMatching(/^[^ ]+:\/srv\/www$/), expect.stringMatching(/^[^ ]+:\/srv\/www \(port 2202\)$/)]);
            expect((await (await on(2203)).status())[0].lastResult).toBeNull();
        });

        it("a moved mirror runs once, and is not refused", async () => {
            const over: Partial<ResolvedTarget> = { mode: "mirror", retention: null, minFree: null };
            const fixture = await kit({ target: over });
            await again(fixture, source(100)).run();
            const other = { ...over, ...(await elsewhere(fixture)) };
            await rm(join(fixture.root, "other"), { recursive: true });
            await rename(fixture.destination, join(fixture.root, "other"));
            // The source has shrunk since, and nobody compares that with the other copy.
            const moved = again(fixture, source(10), other);
            expect((await moved.run()).targets).toMatchObject([{ status: "success", error: null }]);
            expect((await moved.run()).targets).toEqual([]);
        });

        it("a new, empty one is filled without --force, and one that turned empty in its place is not", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await again(fixture, {}, await elsewhere(fixture)).run()).targets).toMatchObject([{ status: "success" }]);
            await rm(join(fixture.destination, "2026-08-10T120000Z"), { recursive: true });
            expect((await again(fixture).run()).targets).toMatchObject([{ status: "failed", error: expect.stringContaining("is its disk mounted?") }]);
        });

        it("has no say about a snapshot of the same second", async () => {
            const fixture = await kit();
            const over = await elsewhere(fixture);
            await again(fixture, { transfer: async (params) => {
                await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                return makeTransferResult({ skippedFiles: ["/a"] });
            } }).run();
            await again(fixture, {}, over).run();
            expect((await again(fixture).listSnapshots()).map(({ caveat }) => caveat)).toEqual(["NOT complete - missing /a"]);
            expect((await again(fixture, {}, over).listSnapshots()).map(({ caveat }) => caveat)).toEqual([null]);
        });
    });

    it.skipIf(process.getuid?.() === 0)("a backup that could not be put on record is still known once the older reports can be read again", async () => {
        const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null } });
        const daemon = again(fixture);
        const runs = join(fixture.stateDir, "runs", "web");
        /** Run on `day` with the reports in a folder of that `mode`. */
        const run = async (engine: Backupkit, day: number, mode: number, force: boolean): Promise<TargetRunReport> => {
            await chmod(runs, mode).catch(() => undefined);
            fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
            return (await engine.run({ force, targets: ["web"] })).targets[0];
        };
        expect((await run(again(fixture), 10, 0o700, true)).status).toBe("success");
        expect((await run(daemon, 11, 0o000, true)).status).toBe("failed");
        expect((await run(daemon, 12, 0o500, true)).status).toBe("success");
        (daemon as unknown as { deps: BackupkitDeps }).deps.transfer = badTransfer;
        expect(await run(daemon, 13, 0o500, false)).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-12T12:00:00.000Z" });
    });

    // `status` named a last backup that nobody could find in the archive.
    describe("a last backup whose snapshot is gone", () => {
        it("is not the last backup any more, and one of an unmounted archive is", async () => {
            const fixture = await kit();
            for (const day of [10, 12]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00.321Z`);
                await fixture.kit.run({ force: true });
            }
            const last = async (): Promise<string | null> => (await again(fixture).status())[0].lastSnapshot;
            expect(await last()).toBe("2026-08-12T120000Z");
            await rename(join(fixture.destination, "2026-08-12T120000Z"), join(fixture.root, "taken-away"));
            expect(await last()).toBe("2026-08-10T120000Z");
            await rename(join(fixture.destination, "2026-08-10T120000Z"), join(fixture.root, "this-too"));
            expect(await last()).toBe("2026-08-12T120000Z");
        });

        it("with nothing left but snapshots from a clock that was ahead, it is the newest of those, and not never", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } } });
            for (const day of [10, 20, 21]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await fixture.kit.run({ force: true });
            }
            expect((await fixture.kit.listSnapshots()).map(({ name }) => name)).toEqual(["2026-08-21T120000Z"]);
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            expect((await again(fixture).status())[0].lastSnapshot).toBe("2026-08-21T120000Z");
        });

        // Its snapshot had just got its name. `status` named the day before, and the scheduler waited before it tried again.
        it("one of a run that was killed right after it had saved it counts", async () => {
            const fixture = await kit({ deps: { transfer: savesFile } });
            await fixture.kit.run();
            const killed = makeReport({
                archive: fixture.destination, runId: "2026-08-11T120000Z_web", snapshot: "2026-08-11T120000Z", status: "failed", error: STOPPED_WHILE_SAVING,
                startedAt: "2026-08-11T12:00:00.000Z", finishedAt: "2026-08-11T12:00:09.000Z", lastSuccessAt: "2026-08-10T12:00:00.000Z",
            });
            await writeTargetReport(fixture.stateDir, killed);
            fixture.clock.now = new Date("2026-08-11T12:01:00Z");
            const row = async () => (await again(fixture).status())[0];
            // It never got its name: that is a failure.
            expect(await row()).toMatchObject({ lastSnapshot: "2026-08-10T120000Z", consecutiveFailures: 1, lastError: STOPPED_WHILE_SAVING });
            await mkdir(join(fixture.destination, "2026-08-11T120000Z", "docs"), { recursive: true });
            expect(await row()).toMatchObject({ lastSnapshot: "2026-08-11T120000Z", consecutiveFailures: 0, lastError: null, lastWarning: null });
            // What it could not copy is missing from it all the same.
            await writeTargetReport(fixture.stateDir, { ...killed, skippedFiles: ["docs/secret"], skippedCount: 1 });
            expect(await row()).toMatchObject({ consecutiveFailures: 0, lastError: null, lastWarning: "NOT complete - missing docs/secret" });
        });

        it("a process that saw it in the archive itself does not go on about it either", async () => {
            const fixture = await kit();
            for (const day of [10, 12]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await fixture.kit.run({ force: true });
            }
            // It is not due, and looks into the archive to know that.
            expect((await fixture.kit.run()).targets).toEqual([]);
            await rename(join(fixture.destination, "2026-08-12T120000Z"), join(fixture.root, "taken-away"));
            (fixture.kit as unknown as { deps: BackupkitDeps }).deps.transfer = badTransfer;
            expect((await fixture.kit.run({ force: true })).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });

        it("a process that is still running hears that another one has deleted it", async () => {
            const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" };
            const fixture = await kit();
            const archive = join(fixture.root, "server");
            await writeFile(join(fixture.root, "ssh"), `#!/bin/sh\ncd '${fixture.root}'\nfor last; do :; done; eval "$last"\n`, { mode: 0o700 });
            await mkdir(archive);
            const push: Partial<ResolvedTarget> = { direction: "push", jail: false, destination: archive, dst: { kind: "remote", remote, path: archive } };
            const daemon = again(fixture, {}, push);
            for (const day of [10, 12]) {
                fixture.clock.now = new Date(`2026-08-${day}T12:00:00Z`);
                await daemon.run({ force: true });
            }
            // The clock was two days ahead, and is right again.
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            expect((await again(fixture, {}, push).prune({ force: true })).targets[0].plan.prune).toEqual(["2026-08-12T120000Z"]);
            fixture.clock.now = new Date("2026-08-13T12:00:00Z");
            const failing = daemon as unknown as { deps: BackupkitDeps };
            failing.deps.transfer = badTransfer;
            expect((await daemon.run({ force: true })).targets[0]).toMatchObject({ status: "failed", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
        });
    });

    describe("the last-success date", () => {
        // The state directory was wiped, or is a new host's: the archive still knows.
        it("comes from the archive when no report has it", async () => {
            const fixture = await kit({ deps: { transfer: badTransfer } });
            await mkdir(join(fixture.destination, "2026-08-09T030000Z"));
            for (const plant of [false, true]) {
                if (plant) {
                    // Or a clock that was wrong: never "the last backup".
                    await mkdir(join(fixture.destination, "2029-01-01T000000Z"));
                }
                const [failed] = (await fixture.kit.run({ targets: ["web"] })).targets;
                expect(failed).toMatchObject({ status: "failed", reason: plant ? "clock-skew" : null, lastSuccessAt: "2026-08-09T03:00:00.000Z" });
                expect((await fixture.kit.status())[0].lastSuccessAt).toBe("2026-08-09T03:00:00.000Z");
            }
            await rm(join(fixture.destination, "2029-01-01T000000Z"), { recursive: true });
            // Not when it has other files than this source.
            await rm(join(fixture.stateDir, "runs"), { recursive: true, force: true });
            const other = again(fixture, { transfer: badTransfer, estimate: async () => makeStats({ filesTransferred: 10 }) });
            expect((await other.run()).targets).toMatchObject([{ status: "failed", lastSuccessAt: null }]);
            expect((await other.status())[0]).toMatchObject({ lastSnapshot: "2026-08-09T030000Z", lastSuccessAt: null });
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

    // `prune` leaves them alone when there is nothing else, and says to move them
    // away. When their day came, their reports were the newest again.
    describe("snapshots dated in the future that somebody moved away", () => {
        const ahead = new Date("2026-08-20T12:00:00Z");

        it("their runs are forgotten as soon as a backup succeeds", async () => {
            const fixture = await kit();
            fixture.clock.now = ahead;
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:00:00Z");
            expect((await again(fixture).run({ force: true })).targets[0].reason).toBe("clock-skew");
            const recorded = async () => (await reports(fixture)).map(({ snapshot, status }) => [snapshot, status]);
            expect(await recorded()).toEqual([[null, "failed"], ["2026-08-20T120000Z", "success"]]);
            await rm(join(fixture.destination, "2026-08-20T120000Z"), { recursive: true });
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            await again(fixture).run({ targets: ["web"], force: true });
            expect(await recorded()).toEqual([[null, "failed"], ["2026-08-10T130000Z", "success"]]);
            expect((await reports(fixture))[0].lastSuccessAt ?? null).toBeNull();
            fixture.clock.now = new Date("2026-08-20T13:00:00Z");
            expect((await again(fixture).status())[0]).toMatchObject({ lastSnapshot: "2026-08-10T130000Z", due: true });
        });

        it("one that is still in the archive keeps its report", async () => {
            const fixture = await kit();
            await fixture.kit.run({ force: true });
            const [good] = await reports(fixture);
            const list = vi.fn(async () => ["2026-08-20T120000Z"]);
            const over = { ...good, startedAt: ahead.toISOString(), finishedAt: ahead.toISOString() };
            const read = [good, { ...over, snapshot: "2026-08-20T120000Z", runId: "2026-08-20T120000Z_web" }];
            await writeTargetReport(fixture.stateDir, read[1]);
            await forgetAhead(fixture.stateDir, read, fixture.clock.now, list);
            expect(await reports(fixture)).toHaveLength(2);
            // And without one, the archive is not asked: on a server that is a connection.
            await forgetAhead(fixture.stateDir, [good], fixture.clock.now, list);
            expect(list).toHaveBeenCalledTimes(1);
        });

        // Inside the window of its date, a running `start` went on believing in it
        // until the next window: four days on a weekly schedule.
        it("`prune --force` in another process, and a running start backs up at once", async () => {
            const fixture = await kit({ deps: { tickMs: 5 } });
            fixture.clock.now = new Date("2026-08-09T12:00:00Z");
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T20:00:00Z");
            await fixture.kit.run({ force: true });
            fixture.clock.now = new Date("2026-08-10T12:00:00Z");
            const daemon = again(fixture, { tickMs: 5 });
            const loop = daemon.start();
            // Until it has seen the wrong one, and has asked the archive once more.
            const seen = daemon as unknown as { scheduler: { dated: Map<string, string>; newestCache: Map<string, Date> } | null };
            await vi.waitFor(() => expect([seen.scheduler?.dated.size, seen.scheduler?.newestCache.size]).toEqual([1, 1]), 30_000);
            expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z")).sort()).toEqual(["2026-08-09T120000Z", "2026-08-10T200000Z"]);
            expect((await again(fixture).prune({ force: true })).targets[0].plan.prune).toEqual(["2026-08-10T200000Z"]);
            await vi.waitFor(async () => expect((await readdir(fixture.destination)).filter((name) => name.endsWith("Z")).sort()).toEqual(["2026-08-09T120000Z", "2026-08-10T120000Z"]), 30_000);
            await daemon.stop();
            await loop;
        });

        // Its success does not say that the clock is right: nothing there has a date. One
        // run before the clock was set, and `status` forgot every backup since last year.
        it("a mirror forgets no run", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null } });
            fixture.clock.now = ahead;
            await fixture.kit.run({ force: true, targets: ["web"] });
            fixture.clock.now = new Date("2026-08-10T12:00:00Z");
            const { log, lines } = captureLogger("warn");
            expect((await again(fixture, { logger: log }).run({ force: true })).targets[0].status).toBe("success");
            expect(lines).toEqual([]);
            expect((await reports(fixture)).map(({ startedAt }) => startedAt)).toEqual(["2026-08-10T12:00:00.000Z", ahead.toISOString()]);
        });
    });

    // The reports of the mirror counted as backups of the snapshots: "already backed
    // up" for the rest of the window, then "the archive is EMPTY" for ever.
    describe("a target whose mode is changed, in the same folder", () => {
        const mirror = { mode: "mirror" as const, retention: null, minFree: null };

        it.each([true, false])("a mirror that becomes snapshots starts at once, and has no backup until then (reports of 2.5.0: %s)", async (old) => {
            const fixture = await kit({ target: mirror });
            await fixture.kit.run();
            for (const report of old ? await reports(fixture) : []) {
                await writeTargetReport(fixture.stateDir, { ...report, mode: undefined });
            }
            const now = { mode: "snapshot" as const, retention: { keepLast: 2 } };
            expect((await again(fixture, {}, now).status())[0]).toMatchObject({ lastSnapshot: null, lastSuccessAt: null, due: true });
            expect((await again(fixture, {}, now).run()).targets).toMatchObject([{ status: "success", snapshot: "2026-08-10T120000Z" }]);
            expect((await again(fixture, {}, now).status())[0]).toMatchObject({ lastSnapshot: "2026-08-10T120000Z", due: false });
        });

        it("snapshots that become a mirror are no copy of it, and count again when it was refused", async () => {
            const fixture = await kit();
            await fixture.kit.run();
            expect((await again(fixture, {}, mirror).status())[0]).toMatchObject({ lastSuccessAt: null, due: true });
            // Refused, so it changes nothing.
            fixture.clock.now = new Date("2026-08-10T13:00:00Z");
            expect((await again(fixture, { estimate: async () => makeStats({ totalFiles: 0 }) }, mirror).run()).targets).toMatchObject([{ status: "failed", mode: "mirror" }]);
            expect((await fixture.kit.status())[0]).toMatchObject({ lastSnapshot: "2026-08-10T120000Z", lastSuccessAt: "2026-08-10T12:00:00.000Z", due: false });
            expect((await reports(fixture)).map((report) => report.mode).sort()).toEqual(["mirror", "snapshot"]);
        });

        it("what is put on record before old snapshots are deleted has the mode as well", async () => {
            const fixture = await kit({ target: { retention: { keepLast: 1 } } });
            await fixture.kit.run();
            fixture.clock.now = new Date("2026-08-11T12:00:00Z");
            const during: unknown[] = [];
            const remove = vi.spyOn(LocalSnapshotStore.prototype, "remove").mockImplementation(async () => {
                during.push(...(await reports(fixture)).map((report) => report.mode));
            });
            try {
                await again(fixture).run();
            } finally {
                remove.mockRestore();
            }
            expect(during).toEqual(["snapshot", "snapshot"]);
        });
    });

    // `check` said that all was well, and the run after it that the archive is EMPTY.
    describe("check: a destination that is empty while there was a backup in it", () => {
        const emptied = async (over: Partial<ResolvedTarget>) => {
            const fixture = await kit({ target: over });
            await again(fixture, { transfer: async (params) => (await mkdir(join(params.spec.dst.path, "docs"), { recursive: true }), makeTransferResult()) }).run();
            await rm(fixture.destination, { recursive: true });
            await mkdir(fixture.destination, { mode: 0o700 });
            return fixture;
        };

        it.each([{}, { mode: "mirror" as const, retention: null, minFree: null }])("is an error (%j)", async (over) => {
            const fixture = await emptied(over);
            const { ok, errors } = await again(fixture).check();
            expect([ok, errors]).toEqual([false, [expect.stringMatching(/^target web: .* is EMPTY, but this target was last backed up 2026-08-10T12:00:00Z - is its disk mounted\?/)]]);
        });

        // The disk of the archive had died. `--force` began a new one, as the message says, a dropped link cut the first copy off,
        // and every run after it said again that the archive is empty, until somebody typed `--force` once more.
        describe.each(["disk", "server"])("and somebody begins a new one with --force (%s)", (where) => {
            /** What a cut-off copy leaves. */
            const cut: BackupkitDeps["transfer"] = async (params) => {
                await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
                throw new TransferError("link down (exit 10)", { exitCode: 10, retriable: true, stderrTail: "" });
            };
            const seams = { transfer: savesFile, probeRemote: async () => "3.2.7", loadKeysFn: async () => ({ sock: null, failures: new Map() }) };

            /** An archive that was backed up to and is empty now, and the engine for it. */
            async function start(target: Partial<ResolvedTarget> = {}) {
                const fixture = await kit({ target });
                await writeFile(join(fixture.root, "ssh"), '#!/bin/sh\nfor last; do :; done; eval "$last"\n', { mode: 0o755 });
                const remote = await makeRemote(fixture.root);
                const over = { ...target, ...(where === "server" ? { dst: { kind: "remote" as const, remote, path: fixture.destination }, direction: "push" as const, jail: false as const } : {}) };
                const { log, lines } = captureLogger("warn");
                const kitOf = (deps: Partial<BackupkitDeps> = {}) => again(fixture, { ...seams, logger: log, ...deps }, over);
                const at = (hour: number): void => void (fixture.clock.now = new Date(Date.UTC(2026, 7, 11, hour)));
                const run = async (deps: Partial<BackupkitDeps> = {}, options = {}) => (await kitOf(deps).run({ force: true, ...options })).targets[0];
                expect(await run()).toMatchObject({ status: "success" });
                await rename(fixture.destination, `${fixture.destination}-old`);
                await mkdir(fixture.destination, { mode: 0o700 });
                /** Whether `check` says that it is empty. */
                const isRefused = async (): Promise<boolean> => {
                    const kit = kitOf();
                    // `check` goes by the list of servers.
                    Object.assign((kit as unknown as { config: { remotes: Record<string, ResolvedRemote> } }).config.remotes, where === "server" ? { [remote.name]: remote } : {});
                    return (await kit.check()).errors.some((line) => line.includes("is EMPTY, but this target was last backed up"));
                };
                return { fixture, run, at, lines, isRefused, kitOf };
            }
            const empty = { status: "failed", error: expect.stringContaining("is EMPTY, but this target was last backed up") as string };

            it("the runs after it go on with it, without --force", async () => {
                const { fixture, run, at, isRefused } = await start();
                at(1);
                expect([await run(), await isRefused()]).toEqual([expect.objectContaining(empty), true]);
                at(2);
                expect(await run({ transfer: cut }, { targets: ["web"] })).toMatchObject({ status: "failed", startedOver: true });
                at(3);
                expect([await isRefused(), await run({ transfer: cut })]).toEqual([false, expect.objectContaining({ status: "failed", error: expect.stringContaining("link down") as string, startedOver: true })]);
                at(4);
                expect(await run()).toMatchObject({ status: "success", startedOver: true });
                expect((await readdir(fixture.destination)).filter((name) => !name.startsWith("."))).toEqual(["2026-08-11T040000Z"]);
                // And that was the end of it: with this one gone as well, somebody has to look again.
                at(5);
                expect((await run({ transfer: cut }, { targets: ["web"] })).startedOver).toBeUndefined();
                await rm(join(fixture.destination, "2026-08-11T040000Z"), { recursive: true });
                at(6);
                expect([await isRefused(), await run()]).toEqual([true, expect.objectContaining(empty)]);
            });

            // The backup of this week was on the disk that died, and for the rest of the week: "Nothing to do", "ready", and
            // "this schedule window has its backup".
            it("also in a schedule window that had its backup in the old one", async () => {
                const { fixture, run, kitOf, lines } = await start();
                fixture.clock.now = new Date("2026-08-10T13:00:00Z");
                expect(await run({ transfer: cut }, { targets: ["web"] })).toMatchObject({ status: "failed", startedOver: true });
                expect(lines.at(-1)).toMatch(/not backed up this time, next try in 15m .*nextAttemptAt=2026-08-10T13:15:00Z/);
                fixture.clock.now = new Date("2026-08-10T13:05:00Z");
                const [row] = await kitOf().status();
                expect(row).toMatchObject({ due: true, overdue: true, lastSuccessAt: "2026-08-10T12:00:00.000Z", nextDueAt: "2026-08-10T13:15:00.000Z" });
                // As after any other failure it waits first, and says so.
                expect((await kitOf().run()).targets).toMatchObject([{ status: "skipped", reason: "backoff" }]);
                fixture.clock.now = new Date("2026-08-10T13:20:00Z");
                expect((await kitOf().run()).targets).toMatchObject([{ status: "success", snapshot: "2026-08-10T132000Z" }]);
                expect((await kitOf().run()).targets).toEqual([]);
                expect((await kitOf().status())[0]).toMatchObject({ due: false, overdue: false });
                // Nothing tries this one again before the next window.
                fixture.clock.now = new Date("2026-08-10T13:30:00Z");
                expect(await run({ transfer: cut })).toMatchObject({ status: "failed" });
                expect(lines.at(-1)).toContain("not backed up this time, but this schedule window has its backup - last successful backup was");
                expect(lines.at(-1)).not.toContain("nextAttemptAt");
            });

            it("a stopped one is gone on with at once, unless the old archive is back", async () => {
                const { fixture, run, kitOf } = await start();
                const stopped: BackupkitDeps["transfer"] = async (params) => {
                    void engine.stop();
                    return cut(params);
                };
                const engine = kitOf({ transfer: stopped });
                fixture.clock.now = new Date("2026-08-10T13:00:00Z");
                expect((await engine.run({ force: true, targets: ["web"] })).targets).toMatchObject([{ status: "aborted", startedOver: true }]);
                await rename(fixture.destination, `${fixture.destination}-new`);
                await rename(`${fixture.destination}-old`, fixture.destination);
                expect((await kitOf().run()).targets).toEqual([]);
                expect((await kitOf().status())[0]).toMatchObject({ due: false });
                // The new disk is known by its folder. On a server the backups are where they were seen last, and it has to be asked for again.
                await rename(fixture.destination, `${fixture.destination}-old`);
                await rename(`${fixture.destination}-new`, fixture.destination);
                fixture.clock.now = new Date("2026-08-10T14:00:00Z");
                expect((await kitOf().run()).targets).toMatchObject(where === "disk" ? [{ status: "success", startedOver: true }] : []);
                fixture.clock.now = new Date("2026-08-11T13:00:00Z");
                expect(await run()).toMatchObject(where === "disk" ? { status: "success" } : empty);
            });

            it("a run that finds the backup of this window in the old archive says no more that there is a new one", async () => {
                const { fixture, run, kitOf } = await start();
                fixture.clock.now = new Date("2026-08-10T13:00:00Z");
                await run({ transfer: cut }, { targets: ["web"] });
                fixture.clock.now = new Date("2026-08-10T13:20:00Z");
                // It is mounted while the run starts.
                const probeRsync = async (): Promise<{ bin: string; version: string }> => {
                    await rename(fixture.destination, `${fixture.destination}-new`);
                    await rename(`${fixture.destination}-old`, fixture.destination);
                    return { bin: "/usr/bin/rsync", version: "3.4.4" };
                };
                const { targets } = await kitOf({ probeRsync }).run();
                expect(targets.map(({ reason, startedOver }) => [reason, startedOver])).toEqual([["window", undefined]]);
            });

            // The server refused the key for a month, and after that the archive was "EMPTY" until another --force.
            it("also after more failures than reports are kept", async () => {
                const { fixture, run, isRefused } = await start();
                fixture.clock.now = new Date("2026-08-10T13:00:00Z");
                await run({ transfer: cut }, { targets: ["web"] });
                const refused = async (): Promise<never> => Promise.reject(new SshError("key refused", { retriable: false }));
                for (let at = 0; at < REPORTS_KEPT + 1; at += 1) {
                    fixture.clock.now = new Date(fixture.clock.now.getTime() + 60_000);
                    const { status, error } = await run(where === "server" ? { probeRemote: refused } : { probeRsync: refused });
                    expect([status, error]).toEqual(["failed", expect.stringContaining("key refused")]);
                }
                fixture.clock.now = new Date("2026-08-11T13:00:00Z");
                expect([await isRefused(), await run()]).toEqual([false, expect.objectContaining({ status: "success" })]);
            });

            // The disk before it was full as well, and one report says that for as long as it lasts.
            it("also when there was no room on the old one, nor on this one", async () => {
                const { fixture, kitOf } = await start({ minFree: { kind: "bytes", bytes: 1000 } });
                /** With this much room. */
                const pass = async (free: number, options = {}) => {
                    const spies = [LocalSnapshotStore, RemoteSnapshotStore].map((store) => vi.spyOn(store.prototype, "freeBytes").mockResolvedValue(free));
                    fixture.clock.now = new Date(fixture.clock.now.getTime() + 3_600_000);
                    const [report] = (await kitOf().run({ force: true, ...options })).targets;
                    spies.forEach((spy) => spy.mockRestore());
                    return report;
                };
                await writeTargetReport(fixture.stateDir, { ...(await reports(fixture))[0], runId: "2026-08-10T120500Z_web", startedAt: "2026-08-10T12:05:00.000Z", finishedAt: "2026-08-10T12:05:00.000Z", snapshot: null, status: "skipped", reason: "disk-low", lastSuccessAt: "2026-08-10T12:00:00.000Z" });
                // With nothing copied yet, a server has to be asked for again.
                const options = where === "server" ? { targets: ["web"] } : {};
                for (const how of [{ targets: ["web"] }, options, options]) {
                    expect(await pass(1, how)).toMatchObject({ status: "skipped", reason: "disk-low", startedOver: true });
                }
                expect(await pass(1e9, options)).toMatchObject({ status: "success" });
                // The one before it, that of the new one, and nothing for the repeats.
                expect((await reports(fixture)).filter(({ reason }) => reason === "disk-low")).toHaveLength(2);
            });

            it("an unfinished snapshot alone does not say that somebody did", async () => {
                const { fixture, run, at, isRefused } = await start();
                await mkdir(join(fixture.destination, "2026-08-09T120000Z.partial"));
                at(1);
                expect([await isRefused(), await run()]).toEqual([true, expect.objectContaining(empty)]);
                // It has the name of that run now.
                at(2);
                expect([await isRefused(), await run()]).toEqual([true, expect.objectContaining(empty)]);
            });

            it("not when that disk is away as well", async (context) => {
                const { fixture, run, at, isRefused } = await start();
                // In a container, or in memory: a folder with another number can be the same one there.
                context.skip(where === "disk" && !(await keepsNumbers(fixture.destination)));
                at(1);
                await run({ transfer: cut }, { targets: ["web"] });
                await rename(fixture.destination, `${fixture.destination}-new`);
                await mkdir(join(fixture.destination, ...(where === "disk" ? ["2026-08-09T120000Z.partial"] : [])), { recursive: true, mode: 0o700 });
                await chmod(fixture.destination, 0o700);
                at(2);
                expect([await isRefused(), await run()]).toEqual([true, expect.objectContaining(empty)]);
            });

            it("before anything was copied it is known by its folder, and a server has to be asked for again", async () => {
                const { run, at, isRefused } = await start({ minFree: { kind: "bytes", bytes: 1 } });
                at(1);
                const away = { estimate: async (): Promise<never> => Promise.reject(new TransferError("no route to host", { exitCode: 255, retriable: true, stderrTail: "" })) };
                expect(await run(away, { targets: ["web"] })).toMatchObject({ status: "failed", startedOver: true });
                at(2);
                expect([await isRefused(), await run()]).toEqual(where === "disk" ? [false, expect.objectContaining({ status: "success" })] : [true, expect.objectContaining(empty)]);
            });
        });

        describe("and somebody begins a new copy of a mirror with --force", () => {
            const mirror = { mode: "mirror" as const, retention: null, minFree: null };
            const estimate: BackupkitDeps["estimate"] = async ({ spec }) => makeStats({ entries: 10, createdFiles: (await readdir(spec.dst.path)).length === 0 ? 9 : 0 });

            /** A mirror whose disk was exchanged for an empty one in the window of its last run; `over` is for the run that begins with it. */
            async function start(over: (fixture: KitFixture) => Partial<BackupkitDeps>) {
                const fixture = await kit({ target: mirror });
                await writeFile(join(fixture.destination, "file"), "x");
                expect((await again(fixture, { estimate }).run()).targets).toMatchObject([{ status: "success" }]);
                await rename(fixture.destination, `${fixture.destination}-old`);
                await mkdir(fixture.destination, { mode: 0o700 });
                fixture.clock.now = new Date("2026-08-10T13:00:00Z");
                expect((await again(fixture, { estimate }).run()).targets).toEqual([]);
                const { targets } = await again(fixture, { estimate, ...over(fixture) }).run({ force: true, targets: ["web"] });
                fixture.clock.now = new Date("2026-08-10T13:20:00Z");
                return { fixture, first: targets[0] };
            }

            it("one that was cut off is due at once", async () => {
                const { fixture, first } = await start(() => ({
                    transfer: async ({ spec }) => {
                        await writeFile(join(spec.dst.path, "file"), "x");
                        throw new TransferError("link down (exit 10)", { exitCode: 10, retriable: true, stderrTail: "" });
                    },
                }));
                expect(first).toMatchObject({ status: "failed", startedOver: true });
                expect((await again(fixture).status())[0]).toMatchObject({ due: true, overdue: true });
                const { targets } = await again(fixture, { estimate }).run();
                expect(targets.map(({ status, startedOver }) => [status, startedOver])).toEqual([["success", undefined]]);
                expect((await again(fixture, { estimate }).run()).targets).toEqual([]);
            });

            // The service began with a second rsync, which deleted the unfinished files of the first.
            it("not while it goes on, but when it was killed", async () => {
                let during: unknown[] = [];
                const { fixture, first } = await start((own) => ({
                    transfer: async () => {
                        during = [(await again(own, { estimate }).run()).targets, (await again(own).status())[0].due, (await reports(own)).at(-1)];
                        return makeTransferResult();
                    },
                }));
                expect(during).toEqual([[], false, expect.objectContaining({ reason: "unfinished", startedOver: true, by: expect.objectContaining({ pid: process.pid }) as unknown })]);
                expect(first).toMatchObject({ status: "success" });
                expect(first.by).toBeUndefined();
                // As it was then, of a process that is gone: its number is that of another one by now.
                const old = "Mon Jan  1 00:00:00 2001";
                for (const by of [{ pid: process.pid, pidStartTime: old, pidStartTimeUtc: old }, undefined]) {
                    await writeTargetReport(fixture.stateDir, { ...(during[2] as TargetRunReport), by });
                    expect((await again(fixture).status())[0].due).toBe(true);
                }
                // With the state directory full at its end, a run of the scheduler stays like that, and the scheduler goes on. Only the newest one counts.
                await writeTargetReport(fixture.stateDir, during[2] as TargetRunReport);
                expect((await again(fixture).status())[0].due).toBe(false);
                const later = { ...(during[2] as TargetRunReport), runId: "2026-08-10T131500Z_web", startedAt: "2026-08-10T13:15:00.000Z", finishedAt: "2026-08-10T13:16:00.000Z" };
                await writeTargetReport(fixture.stateDir, { ...later, status: "failed", reason: null, error: "no answer", by: undefined });
                expect((await again(fixture).status())[0].due).toBe(true);
            });
        });

        // "failed 2 times in a row, next try in 30m", said the log of the first one, and `status` said 1.
        it("a snapshot that could not get its name is one failure", async () => {
            const { log, lines } = captureLogger("warn");
            const fixture = await kit();
            const promote = vi.spyOn(LocalSnapshotStore.prototype, "promote").mockRejectedValue(new Error("EIO"));
            try {
                expect((await again(fixture, { transfer: savesFile, logger: log }).run({ force: true })).targets[0].status).toBe("failed");
            } finally {
                promote.mockRestore();
            }
            expect(lines.join("\n")).not.toContain("in a row");
            expect((await again(fixture).status())[0].consecutiveFailures).toBe(1);
        });

        it("also with the `.DS_Store` that Finder leaves, unless it is the very folder of the mirror", async () => {
            const mirror = { mode: "mirror" as const, retention: null, minFree: null };
            const fixture = await emptied(mirror);
            await writeFile(join(fixture.destination, ".DS_Store"), "");
            expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/is EMPTY, but this target was last backed up/)]);
            const [report] = await reports(fixture);
            const { ino, birthtimeNs } = await stat(fixture.destination, { bigint: true });
            await writeTargetReport(fixture.stateDir, { ...report, folders: [`${ino}:${birthtimeNs} ${report.folders?.[0].split(" ")[1]}`] });
            expect((await again(fixture).check()).errors).toEqual([]);
            // The bare mount point can have been mirrored to as well, before its disk was there.
            await writeTargetReport(fixture.stateDir, { ...report, folders: ["1:1 /src", `${ino}:${birthtimeNs} ${report.folders?.[0].split(" ")[1]}`] });
            expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/is EMPTY, but this target was last backed up/)]);
        });

        // It said that the archive was EMPTY, and how to start a new one.
        it.skipIf(process.getuid?.() === 0)("one that this user may not read, or not write to, is not empty", async () => {
            const fixture = await emptied({});
            await mkdir(join(fixture.destination, "2026-08-10T120000Z"));
            for (const mode of [0o000, 0o300, 0o500]) {
                await chmod(fixture.destination, mode);
                expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/^target web: .*permission denied/)]);
            }
            await chmod(fixture.destination, 0o700);
            expect((await again(fixture).check()).errors).toEqual([]);
        });

        // Its first run began on the disk that is away now, and never ended.
        it.each([{}, { mode: "mirror" as const, retention: null, minFree: null }])("is one as well when an earlier run had only begun to fill it (%j)", async (over) => {
            const fixture = await kit({ target: over });
            await again(fixture, { transfer: badTransfer }).run();
            expect((await again(fixture).check()).errors).toEqual([]);
            const [report] = await reports(fixture);
            await writeTargetReport(fixture.stateDir, { ...report, folders: ["1:1 /src"] });
            const there = keepsNumbers(fixture.destination);
            const says = [expect.stringMatching(/^target web: .* is EMPTY, but an earlier run had begun to fill it - is its disk mounted\?/)];
            expect((await again(fixture).check()).errors).toEqual((await there) ? says : []);
            // What is left of the run is the proof that this is the disk.
            await mkdir(join(fixture.destination, "2026-08-10T120000Z.partial"));
            expect((await again(fixture).check()).errors).toEqual([]);
        });

        // The source has a top folder that nobody may write in, so its copy has as well, and every run succeeds.
        it.skipIf(process.getuid?.() === 0)("a mirror whose top folder nobody may write in is no error, when it is this user's", async () => {
            const fixture = await emptied({ mode: "mirror", retention: null, minFree: null });
            await writeFile(join(fixture.destination, "file"), "x");
            await chmod(fixture.destination, 0o555);
            expect((await again(fixture).check()).errors).toEqual([]);
            const uid = process.getuid?.() as number;
            vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(uid + 1);
            try {
                expect((await again(fixture).check()).errors).toEqual(expect.arrayContaining([expect.stringMatching(/permission denied/)]));
            } finally {
                vi.restoreAllMocks();
                await chmod(fixture.destination, 0o700);
            }
        });

        it("is a warning for a target that is disabled", async () => {
            const fixture = await emptied({});
            const { log, lines } = captureLogger("info");
            expect((await again(fixture, { logger: log }, { enabled: false }).check()).errors).toEqual([]);
            expect(lines).toEqual([expect.stringMatching(/WARN .*disabled target could not be used now.*is EMPTY/)]);
        });

        it.skipIf(process.getuid?.() === 0)("a history that cannot be read is an error of that target, and ends no check", async () => {
            const fixture = await emptied({});
            await chmod(join(fixture.stateDir, "runs", "web"), 0o000);
            expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/^target web: .*(EACCES|permission|read)/i)]);
            await chmod(join(fixture.stateDir, "runs", "web"), 0o700);
        });

        it("is right for a mirror of a source without files", async () => {
            const fixture = await emptied({ mode: "mirror", retention: null, minFree: null });
            for (const report of await reports(fixture)) {
                await writeTargetReport(fixture.stateDir, { ...report, stats: makeStats({ totalFiles: 1 }) as unknown as TargetRunReport["stats"] });
            }
            expect((await again(fixture).check()).errors).toEqual([]);
        });

        // Right after the upgrade: the snapshots can be those of its source, an archive.
        it.each([[undefined, 0], ["/elsewhere", 1]])("snapshots in a mirror that 2.5.0 may have made are no error (run after it at: %s)", async (archive, errors) => {
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null } });
            await mkdir(join(fixture.destination, "2026-08-01T120000Z"));
            await writeTargetReport(fixture.stateDir, makeReport({ runId: "2026-08-08T120000Z_web", snapshot: null, finishedAt: "2026-08-08T12:00:00.000Z" }));
            if (archive !== undefined) {
                await writeTargetReport(fixture.stateDir, makeReport({ runId: "2026-08-09T120000Z_web", snapshot: null, archive, mode: "mirror", finishedAt: "2026-08-09T12:00:00.000Z" }));
            }
            expect((await again(fixture).check()).errors).toHaveLength(errors);
        });

        // `check` said that all was well, and the next run of the mirror was refused.
        it("snapshots that were made in a mirror since its last run are an error, older ones are not", async () => {
            const fixture = await kit({ target: { mode: "mirror", retention: null, minFree: null } });
            await writeTargetReport(fixture.stateDir, makeReport({
                mode: "mirror", archive: fixture.destination, snapshot: null, finishedAt: "2026-08-09T12:00:00.000Z",
                attempts: [{ exitCode: 0, class: "ok", durationMs: 1, stderrTail: "" }],
            }));
            await mkdir(join(fixture.destination, "2026-08-01T120000Z"));
            expect((await again(fixture).check()).errors).toEqual([]);
            await mkdir(join(fixture.destination, "2026-08-10T000000Z"));
            expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/^target web: there is 1 snapshot in .*, and a mirror deletes what the source does not have/)]);
            await mkdir(join(fixture.destination, "2026-08-10T010000Z"));
            expect((await again(fixture).check()).errors).toEqual([expect.stringMatching(/there are 2 snapshots in /)]);
        });

        it("is right for a target that was never backed up", async () => {
            expect((await (await kit()).kit.check()).errors).toEqual([]);
        });
    });

    // `status` showed `warning`, and no reason.
    it.each([{ mode: "snapshot" as const }, { mode: "mirror" as const, retention: null, minFree: null }])("what is wrong with a copy is on record and in status (%j)", async (over) => {
        const fixture = await kit({ target: over });
        const flawed: BackupkitDeps["transfer"] = async (params) => {
            await mkdir(join(params.spec.dst.path, "docs"), { recursive: true });
            return makeTransferResult({ status: "warning", flaws: ["owners are not in this backup", "some times were not copied"] });
        };
        const said = "owners are not in this backup; some times were not copied";
        expect((await again(fixture, { transfer: flawed }).run({ force: true, targets: ["web"] })).targets).toMatchObject([{ status: "warning", error: said }]);
        expect((await again(fixture).status())[0]).toMatchObject({ lastResult: "warning", lastWarning: said, lastError: null });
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
        fixture.clock.now = new Date("2026-08-09T12:00:00Z");
        await again(fixture, { transfer: savesFile }, { minFree: null }).run();
        fixture.clock.now = new Date("2026-08-10T12:00:00Z");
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
        await mkdir(join(fixture.destination, "2026-08-10T120500Z", "docs"), { recursive: true });
        fixture.clock.now = new Date("2026-08-10T12:10:00Z");
        const pipeline = (fixture.kit as unknown as { runOne(t: ResolvedTarget, o: object): Promise<TargetRunReport> }).runOne.bind(fixture.kit);
        expect((await pipeline(fixture.target, {})).reason).toBe("window");
        fixture.clock.now = new Date("2026-08-11T00:00:00Z");
        expect((await fixture.kit.run()).targets[0].reason).toBe("disk-low");
        expect(announced()).toBe(2);
    });

    // The backup it was kept from was made by somebody else, so no run of ours ended
    // the episode. The next lock, or full disk, then left no report at all, and
    // `status` went on saying `success` with 0 failures.
    describe.each([
        ["lock-held", "the archive is locked"],
        ["disk-low", "not enough free disk space"],
    ] as const)("an episode of %s that ended with somebody else's backup", (reason, line) => {
        it.each(["one-shot runs of one process", "the daemon"])("is over, so the next one is on record too: %s", async (who) => {
            const { log, lines } = captureLogger("info");
            const fixture = await kit({
                target: reason === "disk-low" ? { minFree: { kind: "bytes", bytes: Number.MAX_SAFE_INTEGER } } : {},
                deps: { logger: log, tickMs: 5 },
            });
            if (reason === "lock-held") {
                const lock = join(fixture.destination, ".backupkit.lock");
                await mkdir(lock);
                const meta = { pid: 7, pidStartTime: "x", hostname: "another-host", createdAt: new Date().toISOString() };
                await writeFile(join(lock, "meta"), JSON.stringify(meta));
            }
            const daemon = who === "the daemon" ? fixture.kit.start() : null;
            const state = fixture.kit as unknown as { lockHeldBy: Map<string, string>; diskLowTargets: Set<string> };
            /** Whether the engine takes the target for blocked. */
            const blocked = (): boolean => state.lockHeldBy.has("web") || state.diskLowTargets.has("web");
            /** Wait until `count` reports say that this kept the target from its backup. */
            const recorded = (count: number): Promise<void> =>
                vi.waitFor(
                    async () => expect((await reports(fixture)).filter((report) => report.reason === reason)).toHaveLength(count),
                    { timeout: 30_000 },
                );
            try {
                if (daemon === null) {
                    await fixture.kit.run();
                }
                await recorded(1);

                const at = "2026-08-10T12:01:00.000Z";
                fixture.clock.now = new Date("2026-08-10T12:06:00Z");
                await mkdir(join(fixture.destination, "2026-08-10T120100Z"));
                await writeFile(join(fixture.destination, "2026-08-10T120100Z", "a.txt"), "alpha\n");
                await writeTargetReport(fixture.stateDir, makeReport({ runId: "2026-08-10T120100Z_web", snapshot: "2026-08-10T120100Z", startedAt: at, finishedAt: at }));
                if (daemon === null) {
                    expect((await fixture.kit.run()).targets).toEqual([]);
                }
                await vi.waitFor(() => expect(blocked()).toBe(false), { timeout: 30_000 });

                fixture.clock.now = new Date("2026-08-11T00:00:00Z");
                if (daemon === null) {
                    await fixture.kit.run();
                }
                await recorded(2);
                expect(lines.filter((text) => text.includes(line))).toHaveLength(2);
                expect((await fixture.kit.status())[0]).toMatchObject({ lastResult: "skipped" });
            } finally {
                await fixture.kit.stop();
                await daemon;
            }
        });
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
