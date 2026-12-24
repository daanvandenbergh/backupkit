/**
 * The ONE lock mechanism both snapshot stores share (spec section 6): an
 * atomic `mkdir <root>/.backupkit.lock` followed by meta recording
 * `{ pid, pidStartTime, hostname, createdAt }`. The acquire algorithm is
 * identical for both stores - mkdir, on EEXIST inspect for staleness, steal a
 * stale lock (a COMPARE-and-delete, never a blind one: see `acquire`) and
 * re-attempt exactly once, second EEXIST = live contention (`LockHeldError`) -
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
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import { exec, minimalEnv } from "../../exec/exec.js";
import { describeError, LockHeldError, SnapshotStoreError } from "../../shared/errors.js";
import { formatDuration } from "../../shared/format.js";
import type { Logger } from "../../shared/logger.js";

/** Meta recorded inside the lock directory by the holder. */
export interface LockMeta extends StartTime {
    /** Pid of the holding process. */
    pid: number;
    /** Hostname of the holding machine. */
    hostname: string;
    /** ISO timestamp of lock acquisition. */
    createdAt: string;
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
     * `LockJournal.owns` tests them separately and a test pins it.
     *
     * A backend whose lock already carries a real holder identity (the local
     * store's pid meta) leaves this `undefined` and keeps deciding alone.
     */
    token?: string | null;
    /**
     * Set when the lock shows a takeover that has started and not finished: the
     * entry that claims it. Its owner is a moment away from writing a marker, or
     * died right there, so it is watched like a markerless lock (see
     * `LockJournal.abandoned`). The `token` stays undefined: whose lock it was
     * before says nothing any more.
     */
    claim?: string;
    /**
     * Set when there is no lock at all although creating one failed: the words
     * for why it could not be created. A full disk, a read-only archive and a
     * missing permission make the lock `mkdir` fail exactly like a held lock
     * does, and were reported as "another backupkit holds" one - for ever, and
     * without a single failed run in `status`.
     */
    absent?: string;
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
    /** Record the holder meta inside the freshly created lock directory. */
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
     */
    takeOver(): Promise<boolean>;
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
    /** Pid that won it. */
    pid: number;
    /** Host that won it - a record from any OTHER host is never actionable here. */
    hostname: string;
    /** ISO timestamp of acquisition. */
    acquiredAt: string;
    /**
     * Set when the holder is DONE and only its release failed. Its process may
     * live on for weeks (a daemon), and "that pid is alive" must not keep every
     * other backupkit on this machine out for that long.
     */
    orphaned?: boolean;
}

/**
 * How long, and over how many sightings in a row, a lock must be seen WITHOUT
 * its marker before it counts as abandoned.
 *
 * The one lock nothing else can clear is a remote one whose `mkdir` reached the
 * server while the reply did not reach us (a dropped link, the 60 s ssh
 * timeout): `tryAcquire` throws, nobody knows the lock was won, nobody writes
 * its marker, and with no marker it has no TTL. One such timeout blocked a
 * target for 25 days.
 *
 * A LIVE holder cannot look like this for long. It writes the marker right
 * after winning, on the control retry policy - three 60 s attempts plus
 * backoff, about 250 s at the very worst with the `mkdir` itself - and `acquire`
 * never lets the critical section start without it. So 15 minutes is far past
 * any live holder.
 *
 * That count can only say "worth a closer look", because nobody watched in
 * between: a lock seen yesterday was cleared and used since, and the one seen
 * now is a second old (a daily target took over a live lock like that). So the
 * verdict needs {@link staysUnmarked} as well.
 */
const MARKERLESS_ABANDONED_MS = 15 * 60_000;

/** See {@link MARKERLESS_ABANDONED_MS}. */
const MARKERLESS_SIGHTINGS = 5;

/** How long {@link staysUnmarked} watches: longer than a live holder can take to write its marker. */
const UNMARKED_WATCH_MS = 5 * 60_000;

/** Time between two looks of {@link staysUnmarked}; also how long it can hold up a stop. */
const UNMARKED_LOOK_MS = 10_000;

/** An unbroken run of markerless sightings of one lock. Persisted, so hourly one-shot runs accumulate it too. */
interface MarkerlessRecord {
    /** ISO time of the first sighting in this run. */
    since: string;
    /** Sightings so far, the first included. */
    sightings: number;
    /** The unfinished takeover these sightings are of (`LockInspection.claim`), if any. */
    claim?: string;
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
        (r.pidStartTime === null || typeof r.pidStartTime === "string") &&
        typeof r.hostname === "string" &&
        typeof r.acquiredAt === "string"
    );
}

