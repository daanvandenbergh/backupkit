import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExecResult } from "../../exec/exec.js";
import { isTransientFailure, LockHeldError, SnapshotStoreError, SshError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { NO_RETRY_POLICY, type RetryPolicy } from "../../shared/retry.js";
import type { ResolvedRemote } from "../../shared/types.js";
import { FakeBinDir } from "../../ssh/tests/fake-bin.js";
import { LocalSnapshotStore } from "../internal/local-store.js";
import { LockJournal } from "../internal/lock.js";
import { RemoteSnapshotStore, type RemoteRunner } from "../internal/remote-store.js";
import { openStore } from "../store.js";
import { LockWorld } from "./lock-world.js";

/** Silent logger for the suites. */
const log = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

/** The remote archive root every suite uses. */
const ROOT = "/srv/backups/web";

/** Three chronologically ordered snapshot names. */
const OLD = "2026-08-08T010000Z";
const MID = "2026-08-09T020000Z";
const NEW = "2026-08-10T031502Z";

/** A fixed clock for lock TTL tests. */
const NOW = new Date("2026-08-10T03:15:02Z");

/** Build a complete ExecResult from a partial override. */
function result(over: Partial<ExecResult> = {}): ExecResult {
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1, ...over };
}

/** NUL-joined find output for full paths under a directory. */
function findOutput(dir: string, names: string[]): string {
    return names.map((name) => `${dir}/${name}\0`).join("");
}

/** A recording fake runner: `handler` maps each argv to a result override (default success). */
function fakeRunner(handler: (argv: readonly string[], call: number) => Partial<ExecResult> | undefined = () => ({})) {
    const calls: string[][] = [];
    /** The per-call retry override each invocation carried (undefined = the runner's default policy). */
    const policies: (RetryPolicy | undefined)[] = [];
    /** Whether each invocation asked to run detached from the store's shutdown signal. */
    const detached: boolean[] = [];
    /** The per-call timeout each invocation carried (undefined = the runner's default). */
    const timeouts: (number | undefined)[] = [];
    const runner: RemoteRunner = async (argv, options) => {
        const over = handler(argv, calls.length);
        calls.push([...argv]);
        policies.push(options?.retryPolicy);
        detached.push(options?.detach === true);
        timeouts.push(options?.timeoutMs);
        return result(over);
    };
    return { runner, calls, policies, detached, timeouts };
}

/** A recording runner over a lock that really changes; `handler` answers every command that is not about the lock. */
function lockRunner(handler: (argv: readonly string[]) => Partial<ExecResult> = () => ({})) {
    const world = new LockWorld(ROOT, null);
    return fakeRunner((argv) => (argv.some((arg) => arg.includes(".backupkit.lock")) ? world.run(argv) : handler(argv)));
}

/** Handler answering `find` on the store root with the given entry names, everything else success. */
function rootListing(names: string[]) {
    return (argv: readonly string[]) =>
        argv[0] === "find" && argv[1] === ROOT ? { stdout: findOutput(ROOT, names) } : {};
}

