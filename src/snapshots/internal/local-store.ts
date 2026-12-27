/**
 * The local (pull-mode) snapshot store: `node:fs/promises` against the archive
 * root - the target's `destination` itself. Completeness is purely name-based; every
 * destructive operation acts only on names matching the single snapshot-name
 * regex or its `.partial`/`.deleting` forms (security invariant 6), promote is
 * one atomic `rename`, delete is two-phase (`.deleting` rename then recursive
 * rm), and the newest complete snapshot is never deletable (invariant 7).
 */

import { randomUUID } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { describeError, SnapshotStoreError } from "../../shared/errors.js";
import { formatUtc } from "../../shared/format.js";
import type { Logger } from "../../shared/logger.js";
import { sanitize } from "../../shared/sanitize.js";
import { isDeletingName, isPartialName, newestPartial, parseSnapshotName, WRITE_TEST } from "../../shared/snapshot-name.js";
import type { SnapshotStore } from "../store.js";
import { newestUndeletable } from "../types.js";
import {
    clockIsBehind,
    forceUnlock,
    isElsewhere,
    isPidAlive,
    isPidRecycled,
    LOCAL_META,
    lostLock,
    startTime,
    timesOf,
    withLockScope,
    type LockBackend,
    type LockInspection,
    type LockMeta,
    type UnlockOutcome,
} from "./lock.js";

/** Name of the lock directory inside a store root. */
const LOCK_DIR_NAME = ".backupkit.lock";

/**
 * Grace window for a lock directory whose meta is missing or unparseable: a
 * lock younger than this (dir mtime) is assumed held - its creator may simply
 * not have written the meta yet (the mkdir and the meta write are two steps) -
 * so a contender can never steal a freshly won lock. Older than this,
 * unparseable meta = stale (spec section 6).
 */
const META_GRACE_MS = 30_000;

/**
 * Staleness TTL for a lock held by ANOTHER host (shared archive): 24 hours,
 * matching the remote store. A foreign holder's pid says nothing here, so time
 * is the only honest signal - the price is that a crashed foreign holder blocks
 * this target for up to a day, which is strictly better than two pipelines
 * writing one archive root.
 */
const FOREIGN_LOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** A folder with a longer path than this moves up before it is deleted: any name below it still fits in the 1023 bytes of a Mac, where one has 255 letters of up to 3 bytes. */
const DEEP_BYTES = 250;

/** `name` in the folder `dir`, as the bytes that the disk has for it. */
function below(dir: Buffer, name: Buffer | string): Buffer {
    return Buffer.concat([dir, Buffer.from("/"), typeof name === "string" ? Buffer.from(name) : name]);
}

/**
 * What is in the folder `dir`, never followed. By their bytes, because a Linux takes any: read as text, a name of an old file
 * server that is not UTF-8 is another name, and there is no such file. The unfinished snapshot with one was thrown away
 * before every pass, and over a link that drops no big day was ever saved. A name and a path of the same kind,
 * because Node takes no other pair on a disk that does not say what is a folder.
 */
async function childrenOf(dir: Buffer): Promise<{ name: Buffer; path: Buffer; isFolder: boolean }[]> {
    const found = await readdir(dir, { withFileTypes: true, encoding: "buffer" });
    return found.map((entry) => ({ name: entry.name, path: below(dir, entry.name), isFolder: entry.isDirectory() }));
}

/**
 * Delete a directory and everything in it, also what cannot be deleted as it
 * is. Without that, no old snapshot was ever freed:
 *
 * - A folder this user may not write to (mode 0555, a Go module cache) comes
 *   into the archive as it is without root and extended attributes, and then
 *   nothing in it can be deleted. It gets another mode.
 * - macOS 15 on exFAT lists a name with an accent in another way than it was
 *   written, and says there is no such file when that name is to be deleted.
 *   Renaming works, so it gets another name.
 * - A path that rsync wrote from inside its folder can be too long from the top
 *   (1023 bytes on a Mac). A folder that deep moves up, to right below `root`.
 */
