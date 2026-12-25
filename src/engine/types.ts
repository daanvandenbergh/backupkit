/**
 * The engine's public report and status types (spec sections 1 and 8):
 * `RunReport` (one invocation) and its per-target `TargetRunReport` (the
 * persisted JSON shape), plus the prune/check/restore reports and the
 * `TargetStatus` row surfaced by `Backupkit.status()`.
 */

import type { TransferAttempt } from "../rsync/rsync.js";
import type { RetentionPlan } from "../retention/retention.js";
import type { StartTime } from "../snapshots/store.js";
import type { EncryptedKey } from "../ssh/agent.js";

export type { TransferAttempt } from "../rsync/rsync.js";

/** Outcome status of one per-target run. */
export type RunStatus = "success" | "warning" | "failed" | "skipped" | "aborted";

/** Transfer statistics recorded in a run report. */
export interface RunStats {
    /** Regular files rsync actually transferred. */
    filesTransferred: number;
    /** Bytes of file content transferred (the real delta moved). */
    bytesTransferred: number;
    /** Total files in the transfer file list (both sides), with the folders, and the source folder itself. */
    totalFiles: number;
    /** How many of those are folders. Absent in reports of version 2.5.0. */
    folders?: number;
    /** The disk guard's projected delta in bytes, or the transferred bytes when no estimate ran. */
    deltaBytes: number;
    /** Only of a mirror: how many files and folders it deleted from the copy because the source does not have them, or would delete on a dry run. */
    deletedFiles?: number;
}

/**
 * One target's run outcome - the persisted JSON at
 * `<stateDir>/runs/<target>/<runId>.<archive>.json` (atomic write, 0600, newest 50
 * kept). These files are the single persistent record: `status()`, the
 * backoff derivation, and restart recovery read nothing else.
 */
