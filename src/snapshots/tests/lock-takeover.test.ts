/**
 * Taking a lock over is won by ONE contender, whatever the timing.
 *
 * Two pipelines over one archive root damage a snapshot without a word, and the
 * old "look again, then delete" let that happen in 29 of 905 tries on one
 * machine. A race is not proven gone by running it a few times, so the remote
 * half below tries the orders in which the commands of two contenders can reach
 * the server one by one: undisturbed, with a contender that falls asleep between
 * any two of its commands, with one reply that never arrives, and with one
 * command that the server runs long after its sender gave up on it.
 *
 * All orders would be millions, so the number of times that the turn passes from
 * one contender to the other is limited: 5 times without trouble, twice with it.
 * Every bug these tests were written for shows with two.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LockHeldError, SshError } from "../../shared/errors.js";
import { Logger } from "../../shared/logger.js";
import { formatSnapshotName } from "../../shared/snapshot-name.js";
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

/** A journal that saw a lock without its marker (or an unfinished takeover) an hour ago, so its next look is a watch. */
async function watched(claim?: string): Promise<LockJournal> {
    const journal = new LockJournal();
    await journal.abandoned(LOCK, null, new Date(NOW.getTime() - 60 * 60_000), claim);
    return journal;
}

/** The marker of a lock that is an hour old, so to everybody but its own host it is a live one. */
const FRESH = "2026-08-10T021500Z";

/** A journal of the host whose own run left the lock `FRESH` behind an hour ago. */
async function leftBehind(): Promise<LockJournal> {
    const journal = new LockJournal();
    await journal.held(LOCK, FRESH);
    await journal.orphaned(LOCK, FRESH, new Date(NOW.getTime() - 60 * 60_000));
    return journal;
}

/** The marker of a run that is over: its host gave up on it, and it is on its way to the server still. */
const STRAY = "2026-08-10T031100Z";

/** How long before a race that marker was sent and its host gave up. */
const STRAY_SENT_MS = 60_000;

/** A journal of the host that gave up on the lock `STRAY`. */
async function gaveUp(): Promise<LockJournal> {
    const journal = new LockJournal();
    await journal.held(LOCK, STRAY);
    await journal.orphaned(LOCK, STRAY, new Date(NOW.getTime() - STRAY_SENT_MS));
    return journal;
}

/** How often a contender looks at an abandoned lock before it touches it, after the first look. */
const WATCH_LOOKS = 30;

/** Time between two of those looks. */
const LOOK_MS = 10_000;

/** A look that took longer than this makes the contender start its watch over. */
const LONGEST_LOOK_MS = 2 * 60_000;

/** How long after it was sent the server may still run a command: what TCP goes on sending for a killed ssh. */
const LATE_MS = 100_000;

/** How long the contenders of this test have waited between two looks, for the clock of whoever has no `race`. */
let waited = 0;

/** Called with the length of every such wait that is skipped. */
let onWait = (_ms: number): void => undefined;

/**
 * Take every wait out: whatever a contender waits for, it goes on in the next
 * round of promise callbacks. The clock moves on by a wait between two looks.
 */
function skipWaits(): void {
    waited = 0;
    onWait = (ms) => void (waited += ms);
    vi.stubGlobal("setTimeout", (go: () => void, ms = 0) => {
        if (ms >= LOOK_MS) {
            onWait(ms);
        }
        queueMicrotask(go);
    });
}

/** What can go wrong in one race. */
interface Trouble {
    /** One command whose reply gets lost after the server did what it was told. */
    lost?: boolean;
    /** One command that gets no reply and that the server runs at any later moment, up to `LATE_MS`. */
    late?: boolean;
    /** `STRAY`, sent before the race, arrives at any moment up to `LATE_MS`. */
    stray?: boolean;
    /** How much later than the first contender the second one starts, in ms. */
    head?: number;
}

/** What one ordering of two contenders led to. */
interface Outcome {
    /** Most contenders ever inside the critical section at once. */
    peak: number;
    /** Who got inside, in that order. */
    entered: number[];
    /** Who deleted a lock that carried the other's marker and not its own. */
    robbers: number[];
    /** What the others failed with. */
    errors: unknown[];
    /** The choice made at every step that had one, 0 being the default: the ordering that was really run. */
    path: number[];
}

/**
 * Run two contenders over one lock. A turn is what one of them does between two
 * replies: it reads the last one, and sends a command that the server runs at
 * once. `order` holds the choice for each step that has one, 0 once it runs out:
 * whether the turn passes to the other contender, and what goes wrong.
 *
 * A contender that sleeps needs no choice of its own: it is one that gets its
 * next turn late, and the clock knows it, because a watch takes five minutes.
 */