async function removeTree(root: string | Buffer): Promise<void> {
    const remove = () => rm(root, { recursive: true, force: true });
    await remove().catch(async (error) => {
        if (!["EACCES", "ENOTEMPTY", "ENAMETOOLONG"].includes(errnoCode(error) ?? "")) {
            throw error;
        }
        let renamed = 0;
        const top = Buffer.from(root);
        const todo: Buffer[] = [top];
        for (let dir = todo.pop(); dir !== undefined; dir = todo.pop()) {
            // Folders only: a file can share its inode with a snapshot that
            // stays. One that cannot be changed is what the second try reports.
            await chmod(dir, 0o700).catch(() => undefined);
            for (const entry of await childrenOf(dir).catch(() => [])) {
                let { path } = entry;
                if (!entry.name.equals(Buffer.from(entry.name.toString().normalize("NFC")))) {
                    const plain = below(dir, `.deleting-${(renamed += 1)}`);
                    path = await rename(path, plain).then(() => plain, () => path);
                }
                if (entry.isFolder) {
                    if (path.length > DEEP_BYTES) {
                        // Its own mode decides as well, because its `..` changes.
                        await chmod(path, 0o700).catch(() => undefined);
                        const up = below(top, `.deleting-${(renamed += 1)}`);
                        path = await rename(path, up).then(() => up, () => path);
                    }
                    todo.push(path);
                }
            }
        }
        await remove();
    });
}

/** Throw unless `name` is a valid snapshot name (the codec form). */
function assertSnapshotName(name: string): void {
    if (parseSnapshotName(name) === null) {
        throw new SnapshotStoreError(`invalid snapshot name "${sanitize(name)}"`);
    }
}

/**
 * Take every file out of the unfinished snapshot `dir` that a finished one has as
 * well, which `--link-dest` put there: to write to it would be to write to that one
 * too. The next run links them again without copying a byte, and what is left is what
 * it had already copied. Throws when a folder cannot be read or changed: unknown is
 * not the same as safe.
 *
 * It takes them by their link count, one name at a time. A file that has all of its names in here (`names`, see `within`),
 * because the source has them, stays: a pass that links nothing sent it again once per name, and on a fairly full disk no run
 * came to its end. Without `names` one of its names stays.
 *
 * A folder with a path in it that is too long for this process, which rsync can write from inside that folder, goes as a whole. The
 * whole unfinished snapshot went, before every pass, and over a link that drops no run ever came further.
 *
 * With a million files it takes longer than a service gets to stop, so `signal` ends it, by a throw.
 *
 * Every stat here is an `lstat` and every type test comes from `readdir`'s own
 * dirent, so nothing inside the tree is ever followed: a symlink is counted as
 * the link, not as whatever it points at, and a symlinked subdirectory
 * is not recursed into. `dir` ITSELF is still followed by this `readdir` - which
 * is exactly why the caller lstats the partial for a symlink BEFORE getting here.
 */
async function unshare(dir: Buffer, names: Map<bigint, number>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    /** As its owner, who may not always write into a folder with the mode of the source. A folder has no second name. */
    const opened = async <T>(work: () => Promise<T>): Promise<T> =>
        work().catch(async (error: unknown) => {
            if (errnoCode(error) !== "EACCES") {
                throw error;
            }
            await chmod(dir, 0o700);
            return work();
        });
    for (const { path, isFolder } of await opened(() => childrenOf(dir))) {
        if (isFolder) {
            await unshare(path, names, signal).catch(async (error: unknown) => {
                if (errnoCode(error) !== "ENAMETOOLONG") {
                    throw error;
                }
                await opened(() => removeTree(path));
                // Some of the names that were counted are gone, and a file of a finished snapshot passed for one that is only in here.
                names.clear();
            });
            continue;
        }
        const { ino, nlink } = await opened(() => lstat(path, { bigint: true }));
        const inside = names.get(ino) ?? 0;
        if (nlink > 1n && nlink > inside) {
            await opened(() => unlink(path));
            names.set(ino, inside - 1);
        }
    }
}

/** What `within` counts. */
interface Within {
    /** Per file with several names (its inode number) how many of them are in the folder. */
    names: Map<bigint, number>;
    /** The bytes on disk of the files that have no name anywhere else: what deleting the folder would free. */
    bytes: number;
}

/** Count the names in `dir`, and add them to `found`. It changes nothing: a folder that may not be read counts for nothing. */
async function within(dir: Buffer, signal?: AbortSignal, found: Within = { names: new Map(), bytes: 0 }): Promise<Within> {
    signal?.throwIfAborted();
    for (const { path, isFolder } of await childrenOf(dir).catch(() => [])) {
        if (isFolder) {
            await within(path, signal, found);
            continue;
        }
        const { ino, nlink, blocks } = await lstat(path, { bigint: true }).catch(() => ({ ino: 0n, nlink: 0n, blocks: 0n }));
        const inside = (found.names.get(ino) ?? 0) + 1;
        if (nlink > 1n) {
            found.names.set(ino, inside);
        }
        found.bytes += BigInt(inside) === nlink ? Number(blocks) * 512 : 0;
    }
    return found;
}

/** Narrow an unknown error to its errno code, or null. */
function errnoCode(error: unknown): string | null {
    return typeof error === "object" && error !== null && typeof (error as NodeJS.ErrnoException).code === "string"
        ? ((error as NodeJS.ErrnoException).code as string)
        : null;
}

