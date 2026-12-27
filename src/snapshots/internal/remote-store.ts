/**
 * The remote (push-mode) snapshot store: every operation is one jailed remote
 * command through `runRemote` (which quotes every argv element and wraps the
 * control-path transient retry). Listing is `find -print0` when the key is
 * jailed and `ls -A --` when it is not (see {@link listArgv}); `--` precedes
 * every path operand; free space
 * is `df -Pk --` with shape-validated output; and only names matching the
 * snapshot regex family are ever acted upon - a hostile remote listing can
 * never steer a destructive command (security invariants 2, 6, 9).
 */

import { posix } from "node:path";

import type { ExecResult } from "../../exec/exec.js";
import { describeError, LockHeldError, SnapshotStoreError } from "../../shared/errors.js";
import { describeRemoteStderr, isArchiveBusy } from "../../ssh/classify.js";
import { formatUtc } from "../../shared/format.js";
import type { Logger } from "../../shared/logger.js";
import { sanitize } from "../../shared/sanitize.js";
import { NO_RETRY_POLICY, withTransientRetry, type RetryPolicy } from "../../shared/retry.js";
import { formatSnapshotName, isDeletingName, isPartialName, newestPartial, parseSnapshotName, WRITE_TEST } from "../../shared/snapshot-name.js";
import type { SnapshotStore } from "../store.js";
import { newestUndeletable } from "../types.js";
import {
    CLAIM_FLOOR,
    clockIsBehind,
    forceUnlock,
    LOCAL_META,
    lostLock,
    processLocks,
    timesOf,
    withLockScope,
    type LockBackend,
    type LockInspection,
    type LockJournal,
    type UnlockOutcome,
} from "./lock.js";

/** Name of the lock directory inside a store root. */
const LOCK_DIR_NAME = ".backupkit.lock";

/**
 * How long after winning a lock or a claim, or looking at our own lock, the next
 * step may follow: marking it, or deleting it. Nobody else takes such a lock over
 * in less than five minutes (`UNMARKED_WATCH_MS`), and that step itself can take
 * almost two to arrive (`LATE_COMMAND_MS`). Only a machine that fell asleep, or a
 * connection that hung for minutes, needs longer. A delete can take a minute more
 * than that, because it is waited for so long: a claim is not passed over in less
 * than fifteen, and a release writes down when it was sent.
 */
const NEXT_STEP_MS = 3 * 60_000;

/** Remote lock staleness TTL: 24 hours (spec section 6). */
const LOCK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The seam to `runRemote`: one remote command argv in, its `ExecResult` out.
 * `openStore` binds the real `runRemote` (remote, ssh options, control retry);
 * tests inject a recorder.
 *
 * `options.retryPolicy` overrides the transport retry for ONE call. Every
 * mutating command below passes {@link NO_RETRY_POLICY} through it - see that
 * constant for why re-sending a mutation is unsafe.
 *
 * `options.detach` lets the command go on for a moment after a stop, where every
 * other one is killed at once - see {@link DETACHED}.
 */
export type RemoteRunner = (
    argv: readonly string[],
    options?: { retryPolicy?: RetryPolicy; detach?: boolean; timeoutMs?: number },
) => Promise<ExecResult>;

/** Per-call runner options that disable the transport retry (non-idempotent commands). */
const NO_RETRY = { retryPolicy: NO_RETRY_POLICY } as const;

/**
 * Per-call options for deleting a whole snapshot. Millions of files on a slow
 * disk take far longer than the 60 s a control command gets: that killed the
 * `rm`, sent it again twice while the first was still running on the server,
 * and reported "the host is offline" about a healthy one, on every run. A dead
 * link still ends it (ssh keepalives) and so does a stop (the abort signal).
 * One attempt: what is left over is `.deleting`, and the next run sweeps it.
 */
const LONG_DELETE = { timeoutMs: 6 * 60 * 60 * 1000, retryPolicy: NO_RETRY_POLICY } as const;

/**
 * Per-call options for deleting a lock: the shutdown signal does not kill it, but
 * leaves it a few seconds (`STOP_GRACE_MS` in `store.ts`).
 *
 * The release is the one command whose entire job is to run DURING a shutdown.
 * Handing it the shutdown signal made every graceful stop leak the lock: `exec`
 * SIGTERMs a child spawned under an already-aborted signal, and
 * `withTransientRetry` refuses to retry an aborted call, so the `rm -rf` got
 * ZERO attempts and the target was then blocked until the 24 h TTL - on a
 * `systemctl restart` during any push snapshot run.
 *
 * Detaching does not weaken invariant 22 (a stop must stay bounded): 2 attempts x
 * 7 s + one 1 s backoff = ~15 s on a dead link, against the unit's
 * `TimeoutStopSec` (45 s) and the ~10 s the SIGTERMed rsync needs to reach
 * SIGKILL. The default control policy would have allowed 3 x 60 s = 186 s here,
 * which is its own way to be SIGKILLed while holding the lock.
 *
 * Without a stop it gets the 60 s of every other command. It had those 7 s then
 * too, and a server that needs longer than that to log somebody in got one
 * backup: its lock was never released, and never taken over either.
 *
 * The delete is sent ONCE, whatever comes back. The first one can have worked
 * while its reply got lost, or reach the server a minute after we stopped waiting
 * for it, and a second one then deletes the lock another backupkit took in
 * between. Only the look before it is repeated (`RELEASE_RETRY`).
 */
const DETACHED = { detach: true, retryPolicy: NO_RETRY_POLICY } as const;

