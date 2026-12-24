/**
 * Taking over a stale lock is won by ONE contender, whatever the timing.
 *
 * Two pipelines over one archive root damage a snapshot without a word, and the
 * old "look again, then delete" let that happen in 29 of 905 tries on one
 * machine. A race is not proven gone by running it a few times, so the remote
 * half below runs EVERY order in which the commands of two contenders can reach
 * the server.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LockHeldError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { LocalSnapshotStore } from "../internal/local-store.js";
import { LockJournal, processLocks } from "../internal/lock.js";
import { RemoteSnapshotStore, type RemoteRunner } from "../internal/remote-store.js";
import { LockWorld } from "./lock-world.js";

/** Silent logger. */
const log = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

/** The remote archive root. */
const ROOT = "/srv/backups/web";

/** Its lock directory. */
const LOCK = `${ROOT}/.backupkit.lock`;

/** The contenders' clock. */
const NOW = new Date("2026-08-10T03:15:02Z");

/** A marker far past the 24 h TTL. */
const STALE = "2026-08-01T000000Z";

/** A complete runner reply. */
const reply = (over: object) => ({
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
    ...over,
});

/** A journal that has watched a markerless lock (or an unfinished takeover) long enough to call it abandoned. */
async function watched(claim?: string): Promise<LockJournal> {
    const journal = new LockJournal();
    for (let look = 0; look < 5; look += 1) {
        await journal.abandoned(LOCK, null, new Date(NOW.getTime() - 60 * 60_000), claim);
    }
    return journal;
}

/**
 * Let both contenders run until they wait for the server again. Nothing here
 * does I/O, so a round of promise callbacks is enough, and it is ten times
 * faster than a turn of the event loop.
 */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 50; turn += 1) {
        await null;
    }
}

/** What one ordering of two contenders led to. */
interface Outcome {
    /** Most contenders ever inside the critical section at once. */
    peak: number;
    /** How many got inside at all. */
    entered: number;
    /** What the others failed with. */
    errors: unknown[];
    /** Who went first at every step where both could: the ordering that was really run. */
    path: number[];
}

/**
 * Run two contenders over one lock, delivering their commands to the server one
 * at a time. `order` says whose goes at each contested step, the first
 * contender's once it runs out.
 */
async function race(world: LockWorld, journals: [LockJournal, LockJournal], order: number[]): Promise<Outcome> {
    const waiting: ((() => void) | null)[] = [null, null];
    const out: Outcome = { peak: 0, entered: 0, errors: [], path: [] };
    let inside = 0;
    let running = 2;
    const contenders = journals.map(async (journal, me) => {
        const runner: RemoteRunner = async (argv) => {
            await new Promise<void>((resolve) => (waiting[me] = resolve));
            return reply(world.run(argv));
        };
        // One second apart, like two real processes: their markers differ.
        const now = (): Date => new Date(NOW.getTime() + me * 1000);
        const store = new RemoteSnapshotStore(ROOT, runner, log, now, true, "", journal);
        try {
            await store.withLock(async () => {
                inside += 1;
                out.entered += 1;
                out.peak = Math.max(out.peak, inside);
                // The backup itself: a command that takes its turn as well.
                await runner(["df", "-Pk", "--", ROOT]);
                inside -= 1;
            });
        } catch (error) {
            out.errors.push(error);
        } finally {
            running -= 1;
        }
    });
    for (let step = 0; running > 0; step += 1) {
        await settle();
        let pick = waiting[0] === null ? 1 : 0;
        if (waiting[0] !== null && waiting[1] !== null) {
            pick = order[out.path.length] ?? 0;
            out.path.push(pick);
        }
        const go = waiting[pick];
        waiting[pick] = null;
        go?.();
        if (step > 200) {
            throw new Error(`the contenders never finish: ${out.path.join("")}`);
        }
    }
    await Promise.all(contenders);
    return out;
}

describe("two contenders over ssh, in every order their commands can arrive", () => {
    it.each<[string, string[], () => Promise<LockJournal>]>([
        ["a stale lock", [STALE], async () => new LockJournal()],
        ["a lock dated in the future", ["2099-01-01T000000Z"], async () => new LockJournal()],
        ["an abandoned lock without a marker", [], () => watched()],
        ["an abandoned takeover of a stale lock", [STALE, `9${STALE.slice(1)}`], () => watched(`9${STALE.slice(1)}`)],
        ["an abandoned takeover of a lock without a marker", ["9000-01-01T000000Z"], () => watched("9000-01-01T000000Z")],
    ])("%s: never both inside, and never nobody", async (_label, markers, journal) => {
        let runs = 0;
        // Depth first through every choice: take the last "first contender" back
        // and let the other one go there instead, until none is left.
        for (let order: number[] | null = []; order !== null; runs += 1) {
            const world = new LockWorld(ROOT, markers);
            const { peak, entered, errors, path } = await race(world, [await journal(), await journal()], order);
            if (peak !== 1 || entered === 0 || world.markers !== null || !errors.every((e) => e instanceof LockHeldError)) {
                expect.fail(`order ${path.join("")}: ${peak} inside at once, ${entered} in all, errors: ${errors.join("; ")}`);
            }
            const last = path.lastIndexOf(0);
            order = last === -1 ? null : [...path.slice(0, last), 1];
        }
        expect(runs).toBeGreaterThan(100);
    });
});