async function race(world: LockWorld, journals: LockJournal[], order: number[], trouble: Trouble = {}): Promise<Outcome> {
    const waiting: ((() => void) | null)[] = [null, null];
    const out: Outcome = { peak: 0, entered: [], robbers: [], errors: [], path: [] };
    const inside = new Set<number>();
    const marks: [string[], string[]] = [[], []];
    let running = 2;
    let clock = 0;
    let switches = trouble.lost === true || trouble.late === true || trouble.stray === true ? 2 : 5;
    let faults = 1;
    let late: { run: () => void; sent: number } | null =
        trouble.stray === true ? { run: () => void world.run(["mkdir", "--", `${LOCK}/${STRAY}`]), sent: -STRAY_SENT_MS } : null;
    const choose = (): number => {
        const choice = order[out.path.length] ?? 0;
        out.path.push(choice);
        return choice;
    };
    const deliverLate = (): void => {
        late?.run();
        late = null;
    };
    /** Time passes, and what is too old to be on its way still has arrived. */
    const pass = (ms: number): void => {
        clock += ms;
        if (late !== null && clock - late.sent > LATE_MS) {
            deliverLate();
        }
    };
    onWait = pass;
    const contenders = journals.map(async (journal, me) => {
        let looks = 0;
        const turn = (): Promise<void> => new Promise((resolve) => (waiting[me] = resolve));
        const serve = (argv: readonly string[]): object => {
            const name = argv.at(-1)?.slice(LOCK.length + 1) ?? "";
            if (argv[0] === "mkdir" && name !== "" && name < "9") {
                marks[me].push(name);
            }
            const shows = (who: number): boolean => marks[who].some((mark) => world.markers?.has(mark) === true);
            if (argv[0] === "rm" && shows(1 - me) && !shows(me)) {
                out.robbers.push(me);
            }
            return world.run(argv);
        };
        const runner: RemoteRunner = async (argv, options) => {
            looks = argv[0] === "find" && argv[1] === LOCK ? looks + 1 : 0;
            // Of the looks at an abandoned lock only the first and the last two can
            // meet the other contender in every order; 30 each would never end.
            // Two, because what turns up right before the last one is brand new.
            if (looks > 1 && looks < WATCH_LOOKS) {
                return reply(world.run(argv));
            }
            const asked = clock;
            for (let attempt = options?.retryPolicy?.attempts ?? 3; ; ) {
                // A look that comes late changes nothing, so only the rest can.
                const can = trouble.late === true ? argv[0] !== "find" && argv.at(-1)?.startsWith(LOCK) : trouble.lost;
                const fails = faults > 0 && can === true && choose() === 1;
                if (fails && trouble.late === true) {
                    late = { run: () => void serve(argv), sent: clock };
                }
                const answer = reply(late === null || !fails ? serve(argv) : {});
                // Nobody changes what the archive itself shows, so it does not matter
                // who comes in between, and trying it would double the orders.
                if (argv[0] !== "find" || argv[1] !== ROOT) {
                    await turn();
                }
                if (looks > 1 && clock - asked > LONGEST_LOOK_MS) {
                    // An answer that took this long makes it the first look of a new watch.
                    looks = 1;
                }
                if (!fails) {
                    return answer;
                }
                faults -= 1;
                attempt -= 1;
                if (attempt === 0) {
                    throw new SshError("the connection dropped", { retriable: true });
                }
            }
        };
        // One second apart, like two real processes: their markers differ.
        const now = (): Date => new Date(NOW.getTime() + clock + me * 1000);
        const store = new RemoteSnapshotStore(ROOT, runner, log, now, true, "", journal);
        await turn();
        pass(me * (trouble.head ?? 0));
        try {
            await store.withLock(async () => {
                inside.add(me);
                out.entered.push(me);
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
    for (let step = 0, next = 0; running > 0; step += 1) {
        // Nothing here does I/O: promise callbacks alone bring every contender
        // to its next command, or to its end.
        for (let spin = 0; waiting.filter((go) => go !== null).length < running; spin += 1) {
            if (spin > 100_000) {
                throw new Error(`a contender waits for something else than the server: ${out.path.join("")}`);
            }
            await null;
        }
        if (running === 0) {
            break;
        }
        if (late !== null && choose() === 1) {
            deliverLate();
        }
        if (waiting[next] === null) {
            next = 1 - next;
        } else if (waiting[1 - next] !== null && switches > 0 && choose() === 1) {
            next = 1 - next;
            switches -= 1;
        }
        const go = waiting[next];
        waiting[next] = null;
        go?.();
        if (step > 200) {
            throw new Error(`the contenders never finish: ${out.path.join("")}`);
        }
    }
    deliverLate();
    await Promise.all(contenders);
    return out;
}

/** Run `check` over every ordering of a `race` from the lock `markers`, depth first, and count them. */
async function everyOrder(
    markers: string[] | null,
    journals: () => Promise<LockJournal[]>,
    trouble: Trouble,
    check: (outcome: Outcome, world: LockWorld) => boolean,
): Promise<number> {
    let runs = 0;
    for (let order: number[] | null = []; order !== null; runs += 1) {
        const world = new LockWorld(ROOT, markers);
        const outcome = await race(world, await journals(), order, trouble);
        if (!check(outcome, world)) {
            const { path, peak, entered, robbers, errors } = outcome;
            expect.fail(
                `order ${path.join("")}: ${peak} inside at once, entered: ${entered.join()}, deleted a live lock: ${robbers.join()}, ` +
                    `left: ${world.markers === null ? "nothing" : [...world.markers].join()}, errors: ${errors.join("; ")}`,
            );
        }
        if (runs % 500 === 0) {
            // Let the test runner breathe: it gives up on a worker that is silent for a minute.
            await new Promise((resolve) => setImmediate(resolve));
        }
        // Take the last default back and choose the other thing there instead,
        // until there is none left.
        const last = outcome.path.lastIndexOf(0);
        order = last === -1 ? null : [...outcome.path.slice(0, last), 1];
    }
    return runs;
}

/** Two contenders with the same history. */
const both = (journal: () => Promise<LockJournal>) => async (): Promise<LockJournal[]> => [await journal(), await journal()];

/** Contenders that know nothing about the lock. */
const strangers = both(async () => new LockJournal());

/** Never two inside, and nobody deletes the other's live lock. */
const safe = ({ peak, robbers }: Outcome): boolean => peak <= 1 && robbers.length === 0;

describe("two contenders over ssh, in every order their commands can arrive", () => {
    beforeEach(skipWaits);
    afterEach(() => void vi.unstubAllGlobals());

    const CLAIMED = `9${STALE.slice(1)}`;

    /** The first contender has just come; the second one has watched the lock, or the takeover `claim` of it, since the first fell asleep. */
    const asleep = (claim?: string) => async (): Promise<LockJournal[]> => [new LockJournal(), await watched(claim)];

    /** Two runs of one process: the second knows what the first one recorded. */
    const oneProcess = async (): Promise<LockJournal[]> => {
        const journal = new LockJournal();
        return [journal, journal];
    };

    it.each<[string, string[], () => Promise<LockJournal[]>]>([
        ["a stale lock", [STALE], strangers],
        ["a lock dated in the future", ["2099-01-01T000000Z"], strangers],
        ["a lock that their own host left behind", [FRESH], both(leftBehind)],
        ["an abandoned lock without a marker", [], both(() => watched())],
        ["an abandoned takeover of a stale lock", [STALE, CLAIMED], both(() => watched(CLAIMED))],
        ["an abandoned takeover of a lock without a marker", ["9000-01-01T000000Z"], both(() => watched("9000-01-01T000000Z"))],
    ])("%s: never both inside, and never nobody", async (_label, markers, journals) => {
        const runs = await everyOrder(
            markers,
            journals,
            {},
            (outcome, world) =>
                safe(outcome) && outcome.entered.length > 0 && world.markers === null && outcome.errors.every((e) => e instanceof LockHeldError),
        );
        expect(runs).toBeGreaterThan(1000);
    }, 60_000);

    // A laptop slept between two commands of taking a lock, for longer than the
    // others watch one. It woke up in the next holder's lock, marked that too and
    // went in, or deleted it.
    it.each<[string, string[] | null, () => Promise<LockJournal[]>, Trouble]>([
        ["no lock, and one falls asleep", null, asleep(), {}],
        ["a stale lock, and one falls asleep", [STALE], asleep(CLAIMED), {}],
        // `rm -rf` was sent again when its reply got lost, on a takeover and on an
        // ordinary release. The first one had worked, so the second deleted the
        // lock that somebody else had taken in between.
        ["no lock, and one reply is lost", null, strangers, { lost: true }],
        ["a stale lock, and one reply is lost", [STALE], strangers, { lost: true }],
        ["a lock that their own host left behind, and one reply is lost", [FRESH], both(leftBehind), { lost: true }],
        ["an abandoned lock without a marker, and one reply is lost", [], both(() => watched()), { lost: true }],
        ["a stale lock, one falls asleep, and one reply is lost", [STALE], asleep(CLAIMED), { lost: true }],
        // The first `rm -rf` got no answer in time, the second worked, and then the
        // first one arrived after all and deleted the next holder's lock.
        ["no lock, and one command comes late", null, strangers, { late: true }],
        ["no lock, one command comes late, and the same process is back a minute later", null, oneProcess, { late: true, head: 60_000 }],
        ["a stale lock, and one command comes late", [STALE], strangers, { late: true }],
        ["an abandoned lock without a marker, and one command comes late", [], both(() => watched()), { late: true }],
        ["no lock, one falls asleep, and one command comes late", null, asleep(), { late: true }],
        ["a stale lock, one falls asleep, and one command comes late", [STALE], asleep(CLAIMED), { late: true }],
    ])("%s: never both inside, and nobody's live lock is deleted", async (_label, markers, journals, trouble) => {
        expect(await everyOrder(markers, journals, trouble, safe)).toBeGreaterThan(500);
    }, 60_000);

    // The marker of a run that had given up arrived in the lock of a live backup,
    // and sorted before that one's own. To the host that had sent it the lock was
    // its own then, left behind, and it took it away. Nor may the holder give up
    // for it: nobody would be inside, and the lock would stay for a day.
    // Three minutes later the holder can still be a moment away from its own
    // marker, with nothing but that stray one in its lock.
    it.each([3, 5])("no lock, a marker comes late, and its host is back after %i minutes: never both inside, and never nobody", async (minutes) => {
        const journals = async (): Promise<LockJournal[]> => [new LockJournal(), await gaveUp()];
        // The clock jumps when the second one comes. A first one that is half way by
        // then has slept, as far as it can tell, and may have to stay out.
        const kept = ({ entered, errors }: Outcome): boolean => entered.length > 0 || errors.some((error) => /slept/.test(String(error)));
        const trouble = { stray: true, head: minutes * 60_000 - STRAY_SENT_MS + 1000 };
        expect(await everyOrder(null, journals, trouble, (outcome) => safe(outcome) && kept(outcome))).toBeGreaterThan(100);
    }, 60_000);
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
        return { calls, store: new RemoteSnapshotStore(ROOT, runner, log, () => new Date(NOW.getTime() + waited), true, "", journal, "web") };
    }

    it("is one mkdir in the lock itself, checked, before anything is deleted", async () => {
        const { calls, store } = open(new LockWorld(ROOT, [STALE]));
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        const list = `find ${LOCK} -maxdepth 1 -mindepth 1 -print0`;
        expect(calls.slice(1)).toEqual([
            `mkdir -- ${LOCK}`,
            list,
            // Only for a lock past its TTL: do the snapshots agree with our clock?
            `find ${ROOT} -maxdepth 1 -mindepth 1 -print0`,
            `mkdir -- ${LOCK}/9026-08-01T000000Z`,
            list,
            `rm -rf -- ${LOCK}`,
            `mkdir -- ${LOCK}`,
            `mkdir -- ${LOCK}/2026-08-10T031502Z`,
            list,
            list,
            `rm -rf -- ${LOCK}`,
        ]);
    });

    // The other way round: a run on the server itself has no time in its lock, and after 20 minutes a push took it for one that
    // was left behind, and saved the snapshot that this run was still writing.
    it.each([[["meta"]], [["meta", STALE]], [["meta", "9000-01-01T000000Z"]]])("is never made on one that a run on the server has: %j", async (entries) => {
        const world = new LockWorld(ROOT, entries);
        const { calls, store } = open(world, await watched());
        await expect(store.withLock(async () => "no")).rejects.toThrow("held by a backupkit that runs on the server itself");
        await expect(store.unlock(false)).resolves.toMatchObject({ status: "held" });
        expect(calls.filter((call) => call.startsWith("rm") || call.startsWith(`mkdir -- ${LOCK}/`))).toEqual([]);
        expect(world.markers).toEqual(new Set(entries));
        await expect(store.unlock(true)).resolves.toMatchObject({ status: "removed" });
        expect(world.markers).toBeNull();
    });

    it("stays out of a lock that a run on the server took between the lock and its marker", async () => {
        const world = new LockWorld(ROOT, null);
        const { store } = open(world, new LockJournal(), (argv) => {
            if (argv[0] === "mkdir" && String(argv.at(-1)).startsWith(`${LOCK}/`)) {
                world.markers = new Set(["meta"]);
            }
        });
        await expect(store.withLock(async () => "no")).rejects.toBeInstanceOf(LockHeldError);
        expect(world.markers?.has("meta")).toBe(true);
    });

    // A machine without a battery for its clock starts days behind, and every live
    // lock is out of date to it. It took one, and only then refused the backup.
    it("is not made when it is our clock that is wrong", async () => {
        const live = "2026-08-13T031000Z";
        for (const [snapshot, taken] of [["2026-08-12T030000Z", false], ["2026-08-10T031900Z", true]] as const) {
            const world = new LockWorld(ROOT, [live]);
            const { calls, store } = open(world);
            const listing = store as unknown as { runner: RemoteRunner };
            const run = listing.runner;
            listing.runner = async (argv, options) => {
                const answer = await run(argv, options);
                return argv[1] === ROOT ? { ...answer, stdout: `${ROOT}/.backupkit.lock\0${ROOT}/${snapshot}\0` } : answer;
            };
            if (taken) {
                // Five minutes ahead is ordinary: that is a lock whose own holder's clock was wrong.
                await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
                continue;
            }
            for (const attempt of [store.withLock(async () => "no"), store.unlock(false)]) {
                const error: unknown = await attempt.catch((e: unknown) => e);
                expect(error).toBeInstanceOf(LockHeldError);
                expect(String(error)).toContain(`clock is behind the newest snapshot there, ${snapshot}`);
                // Without a name it would clear the lock of every other target as well.
                expect(String(error)).toContain("clear the lock with `backupkit unlock web --force`");
            }
            expect(world.markers).toEqual(new Set([live]));
            expect(calls.some((call) => call.startsWith("rm"))).toBe(false);
            await expect(store.unlock(true)).resolves.toMatchObject({ status: "removed" });
        }
    });

    // It is on record as our own, so its age is not what says that nobody is in it.
    // With one folder dated in the future in the archive every run was refused, and
    // so was the `prune` that would have deleted that folder.
    it("on a lock of our own does not ask whose clock is wrong", async () => {
        for (const take of ["run", "unlock"]) {
            const world = new LockWorld(ROOT, [STALE]);
            const journal = new LockJournal();
            await journal.held(LOCK, STALE);
            await journal.orphaned(LOCK, STALE, new Date(NOW.getTime() - 60 * 60_000));
            const { store } = open(world, journal);
            const listing = store as unknown as { runner: RemoteRunner };
            const run = listing.runner;
            listing.runner = async (argv, options) => {
                const answer = await run(argv, options);
                return argv[1] === ROOT ? { ...answer, stdout: `${ROOT}/.backupkit.lock\0${ROOT}/2026-08-12T030000Z\0` } : answer;
            };
            await (take === "run"
                ? expect(store.withLock(async () => "ran")).resolves.toBe("ran")
                : expect(store.unlock(false)).resolves.toMatchObject({ status: "removed" }));
            expect(world.markers).toBeNull();
        }
    });

    it("a lock without a marker is kept and marked, not replaced", async () => {
        const world = new LockWorld(ROOT, []);
        const { calls, store } = open(world, await watched());
        await store.withLock(async () => {
            // Five minutes later: that is how long it was watched.
            expect(world.markers).toEqual(new Set(["9000-01-01T000000Z", "2026-08-10T032002Z"]));
            // To everybody else this is a live lock, named by its holder's own marker.
            await expect(open(world).store.withLock(async () => "no")).rejects.toThrow("created 2026-08-10T03:20:02Z");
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
            looks += argv[1] === LOCK ? 1 : 0;
            return reply(argv[1] === LOCK && looks > 1 ? { exitCode: 255 } : world.run(argv));
        };
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(NOW.getTime() + waited), true, "", new LockJournal());
        await expect(store.withLock(async () => "no")).rejects.toBeInstanceOf(LockHeldError);
        expect(world.markers).toEqual(new Set([STALE, "9026-08-01T000000Z"]));
    });

    // The winner died between its claim and its marker.
    // The same words were said about a lock that is not a day old. Only its own host
    // knows then that its holder is gone, so no other run cleared it 15 minutes later.
    it("in a lock that may still be in use promises no time to anybody", async () => {
        const world = new LockWorld(ROOT, [FRESH, `9${FRESH.slice(1)}`]);
        const error: unknown = await open(world).store.withLock(async () => "no").catch((e: unknown) => e);
        expect(String(error)).toContain("another backupkit is taking it over)");
    });

    it("left behind by a dead winner is watched, then taken over by the next number", async () => {
        const world = new LockWorld(ROOT, [STALE, "9026-08-01T000000Z"]);
        const journal = new LockJournal();
        let now = NOW.getTime();
        const store = new RemoteSnapshotStore(ROOT, async (argv) => reply(world.run(argv)), log, () => new Date(now + waited), true, "", journal);
        await expect(store.withLock(async () => "no")).rejects.toThrow("another backupkit is taking it over; a run 15 minutes from now");
        now += 15 * 60_000;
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
        await expect(store.withLock(async () => "no")).rejects.toThrow("no creation marker");
        expect(calls.filter((call) => /^rm|9000-01-01T000001Z/.test(call))).toEqual([]);
        await expect(open(world).store.withLock(async () => "no")).rejects.toThrow("created 2026-08-10T03:14:00Z");
    });

    // Two contenders watched the same lock, and the other one was a moment faster.
    it("that turns up during the watch ends it", async () => {
        const world = new LockWorld(ROOT, []);
        let looks = 0;
        const { calls, store } = open(world, await watched(), (argv) => {
            looks += argv[0] === "find" ? 1 : 0;
            if (looks === 31) {
                world.markers?.add("9000-01-01T000000Z");
            }
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("no creation marker");
        expect(calls.filter((call) => call.startsWith(`mkdir -- ${LOCK}/`))).toEqual([]);
        expect(world.markers).toEqual(new Set(["9000-01-01T000000Z"]));
    });

    it("starts its own time: having watched the lock BEFORE it proves nothing about the winner", async () => {
        const world = new LockWorld(ROOT, ["9000-01-01T000000Z"]);
        const { store } = open(world, await watched());
        await expect(store.withLock(async () => "no")).rejects.toThrow("no creation marker");
    });

    it("by somebody else is not mistaken for this process's own unmarked lock", async () => {
        const world = new LockWorld(ROOT, [STALE, "9026-08-01T000000Z"]);
        const journal = new LockJournal();
        await journal.held(LOCK, STALE);
        await journal.orphaned(LOCK, STALE, new Date(0));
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
        const store = new RemoteSnapshotStore(ROOT, runner, loud, () => new Date(NOW.getTime() + waited), true, "", new LockJournal());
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

    // It may be on its way still, and a lock that is taken after a second one
    // worked would be deleted by it.
    it("is sent once, and leaves the lock to a later run when that got no answer", async () => {
        const { world, lines, calls, store } = open((argv) => {
            if (argv[0] === "rm") {
                throw new SshError("the connection dropped", { retriable: true });
            }
            return undefined;
        });
        await expect(store.withLock(async () => "done")).resolves.toBe("done");
        expect(world.markers).toEqual(new Set([MINE]));
        expect(calls.filter((call) => call === "rm -rf")).toHaveLength(1);
        expect(lines.join("")).toContain("could not release the lock");
        expect(lines.join("")).toContain("the next run after 5m from now retakes it");
    });

    it("looks again when the link drops, and is quiet when the lock turns out to be gone", async () => {
        for (const lost of ["find", "rm"]) {
            let armed = false;
            const { world, lines, store } = open((argv, at) => {
                if (armed && argv[0] === lost) {
                    armed = false;
                    if (lost === "rm") {
                        at.run(argv);
                    }
                    throw new SshError("the connection dropped", { retriable: true });
                }
                return undefined;
            });
            await store.withLock(async () => void (armed = true));
            expect(world.markers).toBeNull();
            expect(lines.join("")).not.toMatch(/could not release|belongs to another/);
        }
    });

    // The machine went to sleep between the look and the delete, and another host
    // took the lock over a day later.
    it("is not sent when this machine slept since the look", async () => {
        let now = NOW.getTime();
        const world = new LockWorld(ROOT, null);
        let done = false;
        const runner: RemoteRunner = async (argv) => {
            const answer = reply(world.run(argv));
            if (done && argv[0] === "find") {
                done = false;
                now += 25 * 60 * 60_000;
                world.markers = new Set([THEIRS]);
            }
            return answer;
        };
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now + waited), true, "", new LockJournal());
        await store.withLock(async () => void (done = true));
        expect(world.markers).toEqual(new Set([THEIRS]));
    });

    it("does not touch a lock it cannot read, and says so", async () => {
        let locked = false;
        const { world, lines, store } = open((argv, at) => {
            if (argv[0] !== "find" || at.markers === null || !locked) {
                return undefined;
            }
            return argv[1] === LOCK ? { exitCode: 1, stderr: "find: Permission denied" } : { stdout: `${LOCK}\0` };
        });
        await store.withLock(async () => void (locked = true));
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

    // Killed while the delete was under way. It can still arrive for two minutes, and
    // the five that this host stays out were counted from before the look, which
    // had taken most of those.
    it("says when the delete was sent, not when the release began", async () => {
        const dir = await mkdtemp(join(tmpdir(), "backupkit-release-"));
        try {
            const world = new LockWorld(ROOT, null);
            let now = NOW.getTime();
            let leaving = false;
            let recorded = "";
            const runner: RemoteRunner = async (argv) => {
                now += leaving ? 50_000 : 0;
                if (argv[0] === "rm") {
                    recorded = await readFile(join(dir, (await readdir(dir))[0]), "utf8");
                }
                return reply(world.run(argv));
            };
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now), true, "", new LockJournal(dir));
            await store.withLock(async () => void (leaving = true));
            expect((JSON.parse(recorded) as { orphanedAt: string }).orphanedAt).toBe(new Date(NOW.getTime() + 50_000).toISOString());
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    // Without a marker nothing tells it from the next holder's lock, a moment
    // before that one's marker. So it is left, and the next run knows of it.
    it("leaves a lock whose marker could not be written, and the next run clears it", async () => {
        for (const start of [null, []]) {
            const world = new LockWorld(ROOT, start);
            let full = true;
            let now = NOW.getTime();
            const runner: RemoteRunner = async (argv) =>
                reply(full && argv.at(-1)?.startsWith(`${LOCK}/2026-`) === true ? { exitCode: 1, stderr: "mkdir: No space left on device" } : world.run(argv));
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now + waited), true, "", await watched());
            await expect(store.withLock(async () => "no")).rejects.toThrow("No space left on device");
            expect(world.markers).not.toBeNull();
            full = false;
            now += 24 * 60 * 60_000;
            // A lock that was claimed first is a takeover nobody has seen before.
            if (start !== null) {
                await expect(store.withLock(async () => "no")).rejects.toThrow("no creation marker");
                now += 24 * 60 * 60_000;
            }
            await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
            expect(world.markers).toBeNull();
        }
    });

    // This machine slept between winning the lock and marking it, and another
    // host took it over. Our marker sorts first, so the lock looks like ours.
    it("a lock that was lost before it was marked is not ours any more, and not marked when the clock tells", async () => {
        for (const slept of [0, 60 * 60_000]) {
            const world = new LockWorld(ROOT, null);
            const journal = new LockJournal();
            let now = NOW.getTime();
            const runner: RemoteRunner = async (argv) => {
                const answer = reply(world.run(argv));
                if (argv.at(-1) === LOCK && argv[0] === "mkdir") {
                    now += slept;
                    world.markers = new Set(["9000-01-01T000000Z", THEIRS]);
                }
                return answer;
            };
            const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now + waited), true, "", journal);
            await expect(store.withLock(async () => "no")).rejects.toThrow(slept === 0 ? "at the same moment" : "this machine slept");
            expect(world.markers?.has(MINE)).toBe(slept === 0);
            expect(world.markers?.has(THEIRS)).toBe(true);
            now += 60 * 60_000;
            await expect(store.withLock(async () => "no")).rejects.toThrow("another backupkit holds");
            expect(world.markers?.has(THEIRS)).toBe(true);
        }
    });

    // The marker did get there, only its reply did not, and neither did the
    // release. By its marker a lock is known again.
    it("a marker that comes late is still ours", async () => {
        const world = new LockWorld(ROOT, null);
        const journal = new LockJournal();
        let down = false;
        let now = NOW.getTime();
        const runner: RemoteRunner = async (argv) => {
            down ||= argv.at(-1) === `${LOCK}/${MINE}`;
            if (down) {
                throw new SshError("the connection dropped", { retriable: true });
            }
            return reply(world.run(argv));
        };
        const store = new RemoteSnapshotStore(ROOT, runner, log, () => new Date(now + waited), true, "", journal);
        await expect(store.withLock(async () => "no")).rejects.toThrow("the connection dropped");
        world.markers?.add(MINE);
        down = false;
        now += 60 * 60_000;
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
    });
});

// A command goes on being sent for 100 seconds after its ssh was killed, so a
// marker can arrive in the lock that somebody else has taken since.
describe("a marker that comes late, in somebody else's lock", () => {
    beforeEach(skipWaits);
    afterEach(() => void vi.unstubAllGlobals());

    const MINE = "2026-08-10T031502Z";
    const LATER = "2026-08-10T031700Z";
    let dir: string;
    let world: LockWorld;
    let now: number;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-late-"));
        world = new LockWorld(ROOT, null);
        now = NOW.getTime();
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    /** A store of a process of its own on this host; what `before` returns or throws replaces the server's answer. */
    function open(before: (argv: readonly string[]) => object | undefined = () => undefined, stateDir = dir) {
        const lines: string[] = [];
        const sink = { write: (text: string) => void lines.push(text) };
        const loud = new Logger({ level: "warn", stdout: sink, stderr: sink });
        const runner: RemoteRunner = async (argv) => reply(before(argv) ?? world.run(argv));
        return { lines, store: new RemoteSnapshotStore(ROOT, runner, loud, () => new Date(now + waited), true, "", new LockJournal(stateDir)) };
    }

    /** Whether `argv` makes the marker `name`. */
    const marks = (argv: readonly string[], name: string): boolean => argv[0] === "mkdir" && argv.at(-1) === `${LOCK}/${name}`;

    /** Let the server do what `argv` says and drop its answer. */
    const unanswered = (argv: readonly string[]): never => {
        world.run(argv);
        throw new SshError("the connection dropped", { retriable: true });
    };

    /** Six minutes later, when a lock that a run of this host left behind is free for the next one. */
    const rest = (): void => void (now += 6 * 60_000);

    // It was ours at the first look, and then somebody else's: the host that had
    // sent it deleted the lock of a backup in progress.
    it("does not make the lock ours: the holder keeps it, and its own host stays out", async () => {
        const gone = open((argv) => {
            if (marks(argv, MINE)) {
                throw new SshError("the connection dropped", { retriable: true });
            }
            return undefined;
        });
        await expect(gone.store.withLock(async () => "no")).rejects.toThrow("the connection dropped");
        world.markers = null;
        now += 2 * 60_000;
        const other = open(undefined, join(dir, "another-host"));
        await other.store.withLock(async () => {
            world.markers?.add(MINE);
            rest();
            await expect(gone.store.withLock(async () => "two inside")).rejects.toThrow("another backupkit holds");
            await expect(gone.store.unlock(false)).resolves.toMatchObject({ status: "held" });
        });
        expect(world.markers).toBeNull();
        expect(other.lines).toEqual([]);
    });

    it("neither stops the holder that finds it, nor leaves the holder's lock behind", async () => {
        const { lines, store } = open((argv) => {
            if (marks(argv, MINE)) {
                world.markers?.add(STRAY);
            }
            return undefined;
        });
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        expect(world.markers).toBeNull();
        expect(lines).toEqual([]);
    });

    it("does not keep the holder's own host out when the holder dies with it in the lock", async () => {
        for (const arrives of ["before the holder looks", "during the run"]) {
            const { store } = open((argv) => {
                if (marks(argv, formatSnapshotName(new Date(now))) && arrives === "before the holder looks") {
                    world.markers?.add(STRAY);
                }
                if (argv[0] === "rm") {
                    throw new SshError("the connection dropped", { retriable: true });
                }
                return undefined;
            });
            await store.withLock(async () => void world.markers?.add(STRAY));
            expect(world.markers?.size).toBe(2);
            rest();
            await expect(open().store.withLock(async () => "ran")).resolves.toBe("ran");
            expect(world.markers).toBeNull();
        }
    });

    it("does not keep the holder's own host out when the holder is killed right after it went inside", async () => {
        const { store } = open((argv) => {
            if (marks(argv, MINE)) {
                world.markers?.add(STRAY);
            }
            return undefined;
        });
        let file = "";
        let record = {};
        await store.withLock(async () => {
            file = join(dir, (await readdir(dir))[0]);
            record = JSON.parse(await readFile(file, "utf8")) as object;
        });
        world.markers = new Set([STRAY, MINE]);
        await writeFile(file, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
        await expect(open().store.withLock(async () => "ran")).resolves.toBe("ran");
    });

    // Who took over a lock without a marker cannot tell a late command from the
    // first owner, who may have woken up and be inside.
    it("stops a holder that took the lock over, as before", async () => {
        world = new LockWorld(ROOT, []);
        const journal = new LockJournal(dir);
        await journal.abandoned(LOCK, null, new Date(now - 60 * 60_000));
        const { store } = open((argv) => {
            if (marks(argv, formatSnapshotName(new Date(now + waited)))) {
                world.markers?.add(STRAY);
            }
            return undefined;
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("at the same moment");
        expect(world.markers).toEqual(new Set(["9000-01-01T000000Z", STRAY, formatSnapshotName(new Date(now + waited))]));
    });

    // Version 2.5.0 deletes a lock without claiming it first, and then marks its own.
    it("a marker newer than ours is no late one: the lock is left to whoever wrote it", async () => {
        const { store } = open((argv) => {
            if (marks(argv, MINE)) {
                world.markers = new Set([LATER]);
            }
            return undefined;
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("at the same moment");
        expect(world.markers).toEqual(new Set([MINE, LATER]));
    });

    // The marker itself hung for four minutes. By then the lock it is in can be
    // another one, whose holder is about to go inside.
    it("a holder that was not back in time stays out, and its host retakes the lock later", async () => {
        const { store } = open((argv) => {
            if (marks(argv, MINE)) {
                now += 4 * 60_000;
            }
            return undefined;
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow("this machine slept or the connection hung");
        expect(world.markers).toEqual(new Set([MINE]));
        await expect(open().store.withLock(async () => "no")).rejects.toThrow("the server did not confirm");
        rest();
        await expect(open().store.withLock(async () => "ran")).resolves.toBe("ran");
    });

    // The delete worked, somebody took the lock at once, and a marker of ours that
    // had been sent twice arrived in it.
    it("does not make the lock ours after a release whose answer got lost", async () => {
        const { lines, store } = open((argv) => {
            if (argv[0] === "rm") {
                world.markers = new Set([MINE, LATER]);
                throw new SshError("the connection dropped", { retriable: true });
            }
            return undefined;
        });
        await expect(store.withLock(async () => "ran")).resolves.toBe("ran");
        expect(lines.join("")).toContain("belongs to another backupkit by now");
        rest();
        await expect(store.withLock(async () => "no")).rejects.toThrow("another backupkit holds");
        expect(world.markers).toEqual(new Set([MINE, LATER]));
    });

    // Nobody can say that a lock is ours which we have never seen with our marker
    // in it, so the way back from a failure deletes it only right after making it.
    it("a run that never got inside does not delete a lock that shows another marker, or came to it late", async () => {
        for (const [other, slept] of [[LATER, 0], [null, 4 * 60_000]] as const) {
            world = new LockWorld(ROOT, null);
            let marked = false;
            let looks = 0;
            const { store } = open((argv) => {
                marked ||= marks(argv, formatSnapshotName(new Date(now)));
                if (marked && argv[1] === LOCK && (looks += 1) === 1) {
                    now += slept;
                    if (other !== null) {
                        world.markers?.add(other);
                    }
                    throw new SshError("the connection dropped", { retriable: true });
                }
                return argv[0] === "rm" ? unanswered(argv) : undefined;
            });
            await expect(store.withLock(async () => "no")).rejects.toThrow("the connection dropped");
            expect(world.markers).not.toBeNull();
            rest();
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

    /** Make an entry look `seconds` old by the clock of the disk, whatever a test makes of `Date.now`. */
    async function age(path: string, seconds: number): Promise<void> {
        const at = new Date(new Date().getTime() - seconds * 1000);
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

    // One archive folder that a push from another machine and a run here both use. After 30 seconds the lock of the push passed
    // for one that was left behind, both wrote into one snapshot, and that was saved under "Success".
    describe("that a push has taken", () => {
        /** A lock with these times in it, made an hour ago as the disk has it. */
        async function plantPush(...hoursAgo: number[]): Promise<string[]> {
            await mkdir(lock);
            const names = hoursAgo.map((hours) => formatSnapshotName(new Date(Date.now() - hours * 3_600_000)));
            for (const name of names) {
                await mkdir(join(lock, name));
            }
            await age(lock, 3_600);
            return names;
        }

        it.each([[[2]], [[30, 1]], [[-2]]])("is held for as long as it is refreshed: %j hours ago", async (hours) => {
            const names = await plantPush(...hours);
            await expect(open().withLock(async () => "no")).rejects.toThrow(/another backupkit holds .*held by a push from another machine, since 20/);
            await expect(open().unlock(false)).resolves.toMatchObject({ status: "held" });
            expect((await readdir(lock)).sort()).toEqual(names.sort());
            await open().unlock(true);
            expect(existsSync(lock)).toBe(false);
        });

        it("is free a day after its last sign of life, unless it is our clock that is wrong", async () => {
            await plantPush(50, 25);
            const newer = join(root, formatSnapshotName(new Date(Date.now() + 5 * 3_600_000)));
            await mkdir(newer);
            await expect(open().withLock(async () => "no")).rejects.toThrow("this machine's clock is behind the newest snapshot there");
            await rm(newer, { recursive: true });
            await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
        });

        it("and has nothing but a claim or other names in it goes by its age, as one without anything", async () => {
            await mkdir(lock);
            await mkdir(join(lock, "9000-01-01T000000Z"));
            await writeFile(join(lock, "1 note"), "");
            await expect(open().withLock(async () => "no")).rejects.toThrow("young lock");
            await age(lock, 60);
            await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
        });
    });

    it("a lock without a meta file is taken over once it is old enough", async () => {
        await mkdir(lock);
        await expect(open().withLock(async () => "no")).rejects.toThrow("young lock");
        await age(lock, 60);
        await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
    });

    // The lock is on a file server whose clock runs two minutes behind this
    // machine's: a lock its holder made this very second looks two minutes old.
    // Every look at it made it a new one, so two backupkits that looked in turn
    // never got it at all.
    it("a lock without a meta file is not old because a file server's clock says so", async () => {
        await mkdir(lock);
        await age(lock, 20);
        const { mtimeMs } = await stat(lock);
        const real = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
        try {
            await expect(open().withLock(async () => "no")).rejects.toThrow("young lock");
            expect(await readdir(root)).toEqual([".backupkit.lock"]);
            expect(await readdir(lock)).toEqual([]);
            expect((await stat(lock)).mtimeMs).toBe(mtimeMs);
            await age(lock, 31);
            await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
        } finally {
            clock.mockRestore();
        }
    });

    // To that clock the claim somebody made this very second was two minutes old:
    // the next one passed it over, and both had won.
    it.each([120_000, -120_000])("nor is a claim (this machine's clock is %i ms off)", async (off) => {
        await plantStale();
        await mkdir(join(lock, "takeover-1"));
        const real = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + off);
        try {
            await expect(open().withLock(async () => "no")).rejects.toThrow(/took over the stale lock/);
            expect((await readdir(lock)).sort()).toEqual(["meta", "takeover-1"]);
            await age(join(lock, "takeover-1"), 60);
            await expect(open().withLock(async () => "ran")).resolves.toBe("ran");
        } finally {
            clock.mockRestore();
        }
    });

    // This process was suspended between its `mkdir` and its meta. After 30
    // seconds the lock is anybody's, and here somebody took it.
    it("a holder that wakes up in somebody else's lock stays out of it", async () => {
        const meta = join(lock, "meta");
        const theirs = JSON.stringify({ pid: 5, pidStartTime: "x", hostname: "another-host", createdAt: new Date().toISOString() });
        for (const stale of [false, true]) {
            if (stale) {
                await plantStale();
            }
            let slept = false;
            const store = new LocalSnapshotStore(root, log, () => {
                if (!slept) {
                    slept = true;
                    writeFileSync(meta, theirs);
                }
                return new Date();
            });
            await expect(store.withLock(async () => "no")).rejects.toThrow(/took over the lock/);
            expect(slept).toBe(true);
            expect(await readFile(meta, "utf8")).toBe(theirs);
            await rm(lock, { recursive: true });
        }
    });

    // The same, a moment earlier: whoever took it has claimed it, and has not
    // written its own meta yet. Both went in.
    it.each([
        ["a lock it made itself", false],
        ["a lock it was taking over", true],
    ])("a holder that wakes up in %s, claimed by somebody else, stays out of it", async (_label, stale) => {
        if (stale) {
            await plantStale();
        }
        const before = stale ? await readFile(join(lock, "meta"), "utf8") : null;
        const store = new LocalSnapshotStore(root, log, () => {
            mkdirSync(join(lock, stale ? "takeover-2" : "takeover-1"));
            return new Date();
        });
        await expect(store.withLock(async () => "no")).rejects.toThrow(/took over the lock/);
        expect(await readFile(join(lock, "meta"), "utf8").catch(() => null)).toBe(before);
        expect(await readdir(lock)).toContain(stale ? "takeover-2" : "takeover-1");
    });

    // Whoever judged the lock before this one leaves its claim in the lock of a
    // live backup, and that one is still the holder.
    it("a claim that comes late neither stops the holder's refresh nor its release", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
        try {
            await open().withLock(async () => {
                await mkdir(join(lock, "takeover-1"));
                const before = await readFile(join(lock, "meta"), "utf8");
                vi.advanceTimersByTime(60 * 60_000);
                await vi.waitFor(async () => expect(await readFile(join(lock, "meta"), "utf8")).not.toBe(before), 30_000);
            });
        } finally {
            vi.useRealTimers();
        }
        expect(existsSync(lock)).toBe(false);
    });

    // Two that write their meta at the same moment renamed each other's text, and
    // the lock of the one inside named the one that had stayed out.
    it("writes its meta under a name that nobody else uses", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            await open().withLock(async () => {
                // A meta that cannot be replaced, so that what was written stays.
                await rm(join(lock, "meta"));
                await mkdir(join(lock, "meta"));
                await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
                await vi.waitFor(async () => expect(await readdir(lock)).toHaveLength(3), 30_000);
            });
        } finally {
            vi.useRealTimers();
        }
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