/** How often a release looks at the lock before it gives up; see {@link DETACHED}. */
const RELEASE_RETRY: RetryPolicy = { attempts: 2, baseDelayMs: 1000, capMs: 1000 };

/**
 * Argv that lists one directory level on the remote.
 *
 * Jailed remotes get the jail's only listing verb, `find -maxdepth 1 -mindepth
 * 1 -print0`. Unjailed remotes get `ls -A --`, because the whole point of
 * `"jail": false` is the restricted appliance account where a forced command
 * cannot be installed - and those shells do not ship `find` (a Hetzner Storage
 * Box offers ls/mkdir/mv/rm/df/rsync and nothing else). `ls` exists everywhere
 * `find` does, so the unjailed path needs no capability probe.
 */
function listArgv(path: string, jailed: boolean): readonly string[] {
    return jailed ? ["find", path, "-maxdepth", "1", "-mindepth", "1", "-print0"] : ["ls", "-A", "--", path];
}

/**
 * Entry basenames from a {@link listArgv} listing: `find` prints NUL-separated
 * absolute paths, `ls` newline-separated basenames (ssh gives it no tty, so
 * coreutils emits names unquoted).
 *
 * ponytail: a newline INSIDE a remote filename splits into fragments under
 * `ls`, where `-print0` is exact. That is safe rather than merely tolerable -
 * every caller acts only on names that pass the snapshot regex family and then
 * re-joins them onto the store root, so a fragment can at worst name a path
 * that does not exist (a failed run), never steer a command at a different one.
 * The exact listing stays available: keep the jail.
 */
function parseListing(stdout: string, jailed: boolean): string[] {
    const names: string[] = [];
    for (const entry of stdout.split(jailed ? "\0" : "\n")) {
        if (entry === "") {
            continue;
        }
        names.push(entry.slice(entry.lastIndexOf("/") + 1));
    }
    return names;
}

/** Throw unless `name` is a valid snapshot name (the codec form). */
function assertSnapshotName(name: string): void {
    if (parseSnapshotName(name) === null) {
        throw new SnapshotStoreError(`invalid snapshot name "${sanitize(name)}"`);
    }
}

/**
 * The name that claims a lock holding `markers`: its newest time moved to the
 * year 9xxx, so everybody who judged that same lock tries the same `mkdir`. It
 * used to follow from the newest entry of any kind. A second contender saw the
 * first one's claim, claimed the next name, and both had won.
 */
function claimOn(markers: readonly string[]): string {
    const newest = timesOf(markers).at(-1);
    return newest === undefined ? CLAIM_FLOOR : `9${newest.slice(1)}`;
}

/**
 * Remote lock primitives over the jailed command surface: plain `mkdir --`
 * (its non-zero exit is the EEXIST contention signal - issued with
 * {@link NO_RETRY_POLICY} so `runRemote`'s transport retry can never re-send a
 * mkdir that already succeeded on the remote), a timestamp-named
 * marker directory inside the lock (`mkdir -- <lock>/<snapshotName>`, the only
 * meta a mkdir/find-only surface can record), `find` to read it back,
 * and a 24 h TTL staleness predicate.
 */
class RemoteLockBackend implements LockBackend {
    /** Absolute remote path of the lock directory. */
    readonly lockPath: string;

    /**
     * The same path as an operator has to read it: `<user@host>:<path>`. The
     * lock lives on the ARCHIVE host, and a bare absolute path in a message
     * reads as a local one - it sent an operator to `rm -rf` a path his own
     * machine does not even have while the real lock sat untouched.
     */
    readonly displayPath: string;

    /** The remote command seam. */
    private readonly runner: RemoteRunner;

    /** Clock for the TTL comparison and the marker name. */
    private readonly now: () => Date;

    /** Whether the remote key is jailed, which decides the listing verb (see {@link listArgv}). */
    private readonly jailed: boolean;

    /**
     * The marker name this acquisition wrote - the token `LockJournal` matches
     * a later sighting of this same lock against. Set by `tryAcquire()` when it
     * WINS, to the time it asked for the lock.
     */
    ownerToken?: string;

    /** The markers the last `inspect()` saw (see `markers`), or undefined when it could not read them. */
    private inspected: string[] | undefined;

    /** Why the last `tryAcquire()` did not win, in case it turns out there is no lock at all. */
    private refusal = "";

    /** Why the lock could not be listed the last time that failed. */
    private unreadable = "";

    /** Whether the last listing of the lock had the meta file in it that a backupkit on the server itself writes. */
    private isLocal = false;

    /**
     * True from the look that showed the lock to be ours until its delete is sent.
     * In between nobody takes it over, so whatever else turns up next to our
     * marker is a name that somebody's late command left there.
     */
    private inside = false;

    /** Logger for a release that has to look twice or finds somebody else's lock. */
    private readonly log: Logger;

    /** Where the times that belong in our lock are kept (see `LockJournal.add`). */
    private readonly journal: LockJournal;

    /** Name of the target, for the command in a message. */
    private readonly target: string;

    /** Construct the backend for one remote store root. */
    constructor(
        root: string,
        runner: RemoteRunner,
        log: Logger,
        now: () => Date,
        jailed: boolean,
        sshDestination: string,
        journal: LockJournal,
        target: string,
    ) {
        this.lockPath = posix.join(root, LOCK_DIR_NAME);
        this.displayPath = sshDestination === "" ? this.lockPath : `${sshDestination}:${this.lockPath}`;
        this.runner = runner;
        this.log = log;
        this.now = now;
        this.jailed = jailed;
        this.journal = journal;
        this.target = target;
    }

