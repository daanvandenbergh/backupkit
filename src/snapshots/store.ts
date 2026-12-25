/**
 * `SnapshotStore` - archive access for one target - and `openStore`, which
 * returns the local (pull) or remote (push) implementation based on which
 * endpoint the target's destination is. Package-internal (only `SnapshotInfo`
 * is exported from the package root): all mutation flows through `Backupkit`
 * verbs, so no library user can bypass the lock, the retention floors, or the
 * newest-snapshot invariant.
 */

import type { ExecResult } from "../exec/exec.js";
import { SnapshotStoreError, SshError } from "../shared/errors.js";
import { formatDuration } from "../shared/format.js";
import type { Logger } from "../shared/logger.js";
import type { RetryPolicy } from "../shared/retry.js";
import type { Endpoint } from "../shared/types.js";
import { runRemote, sshDestination, type SshContext } from "../ssh/ssh.js";
import type { LockJournal, UnlockOutcome } from "./internal/lock.js";

/**
 * Re-exported on the module's public surface because the ENGINE owns where a
 * persisted journal lives (it is the only layer that knows about `stateDir`),
 * while the lock that consumes it is this module's. Nothing outside
 * `snapshots/` reaches into `internal/` to get it.
 */
export { LockJournal } from "./internal/lock.js";
/** Here for the same reason: the notes live in the state directory, which only the engine knows. */
export { RestoreNotes } from "./internal/restore-notes.js";
import { LocalSnapshotStore } from "./internal/local-store.js";
import { RemoteSnapshotStore } from "./internal/remote-store.js";

/**
 * Archive access for one target. The newest complete snapshot is
 * `(await listComplete()).at(-1) ?? null` - no redundant method on this seam.
 * Locking is scope-shaped (`withLock`), so leaking a lock is unrepresentable.
 */
export interface SnapshotStore {
    /**
     * Make a folder in the archive and delete it again, and throw when that fails: a run does both before it copies anything. It
     * makes the archive as well, as a run does. Does nothing on this machine, where one look at the folder says it.
     */
    tryWrite(): Promise<void>;
    /** Complete snapshot names, lexically ascending. Ignores anything failing the regex. */
    listComplete(): Promise<string[]>;
    /** Rename the single existing `.partial` (if any) to `<newName>.partial`; delete stray partials/`.deleting` entries. */
    claimPartial(newName: string, signal?: AbortSignal): Promise<{ resumed: boolean }>;
    /** The name that the newest `.partial` would have as a snapshot, or null when there is none. Changes nothing. */
    newestPartial(): Promise<string | null>;
    /**
     * Take the files out of `<name>.partial` that a finished snapshot has as well, before another pass over it: that would
     * change their mode, owner or date in there too. They are linked again. Does nothing on a server.
     */
    separatePartial(name: string, signal?: AbortSignal): Promise<void>;
    /** The bytes that deleting `<name>.partial` would free, or null when this store cannot know (a server). */
    partialBytes(name: string, signal?: AbortSignal): Promise<number | null>;
    /** Take `<name>.partial` away, so the transfer that follows starts from nothing. Deleting its contents is best-effort. */
    discardPartial(name: string): Promise<void>;
    /** Atomic rename `<name>.partial` -> `<name>`. */
    promote(name: string): Promise<void>;
    /** Two-phase delete: rename to `<name>.deleting`, then recursive delete. Never the newest complete snapshot. */
    remove(name: string): Promise<void>;
    /** Delete a complete snapshot that is empty (`isEmpty`), the newest one too. False when there is something in it, which then stays. */
    removeEmpty(name: string): Promise<boolean>;