/**
 * What this process did to each lock - the client-side half of the lock's
 * identity, and the whole of `backupkit`'s answer to "is this MY leaked lock?".
 *
 * The observation it rests on: `inspect()` already reads a value that uniquely
 * identifies ONE acquisition, and used to throw it away. Only the process that
 * WON the `mkdir` ever writes a token, so "the token I now see is the token I
 * wrote and never confirmed releasing" is a proof that the lock is mine and
 * orphaned - and it can be retaken at once instead of waiting out the 24 h TTL.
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
 * Two states per lock, and which one an entry is in is STRUCTURAL, not a
 * heuristic: `live: true` is written on acquisition, and it is cleared only in
 * `withLockScope`'s `finally` and in `acquire`'s rollback - both, by
 * construction, outside the critical section. No code path can mark an entry
 * reclaimable while a scope is still running, so a live in-process holder is
 * never reclaimed even if per-target concurrency is ever added.
 *
 * Persistence failures are deliberately swallowed: a journal that cannot write
 * its state dir degrades to memory-only, which is strictly the behaviour that
 * existed before it. A journal that cannot READ fails CLOSED (no reclaim).
 */
export class LockJournal {
    /** Locks this process holds or has orphaned, keyed by the lock's display path. */
    private readonly entries = new Map<string, { marker: string; live: boolean }>();