    /**
     * Plain (non `-p`) `mkdir -- <lock>`: exit 0 = created, anything else =
     * exists. Never transport-retried: a blip AFTER the remote mkdir succeeded
     * would re-send it, the second attempt would see EEXIST against this
     * process's own fresh lock, and the resulting markerless lock is held
     * forever (see `inspect`). One attempt; the next scheduler tick retries.
     */
    async tryAcquire(): Promise<boolean> {
        // Stamped before it is sent, so that a machine that sleeps through the
        // reply does not call the lock a new one (`assertSoon`). And known before
        // the marker is sent, so that a marker that lands but whose reply is lost
        // is still a marker this process can name.
        const token = formatSnapshotName(this.now());
        const result = await this.runner(["mkdir", "--", this.lockPath], NO_RETRY);
        if (result.exitCode === 0) {
            this.ownerToken = token;
        }
        this.refusal = remoteFailure("lock creation", result.exitCode, result.stderr);
        return result.exitCode === 0;
    }

    /**
     * Record the acquisition time as a snapshot-named marker directory inside the
     * lock, then look whose lock it is by now.
     *
     * A lock that shows a claim was taken over at some time, and whoever it was
     * taken from may still be alive. Both write their marker and then look, so at
     * least one of the two sees the other and stays out: ours has to be the only
     * one. Without a claim nobody can have taken a lock from us that we made less
     * than `NEXT_STEP_MS` ago, so a time before ours is that of a run which is
     * over: its command arrived late. That one made us give up a run, and the lock
     * stayed for a day. A time after ours is left to its owner, because version
     * 2.5.0 takes a lock over without a claim.
     *
     * No `-p`: the marker of a run that is long over can still arrive, and must
     * not put a lock back. The look also settles an attempt that was sent again.
     */
    async writeMeta(): Promise<void> {
        const token = this.ownerToken ?? "";
        const since = parseSnapshotName(token);
        this.assertSoon(since);
        const result = await this.runner(["mkdir", "--", posix.join(this.lockPath, token)]);
        const markers = await this.markers();
        if (markers !== null && this.isLocal) {
            throw lostLock(this.displayPath);
        }
        const times = timesOf(markers ?? []);
        const claimed = times.length !== markers?.length;
        if (claimed ? times.join() === token : times.at(-1) === token) {
            if (!claimed) {
                this.assertSoon(since);
            }
            this.inside = true;
            await this.journal.add(this.displayPath, token, times);
            return;
        }
        if (times.length > 0 || (markers === null && (await this.noLockThere()))) {
            throw lostLock(this.displayPath);
        }
        if (markers === null) {
            throw new SnapshotStoreError(`the lock that was just taken cannot be read back: ${this.unreadable}`);
        }
        throw new SnapshotStoreError(remoteFailure("lock meta write", result.exitCode, result.stderr));
    }

    /**
     * Add a marker for the current time next to the first one, unless the lock is
     * somebody else's by now: signing that one keeps it alive after its holder
     * died. No `-p`: when somebody cleared the lock, this must not put one back.
     */
    async refresh(): Promise<void> {
        const token = this.ownerToken ?? "";
        const times = timesOf((await this.markers()) ?? []);
        if (!times.includes(token)) {
            throw lostLock(this.displayPath);
        }
        const name = formatSnapshotName(this.now());
        await this.journal.add(this.displayPath, token, [...times, name]);
        const result = await this.runner(["mkdir", "--", posix.join(this.lockPath, name)], NO_RETRY);
        if (result.exitCode !== 0) {
            throw new SnapshotStoreError(remoteFailure("lock refresh", result.exitCode, result.stderr));
        }
    }

    /** The lock's entries, times before claims and the oldest first, or null when the lock cannot be read. */
    private async markers(options?: typeof DETACHED): Promise<string[] | null> {
        const result = await this.runner(listArgv(this.lockPath, this.jailed), options);
        if (result.exitCode !== 0) {
            this.unreadable = remoteFailure("lock listing", result.exitCode, result.stderr);
            return null;
        }
        const names = parseListing(result.stdout, this.jailed);
        this.isLocal = names.includes(LOCAL_META);
        return names.filter((name) => parseSnapshotName(name) !== null).sort();
    }

    /**
     * Asked about a lock that could not be read: whether the archive root holds no
     * lock directory at all. Throws when that cannot be listed either. A server
     * without `find` looked like a held lock on every run, so not one of them
     * failed and nobody was told.
     */
    private async noLockThere(options?: typeof DETACHED): Promise<boolean> {
        const { names, truncated } = await this.archive(options);
        return !truncated && !names.includes(LOCK_DIR_NAME);
    }

    /** The entries of the archive root, and whether that list was cut short. Throws when it cannot be listed. */
    private async archive(options?: typeof DETACHED): Promise<{ names: string[]; truncated: boolean }> {
        const root = await this.runner(listArgv(posix.dirname(this.lockPath), this.jailed), options);
        if (root.exitCode !== 0) {
            throw new SnapshotStoreError(remoteFailure("archive listing", root.exitCode, root.stderr));
        }
        return { names: parseListing(root.stdout, this.jailed), truncated: root.truncated };
    }