/**
 * What the `scope` of every lock this copy of the module takes begins with. The
 * pid is not enough for that: a worker thread has the same one, and a copy of
 * this module, with a list of running scopes, of its own.
 */
const SCOPE_PREFIX = `${randomUUID()}/`;

/** The scopes that hold a lock right now (see `LocalLockBackend.scope`), of every engine in this process. */
const running = new Set<string>();

/** Name prefix of the numbered entries that claim a stale local lock (see `LocalLockBackend.takeOver`). */
const CLAIM_PREFIX = "takeover-";

/** A folder that `LocalLockBackend.diskNow` made, with nothing but such a name. */
const PROBE_NAME = /^\.backupkit\.lock\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** How old such a folder is when whoever made it is surely gone. It is there for a few milliseconds. */
const PROBE_LEFT_MS = 24 * 60 * 60_000;

/**
 * Local lock primitives: atomic `fs.mkdir` (fails EEXIST on a pre-planted
 * symlink too), a JSON meta file written 0600, and pid-liveness plus
 * pid-start-time staleness (unparseable meta = stale).
 */
class LocalLockBackend implements LockBackend {
    /** Absolute path of the lock directory. */
    readonly lockPath: string;

    /** Clock used for the meta's createdAt. */
    private readonly now: () => Date;

    /**
     * The lock the last `inspect()` judged, or null when it saw none: its inode,
     * whether it is a directory, when it last changed, and its meta text (null
     * when unreadable).
     */
    private inspected: { ino: number; directory: boolean; mtimeMs: number; meta: string | null } | null = null;

    /** The number of the claim this backend took the lock over with, or 0 when it made the lock itself. */
    private claimed = 0;

    /** Every meta text this backend has written or taken over, so that it can tell its own lock from the next holder's. */
    private readonly written = new Set<string>();

    /**
     * Names this one hold of the lock in its meta. The pid alone says "still
     * running" about a lock that a daemon could not release, because its disk was
     * unplugged in the middle of a run: it kept itself out for as long as it lived.
     */
    private readonly scope = SCOPE_PREFIX + randomUUID();

    /** Name of the target, for the commands in messages. */
    private readonly target: string;

    /** Construct the backend for one store root. */
    constructor(root: string, now: () => Date, target: string) {
        this.lockPath = join(root, LOCK_DIR_NAME);
        this.now = now;
        this.target = target;
    }

    /** Atomically create the lock directory; false on EEXIST. */
    async tryAcquire(): Promise<boolean> {
        try {
            await mkdir(this.lockPath);
            return true;
        } catch (error) {
            if (errnoCode(error) === "EEXIST") {
                return false;
            }
            throw error;
        }
    }

    /**
     * Write the holder meta file (0600) inside the lock directory, unless
     * the lock is somebody else's by now: 30 seconds without a meta make it
     * free for the taking, and this process can have been suspended for longer.
     * That is looked up last, right before the rename. Whoever took it can be done
     * with it too, and then the lock is gone. Not so when the whole archive is.
     */
    async writeMeta(): Promise<void> {
        const meta: LockMeta = {
            pid: process.pid,
            ...(await startTime(process.pid)),
            hostname: hostname(),
            createdAt: this.now().toISOString(),
            scope: this.scope,
        };
        // tmp + rename: `refresh` rewrites it under a contender that may be
        // reading. A name of its own: two that write at the same moment would
        // rename each other's text, and the holder's meta then names the other one.
        const path = join(this.lockPath, LOCAL_META);
        const tmp = `${path}.${randomUUID()}`;
        const text = JSON.stringify(meta);
        try {
            await writeFile(tmp, text, { mode: 0o600 });
            if (await this.changedHands()) {
                throw lostLock(this.lockPath);
            }
            this.written.add(text);
            running.add(this.scope);
            await rename(tmp, path);
        } catch (error) {
            if (errnoCode(error) === "ENOENT" && (await stat(dirname(this.lockPath)).catch(() => null)) !== null) {
                throw lostLock(this.lockPath);
            }
            throw error;
        }
    }

    /** Move `createdAt` to now, for a contender on another host that has only the TTL to go by. */
    refresh(): Promise<void> {
        return this.writeMeta();
    }

    /**
     * Whether the lock shows a meta that is not ours: this machine slept, and
     * another backupkit rightly took the lock over. That one may not have written
     * its meta yet, so until ours is in the lock a claim later than ours says the
     * same. Afterwards it does not: whoever comes late leaves one in a live lock.
     * No readable meta is no proof of that, and a lock of ours that is left behind
     * keeps every other process out for as long as this one lives.
     */
    private async changedHands(): Promise<boolean> {
        const text = await this.metaText();
        return (text !== null && !this.written.has(text)) || (!running.has(this.scope) && (await this.lastClaim()) > this.claimed);
    }