export interface TargetRunReport {
    /** `<formatSnapshotName(start)>_<target>` - the snapshot codec, reused. */
    runId: string;
    /** Target name. */
    target: string;
    /**
     * The archive (for a mirror: the copy) that this run was about. A report about
     * another one says nothing about the target: two configs can have a target of
     * the same name, and one can be moved to another archive, and back. Absent on
     * the reports of 2.5.0, which count for that of the first run after them.
     */
    archive?: string;
    /**
     * What the target was when this run was made: another mode writes something else
     * into the same folder, so its runs are no backups of this one. Absent on the
     * reports of 2.5.0 (`ofMode` tells what can be told of those).
     */
    mode?: "snapshot" | "mirror";
    /** Human-facing transfer direction word. */
    direction: "pull" | "push";
    /** Snapshot name this run created (or resumed into), or null when none was attempted. */
    snapshot: string | null;
    /** Outcome status. */
    status: RunStatus;
    /** Machine-readable skip/failure reason, or null when the run needs none. */
    reason: RunReason | null;
    /** ISO start time of the run. */
    startedAt: string;
    /** ISO finish time of the run. */
    finishedAt: string;
    /** Every transfer attempt this run made, first to last. */
    attempts: TransferAttempt[];
    /** Transfer statistics of the final attempt, or null when no transfer completed. */
    stats: RunStats | null;
    /** On exit 23: up to 100 offending paths from stderr (sanitized). Empty otherwise. */
    skippedFiles: string[];
    /** How many paths are missing in all, when that is more than `skippedFiles` names. */
    skippedCount?: number;
    /**
     * How many more files are missing because the source has names that differ
     * only in upper and lower case or in how an accent is written, and the
     * destination disk treats those as the same. Absent when none are.
     */
    mergedNames?: number;
    /**
     * How many files and folders of the source are in the copy, the top folder
     * included. Not `stats.totalFiles` without the missing ones: a run that goes
     * on with an unfinished one does not count those that it left out before.
     * Absent when rsync did not say, and in reports of version 2.5.0.
     */
    stored?: number;
    /** How many of those are more than a folder, at most. Absent like `stored`. */
    storedFiles?: number;
    /**
     * What tells the folder of the destination from every other one, for this run
     * first and then for the runs before it that went to another disk: its number and
     * when it was made, or `?` where nothing tells. For snapshots only when the archive is
     * on this machine. Absent when no run got to the transfer.
     */
    folders?: string[];
    /** Sanitized error message when the run did not succeed cleanly, or null. */
    error: string | null;
    /**
     * On a run that backed nothing up: ISO time of this target's last completed
     * backup, or null when none is on record. Carried on every such report so
     * the answer survives the success report itself being rotated away by a
     * long run of failures. Absent on a completed run (it IS the last success),
     * on a dry run, and on older persisted reports.
     */
    lastSuccessAt?: string | null;
    /**
     * On the same reports: how many files the last trusted run found in the
     * source, so that the guards that compare with it outlive that run's own
     * report. Absent when there is none.
     */
    baselineFiles?: number;
    /** How many of those are folders, when that is known (`RunStats.folders`). */
    baselineFolders?: number;
    /**
     * On the same reports: the `contentCollapse` of the last backup while nobody has
     * accepted it, so that `prune` still knows of it when that run's report is gone.
     */
    openCollapse?: NonNullable<TargetRunReport["contentCollapse"]>;
    /**
     * On a run that failed or was stopped: the connection went while its snapshot got its name, so the
     * server may have saved it. Without this, the target's own snapshot was called foreign from then on.
     */
    maybeSaved?: boolean;
    /**
     * Set when this run found files in the archive, and nothing empty is left in
     * it: every snapshot up to this name has files, so nobody has to look again.
     */
    lookedUpTo?: string;
    /**
     * Set when the content-collapse tripwire fired: this snapshot holds far
     * fewer files than the previous run's, so the snapshot was promoted but
     * RETENTION WAS SKIPPED (no snapshot was pruned this run). Absent or null
     * when it did not fire. Optional so older persisted reports still parse.
     */
    contentCollapse?: {
        /** File count of the newest previous run that completed a transfer WITHOUT tripping this wire. */
        previousFiles: number;
        /** How many folders there were besides. Absent when either of the two runs did not count them apart: then they are in `previousFiles` and `files`. */
        previousFolders?: number;
        /**
         * File count of this run, or null when it could not be measured at all
         * (rsync's stats block did not parse). Unmeasurable is treated as a trip,
         * not as a pass: with a baseline on record, "this run moved far less than
         * the last one" and "we cannot tell what this run moved" are the same
         * answer as far as deleting history goes.
         */
        files: number | null;
        /** The first snapshot with so few files, when runs before this one said the same. */
        since?: string;
    } | null;
    /**
     * Set by a successful `backupkit prune --force` on the newest completed run, when
     * that one has a `contentCollapse`: the source really is that much smaller,
     * and the next run compares with this one.
     */
    collapseAccepted?: true;
    /**
     * Number of COMPLETE snapshots in the archive when this run finished, or
     * null/absent when the run never got far enough to list them. Persisted for
     * one reason: it is the only record of how much history existed at a known
     * point, and `historyInsertion` compares against it. Optional so older
     * persisted reports still parse.
     */
    completeCount?: number | null;
    /**
     * Set when snapshots APPEARED in the archive below the previous run's newest
     * name - which this client never does, since it only ever creates snapshots
     * named for the current time. The snapshot was promoted but RETENTION WAS
     * SKIPPED. Absent or null when it did not fire.
     *
     * This is the past-dated twin of the future-dated guard. `splitFutureSnapshots`
     * only separates names dated AHEAD of now, and the party planting names picks
     * the timestamp - so dating a plant one second after each real snapshot put a
     * planted name in every retention bucket while `splitFutureSnapshots` reported
     * nothing unusual. Counting is what catches it: retention only ever removes
     * names, so the number of snapshots at or below a fixed past point can shrink
     * or hold, never grow.
     */
    historyInsertion?: {
        /** Newest complete snapshot recorded by the previous run. */
        previousNewest: string;
        /** How many complete snapshots existed then. */
        previousCount: number;
        /** How many now sit at or below `previousNewest` - greater than `previousCount` is the trip. */
        count: number;
        /** The ones among them that are of something else, once a run has found out which. The guard stays up while one of them is there. */
        strangers?: string[];
        /** As in the report itself. They are not in the counts. */
        others?: string[];
    } | null;
    /**
     * The snapshots in the archive that no run of this target is known to have made, or has compared with the
     * source, when nothing says that they are of something else: a second machine with the same files can have made them. They
     * do not count, and nothing deletes them, but for `backupkit prune --force`. Absent when there is none.
     */
    others?: string[];
    /**
     * On a run without a `completeCount`: what the next run compares with, handed
     * on from the run before, so that it outlives the report it comes from.
     * Absent when there is none.
     */
    historyMark?: {
        /** Newest complete snapshot at that moment. */
        newest: string;
        /** How many complete snapshots there were, without the ones below. */
        count: number;
        /** As in `historyInsertion`. */
        strangers?: string[];
        /** As in the report itself. */
        others?: string[];
        /** The folder that those are in, as in `folders`. Absent for an archive on a server. */
        folder?: string;
    };
    /**
     * Set by `backupkit prune --force`, and by a `prune` that deleted something,
     * on the report that the next run compares with: the archive as the operator
     * accepted it. It counts instead of what the report says itself.
     */
    historyAccepted?: {
        /** Newest complete snapshot at that moment. */
        newest: string;
        /** How many complete snapshots there were, without the `others`. */
        count: number;
        /** As in the report itself. A `prune` with `--force` accepts them as well, and leaves none. */
        others?: string[];
        /** As in `historyMark`. */
        folder?: string;
        /** The archive that was looked at: no run can have been there yet, and then this is on a report about the one that it came from. */
        archive?: string;
    } | null;
    /**
     * Set on a run that began a new archive with `--force` where there was nothing left of the old one, or went on
     * with that. Until a backup is saved there, the next run goes on with what was copied, without another `--force`, and is
     * due at once: the backup of this schedule window is in the old one. Handed on by the runs after it that got nowhere.
     */
    startedOver?: true;
    /** The process that writes a report while its run goes on (reason `unfinished`): one that is gone was killed. */
    by?: { pid: number } & StartTime;
}

