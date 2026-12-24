import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExecResult } from "../../exec/exec.js";
import { isTransientFailure, SshError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { formatSnapshotName } from "../../shared/snapshot-name.js";
import { runRemote, type RunRemoteOptions } from "../../ssh/ssh.js";
import { LockJournal } from "../internal/lock.js";
import { openStore } from "../store.js";
import { LockWorld } from "./lock-world.js";

vi.mock("../../ssh/ssh.js", async (original) => ({ ...(await original<typeof import("../../ssh/ssh.js")>()), runRemote: vi.fn() }));

const ROOT = "/srv/backups/web";

// A server that needed 7 seconds to log somebody in got one backup and then none:
// every release was given those 7 seconds, meant for a stop, and gave up.
describe("the release of a lock, and a stop", () => {
    /** Every command that was sent: when, in seconds, and when it ended. */
    let sent: { argv: string; from: number; to: number }[] = [];
    let lines: string[] = [];
    let world: LockWorld;

    beforeEach(() => {
        vi.useFakeTimers();
        sent = [];
        lines = [];
        world = new LockWorld(ROOT, null);
    });
    afterEach(() => void vi.useRealTimers());

    /**
     * One run over a server that needs `seconds` for each command of the release,
     * with a stop after `stopAt` seconds of it, or none. Answers with the seconds
     * the release took.
     */
    async function release(seconds: number, stopAt: number | null, withSignal = true): Promise<number> {
        const stop = new AbortController();
        let began = Infinity;
        const at = (): number => (Date.now() - began) / 1000;
        vi.mocked(runRemote).mockImplementation(async (_remote, argv, options: RunRemoteOptions) => {
            const leaving = began <= Date.now();
            const entry = { argv: argv.join(" "), from: at(), to: Infinity };
            if (leaving) {
                sent.push(entry);
                // As runRemote does: 60 s without a budget of its own, and killed by the signal.
                await new Promise<void>((resolve, reject) => {
                    const [needs, budget] = [seconds * 1000, options.timeoutMs ?? 60_000];
                    const fail = (why: string): void => reject(new SshError(why, { retriable: true }));
                    const timer = setTimeout(() => (needs <= budget ? resolve() : fail("gave up")), Math.min(needs, budget));
                    options.signal?.addEventListener("abort", () => (clearTimeout(timer), fail("killed")), { once: true });
                }).finally(() => (entry.to = at()));
            }
            return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1, ...world.run(argv) } satisfies ExecResult;
        });
        const sink = { write: (line: string) => void lines.push(line) };
        const store = openStore(
            { name: "web", dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "archive", alias: "archive" }, path: ROOT }, jail: true },
            {
                log: new Logger({ level: "warn", stdout: sink, stderr: sink }),
                lockJournal: new LockJournal(),
                ssh: { sshBin: "ssh", context: "unattended", authSock: null, signal: withSignal ? stop.signal : undefined },
            },
        );
        let took: number | null = null;
        const run = store
            .withLock(async () => {
                began = Date.now();
                if (stopAt === 0) {
                    stop.abort();
                } else if (stopAt !== null) {
                    setTimeout(() => stop.abort(), stopAt * 1000);
                }
            })
            .then(() => (took = at()));
        while (took === null) {
            await vi.advanceTimersByTimeAsync(250);
        }
        await run;
        return took;
    }

    it.each([true, false])("without a stop it has as long as every other command (there can be one: %s)", async (withSignal) => {
        expect(await release(45, null, withSignal)).toBeCloseTo(90, 0);
        expect(sent.map(({ argv }) => argv.split(" ")[0])).toEqual(["find", "rm"]);
        expect(world.markers).toBeNull();
        expect(lines).toEqual([]);
    });

    it("a stop leaves a server that answers in time its release", async () => {
        for (const stopAt of [0, 3, 8]) {
            world = new LockWorld(ROOT, null);
            expect(await release(6, stopAt)).toBeCloseTo(12, 0);
            expect(world.markers).toBeNull();
        }
        expect(lines).toEqual([]);
        // Nothing is left that keeps the process alive.
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        ["before it", 0, 0],
        ["halfway", 30, 30],
    ])("a stop %s bounds what is left of it on a server that is too slow", async (_label, stopAt, from) => {
        const took = await release(50, stopAt);
        // Two looks of 7 seconds and the pause between them; the unit waits 45 s in all.
        expect(took - from).toBeGreaterThanOrEqual(14);
        expect(took - from).toBeLessThan(17);
        expect(sent.map(({ argv }) => argv.split(" ")[0])).toEqual(["find", "find"]);
        expect(sent[0].to - from).toBeCloseTo(7, 0);
        // It stays, and is on record for the next run.
        expect(world.markers?.size).toBe(1);
        expect(lines.join("")).toContain("backupkit had to stop, and waited only 7s more for the server");
        expect(lines.join("")).not.toMatch(/offline/);
    });

    it("a stop while the delete is under way sends no second one", async () => {
        expect(await release(20, 25)).toBeLessThan(25 + 7 + 17);
        expect(sent.map(({ argv }) => argv.split(" ")[0])).toEqual(["find", "rm", "find", "find"]);
        expect(sent[1].to).toBeCloseTo(32, 0);
        expect(lines.join("")).toContain("could not release the lock");
    });

    it("what goes wrong without a stop is reported as it is", async () => {
        await release(70, null);
        expect(lines.join("")).toContain("gave up");
        expect(lines.join("")).not.toContain("had to stop");
    });

    it("every other command is killed by the stop itself, and that is a temporary problem", async () => {
        const stop = new AbortController();
        vi.mocked(runRemote).mockImplementation(async (_remote, _argv, options) => {
            expect(options.signal).toBe(stop.signal);
            throw new SshError("killed", { retriable: true });
        });
        const store = openStore(
            { name: "web", dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "archive", alias: "archive" }, path: ROOT }, jail: true },
            { log: new Logger({ level: "error" }), ssh: { sshBin: "ssh", context: "unattended", authSock: null, signal: stop.signal } },
        );
        const error: unknown = await store.listComplete().catch((e: unknown) => e);
        expect(isTransientFailure(error)).toBe(true);
    });
});