describe("RemoteSnapshotStore", () => {
    describe("listComplete", () => {
        it("ensures the root once, then lists via find -print0 with exact argv", async () => {
            const { runner, calls } = fakeRunner(rootListing([NEW, OLD]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.listComplete()).resolves.toEqual([OLD, NEW]);
            expect(calls).toEqual([
                ["mkdir", "-p", "--", ROOT],
                ["find", ROOT, "-maxdepth", "1", "-mindepth", "1", "-print0"],
            ]);
            // Second call: the root mkdir is not repeated.
            await store.listComplete();
            expect(calls).toHaveLength(3);
            expect(calls[2][0]).toBe("find");
        });

        it("ignores partials, deleting entries, NUL-mangled and non-regex names", async () => {
            const { runner } = fakeRunner(
                rootListing([
                    MID,
                    `${NEW}.partial`,
                    `${OLD}.deleting`,
                    "legacy-1700000000",
                    "..",
                    "evil\n2026-01-01T000000Z",
                    "2026-13-40T996161Z",
                ]),
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.listComplete()).resolves.toEqual([MID]);
        });

        it("retries the root mkdir on the next call after it failed", async () => {
            let mkdirCalls = 0;
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir") {
                    mkdirCalls += 1;
                    return { exitCode: mkdirCalls === 1 ? 1 : 0, stderr: "mkdir: boom" };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.listComplete()).rejects.toBeInstanceOf(SnapshotStoreError);
            await expect(store.listComplete()).resolves.toEqual([]);
            expect(calls.filter((argv) => argv[0] === "mkdir")).toHaveLength(2);
        });

        it("wraps a failing find in SnapshotStoreError with a sanitized stderr tail", async () => {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "find" ? { exitCode: 2, stderr: "boom\x1b[31mred\ntail" } : {},
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            const error = await store.listComplete().then(
                () => null,
                (e: unknown) => e,
            );
            expect(error).toBeInstanceOf(SnapshotStoreError);
            // The ESC and newline control chars are stripped; printable text stays.
            expect((error as Error).message).toContain("redtail");
            expect((error as Error).message).not.toContain("\x1b");
            expect((error as Error).message).not.toContain("\n");
        });
    });

    // exec() caps captured stdout at 1 MiB keeping the HEAD (invariant 28), so a
    // listing over the cap comes back as a SHORT, entirely plausible list whose
    // newest name is months stale - the schedule stops being honoured, the
    // --link-dest points at an ancient base, and `newestUndeletable` protects the
    // wrong snapshot. A push client drives the root over the cap with jail-legal
    // `mkdir` commands, so the flag must be a loud failure, never a short list.
    // The push host lost its link, and the server's rsync waits for its timeout.
    // It clears by itself, but was reported as "will not fix itself".
    it("a server that is still busy with an earlier transfer is a temporary problem", async () => {
        const said = "backupkit-remote: another transfer into this archive is still running";
        for (const [stderr, retriable] of [[said, true], ["mv: Permission denied", false]] as const) {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "mv" ? { exitCode: 1, stderr } : rootListing([`${OLD}.partial`])(argv),
            );
            const error: unknown = await new RemoteSnapshotStore(ROOT, runner, log).claimPartial(NEW).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(SnapshotStoreError);
            expect(isTransientFailure(error)).toBe(retriable);
            expect(String(error)).toContain(retriable ? "usually within 10 minutes" : "may not touch that path");
        }
    });

    // Every run stopped at a partial that was a symlink, and all it said was that
    // the jail script and the client disagree.
    it("names the unfinished snapshot that the jail refuses to touch, and that it can be a symlink", async () => {
        const { runner } = fakeRunner((argv) =>
            argv[0] === "mv" ? { exitCode: 1, stderr: "backupkit-remote: rejected\n" } : rootListing([`${OLD}.partial`])(argv),
        );
        await expect(new RemoteSnapshotStore(ROOT, runner, log).claimPartial(NEW)).rejects.toThrow(
            new RegExp(`claim of the unfinished snapshot ${ROOT}/${OLD}\\.partial failed .*a symlink, which the jail never follows: delete the symlink`),
        );
    });

    describe("truncated remote output", () => {
        it("refuses a truncated listing instead of treating the head as the whole archive", async () => {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "find" ? { stdout: findOutput(ROOT, [OLD, MID]), truncated: true } : {},
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.listComplete()).rejects.toThrow(/truncated/);
            await expect(store.listComplete()).rejects.toBeInstanceOf(SnapshotStoreError);
        });

        it("refuses truncated df output too (same chokepoint)", async () => {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "df"
                    ? { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 5 1 4 21% /\n", truncated: true }
                    : {},
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.freeBytes()).rejects.toBeInstanceOf(SnapshotStoreError);
        });

        // totalBytes reads the OTHER column of the same df, and it used to be
        // asked by a hand-rolled runRemote + parser in the engine that never
        // reached this chokepoint: it read no `truncated` flag at all, so a
        // capped answer whose head still parses handed the percent minFree floor
        // an attacker-chosen filesystem size.
        it("refuses truncated df output for totalBytes as well", async () => {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "df"
                    ? { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 5 1 4 21% /\n", truncated: true }
                    : {},
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.totalBytes()).rejects.toBeInstanceOf(SnapshotStoreError);
        });
    });

    describe("tryWrite", () => {
        const probe = `${ROOT}/1970-01-01T000000Z.deleting`;

        it("makes a folder that a run would sweep, and deletes it", async () => {
            const { runner, calls } = fakeRunner(() => ({}));
            await new RemoteSnapshotStore(ROOT, runner, log).tryWrite();
            expect(calls).toEqual([["mkdir", "-p", "--", probe], ["rm", "-rf", "--", probe]]);
        });

        it.each(["mkdir", "rm"])("throws what the server says when %s is refused", async (command) => {
            const { runner } = fakeRunner((argv) => (argv[0] === command ? { exitCode: 1, stderr: `${command}: ${probe}: Permission denied` } : {}));
            await expect(new RemoteSnapshotStore(ROOT, runner, log).tryWrite()).rejects.toThrow(/write test in the archive.*Permission denied/);
        });
    });

    // The jail knows no command for the other two.
    it("newestPartial reads the listing; separatePartial and partialBytes ask the server nothing", async () => {
        const { runner, calls } = fakeRunner(rootListing([`${OLD}.partial`, `${MID}.partial`, NEW]));
        const store = new RemoteSnapshotStore(ROOT, runner, log);
        expect(await store.newestPartial()).toBe(MID);
        const asked = calls.length;
        await store.separatePartial();
        expect(await store.partialBytes()).toBeNull();
        expect(calls).toHaveLength(asked);
        expect(calls.map(([command]) => command)).toEqual(["mkdir", "find"]);
    });

    describe("claimPartial", () => {
        it("sweeps .deleting entries, deletes extra partials, and mv-renames the newest partial", async () => {
            const { runner, calls } = fakeRunner(
                rootListing([`${OLD}.partial`, `${MID}.partial`, `${OLD}.deleting`, "legacy-keep", MID]),
            );
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect(calls).toEqual([
                ["mkdir", "-p", "--", ROOT],
                ["find", ROOT, "-maxdepth", "1", "-mindepth", "1", "-print0"],
                ["rm", "-rf", "--", `${ROOT}/${OLD}.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${OLD}.partial`],
                ["mv", "--", `${ROOT}/${MID}.partial`, `${ROOT}/${NEW}.partial`],
            ]);
            // The non-regex name never appeared in any destructive argv.
            expect(calls.flat().some((token) => token.includes("legacy-keep"))).toBe(false);
        });

        // One snapshot with a read-only directory in it: its `rm -rf` failed on
        // every run, and with it every backup, before a byte was sent.
        it("a leftover that cannot be deleted is reported, and the run goes on", async () => {
            const lines: string[] = [];
            const sink = { write: (chunk: string) => void lines.push(chunk) };
            const { runner, calls } = fakeRunner((argv) =>
                argv[0] === "rm" ? { exitCode: 1, stderr: "Permission denied" } : rootListing([`${OLD}.deleting`, `${OLD}.partial`, `${MID}.partial`])(argv),
            );
            const store = new RemoteSnapshotStore(ROOT, runner, new Logger({ human: true, stdout: sink, stderr: sink }));
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect(calls.at(-1)).toEqual(["mv", "--", `${ROOT}/${MID}.partial`, `${ROOT}/${NEW}.partial`]);
            expect(lines).toHaveLength(2);
            expect(lines[0]).toContain(`Warning: could not delete the leftover ${OLD}.deleting`);
            expect(lines[0]).toContain(`delete ${ROOT}/${OLD}.deleting on the backup server by hand (chmod -R u+w it first)`);
        });

        it("discardPartial deletes exactly this run's partial, and only for a real snapshot name", async () => {
            const { runner, calls } = fakeRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await store.discardPartial(NEW);
            expect(calls).toEqual([
                ["mv", "--", `${ROOT}/${NEW}.partial`, `${ROOT}/${NEW}.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${NEW}.deleting`],
            ]);
            await expect(store.discardPartial("../evil")).rejects.toBeInstanceOf(SnapshotStoreError);
            expect(calls).toHaveLength(2);
        });

        // Deleting it in place failed on a read-only directory, so the same
        // partial was resumed, refused and not deleted on every later run.
        it("discardPartial succeeds once the partial is out of the way, and fails while it is not", async () => {
            const undeletable = fakeRunner((argv) =>
                argv[0] === "rm" ? { exitCode: 1, stdout: "", stderr: "rm: x: Permission denied" } : { exitCode: 0, stdout: "", stderr: "" },
            );
            await expect(new RemoteSnapshotStore(ROOT, undeletable.runner, log).discardPartial(NEW)).resolves.toBeUndefined();
            const stuck = fakeRunner(() => ({ exitCode: 1, stdout: "", stderr: "mv: Permission denied" }));
            await expect(new RemoteSnapshotStore(ROOT, stuck.runner, log).discardPartial(NEW)).rejects.toBeInstanceOf(SnapshotStoreError);
            expect(stuck.calls).toHaveLength(1);
        });

        it("returns resumed:false and issues no rm/mv when no partial exists", async () => {
            const { runner, calls } = fakeRunner(rootListing([MID]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: false });
            expect(calls.filter((argv) => argv[0] === "rm" || argv[0] === "mv")).toEqual([]);
        });

        it("skips the mv when the partial already carries the new name", async () => {
            const { runner, calls } = fakeRunner(rootListing([`${NEW}.partial`]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.claimPartial(NEW)).resolves.toEqual({ resumed: true });
            expect(calls.filter((argv) => argv[0] === "mv")).toEqual([]);
        });

        it("rejects an invalid new name before any remote command", async () => {
            const { runner, calls } = fakeRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.claimPartial("../evil")).rejects.toBeInstanceOf(SnapshotStoreError);
            expect(calls).toEqual([]);
        });
    });

    describe("promote", () => {
        it("issues mv -- <partial> <final> then verifies the rename did not nest", async () => {
            const { runner, calls } = fakeRunner(rootListing([`${NEW}.partial`, OLD]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await store.promote(NEW);
            expect(calls.slice(-2)).toEqual([
                ["mv", "--", `${ROOT}/${NEW}.partial`, `${ROOT}/${NEW}`],
                ["find", `${ROOT}/${NEW}`, "-maxdepth", "1", "-mindepth", "1", "-print0"],
            ]);
        });

        // POSIX `mv A B` with B an existing DIRECTORY moves A inside B, exit 0.
        // If <name> appears between the listing and the mv, the finished snapshot
        // lands at <name>/<name>.partial and the pipeline used to report success
        // on an archive that no longer holds the snapshot where it says it does.
        it("detects a nested mv (the destination appeared mid-flight) and fails loudly", async () => {
            const { runner } = fakeRunner((argv) => {
                if (argv[0] !== "find") {
                    return {};
                }
                return argv[1] === ROOT
                    ? { stdout: findOutput(ROOT, [`${NEW}.partial`, OLD]) }
                    : { stdout: findOutput(`${ROOT}/${NEW}`, [`${NEW}.partial`]) };
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.promote(NEW)).rejects.toThrow(/nested instead of renaming/);
        });

        // The `mv` has worked by then. A source with 20,000 entries in its top
        // folder made this listing too long, so every run of it ended FAILED on
        // a saved snapshot, and nothing was ever pruned again.
        it.each<[string, () => Partial<ExecResult>]>([
            ["is cut short", () => ({ stdout: findOutput(`${ROOT}/${NEW}`, ["a", "b"]), truncated: true })],
            ["fails", () => ({ exitCode: 1, stderr: "find: Input/output error" })],
            [
                "never arrives",
                () => {
                    throw new SshError("the connection dropped", { retriable: true });
                },
            ],
        ])("the snapshot counts as saved when the look at it afterwards %s", async (_label, look) => {
            let looked = 0;
            const { runner } = fakeRunner((argv) => {
                if (argv[0] !== "find" || argv[1] !== `${ROOT}/${NEW}`) {
                    return rootListing([`${NEW}.partial`, OLD])(argv);
                }
                looked += 1;
                return look();
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.promote(NEW)).resolves.toBeUndefined();
            expect(looked).toBe(1);
        });

        it("a nested mv is seen in a listing that is cut short, too", async () => {
            const { runner } = fakeRunner((argv) =>
                argv[0] === "find" && argv[1] === `${ROOT}/${NEW}`
                    ? { stdout: findOutput(`${ROOT}/${NEW}`, ["a", `${NEW}.partial`]), truncated: true }
                    : rootListing([`${NEW}.partial`, OLD])(argv),
            );
            await expect(new RemoteSnapshotStore(ROOT, runner, log).promote(NEW)).rejects.toThrow(/nested instead of renaming/);
        });

        describe("when the reply to the rename is lost", () => {
            /** A server whose answer to the `mv` never arrives, holding `after` from then on. */
            const dropping = (after: string[], listable = true) => {
                let sent = false;
                return fakeRunner((argv) => {
                    if (argv[0] === "mv") {
                        sent = true;
                        throw new SshError("host: no answer", { retriable: true });
                    }
                    if (sent && !listable) {
                        throw new SshError("host: no answer", { retriable: true });
                    }
                    return rootListing([OLD, ...(sent ? after : [`${NEW}.partial`])])(argv);
                });
            };

            it("the snapshot counts as saved when the server has it under its final name", async () => {
                const { runner, calls } = dropping([NEW]);
                await expect(new RemoteSnapshotStore(ROOT, runner, log).promote(NEW)).resolves.toBeUndefined();
                expect(calls.at(-1)).toEqual(["find", `${ROOT}/${NEW}`, "-maxdepth", "1", "-mindepth", "1", "-print0"]);
            });

            it.each([
                ["the partial is still there", [`${NEW}.partial`], true],
                ["somebody else's snapshot has that name", [NEW, `${NEW}.partial`], true],
                ["the server cannot be asked", [NEW], false],
            ])("it stays a failure when %s", async (_, after, listable) => {
                const { runner } = dropping(after, listable);
                await expect(new RemoteSnapshotStore(ROOT, runner, log).promote(NEW)).rejects.toThrow("no answer");
            });
        });

        it("refuses when the complete name already exists (no mv issued)", async () => {
            const { runner, calls } = fakeRunner(rootListing([NEW, `${NEW}.partial`]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.promote(NEW)).rejects.toThrow(/already exists/);
            expect(calls.filter((argv) => argv[0] === "mv")).toEqual([]);
        });

        it("refuses when no partial exists (no mv issued)", async () => {
            const { runner, calls } = fakeRunner(rootListing([OLD]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.promote(NEW)).rejects.toThrow(/no partial snapshot/);
            expect(calls.filter((argv) => argv[0] === "mv")).toEqual([]);
        });
    });

    describe("remove", () => {
        it("two-phase: mv to .deleting then rm -rf, exact argv and order", async () => {
            const { runner, calls } = fakeRunner(rootListing([OLD, MID, NEW]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await store.remove(OLD);
            expect(calls.slice(-2)).toEqual([
                ["mv", "--", `${ROOT}/${OLD}`, `${ROOT}/${OLD}.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${OLD}.deleting`],
            ]);
        });

        it("refuses the newest complete snapshot", async () => {
            const { runner, calls } = fakeRunner(rootListing([OLD, NEW]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.remove(NEW)).rejects.toThrow(/newest complete snapshot/);
            expect(calls.filter((argv) => argv[0] === "mv" || argv[0] === "rm")).toEqual([]);
        });

        it("refuses a name that is not a complete snapshot", async () => {
            const { runner } = fakeRunner(rootListing([NEW]));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.remove(MID)).rejects.toThrow(/not a complete snapshot/);
        });

        it("refuses an invalid name before any remote command", async () => {
            const { runner, calls } = fakeRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.remove("$(boom)")).rejects.toBeInstanceOf(SnapshotStoreError);
            expect(calls).toEqual([]);
        });
    });

    describe("removeEmpty", () => {
        it.each([true, false])("deletes the newest snapshot when the server shows nothing in it (jailed: %s)", async (jailed) => {
            const { runner, calls } = fakeRunner();
            await expect(new RemoteSnapshotStore(ROOT, runner, log, () => NOW, jailed).removeEmpty(NEW)).resolves.toBe(true);
            expect(calls.slice(-3)).toEqual([
                jailed
                    ? ["find", `${ROOT}/${NEW}`, "-maxdepth", "1", "-mindepth", "1", "-print0"]
                    : ["ls", "-A", "--", `${ROOT}/${NEW}`],
                ["mv", "--", `${ROOT}/${NEW}`, `${ROOT}/${NEW}.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${NEW}.deleting`],
            ]);
        });

        it.each([
            ["with something in it", { stdout: `${ROOT}/${NEW}/a.txt\0` }, false],
            ["it cannot look into", { exitCode: 1, stderr: "Permission denied" }, null],
            ["whose listing is cut short", { stdout: "", truncated: true }, null],
        ])("leaves a snapshot %s", async (_what, listing, answer) => {
            const { runner, calls } = fakeRunner((argv) => (argv[0] === "find" ? listing : {}));
            const asked = new RemoteSnapshotStore(ROOT, runner, log).removeEmpty(NEW);
            await (answer === null ? expect(asked).rejects.toBeInstanceOf(SnapshotStoreError) : expect(asked).resolves.toBe(answer));
            expect(calls.some((argv) => argv[0] === "mv" || argv[0] === "rm")).toBe(false);
        });

        it.each([
            [true, "", true],
            [false, "", true],
            [true, `${ROOT}/${NEW}/.DS_Store\0`, true],
            [false, ".DS_Store\n", true],
            [true, `${ROOT}/${NEW}/.DS_Store\0${ROOT}/${NEW}/a\0`, false],
            [true, `${ROOT}/${NEW}/a\0${ROOT}/${NEW}/.DS_Store\0`, false],
            [true, `${ROOT}/${NEW}/a.DS_Store\0`, false],
            [true, `${ROOT}/${NEW}/.DS_Store\n\0`, false],
            [false, ".DS_Store\na\n", false],
            [false, "a\n.DS_Store\n", false],
            // A file whose name is a line break, or has one in it.
            [false, "\n\n", false],
            [false, ".DS_Store\n\n", false],
            [false, ".DS_Store\n.DS_Store\n", false],
        ])("isEmpty (jailed: %s) of the listing %j is %s", async (jailed, stdout, empty) => {
            const { runner } = fakeRunner(() => ({ stdout }));
            await expect(new RemoteSnapshotStore(ROOT, runner, log, () => NOW, jailed).isEmpty(NEW)).resolves.toBe(empty);
        });

        it("refuses an invalid name before any remote command", async () => {
            const { runner, calls } = fakeRunner();
            await expect(new RemoteSnapshotStore(ROOT, runner, log).removeEmpty("../x")).rejects.toBeInstanceOf(SnapshotStoreError);
            expect(calls).toEqual([]);
        });
    });

    describe("freeBytes", () => {
        /** A well-formed df -Pk output (mount point with spaces included on purpose). */
        const DF_OK = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 400000 21% /srv/my backups\n";

        it("issues df -Pk -- <root> and parses the Available column", async () => {
            const { runner, calls } = fakeRunner((argv) => (argv[0] === "df" ? { stdout: DF_OK } : {}));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.freeBytes()).resolves.toBe(400000 * 1024);
            expect(calls.at(-1)).toEqual(["df", "-Pk", "--", ROOT]);
        });

        // FreeBSD, on a disk where only what it keeps back for root is left. That was "unexpected df output".
        it("fewer than 0 is a full disk", async () => {
            const { runner } = fakeRunner((argv) => (argv[0] === "df" ? { stdout: DF_OK.replace("400000 21%", "-8112 102%") } : {}));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.freeBytes()).resolves.toBe(0);
        });

        it.each([
            ["garbage text", "no columns here at all"],
            ["a sign and nothing else", "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 - 21% /\n"],
            ["header only", "Filesystem 1024-blocks Used Available Capacity Mounted on\n"],
            ["non-numeric available", "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 4oo000 21% /\n"],
            ["missing percent token", "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 400000 21 /\n"],
            ["percent token too early", "x 21% y\nz 42% w\n"],
            ["empty output", ""],
            // The all-digits test had no length bound: 400 digits parse to
            // Infinity, and `Infinity >= anything` makes the disk guard pass
            // unconditionally on a full archive.
            [
                "an unbounded digit run that would parse to Infinity",
                `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 ${"9".repeat(400)} 21% /\n`,
            ],
            [
                "an available column above the safe-integer range",
                "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 500000 100000 90071992547409910 21% /\n",
            ],
        ])("rejects malformed df output: %s", async (_label, stdout) => {
            const { runner } = fakeRunner((argv) => (argv[0] === "df" ? { stdout } : {}));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.freeBytes()).rejects.toBeInstanceOf(SnapshotStoreError);
        });

        // The OTHER column of the same df. The engine used to parse it itself,
        // outside this store, with a copy of this arithmetic that returned null
        // on anything it did not like - so a hostile df could not be told from
        // an unreachable one, and neither the truncation guard nor the shutdown
        // signal applied. One parser, one chokepoint, both columns.
        it("totalBytes reads the 1024-blocks column of the same df", async () => {
            const { runner, calls } = fakeRunner((argv) => (argv[0] === "df" ? { stdout: DF_OK } : {}));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.totalBytes()).resolves.toBe(500000 * 1024);
            expect(calls.at(-1)).toEqual(["df", "-Pk", "--", ROOT]);
        });

        it.each([
            ["garbage text", "no columns here at all"],
            [
                "non-numeric total",
                "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 5ooooo 100000 400000 21% /\n",
            ],
            [
                "an unbounded digit run that would parse to Infinity",
                `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 ${"9".repeat(400)} 100000 400000 21% /\n`,
            ],
            [
                "a total column above the safe-integer range",
                "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 90071992547409910 100000 400000 21% /\n",
            ],
        ])("totalBytes rejects malformed df output: %s", async (_label, stdout) => {
            const { runner } = fakeRunner((argv) => (argv[0] === "df" ? { stdout } : {}));
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.totalBytes()).rejects.toBeInstanceOf(SnapshotStoreError);
        });
    });

    describe("freeInodes", () => {
        // The jail answers `df -Pk --` only, whose POSIX output has no inode
        // columns, and its command grammar is an exact string match - so a push
        // store must say "unknown" rather than guess, and the disk guard skips
        // its inode half.
        it("is null and issues no remote command", async () => {
            const { runner, calls } = fakeRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log);
            await expect(store.freeInodes()).resolves.toBeNull();
            expect(calls).toEqual([]);
        });
    });

    // A future-dated complete snapshot is one `mkdir -p --` away for a jailed
    // writer. It used to be undeletable (it sorts newest), which bricked the
    // target: every run failed clock-skew and prune could never clear it.
    describe("future-dated snapshots", () => {
        const FUTURE = "2099-01-01T000000Z";

        it("is deletable while genuine history exists; the newest genuine one is not", async () => {
            const { runner, calls } = fakeRunner(rootListing([OLD, NEW, FUTURE]));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(store.remove(NEW)).rejects.toThrow(/refusing to delete the newest/);
            await store.remove(FUTURE);
            expect(calls.slice(-2)).toEqual([
                ["mv", "--", `${ROOT}/${FUTURE}`, `${ROOT}/${FUTURE}.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${FUTURE}.deleting`],
            ]);
        });

        it("is protected when it is the only snapshot - never lose the last copy", async () => {
            const { runner } = fakeRunner(rootListing([FUTURE]));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(store.remove(FUTURE)).rejects.toThrow(/refusing to delete the newest/);
        });
    });

    describe("withLock (remote mkdir lock, 24h TTL)", () => {
        const LOCK = `${ROOT}/.backupkit.lock`;

        it("acquires via plain mkdir --, records a timestamp marker, runs fn, releases via rm -rf --", async () => {
            const { runner, calls } = lockRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            let ran = false;
            await store.withLock(async () => {
                ran = true;
            });
            expect(ran).toBe(true);
            expect(calls).toEqual([
                ["mkdir", "-p", "--", ROOT],
                ["mkdir", "--", LOCK],
                ["mkdir", "--", `${LOCK}/${NEW}`],
                // Ours only when no other marker is in there by now...
                ["find", LOCK, "-maxdepth", "1", "-mindepth", "1", "-print0"],
                // ...and deleted only after a look that still shows it.
                ["find", LOCK, "-maxdepth", "1", "-mindepth", "1", "-print0"],
                ["rm", "-rf", "--", LOCK],
            ]);
        });

        it("live contention: fresh marker means LockHeldError, fn never runs, lock left alone", async () => {
            const oneHourAgo = "2026-08-10T021502Z";
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: File exists" };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    return { stdout: findOutput(LOCK, [oneHourAgo]) };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            let ran = false;
            const error = await store
                .withLock(async () => {
                    ran = true;
                })
                .then(
                    () => null,
                    (e: unknown) => e,
                );
            expect(error).toBeInstanceOf(LockHeldError);
            expect((error as LockHeldError).pid).toBeNull();
            expect(ran).toBe(false);
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
        });

        it("names the archive host in the message - the lock is not on this machine", async () => {
            // A bare absolute path reads as a local one: an operator rm -rf'd
            // it on his own box (where it does not even exist) while the real
            // lock sat untouched on the archive host.
            const { runner } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: File exists" };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    return { stdout: findOutput(LOCK, ["2026-08-10T021502Z"]) };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "backupkit@archive.example.com");
            await expect(store.withLock(async () => undefined)).rejects.toThrow(
                `another backupkit holds backupkit@archive.example.com:${LOCK}`,
            );
        });

        it("unlock: nothing held - probes by acquiring, then leaves the root clean", async () => {
            const { runner, calls } = lockRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(store.unlock(false)).resolves.toEqual({ status: "none" });
            // The probe wins the lock, writes the marker (so a crash here leaves
            // a lock this host knows again, not a markerless one) and removes it.
            expect(calls.slice(-5)).toEqual([
                ["mkdir", "--", LOCK],
                ["mkdir", "--", `${LOCK}/${NEW}`],
                // Ours only when no other marker is in there by now...
                ["find", LOCK, "-maxdepth", "1", "-mindepth", "1", "-print0"],
                // ...and deleted only after a look that still shows it.
                ["find", LOCK, "-maxdepth", "1", "-mindepth", "1", "-print0"],
                ["rm", "-rf", "--", LOCK],
            ]);
        });

        it("unlock: clears a leaked lock a killed run left behind (the 24h-TTL trap)", async () => {
            const leaked = "2026-08-10T021502Z";
            // The MARKER is the colon-free filename form; the operator-facing
            // detail renders it through `formatUtc` like every other timestamp.
            const leakedShown = "created 2026-08-10T02:15:02Z";
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: File exists" };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    return { stdout: findOutput(LOCK, [leaked]) };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            // Within the TTL it is a LIVE lock, so the default refuses it: no
            // pid exists remotely to prove the holder is dead.
            await expect(store.unlock(false)).resolves.toEqual({ status: "held", detail: leakedShown });
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
            // --force is the operator saying "that run is gone" - the only cure
            // that used to require an ssh session and a hand-typed rm -rf.
            await expect(store.unlock(true)).resolves.toEqual({ status: "removed", detail: leakedShown });
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([["rm", "-rf", "--", LOCK]]);
        });

        it("does not steal a fresh markerless lock caught in the mkdir->marker window", async () => {
            // Contender's mkdir loses (EEXIST); the winner has created the lock
            // dir but not yet its snapshot-named marker, so find lists nothing.
            // The contender must treat this as held (LockHeldError), never
            // rm -rf it - stealing here runs two pipelines against one archive.
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: File exists" };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    return { stdout: "" };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            let ran = false;
            const error = await store
                .withLock(async () => {
                    ran = true;
                })
                .then(
                    () => null,
                    (e: unknown) => e,
                );
            expect(error).toBeInstanceOf(LockHeldError);
            expect(ran).toBe(false);
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
            // ...and the message says what happens to it next.
            expect((error as Error).message).toContain("a run 15 minutes from now or later clears it if nothing changes");
        });

        // Who wins a contested one: lock-takeover.test.ts.
        it("stale takeover: a marker past the 24h TTL is removed and the lock re-acquired", async () => {
            const world = new LockWorld(ROOT, ["2026-08-09T021502Z"]);
            const { runner } = fakeRunner((argv) => world.run(argv));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(store.withLock(async () => [...(world.markers ?? [])])).resolves.toEqual(["2026-08-10T031502Z"]);
            expect(world.markers).toBeNull();
        });

        it("the steal is abandoned when the lock changed between inspect and delete", async () => {
            // The race the claim exists for: contender A settles
            // the stale lock while we still hold our one-round-trip-old
            // observation of it. What sits there now is A's LIVE lock, so
            // losing the steal must be a skip - never a delete.
            const twentyFiveHoursAgo = "2026-08-09T021502Z";
            let finds = 0;
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1 };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    finds += 1;
                    // Second look: somebody else's fresh lock is there now.
                    return { stdout: findOutput(LOCK, [finds === 1 ? twentyFiveHoursAgo : "2026-08-10T031000Z"]) };
                }
                return {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            let ran = false;
            await expect(
                store.withLock(async () => {
                    ran = true;
                }),
            ).rejects.toThrow(/took over the stale lock/);
            expect(ran).toBe(false);
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
        });

        // Regression: the TTL was `now - created > TTL`, so a marker dated in the
        // FUTURE gave a negative age the TTL could never exceed and the lock was
        // reported held FOREVER. A jailed writer plants one with a single
        // `mkdir -p -- <lock>/2099-01-01T000000Z` (the jail accepts it by
        // design), and an honest holder SIGKILLed while its clock was wrong
        // leaves the same thing behind. That is a permanent DoS on the target.
        it("stale takeover: a marker dated in the FUTURE is stale, not held forever", async () => {
            const world = new LockWorld(ROOT, ["2099-01-01T000000Z"]);
            const { runner } = fakeRunner((argv) => world.run(argv));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
        });

        it("a marker inside the TTL in either direction is still live contention", async () => {
            for (const marker of ["2026-08-10T031000Z", "2026-08-10T040000Z"]) {
                const { runner } = fakeRunner((argv) => {
                    if (argv[0] === "mkdir" && argv[1] === "--") {
                        return { exitCode: 1 };
                    }
                    if (argv[0] === "find" && argv[1] === LOCK) {
                        return { stdout: findOutput(LOCK, [marker]) };
                    }
                    return {};
                });
                const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
                await expect(store.withLock(async () => "never")).rejects.toBeInstanceOf(LockHeldError);
            }
        });

        // "We could not read the lock at all" is strictly LESS information than
        // "the lock has no marker", which is deliberately treated as HELD - so it
        // must not be treated as more conclusive. Judging it stale deletes a LIVE
        // holder's lock and runs two pipelines against one archive root, which is
        // the single thing this lock exists to prevent.
        it("a lock whose directory cannot be listed is treated as HELD, never stolen", async () => {
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: File exists" };
                }
                if (argv[0] === "find" && argv[1] === LOCK) {
                    return { exitCode: 1, stderr: "find: Permission denied" };
                }
                return rootListing([OLD, ".backupkit.lock"])(argv);
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            let ran = false;
            await expect(
                store.withLock(async () => {
                    ran = true;
                }),
            ).rejects.toBeInstanceOf(LockHeldError);
            expect(ran).toBe(false);
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
        });

        // A full disk, a read-only archive: the `mkdir` fails, and every failed
        // one was read as "held". The target was skipped for ever without one
        // failed run, and `unlock --force` "removed" a lock that never existed.
        it("a lock that cannot be created is a failure that says why, not a held lock", async () => {
            const { runner, calls } = fakeRunner((argv) => {
                if (argv[0] === "mkdir" && argv[1] === "--") {
                    return { exitCode: 1, stderr: "mkdir: cannot create directory: No space left on device" };
                }
                return argv[1] === LOCK ? { exitCode: 1, stderr: "No such file" } : rootListing([OLD])(argv);
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
            const error: unknown = await store.withLock(async () => "never").catch((e: unknown) => e);
            expect(error).toBeInstanceOf(SnapshotStoreError);
            expect((error as Error).message).toContain("lock creation failed (exit 1)");
            expect((error as Error).message).toContain("No space left on device");
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
            await expect(store.unlock(true)).resolves.toEqual({ status: "none" });
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
        });

        it("a lock released between the mkdir and the look is simply taken", async () => {
            const world = new LockWorld(ROOT, ["2026-08-10T031000Z"]);
            const { runner } = fakeRunner((argv) => {
                if (argv[0] === "find" && argv[1] === ROOT) {
                    return rootListing([OLD])(argv);
                }
                const answer = world.run(argv);
                if (argv.join(" ") === `mkdir -- ${LOCK}` && answer.exitCode === 1) {
                    world.markers = null;
                }
                return answer;
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
            await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        });

        // Nor is the lock taken in either case. But when the archive cannot be
        // listed at all - a server without `find` - then no run ever will, and a
        // target that is skipped for ever shows no failure in `status`.
        it.each([
            ["cannot be listed is a failure that says why", { exitCode: 127, stderr: "find: command not found" }, "find: command not found"],
            ["was cut short proves nothing: the lock stays held", { stdout: findOutput(ROOT, [OLD]), truncated: true }, "another backupkit holds"],
        ])("a root that %s", async (_, root, message) => {
            const { runner, calls } = fakeRunner((argv) => {
                if ((argv[0] === "mkdir" && argv[1] === "--") || argv[1] === LOCK) {
                    return { exitCode: 1 };
                }
                return argv[0] === "find" ? root : {};
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
            await expect(store.withLock(async () => "never")).rejects.toThrow(message);
            expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
        });

        describe("a run longer than the 24h TTL", () => {
            /** One marker 25 h old: what a run that long looked like from outside. */
            const FIRST = "2026-08-09T021502Z";

            /** A runner whose lock is held and holds `markers`, which the steal does not get to change. */
            const heldWith = (markers: string[]) =>
                fakeRunner((argv) => {
                    if (argv[0] === "mkdir" && argv[1] === "--") {
                        return { exitCode: 1 };
                    }
                    return argv[1] === LOCK ? { stdout: findOutput(LOCK, markers) } : rootListing([OLD, ".backupkit.lock"])(argv);
                });

            it("keeps its lock while it says every hour that it is alive", async () => {
                const { runner, calls } = heldWith(["2026-08-10T031000Z", FIRST]);
                const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
                await expect(store.withLock(async () => "never")).rejects.toThrow("created 2026-08-09T02:15:02Z");
                await expect(store.unlock(false)).resolves.toMatchObject({ status: "held" });
                expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
            });

            it("loses it once every sign of life is older than the TTL", async () => {
                const world = new LockWorld(ROOT, [FIRST, "2026-08-08T021502Z"]);
                const { runner } = fakeRunner((argv) => world.run(argv));
                const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
                await expect(store.unlock(false)).resolves.toMatchObject({ status: "removed" });
                expect(world.markers).toBeNull();
            });

            it("is not robbed when its sign of life arrives between the look and the removal", async () => {
                let looks = 0;
                const { runner, calls } = fakeRunner((argv) => {
                    if (argv[0] === "mkdir" && argv[1] === "--") {
                        return { exitCode: 1 };
                    }
                    if (argv[1] === LOCK) {
                        looks += 1;
                        return { stdout: findOutput(LOCK, looks === 1 ? [FIRST] : [FIRST, "2026-08-10T031500Z"]) };
                    }
                    return rootListing([OLD, ".backupkit.lock"])(argv);
                });
                const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
                await expect(store.unlock(false)).resolves.toEqual({
                    status: "held",
                    detail: "another backupkit took it over just now",
                });
                expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
            });

            it("adds a marker per hour without -p, and none after the run ended", async () => {
                vi.useFakeTimers({ now: NOW });
                try {
                    const { runner, calls } = lockRunner();
                    const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(), true, "", new LockJournal());
                    await store.withLock(async () => {
                        await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 1000);
                    });
                    await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000);
                    expect(calls.filter((argv) => argv[0] === "mkdir")).toEqual([
                        ["mkdir", "-p", "--", ROOT],
                        ["mkdir", "--", LOCK],
                        ["mkdir", "--", `${LOCK}/2026-08-10T031502Z`],
                        ["mkdir", "--", `${LOCK}/2026-08-10T041502Z`],
                        ["mkdir", "--", `${LOCK}/2026-08-10T051502Z`],
                    ]);
                } finally {
                    vi.useRealTimers();
                }
            });

            // One that no record names is another holder's, so this host would wait for
            // 24 hours before it retook a lock that it had failed to release.
            it("writes each of those markers down before it is sent, and knows its lock by them later", async () => {
                vi.useFakeTimers({ now: NOW });
                try {
                    const world = new LockWorld(ROOT, null);
                    const journal = new LockJournal();
                    let known = 0;
                    let broken = true;
                    const { runner } = fakeRunner((argv) => {
                        const name = argv.at(-1)?.slice(LOCK.length + 1) ?? "";
                        if (broken && argv[0] === "mkdir" && name !== "" && name !== NEW) {
                            known += journal.knows(LOCK, NEW, [NEW, name]) ? 1 : 0;
                            // It gets there, and we never hear of it.
                            world.run(argv);
                            return { exitCode: 1 };
                        }
                        return broken && argv[0] === "rm" ? { exitCode: 1, stderr: "rm: Input/output error" } : world.run(argv);
                    });
                    const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(), true, "", journal);
                    await store.withLock(async () => void (await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 1000)));
                    expect(known).toBe(2);
                    expect(world.markers?.size).toBe(3);
                    broken = false;
                    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
                    await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
                } finally {
                    vi.useRealTimers();
                }
            });

            // This machine slept for a day and somebody else rightly has the lock.
            // Signed every hour it would outlive its new holder.
            it("does not sign a lock that belongs to somebody else by now", async () => {
                vi.useFakeTimers({ now: NOW });
                try {
                    const world = new LockWorld(ROOT, null);
                    const { runner } = fakeRunner((argv) => world.run(argv));
                    const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(), true, "", new LockJournal());
                    await store.withLock(async () => {
                        world.markers = new Set(["2026-08-11T050000Z"]);
                        await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
                    });
                    expect(world.markers).toEqual(new Set(["2026-08-11T050000Z"]));
                } finally {
                    vi.useRealTimers();
                }
            });

            it("a refresh that fails does not touch the run", async () => {
                vi.useFakeTimers({ now: NOW });
                try {
                    const world = new LockWorld(ROOT, null);
                    const { runner } = fakeRunner((argv) =>
                        argv.at(-1) === `${LOCK}/2026-08-10T041502Z` ? { exitCode: 1, stderr: "gone" } : world.run(argv),
                    );
                    const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(), true, "", new LockJournal());
                    const run = store.withLock(async () => {
                        await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
                        return "done";
                    });
                    await expect(run).resolves.toBe("done");
                } finally {
                    vi.useRealTimers();
                }
            });
        });

        // A server without `find`, or a lock folder that this user may not read. The
        // failure said only that the lock "cannot be read back", and left it there.
        it.each([
            ["neither lock nor archive", true, "remote archive listing failed (exit 127)"],
            ["the lock", false, "the lock that was just taken cannot be read back: remote lock listing failed (exit 127)"],
        ])("%s can be listed: the failure says why, and the lock is retaken once they can", async (_label, all, message) => {
            const world = new LockWorld(ROOT, null);
            let blind = true;
            let now = NOW.getTime();
            const { runner } = fakeRunner((argv) => {
                if (blind && argv[0] === "find" && (all || argv[1] === LOCK)) {
                    return { exitCode: 127, stderr: "find: command not found" };
                }
                return argv[1] === ROOT ? rootListing([OLD, ".backupkit.lock"])(argv) : world.run(argv);
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now), true, "", new LockJournal());
            const error: unknown = await store.withLock(async () => "never").catch((e: unknown) => e);
            expect(error).toBeInstanceOf(SnapshotStoreError);
            expect((error as Error).message).toContain(message);
            expect((error as Error).message).toContain("[the server said: find: command not found]");
            expect(world.markers).toEqual(new Set([NEW]));
            blind = false;
            now += 6 * 60 * 1000;
            await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        });

        // Another run was faster than us with the lock that we had just cleared.
        it("second EEXIST after a stale removal is live contention", async () => {
            const world = new LockWorld(ROOT, ["2026-08-09T021502Z"]);
            const { runner } = fakeRunner((argv) => {
                const answer = world.run(argv);
                if (argv[0] === "rm") {
                    world.markers = new Set(["2026-08-10T031501Z"]);
                }
                return answer;
            });
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
            await expect(store.withLock(async () => "never")).rejects.toBeInstanceOf(LockHeldError);
            expect(world.markers).toEqual(new Set(["2026-08-10T031501Z"]));
        });

        // A crash left a lock behind, and then the archive became full or read-only.
        // Every run said that "another backupkit took over the stale lock": a skip,
        // for ever, and not one failure in `status`.
        it.each([
            ["a stale lock", ["2026-08-09T021502Z"]],
            ["an unfinished takeover of one", ["2026-08-09T021502Z", "9026-08-09T021502Z"]],
        ])("%s that takes no claim is a failure that says why, not a lost race", async (_label, markers) => {
            let waited = 0;
            vi.stubGlobal("setTimeout", (go: () => void, ms: number) => {
                waited += ms;
                queueMicrotask(go);
            });
            try {
                const journal = new LockJournal();
                await journal.abandoned(LOCK, null, new Date(NOW.getTime() - 60 * 60_000), markers[1]);
                const world = new LockWorld(ROOT, markers);
                const { runner, calls } = fakeRunner((argv) =>
                    argv[0] === "mkdir" && argv[1] === "--" ? { exitCode: 1, stderr: "mkdir: Read-only file system" } : world.run(argv),
                );
                const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(NOW.getTime() + waited), true, "", journal);
                const error: unknown = await store.withLock(async () => "never").catch((e: unknown) => e);
                expect(error).toBeInstanceOf(SnapshotStoreError);
                expect((error as Error).message).toContain("Read-only file system");
                expect(calls.filter((argv) => argv[0] === "rm")).toEqual([]);
                expect(world.markers).toEqual(new Set(markers));
            } finally {
                vi.unstubAllGlobals();
            }
        });

        // The wedge this guards: runRemote's transport retry re-sends the whole
        // ssh command, so a blip AFTER the remote mkdir succeeded would re-send
        // it, hit EEXIST against this process's own fresh lock, find no marker
        // (writeMeta never ran) and treat it as held - forever, since a
        // markerless lock has no TTL. Every mutation must therefore be issued
        // with NO_RETRY_POLICY; only reads and idempotent commands may retry.
        it("issues every mutating remote command with NO_RETRY_POLICY, and reads with the default", async () => {
            const { runner, calls, policies } = lockRunner(rootListing([OLD, MID, "2026-08-07T000000Z.partial"]));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await store.withLock(async () => {
                await store.claimPartial(NEW);
                await store.remove(OLD);
            });
            // mkdir -p (root), find and df are idempotent or read-only: they keep
            // the control retry. So does the marker, because the look right after
            // it says what became of it. mkdir -- and mv -- do not, a snapshot
            // delete gets one long attempt instead of three short ones, and a
            // lock that is deleted twice can be somebody else's by then.
            const MUTATING = ["mkdir --", "mv --", "rm -rf"];
            const commands = calls.map((argv) => argv.slice(0, 2).join(" "));
            const unretried = calls.filter((_, index) => policies[index] === NO_RETRY_POLICY);
            const others = policies.filter((policy) => policy !== undefined && policy !== NO_RETRY_POLICY);
            expect(others).toEqual([]);
            // The look of a release has a retry of its own, see RELEASE_RETRY.
            const release = calls.length - 2;
            expect(calls[release].slice(0, 2)).toEqual(["find", LOCK]);
            expect(unretried).toEqual(
                calls.filter(
                    (argv, index) => index === release || (MUTATING.includes(commands[index]) && argv.at(-1) !== `${LOCK}/${NEW}`),
                ),
            );
            // Vacuity guard: the run really exercised all three mutations.
            expect(unretried.map((argv) => argv[0])).toEqual(["mkdir", "mv", "mv", "rm", "find", "rm"]);
        });

        // 60 s is a control command's budget. A big snapshot takes longer, so
        // the `rm` was killed, sent twice more next to the first one still
        // running, and the healthy server was reported as offline on every run.
        it("gives a snapshot delete hours, and every other command the control timeout", async () => {
            const { runner, calls, timeouts } = fakeRunner(rootListing([OLD, MID, "2026-08-01T000000Z.deleting"]));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
            await store.claimPartial(NEW);
            await store.remove(OLD);
            const long = calls.filter((_, index) => (timeouts[index] ?? 0) >= 60 * 60 * 1000);
            expect(long).toEqual([
                ["rm", "-rf", "--", `${ROOT}/2026-08-01T000000Z.deleting`],
                ["rm", "-rf", "--", `${ROOT}/${OLD}.deleting`],
            ]);
            expect(timeouts.filter((value) => value !== undefined)).toHaveLength(2);
        });

        // The release is the one command whose entire job is to run DURING a
        // shutdown. Handing it the store's abort signal meant `exec` SIGTERMed
        // it on sight and the retry refused to re-send it, so every graceful
        // stop mid-run left the lock on the archive for the full 24 h TTL.
        it("runs the lock release detached from the shutdown signal, and nothing else", async () => {
            const { runner, calls, detached, policies, timeouts } = lockRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await store.withLock(async () => undefined);
            const release = calls.map((_, index) => index).filter((index) => detached[index]);
            expect(release.map((index) => calls[index].slice(0, 2))).toEqual([["find", LOCK], ["rm", "-rf"]]);
            // Bounded when there is a stop only (see `store.test.ts`): a budget of its
            // own was too short for a slow server, whose lock was then never deleted.
            expect(release.map((index) => timeouts[index])).toEqual([undefined, undefined]);
            expect(release.map((index) => policies[index])).toEqual([NO_RETRY_POLICY, NO_RETRY_POLICY]);
        });

        it("releases the lock when fn throws, and rethrows fn's error", async () => {
            const { runner, calls } = lockRunner();
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW);
            await expect(
                store.withLock(async () => {
                    throw new Error("pipeline boom");
                }),
            ).rejects.toThrow("pipeline boom");
            expect(calls.at(-1)).toEqual(["rm", "-rf", "--", LOCK]);
        });
    });
});

