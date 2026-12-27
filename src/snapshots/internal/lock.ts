/**
 * The ONE lock mechanism both snapshot stores share (spec section 6): an
 * atomic `mkdir <root>/.backupkit.lock` followed by meta recording
 * `{ pid, pidStartTime, hostname, createdAt }`. The acquire algorithm is
 * identical for both stores - mkdir, on EEXIST inspect, take a lock over whose
 * holder is gone (one contender wins that: see `takeOver`), mark it, and look
 * whether it is still ours; anything else is live contention (`LockHeldError`) -
 * only the primitives differ (fs vs `runRemote`), injected via `LockBackend`.
 * Release is structural: `withLockScope` releases in `finally`, so FORGETTING
 * to release is unrepresentable - but the release of a REMOTE lock is itself an
 * ssh command, and a command can fail. That is what the {@link LockJournal}
 * covers: the release is attempted on every path, and when the network denies
 * it, the owner records the lock as its own so its next run retakes it instead
 * of waiting out the 24 h TTL. The lock-acquire mkdir is
 * deliberately never retry-wrapped at ANY layer: EEXIST is its contention
 * signal, so a re-sent mkdir would read this process's own fresh lock as
 * contention. The local backend gets that for free (one `fs.mkdir` call); the
 * remote backend enforces it by passing `NO_RETRY_POLICY` through its runner,
 * because `runRemote`'s transport retry would otherwise re-send the command.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import { exec, minimalEnv } from "../../exec/exec.js";
import { describeError, LockHeldError, SnapshotStoreError } from "../../shared/errors.js";
import { formatDuration, formatUtc } from "../../shared/format.js";
import type { Logger } from "../../shared/logger.js";
import { parseSnapshotName } from "../../shared/snapshot-name.js";
import { splitFutureSnapshots } from "../types.js";

/** Meta recorded inside the lock directory by the holder. */
export interface LockMeta extends StartTime {
    /** Pid of the holding process. */
    pid: number;
    /** Hostname of the holding machine. */
    hostname: string;
    /** ISO timestamp of lock acquisition. */
    createdAt: string;
    /**
     * Which run of which process took the lock (see `LocalLockBackend.scope`).
     * Absent in the locks of version 2.5.0 and older.
     */
    scope?: string;
}

/** Outcome of inspecting a held lock for staleness. */
export interface LockInspection {
    /** True when the lock is stale (holder dead, meta unparseable, or TTL expired) and may be removed. */
    stale: boolean;
    /** Holder pid from the meta, or null when unreadable (remote locks are always null). */
    pid: number | null;
    /** Holder hostname from the meta, or null when unreadable. */
    hostname: string | null;
    /** Short human-readable description of the holder or the staleness reason. */
    detail: string;
    /**
     * The observed acquisition token - the value that identifies WHICH
     * acquisition this lock is, so its own owner can recognise it again. This
     * is a TRI-STATE and every one of the three means something different:
     *
     * - `string` - the lock was read and carries this token.
     * - `null`   - the lock was read and carries NO token (a holder caught
     *              between winning the lock and recording it).
     * - `undefined` - the lock could NOT be read at all.
     *
     * `undefined` must NEVER be reclaimed (invariant 35: "UNKNOWN is not
     * STALE, and UNKNOWN is not SAFE") - "we could not read the lock" is
     * strictly LESS information than "the lock has no token", so it must not
     * be treated as more conclusive. A refactor that collapses `null |
     * undefined` into one falsy check re-opens that silently, which is why
     * `LockJournal.holder` tests them separately and a test pins it.
     *
     * A backend whose lock already carries a real holder identity (the local
     * store's pid meta) leaves this `undefined` and keeps deciding alone.
     */
    token?: string | null;
    /**
     * The other times the lock shows next to `token`: its holder's hourly signs
     * of life, or a name that somebody's late command left in it. Only who knows
     * all of them knows whose lock it is (see `LockJournal.holder`).
     */
    others?: readonly string[];
    /**
     * Set when somebody has started to take over the lock AS IT IS NOW and has
     * not finished: the entry that claims it. Its owner is a moment away from
     * finishing, or died right there, so a lock whose holder is gone is not free
     * while it shows one. It is watched like a lock without a marker (see
     * `LockJournal.abandoned`).
     */
    claim?: string;
    /**
     * Set when there is no lock at all although creating one failed: what the
     * attempt ends with if that stays so. On a server a full disk, a read-only
     * archive and a missing permission make the lock `mkdir` fail exactly like a
     * held lock does, and were reported as "another backupkit holds" one - for
     * ever, and without a single failed run in `status`.
     */
    absent?: Error;
}

/**
 * The store-specific lock primitives: how to atomically create the lock
 * directory, record the holder meta, judge staleness, and remove the lock.
 * The local store implements these with node:fs; the remote store with the
 * jailed `mkdir --`/`find`/`rm -rf --` command surface.
 */