    /**
     * Staleness judgement: a non-directory lock path (planted symlink), an
     * unreadable/unparseable meta, a dead pid, or a live pid whose start time
     * mismatches the recorded one (recycled pid) are all stale. So is a lock of
     * this very process that no run in it holds any more. A live pid
     * with a matching (or currently unverifiable) start time is live
     * contention. A lock whose meta names a DIFFERENT host, or records no start
     * time to verify, is judged on its age - see `byAge`. So is one that a push took,
     * which has no meta but names of times in it: after 30 seconds it passed for one that
     * was left behind, and two runs wrote into one snapshot, which was saved as a good one.
     * One whose meta this user may not read is held: unknown is not stale.
     */
    async inspect(): Promise<LockInspection> {
        const stale = (detail: string): LockInspection => ({ stale: true, pid: null, hostname: null, detail });
        // A lock with missing/unparseable meta is stale - unless it is younger
        // than the grace window, in which case its creator may simply not have
        // written the meta yet and the lock is assumed held. Math.abs: one dated in
        // the future, by a clock that was ahead, was young until that date.
        const unparseable = async (mtimeMs: number, detail: string): Promise<LockInspection> =>
            Math.abs((await this.diskNow()) - mtimeMs) < META_GRACE_MS
                ? { stale: false, pid: null, hostname: null, detail: `${detail} (young lock, assuming held)` }
                : stale(detail);
        let stats;
        try {
            stats = await lstat(this.lockPath);
        } catch {
            // Released between the mkdir and this look. No stale lock: a warning
            // said that one was removed, after every backup that ended just then.
            this.inspected = null;
            return { ...stale("lock disappeared"), absent: lostLock(this.lockPath) };
        }
        const text = await this.metaText();
        this.inspected = { ino: stats.ino, directory: stats.isDirectory(), mtimeMs: stats.mtimeMs, meta: text };
        if (!stats.isDirectory()) {
            return stale("lock path is not a directory");
        }
        // Another user of this machine wrote it, and that backup can be running
        // right now. It was called stale, and the run FAILED on the takeover.
        const denied = await access(join(this.lockPath, LOCAL_META), constants.R_OK).then(
            () => false,
            (error: unknown) => errnoCode(error) === "EACCES",
        );
        if (denied) {
            const whose = `taken by another user, uid ${stats.uid}; if that run is gone, that user or root can clear the lock with \`backupkit unlock ${this.target}\``;
            return { stale: false, pid: null, hostname: null, detail: whose };
        }
        /** Judge a holder that this machine cannot look up by its last sign of life, that long ago. */
        const byAge = async (detail: string, ageMs: number, pid: number | null, host: string | null): Promise<LockInspection> => {
            // Math.abs: a future-dated one (the holder's clock is wrong) must
            // not make the TTL unreachable and the lock permanent.
            const expired = Math.abs(ageMs) > FOREIGN_LOCK_TTL_MS;
            const behind = expired ? clockIsBehind(await readdir(dirname(this.lockPath)), new Date(), this.target) : null;
            return expired && behind === null
                ? stale(`${detail}, past the 24h TTL`)
                : { stale: false, pid, hostname: host, detail: behind === null ? detail : `${detail}; ${behind}` };
        };
        if (text === null) {
            const times = timesOf(await readdir(this.lockPath).catch(() => [])).map((name) => (parseSnapshotName(name) as Date).getTime());
            if (times.length > 0) {
                const ages = times.map((at) => Date.now() - at).sort((a, b) => Math.abs(a) - Math.abs(b));
                return byAge(`held by a push from another machine, since ${formatUtc(new Date(Math.min(...times)))}`, ages[0], null, null);
            }
        }
        let meta: LockMeta;
        try {
            meta = JSON.parse(text ?? "") as LockMeta;
        } catch {
            return unparseable(stats.mtimeMs, "unreadable lock meta");
        }
        if (!Number.isInteger(meta.pid) || meta.pid <= 0) {
            return unparseable(stats.mtimeMs, "unparseable lock meta");
        }
        if (typeof meta.scope === "string" && meta.scope.startsWith(SCOPE_PREFIX) && !running.has(meta.scope)) {
            return stale("an earlier run of this process could not release it");
        }
        const holderHost = typeof meta.hostname === "string" ? sanitize(meta.hostname) : null;
        const created = Date.parse(typeof meta.createdAt === "string" ? meta.createdAt : "");
        const ageMs = Date.now() - (Number.isNaN(created) ? stats.mtimeMs : created);
        // A pid probe only proves something about the LOCAL process table. On a
        // shared archive (NFS/SMB, or two containers sharing a volume with
        // separate pid namespaces) another host's LIVE pid is very likely dead
        // or recycled here, and declaring its lock stale removes it - after
        // which claimPartial reaps that host's in-flight (or finished-but-
        // unpromoted) snapshot. A foreign holder is therefore judged on time
        // alone, with the same 24 h TTL the remote backend uses. Two containers
        // can have one hostname, so the name being ours is not enough.
        if (holderHost !== null && holderHost !== hostname()) {
            return byAge(`held by pid ${meta.pid} on another host (${holderHost})`, ageMs, meta.pid, holderHost);
        }
        if (await isElsewhere(meta)) {
            return byAge(`held by pid ${meta.pid} in another container`, ageMs, meta.pid, holderHost);
        }
        if (!isPidAlive(meta.pid)) {
            return stale(`holder pid ${meta.pid} is dead`);
        }
        if (typeof meta.pidStartTime !== "string" || meta.pidStartTime === "") {
            // `ps` did not answer the holder in time. Its pid is alive, so this
            // is a running backup until its refreshes stop.
            return byAge(`pid ${meta.pid}, start time unknown`, ageMs, meta.pid, holderHost);
        }
        if (await isPidRecycled(meta.pid, meta)) {
            return stale(`pid ${meta.pid} was recycled`);
        }
        if (process.platform === "linux" && (await startTime(meta.pid)).pidStartTime === null) {
            // One that hides the processes of other users (`hidepid`): after a power cut this can be one of theirs. On a Mac that has
            // just woken up `ps` can be too slow, and the lock of a run that had slept for a day was taken.
            return byAge(`pid ${meta.pid}, start time cannot be looked up`, ageMs, meta.pid, holderHost);
        }
        return {
            stale: false,
            pid: meta.pid,
            hostname: holderHost,
            detail: `pid ${meta.pid}${holderHost === null ? "" : ` on ${holderHost}`}`,
        };
    }