// `"jail": false` exists for the restricted appliance account (a Hetzner
// Storage Box: ls/mkdir/mv/rm/df/rsync and nothing else). Listing with `find`
// there fails every run with "Command not found", so an unjailed store must
// list with `ls -A --` - the one listing verb such a shell always has.
describe("RemoteSnapshotStore unjailed (jail: false)", () => {
    /** Handler answering `ls` on `dir` with newline-separated basenames, everything else success. */
    function lsListing(dir: string, names: string[]) {
        return (argv: readonly string[]) =>
            argv[0] === "ls" && argv[3] === dir ? { stdout: `${names.join("\n")}\n` } : {};
    }

    it("lists the root with ls -A -- and parses newline-separated basenames", async () => {
        const { runner, calls } = fakeRunner(lsListing(ROOT, [NEW, `${MID}.partial`, OLD, ".backupkit.lock"]));
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, false);
        await expect(store.listComplete()).resolves.toEqual([OLD, NEW]);
        expect(calls).toEqual([
            ["mkdir", "-p", "--", ROOT],
            ["ls", "-A", "--", ROOT],
        ]);
    });

    it("never sends find - the appliance shell has none", async () => {
        const { runner, calls } = lockRunner(lsListing(ROOT, [OLD, NEW]));
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, false);
        await store.withLock(async () => {
            await store.listComplete();
            await store.claimPartial(NEW);
        });
        expect(calls.some((argv) => argv[0] === "find")).toBe(false);
    });

    it("verifies a promote with ls and still catches the nested rename", async () => {
        const nested = fakeRunner((argv) => {
            if (argv[0] !== "ls") {
                return {};
            }
            return argv[3] === ROOT
                ? { stdout: `${NEW}.partial\n` }
                : { stdout: `${NEW}.partial\nsome-file\n` }; // listing the promoted dir
        });
        const store = new RemoteSnapshotStore(ROOT, nested.runner, log, () => NOW, false);
        await expect(store.promote(NEW)).rejects.toThrow(/nested instead of renaming/);
    });

    it("reads the lock marker with ls, so the 24h TTL still frees a stale lock", async () => {
        const stale = "2026-08-01T000000Z"; // > 24 h before NOW
        const world = new LockWorld(ROOT, [stale]);
        const { runner, calls } = fakeRunner((argv) => world.run(argv));
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, false);
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        expect(calls.some((argv) => argv[0] === "ls" && argv[3] === `${ROOT}/.backupkit.lock`)).toBe(true);
        expect(world.markers).toBeNull();
    });
});