    /**
     * TTL staleness: list the lock directory and parse its snapshot-named
     * markers - the oldest records the acquisition and is the token, the later
     * ones are the holder's hourly sign of life. None of them within 24 h of
     * now, in EITHER direction, means stale. A lock
     * that cannot be READ (the `find` exits non-zero - a permission
     * change, an FS error - while the archive itself can be listed) is treated as held: "we could
     * not read the lock" is strictly LESS information than "the lock has no
     * marker", so it must not be treated as more conclusive. Judging it stale
     * deleted a LIVE holder's lock and ran two pipelines against one archive
     * root, which is the single thing this lock exists to prevent. A
     * lock with NO parseable marker is treated as held, NOT stale: acquisition
     * is two round-trips (mkdir the lock, then mkdir the marker), so a
     * markerless lock is almost always one a contender caught mid-acquire, and
     * stealing it would run two pipelines against the same archive root
     * concurrently. This is the remote analogue of the local backend's
     * META_GRACE_MS window, but unbounded: the jail's `find` surface cannot
     * read the lock dir's mtime, so there is no time signal for a markerless
     * lock. The missing time signal is supplied one level up, by watching for
     * longer than any live acquire can take (`staysUnmarked`), and so it is for
     * a lock that somebody has started to take over. ponytail: a lock that stays
     * UNREADABLE is still only cleared by an operator; every marker-present,
     * readable lock auto-recovers via the 24 h TTL. Holder pid/hostname are unknowable through this command surface and stay null.
     *
     * A lock with the meta of a backupkit on the server itself is held, whatever else is in it: it has no marker, so a push
     * took it from a run of an hour, and saved the snapshot that this one was still writing. Whether that run is gone only
     * the server can tell. So `token` stays undefined for it as well.
     */
    async inspect(): Promise<LockInspection> {
        const markers = await this.markers();
        if (markers === null) {
            this.inspected = undefined;
            // No lock to read is not an unreadable lock: the `mkdir` was
            // refused for a reason of its own (full disk, read-only archive).
            if (await this.noLockThere()) {
                return { stale: true, pid: null, hostname: null, detail: "no lock", token: null, absent: new SnapshotStoreError(this.refusal) };
            }
            // `token` stays UNDEFINED here, and that is load-bearing: it is the
            // difference between "the lock has no marker" (null) and "we could
            // not read the lock at all" (undefined). Only the first is ever
            // reclaimable. See LockInspection.token and invariant 35.
            return { stale: false, pid: null, hostname: null, detail: "lock unreadable (assuming held)" };
        }
        if (this.isLocal) {
            this.inspected = undefined;
            const detail =
                "held by a backupkit that runs on the server itself; if that run is gone, the next one there clears the lock, " +
                `or \`backupkit unlock ${this.target} --force\` does`;
            return { stale: false, pid: null, hostname: null, detail };
        }
        this.inspected = markers;
        const last = markers.at(-1);
        const claim = last !== undefined && last >= claimOn(markers) ? last : undefined;
        const cleared = "a run 15 minutes from now or later clears it if nothing changes";
        const times = timesOf(markers);
        if (times.length === 0) {
            const why = "either just acquired, or left behind by a dropped connection";
            return { stale: false, pid: null, hostname: null, detail: `no creation marker - ${why}; ${cleared}`, token: null, claim };
        }
        const fresh = this.isFresh(times);
        const created = `created ${formatUtc(parseSnapshotName(times[0]) as Date)}${fresh ? "" : ", past the 24h TTL"}`;
        const taking = `, and another backupkit is taking it over${fresh ? "" : `; ${cleared}`}`;
        const detail = `${created}${claim === undefined ? "" : taking}`;
        return { stale: !fresh, pid: null, hostname: null, detail, token: times[0], others: times.slice(1), claim };
    }

    /**
     * Whether one of the `times` a lock shows lies within its TTL.
     *
     * Math.abs, not a bare age: a marker dated in the FUTURE yields a
     * negative age, which no `> TTL` test can ever satisfy - the lock
     * would be reported held forever. A jailed writer can plant exactly
     * that with one `mkdir -p -- <lock>/2099-01-01T000000Z`, and so can
     * an honest holder whose clock is wrong when it is SIGKILLed. A
     * marker the client's clock could not have written is stale.
     */
    private isFresh(times: readonly string[]): boolean {
        return times.some((name) => Math.abs(this.now().getTime() - (parseSnapshotName(name) as Date).getTime()) <= LOCK_TTL_MS);
    }

