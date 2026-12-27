import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exec, minimalEnv } from "../../exec/exec.js";
import { LockHeldError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { formatSnapshotName } from "../../shared/snapshot-name.js";
import {
    forceUnlock,
    isPidAlive,
    isPidRecycled,
    isRunning,
    LockJournal,
    startTime,
    withLockScope,
    type LockBackend,
    type LockMeta,
} from "../internal/lock.js";
import { LocalSnapshotStore } from "../internal/local-store.js";

/** Silent logger for the suites. */
const log = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

/**
 * What happens right before the next `rm`: the moment in which a lock is being
 * deleted. What happens right after every try to make a folder, or to write a
 * file. The pid namespace this process is in, on a machine that has them. And
 * whether that one hides its processes.
 */
const disk = vi.hoisted(() => ({
    beforeRm: null as (() => Promise<void>) | null,
    after: null as ((step: "mkdir" | "writeFile", path: string) => Promise<void>) | null,
    namespace: null as string | null,
    hidden: false,
}));
vi.mock("node:fs/promises", async (original) => {
    const real = await original<typeof import("node:fs/promises")>();
    const rm: typeof real.rm = async (...args) => {
        await disk.beforeRm?.();
        return real.rm(...args);
    };
    const readlink = async (path: string): Promise<string> => {
        if (path !== "/proc/self/ns/pid" || disk.namespace === null) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return disk.namespace;
    };
    const readFile = (async (...args: Parameters<typeof real.readFile>) => {
        if (disk.hidden && String(args[0]).startsWith("/proc/")) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return real.readFile(...args);
    }) as typeof real.readFile;
    const mkdir = async (...args: Parameters<typeof real.mkdir>): Promise<string | undefined> => {
        try {
            return await real.mkdir(...args);
        } finally {
            await disk.after?.("mkdir", String(args[0]));
        }
    };
    const writeFile: typeof real.writeFile = async (...args) => {
        await real.writeFile(...args);
        await disk.after?.("writeFile", String(args[0]));
    };
    return { ...real, rm, readFile, readlink, mkdir, writeFile };
});

/** Run `fn` as a process on Linux whose pid namespace is `namespace`. */
async function inContainer<T>(namespace: string | null, fn: () => Promise<T>): Promise<T> {
    const { platform } = process;
    Object.defineProperty(process, "platform", { value: "linux" });
    disk.namespace = namespace;
    try {
        return await fn();
    } finally {
        Object.defineProperty(process, "platform", { value: platform });
        disk.namespace = null;
    }
}

/** Poll until `cond` holds (100 ms steps, 10 s budget). */
async function waitFor(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 1000; i += 1) {
        if (cond()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("condition never became true");
}

/** The clock of a run that starts late enough for an unconfirmed release to have come through. */
const later = (): Date => new Date(Date.now() + 5 * 60_000);

/** A date safely older than the unparseable-meta grace window. */
const OLD_LOCK_TIME = new Date(Date.now() - 60 * 60 * 1000);

describe("local store lock (mkdir + meta)", () => {
    let tmp: string;
    let root: string;
    let lockPath: string;
    let store: LocalSnapshotStore;

    beforeEach(async () => {
        tmp = await mkdtemp(join(tmpdir(), "backupkit-lock-"));
        root = join(tmp, "web");
        await mkdir(root);
        lockPath = join(root, ".backupkit.lock");
        store = new LocalSnapshotStore(root, log, undefined, "web");
    });

    afterEach(async () => {
        await rm(tmp, { recursive: true, force: true });
    });

    /** Plant a lock directory with the given meta and backdate it past the grace window. */
    async function plantLock(meta: unknown): Promise<void> {
        await mkdir(lockPath, { recursive: true });
        await writeFile(join(lockPath, "meta"), typeof meta === "string" ? meta : JSON.stringify(meta));
        await utimes(lockPath, OLD_LOCK_TIME, OLD_LOCK_TIME);
    }

    it("two concurrent withLock on one root: exactly one enters, the other gets LockHeldError", async () => {
        let entered = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const first = store.withLock(async () => {
            entered += 1;
            await gate;
            return "first";
        });
        await waitFor(() => entered === 1);
        const error = await store
            .withLock(async () => {
                entered += 1;
                return "second";
            })
            .then(
                () => null,
                (e: unknown) => e,
            );
        expect(error).toBeInstanceOf(LockHeldError);
        expect((error as LockHeldError).pid).toBe(process.pid);
        expect((error as LockHeldError).hostname).toBe(hostname());
        expect(entered).toBe(1);
        release();
        await expect(first).resolves.toBe("first");
    });

    it("releases the lock after fn resolves, so the next withLock enters", async () => {
        await store.withLock(async () => "a");
        expect(existsSync(lockPath)).toBe(false);
        await expect(store.withLock(async () => "b")).resolves.toBe("b");
    });

    it("releases the lock in finally when fn throws, and rethrows fn's error", async () => {
        await expect(
            store.withLock(async () => {
                throw new Error("pipeline boom");
            }),
        ).rejects.toThrow("pipeline boom");
        expect(existsSync(lockPath)).toBe(false);
        await expect(store.withLock(async () => "recovered")).resolves.toBe("recovered");
    });

    it("records pid, pid start time, hostname, and createdAt in the meta file", async () => {
        await store.withLock(async () => {
            const meta = JSON.parse(await readFile(join(lockPath, "meta"), "utf8")) as LockMeta;
            expect(meta.pid).toBe(process.pid);
            expect(meta.hostname).toBe(hostname());
            expect(typeof meta.pidStartTime).toBe("string");
            expect(meta.pidStartTime).not.toBe("");
            expect(meta).toMatchObject(JSON.parse(JSON.stringify(await startTime(process.pid))) as object);
            expect(new Date(meta.createdAt).getTime()).not.toBeNaN();
        });
    });

    it("takes over a stale lock whose recorded pid is dead", async () => {
        const child = await exec(process.execPath, ["-e", "console.log(process.pid)"], { timeoutMs: 10_000 });
        const deadPid = Number(child.stdout.trim());
        expect(Number.isInteger(deadPid)).toBe(true);
        await plantLock({
            pid: deadPid,
            pidStartTime: "gone",
            hostname: hostname(),
            createdAt: new Date().toISOString(),
        });
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
        expect(existsSync(lockPath)).toBe(false);
    });

    // A pid probe proves nothing about ANOTHER host's process table. On a shared
    // archive (NFS/SMB, or two containers with separate pid namespaces) this host
    // sees the other's live pid as dead-or-recycled; stealing that lock then lets
    // claimPartial reap the other host's in-flight snapshot.
    it("never steals a lock held by another host, even when the recorded pid looks dead here", async () => {
        const child = await exec(process.execPath, ["-e", "console.log(process.pid)"], { timeoutMs: 10_000 });
        await plantLock({
            pid: Number(child.stdout.trim()),
            pidStartTime: "gone",
            hostname: `${hostname()}-other`,
            createdAt: new Date().toISOString(),
        });
        await expect(store.withLock(async () => "took over")).rejects.toBeInstanceOf(LockHeldError);
        expect(existsSync(lockPath)).toBe(true);
    });

    // Two containers of one compose file, both with `hostname: backup`: the pid of
    // one is dead in the other, which took its live lock at once.
    it("never steals the lock of another container with the same hostname", async () => {
        const dead = 2 ** 22 + 1;
        const meta = { pid: dead, pidStartTime: "x", hostname: hostname(), pidNamespace: "pid:[1]", createdAt: new Date().toISOString() };
        // Not knowing where we are is no proof that it is the same place.
        for (const here of ["pid:[2]", null]) {
            await plantLock(meta);
            await inContainer(here, async () => {
                await expect(store.withLock(async () => "no")).rejects.toThrow(`held by pid ${dead} in another container`);
                await expect(store.unlock(false)).resolves.toMatchObject({ status: "held" });
            });
        }
        await inContainer("pid:[1]", async () => {
            await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
        });
        await plantLock({ ...meta, createdAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
        await inContainer("pid:[2]", async () => {
            await expect(store.withLock(async () => "past its TTL")).resolves.toBe("past its TTL");
        });
    });

    it("writes down which container took the lock, where that can be told", async () => {
        const recorded = () => store.withLock(async () => JSON.parse(await readFile(join(lockPath, "meta"), "utf8")) as LockMeta);
        expect((await inContainer("pid:[1]", recorded)).pidNamespace).toBe("pid:[1]");
        expect(await inContainer(null, recorded)).not.toHaveProperty("pidNamespace");
        // A lock without it is judged as it was before: this one is of a dead process here.
        await plantLock({ pid: 2 ** 22 + 1, pidStartTime: "x", hostname: hostname(), createdAt: new Date().toISOString() });
        await expect(inContainer("pid:[2]", () => store.withLock(async () => "took over"))).resolves.toBe("took over");
    });

    it("a foreign lock past the 24h TTL is stale, and so is one dated in the future", async () => {
        for (const createdAt of [
            new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(),
        ]) {
            await rm(lockPath, { recursive: true, force: true });
            await plantLock({ pid: process.pid, pidStartTime: null, hostname: `${hostname()}-other`, createdAt });
            await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
        }
    });

    // The lock was three days old to a machine that had started with the clock of
    // three days ago, and it took it from a live backup of another host.
    it("a foreign lock is not past its TTL by a clock that is behind the snapshots", async () => {
        const day = 24 * 60 * 60 * 1000;
        const at = (days: number): Date => new Date(Date.now() + days * day);
        await plantLock({ pid: 5, pidStartTime: "x", hostname: `${hostname()}-other`, createdAt: at(3).toISOString() });
        const snapshot = join(root, formatSnapshotName(at(2)));
        await mkdir(snapshot);
        // Without its name, the command clears the lock of every other target too.
        await expect(store.withLock(async () => "no")).rejects.toThrow(/clock is behind the newest snapshot there, .*Check the clock.*`backupkit unlock web --force`\)$/);
        await expect(store.unlock(false)).resolves.toMatchObject({ status: "held", detail: expect.stringContaining("Check the clock") });
        await rename(snapshot, join(root, formatSnapshotName(at(-2))));
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
    });

    // Another user of this machine writes a meta that only that user can read. It
    // counted as missing, so half a minute later the lock of a live backup was
    // stale, and the run FAILED on taking it over.
    it.skipIf(process.getuid?.() === 0)("a lock whose meta may not be read is held, and says whose it is", async () => {
        await plantLock({ pid: 99_997, pidStartTime: "x", hostname: hostname(), createdAt: OLD_LOCK_TIME.toISOString() });
        await chmod(join(lockPath, "meta"), 0o000);
        const error = await store.withLock(async () => "no").then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(LockHeldError);
        expect(String(error)).toContain(
            `taken by another user, uid ${process.getuid?.()}; if that run is gone, that user or root can clear the lock with \`backupkit unlock web\``,
        );
        expect(await readdir(lockPath)).toEqual(["meta"]);
        await chmod(join(lockPath, "meta"), 0o600);
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
    });

    // Every backup that ended while another one was looking made that one warn
    // about a stale lock that it had removed: 32 times in 986 runs.
    it("a lock that is released right before the look was no stale lock", async () => {
        const lines: string[] = [];
        const sink = { write: (line: string) => void lines.push(line) };
        store = new LocalSnapshotStore(root, new Logger({ level: "info", stdout: sink, stderr: sink }));
        /** The lock is held at the next `times` tries to take it, and gone right after each of them. */
        const busy = async (times: number): Promise<void> => {
            await mkdir(lockPath);
            disk.after = async (step, path) => {
                if (step === "mkdir" && path === lockPath) {
                    times -= 1;
                    disk.after = times > 0 ? disk.after : null;
                    await rm(lockPath, { recursive: true, force: true });
                }
            };
        };
        try {
            await busy(1);
            await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
            await busy(1);
            await expect(store.unlock(false)).resolves.toEqual({ status: "none" });
            expect(lines).toEqual([]);
        } finally {
            disk.after = null;
        }
    });

    it("three of them in a row are contention, not a failed run", async () => {
        const held = new LockHeldError("busy", { pid: null, hostname: null });
        const backend: LockBackend = {
            lockPath,
            tryAcquire: async () => false,
            writeMeta: async () => undefined,
            inspect: async () => ({ stale: true, pid: null, hostname: null, detail: "lock disappeared", absent: held }),
            takeOver: () => expect.fail("there is no lock to take over"),
            release: async () => undefined,
            remove: async () => undefined,
        };
        await expect(withLockScope(backend, log, async () => "no")).rejects.toBe(held);
        expect(await forceUnlock(backend, false)).toEqual({ status: "none" });
    });

    // This process was suspended for half a minute between making the lock and its
    // meta. Another run took the lock for an abandoned one, and was done with it.
    it.each(["mkdir", "writeFile"] as const)("a lock that is gone after our %s is a lost one, not a failure", async (last) => {
        disk.after = async (step, path) => {
            if (step === last && path.startsWith(lockPath)) {
                disk.after = null;
                await rm(lockPath, { recursive: true });
            }
        };
        const error: unknown = await store.withLock(async () => "no").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LockHeldError);
        expect(String(error)).toContain("another backupkit took over the lock");
        expect(existsSync(lockPath)).toBe(false);
    });

    it("but one that is gone with the whole archive is a failure that says so", async () => {
        disk.after = async () => {
            disk.after = null;
            await rm(root, { recursive: true });
        };
        const error: unknown = await store.withLock(async () => "no").catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(LockHeldError);
        expect(String(error)).toContain("ENOENT");
    });

    // Its clock was an hour ahead when the machine crashed. Until that hour was
    // over nobody got in, and `unlock` without `--force` did not help either.
    it.each(["a lock without a meta", "an unfinished takeover"])("%s that is dated in the future is an old one", async (which) => {
        const ahead = new Date(Date.now() + 60 * 60_000);
        await plantLock(which === "a lock without a meta" ? "" : { pid: 2 ** 22 + 1, pidStartTime: "x", hostname: hostname(), createdAt: ahead.toISOString() });
        if (which === "an unfinished takeover") {
            await mkdir(join(lockPath, "takeover-1"));
            await utimes(join(lockPath, "takeover-1"), ahead, ahead);
        }
        await utimes(lockPath, ahead, ahead);
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
        expect(existsSync(lockPath)).toBe(false);
    });

    it("takes over a stale lock whose live pid has a mismatched start time (recycled pid)", async () => {
        await plantLock({
            pid: process.pid,
            pidStartTime: "definitely not our start time",
            hostname: hostname(),
            createdAt: new Date().toISOString(),
        });
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
    });

    // `ps` timed out when the lock was taken. The holder is alive all the same.
    it("a live holder whose start time was never recorded is judged on age, not robbed", async () => {
        const meta = { pid: process.pid, pidStartTime: null, hostname: hostname() };
        await plantLock({ ...meta, createdAt: new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString() });
        await expect(store.withLock(async () => "never")).rejects.toThrow("start time unknown");
        await rm(lockPath, { recursive: true });
        await plantLock({ ...meta, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
    });

    // A Mac that has just woken up can be too slow with `ps`: the lock of a run that had slept for a day was taken.
    it("one whose start time cannot be looked up now, but was recorded, is not robbed where nothing hides processes", async () => {
        const { platform, env } = process;
        const path = env.PATH;
        Object.defineProperty(process, "platform", { value: "darwin" });
        env.PATH = "/nonexistent";
        try {
            await plantLock({ pid: process.pid, pidStartTime: "12345", hostname: hostname(), createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
            await expect(store.withLock(async () => "never")).rejects.toThrow(LockHeldError);
        } finally {
            env.PATH = path;
            Object.defineProperty(process, "platform", { value: platform });
        }
    });

    // After a power cut its pid was that of another user's process, on a Linux that hides those: the target stayed locked for as long as that ran.
    it("so is one whose start time cannot be looked up any more", async () => {
        disk.hidden = true;
        try {
            const meta = { pid: process.pid, pidStartTime: "12345", hostname: hostname() };
            await inContainer(null, async () => {
                await plantLock({ ...meta, createdAt: new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString() });
                await expect(store.withLock(async () => "never")).rejects.toThrow("start time cannot be looked up");
                await rm(lockPath, { recursive: true });
                await plantLock({ ...meta, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
                await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
            });
        } finally {
            disk.hidden = false;
        }
    });

    // The only thing a contender on ANOTHER host has to go by is createdAt.
    it("a run longer than a day keeps its createdAt fresh, and never brings a cleared lock back", async () => {
        const createdAt = async () => (JSON.parse(await readFile(join(lockPath, "meta"), "utf8")) as LockMeta).createdAt;
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            let clock = new Date("2026-08-10T00:00:00.000Z");
            store = new LocalSnapshotStore(root, log, () => clock);
            await store.withLock(async () => {
                expect(await createdAt()).toBe("2026-08-10T00:00:00.000Z");
                const before = (await stat(join(lockPath, "meta"))).ino;
                clock = new Date("2026-08-11T06:00:00.000Z");
                vi.advanceTimersByTime(60 * 60 * 1000);
                await vi.waitFor(async () => expect(await createdAt()).toBe("2026-08-11T06:00:00.000Z"), 30_000);
                // Replaced as a whole: a contender that reads half of it calls the lock stale.
                expect((await stat(join(lockPath, "meta"))).ino).not.toBe(before);
                await rm(lockPath, { recursive: true });
                vi.advanceTimersByTime(60 * 60 * 1000);
            });
            expect(existsSync(lockPath)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("takes over a lock with unparseable meta once it is past the grace window", async () => {
        await plantLock("this is not json {");
        await expect(store.withLock(async () => "took over")).resolves.toBe("took over");
    });

    it("does NOT steal a fresh meta-less lock (young-lock grace window)", async () => {
        await mkdir(lockPath, { recursive: true });
        // No meta, mtime is now: a winner mid-acquisition. Must be treated as held.
        await expect(store.withLock(async () => "never")).rejects.toBeInstanceOf(LockHeldError);
        expect(existsSync(lockPath)).toBe(true);
    });

    it("refuses to run fn while a live holder with matching identity exists", async () => {
        await plantLock({
            pid: process.pid,
            ...(await startTime(process.pid)),
            hostname: hostname(),
            createdAt: new Date().toISOString(),
        });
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
        // The live lock was left alone.
        expect(existsSync(lockPath)).toBe(true);
    });

    // A daemon lives for weeks, and "that pid is alive" was true for as long: once it
    // could not remove its lock, it never backed up to that disk again.
    describe("a lock that this very process left behind", () => {
        const kept = (): string => `${lockPath}.kept`;

        /** Run once, and have the lock of that run back in its place afterwards, as on a disk that was unplugged. */
        async function leave(): Promise<void> {
            await store.withLock(() => rename(lockPath, kept()));
            await rename(kept(), lockPath);
        }

        it("is retaken by its next run, also by another engine in it", async () => {
            for (const next of [store, new LocalSnapshotStore(root, log)]) {
                await leave();
                await expect(next.withLock(async () => "ran")).resolves.toBe("ran");
                expect(existsSync(lockPath)).toBe(false);
            }
        });

        // The process said that it was out before it deleted the lock. Another
        // engine in it then took the lock while it was being deleted: one run
        // failed on a file that was gone, and now and then both were inside.
        it("is not one that it is still deleting", async () => {
            let error: unknown = null;
            disk.beforeRm = async () => {
                disk.beforeRm = null;
                error = await new LocalSnapshotStore(root, log).withLock(async () => undefined).catch((e: unknown) => e);
            };
            await store.withLock(async () => undefined);
            expect(error).toBeInstanceOf(LockHeldError);
            expect(existsSync(lockPath)).toBe(false);
        });

        it("is cleared by `unlock` without --force", async () => {
            await leave();
            await expect(store.unlock(false)).resolves.toMatchObject({ status: "removed" });
        });

        it("is kept while the run that took it goes on, hour after hour", async () => {
            // The clock as well: on a fast disk the refresh was in the millisecond of the lock itself, and wrote the same text.
            vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
            try {
                await store.withLock(async () => {
                    const createdAt = async (): Promise<number> => Date.parse((JSON.parse(await readFile(join(lockPath, "meta"), "utf8")) as LockMeta).createdAt);
                    const before = await createdAt();
                    vi.advanceTimersByTime(60 * 60 * 1000);
                    await vi.waitFor(async () => expect(await createdAt()).toBeGreaterThanOrEqual(before + 60 * 60 * 1000), 30_000);
                    await expect(new LocalSnapshotStore(root, log).withLock(async () => "never")).rejects.toBeInstanceOf(LockHeldError);
                });
            } finally {
                vi.useRealTimers();
            }
        });

        // A worker thread has the same pid, and does not know what this one is doing.
        it.each([
            ["another thread of this process", "4a1c5c0e-0000-4000-8000-000000000000/1"],
            ["version 2.5.0", undefined],
            ["something else", 5],
        ])("is left alone when it was taken by %s", async (_label, scope) => {
            await leave();
            const meta = JSON.parse(await readFile(join(lockPath, "meta"), "utf8")) as LockMeta;
            await writeFile(join(lockPath, "meta"), JSON.stringify({ ...meta, scope }));
            await expect(store.withLock(async () => "never")).rejects.toThrow(`pid ${process.pid}`);
        });

        // The line promised a retake "after 3m", by any run. For a local lock both were untrue.
        it.skipIf(process.getuid?.() === 0)("the warning says who retakes it", async () => {
            const lines: string[] = [];
            const sink = { write: (text: string) => void lines.push(text) };
            store = new LocalSnapshotStore(root, new Logger({ level: "warn", stdout: sink, stderr: sink }));
            await store.withLock(() => chmod(root, 0o500));
            await chmod(root, 0o700);
            expect(lines.join("")).toContain("the next run of this process retakes it, and any run does once this process has ended");
            await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        });
    });

    it("a pre-planted symlink lock is unlinked as stale, never followed", async () => {
        const victim = join(tmp, "victim");
        await mkdir(victim, { recursive: true });
        await writeFile(join(victim, "precious"), "do not delete");
        await mkdir(root, { recursive: true });
        await symlink(victim, lockPath);
        await expect(store.withLock(async () => "ok")).resolves.toBe("ok");
        // The symlink target survived untouched; the link itself is gone.
        expect(existsSync(join(victim, "precious"))).toBe(true);
        expect(existsSync(lockPath)).toBe(false);
    });
});

describe("unlock (the operator escape hatch behind `backupkit unlock`)", () => {
    let tmp: string;
    let root: string;
    let lockPath: string;
    let store: LocalSnapshotStore;

    beforeEach(async () => {
        tmp = await mkdtemp(join(tmpdir(), "backupkit-unlock-"));
        root = join(tmp, "web");
        await mkdir(root);
        lockPath = join(root, ".backupkit.lock");
        store = new LocalSnapshotStore(root, log, undefined, "web");
    });

    afterEach(async () => {
        await rm(tmp, { recursive: true, force: true });
    });

    /** Plant a lock directory with the given meta, backdated past the grace window. */
    async function plantLock(meta: unknown): Promise<void> {
        await mkdir(lockPath, { recursive: true });
        await writeFile(join(lockPath, "meta"), JSON.stringify(meta));
        await utimes(lockPath, OLD_LOCK_TIME, OLD_LOCK_TIME);
    }

    it("reports `none` when nothing is holding it, and leaves no lock behind", async () => {
        // Existence is probed by ACQUIRING, so the probe itself must not leak
        // the very thing this verb exists to clean up.
        await expect(store.unlock(false)).resolves.toEqual({ status: "none" });
        expect(existsSync(lockPath)).toBe(false);
    });

    it("removes a stale lock without --force (a dead holder is nobody's live run)", async () => {
        await plantLock({ pid: 999999, pidStartTime: null, hostname: hostname(), createdAt: OLD_LOCK_TIME.toISOString() });
        const outcome = await store.unlock(false);
        expect(outcome.status).toBe("removed");
        expect(existsSync(lockPath)).toBe(false);
    });

    it("refuses a LIVE lock without --force and leaves it exactly where it was", async () => {
        // process.pid is alive by definition - the one case an operator cannot
        // adjudicate from the message alone, so the default must not delete it.
        await plantLock({
            pid: process.pid,
            ...(await startTime(process.pid)),
            hostname: hostname(),
            createdAt: new Date().toISOString(),
        });
        const outcome = await store.unlock(false);
        expect(outcome.status).toBe("held");
        expect(existsSync(lockPath)).toBe(true);
        expect(existsSync(join(lockPath, "meta"))).toBe(true);
    });

    it("clears that same live lock with --force", async () => {
        await plantLock({
            pid: process.pid,
            ...(await startTime(process.pid)),
            hostname: hostname(),
            createdAt: new Date().toISOString(),
        });
        expect((await store.unlock(true)).status).toBe("removed");
        expect(existsSync(lockPath)).toBe(false);
    });

    it("a cleared lock is immediately re-acquirable", async () => {
        await plantLock({ pid: 999999, pidStartTime: null, hostname: hostname(), createdAt: OLD_LOCK_TIME.toISOString() });
        await store.unlock(true);
        await expect(store.withLock(async () => "ok")).resolves.toBe("ok");
    });
});

// Regression (HIGH): the stale-lock steal was a blind `remove()` of whatever
// sat at the lock path at that moment, not of the instance `inspect()` had
// judged - so two contenders over ONE pre-existing stale lock BOTH ended up
// holding it: A removed the stale lock, acquired and wrote its meta while B -
// one round-trip behind, still holding its own stale observation - removed A's
// LIVE lock and acquired too. Measured over a fake jail runner with realistic
// per-command latency: at a 200 ms stagger both processes were inside at once,
// timeline [A IN, B IN, A OUT, B OUT]. B's claimPartial then renamed A's
// in-flight <snapA>.partial away, A kept writing into a recreated one holding
// only the post-rename remainder, and A promoted that truncated tree and
// reported success - after which it became the --link-dest basis and the
// newest-snapshot floor while real history aged out.
//
// The interleaving is reproduced deterministically here: contender B's
// `inspect` observes the lock, and A's ENTIRE steal (remove, acquire, write
// meta) lands before B acts on that observation.
describe("stale-lock takeover is not a TOCTOU (two contenders, one stale lock)", () => {
    /**
     * A `LockBackend` over one in-memory lock path, modelling what both real
     * backends do: `tryAcquire` creates the lock only when the path is free and
     * every creation is a NEW instance; a freshly created lock inspects as HELD
     * (the local backend's META_GRACE_MS window, the remote backend's
     * markerless-lock grace) while the pre-planted one inspects as stale; and
     * `takeOver` is won by one contender per instance, and only on the instance
     * it judged.
     */
    function fakeWorld() {
        const world = { lock: { instance: 0, stale: true } as { instance: number; stale: boolean } | null, next: 1 };
        const backend = (afterInspect?: () => Promise<void>): LockBackend => {
            let observed: number | null = null;
            return {
                lockPath: "/archive/web/.backupkit.lock",
                async tryAcquire() {
                    if (world.lock !== null) {
                        return false;
                    }
                    world.lock = { instance: world.next, stale: false };
                    world.next += 1;
                    return true;
                },
                async writeMeta() {},
                async inspect() {
                    const seen = world.lock;
                    observed = seen?.instance ?? null;
                    // The other contender's whole steal lands here: the answer
                    // below describes the lock as it was when we looked.
                    await afterInspect?.();
                    return seen === null
                        ? { stale: true, pid: null, hostname: null, detail: "lock disappeared" }
                        : { stale: seen.stale, pid: null, hostname: null, detail: `instance ${seen.instance}` };
                },
                async takeOver() {
                    if (world.lock === null || world.lock.instance !== observed) {
                        return false;
                    }
                    world.lock = { instance: world.next, stale: false };
                    world.next += 1;
                    return true;
                },
                async release() {
                    world.lock = null;
                },
                async remove() {
                    world.lock = null;
                },
            };
        };
        return { world, backend };
    }

    it("only one contender ever gets inside; the loser reports the lock held", async () => {
        const { world, backend } = fakeWorld();
        let inside = 0;
        let bothInsideAtOnce = false;
        const timeline: string[] = [];
        let announceA!: () => void;
        const aIsInside = new Promise<void>((resolve) => {
            announceA = resolve;
        });
        let releaseA!: () => void;
        const aMayLeave = new Promise<void>((resolve) => {
            releaseA = resolve;
        });
        /** Enter the critical section as `label`, recording any overlap. */
        function enter(label: string): void {
            inside += 1;
            timeline.push(`${label} IN`);
            bothInsideAtOnce = bothInsideAtOnce || inside > 1;
        }
        /** Leave the critical section as `label`. */
        function leave(label: string): void {
            inside -= 1;
            timeline.push(`${label} OUT`);
        }

        let a: Promise<string> | null = null;
        // B observes the stale lock; A's ENTIRE steal then completes and A is
        // holding a LIVE lock by the time B acts on its stale observation.
        const b = withLockScope(
            backend(async () => {
                if (a === null) {
                    a = withLockScope(backend(), log, async () => {
                        enter("A");
                        announceA();
                        await aMayLeave;
                        leave("A");
                        return "A";
                    });
                    await aIsInside;
                }
            }),
            log,
            async () => {
                enter("B");
                leave("B");
                return "B";
            },
        );
        const outcome = await b.then(
            (value) => value,
            (error: unknown) => error,
        );
        expect(bothInsideAtOnce).toBe(false);
        expect(outcome).toBeInstanceOf(LockHeldError);
        // A's lock survived B's attempt and is released structurally.
        expect(world.lock).not.toBeNull();
        releaseA();
        await expect(a).resolves.toBe("A");
        expect(timeline).toEqual(["A IN", "A OUT"]);
        expect(world.lock).toBeNull();
    });

    it("a stale lock nobody else contends for is still taken over", async () => {
        const { world, backend } = fakeWorld();
        await expect(withLockScope(backend(), log, async () => "took over")).resolves.toBe("took over");
        expect(world.lock).toBeNull();
    });
});

describe("startTime", () => {
    it("returns the same non-empty value for the current process every time", async () => {
        const first = await startTime(process.pid);
        expect(first.pidStartTime).toMatch(/./);
        expect(await startTime(process.pid)).toEqual(first);
    });

    it("is unknown for a pid that does not exist", async () => {
        expect((await startTime(2 ** 30)).pidStartTime).toBeNull();
    });

    // A 2.5.0 daemon that still ran beside the new version compared its own
    // local time with the UTC one it found in the lock, took the live lock for a
    // dead one, and promoted the snapshot the new version was still writing.
    it.skipIf(process.platform === "linux")("keeps the form that 2.5.0 compares, next to the UTC one", async () => {
        const asOld = await exec("ps", ["-p", String(process.pid), "-o", "lstart="], { env: minimalEnv() });
        const utc = await exec("ps", ["-p", String(process.pid), "-o", "lstart="], { env: { ...minimalEnv(), TZ: "UTC" } });
        expect(await startTime(process.pid)).toEqual({ pidStartTime: asOld.stdout.trim(), pidStartTimeUtc: utc.stdout.trim() });
    });
});

it("isRunning: only a process that is there, and is the one that wrote it down", async () => {
    const own = { pid: process.pid, ...(await startTime(process.pid)) };
    expect(await isRunning(own)).toBe(true);
    expect(await isRunning({ ...own, pidStartTime: "Mon Jan  1 00:00:00 2001", pidStartTimeUtc: "Mon Jan  1 00:00:00 2001" })).toBe(false);
    expect(await isRunning({ ...own, pid: 2 ** 30 })).toBe(false);
    expect(await isRunning({ ...own, pidNamespace: "pid:[1]" })).toBe(false);
});

describe("isPidRecycled", () => {
    const OTHER = "Mon Jan  1 00:00:00 2001";

    it("is false for the recorded start time and true for another one", async () => {
        expect(await isPidRecycled(process.pid, await startTime(process.pid))).toBe(false);
        expect(await isPidRecycled(process.pid, { pidStartTime: OTHER })).toBe(true);
    });

    it.each([null, ""])("an unknown recorded start time (%j) proves nothing", async (recorded) => {
        expect(await isPidRecycled(process.pid, { pidStartTime: recorded, pidStartTimeUtc: recorded })).toBe(false);
    });

    // Otherwise the upgrade itself steals the lock of a run that is in progress.
    it("knows a record of version 2.5.0, which has no UTC form", async () => {
        const { pidStartTime } = await startTime(process.pid);
        expect(await isPidRecycled(process.pid, { pidStartTime })).toBe(false);
    });

    // A `ps` that is killed or missing says nothing about the process it was asked about.
    it("a start time that cannot be looked up now proves nothing either", async () => {
        expect(await isPidRecycled(2 ** 30, { pidStartTime: OTHER, pidStartTimeUtc: OTHER })).toBe(false);
    });

    describe.skipIf(process.platform === "linux")("on a machine that moved to another time zone", () => {
        // The laptop flew to another time zone while a 2.5.0 backup was running.
        it("a record of 2.5.0 that is whole quarter hours off is the same process in another time zone", async () => {
            const started = Date.parse((await startTime(process.pid)).pidStartTime ?? "");
            const written = (ms: number): string => new Date(started + ms).toString().slice(0, 24);
            const MINUTE = 60_000;
            for (const [apart, recycled] of [
                [60 * MINUTE, false],
                [-(5 * 60 + 45) * MINUTE, false],
                [60 * MINUTE + 1000, true],
                [27 * 60 * MINUTE, true],
            ] as const) {
                expect(await isPidRecycled(process.pid, { pidStartTime: written(apart) })).toBe(recycled);
            }
        });

        // Flying home during a long backup made that backup look like a dead
        // process and gave its lock away.
        it("goes by the UTC form, in both directions", async () => {
            const { pidStartTimeUtc } = await startTime(process.pid);
            expect(await isPidRecycled(process.pid, { pidStartTime: OTHER, pidStartTimeUtc })).toBe(false);
            const { pidStartTime } = await startTime(process.pid);
            expect(await isPidRecycled(process.pid, { pidStartTime, pidStartTimeUtc: OTHER })).toBe(true);
        });
    });
});

describe("isPidAlive", () => {
    it("knows this process, and a pid nobody has", () => {
        expect(isPidAlive(process.pid)).toBe(true);
        expect(isPidAlive(2 ** 30)).toBe(false);
    });

    // Otherwise a normal user's run takes the live lock of root's daemon.
    it("a process this user may not signal is alive", () => {
        const kill = vi.spyOn(process, "kill").mockImplementation(() => {
            throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        });
        try {
            expect(isPidAlive(1)).toBe(true);
        } finally {
            kill.mockRestore();
        }
    });
});

/**
 * A `LockBackend` over one in-memory lock that carries an acquisition
 * TOKEN, modelling the remote backend: `tryAcquire` wins the lock and
 * stamps `ownerToken`; `writeMeta` records that token in the lock;
 * `inspect` reports it back as `LockInspection.token`. The three knobs are
 * the three things the field bug and its neighbours turn on - a release
 * that fails, a lock that cannot be read, and a lock caught mid-acquire.
 */
function makeTokenWorld(options: { unreadable?: boolean } = {}) {
    const world = { lock: null as { token: string | null; claim?: string } | null, next: 1, removes: 0, failRemove: false };
    const backend = (): LockBackend & { ownerToken?: string } => {
        const self = {
            lockPath: "/archive/web/.backupkit.lock",
            ownerToken: undefined as string | undefined,
            async tryAcquire() {
                if (world.lock !== null) {
                    return false;
                }
                // Markerless until writeMeta lands - the real two-round-trip
                // acquire, whose gap is where a forever-lock comes from.
                world.lock = { token: null };
                self.ownerToken = `2026-08-10T03150${world.next}Z`;
                world.next += 1;
                return true;
            },
            async writeMeta() {
                (world.lock as { token: string | null }).token = self.ownerToken ?? null;
            },
            async inspect() {
                if (options.unreadable === true) {
                    // `token` stays UNDEFINED: we could not read the lock.
                    return { stale: false, pid: null, hostname: null, detail: "lock unreadable (assuming held)" };
                }
                return world.lock === null
                    ? { stale: true, pid: null, hostname: null, detail: "lock disappeared", token: null }
                    : { stale: false, pid: null, hostname: null, detail: "in TTL", token: world.lock.token, claim: world.lock.claim };
            },
            async takeOver() {
                await self.remove();
                return self.tryAcquire();
            },
            release: () => self.remove(),
            async remove(): Promise<void> {
                world.removes += 1;
                if (world.failRemove) {
                    throw new Error("the hostname could not be resolved");
                }
                world.lock = null;
            },
        };
        return self;
    };
    return { world, backend };
}

// The bug this whole mechanism exists for, from the field: a `backupkit start`
// daemon lost DNS mid-run on a push target. The release of a REMOTE lock is
// itself an ssh command, so it failed too - and because the run had already
// failed, the release error was only logged. The lock stayed on the archive
// host, and the SAME still-running daemon was then locked out of its own target
// for 24 h, logging "skipped, the archive is locked" every
// 30 s tick until the TTL expired.
//
// The fix rests on one observation: `inspect()` already reads a value that
// uniquely identifies ONE acquisition, and used to throw it away. Only the
// process that WON the mkdir ever writes a token, so "the token I see is the
// token I wrote and never confirmed releasing" proves the lock is mine.
describe("lock journal: reclaiming a lock this process could not release", () => {
    it("retakes a lock whose release failed, instead of waiting out the 24h TTL", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        await expect(withLockScope(backend(), log, async () => "first", journal)).resolves.toBe("first");
        // The lock is still on the "archive": the release could not run.
        expect(world.lock).not.toBeNull();

        world.failRemove = false;
        let ran = false;
        await expect(
            withLockScope(
                backend(),
                log,
                async () => {
                    ran = true;
                    return "second";
                },
                journal,
                later,
            ),
        ).resolves.toBe("second");
        expect(ran).toBe(true);
        expect(world.lock).toBeNull();
    });

    // The first `rm` got no answer in time and is still on its way. A lock taken
    // now would be deleted by it.
    it("does not retake it while the unanswered release can still arrive, and says why", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "first", journal);
        world.failRemove = false;
        const soon = (seconds: number) => (): Date => new Date(Date.now() + seconds * 1000);
        const says = new Set<string>();
        for (const seconds of [0, 290]) {
            for (const again of [withLockScope(backend(), log, async () => "no", journal, soon(seconds)), forceUnlock(backend(), false, journal, soon(seconds))]) {
                const error = await again.then(() => null, (e: unknown) => e);
                expect(error).toBeInstanceOf(LockHeldError);
                says.add((error as LockHeldError).message);
            }
        }
        // One text, the same on every tick, that sends nobody to `--force`: a lock taken after that would be deleted.
        expect(says.size).toBe(1);
        const [text] = says;
        expect(text).toMatch(/^no backup is running, but the server did not confirm .* If that one has only just ended, try again in a moment\. .* the next run from \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ on takes it back by itself, 5m after/);
        expect(text).not.toMatch(/force|another backupkit/);
        const from = Date.parse(/from (\S+) on/.exec(text)?.[1] ?? "");
        expect(Math.abs(from - (Date.now() + 300_000))).toBeLessThan(5000);
        await expect(withLockScope(backend(), log, async () => "second", journal, soon(301))).resolves.toBe("second");
    });

    // The first delete is still on its way, and would take the lock of a run that starts now.
    it("cleared with --force all the same, it says until when to wait", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "first", journal);
        world.failRemove = false;
        const outcome = await forceUnlock(backend(), true, journal);
        expect(outcome).toMatchObject({ status: "removed", detail: expect.stringMatching(/a run that is over, .* until \d{4}-\S+Z: start the next run after that$/) });
        expect(world.lock).toBeNull();
    });

    // A release failure after a SUCCESSFUL run used to be rethrown, turning a
    // promoted snapshot with completed retention into a `failed` report that
    // fed the backoff - a lie about the backup, to report the truth about a lock.
    it("a failed release does not turn a successful run into a failure", async () => {
        const { world, backend } = makeTokenWorld();
        world.failRemove = true;
        await expect(withLockScope(backend(), log, async () => "done", new LockJournal())).resolves.toBe("done");
    });

    it("refuses to reclaim while this process is still inside the scope", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        let inner: unknown = null;
        await withLockScope(
            backend(),
            log,
            async () => {
                inner = await withLockScope(backend(), log, async () => "nested", journal).catch((error: unknown) => error);
            },
            journal,
        );
        expect(inner).toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
    });

    // A laptop fell asleep while one process waited for its look at the lock. The
    // other one ended its run right after waking up, and by the time from before
    // the sleep its delete had been on the way for an hour.
    it("goes by the time after the look, not before it", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        let asleep = 0;
        const now = (): Date => new Date(Date.now() + asleep);
        for (const attempt of [withLockScope, forceUnlock]) {
            const lock = backend();
            const inspect = lock.inspect.bind(lock);
            let look!: () => void;
            const looking = new Promise<void>((resolve) => (look = resolve));
            let answer!: () => void;
            const answered = new Promise<void>((resolve) => (answer = resolve));
            lock.inspect = async () => {
                look();
                await answered;
                return inspect();
            };
            world.failRemove = true;
            let second: Promise<unknown> = Promise.resolve();
            await withLockScope(backend(), log, async () => {
                second =
                    attempt === forceUnlock
                        ? forceUnlock(lock, false, journal, now)
                        : withLockScope(lock, log, async () => "never", journal, now);
                second.catch(() => undefined);
                await looking;
                asleep += 60 * 60_000;
            }, journal, now);
            world.failRemove = false;
            answer();
            await expect(second).rejects.toThrow("no backup is running, but the server did not confirm");
            await expect(withLockScope(backend(), log, async () => "never", journal, now)).rejects.toThrow("did not confirm");
            world.lock = null;
        }
    });

    // One `Backupkit` has one journal. Its `run` ended, the delete worked and the
    // answer got lost; its `prune` took the lock; and then the run noted that
    // nobody is in it.
    it("a late end of one run says nothing about the lock that the next one of this process holds", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        const lock = backend();
        let inside!: () => void;
        const entered = new Promise<void>((resolve) => (inside = resolve));
        let end!: () => void;
        const ended = new Promise<void>((resolve) => (end = resolve));
        let prune: Promise<unknown> = Promise.resolve();
        lock.release = async () => {
            world.lock = null;
            prune = withLockScope(backend(), log, async () => {
                inside();
                await ended;
            }, journal);
            await entered;
            throw new Error("the connection dropped");
        };
        await withLockScope(lock, log, async () => "ran", journal);
        await expect(withLockScope(backend(), log, async () => "never", journal, later)).rejects.toThrow("still running");
        end();
        await prune;
        expect(world.lock).toBeNull();
    });

    // And its late success forgot that lock, so nobody would have retaken it.
    it("nor does a late success make it forget that lock", async () => {
        const journal = new LockJournal();
        const [run, prune] = ["2026-08-10T031500Z", "2026-08-10T031600Z"];
        await journal.held("/lock", run);
        await journal.held("/lock", prune);
        await journal.released("/lock", run);
        expect(journal.knows("/lock", prune, [prune])).toBe(true);
        await journal.released("/lock", prune);
        expect(journal.knows("/lock", prune, [prune])).toBe(false);
    });

    // The clock went back ten minutes a second after a release got no answer.
    it("counts the five minutes again when the clock is set back, and only once", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "first", journal);
        world.failRemove = false;
        const at = (minutes: number) => (): Date => new Date(Date.now() + minutes * 60_000);
        await expect(withLockScope(backend(), log, async () => "no", journal, at(-10))).rejects.toThrow("did not confirm");
        await expect(withLockScope(backend(), log, async () => "no", journal, at(-6))).rejects.toThrow("did not confirm");
        await expect(withLockScope(backend(), log, async () => "second", journal, at(-4))).resolves.toBe("second");
    });

    it("never reclaims a lock whose token is not the one we wrote", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "first", journal);
        // Our release actually landed and the reply was lost; somebody else
        // then acquired. Their token is not ours, so this is a skip.
        (world.lock as { token: string | null }).token = "2026-08-10T099999Z";
        const before = world.removes;
        await expect(withLockScope(backend(), log, async () => "no", journal, later)).rejects.toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(before);
    });

    // Invariant 35: UNKNOWN is not STALE, and UNKNOWN is not SAFE. "We could
    // not read the lock" (token undefined) is strictly LESS information than
    // "the lock has no token" (token null), so it must never be the more
    // conclusive of the two. A refactor collapsing the two falsy values into
    // one check re-opens this silently, which is what this test stands guard on.
    it("never reclaims a lock it could not READ, even with a matching journal entry", async () => {
        const readable = makeTokenWorld();
        const journal = new LockJournal();
        readable.world.failRemove = true;
        await withLockScope(readable.backend(), log, async () => "first", journal);

        // Same journal, same lock path - but now the lock cannot be listed.
        const blind = makeTokenWorld({ unreadable: true });
        blind.world.lock = { token: null };
        const before = blind.world.removes;
        await expect(withLockScope(blind.backend(), log, async () => "no", journal, later)).rejects.toBeInstanceOf(LockHeldError);
        expect(blind.world.removes).toBe(before);
    });

    // The acquire is irreducibly two round-trips (win the lock, then mark it),
    // so a markerless lock can be anybody's. It used to be retaken when this
    // process had once failed to release one - but that release can have worked
    // with only its reply lost, and then the lock is the next holder's.
    it("never reclaims a MARKERLESS lock at once, not even one it recorded winning", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        // Fail the meta write, so the lock exists with no token at all.
        const first = backend();
        first.writeMeta = async () => {
            throw new Error("marker write failed");
        };
        await expect(withLockScope(first, log, async () => "never", journal)).rejects.toThrow("marker write failed");
        expect(world.lock).toEqual({ token: null });

        world.failRemove = false;
        await expect(withLockScope(backend(), log, async () => "no", journal, later)).rejects.toBeInstanceOf(LockHeldError);
        expect(world.lock).toEqual({ token: null });
    });

    // The real outage behind this: the ssh call that ran `mkdir` timed out
    // AFTER the server had created the directory. Nobody knew the lock had been
    // won, nobody wrote its marker, and a lock with no marker never expires -
    // one timeout, 25 days without a backup.
    describe("a lock abandoned without its marker", () => {
        const START = Date.parse("2026-11-28T14:00:00Z");
        const MINUTE = 60_000;

        beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
        afterEach(() => void vi.useRealTimers());

        /**
         * One attempt at `minutes` past START, with the 5 minutes it may watch
         * the lock gone in no time; true when the critical section ran. `watching`
         * is called before each of those looks, with the seconds watched so far,
         * which is what `now` is given too.
         */
        async function attempt(
            backend: LockBackend,
            journal: LockJournal,
            minutes: number,
            watching: (seconds: number) => void = () => undefined,
            now: (seconds: number) => Date = (seconds) => new Date(START + minutes * MINUTE + seconds * 1000),
        ): Promise<boolean> {
            let ran: boolean | null = null;
            let seconds = 0;
            const done = withLockScope(backend, log, async () => true, journal, () => now(seconds)).then(
                () => (ran = true),
                (error: unknown) => {
                    ran = false;
                    expect(error).toBeInstanceOf(LockHeldError);
                },
            );
            while (ran === null) {
                // The journal does real file I/O before the first wait.
                await new Promise((resolve) => setImmediate(resolve));
                if (vi.getTimerCount() > 0) {
                    seconds += 10;
                    watching(seconds);
                    await vi.advanceTimersByTimeAsync(10_000);
                }
            }
            await done;
            return ran;
        }

        /** A world whose lock was created by an acquire nobody finished. */
        function leaked() {
            const made = makeTokenWorld();
            made.world.lock = { token: null };
            return made;
        }

        // It took five sightings. That was five days for `backupkit run` in a
        // daily cron job, while every one of them said "15 minutes".
        it.each([
            ["every 5 minutes", 5, 3],
            ["hourly", 60, 1],
            ["daily", 24 * 60, 1],
        ])("is retired by the first run 15 minutes after another one saw it: %s", async (_label, every, skipped) => {
            const { world, backend } = leaked();
            const journal = new LockJournal();
            for (let run = 0; run < skipped; run += 1) {
                expect(await attempt(backend(), journal, run * every)).toBe(false);
            }
            expect(world.removes).toBe(0);
            expect(await attempt(backend(), journal, skipped * every)).toBe(true);
        });

        it.each(["tryAcquire", "takeOver"] as const)("is known from the start to the run whose own %s got no answer", async (step) => {
            const { world, backend } = makeTokenWorld();
            const journal = new LockJournal();
            world.lock = step === "takeOver" ? { token: "2026-11-20T140000Z" } : null;
            const first = backend();
            const inspect = first.inspect.bind(first);
            first.inspect = async () => ({ ...(await inspect()), stale: true });
            first[step] = async () => {
                world.lock = { token: null };
                throw new Error("no answer");
            };
            await expect(withLockScope(first, log, async () => true, journal, () => new Date(START))).rejects.toThrow("no answer");
            expect(await attempt(backend(), journal, 15)).toBe(true);
        });

        it.each(["tryAcquire", "takeOver", "writeMeta"] as const)(
            "is known from the start to the run after an `unlock` whose own %s got no answer",
            async (step) => {
                const { world, backend } = makeTokenWorld();
                const journal = new LockJournal();
                world.lock = step === "takeOver" ? { token: "2026-11-20T140000Z" } : null;
                const first = backend();
                const inspect = first.inspect.bind(first);
                first.inspect = async () => ({ ...(await inspect()), stale: true });
                first[step] = async () => {
                    world.lock = { token: null };
                    throw new Error("no answer");
                };
                await expect(forceUnlock(first, false, journal, () => new Date(START))).rejects.toThrow("no answer");
                expect(await attempt(backend(), journal, 15)).toBe(true);
            },
        );

        // This machine slept between winning the lock and marking it.
        it("is known from the start to the run that stayed out of it itself", async () => {
            const { backend } = makeTokenWorld();
            const journal = new LockJournal();
            const first = backend();
            first.writeMeta = async () => {
                throw new LockHeldError("this machine slept", { pid: null, hostname: null });
            };
            expect(await attempt(first, journal, 0)).toBe(false);
            expect(await attempt(backend(), journal, 15)).toBe(true);
        });

        // A target that runs once a day saw a markerless lock on several days. It
        // was cleared and used by another host since, and then the look fell
        // between that host's `mkdir` and its marker: two backups in one archive.
        // So having seen it before decides nothing.
        it("is watched for longer than a live holder needs for its marker, before anybody touches it", async () => {
            const { world, backend } = leaked();
            const journal = new LockJournal();
            await attempt(backend(), journal, 0);
            const marks = (seconds: number): void => {
                world.lock = seconds < 250 ? { token: null } : { token: "2026-12-02T140000Z" };
            };
            expect(await attempt(backend(), journal, 24 * 60, marks)).toBe(false);
            expect(world).toMatchObject({ removes: 0, lock: { token: "2026-12-02T140000Z" } });
            // ...and the sighting that turned out wrong is forgotten.
            world.lock = { token: null };
            expect(await attempt(backend(), journal, 2 * 24 * 60)).toBe(false);
        });

        it("watches for five minutes, and one look that differs ends it", async () => {
            const looks: number[] = [];
            const { backend } = leaked();
            const journal = new LockJournal();
            expect(await attempt(backend(), journal, 0, (seconds) => looks.push(seconds))).toBe(false);
            expect(looks).toEqual([]);
            expect(await attempt(backend(), journal, 15, (seconds) => looks.push(seconds))).toBe(true);
            expect(looks).toHaveLength(30);

            const gone = leaked();
            const again = new LockJournal();
            await attempt(gone.backend(), again, 0);
            const seen: number[] = [];
            expect(
                await attempt(gone.backend(), again, 15, (seconds) => {
                    seen.push(seconds);
                    gone.world.lock = null;
                }),
            ).toBe(false);
            expect(seen).toEqual([10]);
        });

        // The machine slept for a minute. In that minute another host cleared the
        // lock, had its run and made the next lock, which looks exactly the same
        // until its marker arrives: two backups in one archive.
        it("counts the five minutes again after a minute without a look, but not for ever", async () => {
            for (const [slow, looks, ran] of [[[], 29, true], [[290], 58, true], [[100, 300], 59, true], [[290, 580], 76, false]] as const) {
                const { backend } = leaked();
                const journal = new LockJournal();
                await attempt(backend(), journal, 0);
                let at = START + 15 * MINUTE;
                const seen: number[] = [];
                const watching = (seconds: number): void => {
                    seen.push(seconds);
                    at += (slow as readonly number[]).includes(seconds) ? 62_000 : 10_500;
                };
                expect(await attempt(backend(), journal, 15, watching, () => new Date(at))).toBe(ran);
                expect(seen).toHaveLength(looks);
                // It said "a run 15 minutes from now", and that one said it again.
                if (!ran) {
                    expect(await attempt(backend(), journal, (at - START) / MINUTE + 15)).toBe(true);
                }
            }
        });

        it("a run 15 minutes after an `unlock` that left it alone clears it, as that `unlock` says", async () => {
            for (const claim of [undefined, "9026-08-10T031502Z"]) {
                const { world, backend } = leaked();
                world.lock = { token: null, claim };
                const journal = new LockJournal();
                await expect(forceUnlock(backend(), false, journal, () => new Date(START))).resolves.toMatchObject({ status: "held" });
                expect(await attempt(backend(), journal, 15)).toBe(true);
            }
        });

        // One lost answer in ten, and each of them started the 15 minutes of an unfinished takeover again: days without a backup.
        it("a command without an answer starts the time only when there is none yet", async () => {
            const claim = "9026-08-10T031502Z";
            const dir = await mkdtemp(join(tmpdir(), "backupkit-suspected-"));
            for (const journal of [() => new LockJournal(dir), ((one) => () => one)(new LockJournal())]) {
                const at = (minutes: number) => new Date(START + minutes * MINUTE);
                await expect(journal().abandoned("k", null, at(0), claim)).resolves.toBe(false);
                await journal().suspected("k", at(14));
                await expect(journal().abandoned("k", null, at(15), claim)).resolves.toBe(true);
                await journal().forgetMarkerless("k");
                await journal().suspected("k", at(20));
                await expect(journal().abandoned("k", null, at(35))).resolves.toBe(true);
            }
            await rm(dir, { recursive: true, force: true });
        });

        // The look itself was such a gap. On a server that needs 21 seconds for a
        // command the lock was never cleared, and every try held up the other
        // targets for 47 minutes.
        it.each([
            ["21 s", 21, 11, true],
            ["45 s", 45, 7, true],
            ["110 s, with a first try that got lost", 110, 4, true],
            ["130 s, which could hide the whole run of another host", 130, 7, false],
        ])("clears it on a server where a look takes %s, in a quarter of an hour at most", async (_label, took, looks, ran) => {
            const { backend } = leaked();
            const journal = new LockJournal();
            await attempt(backend(), journal, 0);
            let at = START + 15 * MINUTE;
            const lock = backend();
            const look = lock.inspect.bind(lock);
            lock.inspect = async () => {
                at += took * 1000;
                return look();
            };
            const seen: number[] = [];
            const watching = (seconds: number): void => {
                seen.push(seconds);
                at += 10_000;
            };
            expect(await attempt(lock, journal, 15, watching, () => new Date(at))).toBe(ran);
            expect(seen).toHaveLength(looks);
            // The first look comes before the watching, and one may be under way when it ends.
            expect(at).toBeLessThanOrEqual(START + 30 * MINUTE + 2 * took * 1000);
        });

        // A look that began before the five minutes were over can have been
        // answered on the server right then, and nobody has looked since.
        it("counts to the start of the last look, not to its end", async () => {
            const { backend } = leaked();
            const journal = new LockJournal();
            await attempt(backend(), journal, 0);
            let at = START + 15 * MINUTE;
            const lock = backend();
            const look = lock.inspect.bind(lock);
            let looks = 0;
            lock.inspect = async () => {
                looks += 1;
                at += looks === 30 ? 60_000 : 0;
                return look();
            };
            expect(await attempt(lock, journal, 15, () => (at += 10_000), () => new Date(at))).toBe(true);
            // The one before the watching, 28 fast ones, the slow one at 290 s, and one more.
            expect(looks).toBe(31);
        });

        it("ends on a clock that stands still, without taking the lock", async () => {
            const { backend } = leaked();
            const journal = new LockJournal();
            await attempt(backend(), journal, 0);
            const seen: number[] = [];
            expect(await attempt(backend(), journal, 15, (seconds) => seen.push(seconds), () => new Date(START + 15 * MINUTE))).toBe(false);
            expect(seen).toHaveLength(90);
        });

        it("one sighting of a marker starts the time over - somebody live is using it", async () => {
            const { world, backend } = leaked();
            const journal = new LockJournal();
            await attempt(backend(), journal, 0);
            world.lock = { token: "2026-11-28T141500Z" };
            expect(await attempt(backend(), journal, 15)).toBe(false);
            world.lock = { token: null };
            for (const minutes of [16, 30]) {
                expect(await attempt(backend(), journal, minutes)).toBe(false);
            }
            expect(await attempt(backend(), journal, 31)).toBe(true);
        });

        // `unlock` removed it, so the next markerless lock is a different one -
        // a run may be creating it at this moment.
        it("`unlock` ends the time, held by force or found free", async () => {
            for (const byForce of [true, false]) {
                const { world, backend } = leaked();
                const journal = new LockJournal();
                await attempt(backend(), journal, 0);
                world.lock = byForce ? world.lock : null;
                expect((await forceUnlock(backend(), byForce, journal)).status).toBe(byForce ? "removed" : "none");
                world.lock = { token: null };
                expect(await attempt(backend(), journal, 15)).toBe(false);
            }
        });

        // Invariant 35 again: "could not read it" is not evidence of anything.
        it("a lock that cannot be READ is never retired, however long that lasts", async () => {
            const { world, backend } = makeTokenWorld({ unreadable: true });
            world.lock = { token: null };
            const journal = new LockJournal();
            for (let minutes = 0; minutes <= 600; minutes += 30) {
                expect(await attempt(backend(), journal, minutes)).toBe(false);
            }
            expect(world.removes).toBe(0);
        });

        it("a clock that jumps back restarts the wait instead of ending it", async () => {
            const { backend } = leaked();
            const journal = new LockJournal();
            for (const minutes of [100, 0, 14]) {
                expect(await attempt(backend(), journal, minutes)).toBe(false);
            }
        });

        it("the sighting survives a restart, so one-shot runs get there too - and ends with the lock", async () => {
            const dir = await mkdtemp(join(tmpdir(), "backupkit-markerless-"));
            try {
                const { world, backend } = leaked();
                expect(await attempt(backend(), new LockJournal(dir), 0)).toBe(false);
                expect(await attempt(backend(), new LockJournal(dir), 15)).toBe(true);
                expect(world.lock).toBeNull();
                // A later leak starts from its own first sighting.
                expect(await readdir(dir)).toEqual([]);
                world.lock = { token: null };
                expect(await attempt(backend(), new LockJournal(dir), 16)).toBe(false);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it.each(["", "not json", "null", '{"since":5}', '{"since":"x"}', '{"sightings":9}'])(
            "a damaged record (%j) counts as no record, never as proof",
            async (content) => {
                const dir = await mkdtemp(join(tmpdir(), "backupkit-markerless-"));
                try {
                    const { backend } = leaked();
                    await attempt(backend(), new LockJournal(dir), 0);
                    const [file] = await readdir(dir);
                    await writeFile(join(dir, file), content);
                    expect(await attempt(backend(), new LockJournal(dir), 60)).toBe(false);
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            },
        );
    });

    it("forgets the lock once it is released cleanly", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        await withLockScope(backend(), log, async () => "first", journal);
        expect(world.lock).toBeNull();
        // A later lock that happens to present our old token is somebody
        // else's: we confirmed our release, so we own nothing here.
        world.lock = { token: "2026-08-10T031501Z" };
        await expect(withLockScope(backend(), log, async () => "no", journal)).rejects.toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
    });

    // The journal is per PROCESS, and this is the executable statement of it:
    // two backupkits on one machine may overlap freely, and neither may ever
    // take over the other's lock.
    it("one journal never reclaims a lock recorded in another", async () => {
        const { world, backend } = makeTokenWorld();
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "first", new LockJournal());
        world.failRemove = false;
        await expect(
            withLockScope(backend(), log, async () => "no", new LockJournal()),
        ).rejects.toBeInstanceOf(LockHeldError);
    });

    // The local store's lock records a real holder identity (pid, start time,
    // hostname) and decides staleness from it. A backend with no `ownerToken`
    // is journalled not at all, so that path is untouched.
    it("leaves a backend that carries no acquisition token entirely alone", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        const tokenless = () => {
            const b = backend();
            b.ownerToken = undefined;
            const won = b.tryAcquire.bind(b);
            b.tryAcquire = async () => {
                const ok = await won();
                b.ownerToken = undefined;
                return ok;
            };
            return b;
        };
        world.failRemove = true;
        await withLockScope(tokenless(), log, async () => "first", journal);
        world.failRemove = false;
        await expect(withLockScope(tokenless(), log, async () => "no", journal)).rejects.toBeInstanceOf(LockHeldError);
    });
});