// "`backupkit unlock --force`" was the advice about one target. It clears the lock
// of every other one as well, also of the one that is being backed up right now.
it.each(["local", "remote"])("the command that a store advises names its target: %s", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "backupkit-named-"));
    try {
        const at = (days: number): Date => new Date(Date.now() + days * 24 * 60 * 60_000);
        const log = new Logger({ level: "error" });
        const [snapshot, taken] = [formatSnapshotName(at(2)), at(3)];
        await mkdir(join(root, snapshot));
        await mkdir(join(root, ".backupkit.lock"));
        await writeFile(join(root, ".backupkit.lock", "meta"), JSON.stringify({ pid: 5, hostname: "another-host", createdAt: taken.toISOString() }));
        const world = new LockWorld(ROOT, [formatSnapshotName(taken)]);
        vi.mocked(runRemote).mockImplementation(async (_remote, argv) => ({
            ...{ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 },
            ...world.run(argv),
            ...(argv[0] === "find" && argv[1] === ROOT ? { stdout: `${ROOT}/${snapshot}\0` } : {}),
        }));
        const remote = { kind: "alias", restrictedShell: false, name: "archive", alias: "archive" } as const;
        const store = openStore(
            { name: "photos", dst: kind === "local" ? { kind, path: root } : { kind: "remote", remote, path: ROOT }, jail: true },
            { log, lockJournal: new LockJournal(), ssh: { sshBin: "ssh", context: "unattended", authSock: null } },
        );
        await expect(store.withLock(async () => "no")).rejects.toThrow("`backupkit unlock photos --force`");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