    /**
     * Claim the lock with a marker whose name follows from what `inspect()` saw
     * (see {@link claimOn}), so every contender over the same lock tries the same
     * `mkdir` and one of them wins it. The name has to look like a time, the only
     * thing a jail lets into the lock. When that name is taken, its owner is
     * taking the lock over right now or died doing it. `acquire` comes here only
     * after watching that nothing happens any more, and then the next second is
     * the name that everybody else who watched tries, too.
     *
     * The winner still compares the listing: if the lock was taken over AND
     * replaced since the look, the claim sits in somebody's live lock, where it
     * does no harm. Then it deletes the lock and takes a new one. A lock without
     * any time marker is kept instead: a fresh lock looks exactly like it for one
     * round trip, so a contender that is late could not tell them apart.
     *
     * An unreadable listing gives up: with the lock's state unknown, not
     * deleting is the only safe answer (invariant 35). So does a lost reply to
     * the delete, which is sent once: whatever is there by now, the claim no
     * longer says it is ours.
     *
     * A claim that is refused in a lock that stays exactly as it was is no lost
     * race but an archive that takes nothing: full, or read-only. It was called
     * one, on every run, and not one run failed.
     *
     * A lock past its TTL costs one look more, at the snapshots: when they are
     * dated in the future as well it is our clock that is wrong, and the lock can
     * be one of a live backup (`clockIsBehind`). Not one that is `mine`: with a
     * folder dated in the future in the archive, a lock of our own that was left
     * behind a day ago stopped every run, and the `prune` that deletes the folder.
     */
    async takeOver(mine: boolean): Promise<boolean> {
        const seen = this.inspected;
        if (seen === undefined) {
            return false;
        }
        const times = timesOf(seen);
        const byAge = !mine && times.length > 0 && !this.isFresh(times);
        const behind = byAge ? clockIsBehind((await this.archive()).names, this.now(), this.target) : null;
        if (behind !== null) {
            throw new LockHeldError(`the lock ${this.displayPath} was left alone: ${behind}`, { pid: null, hostname: null });
        }
        const last = seen.at(-1) ?? "";
        const first = claimOn(seen);
        const claim =
            last < first ? first : formatSnapshotName(new Date((parseSnapshotName(last) as Date).getTime() + 1000));
        const since = this.now();
        const won = await this.runner(["mkdir", "--", posix.join(this.lockPath, claim)], NO_RETRY);
        const shows = (await this.markers())?.join();
        if (won.exitCode !== 0 && shows === seen.join()) {
            throw new SnapshotStoreError(remoteFailure("takeover of a lock that was left behind", won.exitCode, won.stderr));
        }
        if (won.exitCode !== 0 || shows !== [...seen, claim].join()) {
            return false;
        }
        this.assertSoon(since);
        if (times.length === 0) {
            this.ownerToken = formatSnapshotName(this.now());
            return true;
        }
        await this.remove();
        return this.tryAcquire();
    }

    /**
     * Delete the lock if it is still ours. Detached from the shutdown signal - see
     * {@link DETACHED} for why the release has to outlive the stop that triggered it.
     */
    async release(): Promise<void> {
        // A lock we never saw to be ours is only that for a moment after we made it.
        const since = this.inside ? this.now() : parseSnapshotName(this.ownerToken ?? "");
        if (!(await this.holds())) {
            return;
        }
        try {
            this.assertSoon(since);
            this.inside = false;
            // From here on the delete can arrive, also when this process is killed. The
            // looks before it can have taken two minutes of the five that this host waits.
            await this.journal.orphaned(this.displayPath, this.ownerToken, this.now());
            await this.remove();
        } catch (error) {
            // It may have worked all the same, or still be on its way.
            if (await this.holds()) {
                throw error;
            }
        }
    }

    /**
     * Whether the lock is still ours: while we are inside by our marker alone, and
     * otherwise only when every time in it is one we know. Our marker can arrive
     * late, in the lock of whoever came after us.
     *
     * Throws when nothing can tell: a lock without any time marker is one whose
     * marker of ours got lost, or the next holder's, a moment before its own.
     */
    private async holds(): Promise<boolean> {
        const markers = await withTransientRetry(() => this.markers(DETACHED), RELEASE_RETRY, this.log, "looking at the lock to release");
        if (markers === null && (await this.noLockThere(DETACHED))) {
            return false;
        }
        const times = timesOf(markers ?? []);
        if (times.length === 0) {
            throw new SnapshotStoreError(
                markers === null
                    ? `the lock cannot be read, so it was left alone: ${this.unreadable}`
                    : "the lock carries no marker that says whose it is, so it was left alone",
            );
        }
        // Any position: a clock that was set back during the run puts one of our
        // own hourly markers before it.
        const token = this.ownerToken ?? "";
        if (this.inside ? times.includes(token) : this.journal.knows(this.displayPath, token, times)) {
            await this.journal.add(this.displayPath, token, times);
            return true;
        }
        this.log.warn(`the lock ${this.displayPath} belongs to another backupkit by now, so it was left alone`);
        return false;
    }

    /** Throw unless `since`, when we had the lock or the claim for certain, was a moment ago (see {@link NEXT_STEP_MS}). */
    private assertSoon(since: Date | null): void {
        if (since === null || Math.abs(this.now().getTime() - since.getTime()) > NEXT_STEP_MS) {
            throw new LockHeldError(
                `the lock ${this.displayPath} was left alone, because this machine slept or the connection hung half way`,
                { pid: null, hostname: null },
            );
        }
    }

    /** Delete the lock directory, whoever holds it. One attempt: see {@link DETACHED}. */
    async remove(): Promise<void> {
        const result = await this.runner(["rm", "-rf", "--", this.lockPath], DETACHED);
        if (result.exitCode !== 0) {
            throw new SnapshotStoreError(remoteFailure("lock release", result.exitCode, result.stderr));
        }
    }
}

/**
 * One remote command's failure, worded for a person: the exit code, the plain
 * reading of what the far side said, and the raw tail as evidence.
 *
 * Every one of these used to be `remote <what> failed (exit 1): <tail>`, so a
 * jail refusal, a full disk and a wrong path all arrived as an exit code and a
 * fragment of shell output. The reading comes from `ssh/classify.ts`, which
 * owns every stderr needle in this codebase.
 */
function remoteFailure(what: string, exitCode: number | null, stderr: string): string {
    const tail = sanitize(stderr).slice(-500);
    const meaning = describeRemoteStderr(tail);
    const because = meaning === null ? "" : ` - ${meaning}`;
    const said = tail === "" ? "" : ` [the server said: ${tail}]`;
    return `remote ${what} failed (exit ${exitCode ?? "signal"})${because}${said}`;
}