    /**
     * Remove the lock, unless it changed hands. This hold of it is over in any
     * case, but only then: another run in this process that finds the lock of a
     * scope that is not running any more takes it, and did so while it was being
     * deleted.
     */
    async release(): Promise<void> {
        try {
            if (!(await this.changedHands())) {
                await this.remove();
            }
        } finally {
            running.delete(this.scope);
        }
    }

    /** Remove the lock directory (a planted symlink is unlinked, never followed). */
    async remove(): Promise<void> {
        await rm(this.lockPath, { recursive: true, force: true });
    }

    /** The meta file as it is on disk, or null when it cannot be read. */
    private metaText(): Promise<string | null> {
        return readFile(join(this.lockPath, LOCAL_META), "utf8").catch(() => null);
    }

    /** The highest number that a claim on the lock has (see `takeOver`), or 0 without one. */
    private async lastClaim(): Promise<number> {
        const claims = (await readdir(this.lockPath))
            .filter((name) => name.startsWith(CLAIM_PREFIX))
            .map((name) => Number(name.slice(CLAIM_PREFIX.length)))
            .filter(Number.isSafeInteger);
        return Math.max(0, ...claims);
    }

    /**
     * What time it is for whoever put the times on this disk. A file server uses
     * its own clock, and with one 40 seconds behind ours a claim made just now
     * looked old enough to be passed over. Read from a folder made for it, next to
     * the lock: in it, every look would make the lock a young one again. Where
     * that folder cannot be made our own clock has to do, and a takeover fails
     * with the reason.
     */
    private async diskNow(): Promise<number> {
        const probe = `${this.lockPath}.${randomUUID()}`;
        try {
            await mkdir(probe);
            const { mtimeMs } = await lstat(probe);
            // What is left behind here is swept later (`PROBE_NAME`).
            await rmdir(probe).catch(() => undefined);
            return mtimeMs;
        } catch {
            return Date.now();
        }
    }

