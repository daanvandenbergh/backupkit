/**
 * Taking over a stale lock is won by ONE contender, whatever the timing.
 *
 * Two pipelines over one archive root damage a snapshot without a word, and the
 * old "look again, then delete" let that happen in 29 of 905 tries on one
 * machine. A race is not proven gone by running it a few times, so the remote
 * half below runs EVERY order in which the commands of two contenders can reach
 * the server - and, with one reply that never arrives, every place to lose it.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LockHeldError, SshError } from "../../shared/errors.js";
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

/** How often a contender looks at an abandoned lock before it touches it, after the first look. */
const WATCH_LOOKS = 30;

/** Take every wait out: whatever a contender waits for, it goes on in the next round of promise callbacks. */
function skipWaits(): void {
    vi.stubGlobal("setTimeout", (go: () => void) => queueMicrotask(go));
}

/** What one ordering of two contenders led to. */
interface Outcome {
    /** Most contenders ever inside the critical section at once. */
    peak: number;
    /** How many got inside at all. */
    entered: number;
    /** Whether the lock was deleted by one contender while the other was inside. */
    robbed: boolean;
    /** What the others failed with. */
    errors: unknown[];
    /** The choice made at every step that had one, 0 being the default: the ordering that was really run. */
    path: number[];
}

/**
 * Run two contenders over one lock, delivering their commands to the server one
 * at a time. `order` holds the choice for each step that has one, 0 once it runs
 * out: whose command goes first when both wait, and, while `drops` lasts, whether
 * the reply gets lost after the server did what it was told.
 */