/** The remote `SnapshotStore` implementation over one jailed archive root. */
export class RemoteSnapshotStore implements SnapshotStore {
    /** Absolute remote archive root: the target's `destination` (POSIX), holding `<snapshot>/` directories directly. */
    private readonly root: string;

    /** The remote command seam (the real one runs through `runRemote`). */
    private readonly runner: RemoteRunner;

    /** Logger for lock warnings. */
    private readonly log: Logger;

    /** Clock, injectable for tests. */
    private readonly now: () => Date;

    /** Whether the push key is jailed - decides the listing verb (see {@link listArgv}). */
    private readonly jailed: boolean;

    /** ssh destination of the archive host, prefixed onto lock paths in messages (`""` = no prefix). */
    private readonly sshDestination: string;

    /** What this process did to this root's lock - see {@link LockJournal}. */
    private readonly journal: LockJournal;

    /** Name of the target, for the commands in messages. */
    private readonly target: string;

    /** Whether `mkdir -p -- <root>` has succeeded this process (idempotent, so a lost race just re-runs it). */
    private rootEnsured = false;

    /** Construct a store over one remote archive root. */
    constructor(
        root: string,
        runner: RemoteRunner,
        log: Logger,
        now: () => Date = () => new Date(),
        jailed = true,
        sshDestination = "",
        journal: LockJournal = processLocks,
        target = "<target>",
    ) {
        this.root = root;
        this.runner = runner;
        this.log = log;
        this.now = now;
        this.jailed = jailed;
        this.sshDestination = sshDestination;
        this.journal = journal;
        this.target = target;
    }

    /**
     * Run one remote command and throw `SnapshotStoreError` on a non-zero exit
     * OR on truncated output. `options` forwards a per-call retry override;
     * every rename below passes {@link NO_RETRY_POLICY} so a transport blip
     * cannot re-send a `mv` that already renamed on the remote.
     *
     * Why truncation is fatal here: `exec` caps captured stdout at 1 MiB and
     * keeps the HEAD (invariant 28), so an over-cap `find` listing comes back as
     * a SHORT, entirely plausible list whose newest name is months stale - and
     * nothing downstream can tell. That silently breaks the schedule (window
     * dedup compares against a stale name), points `--link-dest` at an ancient
     * base, and makes `newestUndeletable` protect the wrong snapshot, so the
     * genuinely-newest ones fall outside the deletion floor. A cut landing on a
     * `.partial` boundary is worse still: the tail is re-read as a complete
     * snapshot that does not exist. A push client drives the root over the cap
     * with jail-legal `mkdir` commands, so this must fail loudly. One check at
     * the chokepoint covers every store command (listing, promote verification,
     * `df`); a refused command costs one run, a wrong listing costs snapshots.
     */
    private async run(
        argv: readonly string[],
        what: string,
        options?: { retryPolicy?: RetryPolicy; timeoutMs?: number },
    ): Promise<ExecResult> {
        const result = await this.runner(argv, options);
        if (result.exitCode !== 0) {
            throw new SnapshotStoreError(remoteFailure(what, result.exitCode, result.stderr), {
                retriable: isArchiveBusy(result.stderr),
            });
        }
        if (result.truncated) {
            throw new SnapshotStoreError(
                `remote ${what} output was truncated at the capture cap, so ${this.root} would be judged on a ` +
                    "partial result. Fix: reduce the number of entries in the archive root - a snapshot count this " +
                    "high is not normal, so check for planted directories first",
            );
        }
        return result;
    }

    /** Ensure the archive root exists (`mkdir -p --`, once per instance). */
    private async ensureRoot(): Promise<void> {
        if (this.rootEnsured) {
            return;
        }
        await this.run(["mkdir", "-p", "--", this.root], "archive root creation");
        this.rootEnsured = true;
    }

    /**
     * All entry basenames in the root ({@link listArgv} / {@link parseListing}).
     * Remote-derived and untrusted: callers act only on names that pass the
     * snapshot regex family.
     */
    private async listEntries(): Promise<string[]> {
        await this.ensureRoot();
        const result = await this.run(listArgv(this.root, this.jailed), "listing");
        return parseListing(result.stdout, this.jailed);
    }

    /** See `SnapshotStore.tryWrite`. */
    async tryWrite(): Promise<void> {
        const probe = posix.join(this.root, WRITE_TEST);
        await this.run(["mkdir", "-p", "--", probe], "write test in the archive");
        await this.run(["rm", "-rf", "--", probe], "write test in the archive");
    }

    /** Complete snapshot names, lexically ascending. Ignores anything failing the regex. */
    async listComplete(): Promise<string[]> {
        return (await this.listEntries()).filter((name) => parseSnapshotName(name) !== null).sort();
    }

    /**
     * Sweep every `.deleting` entry, delete all but the newest `.partial`, and
     * rename that survivor to `<newName>.partial` (`mv --`, pure rename) for
     * this run to resume into. Names failing the snapshot regex family are
     * ignored and never deleted.
     */
    async claimPartial(newName: string): Promise<{ resumed: boolean }> {
        assertSnapshotName(newName);
        const entries = await this.listEntries();
        const partials = entries.filter(isPartialName).sort();
        // Garbage that will not go away must not stop the backup. One snapshot
        // holding a directory the archive account may not write into (mode 0555
        // at the source) made its `rm -rf` fail - and with it EVERY later run,
        // before a byte was sent. It is reported on every run until it is gone.
        for (const garbage of [...entries.filter(isDeletingName), ...partials.slice(0, -1)]) {
            await this.sweep(garbage);
        }
        const keep = partials.at(-1);
        if (keep === undefined) {
            return { resumed: false };
        }
        const claimed = `${newName}.partial`;
        if (keep !== claimed) {
            await this.run(
                ["mv", "--", posix.join(this.root, keep), posix.join(this.root, claimed)],
                `claim of the unfinished snapshot ${posix.join(this.root, keep)}`,
                NO_RETRY,
            );
        }
        return { resumed: true };
    }