    /**
     * Claim the stale lock with a `mkdir` inside it and keep it: the winner's
     * own meta then replaces the dead holder's. The claims are numbered because
     * a winner can die before it writes that meta - once its claim is older than
     * the grace window, the next number is up for grabs, again for one contender
     * only. They go with the lock when it is released.
     *
     * After winning, the lock must still be the one that was judged. If the
     * whole takeover AND release of another contender fitted in between, this
     * claim sits in somebody's live lock, where it does no harm.
     */
    async takeOver(): Promise<boolean> {
        const seen = this.inspected;
        if (seen === null) {
            return this.tryAcquire();
        }
        if (!seen.directory) {
            // A planted file or symlink. `unlink` refuses a directory, so a real
            // lock that took its place in the meantime survives this.
            return unlink(this.lockPath).then(
                () => this.tryAcquire(),
                () => false,
            );
        }
        try {
            const last = await this.lastClaim();
            if (last > 0) {
                const { mtimeMs } = await lstat(join(this.lockPath, `${CLAIM_PREFIX}${last}`));
                if (Math.abs((await this.diskNow()) - mtimeMs) < META_GRACE_MS) {
                    return false;
                }
            }
            await mkdir(join(this.lockPath, `${CLAIM_PREFIX}${last + 1}`));
            this.claimed = last + 1;
        } catch (error) {
            if (["EEXIST", "ENOENT", "ENOTDIR"].includes(errnoCode(error) ?? "")) {
                return false;
            }
            throw error;
        }
        const ino = await lstat(this.lockPath).then(
            (stats) => stats.ino,
            () => null,
        );
        if (ino !== seen.ino || (await this.metaText()) !== seen.meta) {
            return false;
        }
        this.written.add(seen.meta ?? "");
        return true;
    }
}

/** The local `SnapshotStore` implementation over one archive root directory. */
export class LocalSnapshotStore implements SnapshotStore {
    /** Absolute archive root: the target's `destination`, holding `<snapshot>/` directories directly. */
    private readonly root: string;

    /** Logger for lock warnings. */
    private readonly log: Logger;

    /** Clock, injectable for tests. */
    private readonly now: () => Date;

    /** Name of the target, for the commands in messages. */
    private readonly target: string;

    /** Construct a store over one archive root. */
    constructor(root: string, log: Logger, now: () => Date = () => new Date(), target = "<target>") {
        this.root = root;
        this.log = log;
        this.now = now;
        this.target = target;
    }

    /** All entry names in the root, or [] when the root does not exist yet. */
    private async entries(): Promise<string[]> {
        try {
            return await readdir(this.root);
        } catch (error) {
            if (errnoCode(error) === "ENOENT") {
                return [];
            }
            throw error;
        }
    }

    /** Complete snapshot names, lexically ascending. Ignores anything failing the regex. */
    async listComplete(): Promise<string[]> {
        return (await this.entries()).filter((name) => parseSnapshotName(name) !== null).sort();
    }

    /**
     * Sweep every `.deleting` entry (crash artifacts of a two-phase delete),
     * delete all but the newest `.partial`, and rename that survivor to
     * `<newName>.partial` for this run to resume into. Names failing the
     * snapshot regex family are never touched, but for the empty folders of
     * backupkits that were killed while they asked the disk for the time.
     *
     * A survivor that is a SYMLINK is discarded instead of resumed, and one that
     * shares files with a finished snapshot loses those first (`unshare`; security
     * invariant 7: a snapshot is
     * immutable once promoted, and a run's destination never leaves the archive).
     * `--link-dest` hardlinks unchanged files into the previous snapshot, so
     * resuming into such a partial lets rsync's attribute-only update path
     * (same size and mtime, different mode or uid) `chmod`/`chown` THROUGH the
     * link and mutate the already-promoted snapshot. It used to be discarded as a
     * whole, and a source with more new files than one run can copy, on a laptop that is
     * online for an hour a day, never got another backup: every run began again.
     * While the archive holds no complete snapshot there is nothing to mutate, and
     * a link in it is one of the SOURCE's own.
     */
    async claimPartial(newName: string, signal?: AbortSignal): Promise<{ resumed: boolean }> {
        assertSnapshotName(newName);
        const entries = await this.entries();
        const partials = entries.filter(isPartialName).sort();
        // Garbage that will not go away must not stop the backup (same rule as
        // the remote store): it is reported on every run until it is removed.
        for (const garbage of [...entries.filter(isDeletingName), ...partials.slice(0, -1)]) {
            await this.sweep(garbage);
        }
        for (const probe of entries.filter((name) => PROBE_NAME.test(name)).map((name) => join(this.root, name))) {
            const { mtimeMs } = await lstat(probe).catch(() => ({ mtimeMs: Infinity }));
            if (Date.now() - mtimeMs > PROBE_LEFT_MS) {
                // `rmdir` only: with anything in it, it is not ours.
                await rmdir(probe).catch(() => undefined);
            }
        }
        const keep = partials.at(-1);
        if (keep === undefined) {
            return { resumed: false };
        }
        const keepPath = join(this.root, keep);
        // lstat, never stat: the survivor becomes THIS run's rsync destination
        // and the transfer argv carries `--delete --force`, so a `<snap>.partial`
        // SYMLINK planted by anyone who can write the archive root aims that
        // delete at the link's target, outside the archive - and `promote` would
        // then rename the link to the snapshot name, so the "snapshot" is a link
        // and the data lives outside the archive entirely. `unshare` below cannot
        // catch it: its `readdir` FOLLOWS the link, and finds an
        // ordinary tree. Discarded rather than fatal, because
        // a hard error here would fail the target every 30 s. (The push side
        // gets this from the jail script's `check_no_symlink_prefix`, invariant
        // 15; the local/pull store had no equivalent.)
        if ((await lstat(keepPath)).isSymbolicLink()) {
            this.log.warn(
                `discarding the unfinished snapshot ${sanitize(keep)} - it is a symlink, not a directory, so it is not ours; starting fresh`,
                { unfinished: keep },
            );
            // No `recursive`: unlink the link itself, never walk into its target.
            await rm(keepPath, { force: true });
            return { resumed: false };
        }
        // One name of each file: the source can have given two names files of their own since, and rsync leaves one file with
        // two names as it is. It links the names that still belong together without sending a byte.
        if (!(await this.separate(keep, entries, true, signal))) {
            return { resumed: false };
        }
        const claimed = `${newName}.partial`;
        if (keep !== claimed) {
            await rename(join(this.root, keep), join(this.root, claimed));
        }
        return { resumed: true };
    }