async function race(world: LockWorld, journals: [LockJournal, LockJournal], order: number[], drops = 0): Promise<Outcome> {
    const waiting: ((() => void) | null)[] = [null, null];
    const out: Outcome = { peak: 0, entered: 0, robbed: false, errors: [], path: [] };
    const inside = new Set<number>();
    let running = 2;
    const choose = (): number => {
        const choice = order[out.path.length] ?? 0;
        out.path.push(choice);
        return choice;
    };
    const contenders = journals.map(async (journal, me) => {
        let looks = 0;
        const runner: RemoteRunner = async (argv, options) => {
            looks = argv[0] === "find" && argv[1] === LOCK ? looks + 1 : 0;
            // Of the looks at an abandoned lock only the first and the last can
            // meet the other contender in every order; 30 each would never end.
            if (looks > 1 && looks <= WATCH_LOOKS) {
                return reply(world.run(argv));
            }
            for (let attempt = options?.retryPolicy?.attempts ?? 3; ; ) {
                await new Promise<void>((resolve) => (waiting[me] = resolve));
                out.robbed ||= argv[0] === "rm" && inside.has(1 - me);
                const answer = reply(world.run(argv));
                if (drops === 0 || choose() === 0) {
                    return answer;
                }
                drops -= 1;
                attempt -= 1;
                if (attempt === 0) {
                    throw new SshError("the connection dropped", { retriable: true });
                }
            }
        };
        // One second apart, like two real processes: their markers differ.
        const now = (): Date => new Date(NOW.getTime() + me * 1000);
        const store = new RemoteSnapshotStore(ROOT, runner, log, now, true, "", journal);
        try {
            await store.withLock(async () => {
                inside.add(me);
                out.entered += 1;
                out.peak = Math.max(out.peak, inside.size);
                // The backup itself: a command that takes its turn as well.
                await runner(["df", "-Pk", "--", ROOT]);
                inside.delete(me);
            });
        } catch (error) {
            out.errors.push(error);
        } finally {
            running -= 1;
        }
    });
    for (let step = 0; running > 0; step += 1) {
        // Nothing here does I/O: promise callbacks alone bring every contender
        // to its next command, or to its end.
        for (let turn = 0; waiting.filter((go) => go !== null).length < running; turn += 1) {
            if (turn > 100_000) {
                throw new Error(`a contender waits for something else than the server: ${out.path.join("")}`);
            }
            await null;
        }
        if (running === 0) {
            break;
        }
        let pick = waiting[0] === null ? 1 : 0;
        if (waiting[0] !== null && waiting[1] !== null) {
            pick = choose();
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

/** Run `check` over every ordering of `race`, depth first, and count them. */
async function everyOrder(run: (order: number[]) => Promise<Outcome>, check: (outcome: Outcome) => void): Promise<number> {
    let runs = 0;
    for (let order: number[] | null = []; order !== null; runs += 1) {
        const outcome = await run(order);
        check(outcome);
        // Take the last default back and choose the other thing there instead,
        // until there is none left.
        const last = outcome.path.lastIndexOf(0);
        order = last === -1 ? null : [...outcome.path.slice(0, last), 1];
    }
    return runs;
}

describe("two contenders over ssh, in every order their commands can arrive", () => {
    beforeEach(skipWaits);
    afterEach(() => void vi.unstubAllGlobals());

    it.each<[string, string[], () => Promise<LockJournal>]>([
        ["a stale lock", [STALE], async () => new LockJournal()],
        ["a lock dated in the future", ["2099-01-01T000000Z"], async () => new LockJournal()],
        ["an abandoned lock without a marker", [], () => watched()],
        ["an abandoned takeover of a stale lock", [STALE, `9${STALE.slice(1)}`], () => watched(`9${STALE.slice(1)}`)],
        ["an abandoned takeover of a lock without a marker", ["9000-01-01T000000Z"], () => watched("9000-01-01T000000Z")],
    ])("%s: never both inside, and never nobody", async (_label, markers, journal) => {
        let world = new LockWorld(ROOT, markers);
        const runs = await everyOrder(
            async (order) => {
                world = new LockWorld(ROOT, markers);
                return race(world, [await journal(), await journal()], order);
            },
            ({ peak, entered, errors, path }) => {
                if (peak !== 1 || entered === 0 || world.markers !== null || !errors.every((e) => e instanceof LockHeldError)) {
                    expect.fail(`order ${path.join("")}: ${peak} inside at once, ${entered} in all, errors: ${errors.join("; ")}`);
                }
            },
        );
        expect(runs).toBeGreaterThan(100);
    });

    // `rm -rf` was sent again when its reply got lost, on a takeover and on an
    // ordinary release. The first one had worked, so the second deleted the lock
    // that somebody else had taken in between, and a third one could walk in.
    it.each<[string, string[] | null, () => Promise<LockJournal>]>([
        ["no lock", null, async () => new LockJournal()],
        ["a stale lock", [STALE], async () => new LockJournal()],
        ["an abandoned lock without a marker", [], () => watched()],
    ])("%s, and one reply is lost: never both inside, and nobody's live lock is deleted", async (_label, markers, journal) => {
        let world = new LockWorld(ROOT, markers);
        const runs = await everyOrder(
            async (order) => {
                world = new LockWorld(ROOT, markers);
                return race(world, [await journal(), await journal()], order, 1);
            },
            ({ peak, robbed, path }) => {
                if (peak > 1 || robbed) {
                    expect.fail(`order ${path.join("")}: ${peak} inside at once, a live lock deleted: ${robbed}`);
                }
            },
        );
        expect(runs).toBeGreaterThan(500);
        // Up to 100,000 orders: 5 s here, more on a small build machine.
    }, 90_000);
});

describe("the claim on a remote lock", () => {
    beforeEach(skipWaits);
    afterEach(() => void vi.unstubAllGlobals());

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
            list,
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

    // The count can be days old, so the claim it is about has to stay for a while
    // now as well: its owner may be about to write the marker.
    it("whose owner turns out to be alive is left alone", async () => {
        const world = new LockWorld(ROOT, ["9000-01-01T000000Z"]);
        let looks = 0;
        const { calls, store } = open(world, await watched("9000-01-01T000000Z"), (argv) => {
            looks += argv[0] === "find" ? 1 : 0;
            if (looks === 20) {
                world.markers?.add("2026-08-10T031400Z");
            }
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("is taking over a stale lock");
        expect(calls.filter((call) => /^rm|9000-01-01T000001Z/.test(call))).toEqual([]);
        await expect(open(world).store.withLock(async () => "no")).rejects.toThrow("created 2026-08-10T03:14:00Z");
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

describe("the release of a remote lock", () => {
    beforeEach(skipWaits);
    afterEach(() => void vi.unstubAllGlobals());

    const MINE = "2026-08-10T031502Z";
    const THEIRS = "2026-08-11T040000Z";

    /**
     * A store over a server that starts without a lock, with `before` called for
     * every command: what it returns replaces the server's answer.
     */
    function open(before: (argv: readonly string[], world: LockWorld) => object | undefined) {
        const world = new LockWorld(ROOT, null);
        const lines: string[] = [];
        const calls: string[] = [];
        const runner: RemoteRunner = async (argv) => {
            calls.push(argv.slice(0, 2).join(" "));
            const instead = before(argv, world);
            return reply(instead ?? world.run(argv));
        };
        const sink = { write: (text: string) => void lines.push(text) };
        const loud = new Logger({ level: "warn", stdout: sink, stderr: sink });
        const store = new RemoteSnapshotStore(ROOT, runner, loud, () => NOW, true, "", new LockJournal());
        return { world, lines, calls, store };
    }

    // A laptop slept for a day in the middle of its run, and another host
    // rightly took the stale lock over.
    it("leaves a lock alone that somebody else holds by now", async () => {
        const { world, lines, calls, store } = open(() => undefined);
        await store.withLock(async () => {
            world.markers = new Set([THEIRS, "2026-08-11T050000Z"]);
        });
        expect(world.markers).toEqual(new Set([THEIRS, "2026-08-11T050000Z"]));
        expect(calls).not.toContain("rm -rf");
        expect(lines.join("")).toContain("belongs to another backupkit by now");
    });

    it("is not sent again blindly when its reply is lost", async () => {
        const { world, lines, store } = open((argv, at) => {
            if (argv[0] === "rm" && at.markers?.has(MINE) === true) {
                // The delete works, somebody else is in at once, and we hear nothing.
                at.markers = new Set([THEIRS]);
                throw new SshError("the connection dropped", { retriable: true });
            }
            return undefined;
        });
        await expect(store.withLock(async () => "done")).resolves.toBe("done");
        expect(world.markers).toEqual(new Set([THEIRS]));
        expect(lines.join("")).toContain("belongs to another backupkit by now");
    });

    it("is not sent again either when the next holder has not written its marker yet", async () => {
        const { world, calls, store } = open((argv, at) => {
            if (argv[0] === "mkdir" && argv.at(-1) === `${LOCK}/${MINE}`) {
                return { exitCode: 1, stderr: "mkdir: No space left on device" };
            }
            if (argv[0] === "rm") {
                at.markers = new Set();
                throw new SshError("the connection dropped", { retriable: true });
            }
            return undefined;
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("No space left on device");
        expect(world.markers).toEqual(new Set());
        expect(calls.filter((call) => call === "rm -rf")).toHaveLength(1);
    });

    it("tries again when the link drops, and is quiet when there is nothing left to release", async () => {
        for (const gone of [false, true]) {
            let drops = 1;
            const { world, lines, store } = open((argv, at) => {
                if (argv[0] === "rm" && drops > 0) {
                    drops -= 1;
                    at.markers = gone ? null : at.markers;
                    throw new SshError("the connection dropped", { retriable: true });
                }
                return undefined;
            });
            await store.withLock(async () => undefined);
            expect(world.markers).toBeNull();
            expect(lines.join("")).not.toMatch(/could not release|belongs to another/);
        }
    });

    it("does not touch a lock it cannot read, and says so", async () => {
        const { world, lines, store } = open((argv, at) => {
            if (argv[0] !== "find" || at.markers === null) {
                return undefined;
            }
            return argv[1] === LOCK ? { exitCode: 1, stderr: "find: Permission denied" } : { stdout: `${LOCK}\0` };
        });
        await store.withLock(async () => undefined);
        expect(world.markers).toEqual(new Set([MINE]));
        expect(lines.join("")).toContain("could not release the lock");
    });

    // NTP sets a clock back during the run, so an hourly marker sorts before the first one.
    it("knows its lock by its own marker, wherever that sorts", async () => {
        const { world, store } = open(() => undefined);
        await store.withLock(async () => {
            world.markers?.add("2026-08-09T000000Z");
        });
        expect(world.markers).toBeNull();
    });

    it("removes a lock whose marker could not be written, new or taken over", async () => {
        for (const start of [null, []]) {
            const world = new LockWorld(ROOT, start);
            const runner: RemoteRunner = async (argv) =>
                reply(argv.at(-1) === `${LOCK}/${MINE}` ? { exitCode: 1, stderr: "mkdir: No space left on device" } : world.run(argv));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => NOW, true, "", await watched());
            await expect(store.withLock(async () => "no")).rejects.toThrow("No space left on device");
            expect(world.markers).toBeNull();
        }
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

    // The lock is on a file server whose clock runs two minutes behind this
    // machine's: a lock its holder made this very second looks two minutes old.
    it("a lock without a meta file is not old because a file server's clock says so", async () => {
        await mkdir(lock);
        const real = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
        try {
            await expect(open().withLock(async () => "no")).rejects.toBeInstanceOf(LockHeldError);
        } finally {
            clock.mockRestore();
        }
        expect(await readdir(lock)).toEqual(["takeover-1"]);
    });

    // A laptop slept for a day in the middle of its run, and another host took
    // the stale lock on the shared disk.
    it("a holder that lost its lock neither refreshes nor removes the next one's", async () => {
        const meta = join(lock, "meta");
        const theirs = JSON.stringify({ pid: 5, pidStartTime: "x", hostname: "another-host", createdAt: new Date().toISOString() });
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            await open().withLock(async () => {
                await writeFile(meta, theirs);
                await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(await readFile(meta, "utf8")).toBe(theirs);
            });
        } finally {
            vi.useRealTimers();
        }
        expect(await readFile(meta, "utf8")).toBe(theirs);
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