/** The summary `run()` returns: one invocation over its due (or forced) targets. */
export interface RunReport {
    /** ISO start time of the invocation. */
    startedAt: string;
    /** ISO finish time of the invocation. */
    finishedAt: string;
    /**
     * One report per target that was due (or forced), in run order - also for
     * one that never got as far as a transfer: waiting after a failure
     * (`backoff`), blocked by another run (`lock-held`), thrown out of
     * (`run-threw`), or not reached before `stop()` (`skipped`, `aborted`).
     */
    targets: TargetRunReport[];
}

/**
 * Every machine-readable skip/failure reason a run report can carry - CLOSED,
 * so a new one cannot be invented without also being explained.
 *
 * The list drifted three ways at once while it was a bare `string`: the code
 * emitted `due-check-failed` and `run-threw`, the CLI's plain-English map knew
 * neither (so `backupkit status` printed the raw code at a person), and the
 * docstring here listed seven of the eleven. `REASON_TEXT` in the CLI is typed
 * `Record<RunReason, string>`, which makes the same drift a `npm run
 * typecheck` failure instead of a bad line in someone's terminal.
 *
 * Reports on disk are older than this union, so the CLI still falls back to
 * printing an unrecognised code verbatim rather than dropping it.
 */
export type RunReason =
    /** Already backed up in this schedule window. */
    | "window"
    /** The free-space guard refused the run. */
    | "disk-low"
    /** This host's clock is behind the newest snapshot. */
    | "clock-skew"
    /** The verify pass found differences. */
    | "verify-failed"
    /** Stopped by a shutdown signal. */
    | "aborted"
    /** A run that goes on now, or was killed while it copied. */
    | "unfinished"
    /** A dry run - nothing was written. */
    | "dry-run"
    /** The backup server's key could not be loaded, or its rsync could not be checked. */
    | "remote-unavailable"
    /** The local destination folder is missing (its disk is not mounted) or not safe to use. */
    | "destination-unavailable"
    /** The disk of the local source does not answer. */
    | "source-unavailable"
    /** A mirror would delete by a config that is not the one on disk any more. */
    | "config-changed"
    /** The source holds far fewer files than at the last run. */
    | "content-collapse"
    /** Another backupkit run holds this target's destination lock. */
    | "lock-held"
    /** Not attempted: still waiting out the delay after an earlier failure. */
    | "backoff"
    /** The due check could not list the archive, so the run never started. */
    | "due-check-failed"
    /** An unexpected error inside backupkit ended the run. */
    | "run-threw";