    /**
     * `unshare` the unfinished snapshot `partial`, when there is a finished one among `entries`. Discards it, and returns false, when
     * that fails. `alone`: also take out every name but one of what only this one has.
     */
    private async separate(partial: string, entries: string[], alone: boolean, signal?: AbortSignal): Promise<boolean> {
        if (!entries.some((name) => parseSnapshotName(name) !== null)) {
            return true;
        }
        try {
            const dir = Buffer.from(join(this.root, partial));
            await unshare(dir, alone ? new Map() : (await within(dir, signal)).names, signal);
            return true;
        } catch (error) {
            // A stop: the next run does the rest.
            signal?.throwIfAborted();
            this.log.warn(
                `discarding the unfinished snapshot ${sanitize(partial)} - it shares files with a completed one, and resuming it could corrupt that backup; starting fresh`,
                { unfinished: partial, error: describeError(error) },
            );
            await this.setAside(partial);
            return false;
        }
    }

    /** See `SnapshotStore.tryWrite`. With a file in it: on a full disk there can be room for a folder. */
    async tryWrite(): Promise<void> {
        const probe = join(this.root, WRITE_TEST);
        await mkdir(probe, { recursive: true });
        try {
            await writeFile(join(probe, "test"), Buffer.alloc(4096));
        } finally {
            await removeTree(probe);
        }
    }

    /** See `SnapshotStore.separatePartial`. Nothing to do when there is no such one (yet). */
    async separatePartial(name: string, signal?: AbortSignal): Promise<void> {
        assertSnapshotName(name);
        const entries = await this.entries();
        if (entries.includes(`${name}.partial`)) {
            await this.separate(`${name}.partial`, entries, false, signal);
        }
    }

    /** See `SnapshotStore.newestPartial`. */
    async newestPartial(): Promise<string | null> {
        return newestPartial(await this.entries());
    }

    /** See `SnapshotStore.partialBytes`. */
    async partialBytes(name: string, signal?: AbortSignal): Promise<number> {
        assertSnapshotName(name);
        return (await within(Buffer.from(join(this.root, `${name}.partial`)), signal)).bytes;
    }

    /** Delete this run's `<name>.partial` (see `SnapshotStore.discardPartial`). */
    async discardPartial(name: string): Promise<void> {
        assertSnapshotName(name);
        await this.setAside(`${name}.partial`);
    }

    /**
     * Get a partial out of the way: rename it to `.deleting`, then delete it.
     * The rename is what matters - a directory this user may not empty would
     * otherwise stay the partial every later run resumes, fails on, and cannot
     * delete.
     */
    private async setAside(partial: string): Promise<void> {
        const deleting = partial.replace(/partial$/, "deleting");
        await rename(join(this.root, partial), join(this.root, deleting));
        await this.sweep(deleting);
    }

    /** Delete one leftover; a failure is reported and never stops the backup. */
    private async sweep(garbage: string): Promise<void> {
        await removeTree(join(this.root, garbage)).catch((error) =>
            this.log.warn(`could not delete the leftover ${sanitize(garbage)}, it keeps using disk space`, {
                error: describeError(error),
                hint: `delete ${sanitize(join(this.root, garbage))} by hand`,
            }),
        );
    }

