/**
 * The per-target run pipelines and a `TargetRunReport` on every path.
 *
 * `runTarget` is the SNAPSHOT pipeline (spec section 3): everything inside
 * `store.withLock` - sweep/claim the partial, window dedup, clock-skew guard,
 * disk guard, transfer with retries into `<name>.partial`, optional verify
 * pass, promote on 0/23/24, retention. `LockHeldError` is the one error that
 * escapes (engine policy: it aborts the invocation); everything else lands in
 * the report.
 *
 * `runMirror` is the MIRROR pipeline: window dedup, collapse guard, transfer
 * straight into `<destination>`, optional verify pass. It shares the argv
 * builder and the retry loop and nothing else - there is no snapshot store, so
 * no partial, no promote, and no retention, and the caller holds the lock. The two are separate
 * functions with separate dependency sets rather than one function with a mode
 * flag, so neither can be handed a seam the other needs and it does not.
 */

import { chmod, readdir, stat } from "node:fs/promises";
import { join, posix } from "node:path";

import type { ResolvedTarget } from "../../config/types.js";
import type { ExecOptions, ExecResult } from "../../exec/exec.js";
import { describeError, isBackupkitError, isTransientFailure, SnapshotStoreError, SshError, TransferError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { sleep } from "../../shared/retry.js";
import { sanitize } from "../../shared/sanitize.js";
import { formatBytes, formatDuration, formatEndpoint, formatUtc } from "../../shared/format.js";
import { formatSnapshotName, parseSnapshotName } from "../../shared/snapshot-name.js";
import { windowIndex } from "../../shared/time.js";
import type { Endpoint } from "../../shared/types.js";
import {
    type Difference,
    type dryRunStats,
    fitToDisk,
    hasBrokenRecord,
    hasKept,
    pathOf,
    type RsyncStats,
    type runTransfer,
    type TransferAttempt,
    type TransferResult,
    type TransferSpec,
    verifyTransfer,
} from "../../rsync/rsync.js";
import { planRetention, type RetentionPlan } from "../../retention/retention.js";
import type { SnapshotStore } from "../../snapshots/store.js";
import { splitFutureSnapshots } from "../../snapshots/types.js";
import type { ArchiveContents } from "./contents.js";
import { type DiskGuardDecision, evaluateDiskGuard, shortOf } from "./disk-guard.js";
import {
    COLLAPSE_FRACTION,
    collapseProblem,
    detectHistoryInsertion,
    type HistoryMark,
    insertionProblem,
    NO_FILES,
    countFiles,
    hasNoFiles,
    runIdFor,
    savedStats,
    type SeenArchive,
    snapshotCaveat,
    STOPPED_WHILE_SAVING,
} from "./reports.js";
import type { RunReason, RunStats, TargetRunReport } from "../types.js";

/** The exec/ spawn function shape (re-declared to avoid importing the value module). */
type ExecFn = (bin: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** Everything one target run needs beyond the target itself - every seam injectable for tests. */
export interface TargetRunnerDeps {
    /** The target's snapshot store (local or remote). */
    store: SnapshotStore;
    /** Logger (already child-scoped to the target by the caller). */
    log: Logger;
    /** Clock. */
    now: () => Date;
    /** Absolute local rsync binary (already probed against the version floor). */
    rsyncBin: string;
    /** Prebuilt ssh token array for this target's remote ([] for local-only transfers). */
    sshTokens: string[];
    /** Whether the server with the copy is a Mac; `fitToDisk` knows it of this machine. */
    macReceiver?: boolean;
    /** COMPLETE child env for rsync spawns (exec semantics), or undefined for exec's minimal default. */
    env: Record<string, string> | undefined;
    /** The transfer function (production: rsync/'s runTransfer). */
    transfer: typeof runTransfer;
    /** The delta estimator (production: rsync/'s dryRunStats). */
    estimate: typeof dryRunStats;
    /** Spawn function for the verify pass and forwarded into transfer/estimate. */
    execFn: ExecFn;
    /** Sticky disk-low state shared across runs, for one-log-per-transition semantics. */
    diskLowTargets: Set<string>;
    /**
     * Stats of this target's newest run that completed a transfer, or null when
     * there is no such run on record - the baseline for the content-collapse
     * tripwire. Called at most once per run, after the transfer.
     */
    previousStats: () => Promise<RunStats | null>;
    /**
     * How much history there was in the archive with the snapshots `complete` at
     * the newest recorded run, or null when there is no such run - the baseline
     * for the past-dated-insertion check, corrected by what this run has `seen` there (`markFor`).
     */
    previousHistory: (complete: string[], seen: SeenArchive) => Promise<HistoryMark | null>;
    /**
     * Those of the snapshots `names` that are backups of this target, as far as its
     * run reports can tell (`ownAmong`). Another one can be of another target, whose
     * `destination` was copied along: it fulfils no schedule window, and is no last
     * successful backup.
     */
    ours: (names: string[]) => Promise<string[]>;
    /**
     * Those of them that are so by nothing but their name: this target made one of that name in another archive, and no run on
     * record has looked at this one. It can have been moved here. Or it is the one of another target that starts at the same times.
     */
    byName: (names: string[]) => Promise<string[]>;
    /**
     * When this target last completed a backup, or null when none is on record -
     * what tells a brand-new archive from one whose disk is not mounted.
     */
    lastSuccessAt: () => Promise<Date | null>;
    /** Whether somebody has begun a new archive with `--force`, and nothing is saved in it yet (`isStartedOver`). */
    startedOver: () => Promise<boolean>;
    /** Which of these snapshots in the archive are backups (`sortArchive`). */
    sort: (names: string[]) => Promise<ArchiveContents>;
    /** `SnapshotStore.removeEmpty`, which the run history has to hear about as well. */
    removeEmpty: SnapshotStore["removeEmpty"];
    /**
     * Record this run before old snapshots are deleted, which can take hours, and
     * while it holds the lock. A run killed in that time left no report, and with it went the only note
     * that its snapshot is incomplete. The final report replaces this one.
     */
    saved: (report: TargetRunReport) => Promise<void>;
    /** Whether a restore that is running reads this snapshot, which must then not be pruned. */
    beingRestored: (snapshot: string) => Promise<string | null>;
    /** What tells the folder of a local archive from every other one (`folderOf`); null for one on a server. */
    folder: () => Promise<DestinationFolder | null>;
    /** Those that earlier runs of this target have written to, the last one first. */
    knownFolders: () => Promise<readonly string[]>;
    /** Whether the config on disk no longer says the same of this target as the one that this process goes by (`outdated`). */
    outdated: () => Promise<boolean>;
}

/** Per-run options. */
export interface TargetRunOptions {
    /** Bypass window dedup (due-ness and backoff are the caller's checks). */
    force?: boolean;
    /**
     * Do also what the guards against an unmounted disk refuse. Not the same as
     * `force`: that is what somebody types who does not want to wait, and
     * `start --force` with an unplugged source then emptied a mirror.
     */
    override?: boolean;
    /** Estimate only: no claim, no transfer, no promote, retention planned but not executed. */
    dryRun?: boolean;
    /** Graceful-shutdown signal: aborts the in-flight transfer; the report status becomes "aborted". */
    signal?: AbortSignal;
}

/** The `<destination>/<snapName>.partial` endpoint on the target's destination side. */
function partialEndpoint(target: ResolvedTarget, snapName: string): Endpoint {
    const leaf = `${snapName}.partial`;
    if (target.dst.kind === "local") {
        return { kind: "local", path: join(target.dst.path, leaf) };
    }
    return { kind: "remote", remote: target.dst.remote, path: posix.join(target.dst.path, leaf) };
}

/**
 * Build the TransferSpec for one run (argv is derived from it identically in
 * every mode). `dst` is the `<snap>.partial` endpoint for a snapshot run and
 * the destination root itself for a mirror run; `linkDestBase` is always null
 * for a mirror, which has no previous snapshot to hardlink against.
 */
function specFor(
    target: ResolvedTarget,
    dst: Endpoint,
    linkDestBase: string | null,
    { sshTokens, macReceiver }: Pick<TargetRunnerDeps, "sshTokens" | "macReceiver">,
): TransferSpec {
    return {
        src: target.src,
        dst,
        options: {
            compress: target.rsync.compress,
            bwlimit: target.rsync.bwlimit,
            ioTimeoutSec: target.rsync.ioTimeoutSec,
            xattrs: target.rsync.xattrs,
            preserveOwnership: target.rsync.preserveOwnership,
            preserveDevices: target.rsync.preserveDevices,
            remoteRsyncBin: target.rsync.remoteRsyncBin,
        },
        exclude: target.exclude,
        sshTokens,
        linkDestBase,
        macReceiver,
        // The receiver-uid decision: --fake-super when the receiving side is
        // THIS process and it is not root. ponytail: remote receivers (push)
        // get no --fake-super - the remote uid is unknowable here; the jail
        // account's own privileges decide what it can preserve. A mirror gets
        // none either: it is there to be used as it is, and on Linux
        // --fake-super stores every symlink as a small text file.
        fakeSuper: target.mode === "snapshot" && target.dst.kind === "local" && (process.getuid?.() ?? 0) !== 0,
        ownerReads: target.mode === "mirror" && (target.dst.kind === "remote" || (process.getuid?.() ?? 0) !== 0),
        jail: target.jail,
    };
}

/**
 * The most entries a mirror run may delete from the live copy: what the look
 * right before it said it would, plus room for files deleted in the meantime.
 *
 * Everything else about a mirror is checked before the transfer, but the disk
 * can go away during it, and rsync reads a folder that has gone as an empty one
 * and deletes its copy. Past this limit it stops deleting and says so.
 */
function deletionLimit(estimated: RsyncStats): number {
    return estimated.deletedFiles + 10 + Math.floor(estimated.totalFiles / 100);
}

/**
 * The collapse detail when `current` holds fewer than COLLAPSE_FRACTION of
 * `previous`'s files - or when `current` could not be measured at all - else
 * null.
 *
 * The two missing-stats cases are NOT symmetric, and treating them as one was a
 * fail-open. No baseline (`previous === null`, a first run) genuinely means
 * "nothing to compare against", so retention proceeds. But no CURRENT stats,
 * with a baseline on record, means the wire cannot do its job - and the sibling
 * read-only path (`dryRunStats`) already throws on exactly that unparsable
 * output while this, the path that goes on to DELETE, silently scored it as
 * "no collapse" and pruned. A hostile source picks whether its rsync emits a
 * parsable stats block, so it also picked which branch ran.
 *
 * The direction is deliberate and one-way: an unnecessary trip costs disk (a
 * skipped prune), a missed trip costs the archive.
 */
function collapseAgainst(
    previous: RunStats | null,
    current: RunStats | null,
): { previousFiles: number; previousFolders?: number; files: number | null } | null {
    /** Whether it is known how many of them were folders. Next to 100 folders, nobody noticed that 90 of 100 files had gone. */
    const apart = previous?.folders !== undefined;
    const count = (stats: RunStats): number => (apart ? countFiles(stats) : stats.totalFiles);
    if (previous === null || count(previous) <= 0) {
        return null;
    }
    const before = { previousFiles: count(previous), ...(apart ? { previousFolders: previous.folders } : {}) };
    if (current === null) {
        return { ...before, files: null };
    }
    return count(current) >= Math.ceil(count(previous) * COLLAPSE_FRACTION) ? null : { ...before, files: count(current) };
}

/**
 * Why this source must not become a snapshot, or null: it holds NOTHING while
 * there are files in the archive (`hasFiles`), or in the last run on record. When
 * there are none, it is a source that simply has no files yet. The last run alone
 * does not say so: one empty snapshot of version 2.5.0 let in every one after it,
 * until no real backup was left. An unfinished first backup counts (`unfinished`:
 * how many files of it this run would delete): it was emptied, and an empty
 * snapshot became the first one. rsync exits 0 on the bare mount point of an unplugged
 * disk, and the empty snapshot that made was worse than none - `restore latest`
 * picks it, and the next run has nothing to hard-link against and sends
 * everything again. A source that merely shrank is still saved (flagged, with
 * retention off): deleting a big folder is ordinary, and refusing it would stop
 * the backups of everything else.
 */
function emptySource({ exclude }: ResolvedTarget, source: Pick<RunStats, "totalFiles" | "folders">, hasFiles: boolean, previous: RunStats | null, unfinished = 0): string | null {
    const hadFiles = hasFiles || (previous !== null && !hasNoFiles(previous));
    if (!hasNoFiles(source) || !(hadFiles || unfinished > 0)) {
        return null;
    }
    const earlier = hadFiles ? "there are earlier backups of it" : "an unfinished backup of it has files";
    return `${nothingIn(source)} while ${earlier} - ${isMounted(exclude)} Nothing was saved`;
}

/** What to look at when there is nothing in a source, or little: `exclude` can leave out all of it, and the disk was blamed. */
function isMounted(exclude: readonly string[]): string {
    return `is its disk mounted${exclude.length === 0 ? "" : ", or does `exclude` leave out too much"}?`;
}

/** What is said of a source for which `hasNoFiles` holds. Folders can be left when a job has deleted the files, or when a disk is mounted in each. */
function nothingIn({ totalFiles }: Pick<RunStats, "totalFiles">): string {
    return totalFiles > 1 ? "the source has NO FILES, only empty folders," : "the source is EMPTY";
}

/**
 * Why a finished transfer is no backup, or null: not one of the files it found
 * could be copied. Folders alone are none either: with 24 unreadable dumps in 3
 * folders, three empty folders became the newest backup every day. As a warning it counted as the last successful backup, an
 * empty snapshot became `latest`, and the empty copy of a mirror looked like an
 * unmounted disk to every later run.
 */
function nothingCopied(result: TransferResult, kept: string): string | null {
    const lost = result.skippedCount;
    return lost > 0 && ((result.stored ?? 2) <= 1 || (result.storedFiles ?? 1) <= 0)
        ? `nothing could be copied: ${result.skippedFiles.slice(0, 3).join(", ")}${lost > 3 ? ` and ${lost - 3} more` : ""} - ${kept}`
        : null;
}

/** How long `checkCopy` waits, so that a file that is written to after the copy gets another time: a second, and some room. */
const NEXT_SECOND_MS = 1100;

/** The first five of `names`, and how many more there are. */
function firstFew(names: string[]): string {
    return `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
}

/** What to do when every good snapshot of a target is dated in the `future`: nothing deletes those. */
export function moveAway(target: ResolvedTarget, future: readonly string[]): string {
    return (
        `move ${future.length === 1 ? "that folder" : "those folders"} out of ${sanitize(formatEndpoint(target.dst))} by hand, ` +
        `then make a new backup with: backupkit run ${target.name} --force`
    );
}

/** What `checkCopy` found. */
interface CheckedCopy {
    /** The report of a run that ended in the second transfer, or null. */
    failed: TargetRunReport | null;
    /** What is wrong with the copy; empty when nothing is. */
    wrong: Difference[];
    /** The sentence about files that kept changing and so could not be checked, or null when there are none. */
    changing: string | null;
}

/**
 * Compare a finished copy with the source, for `rsync.verify`. A file that was
 * written to after it was copied differs, and says nothing about the copy: one
 * log file made every run of a live machine fail. So when anything differs,
 * copy once more and compare again. What differs then is wrong when its size and
 * time do not explain it, or are the ones of the first time: the second copy
 * should have settled that. Anything else is changing. Once only: each time
 * takes as long as reading both sides in full.
 *
 * `copyAgain` has to go by content (`TransferSpec.checksum`). A file that was
 * saved twice in one second has other content at the same size and time, so an
 * ordinary copy never replaced it, and this failed every run from then on.
 *
 * rsync compares times in whole seconds. A database that was written to right
 * after the second copy, in the same second, looked like a damaged file. So the
 * second check waits for the next one, unless `signal` stops the run.
 *
 * `missing` tells what the last copy could not read (`TransferResult.leftOut`).
 */
async function checkCopy(
    check: () => Promise<Difference[]>,
    copyAgain: () => Promise<TargetRunReport | null>,
    missing: () => readonly string[],
    log: Logger,
    signal?: AbortSignal,
): Promise<CheckedCopy> {
    const first = await check();
    const failed = first.length === 0 ? null : await copyAgain();
    if (first.length === 0 || failed !== null) {
        return { failed, wrong: [], changing: null };
    }
    const before = new Map(first.map((entry) => [entry.name, entry.stamp]));
    await sleep(NEXT_SECOND_MS, signal);
    const second = await check();
    // One that is in the copy only always has the stamp of 1970. The second copy deleted it, so it was made and deleted once more: a journal of a database.
    const wrong = second.filter((entry) => entry.damaged || (before.get(entry.name) === entry.stamp && !entry.line.startsWith("*deleting")));
    const names = second.filter((entry) => !wrong.includes(entry)).map((entry) => entry.name);
    const one = names.length === 1;
    // Nor what could not be read any more, which looks like other content: that was not copied again, and says nothing about a disk.
    const lost = new Set(missing());
    const settled = first
        .filter((entry) => entry.damaged && !second.some(({ name }) => name === entry.name) && !lost.has(pathOf(entry.name) ?? ""))
        .map((entry) => entry.name);
    if (settled.length > 0) {
        log.warn(
            `${firstFew(settled)} had other content than the source at the same size and time, and ${settled.length === 1 ? "was" : "were"} copied again. ` +
                "A program that saves twice in one second does this; for a file that nobody changed, one of the two disks may be failing",
        );
    }
    return {
        failed: null,
        wrong,
        changing:
            names.length === 0
                ? null
                : `${firstFew(names)} kept changing during the backup, ` +
                  `so ${one ? "it" : "they"} could not be verified; everything else was`,
    };
}

/** What a run says about `CheckedCopy.wrong`, or null when nothing is wrong. */
function verifyFailure(wrong: Difference[]): string | null {
    if (wrong.length === 0) {
        return null;
    }
    const why = wrong.some((entry) => entry.damaged)
        ? " - other content at the same size and time, also after a second copy: a disk may be failing"
        : "";
    return `verify pass found differences: ${wrong
        .slice(0, 20)
        .map((entry) => entry.line)
        .join(", ")}${why}`;
}

/** The numbers of one transfer for the report, on top of those of an `earlier` one of the same run. */
function transferStats(result: TransferResult, earlier: RunStats | null, deltaBytes?: number): RunStats | null {
    return result.stats === null
        ? null
        : {
              filesTransferred: result.stats.filesTransferred + (earlier?.filesTransferred ?? 0),
              bytesTransferred: result.stats.totalTransferredSize + (earlier?.bytesTransferred ?? 0),
              totalFiles: result.stats.totalFiles,
              folders: result.stats.folders,
              deltaBytes: deltaBytes ?? result.stats.totalTransferredSize,
          };
}

/**
 * Delete the snapshots with nothing in them that are no backup. Not while there is
 * no other: an archive that turns empty by itself looks like a disk that is not
 * mounted. Returns whether there are files in every one that is left.
 */
async function deleteEmpty(contents: ArchiveContents, deps: TargetRunnerDeps, signal?: AbortSignal): Promise<boolean> {
    const removed: string[] = [];
    for (const name of contents.good.length === 0 ? [] : contents.empty) {
        try {
            if (await deps.removeEmpty(name)) {
                removed.push(name);
            }
        } catch (error) {
            // A stop: nothing is wrong with it.
            signal?.throwIfAborted();
            deps.log.warn(`could not delete the empty snapshot ${name}`, { error: describeError(error) });
        }
    }
    if (removed.length > 0) {
        deps.log.info(
            `deleted ${removed.length} EMPTY snapshot${removed.length === 1 ? "" : "s"} - there were no files in ${removed.length === 1 ? "it" : "them"}`,
            { snapshots: removed.join(", ") },
        );
    }
    return removed.length === contents.empty.length && (contents.hasFiles || contents.good.length === 0);
}

/**
 * The retention plan for the snapshots `names`, for `prune` and for the end of a
 * run alike. The policy goes over the backups that are dated in the past: a name
 * dated in the future would take the place of a real one in every tier, and one
 * that is no backup takes no place either. Both are the first to go, but one with
 * files that a run without a source saved stays: they can be the only copy.
 * Without a single backup dated in the past everything stays, for the same reason.
 * Those of which nobody knows whose they are (`others`) take no place, and stay.
 */
export function planPruning(
    names: readonly string[],
    contents: ArchiveContents,
    rules: ResolvedTarget["retention"],
    now: Date,
    others: readonly string[] = [],
): RetentionPlan {
    const { genuine, future } = splitFutureSnapshots(names, now);
    const good = genuine.filter((name) => contents.good.includes(name) && !others.includes(name));
    const alone = genuine.filter((name) => contents.good.includes(name) && others.includes(name));
    /** Entries for `keep`, all with one reason. */
    const kept = (list: string[], reason: string): RetentionPlan["keep"] => list.map((name) => ({ name, reasons: [reason] }));
    /** Newest first, like every RetentionPlan. */
    const sorted = (keep: RetentionPlan["keep"]): RetentionPlan["keep"] => keep.sort((a, b) => (a.name < b.name ? 1 : -1));
    if (good.length === 0) {
        return { keep: sorted([...kept(future, "future-dated"), ...kept(genuine, "no other backup")]), prune: [] };
    }
    const plan = planRetention(good, rules, now);
    const leftover = names.filter((name) => contents.leftover.includes(name));
    const garbage = [...genuine.filter((name) => contents.empty.includes(name)), ...future.filter((name) => !leftover.includes(name))];
    return { keep: sorted([...plan.keep, ...kept(leftover, "not complete, not deleted"), ...kept(alone, "not known to be of this target, left alone")]), prune: [...garbage.reverse(), ...plan.prune] };
}

/**
 * Delete one snapshot of such a plan. One that is `empty` is deleted only while it
 * is: it can also be the newest of all, which `remove` rightly refuses.
 */
export async function deletePlanned(name: string, contents: ArchiveContents, store: Pick<SnapshotStore, "remove" | "removeEmpty">): Promise<void> {
    if (!contents.empty.includes(name)) {
        await store.remove(name);
    } else if (!(await store.removeEmpty(name))) {
        throw new SnapshotStoreError(`${name} is not empty any more`);
    }
}

/**
 * The line each pipeline logs when it actually starts moving data - after the
 * window dedup and the guards, so a target that had nothing to do never
 * announces a backup it is not making. It names both ends because that is the
 * question a log reader has at 3am ("which machine was this pulling from?"),
 * and neither the target name nor the destination alone answers it.
 */
function startLine(target: ResolvedTarget, destination: string, options: TargetRunOptions): string {
    const verb = options.dryRun === true ? "dry run: checking" : "backing up";
    return `${verb} ${sanitize(formatEndpoint(target.src))} -> ${destination}`;
}

/**
 * What a run says when its destination is empty although it was backed up to
 * before: an unmounted disk leaves an ordinary empty directory behind, and a run
 * that fills it reports a success while the real copy grows old. `what` is the
 * name of the destination, with what it is. Without `lastAt` no run was ever
 * finished, but an earlier one wrote to another folder in that place: a disk that
 * dropped out in the first run, and the second one filled the system disk.
 * A systemd unit keeps seeing the bare folder below a disk that was mounted after it was started.
 */
export function emptyDestination(what: string, lastAt: Date | null, target: ResolvedTarget): string {
    return (
        `${what} is EMPTY, but ${lastAt === null ? "an earlier run had begun to fill it" : `this target was last backed up ${formatUtc(lastAt)}`} - ` +
        "is its disk mounted? " +
        (process.platform === "linux" && target.dst.kind === "local"
            ? "If it is: a service that was started before that sees it only after `sudo backupkit service restart`. "
            : "") +
        "If you moved or " +
        `emptied it yourself, start a new one with \`backupkit run ${target.name} --force\``
    );
}

/** Everything one MIRROR run needs beyond the target itself - every seam injectable for tests. */
export interface MirrorRunnerDeps {
    /** Logger (already child-scoped to the target by the caller). */
    log: Logger;
    /** Clock. */
    now: () => Date;
    /** Absolute local rsync binary (already probed against the version floor). */
    rsyncBin: string;
    /** Prebuilt ssh token array for this target's remote ([] for local-only transfers). */
    sshTokens: string[];
    /** Whether the server with the copy is a Mac; `fitToDisk` knows it of this machine. */
    macReceiver?: boolean;
    /** COMPLETE child env for rsync spawns (exec semantics), or undefined for exec's minimal default. */
    env: Record<string, string> | undefined;
    /** The transfer function (production: rsync/'s runTransfer). */
    transfer: typeof runTransfer;
    /** The pre-transfer estimator (production: rsync/'s dryRunStats) - the collapse guard's only input. */
    estimate: typeof dryRunStats;
    /** Spawn function for the verify pass and forwarded into transfer/estimate. */
    execFn: ExecFn;
    /**
     * Stats of this target's newest run that completed a transfer, or null when
     * there is no such run on record - the baseline for the collapse guard.
     * Called at most once per run, BEFORE the transfer.
     */
    previousStats: () => Promise<RunStats | null>;
    /**
     * When this target last completed a run, or null when it never has - the
     * window-dedup input. A mirror writes no snapshot, so its run reports are
     * the only record that a schedule window was fulfilled.
     */
    lastRunAt: () => Promise<Date | null>;
    /** Whether what this target last wrote to its destination was a mirror, and a whole one (`lastWroteMirror`). */
    mirroredBefore: () => Promise<"whole" | "part" | "no">;
    /** Whether somebody has begun a new copy with `--force`, which is not finished yet (`isStartedOver`). */
    startedOver: () => Promise<boolean>;
    /**
     * How many snapshots there are in the destination, and how many of them no mirror can have put there: they were made after
     * this one last wrote there, and are not in the source. Asked only when this run would delete something.
     */
    snapshotsThere: () => Promise<{ all: number; strange: number }>;
    /** The names at the top of a copy on a server. Asked only of a Mac, for the `.DS_Store` of Finder. */
    serverTop: () => Promise<string[]>;
    /** What tells the folder of the copy from every other one, also from one on another disk in its place (`folderOf`). */
    folder: () => Promise<DestinationFolder | null>;
    /** Those that earlier runs of this target have mirrored to, the last one first. */
    knownFolders: () => Promise<readonly string[]>;
    /** Whether the config on disk no longer says the same of this target as the one that this process goes by (`outdated`). */
    outdated: () => Promise<boolean>;
    /**
     * Record that this run is going to write to the copy, before it does. A run that was
     * killed left no report, and the snapshots of an archive that it had copied were taken for ones that
     * somebody had made in the copy: every run after it was refused. The final report replaces this one.
     */
    saved: (report: TargetRunReport) => Promise<void>;
}

/** What tells the folder of a destination from every other one. */
export interface DestinationFolder {
    /** Its number and when it was made, and then the source of the copy. */
    id: string;
    /** Whether it keeps those for as long as it exists. Then a folder with others is certainly another one. */
    lasting: boolean;
}

/**
 * Take the right to write in the top folder of a copy away from everybody but its
 * owner. rsync gives it the mode of the source, where a group often has that right,
 * and nobody else may write in a destination: every run after the first was refused.
 * When it does not work, the next run says so.
 */
export async function closeTop(path: string): Promise<void> {
    const mode = await stat(path).then((found) => found.mode & 0o7777, () => 0);
    if ((mode & 0o022) !== 0) {
        await chmod(path, mode & ~0o022).catch(() => undefined);
    }
}

/**
 * Why a mirror must not go into a folder that is mostly something else, or null.
 * A mirror deletes what the source does not have, and nothing but the config says
 * that the folder is the right one: a target whose `mode` was changed from
 * snapshot to mirror lost its whole archive, and the run was a success. A copy
 * that was made in another way, or by a run that nobody recorded, has most of its
 * files in common with the source and is taken over.
 *
 * Every run looks, however often it mirrored to that path before: a second disk
 * with the name of the first is mounted in the same place, and it was emptied
 * because "the last run was a mirror too". What settles it is whether the folder
 * is the very one that an earlier run mirrored to (`whichFolder`). Where a disk or a
 * server cannot tell, counting has to do. `left` is how many files and folders
 * that run left there. A source whose every file is new since then deletes them
 * all, and rightly: they are still there, and nothing else is.
 *
 * Never when there are snapshots in it that the last mirror cannot have put there,
 * whatever folder it is and however the numbers are. A target that was a mirror
 * first, and has made snapshots in the same folder since, lost all of them to a
 * scheduler that still had the old config. An older copy that lay next to them had more
 * in common with the source than all of them together had files.
 */
async function foreignFolder(
    estimated: RsyncStats,
    target: ResolvedTarget,
    mirrored: "whole" | "part" | "no",
    left: number,
    which: "known" | "another" | "unsure",
    snapshotsThere: MirrorRunnerDeps["snapshotsThere"],
): Promise<string | null> {
    const deleted = estimated.deletedFiles;
    if (deleted <= 0) {
        return null;
    }
    const shared = estimated.entries - 1 - estimated.createdFiles;
    const few = 1 + left / 100;
    const asLeft = left > 0 && shared + deleted >= left - few && deleted <= left + few;
    const ours = which === "known" || deleted <= shared || (which === "unsure" && asLeft);
    /** Whether nothing is there but what the last run left, as far as anybody can tell without a list of it. */
    const nothingElse = which === "known" || mirrored === "part" || shared + deleted <= left + few;
    const there = sanitize(formatEndpoint(target.dst));
    const would = `a mirror would delete ${deleted} ${deleted === 1 ? "file or folder" : "files and folders"} in it`;
    const override = `If they can go, run \`backupkit run --force ${target.name}\``;
    let snapshots: number;
    try {
        const { all, strange } = await snapshotsThere();
        snapshots = nothingElse ? strange : all;
    } catch (error) {
        if (isTransientFailure(error)) {
            throw error;
        }
        if (ours && nothingElse) {
            return null;
        }
        // A server that allows rsync and nothing else: without this, no run says how to go on.
        return `it cannot be seen whether there are snapshots in ${there}, and ${would}: ${describeError(error)}. ${override}`;
    }
    if (ours && snapshots === 0) {
        return null;
    }
    return (
        `${there} is not ${ours ? "only " : ""}a copy of the source: ${would}` +
        `${snapshots === 0 ? "" : `, with ${snapshots} snapshot${snapshots === 1 ? "" : "s"}`}. Nothing was changed. ` +
        `Is "destination" right, and is it the right disk? ${override}`
    );
}

/**
 * Run one MIRROR target: window dedup, pre-transfer estimate, collapse guard,
 * transfer straight into `<destination>`, optional verify pass. Returns a
 * report on every path; nothing escapes (the caller has taken the lock).
 *
 * What this pipeline deliberately does NOT have, and why: no lock of its own (the
 * store's would live inside the mirrored tree, where `--delete` would remove it,
 * so `Backupkit.aloneIn` keeps one in the state directory), no `.partial` and no promote (the destination IS the tree - there
 * is nothing to promote it from), no retention (no history), and no disk guard
 * (a mirror frees roughly what it writes instead of adding a snapshot).
 *
 * What it keeps is the guard that matters here: every transfer runs `--delete
 * --force`, and a mirror cannot undo one, so the collapse check runs BEFORE the
 * transfer and refuses it. `--force` with the target's name is the operator's override.
 */
export async function runMirror(
    target: ResolvedTarget,
    deps: MirrorRunnerDeps,
    options: TargetRunOptions = {},
): Promise<TargetRunReport> {
    const start = deps.now();
    const attempts: TransferAttempt[] = [];
    let stats: RunStats | null = null;
    let missing: MissingFiles = { skippedFiles: [] };
    let contentCollapse: TargetRunReport["contentCollapse"] = null;
    /** Whether this run begins a new copy by `--force`, and the last one is elsewhere, or gone. */
    let startedOver = false;
    /** Whether the last look refused this run because it goes by an old config. */
    let byOldConfig = false;
    /** The folder that this run mirrors to, once it may, by each name it has had since (`remember`). */
    const folders: string[] = [];

    /** Assemble the final report. A mirror has no snapshot and no archive listing, so those fields stay null. */
    const report = (status: TargetRunReport["status"], reason: RunReason | null, error: string | null): TargetRunReport => ({
        runId: runIdFor(start, target.name),
        target: target.name,
        direction: target.direction,
        snapshot: null,
        status,
        reason,
        startedAt: start.toISOString(),
        finishedAt: deps.now().toISOString(),
        attempts,
        stats,
        ...missing,
        error,
        contentCollapse,
        historyInsertion: null,
        completeCount: null,
        ...(folders.length === 0 ? {} : { folders: [...new Set(folders)] }),
        ...(startedOver ? { startedOver } : {}),
    });

    try {
        // Window dedup: this target already completed a run in the current
        // schedule bucket = idempotent skip. The snapshot pipeline asks the
        // archive listing; a mirror has none, so it asks its own run reports.
        const last = options.override === true ? null : await deps.lastRunAt();
        if (options.force !== true) {
            if (last !== null && windowIndex(target.schedule, last) === windowIndex(target.schedule, start) && !(await deps.startedOver())) {
                deps.log.debug("already backed up in this window - nothing to do", {
                    lastRunAt: last.toISOString(),
                });
                return report("skipped", "window", null);
            }
        }

        deps.log.info(startLine(target, sanitize(formatEndpoint(target.dst)), options));

        const execWithSignal: ExecFn = (bin, args, execOptions) =>
            deps.execFn(bin, args, { ...execOptions, signal: options.signal });
        const spec = await fitToDisk({ ...specFor(target, target.dst, null, deps), mirror: { maxDelete: 0 } });

        // The estimate is NOT optional here the way the disk guard's is: it is
        // the collapse guard's only view of the source, and it is the last point
        // at which this run can still be refused. Every look also renews what
        // the transfer after it may delete.
        const previous = await deps.previousStats();
        const hadFiles = previous !== null && previous.totalFiles > 1;
        let emptyCopy: string | null = null;
        /** Whether there is nothing in the copy. */
        let bare = false;
        let deletes = 0;
        let foreign: string | null = null;
        /** What the first look said that would be deleted. That was fine, and a retry goes on with the same. */
        let agreed = 0;
        const mirrored = await deps.mirroredBefore();
        /**
         * Which folder this is: one of those that this target has mirrored this source to, or certainly another, or nobody can say.
         * `last` is whether it is the one that was written to last. Only then is it no wonder when there is nothing in it: the
         * bare mount point of a disk that is away can have been mirrored to as well, before the disk was there. `elsewhere` is
         * whether it is certainly not that one, and `differs` whether it does not look like it: not when the server cannot say.
         */
        const whichFolder = async (): Promise<{ which: "known" | "another" | "unsure"; last: boolean; elsewhere: boolean; differs: boolean }> => {
            const here = await deps.folder();
            const seen = [...folders, ...(await deps.knownFolders())];
            const other = seen.length > 0 && here !== null && (here.lasting || seen.some((id) => isSameFolder(id, here.id)));
            return {
                which: here !== null && seen.includes(here.id) ? "known" : other ? "another" : "unsure",
                last: isSameFolder(seen[0], here?.id),
                elsewhere: isElsewhere(here, seen),
                differs: here !== null && seen.length > 0 && !isSameFolder(seen[0], here.id),
            };
        };
        /**
         * Write down which folder this is, once this run may write to it. And again after it has: rsync gives it the date of the
         * source, and a Mac then says that it was made on that date as well, if that is earlier. The next run did not know it.
         */
        const remember = async (): Promise<void> => {
            const id = (await deps.folder())?.id ?? (target.dst.kind === "local" ? NAMELESS : null);
            // Not when its disk went away meanwhile.
            if (id !== null && (folders.length === 0 || folders[0].split(":")[0] === id.split(":")[0])) {
                folders.unshift(id);
            }
        };
        /** Write down what this run has to say of itself so far, for when it is killed. */
        const begin = async (): Promise<void> => deps.saved(report("aborted", "unfinished", "backupkit was stopped while it updated the copy"));
        const look = async (): Promise<RunStats> => {
            const estimated = await deps.estimate({
                rsyncBin: deps.rsyncBin,
                spec,
                log: deps.log,
                env: deps.env,
                execFn: execWithSignal,
                signal: options.signal,
            });
            spec.mirror = { maxDelete: deletionLimit(estimated) };
            deletes = estimated.deletedFiles;
            // Finder leaves a `.DS_Store` in a new disk that somebody has looked at, and in the empty folder of one that is away.
            // On a server that takes a command, so only when there is one thing in it.
            const single = deps.macReceiver && deletes + estimated.entries - 1 - estimated.createdFiles === 1;
            const names = target.dst.kind === "local" ? readdir(target.dst.path) : single ? deps.serverTop() : Promise.resolve([]);
            const top: string[] = await names.catch(() => []);
            const finder = top.includes(".DS_Store") ? 1 : 0;
            byOldConfig = deletes > finder && (await deps.outdated());
            if (byOldConfig) {
                foreign =
                    `${CONFIG_CHANGED}, and by the old one a mirror would delete ${deletes} ` +
                    `${deletes === 1 ? "file or folder" : "files and folders"} in ${sanitize(formatEndpoint(target.dst))}. Nothing was changed. Stop backupkit and start it again`;
            } else if (options.override === true || deletes <= agreed) {
                foreign = null;
            } else {
                const without = { ...estimated, deletedFiles: deletes - finder };
                foreign = await foreignFolder(without, target, mirrored, (previous?.totalFiles ?? 1) - 1, (await whichFolder()).which, deps.snapshotsThere);
            }
            // Nothing to delete and everything to create, up to the destination
            // directory itself: there is nothing in it, or it is not there. A
            // `.DS_Store` is deleted, or the source has one too and it is not created.
            const nothingThere =
                deletes <= finder &&
                estimated.createdFiles >= estimated.entries - 1 - (finder - deletes) &&
                !(spec.rewritesNames === true && (await hasKept(spec.dst.path)));
            bare = nothingThere;
            /** Whether the copy has to have something in it, by what is on record. */
            const wasFilled = async (): Promise<boolean> =>
                last === null ? (await whichFolder()).elsewhere : hadFiles && !(await whichFolder()).last;
            emptyCopy =
                options.override !== true && nothingThere && estimated.entries > 1 && (await wasFilled())
                    ? emptyDestination(`the copy ${sanitize(formatEndpoint(target.dst))}`, last, target)
                    : null;
            return {
                filesTransferred: 0,
                bytesTransferred: 0,
                totalFiles: estimated.totalFiles,
                folders: estimated.folders,
                deltaBytes: estimated.totalTransferredSize,
            };
        };
        const before = await look();
        agreed = deletes;
        stats = before;

        if (options.override !== true) {
            contentCollapse = collapseAgainst(previous, stats);
        }
        if (contentCollapse !== null) {
            deps.log.error(
                `the source has ${contentCollapse.files ?? "an unmeasurable number of"} files where the last run saw ` +
                    `${contentCollapse.previousFiles} - refusing to mirror`,
                {
                    previousFiles: contentCollapse.previousFiles,
                    files: contentCollapse.files ?? "unmeasured",
                    destination: sanitize(target.destination),
                    hint:
                        "check that the source is fully mounted and intact (a mirror deletes whatever the source no " +
                        "longer has, and cannot undo it), then run `backupkit run --force " +
                        `${target.name}\` to mirror it anyway`,
                },
            );
            // A dry run too: what a real run would do is the whole point of
            // asking, and `backupkit run` prints a refusal only from the report.
            return report(
                "failed",
                "content-collapse",
                `the source holds ${contentCollapse.files ?? "an unmeasurable number of"} files against ` +
                    `${contentCollapse.previousFiles} at the last run, and mirroring that deletes the rest of the copy - ` +
                    `${isMounted(target.exclude)} ` +
                    "Nothing was changed; if the files really are gone, run " +
                    `\`backupkit run --force ${target.name}\``,
            );
        }
        // Not left to the comparison above: there may be nothing to compare
        // with, and a source of one file does not even halve - rsync counts the
        // directory too, so that one goes from 2 to 1.
        if (options.override !== true && hasNoFiles(before)) {
            const empty =
                `${nothingIn(before).replace(/,$/, "")}, and mirroring that deletes the whole copy - ${isMounted(target.exclude)} Nothing was changed; ` +
                `if it really is empty, run \`backupkit run --force ${target.name}\``;
            logRunFailure(deps, new Error(empty), empty, start);
            return report("failed", "content-collapse", empty);
        }
        if (emptyCopy !== null) {
            logRunFailure(deps, new Error(emptyCopy), emptyCopy, start);
            return report("failed", null, emptyCopy);
        }
        if (foreign !== null) {
            logRunFailure(deps, new Error(foreign), foreign, start);
            return report("failed", byOldConfig ? "config-changed" : null, foreign);
        }
        if (options.dryRun === true) {
            stats = { ...before, deletedFiles: deletes };
            return report("success", "dry-run", hasNoFiles(before) ? NO_FILES : null);
        }

        startedOver = options.override === true && (bare || (await whichFolder()).differs);
        await remember();
        await begin();
        let deleted = 0;
        /** Copy, also a second time for `checkCopy`. */
        const copy = async (earlier: RunStats | null): Promise<TransferResult> => {
            spec.checksum = earlier !== null;
            const copied = deps.transfer({
                rsyncBin: deps.rsyncBin,
                spec,
                retryAttempts: target.retry.attempts,
                log: deps.log,
                env: deps.env,
                signal: options.signal,
                execFn: execWithSignal,
                attemptLog: attempts,
                // Against this run's own first look, so it holds under --force too.
                recheck: async () => {
                    const lost = collapseAgainst(before, await look());
                    const problem =
                        lost === null
                            ? (emptyCopy ?? foreign)
                            : `the source had ${lost.previousFiles} files when this run started and has ${lost.files ?? "an unknown number of"} now - ` +
                              "refusing to continue the mirror";
                    if (problem !== null) {
                        throw new TransferError(problem, { exitCode: null, retriable: false, stderrTail: "" });
                    }
                    await begin();
                },
            });
            const result = await copied.catch(async (error: unknown) => {
                if (target.dst.kind === "local") {
                    await closeTop(target.dst.path);
                }
                // A server that went away would only cost more time. One with a full disk did not, and with nothing copied yet, the
                // new copy was "EMPTY" to every run after it.
                if (target.dst.kind === "local" || !isTransientFailure(error)) {
                    await remember();
                }
                throw error;
            });
            if (target.dst.kind === "local") {
                await closeTop(target.dst.path);
            }
            await remember();
            missing = missingFiles(result);
            stats = transferStats(result, earlier);
            deleted += result.stats?.deletedFiles ?? 0;
            stats = stats === null ? null : { ...stats, deletedFiles: deleted };
            return result;
        };
        let result = await copy(null);

        // Optional verify pass. Unlike the snapshot pipeline's, a failure here
        // cannot withhold anything - the destination is already updated - so it
        // is a loud failed report and nothing more.
        let changing: string | null = null;
        if (target.rsync.verify) {
            const checked = await checkCopy(
                () => verifyTransfer({ ...deps, spec, transferred: result, signal: options.signal, execFn: execWithSignal }),
                async () => {
                    result = await copy(stats);
                    return null;
                },
                () => result.leftOut,
                deps.log,
                options.signal,
            );
            const failure = verifyFailure(checked.wrong);
            if (failure !== null) {
                const count = checked.wrong.length;
                deps.log.error(`verification failed - ${count} file${count === 1 ? "" : "s"} in the copy do not match the source`, {
                    changedLines: count,
                });
                return report("failed", "verify-failed", failure);
            }
            changing = checked.changing;
        }

        const nothing = nothingCopied(result, deleted === 0 ? "the copy was not updated" : `the copy has no new files, and lost ${deleted} that the source no longer has`);
        if (nothing !== null) {
            logRunFailure(deps, new Error(nothing), nothing, start);
            return report("failed", null, nothing);
        }

        if (changing !== null) {
            deps.log.warn(changing);
        }
        const flawed = changing !== null || (stats !== null && hasNoFiles(stats));
        const done = report(flawed ? "warning" : result.status, null, [...(changing === null ? [] : [changing]), ...result.flaws].join("; ") || null);
        logFinished(
            deps.log,
            done,
            `${sanitize(target.destination)}${done.status === "warning" ? " updated" : " now mirrors the source"}`,
            NOTHING_COPIED,
        );
        return done;
    } catch (error) {
        const message = describeError(error);
        if (options.signal?.aborted === true) {
            deps.log.failure("warn", "stopped before finishing - shutdown requested");
            return report("aborted", "aborted", message);
        }
        logRunFailure(deps, error, message, start);
        return report("failed", byOldConfig ? "config-changed" : null, message);
    }
}

/** What is said when nothing is deleted because the config is another one by now (`outdated`), by the scheduler or by a run that takes long. */
const CONFIG_CHANGED = "the config was changed or moved since backupkit read it";

/**
 * What stands for the folder of a run that was to another place than the archive is in now, or that could not compare the two. No folder
 * has this name, so what such a run knows is known by name only.
 */
export const MOVED = "moved";

/** What a run writes down for a folder that says neither its number nor when it was made, such as a whole exFAT disk. */
export const NAMELESS = "?";

/** Whether two `DestinationFolder.id` are of one folder, whatever the source of the copy in it is. */
export function isSameFolder(a: string | undefined, b: string | undefined): boolean {
    return a !== undefined && a.split(" ")[0] === b?.split(" ")[0];
}

/**
 * Whether the folder `here` is certainly not the one that the last run wrote to, out of
 * those that the runs wrote to, the last one first: the disk of that one is away, and this
 * is what was under it. Other disks have to be `lasting`, or known, to say so.
 */
export function isElsewhere(here: DestinationFolder | null, seen: readonly string[]): boolean {
    return here !== null && seen.length > 0 && !isSameFolder(seen[0], here.id) && (here.lasting || seen.includes(here.id));
}

/**
 * Whether the empty archive in the folder `here` is the new one that somebody has begun with `--force`, and that has no snapshot
 * yet. On a server that is not known by its folder, but by what was copied there (`resumed`). Without this a first copy that a
 * dropped link had cut off was never gone on with: every run after it said again that the archive is empty.
 */
export function isNewArchive(here: DestinationFolder | null, seen: readonly string[], resumed: boolean): boolean {
    return isSameFolder(seen[0], here?.id) || (resumed && !isElsewhere(here, seen));
}

/** The report fields that say which source files are not in the copy. */
type MissingFiles = Pick<TargetRunReport, "skippedFiles" | "skippedCount" | "mergedNames" | "stored" | "storedFiles">;

/** Those fields for one finished transfer. */
function missingFiles(result: TransferResult): MissingFiles {
    const skippedFiles = result.skippedFiles.slice(0, 100);
    return {
        skippedFiles,
        ...(result.skippedCount > skippedFiles.length ? { skippedCount: result.skippedCount } : {}),
        ...(result.mergedNames > 0 ? { mergedNames: result.mergedNames } : {}),
        ...(result.stored === null ? {} : { stored: result.stored }),
        ...(result.storedFiles === null ? {} : { storedFiles: result.storedFiles }),
    };
}

/** What the finish line says when a run had nothing to copy. */
const NOTHING_COPIED = "no new or changed files";

/**
 * The line that says a backup EXISTS: green when it is whole, yellow - naming
 * what is wrong with it - when it is not. `idle` is what it says about a run
 * that copied no file at all. What a mirror deleted cannot be got back, so it says that too.
 */
function logFinished(log: Logger, report: TargetRunReport, where: string, idle: string): void {
    const took = formatDuration(new Date(report.finishedAt).getTime() - new Date(report.startedAt).getTime());
    const stats = report.stats;
    const deleted = stats?.deletedFiles ?? 0;
    const copied =
        (stats === null
            ? ""
            : stats.filesTransferred === 0
              ? `, ${idle}`
              : `, ${stats.filesTransferred} file${stats.filesTransferred === 1 ? "" : "s"} copied (${formatBytes(stats.bytesTransferred)})`) +
        (deleted === 0 ? "" : `, ${deleted} deleted`);
    const caveat = snapshotCaveat(report);
    if (caveat === null && report.status === "success") {
        log.success(`backup finished in ${took}${copied} - ${where}`);
    } else if (caveat === null) {
        log.warn(`backup finished in ${took}${copied} - ${where}, but see the warning above`);
    } else {
        log.warn(`backup finished in ${took}${copied}, ${where}, but it is ${caveat}`);
    }
}

/**
 * The line a person reads when a backup did not finish - the most-read error
 * in the whole log, and until now the least informative: `backup failed` and
 * an error field.
 *
 * It carries two things that line did not. HOW LONG it ran, because five
 * seconds means it never got started and two hours means it nearly made it.
 * And WHAT HAPPENS NEXT, which is the question the reader actually has - the
 * level answers it on the same rule the scheduler uses: a transient failure
 * retries itself and is a warning, a permanent one needs a human and is an
 * error. The cause itself is already spelled out in `error` by the
 * classifiers, so this never restates it.
 */
function logRunFailure(
    deps: { log: Logger; now: () => Date },
    error: unknown,
    message: string,
    startedAt: Date,
): void {
    const transient = isTransientFailure(error);
    deps.log.failure(
        transient ? "warn" : "error",
        transient
            ? "backup FAILED on a temporary problem, will retry"
            : "backup FAILED and will not fix itself",
        { ranFor: formatDuration(deps.now().getTime() - startedAt.getTime()), error: message },
    );
}

/**
 * Run one SNAPSHOT target through the full pipeline and return its report - on
 * every path except live lock contention (`LockHeldError` is rethrown; the
 * engine aborts the invocation / the scheduler skips the tick). The caller
 * persists the report and feeds the backoff tracker.
 */
export async function runTarget(
    target: ResolvedTarget,
    deps: TargetRunnerDeps,
    options: TargetRunOptions = {},
): Promise<TargetRunReport> {
    const start = deps.now();
    const snapName = formatSnapshotName(start);
    const attempts: TransferAttempt[] = [];
    let snapshot: string | null = null;
    let stats: RunStats | null = null;
    let missing: MissingFiles = { skippedFiles: [] };
    let contentCollapse: TargetRunReport["contentCollapse"] = null;
    let historyInsertion: TargetRunReport["historyInsertion"] = null;
    let completeCount: number | null = null;
    /** The snapshots of which nobody knows whose they are, and that are left alone. */
    let others: string[] = [];
    let lookedUpTo: string | undefined;
    /** Whether the snapshot is getting its name: what goes wrong then does not say that it has not. */
    let saving = false;
    let lastBackup: Date | null = null;
    /** The folder of a local archive, once this run may write to it. */
    let folder: string | undefined;
    /** Whether this run begins a new archive by `--force`, or goes on with one that such a run has begun. */
    let startedOver = false;

    /** Assemble the final report from the pipeline outcome. */
    const report = (status: TargetRunReport["status"], reason: RunReason | null, error: string | null): TargetRunReport => ({
        runId: runIdFor(start, target.name),
        target: target.name,
        direction: target.direction,
        snapshot,
        status,
        reason,
        startedAt: start.toISOString(),
        finishedAt: deps.now().toISOString(),
        attempts,
        stats,
        ...missing,
        error,
        contentCollapse,
        historyInsertion,
        completeCount,
        ...(others.length === 0 ? {} : { others }),
        ...(lookedUpTo === undefined ? {} : { lookedUpTo }),
        ...(folder === undefined ? {} : { folders: [folder] }),
        ...(saving ? { maybeSaved: true } : {}),
        ...(startedOver ? { startedOver } : {}),
        // The archive knows it, also when no report does.
        ...(status !== "success" && status !== "warning" && lastBackup !== null ? { lastSuccessAt: lastBackup.toISOString() } : {}),
    });

    try {
        // A stop already in flight must not START a run. Without this the tick
        // acquires the destination lock and then immediately fails out of it -
        // two ssh round-trips of pure risk, and one more chance to leave the
        // lock behind, for a pipeline that was never going to transfer a byte.
        if (options.signal?.aborted === true) {
            return report("aborted", "aborted", "shutdown requested before the run started");
        }
        const pipeline = async (): Promise<TargetRunReport> => {
            // Prepare (spec step 2): sweep .deleting artifacts and claim any surviving
            // partial under this run's name. Skipped on dry-run (no writes).
            let resumed = false;
            /** The name of the unfinished snapshot to go on with. */
            let partial = snapName;
            if (options.dryRun === true) {
                // The real run counts what is in it already.
                const found = await deps.store.newestPartial();
                resumed = found !== null;
                partial = found ?? snapName;
            } else {
                resumed = (await deps.store.claimPartial(snapName, options.signal)).resumed;
                if (resumed) {
                    deps.log.debug(`resuming the last unfinished run (${snapName})`, { snapshot: snapName });
                }
            }

            const listed = await deps.store.listComplete();
            const contents = await deps.sort(listed);
            const complete = contents.good;
            const newest = complete.at(-1) ?? null;
            let ours = await deps.ours(complete);
            const byName = await deps.byName(complete);
            lastBackup = parseSnapshotName(splitFutureSnapshots(ours, start).genuine.at(-1) ?? "");
            const onlyFiles = options.dryRun !== true && (await deleteEmpty(contents, deps, options.signal));
            if (onlyFiles) {
                lookedUpTo = listed.filter((name) => name <= snapName).at(-1);
            }

            // The twin of `emptySource`, for the other end: retention never
            // deletes the newest snapshot, so an archive that has been backed up
            // to is never empty by itself. An unmounted archive disk is - and
            // the run then made a new archive on the system disk, called it a
            // success, and `list` showed one snapshot where there had been fifty.
            const nothingThere = listed.length === 0 && options.override !== true;
            const lastSuccess = nothingThere ? await deps.lastSuccessAt() : null;
            const here = target.dst.kind === "local" ? await deps.folder() : null;
            const seen = nothingThere ? await deps.knownFolders() : [];
            const goesOn = nothingThere && (await deps.startedOver()) && isNewArchive(here, seen, resumed);
            startedOver = goesOn || (listed.length === 0 && options.override === true);
            // Somebody has said that this is the place, also when nothing gets as far as being copied.
            folder = startedOver ? here?.id : undefined;
            if (lastSuccess !== null ? !goesOn : nothingThere && !resumed && isElsewhere(here, seen)) {
                const error = emptyDestination(`the archive ${sanitize(formatEndpoint(target.dst))}`, lastSuccess, target);
                logRunFailure(deps, new Error(error), error, start);
                return report("failed", null, error);
            }

            // Every child in the pipeline - estimate, transfer, verify - gets the
            // engine's shutdown signal, so graceful stop SIGTERMs whichever rsync
            // is in flight (spec section 6: no pass may overrun TimeoutStopSec).
            const execWithSignal: ExecFn = (bin, args, execOptions) =>
                deps.execFn(bin, args, { ...execOptions, signal: options.signal });
            const spec = await fitToDisk(specFor(target, partialEndpoint(target, partial), newest, deps));
            /** What a run would do, `anew`: as if there were no unfinished one. */
            const estimate = (anew = false, compare = false): Promise<RsyncStats> => {
                const dst = anew ? partialEndpoint(target, formatSnapshotName(new Date(start.getTime() + 1000))) : spec.dst;
                return deps.estimate({
                    rsyncBin: deps.rsyncBin,
                    spec: { ...spec, dst },
                    log: deps.log,
                    env: deps.env,
                    execFn: execWithSignal,
                    signal: options.signal,
                    ...(compare ? { compare } : {}),
                });
            };

            // The newest snapshot is not known to be ours. It can be of a target whose `destination` was copied along, or on
            // the disk of another machine that is mounted in the same place: retention deleted 11 of the 12 there were,
            // or nothing was ever backed up here, because that one was there in every window. Or another machine backs up
            // the same files, or the run reports are gone. What would have to be copied tells. Asked before the
            // transfer, and as if there were no unfinished one: a link that drops halfway leaves counts that say nothing.
            let strange = false;
            /** Whether nothing but its name said that it is of this target, and it is. */
            let moved = false;
            if (newest !== null && newest <= formatSnapshotName(deps.now()) && (!ours.includes(newest) || byName.includes(newest))) {
                const madeAt = parseSnapshotName(newest) as Date;
                const compared = await estimate(true, true).catch((error: unknown) => {
                    // The machine with the source is off by now, and the backup of this window has the name of one of ours:
                    // that was four failures and "NOT BACKED UP" in one night. The next window's run compares.
                    // Not when it was stopped: rsync ends like that too.
                    if (byName.includes(newest) && options.force !== true && options.signal?.aborted !== true && isTransientFailure(error) && windowIndex(target.schedule, madeAt) === windowIndex(target.schedule, start)) {
                        return null;
                    }
                    throw error;
                });
                if (compared === null) {
                    deps.log.info(`this window's backup is already in the archive - snapshot ${newest}`);
                    folder = MOVED;
                    return { ...report("skipped", "window", null), lastSuccessAt: madeAt.toISOString() };
                }
                const { totalFiles, folders, filesTransferred, createdFiles, createdFolders } = compared;
                const files = totalFiles - folders;
                strange = files === 0 || Math.max(filesTransferred, createdFiles - createdFolders) * 2 > files;
                if (strange) {
                    ours = ours.filter((name) => !byName.includes(name));
                    // There is little to link to in that one, and every backup of two targets in turns was a full copy.
                    spec.linkDestBase = ours.at(-1) ?? newest;
                } else {
                    moved = byName.includes(newest);
                    ours = [...ours.filter((name) => name !== newest), newest];
                    lastBackup = parseSnapshotName(newest);
                }
            }

            /** What an archive with the snapshots `names` is compared with. */
            const markOf = (names: string[]): Promise<HistoryMark | null> =>
                deps.previousHistory(names, { newest: names.filter((name) => name < snapName).at(-1), strange, ours });

            // Window dedup: a complete snapshot already in this schedule bucket = idempotent skip.
            if (options.force !== true && ours.length > 0) {
                const newestDate = parseSnapshotName(ours.at(-1) as string);
                if (newestDate !== null && windowIndex(target.schedule, newestDate) === windowIndex(target.schedule, start)) {
                    // Which machine made it does not matter; that it exists does.
                    deps.log.info(`this window's backup is already in the archive - snapshot ${ours.at(-1) as string}`);
                    // Just compared, in an archive that has another place now: the rest of it goes with that one, for `prune` too.
                    const mark = moved ? await markOf(complete) : null;
                    const left = complete.filter((name) => mark?.others?.includes(name));
                    historyInsertion = detectHistoryInsertion(complete, mark);
                    folder = moved ? here?.id : undefined;
                    const historyMark =
                        mark === null || newest === null || historyInsertion !== null
                            ? undefined
                            : { newest, count: complete.length - left.length, ...(left.length === 0 ? {} : { others: left }), ...(here === null ? {} : { folder: here.id }) };
                    return { ...report("skipped", "window", null), lastSuccessAt: newestDate.toISOString(), historyMark };
                }
            }

            // Clock-skew guard: the new name must sort strictly after the newest
            // complete name. It compares against EVERY complete name, including
            // future-dated ones: a name from the future is either a backwards
            // clock (in which case refusing is exactly right - the run would
            // otherwise write a snapshot that sorts before existing history) or
            // something a jailed writer planted, and the two are
            // indistinguishable from here. The escape hatch for the planted case
            // is `backupkit prune --force`, which CAN delete a future-dated name (see
            // `newestUndeletable`); auto-ignoring it would mean auto-deleting real
            // snapshots on any machine whose clock jumps backwards.
            if (newest !== null && snapName <= newest) {
                // Not ahead of the clock as it is NOW: another run saved it while
                // this one was still trying to reach the archive.
                if (newest <= formatSnapshotName(deps.now())) {
                    if (!ours.includes(newest)) {
                        const problem =
                            `another target or another machine saved snapshot ${newest} there at the same moment, so nothing was saved - ` +
                            'is "destination" right? Give each target its own';
                        logRunFailure(deps, new Error(problem), problem, start);
                        return report("failed", null, problem);
                    }
                    return { ...report("skipped", "window", null), lastSuccessAt: (parseSnapshotName(newest) as Date).toISOString() };
                }
                const { genuine, future } = splitFutureSnapshots(complete, start);
                // The remedy is part of the reason: it is all that `run` and `status` show.
                const problem =
                    `this host's clock (${formatUtc(start)}) is behind the newest snapshot in the archive, ${newest}, so nothing was saved - check the clock first` +
                    (future.length === 0
                        ? ""
                        : genuine.length === 0
                          ? `; only if it is right, ${moveAway(target, future)}`
                          : `; only if it is right, delete the snapshots dated in the future with \`backupkit prune ${target.name} --force\` ` +
                          `(\`backupkit prune ${target.name} --dry-run\` shows them)`);
                deps.log.error(problem, { newName: snapName, newest, futureDated: future.slice(0, 10).map(sanitize).join(", ") });
                return report("failed", "clock-skew", problem);
            }

            const starting = (): string => `${startLine(target, `snapshot ${snapName}`, options)}${resumed ? " (resuming the unfinished run)" : ""}`;

            /** What `estimate` said, once it was asked. */
            let estimated: RsyncStats | null = null;
            /** What the disk of the archive is short of for what is to be copied, or null. A dry run asks as well: it said that all was well, and every real one was refused. */
            const shortage = async (): Promise<string | null> => {
                const { minFree } = target;
                if (minFree === null || estimated === null) {
                    return null;
                }
                // Through the STORE, like every other archive-filesystem fact
                // this pipeline reads: that is what puts it behind the shutdown
                // signal and the truncated-output refusal. The engine used to
                // ask the remote itself, so this one query - inside the lock -
                // was the one child a `systemctl stop` could not kill.
                const totalBytes = await deps.store.totalBytes();
                if (minFree.kind === "percent" && totalBytes === null) {
                    deps.log.warn("cannot read the filesystem size - ignoring the minFree percentage this run");
                }
                /** Whether there is room for these, with so many bytes more than are free now. */
                const decide = async (wanted: RsyncStats, freed = 0): Promise<DiskGuardDecision> =>
                    evaluateDiskGuard({
                        deltaBytes: wanted.totalTransferredSize,
                        // The dry-run's transferred-file count = the files that need
                        // a NEW inode (unchanged files are hardlinked from
                        // --link-dest and need none).
                        newFiles: wanted.filesTransferred,
                        freeBytes: (await deps.store.freeBytes()) + freed,
                        freeInodes: await deps.store.freeInodes(),
                        totalBytes,
                        minFree,
                    });
                let decision = await decide(estimated);
                let hint = "";
                if (!decision.ok && resumed) {
                    // Half of a big file has to be sent again as a whole, and takes the space for that: after one dropped
                    // link there was never another backup. Not when it makes no difference: what was sent is sent.
                    const own = await deps.store.partialBytes(partial, options.signal);
                    const anew = own === null ? null : await estimate(true);
                    if (own === null || anew === null) {
                        // Not its name: every run gives it another one.
                        hint = `; the unfinished snapshot in ${sanitize(target.destination)}, whose name ends in .partial, takes space there as well - if this lasts, delete it, and the next run starts over`;
                    } else if ((await decide(anew, own)).ok) {
                        estimated = anew;
                        if (options.dryRun === true) {
                            return null;
                        }
                        deps.log.info("not enough free disk space to go on with the unfinished snapshot - deleting it, and starting over");
                        await deps.store.discardPartial(snapName);
                        resumed = false;
                        decision = await decide(anew);
                    }
                }
                const low = shortOf(decision);
                const short = low === null ? null : `${low}${hint}`;
                if (short !== null) {
                    if (!deps.diskLowTargets.has(target.name)) {
                        deps.diskLowTargets.add(target.name);
                        // The SENTENCE carries the numbers, in the units a
                        // person thinks in: `requiredBytes=12884901888` is a
                        // figure the reader has to divide by 1024 three times
                        // before it means "12 GiB". The raw counts stay as
                        // fields for the log file, where a machine reads them.
                        deps.log.error(
                            `not enough free disk space - ${short}; skipping this run`,
                            {
                                requiredBytes: decision.requiredBytes,
                                freeBytes: decision.freeBytes,
                                floorBytes: decision.floorBytes,
                                requiredInodes: decision.requiredInodes ?? "unknown",
                                freeInodes: decision.freeInodes ?? "unknown",
                            },
                        );
                    }
                } else if (deps.diskLowTargets.delete(target.name)) {
                    deps.log.info("disk space recovered - resuming runs");
                }
                return short;
            };

            /** What the run is going to do. Each one failed at a file of the unfinished snapshot that a crash had left half a record of. */
            const sizeUp = (): Promise<RsyncStats> =>
                estimate().catch(async (error: unknown) => {
                    if (!resumed || !(error instanceof TransferError) || !hasBrokenRecord(error.stderrTail, `${partial}.partial`)) {
                        throw error;
                    }
                    resumed = false;
                    if (options.dryRun === true) {
                        return estimate(true);
                    }
                    deps.log.warn("the unfinished snapshot was damaged when it was cut off - deleting it, and starting over");
                    await deps.store.discardPartial(snapName);
                    return estimate();
                });

            // Dry-run: estimate only - no claim, no transfer, no writes; retention planned, not executed.
            if (options.dryRun === true) {
                deps.log.info(starting());
                estimated = await sizeUp();
                stats = {
                    filesTransferred: 0,
                    bytesTransferred: 0,
                    totalFiles: estimated.totalFiles,
                    folders: estimated.folders,
                    deltaBytes: estimated.totalTransferredSize,
                };
                const empty = emptySource(target, estimated, contents.hasFiles, await deps.previousStats(), resumed ? estimated.deletedFiles : 0);
                if (empty !== null) {
                    logRunFailure(deps, new Error(empty), empty, start);
                    return report("failed", "content-collapse", empty);
                }
                const low = await shortage();
                if (low !== null) {
                    return report("skipped", "disk-low", low);
                }
                // More than was asked first, when it would start over.
                stats.deltaBytes = estimated.totalTransferredSize;
                const mark = await markOf(complete);
                const insertion = detectHistoryInsertion(complete, mark);
                const held =
                    insertion !== null
                        ? insertionProblem({ target: target.name, historyInsertion: insertion })[0]
                        : collapseAgainst(await deps.previousStats(), stats) !== null
                          ? "the source has far fewer files than an earlier backup"
                          : null;
                if (target.retention !== null && held !== null) {
                    deps.log.info(`dry run: retention would delete nothing: ${held}`);
                } else if (target.retention !== null) {
                    // With the snapshot that a real run would make.
                    const planned = { ...contents, good: [...complete, snapName] };
                    const plan = planPruning([...listed, snapName], planned, target.retention, start, mark?.others);
                    deps.log.info(`dry run: retention would prune ${plan.prune.length} snapshot${plan.prune.length === 1 ? "" : "s"}`, {
                        count: plan.prune.length,
                    });
                }
                // It is what somebody tries an `exclude` list with.
                return report("success", "dry-run", hasNoFiles(estimated) ? NO_FILES : null);
            }

            // For the disk guard, and for a run that has something to lose: a
            // transfer from an empty source first deletes what an interrupted
            // run had sent, so after the transfer is too late to look.
            if (target.minFree !== null || resumed) {
                estimated = await sizeUp();
                const empty = emptySource(target, estimated, contents.hasFiles, await deps.previousStats(), resumed ? estimated.deletedFiles : 0);
                if (empty !== null) {
                    logRunFailure(deps, new Error(empty), empty, start);
                    return report("failed", "content-collapse", empty);
                }
            }

            // Disk guard (skipped entirely when minFree is false).
            const short = await shortage();
            if (short !== null) {
                return report("skipped", "disk-low", short);
            }

            // Not before the guards: the daemon announced a backup every five
            // minutes to a disk that had been full for a day.
            deps.log.info(starting());
            snapshot = snapName;

            // Transfer with the retry loop, aborting on the engine's shutdown signal.
            /** Copy, also a second time for `checkCopy`. */
            const copy = async (earlier: RunStats | null): Promise<TransferResult> => {
                spec.checksum = earlier !== null;
                const result = await deps.transfer({
                    rsyncBin: deps.rsyncBin,
                    spec,
                    retryAttempts: target.retry.attempts,
                    log: deps.log,
                    env: deps.env,
                    signal: options.signal,
                    execFn: execWithSignal,
                    attemptLog: attempts,
                    // The second time it holds a finished transfer: nothing in it is in doubt.
                    staging: {
                        resumed: resumed && earlier === null,
                        files: earlier?.totalFiles,
                        discard: () => deps.store.discardPartial(snapName),
                        separate: () => deps.store.separatePartial(snapName, options.signal),
                    },
                });
                missing = missingFiles(result);
                stats = transferStats(result, earlier, estimated?.totalTransferredSize);
                return result;
            };
            /** The report of a run whose transfer left nothing worth saving, or null. */
            const nothingToSave = async (result: TransferResult): Promise<TargetRunReport | null> => {
                // Before `emptySource`: a file left out of the last pass is not in its count.
                const nothing = nothingCopied(result, "nothing was saved");
                if (nothing !== null) {
                    logRunFailure(deps, new Error(nothing), nothing, start);
                    return report("failed", null, nothing);
                }
                const empty = stats === null ? null : emptySource(target, stats, contents.hasFiles, await deps.previousStats(), result.stats?.deletedFiles);
                if (empty !== null) {
                    logRunFailure(deps, new Error(empty), empty, start);
                    return report("failed", "content-collapse", empty);
                }
                return null;
            };
            folder = target.dst.kind === "local" ? (here?.id ?? NAMELESS) : undefined;
            // A power cut during the first one left nothing on record, and without its disk the next run filled the bare mount point.
            await deps.saved(report("aborted", "unfinished", "backupkit was stopped while it copied"));
            let result = await copy(null);
            const refused = await nothingToSave(result);
            if (refused !== null) {
                return refused;
            }

            // Optional verify pass: --checksum dry-run against the partial; what is wrong with it fails loudly.
            // A shutdown during it rejects, and lands in the catch below as an abort.
            let changing: string | null = null;
            if (target.rsync.verify) {
                const checked = await checkCopy(
                    () => verifyTransfer({ ...deps, spec, transferred: result, signal: options.signal, execFn: execWithSignal }),
                    async () => {
                        result = await copy(stats);
                        return nothingToSave(result);
                    },
                    () => result.leftOut,
                    deps.log,
                    options.signal,
                );
                const failure = verifyFailure(checked.wrong);
                if (failure !== null) {
                    deps.log.error("verification failed - the unfinished snapshot was kept, not saved as a backup", {
                        changedLines: checked.wrong.length,
                    });
                }
                if (checked.failed !== null || failure !== null) {
                    return checked.failed ?? report("failed", "verify-failed", failure);
                }
                changing = checked.changing;
            }

            // Judged BEFORE the promote, so the finish line and the report call
            // a collapsed snapshot - or the empty first one of a source with no
            // files in it, or no disk - what it is instead of a success.
            contentCollapse = collapseAgainst(await deps.previousStats(), stats === null ? null : savedStats(stats, missing));
            const flawed = contentCollapse !== null || changing !== null || (stats !== null && hasNoFiles(stats));
            const status = flawed ? "warning" : result.status;
            if (changing !== null) {
                deps.log.warn(changing);
            }

            /** Name them once, in the first run after they came. Backups of this target can be among them, when its reports are gone or could not be written. */
            const tellOf = ({ length }: readonly string[]): void => {
                const [it, one] = length === 1 ? ["it", true] : ["them", false];
                if (length > 0) {
                    deps.log.warn(
                        `${length} snapshot${one ? "" : "s"} came since the last run on record, and nothing says that this target made ${it}, so retention leaves ${it} alone - ` +
                            `if ${one ? "it is a backup" : "they are backups"} of this target, accept ${it} with \`backupkit prune ${target.name} --force\``,
                    );
                }
            };
            const before = await markOf(complete);
            const appeared = before?.appeared ?? [];
            // Now: the report that follows names them, and then they are no news.
            tellOf(appeared);
            historyInsertion = detectHistoryInsertion(complete, before);
            // Also when this process is killed before it has reported anything: whose snapshot is it then, and what did it find?
            await deps.saved(report("failed", null, STOPPED_WHILE_SAVING));

            // Promote: atomic rename <name>.partial -> <name>.
            saving = true;
            await deps.store.promote(snapName);
            saving = false;
            if (onlyFiles && stats !== null && !hasNoFiles(stats)) {
                lookedUpTo = snapName;
            }
            logFinished(
                deps.log,
                report(status, null, null),
                `saved as snapshot ${snapName}`,
                // The files are in the partial already, whoever copied them.
                resumed ? "nothing left to copy after the unfinished run" : NOTHING_COPIED,
            );

            // Why a saved backup still ends in a warning. In the report as well
            // as in the log: `backupkit run` mutes the error lines and prints
            // the report, and showed "backed up with problems (see above)" with
            // nothing above.
            const problems: string[] = [...(changing === null ? [] : [changing]), ...result.flaws, ...(stats !== null && hasNoFiles(stats) ? [NO_FILES] : [])];
            /** The report of this run as it stands. */
            const outcome = (): TargetRunReport =>
                report(problems.length === 0 ? status : "warning", null, problems.length === 0 ? null : problems.join("; "));

            // Content-collapse tripwire (see COLLAPSE_FRACTION): a source that
            // presents an empty or selectively-emptied tree gets its snapshot
            // promoted (the data is already transferred and refusing to promote
            // would throw it away) but retention is NOT run, so the older
            // snapshots that still hold the real history cannot be aged out.
            if (contentCollapse !== null) {
                const problem = collapseProblem({ target: target.name, contentCollapse }) as string;
                problems.push(problem);
                deps.log.error(
                    problem,
                    {
                        previousFiles: contentCollapse.previousFiles,
                        files: contentCollapse.files ?? "unmeasured",
                        hint: "look at the source first - a folder or a disk may be missing there",
                    },
                );
            }

            // The past-dated twin of the future-dated guard below. That guard
            // only separates names dated AHEAD of now - and the party planting
            // names picks the timestamp, so dating each plant one second after a
            // real snapshot put a planted name in every retention bucket while
            // `splitFutureSnapshots` reported nothing unusual at all. Measured:
            // 10 of 11 real snapshots went into the delete list, and
            // `newestUndeletable` ended up protecting a PLANTED name.
            //
            // Counting is what catches it, because this client only ever creates
            // snapshots named for the current time: the number of complete
            // snapshots at or below a fixed past point can shrink (retention) or
            // hold, never grow. Growth means names appeared underneath us.
            //
            // Treated exactly like a content collapse - promote, skip retention,
            // log loudly - because the safe direction is identical: an
            // unnecessary skip costs disk, a missed one costs the archive. An
            // operator restoring an old snapshot into the archive by hand trips
            // this too, and `backupkit prune --force` is their override.
            let completeNow: string[] | null = null;
            try {
                const listed = await deps.store.listComplete();
                const mark = await markOf(listed);
                historyInsertion = detectHistoryInsertion(listed, mark);
                // Of a mark about another disk, none is here.
                others = listed.filter((name) => mark?.others?.includes(name));
                // And those that came during the transfer.
                tellOf((mark?.appeared ?? []).filter((name) => !appeared.includes(name)));
                completeCount = listed.filter((name) => name <= snapName).length;
                completeNow = listed;
            } catch (error) {
                // The snapshot is saved, so whatever goes wrong from here on is a
                // warning about it: a link that dropped right here made a good
                // backup a FAILED one, with the date of the previous success.
                if (options.signal?.aborted === true) {
                    deps.log.info("stopped right after the snapshot was saved - the next run deletes the old ones");
                } else {
                    problems.push(`could not list the snapshots after saving, retention skipped: ${describeError(error)}`);
                    deps.log.warn(`could not list the snapshots after saving, so old ones were not pruned - ${describeError(error)}`);
                }
            }
            if (historyInsertion) {
                const [problem, hint] = insertionProblem({ target: target.name, historyInsertion });
                problems.push(`${problem}; ${hint}`);
                deps.log.error(problem, {
                    previousNewest: sanitize(historyInsertion.previousNewest),
                    previousCount: historyInsertion.previousCount,
                    count: historyInsertion.count,
                    hint,
                });
            }

            // While the lock is held, and before the deleting: that can take hours, and a run killed in that time
            // left no report. A `prune` that waits for the lock goes by what the reports say, and deleted full
            // snapshots after a source had shrunk in the run just before it. And a run that waits has to see whose
            // snapshot this is.
            await deps.saved(outcome());

            // Retention after every successful promote. The floor against
            // deleting everything is NOT here: it is the store's newest-complete
            // guard (`newestUndeletable`) plus the tripwires above - planRetention
            // always claims a "newest", so a "keep is empty" check would be dead
            // code.
            const mayPrune = target.retention !== null && completeNow !== null && contentCollapse === null && historyInsertion === null;
            const outdated = mayPrune && (await deps.outdated());
            if (outdated) {
                // Not in the report: nothing is wrong with the backup, and `status` went on about it long after that restart.
                deps.log.warn(`no old snapshots are deleted, because ${CONFIG_CHANGED} - stop backupkit and start it again`);
            }
            if (target.retention !== null && completeNow !== null && mayPrune && !outdated) {
                try {
                    // Names dated in the future push the GENUINE snapshots into
                    // the prune list (`planPruning`), and the clock-skew guard
                    // above is NOT cover for that. It reads
                    // the listing BEFORE the transfer while retention re-reads it
                    // AFTER, and the party serving the transfer is exactly the
                    // party that can plant snapshot-shaped names inside that
                    // window with jail-legal `mkdir` commands - measured: ~46
                    // planted names took all 24 keep slots and put 30 of 31 real
                    // snapshots up for deletion.
                    //
                    // The snapshot this run just promoted is always among the
                    // genuine ones here, so there is history to fall back on
                    // (invariant 26).
                    // The SAME listing the insertion check counted - re-listing
                    // here would reopen a window between the count and the plan
                    // for the very party the check exists to catch.
                    const at = deps.now();
                    const { future } = splitFutureSnapshots(completeNow, at);
                    // The one future-dated name that IS ours. Every age below is
                    // measured with the same clock, so nothing is pruned.
                    if (future.includes(snapName)) {
                        throw new Error(
                            `this host's clock moved back during the backup (it now reads ${formatUtc(at)}), so snapshot ages cannot be trusted`,
                        );
                    }
                    // What this run saved needs no look.
                    const now = await deps.sort(completeNow.filter((name) => name !== snapName));
                    now.good.push(snapName);
                    const { prune } = planPruning(completeNow, now, target.retention, at, others);
                    // One with files that a run without a source saved, while the
                    // clock was ahead: that is ours, and can be the only copy.
                    const planted = future.filter((name) => prune.includes(name));
                    if (planted.length > 0) {
                        const problem = `${planted.length} future-dated snapshot name${planted.length === 1 ? "" : "s"} appeared - not ours; pruning them`;
                        problems.push(problem);
                        deps.log.error(problem, {
                            count: planted.length,
                            futureDated: planted.slice(0, 10).map(sanitize).join(", "),
                            hint: "check this host's clock; if it is correct, the source planted these",
                        });
                        await deps.saved(outcome());
                    }
                    const pruned: string[] = [];
                    const stuck: string[] = [];
                    try {
                        for (const name of [...prune].reverse()) {
                            // One can take minutes, and a service that does not stop in time is killed.
                            options.signal?.throwIfAborted();
                            const restore = await deps.beingRestored(name);
                            if (restore !== null) {
                                deps.log.info(`not pruning ${sanitize(name)} yet - ${restore}`);
                                continue;
                            }
                            try {
                                await deletePlanned(name, now, { remove: (old) => deps.store.remove(old), removeEmpty: deps.removeEmpty });
                            } catch (error) {
                                // The oldest goes first, so one folder that cannot be deleted
                                // kept every later one as well, until the disk was full.
                                // Without the server there is no next one.
                                if (error instanceof SshError || options.signal?.aborted === true) {
                                    throw error;
                                }
                                stuck.push(`${sanitize(name)}: ${describeError(error)}`);
                                continue;
                            }
                            pruned.push(name);
                            // A name that appears later must not go unnoticed in the place of this one.
                            completeCount = (completeCount ?? 0) - (name <= snapName ? 1 : 0);
                        }
                    } finally {
                        if (pruned.length > 0) {
                            deps.log.info(`pruned ${pruned.length} old snapshot${pruned.length === 1 ? "" : "s"}`, {
                                snapshots: pruned.map(sanitize).join(", "),
                            });
                        }
                    }
                    if (stuck.length > 0) {
                        throw new Error(`${stuck[0]}${stuck.length === 1 ? "" : `, and ${stuck.length - 1} more`}`);
                    }
                } catch (error) {
                    if (options.signal?.aborted === true) {
                        // Nothing is wrong with this backup, so `status` must not say so until the next one.
                        deps.log.info("stopped before all old snapshots were deleted - the next run does the rest");
                    } else {
                        problems.push(`retention failed: ${describeError(error)}`);
                        // A warning: the backup itself is saved. The next run prunes again.
                        deps.log.warn(`could not prune old snapshots - ${describeError(error)}`);
                    }
                }
            }

            return outcome();
        };
        // A dry run writes NOTHING to the destination - no claimPartial, no
        // transfer, retention only planned - so it does NOT take the
        // destination lock. Locking it made an advisory, read-only estimate
        // fail outright against a real run in flight, and (worse) made the
        // estimate itself leave a lock behind: a remote lock has no pid to
        // check, so a dry run that was SIGKILLed before its `finally` blocked
        // the target for the full 24 h TTL, clearable only by hand ON THE
        // ARCHIVE HOST. The price is that a concurrent run may promote or
        // prune under the estimate, which can only make the estimate stale -
        // never the archive wrong.
        return options.dryRun === true ? await pipeline() : await deps.store.withLock(pipeline);
    } catch (error) {
        if (isBackupkitError(error) && error.code === "lock-held") {
            throw error;
        }
        // One that was there already is not of this run.
        saving &&= !(error instanceof SnapshotStoreError);
        const message = describeError(error);
        if (options.signal?.aborted === true) {
            deps.log.failure("warn", "stopped before finishing - shutdown requested", { snapshot: snapName });
            return report("aborted", "aborted", message);
        }
        logRunFailure(deps, error, message, start);
        return report("failed", null, message);
    }
}