/** One target's prune outcome. */
export interface TargetPruneReport {
    /** Target name. */
    target: string;
    /**
     * The retention plan (keeps with reasons + prune list, newest first). Unless
     * this was a dry run, the prune list holds only what really was deleted.
     */
    plan: RetentionPlan;
    /** True when the prune list was actually deleted (false on dry-run or when nothing was pruned). */
    executed: boolean;
    /** Per-deletion error messages (a failed deletion never stops the rest). */
    errors: string[];
}

/** The report `prune()` returns. */
export interface PruneReport {
    /** One entry per selected target, in config order. */
    targets: TargetPruneReport[];
}

/** One target's `unlock()` outcome. */
export interface TargetUnlockReport {
    /** Target name. */
    target: string;
    /**
     * What happened: `none` = nothing was holding the lock, `removed` = a lock
     * was cleared, `held` = a LIVE lock was found and left alone (no `force`),
     * `failed` = the store could not be reached or the removal failed.
     */
    status: "none" | "removed" | "held" | "failed";
    /** The holder description (or the error), empty when there was no lock. */
    detail: string;
}

/** One remote's readiness probe outcome inside a `CheckReport`. */
export interface RemoteCheck {
    /** The remote's short name. */
    remote: string;
    /** Remote shape. */
    kind: "explicit" | "alias";
    /** True when the connectivity + rsync-version probe succeeded. */
    reachable: boolean;
    /** The probed remote rsync version, or null when unreachable. */
    rsyncVersion: string | null;
    /** For alias remotes: what `ssh -G` says ssh will dial, or null when unresolvable. */
    resolved: { hostname: string; user: string; port: string } | null;
    /**
     * What is wrong with it and what to do, or null. In `CheckReport.errors` as
     * well, unless no enabled target uses this remote: then it stops no backup.
     */
    error: string | null;
}

/** One push target's jail line DATA (printing is the CLI's job). */
export interface JailLine {
    /** The push target this line belongs to. */
    target: string;
    /** The remote the key authenticates against. */
    remote: string;
    /**
     * The exact `authorized_keys` line for explicit remotes (restriction
     * prefix + the real public key), or the restriction prefix + the
     * append-your-key instruction for alias remotes.
     */
    line: string;
    /**
     * The other push targets with the jail enabled that log in to the same account with
     * the same key. sshd uses the first line with a key only, so all but one are refused.
     */
    sharesKeyWith: string[];
}

/** The readiness report `check()` returns. */
export interface CheckReport {
    /** True when every probe passed and no error was collected. */
    ok: boolean;
    /** The accepted local rsync binary + version, or null when refused/missing. */
    localRsync: { bin: string; version: string } | null;
    /** True when the local ssh binary answered `-V`. */
    sshOk: boolean;
    /** True when the config file or another file of backupkit's own is not in order: then nothing was tested, and `errors` says why. */
    untested?: true;
    /** One probe row per configured remote, in config order. */
    remotes: RemoteCheck[];
    /** Jail-line data for every push target with the jail enabled (`jail: false` targets are omitted). */
    jailLines: JailLine[];
    /**
     * Every key of an enabled target that a SERVICE could never unlock, in config order -
     * empty when this config can run unattended. Not an error: such a config is
     * perfectly valid, it just belongs to `backupkit start` rather than to
     * `backupkit service install`, and `check` has to say which of the two it
     * is instead of always recommending the daemon.
     */
    encryptedKeys: EncryptedKey[];
    /** Every collected error, in discovery order. */
    errors: string[];
}

/**
 * A part of the readiness report, emitted the moment it settles.
 *
 * `check()` probes every remote in sequence, and one unreachable host costs a
 * full ssh connect timeout - so the complete report can be a minute or more
 * away while the terminal shows nothing at all. Streaming each part as it is
 * decided turns that silence into a report that fills in as it goes. The
 * returned `CheckReport` still carries everything: these events are for
 * LATENCY, never the source of truth, so a caller that ignores them prints
 * exactly the same output, only later.
 */