describe("the claim on a remote lock", () => {
    /** A store over `world`, plus every command it sent. */
    function open(world: LockWorld, journal = new LockJournal(), before?: (argv: readonly string[]) => void) {
        const calls: string[] = [];
        const runner: RemoteRunner = async (argv) => {
            before?.(argv);
            calls.push(argv.join(" "));
            return reply(world.run(argv));
        };
        return { calls, store: new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", journal) };
    }

    it("is one mkdir in the lock itself, checked, before anything is deleted", async () => {
        const { calls, store } = open(new LockWorld(ROOT, [STALE]));
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        const list = `find ${LOCK} -maxdepth 1 -mindepth 1 -print0`;
        expect(calls.slice(1)).toEqual([
            `mkdir -- ${LOCK}`,
            list,
            `mkdir -- ${LOCK}/9026-08-01T000000Z`,
            list,
            `rm -rf -- ${LOCK}`,
            `mkdir -- ${LOCK}`,
            `mkdir -p -- ${LOCK}/2026-08-10T031502Z`,
            `rm -rf -- ${LOCK}`,
        ]);
    });

    it("a lock without a marker is kept and marked, not replaced", async () => {
        const world = new LockWorld(ROOT, []);
        const { calls, store } = open(world, await watched());
        await store.withLock(async () => {
            expect(world.markers).toEqual(new Set(["9000-01-01T000000Z", "2026-08-10T031502Z"]));
            // To everybody else this is a live lock, named by its holder's own marker.
            await expect(open(world).store.withLock(async () => "no")).rejects.toThrow("created 2026-08-10T03:15:02Z");
        });
        expect(calls.filter((call) => call.startsWith("rm"))).toEqual([`rm -rf -- ${LOCK}`]);
    });

    it("that comes too late sits in the new holder's lock without touching it", async () => {
        const world = new LockWorld(ROOT, [STALE]);
        const holder = "2026-08-10T031000Z";
        const { calls, store } = open(world, new LockJournal(), (argv) => {
            if (argv.at(-1)?.includes("/9026") === true) {
                world.markers = new Set([holder]);
            }
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow(/took over the stale lock/);
        expect(world.markers).toEqual(new Set([holder, "9026-08-01T000000Z"]));
        expect(calls.some((call) => call.startsWith("rm"))).toBe(false);
        // The holder's own marker is still the token, so a restart recognises it.
        await expect(open(world).store.withLock(async () => "no")).rejects.toThrow("created 2026-08-10T03:10:00Z");
    });

    it("gives up without deleting when the lock cannot be read back", async () => {
        const world = new LockWorld(ROOT, [STALE]);
        let looks = 0;
        const runner: RemoteRunner = async (argv) => {
            looks += argv[0] === "find" ? 1 : 0;
            return reply(argv[0] === "find" && looks > 1 ? { exitCode: 255 } : world.run(argv));
        };
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", new LockJournal());
        await expect(store.withLock(async () => "no")).rejects.toBeInstanceOf(LockHeldError);
        expect(world.markers).toEqual(new Set([STALE, "9026-08-01T000000Z"]));
    });

    // The winner died between its claim and its marker.
    it("left behind by a dead winner is watched, then taken over by the next number", async () => {
        const world = new LockWorld(ROOT, [STALE, "9026-08-01T000000Z"]);
        const journal = new LockJournal();
        let now = NOW.getTime();
        const store = new RemoteSnapshotStore(ROOT, async (argv) => reply(world.run(argv)), log, () => new Date(now), true, "", journal);
        // Seen five times over 16 minutes: four times held, then taken.
        for (let look = 0; look < 4; look += 1) {
            await expect(store.withLock(async () => "no")).rejects.toThrow("is taking over a stale lock");
            now += 4 * 60_000;
        }
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        expect(world.markers).toBeNull();
    });

    it("starts its own count: having watched the lock BEFORE it proves nothing about the winner", async () => {
        const world = new LockWorld(ROOT, ["9000-01-01T000000Z"]);
        const { store } = open(world, await watched());
        await expect(store.withLock(async () => "no")).rejects.toThrow("is taking over a stale lock");
    });

    it("by somebody else is not mistaken for this process's own unmarked lock", async () => {
        const world = new LockWorld(ROOT, [STALE, "9026-08-01T000000Z"]);
        const journal = new LockJournal();
        await journal.held(LOCK, STALE);
        await journal.orphaned(LOCK);
        await expect(open(world, journal).store.withLock(async () => "no")).rejects.toBeInstanceOf(LockHeldError);
    });

    it("`unlock` clears a stale lock with it and leaves nothing", async () => {
        const world = new LockWorld(ROOT, [STALE]);
        await expect(open(world).store.unlock(false)).resolves.toMatchObject({ status: "removed" });
        expect(world.markers).toBeNull();
    });
});

describe("the claim on a local lock", () => {
    let root: string;
    let lock: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-takeover-"));
        lock = join(root, ".backupkit.lock");
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    /** A store with its own lock backend, like another process has. */
    const open = (): LocalSnapshotStore => new LocalSnapshotStore(root, log);

    /** Leave a lock behind whose holder is long dead. */
    async function plantStale(): Promise<void> {
        await mkdir(lock);
        const meta = { pid: 99_997, pidStartTime: "x", hostname: hostname(), createdAt: "2026-01-01T00:00:00Z" };
        await writeFile(join(lock, "meta"), JSON.stringify(meta));
    }

    /** Make an entry look `seconds` old. */
    async function age(path: string, seconds: number): Promise<void> {
        const at = new Date(Date.now() - seconds * 1000);
        await utimes(path, at, at);
    }

    it("many contenders at once: never two inside, and somebody always is", async () => {
        for (let round = 0; round < 40; round += 1) {
            await plantStale();
            let inside = 0;
            let entered = 0;
            const results = await Promise.allSettled(
                Array.from({ length: 6 }, () =>
                    open().withLock(async () => {
                        inside += 1;
                        entered += 1;
                        expect(inside).toBe(1);
                        await new Promise((resolve) => setTimeout(resolve, 2));
                        inside -= 1;
                    }),
                ),
            );
            expect(entered).toBeGreaterThan(0);
            for (const result of results) {
                if (result.status === "rejected") {
                    expect(result.reason).toBeInstanceOf(LockHeldError);
                }
            }
            expect(existsSync(lock)).toBe(false);
        }
    });

    // Between the look and the claim another host's backup said it is alive.
    it("a holder that turns out to be alive keeps its lock", async () => {
        await mkdir(lock);
        const meta = (createdAt: string): string =>
            JSON.stringify({ pid: 5, pidStartTime: "x", hostname: "another-host", createdAt });
        await writeFile(join(lock, "meta"), meta("2026-01-01T00:00:00Z"));
        const alive = meta(new Date().toISOString());
        const spy = vi.spyOn(processLocks, "abandoned").mockImplementation(async () => {
            await writeFile(join(lock, "meta"), alive);
            return false;
        });
        try {
            await expect(open().withLock(async () => "no")).rejects.toThrow(/took over the stale lock/);
        } finally {
            spy.mockRestore();
        }
        expect(await readFile(join(lock, "meta"), "utf8")).toBe(alive);
    });

    it("keeps the lock directory and puts the winner's meta in it", async () => {
        await plantStale();
        await open().withLock(async () => {
            expect((await readdir(lock)).sort()).toEqual(["meta", "takeover-1"]);
            expect(JSON.parse(await readFile(join(lock, "meta"), "utf8"))).toMatchObject({ pid: process.pid });
            await expect(open().withLock(async () => "no")).rejects.toThrow(`pid ${process.pid}`);
        });
        expect(await readdir(root)).toEqual([]);
    });

    it("a fresh claim wins over everybody who comes after it", async () => {
        await plantStale();
        await mkdir(join(lock, "takeover-1"));
        await expect(open().withLock(async () => "no")).rejects.toThrow(/took over the stale lock/);
        expect((await readdir(lock)).sort()).toEqual(["meta", "takeover-1"]);
    });

    it("a claim whose winner died is followed by the next number", async () => {
        await plantStale();
        await mkdir(join(lock, "takeover-9"));
        await mkdir(join(lock, "takeover-10"));
        await mkdir(join(lock, "takeover-old"));
        await age(join(lock, "takeover-10"), 60);
        await open().withLock(async () => {
            expect(await readdir(lock)).toContain("takeover-11");
        });
        expect(existsSync(lock)).toBe(false);
    });

    it("a lock without a meta file is taken over once it is old enough", async () => {
        await mkdir(lock);
        await expect(open().withLock(async () => "no")).rejects.toThrow("young lock");
        await age(lock, 60);
        await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
    });

    it("a planted symlink is unlinked and its target left alone", async () => {
        const target = join(root, "elsewhere");
        await mkdir(target);
        await symlink(target, lock);
        await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
        expect(await readdir(target)).toEqual([]);
        expect(existsSync(lock)).toBe(false);
    });
});