    /** See `SnapshotStore.newestPartial`. */
    async newestPartial(): Promise<string | null> {
        return newestPartial(await this.listEntries());
    }

    /** Does nothing: the push jail has no command for it (an accepted risk, for the mode, owner and date of a file only). */
    async separatePartial(): Promise<void> {}

    /** Not known: the push jail has no command that counts the bytes of a folder. */
    async partialBytes(): Promise<null> {
        return null;
    }

    /**
     * Get this run's `<name>.partial` out of the way (see
     * `SnapshotStore.discardPartial`): rename it to `.deleting`, then delete
     * it. The rename is what matters - a directory the archive account may not
     * empty (mode 0555 at the source), or one too big to delete within the
     * command timeout, would otherwise stay the partial every later run
     * resumes, fails on, and cannot delete.
     */
    async discardPartial(name: string): Promise<void> {
        assertSnapshotName(name);
        const deleting = `${name}.deleting`;
        await this.run(
            ["mv", "--", posix.join(this.root, `${name}.partial`), posix.join(this.root, deleting)],
            "partial discard",
            NO_RETRY,
        );
        await this.sweep(deleting);
    }

    /** Delete one leftover; a failure is reported and never stops the backup. */
    private async sweep(garbage: string): Promise<void> {
        const path = posix.join(this.root, garbage);
        await this.run(["rm", "-rf", "--", path], "leftover cleanup", LONG_DELETE).catch((error) =>
            this.log.warn(`could not delete the leftover ${sanitize(garbage)}, it keeps using disk space`, {
                error: describeError(error),
                hint: `if this keeps coming back, delete ${sanitize(path)} on the backup server by hand (chmod -R u+w it first)`,
            }),
        );
    }

    /**
     * `mv -- <name>.partial <name>` (pure rename), then a post-check that the
     * rename REPLACED rather than NESTED.
     *
     * Unlike `fs.rename` (which fails ENOTEMPTY), POSIX `mv A B` with B an
     * existing directory moves A INSIDE B: if `<name>` appears between the
     * listing above and the `mv`, the finished snapshot silently lands at
     * `<name>/<name>.partial`, `mv` exits 0 and the pipeline reports success on
     * an archive that no longer holds the snapshot where it says it does. The
     * check-then-mv window cannot be closed from this side (the jail's command
     * grammar is fixed - no `mv -T`, no `[ -e ]`), so detection is the client's
     * job: one extra `find` inside the promoted directory turns a silent
     * corruption into a loud failure with the partial still on disk.
     *
     * Only SEEING the nested partial is that failure. The `mv` has succeeded, so
     * a listing that does not arrive (the link dropped) or is cut short (a
     * source with 20,000 files in its top folder) says nothing against the
     * snapshot: both used to make a saved backup a FAILED one, the second on
     * every run, and retention never ran again.
     */
    async promote(name: string): Promise<void> {
        assertSnapshotName(name);
        const entries = await this.listEntries();
        if (entries.includes(name)) {
            throw new SnapshotStoreError(`refusing to promote: complete snapshot ${name} already exists`);
        }
        if (!entries.includes(`${name}.partial`)) {
            throw new SnapshotStoreError(`no partial snapshot ${name}.partial to promote`);
        }
        const final = posix.join(this.root, name);
        try {
            await this.run(["mv", "--", posix.join(this.root, `${name}.partial`), final], "promote", NO_RETRY);
        } catch (error) {
            // The link can drop after the server did the rename: that snapshot
            // IS saved, and calling the run failed showed "not backed up" until
            // the next schedule window.
            const now = await this.listEntries().catch((): string[] => []);
            if (!now.includes(name) || now.includes(`${name}.partial`)) {
                throw error;
            }
        }
        const inside = await this.runner(listArgv(final, this.jailed)).catch((error: unknown) => {
            this.log.warn(`the snapshot ${name} is saved, but could not be looked at afterwards`, { error: describeError(error) });
            return null;
        });
        if (inside !== null && parseListing(inside.stdout, this.jailed).includes(`${name}.partial`)) {
            throw new SnapshotStoreError(
                `promote of ${name} nested instead of renaming: ${name} already existed on the remote, so the snapshot now sits at ${name}/${name}.partial - not promoted`,
            );
        }
    }

    /**
     * Two-phase delete: `mv --` to `<name>.deleting`, then `rm -rf --`.
     * Refuses non-complete names and the newest complete snapshot - where
     * "newest" means the newest GENUINELY dated one (see `newestUndeletable`),
     * so a future-dated name a jailed writer planted stays prunable instead of
     * bricking the target forever.
     *
     * Phase 1 needs no nesting post-check (unlike `promote`): if `mv` nests
     * `<name>` into a pre-existing `<name>.deleting`, phase 2's `rm -rf` still
     * removes it, which is exactly what this method was asked to do.
     */
    async remove(name: string): Promise<void> {
        assertSnapshotName(name);
        const complete = await this.listComplete();
        if (!complete.includes(name)) {
            throw new SnapshotStoreError(`${name} is not a complete snapshot`);
        }
        if (newestUndeletable(complete, this.now()) === name) {
            throw new SnapshotStoreError(`refusing to delete the newest complete snapshot ${name}`);
        }
        await this.discard(name);
    }