export type CheckProgress =
    | {
          /** The local binary probes are done. Always emitted exactly once, before any remote. */
          kind: "local";
          /** The accepted local rsync binary + version, or null when refused/missing. */
          localRsync: { bin: string; version: string } | null;
          /** True when the local ssh binary answered `-V`. */
          sshOk: boolean;
          /** True when neither was tested; see `CheckReport.untested`. */
          untested?: true;
      }
    | {
          /** One remote's probe row is final. */
          kind: "remote";
          /** The completed row, identical to its entry in `CheckReport.remotes`. */
          remote: RemoteCheck;
      };

/** Options for one `check()` call. */
export interface CheckOptions {
    /** Called as each part of the report settles; see {@link CheckProgress}. */
    onProgress?: (event: CheckProgress) => void;
}

/** What `restore()` takes. */
export interface RestoreOptions {
    /** Name of the target to restore from. */
    target: string;
    /** Name of the snapshot, or `"latest"`. */
    snapshot: string;
    /** Where the copy goes. Must not exist yet. */
    output: string;
    /** Compare every restored file with the snapshot by checksum afterwards. */
    verify?: boolean;
    /** Only report what the copy would write. */
    dryRun?: boolean;
}

/** The report `restore()` returns. */
export interface RestoreReport {
    /** Target the snapshot belongs to. */
    target: string;
    /** The resolved snapshot name that was copied. */
    snapshot: string;
    /** The output path the snapshot was copied to (would be copied to, on a dry run). */
    output: string;
    /** True only when the opt-in verify pass ran and found no difference. */
    verified: boolean;
    /**
     * Non-null only on a dry run, and only when rsync's stats block parsed:
     * what the real copy would write. Null on a real restore, and on a dry run
     * whose output could not be parsed.
     */
    plan: { files: number; bytes: number } | null;
}

/** One row of `status()`: everything an operator needs about one target. */
export interface TargetStatus {
    /** Target name. */
    target: string;
    /**
     * The snapshot of the last successful backup, or null (always null for a mirror
     * target). With `lastSuccessAt` null it is only the newest one in a local archive:
     * no run of this target is known to have made it.
     */
    lastSnapshot: string | null;
    /** ISO time the target is next due (including any active backoff delay), or null when disabled. */
    nextDueAt: string | null;
    /** True when the current schedule window does not have its backup yet. False for a disabled target. */
    due: boolean;
    /**
     * True when the target has been due for more than 6 hours without a backup,
     * or has never had one. A server that cannot be reached writes no report, so
     * 19 days without a backup read as `success` with 0 failures.
     */
    overdue: boolean;
    /** Status of the newest run report, or null when the target never ran. */
    lastResult: RunStatus | null;
    /**
     * ISO start time of the newest run that actually backed the source up - a
     * success, or a warning (skipped or vanished files still made a backup) -
     * or null when the target has never completed one.
     *
     * The question `status` exists to answer is "are my backups current", and
     * nothing in the table answered it. `lastSnapshot` came closest and only
     * half counted: it is a NAME, so the reader does the date arithmetic, and a
     * mirror target writes no snapshot at all, so its column was always empty.
     */
    lastSuccessAt: string | null;
    /** Consecutive failed runs, derived from the run reports. */
    consecutiveFailures: number;
    /** True when the destination-root lock is currently held (local stores and mirrors only; remote locks report false). */
    lockHeld: boolean;
    /**
     * The explained error from the newest FAILED run report, or null when the
     * target has no failure on record.
     *
     * Without it the status table said `failed 9` and stopped - the one thing
     * a person checking on their backups needs is WHY, and they had to go and
     * find the log for it. Taken from the newest FAILED report, or from a newer
     * skip that means the target is not backing up at all (`lock-held`,
     * `disk-low`), and null once a later backup is on record, whoever made
     * it. Those two skips had to be
     * added because they read as `skipped / no error / 0 failures`, exactly
     * like a healthy already-backed-up tick, so a target blocked behind a
     * leaked lock looked green for the 24 h its lock took to expire.
     */
    lastError: string | null;
    /** ISO time the run behind `lastError` finished, or null when there is none. */
    lastErrorAt: string | null;
    /** What is wrong with the last backup that was made with a warning, such as a file that could not be read; null when nothing is. */
    lastWarning: string | null;
}