    /** Atomic rename `<name>.partial` -> `<name>`; the destination must not pre-exist. */
    async promote(name: string): Promise<void> {
        assertSnapshotName(name);
        const final = join(this.root, name);
        try {
            await stat(final);
            throw new SnapshotStoreError(`refusing to promote: complete snapshot ${name} already exists`);
        } catch (error) {
            if (errnoCode(error) !== "ENOENT") {
                throw error;
            }
        }
        try {
            await rename(join(this.root, `${name}.partial`), final);
        } catch (error) {
            if (errnoCode(error) === "ENOENT") {
                throw new SnapshotStoreError(`no partial snapshot ${name}.partial to promote`);
            }
            throw error;
        }
    }

    /**
     * Two-phase delete: rename to `<name>.deleting`, then recursive rm (a
     * crash in between leaves an invisible `.deleting` swept next run).
     * Refuses non-complete names and the newest complete snapshot - where
     * "newest" means the newest GENUINELY dated one (see `newestUndeletable`),
     * so a future-dated name planted next to real history stays prunable
     * instead of bricking the target forever.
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
        const deleting = join(this.root, `${name}.deleting`);
        await rename(join(this.root, name), deleting);
        await removeTree(deleting);
    }

    /** See `SnapshotStore.removeEmpty`: `rmdir` refuses a folder with anything in it. */
    async removeEmpty(name: string): Promise<boolean> {
        // Not through a symlink: that `.DS_Store` is in somebody else's folder.
        if (!(await this.isEmpty(name)) || !(await lstat(join(this.root, name))).isDirectory()) {
            return false;
        }
        await rm(join(this.root, name, ".DS_Store"), { force: true });
        return rmdir(join(this.root, name)).then(
            () => true,
            (error: unknown) => {
                if (["ENOTEMPTY", "EEXIST"].includes(errnoCode(error) ?? "")) {
                    return false;
                }
                throw error;
            },
        );
    }

    /** See `SnapshotStore.isEmpty`. */
    async isEmpty(name: string): Promise<boolean> {
        assertSnapshotName(name);
        const entries = await readdir(join(this.root, name), { withFileTypes: true });
        return entries.every((entry) => entry.name === ".DS_Store" && entry.isFile());
    }

    /** Free bytes on the archive filesystem via statfs (bavail * bsize). */
    async freeBytes(): Promise<number> {
        try {
            const stats = await statfs(this.root);
            return stats.bavail * stats.bsize;
        } catch (error) {
            throw new SnapshotStoreError(`statfs failed for ${this.root}: ${describeError(error)}`);
        }
    }

    /**
     * Total bytes of the archive filesystem via the same statfs
     * (`blocks * bsize`), or null when statfs cannot answer - the percent
     * `minFree` floor then degrades to 0 and the caller logs it once. Null is
     * "cannot know", never "plenty": `freeBytes` runs a moment later and throws
     * on the same failure, so a genuinely missing filesystem still fails loudly.
     */
    async totalBytes(): Promise<number | null> {
        const stats = await statfs(this.root).catch(() => null);
        return stats === null ? null : stats.blocks * stats.bsize;
    }

    /**
     * Free inodes via the same statfs (`ffree`), or null when the filesystem
     * reports no inode accounting at all (`files === 0`, e.g. FAT/btrfs) - a
     * dynamic-inode filesystem cannot be exhausted this way, so the guard's
     * inode half is skipped rather than fed a meaningless zero. macOS says 1 file
     * and 0 free of every exFAT disk: with the default `minFree` no snapshot was
     * ever made on one.
     */
    async freeInodes(): Promise<number | null> {
        const stats = await statfs(this.root).catch(() => null);
        if (stats === null || stats.files <= 1) {
            return null;
        }
        return stats.ffree;
    }

    /**
     * Throw unless the archive root is there. It is never created: the preflight
     * requires it, so when it is missing later its disk was ejected, and a new
     * directory in that place is one on the system disk.
     */
    private async requireRoot(): Promise<void> {
        await stat(this.root).catch((error) => {
            throw new SnapshotStoreError(
                errnoCode(error) === "ENOENT"
                    ? `the archive ${sanitize(this.root)} does not exist - is its disk mounted?`
                    : `cannot open the archive ${sanitize(this.root)}: ${describeError(error)}`,
            );
        });
    }

    /** Run `fn` under the store-root lock (structural release; spec section 6). */
    async withLock<T>(fn: () => Promise<T>): Promise<T> {
        await this.requireRoot();
        return withLockScope(new LocalLockBackend(this.root, this.now, this.target), this.log, fn);
    }

    /** Clear a leaked lock; a live one is reported and left alone without `force`. */
    async unlock(force: boolean): Promise<UnlockOutcome> {
        await this.requireRoot();
        return forceUnlock(new LocalLockBackend(this.root, this.now, this.target), force);
    }
}