    /** Ongoing markerless sightings, keyed like `entries` (the memory half of `<hash>.markerless`). */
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
     * Record winning `key` with `marker`. A backend with no token
     * (the local store, whose lock carries a real holder identity already) is
     * not journalled at all.
     */
    async held(key: string, marker: string | undefined): Promise<void> {
        if (marker === undefined) {
            return;
        }
        this.entries.set(key, { marker, live: true });
        if (this.dir === null) {
            return;
        }
        await this.write(key, {
            lockPath: key,
            marker,
            pid: process.pid,
            ...(await startTime(process.pid)),
            hostname: hostname(),
            acquiredAt: new Date().toISOString(),
        });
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

    /** The lock was released cleanly: forget it everywhere. */
    async released(key: string): Promise<void> {
        this.entries.delete(key);
        const file = this.fileFor(key);
        if (file !== null) {
            await rm(file, { force: true }).catch(() => undefined);
        }
    }

    /**
     * The release FAILED: the lock is still out there and it is ours. The
     * persisted record stays - its presence is what "we never confirmed
     * releasing this" means on disk - and now says that nobody is inside.
     */
    async orphaned(key: string): Promise<void> {
        const entry = this.entries.get(key);
        if (entry === undefined) {
            return;
        }
        entry.live = false;
        const record = await this.read(key);
        if (record?.marker === entry.marker) {
            await this.write(key, { ...record, orphaned: true });
        }
    }

    /**
     * Whether the lock now at `key`, presenting `observed`, is one WE left
     * behind and may retake. Every `false` here is a lock left alone.
     *
     * The three refusals that carry the whole safety argument:
     * - `observed === undefined` - the lock could not be read. Never (inv. 35).
     * - a live in-process entry - we are inside that scope right now.
     * - a persisted record from another host, or one whose pid is still alive
     *   with a matching start time and that did not say it was done - that is
     *   somebody's running backup.
     */
    async owns(key: string, observed: string | null | undefined): Promise<boolean> {
        if (observed === undefined) {
            return false;
        }
        const entry = this.entries.get(key);
        if (entry !== undefined) {
            if (entry.live) {
                return false;
            }
            // Never a markerless one (`observed === null`), although this
            // process may well have made it: the release whose reply was lost
            // can have worked, and then this is the next holder's lock, a moment
            // before its marker. `abandoned` clears it soon enough.
            return observed === entry.marker;
        }
        const record = await this.read(key);
        if (record === null || observed === null || record.marker !== observed) {
            return false;
        }
        if (record.hostname !== hostname()) {
            // A shared state dir must not let this host probe another host's
            // process table - the exact inversion `LocalLockBackend.inspect`
            // refuses for a foreign holder. Time (the TTL) is the only honest
            // signal about another machine's process, and that path still runs.
            return false;
        }
        // The pid is alive but may have been RECYCLED onto a different process
        // since the record was written. A start time we cannot determine on
        // either side is not evidence of anything, so it refuses.
        return record.orphaned === true || !isPidAlive(record.pid) || (await isPidRecycled(record.pid, record));
    }

    /**
     * The pid of the live process ON THIS HOST that holds the lock presenting
     * `observed`, or null when this journal knows of none. The veto over the
     * 24 h TTL: age says nothing about a holder whose process can simply be
     * looked up, and stealing from one that is still copying corrupts the
     * snapshot it is writing.
     */
    async livePid(key: string, observed: string | null | undefined): Promise<number | null> {
        const entry = this.entries.get(key);
        if (entry !== undefined) {
            return entry.live ? process.pid : null;
        }
        const record = await this.read(key);
        if (
            record === null ||
            record.orphaned === true ||
            record.marker !== observed ||
            record.hostname !== hostname() ||
            !isPidAlive(record.pid)
        ) {
            return null;
        }
        return (await isPidRecycled(record.pid, record)) ? null : record.pid;
    }

    /**
     * Note what an inspection saw, and answer whether the lock has now been
     * markerless for so long that no live holder can explain it - see
     * {@link MARKERLESS_ABANDONED_MS}. An UNREADABLE lock (`undefined`) is no
     * evidence in either direction: it neither counts nor resets (invariant 35).
     * A `claim` is a different holder than the one watched before it, so it
     * starts its own count.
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
        const previous = this.markerless.get(key) ?? (await this.readMarkerless(file));
        const since = Date.parse(previous?.since ?? "");
        // A first sighting dated in the future (the clock moved back) proves
        // nothing about how long this has lasted: start over.
        const continues =
            previous !== null && !Number.isNaN(since) && since <= now.getTime() && previous.claim === claim;
        const record: MarkerlessRecord = continues
            ? { ...previous, sightings: previous.sightings + 1 }
            : { since: now.toISOString(), sightings: 1, claim };
        this.markerless.set(key, record);
        if (file !== null) {
            await mkdir(this.dir as string, { recursive: true, mode: 0o700 }).catch(() => undefined);
            await writeFile(`${file}.tmp`, JSON.stringify(record) + "\n", { mode: 0o600 })
                .then(() => rename(`${file}.tmp`, file))
                .catch(() => undefined);
        }
        return (
            record.sightings >= MARKERLESS_SIGHTINGS &&
            now.getTime() - Date.parse(record.since) >= MARKERLESS_ABANDONED_MS
        );
    }

    /** Read one persisted markerless run; anything unreadable or malformed reads as "none". */
    private async readMarkerless(file: string | null): Promise<MarkerlessRecord | null> {
        if (file === null) {
            return null;
        }
        try {
            const parsed = JSON.parse(await readFile(file, "utf8")) as MarkerlessRecord;
            return typeof parsed?.since === "string" && Number.isInteger(parsed.sightings) ? parsed : null;
        } catch {
            return null;
        }
    }

    /** End a markerless run: that lock has a marker or is gone, so the next one starts from its own first sighting. */
    async forgetMarkerless(key: string): Promise<void> {
        this.markerless.delete(key);
        const file = this.markerlessFileFor(key);
        if (file !== null) {
            await rm(file, { force: true }).catch(() => undefined);
        }
    }

    /** Path of one lock's persisted markerless run, next to its record file. */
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

/**
 * The backend's own judgement, overruled when it calls a lock stale whose
 * holder is a process still running on this very host.
 */
async function inspectLock(backend: LockBackend, journal: LockJournal, where: string): Promise<LockInspection> {
    const inspection = await backend.inspect();
    const pid = inspection.stale ? await journal.livePid(where, inspection.token) : null;
    return pid === null ? inspection : { ...inspection, stale: false, pid, detail: `pid ${pid} on this machine, still running` };
}

/**
 * Whether the lock just inspected keeps having no marker for as long as a live
 * holder could need to write one, looking all the time. `claim` is the
 * unfinished takeover it showed (`LockInspection.claim`), if any.
 */
async function staysUnmarked(backend: LockBackend, claim: string | undefined): Promise<boolean> {
    for (let waited = 0; waited < UNMARKED_WATCH_MS; waited += UNMARKED_LOOK_MS) {
        await new Promise((resolve) => setTimeout(resolve, UNMARKED_LOOK_MS));
        const seen = await backend.inspect();
        const unmarked = claim === undefined ? seen.token === null : seen.claim === claim;
        if (!unmarked || seen.stale) {
            return false;
        }
    }
    return true;
}

/**
 * Acquire the lock: mkdir, on EEXIST inspect; a stale lock (or one abandoned
 * without a marker - see `LockJournal.abandoned`) is taken over with one warn; a
 * live lock, or losing the takeover, throws `LockHeldError` with the recorded
 * holder identity. A failure to write the meta rolls the fresh lock back before
 * rethrowing.
 *
 * Two contenders inside at once is silent damage: B's `claimPartial` renamed A's
 * in-flight `<snapA>.partial` away, A kept writing into a recreated one holding
 * only the rest, saved that truncated tree and reported success. So a contender
 * never deletes a lock on the strength of having LOOKED at it: see
 * {@link LockBackend.takeOver}.
 */
async function acquire(backend: LockBackend, log: Logger, journal: LockJournal, now: () => Date): Promise<void> {
    const where = backend.displayPath ?? backend.lockPath;
    for (let attempt = 1; !(await backend.tryAcquire()); attempt += 1) {
        const inspection = await inspectLock(backend, journal, where);
        if (inspection.absent !== undefined) {
            // Released between the `mkdir` and the look, or never creatable:
            // trying again tells the two apart. Three times, because another
            // contender takes a stale lock over in two steps and can be done
            // with its run by the second look.
            if (attempt < 3) {
                continue;
            }
            throw new SnapshotStoreError(inspection.absent);
        }
        const { claim } = inspection;
        const mine = await journal.owns(where, inspection.token);
        let abandoned = await journal.abandoned(where, claim === undefined ? inspection.token : null, now(), claim);
        if (abandoned && !mine) {
            log.info(`nobody seems to hold the lock ${where} - watching it for ${formatDuration(UNMARKED_WATCH_MS)} before taking it over`);
            abandoned = await staysUnmarked(backend, claim);
            if (!abandoned) {
                await journal.forgetMarkerless(where);
            }
        }
        if (!inspection.stale && !mine && !abandoned) {
            const suffix = inspection.detail === "" ? "" : ` (${inspection.detail})`;
            throw new LockHeldError(`another backupkit holds ${where}${suffix}`, {
                pid: inspection.pid,
                hostname: inspection.hostname,
            });
        }
        if (!(await backend.takeOver())) {
            // Another contender was faster, so what sits there now is a LIVE
            // lock. Losing is a skip - the scheduler treats `lock-held` as "try
            // again next tick".
            throw new LockHeldError(
                `another backupkit took over the stale lock ${where} while it was being inspected`,
                { pid: null, hostname: null },
            );
        }
        log.warn(
            mine
                ? `reclaimed this backupkit's own lock at ${where} - the run that held it could not release it`
                : abandoned
                  ? `removed an abandoned lock at ${where} - it never got its creation marker, so no backup is running behind it`
                  : `removed the stale lock at ${where}`,
            abandoned ? {} : { detail: inspection.detail },
        );
        break;
    }
    // Recorded BEFORE the meta write, because the meta write is the round-trip
    // that can be lost: a lock we won and could not mark is still a lock we won,
    // and this record is what lets us say so.
    await journal.held(where, backend.ownerToken);
    await journal.forgetMarkerless(where);
    try {
        await backend.writeMeta();
    } catch (error) {
        // The rollback used to swallow its own failure, which left a markerless
        // lock that NEVER expires - the worse half of the 24 h trap. It is now
        // recorded as ours instead, so the next attempt of this process retakes
        // it.
        await backend.release().then(
            () => journal.released(where),
            () => journal.orphaned(where),
        );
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
 * A leaked lock is not hypothetical: a remote lock has no pid to probe, so a
 * holder killed between `mkdir` and its `finally` blocks the target until the
 * 24 h TTL expires, and a MARKERLESS one (killed inside the acquire window)
 * blocks it forever. Without this verb the only cure was an ssh session and an
 * `rm -rf` typed against a live archive root - by hand, as root, next to real
 * snapshots. This does the same thing with the store's own primitives, and
 * refuses by default in exactly the case a human cannot check for himself.
 *
 * Existence is probed by ACQUIRING, not by reading: `tryAcquire` is the only
 * primitive both backends can answer honestly (the jail's `find` cannot tell
 * "no lock" from "unreadable lock", and guessing wrong there means deleting a
 * live holder's lock). Winning it proves nothing held it - and holding it for
 * the removal is exactly right, since no contender can slip in between. The
 * meta is written first for the same reason `acquire` writes it: a crash in
 * this window would otherwise leave the markerless lock that never expires.
 *
 * A live lock is left alone unless `force`, because "held" here means a real
 * pipeline may be writing into this archive root right now, and two pipelines
 * over one root is the single thing the lock exists to prevent. A stale one is
 * removed without ceremony - that is what an ordinary `acquire` would do.
 */
export async function forceUnlock(
    backend: LockBackend,
    force: boolean,
    journal: LockJournal = processLocks,
): Promise<UnlockOutcome> {
    const where = backend.displayPath ?? backend.lockPath;
    // Remove a lock THIS call now holds. If that fails, `unlock` has made the
    // situation worse than it found it - so say exactly that, rather than
    // reporting a bare remote failure the operator would read as "nothing
    // happened".
    const removeOwn = async (before: string): Promise<void> => {
        await journal.held(where, backend.ownerToken);
        await journal.forgetMarkerless(where);
        await backend.writeMeta().catch(() => undefined);
        try {
            await backend.release();
        } catch (error) {
            await journal.orphaned(where);
            throw new SnapshotStoreError(
                `${before} ${where}, but probing it left a NEW lock that could not be removed: ` +
                    `${describeError(error)}. Fix: run \`backupkit unlock --force\` once the destination is reachable`,
            );
        }
        await journal.released(where);
    };
    if (await backend.tryAcquire()) {
        await removeOwn("nothing was holding");
        return { status: "none" };
    }
    const inspection = await inspectLock(backend, journal, where);
    if (inspection.absent !== undefined) {
        return { status: "none" };
    }
    if (!inspection.stale && !force) {
        return { status: "held", detail: inspection.detail };
    }
    // Without `force` this may only remove the lock it judged: a run that took
    // the stale one over a moment ago is alive.
    if (!force) {
        if (!(await backend.takeOver())) {
            return { status: "held", detail: "another backupkit took it over just now" };
        }
        await removeOwn("a stale lock was cleared at");
        return { status: "removed", detail: inspection.detail };
    }
    await backend.remove();
    await journal.released(where);
    await journal.forgetMarkerless(where);
    return { status: "removed", detail: inspection.detail };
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
 * now recorded in the {@link LockJournal}, so the next run of this process
 * retakes the lock instead of waiting out the TTL, and the release itself runs
 * detached from the shutdown signal, so the common cause of the failure is
 * gone. What is left is an honest error line about a lock, not a lie about a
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
        let releaseError: unknown = null;
        try {
            await backend.release();
        } catch (error) {
            releaseError = error;
        }
        if (releaseError === null) {
            await journal.released(where);
        } else {
            await journal.orphaned(where);
            // A warning: nothing is lost and nobody has to act. The next run
            // retakes it, and the record survives a restart.
            log.warn(`could not release the lock ${where} - this backupkit will retake it on its next run`, {
                error: describeError(releaseError),
            });
        }
    }
}

/** When a process started, as it is recorded next to its pid. */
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
}

/**
 * The OS-reported start time of a local pid, used to detect a recycled pid:
 * Linux reads field 22 of `/proc/<pid>/stat` (parsed after the last ")" so a
 * hostile comm name cannot shift fields); everywhere else it is `ps -p <pid> -o
 * lstart=`. Null when undeterminable.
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
            return { pidStartTime: fields[19] ?? null };
        } catch {
            return { pidStartTime: null };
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
 * time zone during a backup look like another process.
 */
export async function isPidRecycled(pid: number, recorded: StartTime): Promise<boolean> {
    const live = await startTime(pid);
    const [then, now] =
        recorded.pidStartTimeUtc && live.pidStartTimeUtc
            ? [recorded.pidStartTimeUtc, live.pidStartTimeUtc]
            : [recorded.pidStartTime, live.pidStartTime];
    return Boolean(then) && now !== null && then !== now;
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