    /** See `SnapshotStore.removeEmpty`. A listing that fails or is cut short throws, so only a folder seen empty is deleted. */
    async removeEmpty(name: string): Promise<boolean> {
        if (!(await this.isEmpty(name))) {
            return false;
        }
        await this.discard(name);
        return true;
    }

    /** See `SnapshotStore.isEmpty`. The whole output has to match: a file whose name is a line break is a file. */
    async isEmpty(name: string): Promise<boolean> {
        assertSnapshotName(name);
        const { stdout } = await this.run(listArgv(posix.join(this.root, name), this.jailed), "look into a snapshot");
        return /^(?:\.DS_Store\n|[^\0]*\/\.DS_Store\0)?$/.test(stdout);
    }

    /** The two phases of deleting `<name>`. */
    private async discard(name: string): Promise<void> {
        const deleting = posix.join(this.root, `${name}.deleting`);
        await this.run(["mv", "--", posix.join(this.root, name), deleting], "delete phase 1 (rename)", NO_RETRY);
        await this.run(["rm", "-rf", "--", deleting], "delete phase 2 (recursive rm)", LONG_DELETE);
    }

    /**
     * One `df -Pk --` through the store's `run()` chokepoint, parsed into the
     * two columns anything here can want: POSIX prints
     * `Filesystem 1024-blocks Used Available Capacity Mounted-on`, so the
     * percent token anchors both - total at `pctIndex - 3`, available at
     * `pctIndex - 1`. Shape-validated; garbage is refused, never guessed at
     * (security invariant 9).
     *
     * ONE parser, because there were two: this one and a hand-rolled copy in
     * the engine that read the total column. They agreed on the arithmetic and
     * differed on everything that matters - the engine's ran outside `run()`,
     * so it read no `truncated` flag and carried no shutdown signal.
     */
    private async df(): Promise<{ totalBytes: number; freeBytes: number }> {
        await this.ensureRoot();
        const result = await this.run(["df", "-Pk", "--", this.root], "free-space query");
        const lines = result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "");
        const malformed = new SnapshotStoreError(
            `unexpected df output from remote for ${this.root}: ${sanitize(result.stdout).slice(0, 200)}`,
        );
        if (lines.length < 2) {
            throw malformed;
        }
        const tokens = lines[lines.length - 1].split(/\s+/);
        const pctIndex = tokens.findIndex((token) => /^[0-9]+%$/.test(token));
        if (pctIndex < 4) {
            throw malformed;
        }
        /**
         * One column as bytes. The digit test alone has no length bound: a
         * hostile `df` answering 400 digits parses to Infinity, and
         * `Infinity * 1024 >= anything` makes the disk guard pass
         * unconditionally. The safe-integer bound is the check.
         */
        const column = (offsetBeforePct: number): number => {
            const raw = tokens[pctIndex - offsetBeforePct];
            // A BSD counts what it keeps back for root: a disk with less than that has fewer than 0 for the others.
            const kib = Math.max(0, Number(raw));
            if (raw === undefined || !/^-?[0-9]+$/.test(raw) || !Number.isSafeInteger(kib * 1024)) {
                throw malformed;
            }
            return kib * 1024;
        };
        return { totalBytes: column(3), freeBytes: column(1) };
    }

    /** Free bytes on the remote archive filesystem: `df -Pk --`'s "Available" column. */
    async freeBytes(): Promise<number> {
        return (await this.df()).freeBytes;
    }

    /**
     * Total bytes of the remote archive filesystem: `df -Pk --`'s
     * "1024-blocks" column. Only the percent `minFree` floor needs it, and that
     * floor degrades to 0 when it is unknown - but "unknown" here means the
     * remote answered something that is not a df table, not that the remote is
     * unreachable. A transport failure, a non-zero exit or a TRUNCATED answer
     * throws, exactly as it does for `freeBytes`: a capped listing is a partial
     * result and acting on one is how a cap turns a crash into silent
     * corruption (invariant 33).
     */
    async totalBytes(): Promise<number | null> {
        return (await this.df()).totalBytes;
    }

    /**
     * Free inodes: always null for a push store. The jailed surface answers
     * `df -Pk --`, whose POSIX output has no inode columns, and the jail's
     * command grammar is an exact string match - a client cannot ask for
     * `df -Pi`. The disk guard skips its inode half rather than guess.
     */
    async freeInodes(): Promise<number | null> {
        return null;
    }

    /** Run `fn` under the store-root lock (structural release; spec section 6). */
    async withLock<T>(fn: () => Promise<T>): Promise<T> {
        await this.ensureRoot();
        return withLockScope(
            new RemoteLockBackend(this.root, this.runner, this.log, this.now, this.jailed, this.sshDestination, this.journal, this.target),
            this.log,
            fn,
            this.journal,
            this.now,
        );
    }

    /** Clear a leaked lock; a live one is reported and left alone without `force`. */
    async unlock(force: boolean): Promise<UnlockOutcome> {
        await this.ensureRoot();
        return forceUnlock(
            new RemoteLockBackend(this.root, this.runner, this.log, this.now, this.jailed, this.sshDestination, this.journal, this.target),
            force,
            this.journal,
            this.now,
        );
    }
}