// Persistence covers the one case in-process memory cannot: a daemon SIGKILLed
// while holding a lock (a `systemctl stop` that outran its timeout) and then
// restarted. It comes back as a NEW process, so the proof has to be a record on
// disk - and a record read by a DIFFERENT process proves nothing until its
// holder has been shown to be gone. Every refusal below is one live holder's
// lock left alone.
// `forceUnlock` answers "is anything holding this?" by ACQUIRING, because on a
// find-only remote surface that is the only primitive that can answer honestly.
// The consequence nobody had looked at: when nothing was holding it, the probe
// has CREATED a lock - and if the removal then fails on the same flaky link
// that made the operator reach for `unlock` in the first place, the escape
// hatch has left a fresh lock behind and reported a bare remote failure the
// operator would read as "nothing happened".
describe("unlock: the probe must not silently leave the lock it created", () => {
    it("says plainly that its probe left a NEW lock when the removal fails", async () => {
        const { world, backend } = makeTokenWorld();
        world.failRemove = true;
        await expect(forceUnlock(backend(), false, new LockJournal())).rejects.toThrow(
            /probing it left a NEW lock/,
        );
        expect(world.lock).not.toBeNull();
    });

    // It used to send people to `unlock --force`, and the delete that got no
    // answer then took the lock of the run after it.
    it("says that it goes away by itself, and it does", async () => {
        const { world, backend } = makeTokenWorld();
        const journal = new LockJournal();
        world.failRemove = true;
        const error = await forceUnlock(backend(), false, journal).then(() => null, (e: unknown) => e as Error);
        expect(error?.message).toMatch(/A later run takes that one back by itself$/);
        expect(error?.message).not.toContain("--force");
        expect(world.removes).toBe(1);
        world.failRemove = false;
        await expect(withLockScope(backend(), log, async () => "ran", journal, later)).resolves.toBe("ran");
    });

    // `unlock --force` got no answer, and the next run retook the lock at once:
    // it was one of a dead process of this machine. Then the delete arrived.
    describe("the delete of `--force` that gets no answer", () => {
        const dead = 2 ** 22 + 1;

        it("keeps this host out for as long as that of any release: a lock of a dead process of this machine", async () => {
            const { world, backend } = makeTokenWorld();
            const dir = await mkdtemp(join(tmpdir(), "backupkit-force-"));
            try {
                const lock = backend();
                await lock.tryAcquire();
                await new LockJournal(dir).held(lock.lockPath, lock.ownerToken);
                await lock.writeMeta();
                const file = join(dir, (await readdir(dir))[0]);
                const record = JSON.parse(await readFile(file, "utf8")) as object;
                await writeFile(file, JSON.stringify({ ...record, pid: dead }));

                world.failRemove = true;
                await expect(forceUnlock(backend(), true, new LockJournal(dir))).rejects.toThrow("could not be resolved");
                world.failRemove = false;
                const next = withLockScope(backend(), log, async () => "no", new LockJournal(dir));
                await expect(next).rejects.toThrow("no backup is running, but the server did not confirm");
                await expect(withLockScope(backend(), log, async () => "ran", new LockJournal(dir), later)).resolves.toBe("ran");
                expect(await readdir(dir)).toEqual([]);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        // Another host was backing up. The delete got no answer, and five minutes
        // later the next run here took the lock from that backup: it was on record
        // as one of a run of our own that was over.
        it.each(["the same process", "a later one"])("never makes a lock of another host one of ours, for %s", async (who) => {
            const { world, backend } = makeTokenWorld();
            const dir = await mkdtemp(join(tmpdir(), "backupkit-forced-"));
            try {
                const first = new LockJournal(dir);
                const journal = () => (who === "the same process" ? first : new LockJournal(dir));
                world.lock = { token: "2026-08-10T020000Z" };
                world.failRemove = true;
                await expect(forceUnlock(backend(), true, first)).rejects.toThrow("could not be resolved");
                world.failRemove = false;

                const soon = (seconds: number) => (): Date => new Date(Date.now() + seconds * 1000);
                const says = new Set<string>();
                for (const seconds of [0, 290]) {
                    for (const again of [
                        () => withLockScope(backend(), log, async () => "no", journal(), soon(seconds)),
                        () => forceUnlock(backend(), false, journal(), soon(seconds)),
                    ]) {
                        const error = await again().then(() => null, (e: unknown) => e);
                        expect(error).toBeInstanceOf(LockHeldError);
                        says.add((error as LockHeldError).message);
                    }
                }
                // One text, the same on every tick, and it does not claim that nobody is backing up.
                expect(says.size).toBe(1);
                expect([...says][0]).toMatch(
                    /^the server did not confirm that `unlock --force` deleted the lock .* leaves the lock alone until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\./,
                );
                expect([...says][0]).not.toMatch(/no backup is running|takes it back/);

                await expect(withLockScope(backend(), log, async () => "no", journal(), later)).rejects.toThrow("another backupkit holds");
                await expect(forceUnlock(backend(), false, journal(), later)).resolves.toEqual({ status: "held", detail: "in TTL" });
                expect(world).toMatchObject({ removes: 1, lock: { token: "2026-08-10T020000Z" } });

                // Asked for again, and now it works. The first one can still arrive.
                const { status, detail } = (await forceUnlock(backend(), true, journal())) as { status: string; detail: string };
                expect(status).toBe("removed");
                expect(detail).toMatch(/^an earlier delete can still arrive until \S+: start the next run after that$/);
                expect(await readdir(dir)).toEqual([]);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        // Our own late marker is in the lock of another host's backup.
        it("says so too when a record of our own accounts for a part of the lock", async () => {
            const dir = await mkdtemp(join(tmpdir(), "backupkit-forced-"));
            try {
                const [key, mine, theirs] = ["/archive/web/.backupkit.lock", "2026-08-10T031500Z", "2026-08-10T031900Z"];
                const daemon = new LockJournal(dir);
                await daemon.held(key, mine);
                await daemon.orphaned(key, mine, new Date());
                const file = join(dir, (await readdir(dir))[0]);
                const { pid, ...record } = JSON.parse(await readFile(file, "utf8")) as { pid: number };
                await writeFile(file, JSON.stringify({ ...record, pid: pid + 1, others: [theirs], forced: true }));
                await expect(daemon.holder(key, mine, new Date(), [theirs])).resolves.toMatchObject({ gone: false, forced: true });
                await expect(daemon.holder(key, mine, later(), [theirs])).resolves.toBeNull();
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        // Killed between writing that down and sending the delete.
        it("knows nothing about the lock when it was killed before it sent anything", async () => {
            const dir = await mkdtemp(join(tmpdir(), "backupkit-forced-"));
            try {
                const [key, theirs] = ["/archive/web/.backupkit.lock", "2026-08-10T031900Z"];
                await new LockJournal(dir).held(key, theirs, [], true);
                await expect(new LockJournal(dir).holder(key, theirs, new Date())).resolves.toMatchObject({ gone: false, pid: process.pid });
                const file = join(dir, (await readdir(dir))[0]);
                const record = JSON.parse(await readFile(file, "utf8")) as object;
                await writeFile(file, JSON.stringify({ ...record, pid: dead }));
                await expect(new LockJournal(dir).holder(key, theirs, new Date())).resolves.toBeNull();
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("does not call a run of this machine over that is still inside", async () => {
            const { world, backend } = makeTokenWorld();
            const journal = new LockJournal();
            await withLockScope(backend(), log, async () => {
                world.failRemove = true;
                await expect(forceUnlock(backend(), true, journal)).rejects.toThrow("could not be resolved");
                await expect(withLockScope(backend(), log, async () => "never", journal, later)).rejects.toThrow("still running");
                world.failRemove = false;
            }, journal);
            expect(world.lock).toBeNull();
        });
    });

    it("says so when its probe could not even be marked", async () => {
        const { backend } = makeTokenWorld();
        const lock = backend();
        lock.writeMeta = async () => {
            throw new Error("No space left on device");
        };
        await expect(forceUnlock(lock, false, new LockJournal())).rejects.toThrow(/left a NEW lock.*No space left on device/);
    });

    it("still reports nothing held when the probe cleans up after itself", async () => {
        const { world, backend } = makeTokenWorld();
        await expect(forceUnlock(backend(), false, new LockJournal())).resolves.toEqual({ status: "none" });
        expect(world.lock).toBeNull();
    });
});

describe("lock journal: persisted across a restart", () => {
    let dir = "";
    let world: ReturnType<typeof makeTokenWorld>["world"];
    let backend: ReturnType<typeof makeTokenWorld>["backend"];

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-journal-"));
        ({ world, backend } = makeTokenWorld());
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    /** Leave a lock behind with a persisted record, the way a killed run does. */
    async function leakWith(mutate: (record: Record<string, unknown>) => void): Promise<void> {
        const journal = new LockJournal(dir);
        world.failRemove = true;
        await withLockScope(backend(), log, async () => "leaked", journal);
        world.failRemove = false;
        // Reach the record through the directory rather than recomputing its
        // name, so this never restates how the journal names its files.
        const [name] = await readdir(dir);
        const file = join(dir, name);
        const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
        mutate(record);
        await writeFile(file, JSON.stringify(record));
    }

    /** Attempt the lock as a FRESH process would: a new journal over the same dir. */
    async function reacquire(): Promise<unknown> {
        return withLockScope(backend(), log, async () => "retaken", new LockJournal(dir), later).catch(
            (error: unknown) => error,
        );
    }

    it("retakes a lock whose recorded holder is dead", async () => {
        const child = await exec(process.execPath, ["-e", "console.log(process.pid)"], { timeoutMs: 10_000 });
        const deadPid = Number(child.stdout.trim());
        expect(Number.isInteger(deadPid)).toBe(true);
        await leakWith((record) => {
            record.pid = deadPid;
            record.pidStartTime = "gone";
        });
        expect(await reacquire()).toBe("retaken");
        expect(world.lock).toBeNull();
    });

    it("retakes a lock whose recorded pid was recycled onto another process", async () => {
        await leakWith((record) => {
            Object.assign(record, { pidStartTime: "never", pidStartTimeUtc: "never" });
        });
        expect(await reacquire()).toBe("retaken");
    });

    // The holder is still running. This is the case the whole lock exists for.
    it("never retakes a lock whose recorded pid is still alive", async () => {
        await leakWith((record) => {
            delete record.orphanedAt;
        });
        expect(await reacquire()).toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
    });

    // A daemon whose release failed lives on, and comes back to this target in
    // a week. A run by hand in between must not have to wait for that.
    it("retakes a lock whose live holder recorded that it was done", async () => {
        await leakWith((record) => expect(record.orphanedAt).toMatch(/^\d{4}-.*Z$/));
        expect(await reacquire()).toBe("retaken");
    });

    describe("a lock past the 24h TTL", () => {
        /** The same lock, seen by a backend that calls it stale. */
        const expired = (): LockBackend => {
            const self = backend();
            const inspect = self.inspect.bind(self);
            return Object.assign(self, { inspect: async () => ({ ...(await inspect()), stale: true }) });
        };

        it("is not taken from a process that is still running on this machine", async () => {
            await leakWith((record) => {
                delete record.orphanedAt;
            });
            const error = await withLockScope(expired(), log, async () => "never", new LockJournal(dir)).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(LockHeldError);
            expect((error as Error).message).toContain(`pid ${process.pid} on this machine, still running`);
            await expect(forceUnlock(expired(), false, new LockJournal(dir))).resolves.toMatchObject({ status: "held" });
            expect(world.removes).toBe(1);
            await expect(forceUnlock(expired(), true, new LockJournal(dir))).resolves.toMatchObject({ status: "removed" });
        });

        it("nor by this very process while it is inside", async () => {
            const journal = new LockJournal();
            await withLockScope(backend(), log, async () => {
                await expect(withLockScope(expired(), log, async () => "never", journal)).rejects.toBeInstanceOf(LockHeldError);
            }, journal);
        });

        it.each([
            ["another host", { hostname: "elsewhere" }],
            ["a dead process", { pid: 2 ** 22 + 1 }],
            ["a recycled pid", { pidStartTime: "never", pidStartTimeUtc: "never" }],
            ["another acquisition", { marker: "2026-01-01T000000Z" }],
        ])("is taken when the record is about %s", async (_, change) => {
            await leakWith((record) => {
                delete record.orphanedAt;
                Object.assign(record, change);
            });
            await expect(withLockScope(expired(), log, async () => "taken", new LockJournal(dir))).resolves.toBe("taken");
        });
    });

    // `backupkit run` retook the lock that the daemon had failed to release. The
    // daemon went by its memory of that older lock and never looked at the record.
    describe("a daemon that remembers an older lock", () => {
        let daemon: LockJournal;

        beforeEach(async () => {
            daemon = new LockJournal(dir);
            world.failRemove = true;
            await withLockScope(backend(), log, async () => "leaked", daemon);
            world.failRemove = false;
        });

        it("still sees that another process of this host is inside", async () => {
            const stale = backend();
            const inspect = stale.inspect.bind(stale);
            stale.inspect = async () => ({ ...(await inspect()), stale: true });
            await withLockScope(backend(), log, async () => {
                await expect(withLockScope(stale, log, async () => "never", daemon, later)).rejects.toThrow("still running");
            }, new LockJournal(dir), later);
        });

        it("retakes the lock at once when that process was killed", async () => {
            const killed = new LockJournal(dir);
            const lock = backend();
            await withLockScope(backend(), log, async () => "retaken", new LockJournal(dir), later);
            await lock.tryAcquire();
            await killed.held(lock.lockPath, lock.ownerToken);
            await lock.writeMeta();
            const [file] = await readdir(dir);
            const record = JSON.parse(await readFile(join(dir, file), "utf8")) as Record<string, unknown>;
            await writeFile(join(dir, file), JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
            await expect(withLockScope(backend(), log, async () => "ran", daemon)).resolves.toBe("ran");
        });

        it("does not delete the record of that process when it forgets its own", async () => {
            await withLockScope(backend(), log, async () => {
                const before = await readdir(dir);
                await daemon.orphaned(backend().lockPath, "2026-08-10T031501Z", new Date());
                await daemon.released(backend().lockPath, "2026-08-10T031501Z");
                expect(await readdir(dir)).toEqual(before);
                expect(JSON.parse(await readFile(join(dir, before[0]), "utf8"))).not.toHaveProperty("orphanedAt");
            }, new LockJournal(dir), later);
        });
    });

    // `unlock` called the lock of a killed run "live", because it never asked.
    it("`unlock` clears without --force what the next run would retake", async () => {
        await leakWith((record) => {
            delete record.orphanedAt;
            record.pid = 2 ** 22 + 1;
        });
        await expect(forceUnlock(backend(), false, new LockJournal(dir))).resolves.toMatchObject({ status: "removed" });
        expect(world.lock).toBeNull();
        expect(await readdir(dir)).toEqual([]);
    });

    // Looking at the lock took four minutes on a bad line, and only then was the
    // delete sent. It could arrive in the lock that this host had taken since.
    it("a release that fails counts from when it failed, not from when it began", async () => {
        const start = Date.now();
        let clock = start;
        const lock = backend();
        lock.release = async () => {
            clock += 4 * 60_000;
            throw new Error("no answer");
        };
        const at = (): Date => new Date(clock);
        await withLockScope(lock, log, async () => "ran", new LockJournal(dir), at);
        clock = start + 6 * 60_000;
        await expect(withLockScope(backend(), log, async () => "no", new LockJournal(dir), at)).rejects.toThrow("did not confirm");
        clock = start + 9 * 60_000;
        await expect(withLockScope(backend(), log, async () => "ran", new LockJournal(dir), at)).resolves.toBe("ran");
    });

    // Killed in the middle of its release, whose delete can still be on its way.
    it("a release is recorded before it starts", async () => {
        const lock = backend();
        let during = {};
        lock.release = async () => {
            during = JSON.parse(await readFile(join(dir, (await readdir(dir))[0]), "utf8")) as object;
        };
        await withLockScope(lock, log, async () => "ran", new LockJournal(dir));
        expect(during).toHaveProperty("orphanedAt");
    });

    // A pid probe proves nothing about ANOTHER machine's process table. On a
    // shared state dir (NFS/SMB, or two containers with separate pid
    // namespaces) this host reads the other's live pid as dead-or-recycled, and
    // stealing that lock runs two pipelines over one archive root. Time is the
    // only honest signal about another machine, and the TTL path still carries it.
    it("never retakes a lock recorded by another host, even when its pid looks dead here", async () => {
        const child = await exec(process.execPath, ["-e", "console.log(process.pid)"], { timeoutMs: 10_000 });
        await leakWith((record) => {
            record.pid = Number(child.stdout.trim());
            record.pidStartTime = "gone";
            record.hostname = `${hostname()}-other`;
        });
        expect(await reacquire()).toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
    });

    it("never retakes a lock recorded by another container of the same name, unless its run said that it was done", async () => {
        const elsewhere = (record: Record<string, unknown>): void => {
            Object.assign(record, { pid: 2 ** 22 + 1, pidStartTime: "gone", pidNamespace: "pid:[1]" });
        };
        await leakWith((record) => {
            elsewhere(record);
            delete record.orphanedAt;
        });
        expect(await inContainer("pid:[2]", reacquire)).toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
        expect(await inContainer("pid:[1]", reacquire)).toBe("retaken");
        await leakWith(elsewhere);
        expect(await inContainer("pid:[2]", reacquire)).toBe("retaken");
    });

    it("a record that says when it was done, but not readably, is still one of a holder that is done", async () => {
        await leakWith((record) => {
            record.orphanedAt = "yesterday";
        });
        expect(await reacquire()).toBe("retaken");
    });

    it.each([
        ["pid", "not a number"],
        ["others", "2026-08-10T031501Z"],
    ])("fails CLOSED on a record it cannot parse: %s", async (field, value) => {
        await leakWith((record) => {
            record[field] = value;
        });
        expect(await reacquire()).toBeInstanceOf(LockHeldError);
    });

    // Our own marker can arrive a minute late, in the lock of a live backup that
    // came after us. It sorted first there, so that lock was taken for ours.
    describe("a lock is ours only when every time in it is", () => {
        const KEY = "/archive/web/.backupkit.lock";
        const [MINE, HOURLY, THEIRS] = ["2026-08-10T031500Z", "2026-08-10T041500Z", "2026-08-10T031900Z"];

        /** What a fresh process of this host makes of a lock that shows `times`. */
        const judged = ([first, ...others]: string[]) => new LockJournal(dir).holder(KEY, first, later(), others);

        /** Record a run that took the lock with `marker`, signed it once more, and is over unless `running`. */
        async function record(marker: string, hourly: string[], running = false): Promise<LockJournal> {
            const journal = new LockJournal(dir);
            await journal.held(KEY, marker);
            await journal.add(KEY, marker, hourly);
            if (!running) {
                await journal.orphaned(KEY, marker, new Date());
            }
            return journal;
        }

        it("knows it by any of them, in any order, across a restart", async () => {
            await record(MINE, [HOURLY]);
            for (const times of [[MINE], [MINE, HOURLY], [HOURLY, MINE], [HOURLY]]) {
                await expect(judged(times)).resolves.toMatchObject({ gone: true });
            }
        });

        it.each([[[MINE, THEIRS]], [[THEIRS, MINE]], [[MINE, HOURLY, THEIRS]], [[THEIRS]]])(
            "knows nothing about one that shows somebody else's as well: %j",
            async (times) => {
                const journal = await record(MINE, [HOURLY]);
                await expect(judged(times)).resolves.toBeNull();
                await expect(journal.holder(KEY, times[0], later(), times.slice(1))).resolves.toBeNull();
            },
        );

        it("asks the record of the other one, when that is a process of this host too", async () => {
            const daemon = await record(MINE, []);
            const run = await record(THEIRS, [], true);
            await expect(daemon.holder(KEY, MINE, later(), [THEIRS])).resolves.toMatchObject({ gone: false, pid: process.pid });
            await run.orphaned(KEY, THEIRS, new Date());
            await expect(daemon.holder(KEY, MINE, later(), [THEIRS])).resolves.toMatchObject({ gone: true });
            // The one that is done last decides how long the lock has to rest.
            await expect(daemon.holder(KEY, MINE, new Date(), [THEIRS])).resolves.toMatchObject({ gone: false, pid: null });
        });

        // A marker counts whole seconds. `unlock` and a daemon took the lock within
        // one, and the late word of the first went into the record of the second.
        it("tells two processes of this host apart that took it within one second", async () => {
            const daemon = new LockJournal(dir);
            await daemon.held(KEY, MINE);
            const file = join(dir, (await readdir(dir))[0]);
            const theirs = { ...(JSON.parse(await readFile(file, "utf8")) as object), pid: process.ppid, ...(await startTime(process.ppid)) };
            await writeFile(file, JSON.stringify(theirs));
            await daemon.orphaned(KEY, MINE, new Date());
            expect(JSON.parse(await readFile(file, "utf8"))).toEqual(theirs);
            await expect(daemon.holder(KEY, MINE, later())).resolves.toMatchObject({ gone: false, pid: process.ppid });
            await daemon.released(KEY, MINE);
            expect(await readdir(dir)).toHaveLength(1);
        });

        // After a restart of the machine its pid is that of a system program, and the push was refused for good.
        it("does not know the holder whose start time nobody could read, unless it is this process or its pid is gone", async () => {
            const own = await record(MINE, [], true);
            const file = join(dir, (await readdir(dir))[0]);
            const filed = { ...(JSON.parse(await readFile(file, "utf8")) as object), pidStartTime: null, pidStartTimeUtc: null };
            await writeFile(file, JSON.stringify({ ...filed, pid: 1 }));
            await expect(judged([MINE])).resolves.toBeNull();
            await writeFile(file, JSON.stringify({ ...filed, pid: 2 ** 30 }));
            await expect(judged([MINE])).resolves.toMatchObject({ gone: true });
            await rm(file);
            const remembered = (own as unknown as { records: Map<string, object> }).records.get(KEY);
            Object.assign(remembered as object, { pidStartTime: null, pidStartTimeUtc: null });
            await expect(own.holder(KEY, MINE, later())).resolves.toMatchObject({ gone: false, pid: process.pid });
        });

        it("keeps out of a lock whose holder still runs here, whatever else it shows", async () => {
            await record(MINE, [], true);
            await expect(judged([THEIRS, MINE])).resolves.toMatchObject({ gone: false, pid: process.pid });
        });

        // 2.5.0 did not write down what it added every hour.
        it("goes by the first one alone for a record of version 2.5.0", async () => {
            await record(MINE, []);
            const file = join(dir, (await readdir(dir))[0]);
            const { others, ...old } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
            expect(others).toEqual([]);
            await writeFile(file, JSON.stringify(old));
            await expect(judged([MINE, HOURLY])).resolves.toMatchObject({ gone: true });
            await expect(judged([THEIRS, MINE])).resolves.toBeNull();
        });

        it("adds nothing to the record of another process, and nothing twice", async () => {
            const daemon = await record(MINE, []);
            const run = await record(THEIRS, [], true);
            await daemon.add(KEY, MINE, [HOURLY]);
            await run.add(KEY, MINE, [HOURLY]);
            await run.add(KEY, THEIRS, [THEIRS, HOURLY]);
            await run.add(KEY, THEIRS, [HOURLY]);
            const file = join(dir, (await readdir(dir))[0]);
            expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ marker: THEIRS, others: [HOURLY] });
            expect(run.knows(KEY, THEIRS, [THEIRS, HOURLY])).toBe(true);
            expect(run.knows(KEY, THEIRS, [THEIRS, MINE])).toBe(false);
            expect(run.knows(KEY, MINE, [MINE])).toBe(false);
            expect(new LockJournal().knows(KEY, MINE, [MINE])).toBe(false);
        });
    });

    // Within one process life a markerless lock is provably ours, because we
    // saw the mkdir win. Across a restart the "an operator cleared it in
    // between" window is unbounded, so the proof is gone and so is the reclaim.
    it("never retakes a MARKERLESS lock across a restart", async () => {
        const child = await exec(process.execPath, ["-e", "console.log(process.pid)"], { timeoutMs: 10_000 });
        await leakWith((record) => {
            record.pid = Number(child.stdout.trim());
            record.pidStartTime = "gone";
        });
        (world.lock as { token: string | null }).token = null;
        expect(await reacquire()).toBeInstanceOf(LockHeldError);
        expect(world.removes).toBe(1);
    });

    it("forgets the record on a clean release, so a later lock is never mistaken for ours", async () => {
        const journal = new LockJournal(dir);
        await withLockScope(backend(), log, async () => "clean", journal);
        expect(await readdir(dir)).toEqual([]);
    });
});