    /** Whether there is nothing in the snapshot `<name>`, or only the `.DS_Store` that Finder leaves in a folder it has shown. Throws when nobody can tell. */
    isEmpty(name: string): Promise<boolean>;
    /** Free bytes on the archive filesystem (statfs locally, `df -Pk --` remotely). */
    freeBytes(): Promise<number>;
    /**
     * Total bytes of the archive filesystem, or null when this store cannot
     * know - the percent `minFree` floor's only input, degrading to 0 on null.
     *
     * It lives on the store, beside `freeBytes`, because the engine used to ask
     * the remote itself with a hand-rolled `runRemote` + df parser that went
     * AROUND this interface - and therefore around the two guarantees the
     * store's single `run()` chokepoint owns: it read no `truncated` flag
     * (invariant 33) and carried no shutdown signal (invariant 22), so a
     * `systemctl stop` during the disk guard could not kill it and the daemon
     * was SIGKILLed past `TimeoutStopSec` while holding the remote lock - which
     * only the 24 h TTL clears. A filesystem fact about the archive root is the
     * store's to answer.
     */
    totalBytes(): Promise<number | null>;
    /**
     * Free inodes on the archive filesystem, or null when this store cannot
     * know (the remote store's `df -Pk --` reports no inode columns and the
     * jail's command grammar is fixed). Null means "skip the inode half of the
     * disk guard" - never "plenty free".
     */
    freeInodes(): Promise<number | null>;
    /**
     * Acquire the per-destination-root lock, run `fn`, release in `finally` -
     * leaking a lock is unrepresentable. Throws `LockHeldError` on live
     * contention without running `fn`.
     */
    withLock<T>(fn: () => Promise<T>): Promise<T>;
    /**
     * Clear a leaked lock by hand (`backupkit unlock`). A live lock is reported
     * and left alone unless `force`; a stale one is removed either way. Throws
     * `LockHeldError` on a lock that nobody holds and that must rest for a moment
     * all the same, with the words for when it is free. See `forceUnlock` for why
     * "is anything holding it" is answered by acquiring.
     */
    unlock(force: boolean): Promise<UnlockOutcome>;
}

/**
 * The slice of a resolved target the store needs: its name (for error messages
 * only - it is no part of any path) and the archive-root endpoint.
 * Structurally satisfied by `ResolvedTarget`, keeping the module graph at
 * `snapshots -> ssh, exec, shared` (no config dependency).
 */
export interface StoreTarget {
    /** Target name, used only to name the target in errors. */
    name: string;
    /** The archive-root endpoint: the target's `destination`, which holds its snapshots directly. */
    dst: Endpoint;
    /**
     * Push mode: whether the remote key is confined by the `backupkit-remote`
     * forced command. It decides how the remote store LISTS a directory - the
     * jail's fixed grammar answers only `find -print0`, while an unjailed
     * account may be a restricted appliance shell that has no `find` at all
     * (a Hetzner Storage Box), so those list with `ls -A --`. Always false for
     * a pull target, where listing is a local readdir.
     */
    jail: boolean;
}

/** ssh invocation settings for a remote (push-mode) store. */
export interface StoreSshOptions {
    /** Absolute path (or PATH-resolvable name) of the local ssh binary. */
    sshBin: string;
    /** Invocation context deciding the StrictHostKeyChecking policy. */
    context: SshContext;
    /** SSH_AUTH_SOCK for spawned ssh (backupkit agent sock for explicit remotes, inherited value or null for aliases). */
    authSock: string | null;
    /** Complete base child environment override (tests). */
    env?: Record<string, string>;
    /** Retry policy override for tests ONLY - production callers always use the control policy. */
    retryPolicy?: RetryPolicy;
    /**
     * Graceful-shutdown signal for every remote command this store issues. The
     * pipeline threads its rsync children's signal here too, so a stop is
     * bounded on the store path (list, claim, promote, prune, lock) and not
     * only on the transfer - otherwise the store alone can outlast the service
     * unit's stop timeout and be SIGKILLed mid-lock.
     */
    signal?: AbortSignal;
}