export interface LockBackend {
    /** Absolute path of the lock directory, as the backend's own commands address it. */
    readonly lockPath: string;
    /**
     * The token identifying THIS acquisition, set by `tryAcquire()` when it
     * wins, and reported back by `inspect()` as {@link LockInspection.token}
     * when it observes that same lock instance. Undefined until then - and
     * permanently undefined for a backend whose lock records a real holder
     * identity of its own (the local store), which keeps that backend's
     * behaviour untouched: an undefined token matches nothing.
     */
    readonly ownerToken?: string;
    /**
     * How that path is written in messages, when naming the path alone would
     * mislead. The remote backend prefixes its ssh destination, because
     * `another backupkit holds /srv/backups/www/.backupkit.lock` sent an
     * operator to `rm -rf` a path that exists on the ARCHIVE host and not on
     * the machine reading the message. Defaults to `lockPath`.
     */
    readonly displayPath?: string;
    /** Atomically create the lock directory. True = created (lock won); false = it already exists. */
    tryAcquire(): Promise<boolean>;
    /**
     * Record the holder inside the lock just won, and make sure that it is still
     * ours: throws `lostLock` when it is not. A laptop that fell asleep between
     * winning a lock and marking it woke up in somebody else's, marked that one
     * too, and both were inside.
     */
    writeMeta(): Promise<void>;
    /** Judge whether the existing lock is stale and describe its holder. */
    inspect(): Promise<LockInspection>;
    /**
     * Remove the lock this backend holds. One that somebody else holds by now is
     * left alone: a laptop that slept through a day wakes up in the middle of a
     * run whose lock was rightly taken over, and a release that is sent again
     * because its reply got lost finds the next holder's lock. Deleting either
     * let a third backupkit in next to the second.
     */
    release(): Promise<void>;
    /** Remove the lock directory whoever holds it. Only for a human who asked for exactly that (`unlock --force`). */
    remove(): Promise<void>;
    /**
     * Take over the lock the last `inspect()` judged to be free for the taking.
     * True means this backend now HOLDS a lock that has no meta yet, exactly as
     * after a won `tryAcquire()`. False means somebody else was faster, and
     * nothing of theirs was touched.
     *
     * Looking and then deleting is not enough, however close together: two
     * contenders over one stale lock both looked, the first deleted it and took
     * a fresh lock, and the second deleted THAT one (29 times in 905 tries with
     * three processes on one machine). So the takeover starts with a `mkdir` of
     * one fixed name INSIDE the judged lock, which only one contender can win,
     * and nobody deletes anything before winning it.
     *
     * `mine` says that this host's own records show whose lock it is, and that
     * nobody is behind it any more. Its age proves nothing then, and does not have
     * to: a clock that cannot tell it (`clockIsBehind`) is no reason to refuse.
     */
    takeOver(mine: boolean): Promise<boolean>;
    /**
     * Say again that the holder is alive, so the 24 h TTL counts from now. Must
     * fail - never create anything - when the lock is gone.
     */
    refresh?(): Promise<void>;
}

/**
 * How often a held lock is refreshed. A first upload over a home line easily
 * runs longer than the 24 h TTL, and the lock used to say only when it was
 * TAKEN: from hour 24 on, any other backupkit treated a live run as a dead one,
 * took over its half-written snapshot and could save it while the first rsync
 * was still writing into it. Hourly, so a missed one or a laptop that slept
 * leaves plenty of room.
 */
const LOCK_REFRESH_MS = 60 * 60 * 1000;

/**
 * One lock this process recorded winning and has not confirmed releasing.
 * Persisted so a daemon that was SIGKILLed while holding a lock can still
 * recognise it after a restart - which is the one case in-process memory
 * cannot cover.
 */
interface LockRecord extends StartTime {
    /** The lock as its own backend addresses it, for forensics. */
    lockPath: string;
    /** The acquisition token (`LockBackend.ownerToken`) we recorded winning. */
    marker: string;
    /**
     * Every other time that belongs in this lock (see `LockJournal.add`). A
     * record of version 2.5.0 has none, and says nothing about them.
     */
    others?: string[];
    /** Pid that won it. */
    pid: number;
    /** Host that won it - a record from any OTHER host is never actionable here. */
    hostname: string;
    /** ISO timestamp of acquisition. */
    acquiredAt: string;
    /**
     * When the holder was DONE and began to release the lock (ISO time); a
     * confirmed release deletes the record. Its process may live on for weeks (a
     * daemon), and "that pid is alive" must not keep every other backupkit on
     * this machine out for that long.
     */
    orphanedAt?: string;
    /**
     * Set when the record is only about the delete of an `unlock --force` on this
     * host, sent at `orphanedAt`, and the lock was somebody else's. That a person
     * wanted it gone does not say that its backup is over: with the connection
     * lost, five minutes later the next run here took the lock of a live one.
     */
    forced?: true;
}

/**
 * How long a lock that this host gave up on, or whose release was never
 * confirmed, keeps even this host out. The kernel goes on sending what a killed
 * ssh left behind for about 100 s. A delete takes whatever lock is there by then,
 * and a marker makes a lock look like ours that somebody else has just made. That
 * one needs up to three minutes more (`NEXT_STEP_MS`) to put its own next to it.
 */
const LATE_COMMAND_MS = 5 * 60_000;

/**
 * How long ago a lock must first have been seen WITHOUT its marker before it is
 * worth a closer look.
 *
 * The one lock nothing else can clear is a remote one whose `mkdir` reached the
 * server while the reply did not reach us (a dropped link, the 60 s ssh
 * timeout): nobody knows the lock was won, nobody writes its marker, and with no
 * marker it has no TTL. One such timeout blocked a target for 25 days.
 *
 * It proves nothing by itself, because nobody watched in between: a lock seen
 * yesterday was cleared and used since, and the one seen now is a second old (a
 * daily target took over a live lock like that). The proof is
 * {@link staysUnmarked}; this only keeps every skipped run from spending five
 * minutes on it. So one earlier sighting is enough: asking for five of them
 * cost a daily cron job five backups.
 */
const MARKERLESS_ABANDONED_MS = 15 * 60_000;

/**
 * How long {@link staysUnmarked} watches: longer than a live holder can take to
 * write its marker, which is three 60 s attempts plus backoff, about 250 s at
 * the very worst with the `mkdir` itself.
 */
const UNMARKED_WATCH_MS = 5 * 60_000;

/** Time between two looks of {@link staysUnmarked}; also how long it can hold up a stop. */
const UNMARKED_LOOK_MS = 10_000;

/**
 * How long one look of {@link staysUnmarked} may take. A server can need most of
 * a minute for every command, or lose the first try, and is watched all the same.
 * What happens during a look is not seen, so by the end this can be another lock
 * without a marker: whoever marks that one then looks whose it is (`writeMeta`).
 */
const LONGEST_LOOK_MS = 2 * 60_000;

/** The first sighting of a lock without its marker. Persisted, so that daily one-shot runs know of it too. */
interface MarkerlessRecord {
    /** ISO time of that sighting. */
    since: string;
    /** The unfinished takeover it was of (`LockInspection.claim`), if any. */
    claim?: string;
}

/** What this host knows about the holder of a lock that one of its own processes took (see `LockJournal.holder`). */
interface KnownHolder {
    /** Whether nobody is behind the lock any more, so that this host may retake it. */
    gone: boolean;
    /** Pid of the process that holds it, or null when that one said it was done. */
    pid: number | null;
    /**
     * The holder, for a person. When it said it was done: from when on this host
     * retakes the lock. Only meaningful while it is not `gone`.
     */
    detail: string;
    /** Whether this is no holder at all, but the delete of an `unlock --force` that can still arrive (`LockRecord.forced`). */
    forced: boolean;
}