describe("openStore", () => {
    it("returns the local implementation for a local destination endpoint", () => {
        const store = openStore({ name: "web", dst: { kind: "local", path: "/srv/backups" }, jail: false }, { log });
        expect(store).toBeInstanceOf(LocalSnapshotStore);
    });

    it("throws when the destination is remote but no ssh settings are given", () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "myserver", alias: "myserver" };
        expect(() =>
            openStore({ name: "web", dst: { kind: "remote", remote, path: ROOT }, jail: true }, { log }),
        ).toThrow(SnapshotStoreError);
    });

    describe("remote wiring through runRemote (fake ssh binary)", () => {
        let fake: FakeBinDir;
        let sshBin: string;

        beforeEach(async () => {
            fake = await FakeBinDir.create();
            sshBin = await fake.install("ssh");
        });

        afterEach(async () => {
            await fake.dispose();
        });

        it("sends each store command as one fully quoted shell word sequence to the alias destination", async () => {
            const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "myserver", alias: "myserver" };
            const store = openStore(
                { name: "web", dst: { kind: "remote", remote, path: ROOT }, jail: true },
                {
                    log,
                    ssh: {
                        sshBin,
                        context: "unattended",
                        authSock: null,
                        env: fake.env({ ssh: [{ exit: 0 }, { exit: 0, stdout: `/srv/backups/web/${NEW}\0` }] }),
                        retryPolicy: { attempts: 1, baseDelayMs: 1, capMs: 1 },
                    },
                },
            );
            await expect(store.listComplete()).resolves.toEqual([NEW]);
            const calls = await fake.calls();
            expect(calls).toHaveLength(2);
            expect(calls[0].argv.at(-2)).toBe("myserver");
            expect(calls[0].argv.at(-1)).toBe("'mkdir' '-p' '--' '/srv/backups/web'");
            expect(calls[1].argv.at(-1)).toBe(
                "'find' '/srv/backups/web' '-maxdepth' '1' '-mindepth' '1' '-print0'",
            );
        });

        // The unit's TimeoutStopSec is 30 s, but a store command waits up to
        // runRemote's 60 s timeout and then retries - so without the signal a
        // stop against an unresponsive archive host is SIGKILLed mid-lock,
        // leaving a remote lock only the 24 h TTL clears.
        it("aborts an in-flight store command when the shutdown signal fires", async () => {
            const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "myserver", alias: "myserver" };
            const controller = new AbortController();
            const store = openStore(
                { name: "web", dst: { kind: "remote", remote, path: ROOT }, jail: true },
                {
                    log,
                    ssh: {
                        sshBin,
                        context: "unattended",
                        authSock: null,
                        // The fake ssh sleeps far past any stop budget.
                        env: fake.env({ ssh: [{ exit: 0, sleepMs: 60_000 }] }),
                        retryPolicy: { attempts: 3, baseDelayMs: 1, capMs: 2 },
                        signal: controller.signal,
                    },
                },
            );
            const started = Date.now();
            const pending = store.listComplete().then(
                () => null,
                (error: unknown) => error,
            );
            // Let the child spawn, then stop.
            await new Promise((resolve) => setTimeout(resolve, 200));
            controller.abort();
            const error = await pending;
            // exec/ SIGTERMs the child, so ssh dies on a signal and runRemote
            // reports it - and the abort stops it retrying that as a blip.
            expect(String((error as Error).message)).toContain("was killed by signal");
            // Bounded by the child's death, not by the 60 s sleep or the retries.
            expect(Date.now() - started).toBeLessThan(15_000);
        });

        // The end-to-end shape of the wedge: a transport blip on the lock
        // mkdir must NOT put a second mkdir on the wire, because the first one
        // may already have created the lock on the remote. One attempt, one
        // failed run, and the next tick retries against a lock this process can
        // still distinguish from its own.
        it("never re-sends the lock mkdir when the transport blips, even with a retrying store policy", async () => {
            const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "myserver", alias: "myserver" };
            const store = openStore(
                { name: "web", dst: { kind: "remote", remote, path: ROOT }, jail: true },
                {
                    log,
                    ssh: {
                        sshBin,
                        context: "unattended",
                        authSock: null,
                        env: fake.env({
                            ssh: [
                                { exit: 0 },
                                { exit: 255, stderr: "kex_exchange_identification: Connection closed by remote host" },
                            ],
                        }),
                        // A RETRYING store-wide policy: the per-call NO_RETRY on
                        // the mkdir must win over it.
                        retryPolicy: { attempts: 3, baseDelayMs: 1, capMs: 1 },
                    },
                },
            );
            await expect(store.withLock(async () => "never runs")).rejects.toThrow(/myserver: the connection dropped - a flaky link/);
            const calls = await fake.calls();
            const commands = calls.map((call) => call.argv.at(-1));
            expect(commands).toEqual(["'mkdir' '-p' '--' '/srv/backups/web'", "'mkdir' '--' '/srv/backups/web/.backupkit.lock'"]);
        });
    });
});

describe("mkdtemp hygiene helper", () => {
    let tmp: string;

    beforeEach(async () => {
        tmp = await mkdtemp(join(tmpdir(), "backupkit-remote-store-"));
    });

    afterEach(async () => {
        await rm(tmp, { recursive: true, force: true });
    });

    it("local stores opened via openStore operate on the destination ITSELF, with no target-name level", async () => {
        // A snapshot placed directly in the destination is the archive. If
        // openStore appended the target name again, this listing would come back
        // empty and the target would silently start a second archive one level
        // down - the pre-2.0 layout, reintroduced.
        await mkdir(join(tmp, OLD), { recursive: true });
        const store = openStore({ name: "web", dst: { kind: "local", path: tmp }, jail: false }, { log });
        await expect(store.listComplete()).resolves.toEqual([OLD]);
        await store.claimPartial(NEW);
        expect(existsSync(join(tmp, "web"))).toBe(false);
    });
});