/** Everything `openStore` needs beyond the target itself. */
export interface SnapshotStoreDeps {
    /** Logger for lock warnings and retry attempts. */
    log: Logger;
    /** Clock, injectable for tests. Default `() => new Date()`. */
    now?: () => Date;
    /** ssh settings; required when the target's destination endpoint is remote. */
    ssh?: StoreSshOptions;
    /**
     * Where this process records the locks it holds, so it can recognise one
     * its own run leaked and retake it instead of waiting out the 24 h TTL.
     * Defaults to the process-global memory-only journal; the engine passes a
     * persisted one rooted at `<stateDir>/locks` so the recognition also
     * survives a daemon that was SIGKILLed while holding a lock.
     */
    lockJournal?: LockJournal;
}

/**
 * How long a command that gives a lock back (`detach`) may still take once this
 * process has to stop. It was given to every one of them, also without a stop:
 * the server then had 7 seconds to log somebody in, and one that needed longer
 * never got its lock deleted.
 */
const STOP_GRACE_MS = 7000;

/**
 * Run `op` with a signal that fires `STOP_GRACE_MS` after `stop` does, or after
 * now when that has happened already.
 */
async function pastStop<T>(stop: AbortSignal, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const over = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    /** Start counting. */
    const count = (): void => {
        timer = setTimeout(() => over.abort(), STOP_GRACE_MS);
    };
    if (stop.aborted) {
        count();
    } else {
        stop.addEventListener("abort", count, { once: true });
    }
    try {
        return await op(over.signal);
    } catch (error) {
        if (!over.signal.aborted) {
            throw error;
        }
        // The server is not to blame, and may well be a slow one.
        throw new SshError(`backupkit had to stop, and waited only ${formatDuration(STOP_GRACE_MS)} more for the server`, { retriable: true });
    } finally {
        clearTimeout(timer);
        stop.removeEventListener("abort", count);
    }
}

/**
 * Open the snapshot store for one target: the local fs implementation when the
 * destination endpoint is local (pull mode), the jailed-remote-command
 * implementation when it is remote (push mode). The store root IS the target's
 * `destination` - snapshots sit directly in it, with no target-name level in
 * between (one destination therefore belongs to exactly one target, which
 * `checkSnapshotRoots` enforces).
 */
export function openStore(target: StoreTarget, deps: SnapshotStoreDeps): SnapshotStore {
    const now = deps.now ?? (() => new Date());
    if (target.dst.kind === "local") {
        return new LocalSnapshotStore(target.dst.path, deps.log, now, target.name);
    }
    const ssh = deps.ssh;
    if (ssh === undefined) {
        throw new SnapshotStoreError(`target ${target.name} has a remote destination but no ssh settings were provided`);
    }
    const remote = target.dst.remote;
    return new RemoteSnapshotStore(
        target.dst.path,
        // A per-call retryPolicy (the store's NO_RETRY on every mutating
        // command) always wins over the test-only store-wide override: it is a
        // correctness requirement, not a knob.
        //
        // `detach` is the same kind of correctness requirement, in the other
        // direction: the shutdown signal reaches every command here EXCEPT the
        // one whose job is to run during the shutdown. Handing it to the lock
        // release meant `exec` SIGTERMed it on sight and the retry refused to
        // re-send it, so every graceful stop mid-run leaked the destination
        // lock. A detached call gets a moment more instead (`pastStop`).
        (argv, callOptions) => {
            /** The command, killed by `signal`. */
            const run = (signal: AbortSignal | undefined): Promise<ExecResult> =>
                runRemote(remote, argv, {
                    sshBin: ssh.sshBin,
                    context: ssh.context,
                    authSock: ssh.authSock,
                    env: ssh.env,
                    retryPolicy: callOptions?.retryPolicy ?? ssh.retryPolicy,
                    timeoutMs: callOptions?.timeoutMs,
                    signal,
                    log: deps.log,
                });
            return callOptions?.detach === true && ssh.signal !== undefined ? pastStop(ssh.signal, run) : run(ssh.signal);
        },
        deps.log,
        now,
        target.jail,
        // Every lock message then names the machine the lock is actually on.
        sshDestination(remote),
        deps.lockJournal,
        target.name,
    );
}