/** True when `value` has the shape of a {@link LockRecord} read back from disk. */
function isLockRecord(value: unknown): value is LockRecord {
    const r = value as LockRecord;
    return (
        typeof value === "object" &&
        value !== null &&
        typeof r.lockPath === "string" &&
        typeof r.marker === "string" &&
        typeof r.pid === "number" &&
        (r.others === undefined || Array.isArray(r.others)) &&
        (r.pidStartTime === null || typeof r.pidStartTime === "string") &&
        typeof r.hostname === "string" &&
        typeof r.acquiredAt === "string"
    );
}

/**
 * Whether two records are of one and the same hold of a lock. The marker is not
 * enough: it counts whole seconds, and `unlock` and a daemon of one machine can
 * both take the lock within one.
 */
function sameHold(a: LockRecord | null, b: LockRecord | undefined): boolean {
    return a !== null && a.marker === b?.marker && a.pid === b.pid;
}

/**
 * Those of the `times` a lock shows that `record` accounts for. A record without
 * a list of them knows the first one only, and that one has to do for all.
 */
function accountedFor(record: LockRecord, times: readonly string[]): readonly string[] {
    const { marker, others } = record;
    if (others === undefined) {
        return times[0] === marker ? times : [];
    }
    return times.filter((time) => time === marker || others.includes(time));
}

/**
 * What this process did to each lock - the client-side half of the lock's
 * identity, and the whole of `backupkit`'s answer to "is this MY leaked lock?".
 *
 * The observation it rests on: `inspect()` already reads values that uniquely
 * identify ONE acquisition, and used to throw them away. Only the process that
 * WON the `mkdir` writes its token, so "every time I now see is one I know, and I
 * never confirmed releasing it" is a proof that the lock is mine and orphaned -
 * and it can be retaken at once instead of waiting out the 24 h TTL. EVERY one:
 * a command can arrive long after we gave up on it, so our token also turns up in
 * the lock that somebody else has taken since.
 *
 * Why the identity lives HERE and not on the archive server: a lock's holder is
 * a process, and a process can only be probed from the machine it runs on. The
 * remote command surface cannot record a pid, and if it could, every push
 * client able to write in the lock directory could FORGE one - turning
 * self-recognition into an attacker-controlled input to a decision whose wrong
 * answer is "two pipelines over one archive root". A record in this process's
 * memory (and its own 0700 state dir) cannot be written by anybody else. This
 * is the same asymmetry `LocalLockBackend.inspect` already respects from the
 * other side when it refuses to pid-probe a holder on another host.
 *
 * A lock is recorded when it is won, and `orphanedAt` is added only by `leave`,
 * which by construction runs outside the critical section. So no code path can
 * give a lock away while its scope is still running: its record names a live
 * process, this one.
 *
 * Persistence failures are deliberately swallowed: a journal that cannot write
 * its state dir degrades to memory-only, which is strictly the behaviour that
 * existed before it. A journal that cannot READ fails CLOSED (no reclaim).
 */
export class LockJournal {
    /** Locks this process holds or has orphaned, keyed by the lock's display path (the memory half of `<hash>.json`). */
    private readonly records = new Map<string, LockRecord>();

    /** First markerless sightings, keyed like `records` (the memory half of `<hash>.markerless`). */
    private readonly markerless = new Map<string, MarkerlessRecord>();

    /** Directory for the persisted records, or null for a memory-only journal. */
    private readonly dir: string | null;

    /** Construct a journal; pass a directory to survive a restart. */
    constructor(dir: string | null = null) {
        this.dir = dir;
    }

    /** Path of one lock's record file: the key hashed, because it carries `user@host:/path`. */
    private fileFor(key: string): string | null {
        return this.dir === null ? null : join(this.dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
    }

    /**
     * Record winning `key` with `marker`, or a lock that shows `others` as well
     * and that `unlock --force` is about to delete: `forced` when it is not one
     * of this host's own. A backend with no token (the local store, whose lock
     * carries a real holder identity already) is not journalled at all.
     */
    async held(key: string, marker: string | undefined, others: readonly string[] = [], forced = false): Promise<void> {
        if (marker === undefined) {
            return;
        }
        const record: LockRecord = {
            lockPath: key,
            marker,
            others: [...others],
            pid: process.pid,
            ...(this.dir === null ? { pidStartTime: null } : await startTime(process.pid)),
            hostname: hostname(),
            acquiredAt: new Date().toISOString(),
            ...(forced ? { forced } : {}),
        };
        this.records.set(key, record);
        await this.write(key, record);
    }

    /**
     * Note further times in the lock we hold with `marker`: the ones we write
     * every hour, BEFORE they are sent, because the answer can get lost; and
     * those that a run which is long over has left in it with a late command.
     */
    async add(key: string, marker: string, times: readonly string[]): Promise<void> {
        const own = this.records.get(key);
        if (own?.marker !== marker) {
            return;
        }
        const known = accountedFor(own, times);
        if (known.length < times.length) {
            own.others = [...(own.others ?? []), ...times.filter((time) => !known.includes(time))];
            await this.update(key, own);
        }
    }

    /** Whether every one of `times` belongs in the lock we hold with `marker`. */
    knows(key: string, marker: string, times: readonly string[]): boolean {
        const own = this.records.get(key);
        return own?.marker === marker && accountedFor(own, times).length === times.length;
    }

    /** Persist a record that changed, unless another process of this host has recorded its own lock since. */
    private async update(key: string, own: LockRecord): Promise<void> {
        if (sameHold(await this.read(key), own)) {
            await this.write(key, own);
        }
    }

    /** Persist one record, best effort (see the class doc on persistence failures). */
    private async write(key: string, record: LockRecord): Promise<void> {
        const file = this.fileFor(key);
        if (file === null) {
            return;
        }
        await mkdir(this.dir as string, { recursive: true, mode: 0o700 }).catch(() => undefined);
        // tmp + rename, so a crash mid-write can never leave a half-record that
        // reads as somebody's lock.
        await writeFile(`${file}.tmp`, JSON.stringify(record, null, 4) + "\n", { mode: 0o600 })
            .then(() => rename(`${file}.tmp`, file))
            .catch(() => undefined);
    }

    /**
     * The lock we took with `marker` is not ours any more, released or lost:
     * forget it. The record stays when somebody else on this host has recorded
     * another lock in it since: another process in the file, or another run of
     * this one in memory. One `Backupkit` has one journal, and the end of its
     * `run` said of the lock its `prune` had just taken that nobody is in it.
     */
    async released(key: string, marker: string | undefined): Promise<void> {
        const own = this.records.get(key);
        if (own === undefined || own.marker !== marker) {
            return;
        }
        this.records.delete(key);
        const file = this.fileFor(key);
        if (file !== null && sameHold(await this.read(key), own)) {
            await rm(file, { force: true }).catch(() => undefined);
        }
    }

    /**
     * Nobody is inside the lock we took with `marker` any more, and its release
     * begins now. Until that is confirmed (`released`) the lock may still be out
     * there, and it is ours.
     */
    async orphaned(key: string, marker: string | undefined, now: Date): Promise<void> {
        const own = this.records.get(key);
        if (own === undefined || own.marker !== marker) {
            return;
        }
        own.orphanedAt = now.toISOString();
        await this.update(key, own);
    }

    /**
     * What this host knows about the holder of the lock that shows the time
     * `observed` and those in `others`, or null when it cannot tell. A holder that
     * said it was done, or whose process is gone, left the lock behind for us to
     * retake. One that still runs keeps it whatever the 24 h TTL says: stealing
     * from a process that is still copying corrupts the snapshot it is writing.
     *
     * By the times it shows, wherever the record is: a daemon that once failed to
     * release a lock remembers that one, and must still see that another process
     * of this host has taken the lock since. It went by its memory alone, took the
     * lock from the live process, and stayed out for a day when that one was dead.
     *
     * And by ALL of them: one that no record accounts for is another holder's. The
     * first one alone decided once. It was ours, arrived a minute late in the lock
     * of a live backup, sorted before that one's own, and the lock was taken away.
     *
     * Nothing is known about a lock without a marker (null), although this
     * process may well have made it: the release whose reply was lost can have
     * worked, and then this is the next holder's lock, a moment before its
     * marker. Nor about one that could not be read (`undefined`, invariant 35).
     * And a record of another host counts as none: a shared state dir must not
     * let this host probe another host's process table - the exact inversion
     * `LocalLockBackend.inspect` refuses for a foreign holder. Nor does one of
     * another container that shares our name count (`isElsewhere`), unless its
     * run said itself that it was done, which takes no look at a pid. Not so for
     * what this very process remembers: a laptop can get another name together
     * with the network change that made the release fail.
     */
    async holder(
        key: string,
        observed: string | null | undefined,
        now: Date,
        others: readonly string[] = [],
    ): Promise<KnownHolder | null> {
        if (typeof observed !== "string") {
            return null;
        }
        const records = [];
        const own = this.records.get(key);
        if (own !== undefined) {
            records.push(own);
        }
        const filed = await this.read(key);
        if (
            filed !== null &&
            !sameHold(filed, own) &&
            filed.hostname === hostname() &&
            (filed.orphanedAt !== undefined || !(await isElsewhere(filed)))
        ) {
            records.push(filed);
        }
        let unknown: readonly string[] = [observed, ...others];
        const holders: KnownHolder[] = [];
        for (const record of records) {
            const known = accountedFor(record, [observed, ...others]);
            const holder = known.length > 0 ? await this.judge(key, record, now) : null;
            if (holder !== null) {
                unknown = unknown.filter((time) => !known.includes(time));
                holders.push(holder);
            }
        }
        const running = holders.find(({ gone, pid }) => !gone && pid !== null);
        if (running !== undefined || unknown.length > 0) {
            return running ?? null;
        }
        const resting = holders.filter(({ gone }) => !gone);
        return resting.find(({ forced }) => forced) ?? resting[0] ?? holders[0];
    }

    /**
     * What one record says about whoever took that lock. Null for one of an
     * `unlock --force` whose delete can not arrive any more: the lock is still
     * there, and whose it is was never known.
     */
    private async judge(key: string, record: LockRecord, now: Date): Promise<KnownHolder | null> {
        const forced = record.forced === true;
        if (record.orphanedAt !== undefined) {
            if (now.getTime() < Date.parse(record.orphanedAt)) {
                // The clock was set back, so nobody knows how long ago that was: count from now.
                record.orphanedAt = now.toISOString();
                await this.update(key, record);
            }
            const free = Date.parse(record.orphanedAt) + LATE_COMMAND_MS;
            // Negated, so that a time nobody can read does not keep us out for ever.
            const gone = !(now.getTime() < free);
            return gone && forced ? null : { gone, pid: null, detail: gone ? "" : formatUtc(new Date(free)), forced };
        }
        const alive = isPidAlive(record.pid);
        // `ps` did not say when that process started, and any program can have its
        // pid by now: "still running" kept a push out for good after a restart of
        // the machine. The 24 h TTL decides, and the refreshes of a live run
        // keep that away. What this process remembers itself is no guess.
        if (alive && !record.pidStartTime && this.records.get(key) !== record) {
            return null;
        }
        const gone = !alive || (await isPidRecycled(record.pid, record));
        return gone && forced ? null : { gone, pid: record.pid, detail: `pid ${record.pid} on this machine, still running`, forced: false };
    }

    /**
     * Note what an inspection saw, and answer whether the lock was already
     * without its marker a while ago, so that it is worth watching - see
     * {@link MARKERLESS_ABANDONED_MS}. An UNREADABLE lock (`undefined`) is no
     * evidence in either direction: it neither counts nor resets (invariant 35).
     * A `claim` is a different holder than the one seen before it, so its time
     * starts when it is first seen.
     */
    async abandoned(key: string, observed: string | null | undefined, now: Date, claim?: string): Promise<boolean> {
        if (observed === undefined) {
            return false;
        }
        if (observed !== null) {
            await this.forgetMarkerless(key);
            return false;
        }
        const file = this.markerlessFileFor(key);
        const first = this.markerless.get(key) ?? (await this.readMarkerless(file));
        const lasted = now.getTime() - Date.parse(first?.since ?? "");
        // A first sighting dated in the future (the clock moved back) proves
        // nothing about how long this has lasted: start over.
        if (lasted >= 0 && first?.claim === claim) {
            return lasted >= MARKERLESS_ABANDONED_MS;
        }
        const record: MarkerlessRecord = { since: now.toISOString(), claim };
        this.markerless.set(key, record);
        if (file !== null) {
            await mkdir(this.dir as string, { recursive: true, mode: 0o700 }).catch(() => undefined);
            await writeFile(`${file}.tmp`, JSON.stringify(record) + "\n", { mode: 0o600 })
                .then(() => rename(`${file}.tmp`, file))
                .catch(() => undefined);
        }
        return false;
    }

    /**
     * A lock may be there without its marker, because the answer to the command
     * that makes it got lost. Only a first sighting, never a new one: on a link
     * that loses one answer in ten, each loss started the time of a lock with a
     * `claim` again, and it stayed for days with nobody in it.
     */
    async suspected(key: string, now: Date): Promise<void> {
        if (!this.markerless.has(key) && (await this.readMarkerless(this.markerlessFileFor(key))) === null) {
            await this.abandoned(key, null, now);
        }
    }

    /** Read one persisted first sighting; anything unreadable or malformed reads as "none". */
    private async readMarkerless(file: string | null): Promise<MarkerlessRecord | null> {
        if (file === null) {
            return null;
        }
        try {
            const parsed = JSON.parse(await readFile(file, "utf8")) as MarkerlessRecord;
            return typeof parsed?.since === "string" ? parsed : null;
        } catch {
            return null;
        }
    }

    /** That lock has a marker or is gone, so the next one starts from its own first sighting. */
    async forgetMarkerless(key: string): Promise<void> {
        this.markerless.delete(key);
        const file = this.markerlessFileFor(key);
        if (file !== null) {
            await rm(file, { force: true }).catch(() => undefined);
        }
    }

    /** Path of one lock's persisted first sighting, next to its record file. */
    private markerlessFileFor(key: string): string | null {
        return this.fileFor(key)?.replace(/json$/, "markerless") ?? null;
    }

    /** Read one persisted record; anything unreadable or malformed reads as "no record". */
    private async read(key: string): Promise<LockRecord | null> {
        const file = this.fileFor(key);
        if (file === null) {
            return null;
        }
        try {
            const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
            return isLockRecord(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
}

/**
 * The journal every store in THIS process shares by default.
 *
 * Process-global on purpose: the live-holder guard above is only sound if every
 * scope over one lock path consults ONE map, and a per-`Backupkit`-instance
 * journal would be a strictly weaker scope. A caller that wants persistence
 * injects its own via `SnapshotStoreDeps.lockJournal`; tests inject a fresh one
 * and get full isolation with no filesystem at all.
 */
export const processLocks: LockJournal = new LockJournal();

/** What an attempt to take the lock ends with when somebody else got it in the meantime. */
export function lostLock(where: string): LockHeldError {
    return new LockHeldError(`another backupkit took over the lock ${where} at the same moment`, { pid: null, hostname: null });
}

/** A look at a held lock, with what this host knows about its holder. */
interface Judgement {
    /** The backend's own judgement, overruled when this host knows that the holder is not gone. */
    inspection: LockInspection;
    /** Whether this host's own run left the lock behind. */
    mine: boolean;
    /** Whether only an `unlock --force` of this host, whose delete can still arrive, keeps it out (see `LockRecord.forced`). */
    forced: boolean;
    /** Whether its holder is gone. The lock may be taken then, unless somebody else is doing that already (`LockInspection.claim`). */
    gone: boolean;
}

/**
 * Look at the lock and judge whether its holder is gone. By the time it is AFTER
 * the look: a laptop fell asleep during one, and what another process of it had
 * let go of a moment ago then seemed to be free for as long as it had slept.
 */
async function inspectLock(backend: LockBackend, journal: LockJournal, where: string, now: () => Date): Promise<Judgement> {
    const inspection = await backend.inspect();
    const known = await journal.holder(where, inspection.token, now(), inspection.others);
    if (known?.gone === false) {
        const { pid, detail, forced } = known;
        return { inspection: { ...inspection, stale: false, pid, detail }, mine: pid === null && !forced, forced, gone: false };
    }
    return { inspection, mine: known !== null, forced: false, gone: inspection.stale || known !== null };
}

/**
 * What an attempt ends with on a lock that this host let go of a moment ago,
 * without a word from the server (`LATE_COMMAND_MS`). Nobody is running, and
 * whoever is told to use `--force` gets a new lock that the old delete can still
 * take away. `from` is when the wait is over. After an `unlock --force` (`forced`)
 * nobody knows whether a backup is running, so it must not say that none is.
 */
function notConfirmed(where: string, from: string, forced: boolean): LockHeldError {
    return new LockHeldError(
        forced
            ? `the server did not confirm that \`unlock --force\` deleted the lock ${where}, and that delete can still arrive. ` +
              `This machine leaves the lock alone until ${from}. One that is still there after that counts as the lock of a running backup`
            : `no backup is running, but the server did not confirm that the lock ${where} of the last one is gone. ` +
              // Another process on this machine can be in the middle of it.
              `If that one has only just ended, try again in a moment. Otherwise there is nothing to do: the next run from ${from} on takes it back by itself, ${formatDuration(LATE_COMMAND_MS)} after the last try to delete it`,
        { pid: null, hostname: null },
    );
}

/** The file in a lock that a backupkit on the machine of the archive took (`LocalLockBackend`). One that a push took has names of times in it. */
export const LOCAL_META = "meta";

/** The first marker name that is a claim on a lock and not a time (see `RemoteLockBackend.takeOver`). */
export const CLAIM_FLOOR = "9000-01-01T000000Z";

/** The entries of a lock that say when a push took it or last used it, without the claims on it. */
export function timesOf(markers: readonly string[]): string[] {
    return markers.filter((name) => name < CLAIM_FLOOR && parseSnapshotName(name) !== null);
}

/**
 * Asked about a lock that is past its TTL: why this machine cannot tell, or null
 * when it can. A machine that starts with a clock days behind (one without a
 * battery for it, before NTP) finds every live lock out of date. The archive
 * shows that: its snapshots are dated in the future as well. `names` are the
 * entries of the archive root. `target` is the one that it is the archive of:
 * `unlock --force` without a name clears the lock of every target, also of the one
 * that is being backed up right now.
 */
export function clockIsBehind(names: readonly string[], now: Date, target: string): string | null {
    const newest = splitFutureSnapshots(names, now).future.sort().at(-1);
    // Without the time of now: the daemon says the same thing twice only when it changes.
    return newest === undefined
        ? null
        : `this machine's clock is behind the newest snapshot there, ${newest}, so it cannot tell how old the lock is. ` +
              `Check the clock; only if it is right, clear the lock with \`backupkit unlock ${target} --force\``;
}

/**
 * Whether the lock just inspected keeps having no marker for as long as a live
 * holder could need to write one, looking all the time. `claim` is the
 * unfinished takeover it showed (`LockInspection.claim`), if any. Null when it
 * never changed, but nobody looked for long enough to know.
 *
 * All locks without a marker look the same. In a minute without a look (a
 * machine that slept, a look that got no answer twice) another host can clear this
 * one, use it and make the next, so then the time starts over. The time a look
 * itself takes is no such gap: on a server that needs 20 seconds for a command
 * every look was one, and the lock stayed for ever.
 *
 * It ends after three times the five minutes at most. By the clock, because no
 * other target is backed up meanwhile, and 90 looks took 84 minutes there.
 */
async function staysUnmarked(backend: LockBackend, claim: string | undefined, now: () => Date): Promise<boolean | null> {
    let last = now().getTime();
    let since = last;
    for (let total = 0; total < 3 * UNMARKED_WATCH_MS; ) {
        await new Promise((resolve) => setTimeout(resolve, UNMARKED_LOOK_MS));
        const asked = now().getTime();
        const seen = await backend.inspect();
        // A lock that is gone reads as stale.
        if (seen.claim !== claim || (claim === undefined && (seen.token !== null || seen.stale))) {
            return false;
        }
        const at = now().getTime();
        if (Math.abs(asked - last) > 3 * UNMARKED_LOOK_MS || Math.abs(at - asked) > LONGEST_LOOK_MS) {
            since = at;
        } else if (asked - since >= UNMARKED_WATCH_MS) {
            // Counted to when it was asked: the server can have looked at once, and the answer come late.
            return true;
        }
        total += Math.max(Math.abs(at - last), UNMARKED_LOOK_MS);
        last = at;
    }
    return null;
}

/**
 * Record and mark a lock just won. Recorded BEFORE the marker, because that
 * round trip can be lost: a lock we won and could not mark is still a lock we
 * won, and this record is what lets us say so.
 *
 * One we have to stay out of stays on record too. It may be ours with nobody in
 * it, when this machine slept half way; and in somebody else's the record proves
 * nothing, because their time is in it as well.
 */
async function mark(backend: LockBackend, journal: LockJournal, where: string, now: () => Date): Promise<void> {
    await journal.held(where, backend.ownerToken);
    await journal.forgetMarkerless(where);
    try {
        await backend.writeMeta();
    } catch (error) {
        if (error instanceof LockHeldError) {
            await journal.orphaned(where, backend.ownerToken, now());
            await journal.abandoned(where, null, now());
        }
        throw error;
    }
}

/**
 * Release a lock whose critical section is over, and forget it. What cannot be
 * released stays on record as left behind, and so does the lock of a process
 * that is killed in here. The time of that is taken again after a failure: the
 * delete can have been sent long after the release began.
 */
async function leave(backend: LockBackend, journal: LockJournal, where: string, now: () => Date): Promise<void> {
    await journal.orphaned(where, backend.ownerToken, now());
    try {
        await backend.release();
    } catch (error) {
        await journal.orphaned(where, backend.ownerToken, now());
        throw error;
    }
    await journal.released(where, backend.ownerToken);
}

/** Whether whoever made the lock that was looked at, or is taking it over, may be about to say so. */
function isUnmarked({ token, claim }: LockInspection, gone: boolean): boolean {
    return token === null || (gone && claim !== undefined);
}

/** Note a lock that may be there without its marker, because the answer to the command that makes it got lost. */
function noting(journal: LockJournal, where: string, now: () => Date): (error: unknown) => Promise<never> {
    return async (error) => {
        await journal.suspected(where, now());
        throw error;
    };
}

/**
 * Acquire the lock: mkdir, on EEXIST inspect; a lock whose holder is gone (or
 * one abandoned before it was marked - see `LockJournal.abandoned`) is taken
 * over with one warn; a live lock, or losing the takeover, throws
 * `LockHeldError` with the recorded holder identity. After a failure to write the
 * meta the fresh lock is rolled back, or left on record for a later run.
 *
 * Two contenders inside at once is silent damage: B's `claimPartial` renamed A's
 * in-flight `<snapA>.partial` away, A kept writing into a recreated one holding
 * only the rest, saved that truncated tree and reported success. So a contender
 * never deletes a lock on the strength of having LOOKED at it: see
 * {@link LockBackend.takeOver}.
 */
async function acquire(backend: LockBackend, log: Logger, journal: LockJournal, now: () => Date): Promise<void> {
    const where = backend.displayPath ?? backend.lockPath;
    const noted = noting(journal, where, now);
    for (let attempt = 1; !(await backend.tryAcquire().catch(noted)); attempt += 1) {
        const { inspection, mine, forced, gone } = await inspectLock(backend, journal, where, now);
        if (inspection.absent !== undefined) {
            // Released between the `mkdir` and the look, or never creatable:
            // trying again tells the two apart. Three times, because another
            // contender takes a stale lock over in two steps and can be done
            // with its run by the second look.
            if (attempt < 3) {
                continue;
            }
            throw inspection.absent;
        }
        const { claim } = inspection;
        const unmarked = isUnmarked(inspection, gone);
        const sighted = () => journal.abandoned(where, unmarked ? null : inspection.token, now(), claim);
        let abandoned = await sighted();
        if (abandoned) {
            log.info(`nobody seems to hold the lock ${where} - watching it for ${formatDuration(UNMARKED_WATCH_MS)} before taking it over`);
            const stayed = await staysUnmarked(backend, claim, now);
            abandoned = stayed === true;
            if (!abandoned) {
                await journal.forgetMarkerless(where);
            }
            if (stayed === null) {
                // Seen from now on, or the run that comes 15 minutes later is told the same again.
                await sighted();
            }
        }
        if (unmarked ? !abandoned : !gone) {
            if ((mine || forced) && !gone) {
                throw notConfirmed(where, inspection.detail, forced);
            }
            const suffix = inspection.detail === "" ? "" : ` (${inspection.detail})`;
            throw new LockHeldError(`another backupkit holds ${where}${suffix}`, {
                pid: inspection.pid,
                hostname: inspection.hostname,
            });
        }
        if (!(await backend.takeOver(mine).catch(noted))) {
            // Another contender was faster, so what sits there now is a LIVE
            // lock. Losing is a skip - the scheduler treats `lock-held` as "try
            // again next tick".
            throw new LockHeldError(
                `another backupkit took over the stale lock ${where} while it was being inspected`,
                { pid: null, hostname: null },
            );
        }
        log.warn(
            abandoned
                ? `removed an abandoned lock at ${where} - whoever was taking it never finished, so no backup is running behind it`
                : mine
                  ? `reclaimed this backupkit's own lock at ${where} - the run that held it could not release it`
                  : `removed the stale lock at ${where}`,
            abandoned ? {} : { detail: inspection.detail },
        );
        break;
    }
    try {
        await mark(backend, journal, where, now);
    } catch (error) {
        // A lock that cannot be rolled back stays recorded as ours, or as one
        // without its marker, so that a later run can clear it. Not a lock that
        // somebody else holds by now.
        if (!(error instanceof LockHeldError)) {
            await leave(backend, journal, where, now).catch(() => journal.abandoned(where, null, now()));
        }
        throw error;
    }
}

/** What `forceUnlock` did to the lock. */
export type UnlockOutcome =
    /** Nothing was holding the lock. */
    | { status: "none" }
    /** A lock was there and is gone now; `detail` describes what it was. */
    | { status: "removed"; detail: string }
    /** A LIVE lock was there and was left alone (no `force`); `detail` describes its holder. */
    | { status: "held"; detail: string };

/**
 * Clear the lock by hand - the operator escape hatch behind `backupkit unlock`.
 *
 * A leaked lock is not hypothetical: a remote lock has no pid to probe, so one
 * left by a run on another machine blocks the target until the 24 h TTL expires.
 * Without this verb the only cure was an ssh session and an
 * `rm -rf` typed against a live archive root - by hand, as root, next to real
 * snapshots. This does the same thing with the store's own primitives, and
 * refuses by default in exactly the case a human cannot check for himself.
 *
 * Existence is probed by ACQUIRING, not by reading: `tryAcquire` is the only
 * primitive both backends can answer honestly (the jail's `find` cannot tell
 * "no lock" from "unreadable lock", and guessing wrong there means deleting a
 * live holder's lock). Winning it proves nothing held it - and holding it for
 * the removal is exactly right, since no contender can slip in between. The
 * meta is written first for the same reason `acquire` writes it: it is what
 * proves the lock ours to whoever looks after a crash in this window.
 *
 * A live lock is left alone unless `force`, because "held" here means a real
 * pipeline may be writing into this archive root right now, and two pipelines
 * over one root is the single thing the lock exists to prevent. One whose holder
 * is gone is removed without ceremony - that is what an ordinary `acquire` would
 * do, and it asks the same question (`inspectLock`).
 */
export async function forceUnlock(
    backend: LockBackend,
    force: boolean,
    journal: LockJournal = processLocks,
    now: () => Date = () => new Date(),
): Promise<UnlockOutcome> {
    const where = backend.displayPath ?? backend.lockPath;
    const noted = noting(journal, where, now);
    // Remove a lock THIS call now holds. If that fails, `unlock` has made the
    // situation worse than it found it - so say exactly that, rather than
    // reporting a bare remote failure the operator would read as "nothing
    // happened".
    const removeOwn = async (before: string): Promise<void> => {
        try {
            await mark(backend, journal, where, now);
            await leave(backend, journal, where, now);
        } catch (error) {
            if (error instanceof LockHeldError) {
                throw error;
            }
            await journal.abandoned(where, null, now());
            throw new SnapshotStoreError(
                `${before} ${where}, but probing it left a NEW lock that could not be removed: ` +
                    `${describeError(error)}. A later run takes that one back by itself`,
            );
        }
    };
    if (await backend.tryAcquire().catch(noted)) {
        await removeOwn("nothing was holding");
        return { status: "none" };
    }
    const { inspection, mine, forced, gone } = await inspectLock(backend, journal, where, now);
    if (inspection.absent !== undefined) {
        return { status: "none" };
    }
    if (!force && (mine || forced) && !gone) {
        throw notConfirmed(where, inspection.detail, forced);
    }
    if (!force && (!gone || inspection.claim !== undefined)) {
        // The answer names the time from which on a run clears a lock like this one.
        await journal.abandoned(where, isUnmarked(inspection, gone) ? null : inspection.token, now(), inspection.claim);
        return { status: "held", detail: inspection.detail };
    }
    // Without `force` this may only remove the lock it judged: a run that took
    // the stale one over a moment ago is alive.
    if (!force) {
        if (!(await backend.takeOver(mine).catch(noted))) {
            return { status: "held", detail: "another backupkit took it over just now" };
        }
        await removeOwn("a stale lock was cleared at");
        return { status: "removed", detail: inspection.detail };
    }
    // This delete can stay without an answer and arrive later, like that of any
    // release: on record it keeps this host out for as long. A process of this
    // host that is still inside keeps the record it has. That the lock is OURS is
    // on record only when it was before: see `LockRecord.forced`.
    const marker = inspection.pid === null ? (inspection.token ?? undefined) : undefined;
    await journal.held(where, marker, inspection.others, !mine);
    await journal.orphaned(where, marker, now());
    try {
        await backend.remove();
    } catch (error) {
        await journal.orphaned(where, marker, now());
        throw error;
    }
    await journal.released(where, marker);
    await journal.forgetMarkerless(where);
    const early = `${forced ? "an earlier delete" : "it was of a run that is over, whose own delete"} can still arrive until ${inspection.detail}: start the next run after that`;
    return { status: "removed", detail: (mine || forced) && !gone ? early : inspection.detail };
}

/**
 * Run `fn` under the destination-root lock: acquire (throwing `LockHeldError`
 * on live contention without running `fn`), then release in `finally` on every
 * path - success, throw, or abort.
 *
 * A release failure is logged at error level and NEVER rethrown. It used to be
 * rethrown after a successful `fn`, on the reasoning that the next run would
 * otherwise hit the stale/TTL path - which turned a promoted snapshot with
 * completed retention into a `failed` report that fed the backoff, for a
 * backup that had in fact succeeded. Two things changed that: the release is
 * now recorded (in the {@link LockJournal}, and for a local lock in its meta), so
 * the next run of this process retakes the lock instead of waiting out the TTL,
 * and the release itself runs detached from the shutdown signal, so the common
 * cause of the failure is gone. What is left is an honest error line about a lock, not a lie about a
 * backup.
 */
export async function withLockScope<T>(
    backend: LockBackend,
    log: Logger,
    fn: () => Promise<T>,
    journal: LockJournal = processLocks,
    now: () => Date = () => new Date(),
): Promise<T> {
    const where = backend.displayPath ?? backend.lockPath;
    await acquire(backend, log, journal, now);
    // Awaited before the release, so a refresh can never land after it. A lost
    // one is no news: the next is an hour away and the TTL is a day.
    let refreshing: Promise<void> = Promise.resolve();
    const refresh = setInterval(() => {
        refreshing = Promise.resolve(backend.refresh?.()).catch((error: unknown) =>
            log.debug(`could not refresh the lock ${where}`, { error: describeError(error) }),
        );
    }, LOCK_REFRESH_MS);
    refresh.unref();
    try {
        return await fn();
    } finally {
        clearInterval(refresh);
        await refreshing;
        // A warning: nothing is lost and nobody has to act. A later run retakes
        // the lock. The record of a remote one is for every process of this host; a
        // local one names this process, so every other leaves it alone meanwhile.
        const retaken =
            backend.ownerToken === undefined
                ? "the next run of this process retakes it, and any run does once this process has ended"
                : `the next run after ${formatDuration(LATE_COMMAND_MS)} from now retakes it`;
        await leave(backend, journal, where, now).catch((error: unknown) =>
            log.warn(`could not release the lock ${where} - ${retaken}`, { error: describeError(error) }),
        );
    }
}

/** When a process started, as it is recorded next to its pid, and where that pid is one. */
export interface StartTime {
    /**
     * The form versions up to 2.5.0 record and compare: on macOS `ps`'s time in
     * the zone the machine is in at that moment. It has to stay like that. When
     * it was UTC, a 2.5.0 still running beside the new version took the new one's
     * live lock for a dead one, and damaged the snapshot it was writing.
     */
    pidStartTime: string | null;
    /** The same moment in UTC, which a laptop that changes time zone does not move. Absent on Linux and in older records. */
    pidStartTimeUtc?: string | null;
    /**
     * The pid namespace of the process that wrote the record. Every container
     * counts its pids for itself, and two of one compose file can have the same
     * hostname: the pid of one looked dead in the other, which then took its live
     * lock. Linux only; absent elsewhere, when it cannot be read, and in records of
     * version 2.5.0, which are judged by their hostname alone.
     */
    pidNamespace?: string;
}

/** The pid namespace of this process, or undefined where there is none or it cannot be read. */
async function pidNamespace(): Promise<string | undefined> {
    try {
        return await readlink("/proc/self/ns/pid");
    } catch {
        return undefined;
    }
}

/**
 * Whether the pid in a record is one of another container's processes, so that
 * looking it up here says nothing. One that names a namespace while we cannot
 * read ours counts as such: unknown is not the same.
 */
export async function isElsewhere(recorded: StartTime): Promise<boolean> {
    return recorded.pidNamespace !== undefined && recorded.pidNamespace !== (await pidNamespace());
}

/**
 * The OS-reported start time of a local pid, used to detect a recycled pid:
 * Linux reads field 22 of `/proc/<pid>/stat` (parsed after the last ")" so a
 * hostile comm name cannot shift fields); everywhere else it is `ps -p <pid> -o
 * lstart=`. Null when undeterminable. With the namespace that the pid is one of.
 */
export async function startTime(pid: number): Promise<StartTime> {
    if (process.platform === "linux") {
        try {
            const stat = await readFile(`/proc/${pid}/stat`, "utf8");
            const close = stat.lastIndexOf(")");
            const fields = stat
                .slice(close + 1)
                .trim()
                .split(/\s+/);
            // Field 1 is the pid and field 2 the comm; fields[0] is field 3, so field 22 is fields[19].
            return { pidStartTime: fields[19] ?? null, pidNamespace: await pidNamespace() };
        } catch {
            return { pidStartTime: null, pidNamespace: await pidNamespace() };
        }
    }
    const [pidStartTime, pidStartTimeUtc] = await Promise.all([
        psStartTime(pid, minimalEnv()),
        psStartTime(pid, { ...minimalEnv(), TZ: "UTC" }),
    ]);
    return { pidStartTime, pidStartTimeUtc };
}

/** `ps`'s start time of a pid, in the time zone `env` asks for, or null. */
async function psStartTime(pid: number, env: Record<string, string>): Promise<string | null> {
    try {
        const result = await exec("ps", ["-p", String(pid), "-o", "lstart="], { timeoutMs: 5000, env });
        const out = result.stdout.trim();
        return result.exitCode === 0 && out !== "" ? out : null;
    } catch {
        return null;
    }
}

/**
 * Whether a LIVE pid is provably another process than the one whose start time
 * was recorded. A start time unknown on either side proves nothing. The UTC form
 * decides when both sides have it: the other one makes a laptop that changed
 * time zone during a backup look like another process. A record of 2.5.0 has only
 * that one, so two different times prove nothing either when they are whole quarter
 * hours apart, which is what a time zone moves a clock by.
 */
export async function isPidRecycled(pid: number, recorded: StartTime): Promise<boolean> {
    if (!recorded.pidStartTime) {
        return false;
    }
    const live = await startTime(pid);
    if (recorded.pidStartTimeUtc && live.pidStartTimeUtc) {
        return recorded.pidStartTimeUtc !== live.pidStartTimeUtc;
    }
    const [then, now] = [recorded.pidStartTime, live.pidStartTime];
    if (now === null || then === now) {
        return false;
    }
    const apart = Math.abs(Date.parse(then) - Date.parse(now));
    return !(apart <= 26 * 60 * 60_000 && apart % (15 * 60_000) === 0);
}

/** Whether the process that wrote down its pid is certainly still running, on this machine and in this container. */
export async function isRunning(recorded: { pid: number } & StartTime): Promise<boolean> {
    return isPidAlive(recorded.pid) && !(await isElsewhere(recorded)) && !(await isPidRecycled(recorded.pid, recorded));
}

/**
 * Whether a local pid is alive: signal 0 probe; ESRCH = dead, EPERM = alive
 * but owned by another user, anything else = alive.
 */
export function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}
