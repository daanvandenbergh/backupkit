/**
 * The `Backupkit` class - the engine's public surface (spec section 1): run,
 * start/stop, status, listSnapshots, restore, prune, check, preflight. Owns
 * the per-target pipeline wiring, the scheduler, run-report persistence, the
 * backoff derivation, and the disk-guard decision. Everything below composes
 * the finished modules; the CLI (a later phase) is a pure view over these
 * methods.
 */

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { loadConfig } from "../config/config.js";
import type { ResolvedConfig, ResolvedTarget } from "../config/types.js";
import { exec, minimalEnv, type ExecOptions, type ExecResult } from "../exec/exec.js";
import { ConfigError, describeError, isBackupkitError, isTransientFailure, RestoreError, SshError, TransferError } from "../shared/errors.js";
import { formatDuration, formatEndpoint, formatUtc } from "../shared/format.js";
import { Logger, type LoggerOptions } from "../shared/logger.js";
import { transferRetryPolicy, withTransientRetry } from "../shared/retry.js";
import { sanitize } from "../shared/sanitize.js";
import { formatSnapshotName, parseSnapshotName } from "../shared/snapshot-name.js";
import type { Endpoint, ResolvedRemote } from "../shared/types.js";
import { findEncryptedKeys, loadKeys, type LoadKeysResult } from "../ssh/agent.js";
import { JAIL_REFUSED, SSH_TOO_SLOW_MESSAGE, sshStderrTail } from "../ssh/classify.js";
import { quoteShellArg } from "../ssh/internal/quote.js";
import {
    checkDestinationRoot,
    checkFilePermissions,
    checkRemoteFiles,
    defaultPermissionDeps,
    type PermissionDeps,
} from "../ssh/permissions.js";
import { reachRemote, remoteEndpoint, type ReachResult, type RemoteEndpoint } from "../ssh/reach.js";
import { isBareWord, isKeyBack, resolveAlias, runRemote, runRemotePinning, sshArgs, type SshContext } from "../ssh/ssh.js";
import {
    changedPath,
    classifyExit,
    dryRunStats,
    execForRsync,
    isDiskFolder,
    isRemoteMac,
    MERGED_NAMES,
    mergedNames,
    isSidecar,
    isUnreadable,
    lacksHardLinks,
    ofEveryRestoredFile,
    isRestored,
    parseStats2,
    probeLocalRsync,
    probeRemoteRsync,
    readableName,
    refusedByDisk,
    runTransfer,
    onlyClosed,
    onlyContent,
    rsyncOperand,
    TRANSFER_CAPTURE_CHARS,
    nonRegularPaths,
    uncopiedPaths,
    withoutSidecars,
} from "../rsync/rsync.js";
import type { RetentionPlan } from "../retention/retention.js";
import { isRunning, LockJournal, openStore, RestoreNotes, startTime, type SnapshotStore } from "../snapshots/store.js";
import { newestUndeletable, splitFutureSnapshots, type SnapshotInfo } from "../snapshots/types.js";
import { HOUR_MS, isDue } from "../shared/time.js";
import {
    acceptHistory,
    acceptShrink,
    archiveKey,
    deriveBackoff,
    type DerivedBackoff,
    detectHistoryInsertion,
    type HistoryMark,
    type IsAway,
    isJudged,
    isStartedOver,
    disownEmpty,
    aheadOf,
    forgetAhead,
    fulfilledAt,
    forgetReport,
    hasNoFiles,
    insertionProblem,
    KIND_CAVEAT,
    latestBackup,
    mayBeEmpty,
    lastWroteMirror,
    newestHistoryMark,
    newestStats,
    knownFolders,
    madeSnapshot,
    leftAlone,
    markFor,
    ownAmong,
    validDate,
    handOnFolders,
    lastMirrorAt,
    ofMode,
    openCollapse,
    readTargetReports,
    recordEmpty,
    reportDir,
    runIdFor,
    alsoSaying,
    collapseProblem,
    snapshotCaveat,
    maybeSaved,
    unattestedBelow,
    without,
    writeTargetReport,
} from "./internal/reports.js";
import { type ArchiveContents, newestBackup, type SnapshotKind, sortArchive } from "./internal/contents.js";
import {
    answers,
    checkPlace,
    checkServerPlace,
    holds,
    versionNow,
    versionOf,
    noAnswer,
    ANSWER_MS,
    OWN_DISK_MS,
    placeOf,
    remoteIdentity,
    sourceProblem,
    keepsNumbers,
} from "./internal/places.js";
import { backoffUntil, BackoffTracker, isOverdue, nextDueAt, REMIND_MS, Scheduler } from "./internal/scheduler.js";
import { evaluateDiskGuard, shortOf } from "./internal/disk-guard.js";
import { closeTop, deletePlanned, emptyDestination, isElsewhere, isNewArchive, isSameFolder, MOVED, moveAway, NAMELESS, planPruning, runMirror, runTarget, type DestinationFolder, type MirrorRunnerDeps, type TargetRunnerDeps, type TargetRunOptions } from "./internal/target-runner.js";
import type {
    CheckOptions,
    CheckProgress,
    CheckReport,
    JailLine,
    PruneReport,
    RemoteCheck,
    RestoreOptions,
    RestoreReport,
    RunReason,
    RunReport,
    RunStatus,
    TargetPruneReport,
    TargetRunReport,
    TargetStatus,
    TargetUnlockReport,
} from "./types.js";

/** The exec/ spawn function shape (injectable for tests). */
type ExecFn = (bin: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** Injectable seams for tests; every field has a production default. */
export interface BackupkitDeps {
    /** Clock. Default `() => new Date()`. */
    now?: () => Date;
    /** Runtime dir override (agent socket home). Default (root) /run/backupkit on Linux, /var/db/backupkit/agent on macOS (/var/run is group-writable); else $XDG_RUNTIME_DIR/backupkit, else ~/.backupkit/run. */
    runtimeDir?: string;
    /** Process environment seam (SSH_AUTH_SOCK, XDG_RUNTIME_DIR). Default process.env. */
    env?: Record<string, string | undefined>;
    /** TTY availability for the interactive key flow. Default `process.stdin.isTTY === true`. */
    hasTty?: boolean;
    /** Spawn function. Default exec/'s `exec`. */
    execFn?: ExecFn;
    /** Transfer function. Default rsync/'s `runTransfer`. */
    transfer?: typeof runTransfer;
    /** Delta estimator. Default rsync/'s `dryRunStats`. */
    estimate?: typeof dryRunStats;
    /** Local rsync probe. Default rsync/'s `probeLocalRsync`. */
    probeRsync?: typeof probeLocalRsync;
    /** Remote rsync probe (version floor on every transfer path). Default rsync/'s `probeRemoteRsync`. */
    probeRemote?: typeof probeRemoteRsync;
    /** Key loader. Default ssh/'s `loadKeys`. */
    loadKeysFn?: typeof loadKeys;
    /** Permission-check filesystem seam. Default the real filesystem. */
    permissionDeps?: PermissionDeps;
    /** Scheduler tick interval override in ms. Default 30000. */
    tickMs?: number;
    /** Reachability probe (link, DNS, one TCP connect). Default ssh/'s `reachRemote`. */
    reach?: typeof reachRemote;
    /** Logger override (tests). Default: a Logger built from `config.logging`. */
    logger?: Logger;
    /**
     * Console rendering for the logger this engine builds - who is reading its
     * output. A CLI verb passes `{ human: true }`; one that prints its own
     * failure report also mutes "error" so the same sentence is not printed
     * twice. The service passes nothing: its console IS the journal, which
     * wants the machine format. Ignored when `logger` is given.
     */
    logStyle?: Pick<LoggerOptions, "human" | "timestamps" | "consoleMute">;
}

/** Whether the last line of the file `path` has no end. Not when that cannot be read: a line that is glued to another one is better than none. */
function endsInHalfALine(path: string): boolean {
    let fd: number | null = null;
    try {
        fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        const last = Buffer.from("\n");
        const { size } = fstatSync(fd);
        readSync(fd, last, 0, 1, Math.max(0, size - 1));
        return last.toString() !== "\n";
    } catch {
        return false;
    } finally {
        if (fd !== null) {
            closeSync(fd);
        }
    }
}

/**
 * Build the `logging.file` append sink, made fail-safe: a log line must never
 * be able to kill the process that emits it. The daemon can lose write access
 * to its log file for reasons that have nothing to do with backups (a stale
 * systemd `ReadWritePaths` after the log path moved, a full or remounted
 * filesystem), and an unguarded `appendFileSync` would throw out of whatever
 * call site happened to log - including out of the scheduler's own error
 * handler, ending the daemon. On the first failure the sink reports once on
 * stderr (which journald/launchd still capture) and disables itself.
 *
 * The open is `O_NOFOLLOW` and creates at 0600. Without it the append follows a
 * symlink at `path`, so a local user who can plant one in the log directory
 * turns every log line into a root-privileged append to a file of their
 * choosing (`/etc/sudoers.d/...`, an `authorized_keys`), and the default
 * `0666 & ~umask` would leave config- and remote-derived text world-readable.
 * `checkFilePermissions` refuses a group/other-writable log directory, which
 * closes the intermediate-component half; this closes the final component,
 * where ELOOP lands in the catch below and is reported rather than written
 * through.
 *
 * Every line tries the file again: a disk that was full for a minute used to
 * end the log for the life of the process, and a log that stops on "backup
 * finished" reads as weeks of healthy backups. An episode is reported once on
 * stderr, and the file says itself how many lines it lacks.
 */
function fileSinkFor(path: string): (line: string) => void {
    const appendNoFollow =
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW;
    let missing = 0;
    return (line): void => {
        let fd: number | null = null;
        try {
            fd = openSync(path, appendNoFollow, 0o600);
            // A full disk cut it off, or somebody killed the process that wrote it.
            const start = endsInHalfALine(path) ? "\n" : "";
            const gap =
                missing === 0
                    ? ""
                    : `${line.split(" ", 1)[0]} WARN ${missing} log line${missing === 1 ? " is" : "s are"} missing here - this file could not be written\n`;
            // Not `writeSync`: on a full disk that writes half a line and calls
            // it a success.
            writeFileSync(fd, `${start}${gap}${line}\n`);
            missing = 0;
        } catch (error) {
            missing += 1;
            if (missing > 1) {
                return;
            }
            // Written straight to stderr, not through the logger: routing this
            // through Logger would re-enter the sink that just failed.
            process.stderr.write(
                `backupkit: logging.file ${path} is not writable (${sanitize(
                    describeError(error),
                )}) - log lines are missing from it until it can be written again; stdout/stderr logging continues\n`,
            );
        } finally {
            // Every line opens and closes its own descriptor; without this a
            // long-running daemon leaks one per log line until EMFILE.
            if (fd !== null) {
                try {
                    closeSync(fd);
                } catch {
                    // A descriptor we cannot close is not worth failing a log write over.
                }
            }
        }
    };
}

/**
 * How many log lines are held while `logging.file` is still unjudged. Only the
 * constructor's config warnings and whatever a verb logs before its preflight
 * land here, so the cap is a memory backstop for a process that never
 * preflights (`status`), not a working buffer.
 * ponytail: fixed 512 - a knob only if some verb ever logs more than that
 * before its gate.
 */
const PENDING_LOG_LINES_MAX = 512;

/** The default runtime directory for the given identity (spec section 4). */
export function defaultRuntimeDir(
    env: Record<string, string | undefined>,
    euid: number | null,
    home: string,
    platform: NodeJS.Platform,
): string {
    if (euid === 0) {
        // Linux keeps /run (a tmpfs the systemd unit's RuntimeDirectory= owns;
        // /run is 0755 root-owned, so its child passes the parent-writability
        // check). macOS has NO private runtime dir: /run is absent and /var/run
        // is 0775 (group 'daemon' writable), which the parent-writability check
        // in ssh/permissions.ts correctly refuses - a group-writable parent lets
        // another account swap the socket dir. So on macOS the agent socket
        // lives inside backupkit's OWN 0700 tree under /var/db (which is 0755
        // root:wheel), never under /var/run. Do not move this back to /var/run.
        return platform === "darwin" ? "/var/db/backupkit/agent" : "/run/backupkit";
    }
    if (env.XDG_RUNTIME_DIR !== undefined && env.XDG_RUNTIME_DIR !== "") {
        return join(env.XDG_RUNTIME_DIR, "backupkit");
    }
    return join(home, ".backupkit", "run");
}

/** The remote a target talks to, or null for a purely local transfer. */
function remoteOf(target: ResolvedTarget): ResolvedRemote | null {
    if (target.src.kind === "remote") {
        return target.src.remote;
    }
    if (target.dst.kind === "remote") {
        return target.dst.remote;
    }
    return null;
}

/** The error for a restore into something that is there already. */
function outputExists(output: string): RestoreError {
    return new RestoreError(`output path ${output} already exists - restore only writes to a fresh path`);
}

/**
 * Build the `restrict,command="..."` authorized_keys prefix for a push target,
 * with the destination made safe to survive TWO nested contexts (security
 * invariant 10). A raw destination containing a space, double quote, or
 * backslash could otherwise widen $ROOT to a parent directory or break out of
 * the `command="..."` quoting.
 *
 * The destination crosses two layers before reaching backupkit-remote as $1:
 *   1. sshd's `$SHELL -c <command>` re-parses the command string as a shell
 *      line, so the destination must be exactly one shell word -> single-quote
 *      it with {@link quoteShellArg}.
 *   2. That word sits inside the authorized_keys `command="..."` double-quoted
 *      field, where `\` and `"` are the only escapes -> backslash-escape both
 *      (backslash first) so a `'\''` sequence or a literal `"` cannot terminate
 *      the field early.
 */
function jailCommandPrefix(destination: string): string {
    const word = quoteShellArg(destination).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return `restrict,command="/usr/local/bin/backupkit-remote ${word}"`;
}

/**
 * Minimum interval between full disk-low re-evaluations of one target. While
 * the archive stays low the target remains due, so without damping every 30 s
 * tick would re-run the lock, the listing, and the full rsync dry-run
 * estimate. ponytail: fixed 5 min re-check - prompt recovery once space
 * frees, a per-target knob only if someone ever needs one.
 */
const DISK_LOW_RECHECK_MS = 5 * 60_000;

/** What a restore takes away from every mode, as a run does: a program that runs as its owner. */
const NO_SETUID = "--chmod=ug-s";

/**
 * One `CheckReport.errors` entry for a problem with a remote - the SINGLE
 * wording, so `backupkit check` can recognise which of its collected errors a
 * remote's own row already printed and not say the same thing twice. Both
 * producers (key priming, the rsync/reachability probe) and the CLI consumer
 * go through here; a second template anywhere is how the dedupe silently stops
 * matching and the duplicate comes back.
 */
export function remoteCheckError(remote: string, message: string): string {
    return `remote ${remote}: ${message}`;
}

/** The versioned-backup engine over one resolved config. */
export class Backupkit {
    /** The fully resolved config this instance runs. */
    private readonly config: ResolvedConfig;

    /** Resolved injectable seams (optional-only fields keep their optionality). */
    private readonly deps: {
        /** Clock. */
        now: () => Date;
        /** Process environment seam. */
        env: Record<string, string | undefined>;
        /** Spawn function. */
        execFn: ExecFn;
        /** Transfer function. */
        transfer: typeof runTransfer;
        /** Delta estimator. */
        estimate: typeof dryRunStats;
        /** Local rsync probe. */
        probeRsync: typeof probeLocalRsync;
        /** Remote rsync probe. */
        probeRemote: typeof probeRemoteRsync;
        /** Key loader. */
        loadKeysFn: typeof loadKeys;
        /** Permission-check filesystem seam. */
        permissionDeps: PermissionDeps;
        /** TTY availability override. */
        hasTty: boolean | undefined;
        /** Scheduler tick interval override. */
        tickMs: number | undefined;
        /** Reachability probe. */
        reach: typeof reachRemote;
    };

    /** The root logger (config level, optional file sink). */
    private readonly log: Logger;

    /**
     * Where this process records the destination locks it holds, so a lock its
     * own run could not release is retaken on the next attempt rather than
     * waiting out the 24 h TTL. Persisted under the state dir, so the
     * recognition also survives a daemon SIGKILLed while holding one.
     */
    private readonly lockJournal: LockJournal;

    /** The restores that are running with this state directory, so that pruning leaves their snapshots alone. */
    private readonly restores: RestoreNotes;

    /** The real `logging.file` append sink, or null when file logging is off. */
    private fileSink: ((line: string) => void) | null = null;

    /** Set once the preflight has judged `logging.file`; until then the sink only buffers. */
    private logFileTrusted = false;

    /** When each config file was last changed, as this process read it; see `lookAtConfig`. Null until the first preflight. */
    private configVersions: Map<string, string> | null = null;

    /** The same as they were at the start (`outdated`): `configVersions` goes along with each change that was told. */
    private readVersions: ReadonlyMap<string, string> = new Map();

    /** Lines logged before that judgement, flushed by it (capped at PENDING_LOG_LINES_MAX). */
    private readonly pendingLogLines: string[] = [];

    /** The runtime directory holding the agent socket. */
    private readonly runtimeDir: string;

    /** The backupkit agent socket after preflight, or null (all-alias / local-only config). */
    private agentSock: string | null = null;

    /** The preflight that runs now, or the last one: the next waits for it, so that no key is asked for twice. */
    private preparing: Promise<void> = Promise.resolve();

    /** The remotes whose files were judged and whose keys were tried, by name. Nothing connects to any other (`authSockFor`). */
    private readonly prepared = new Set<string>();

    /** Whether this process is the installed service, which has nobody to unlock a key. */
    private serviceMode = false;

    /** Memoized local rsync probe. */
    private rsyncProbe: Promise<{ bin: string; version: string; execFn: ExecFn }> | null = null;

    /** Memoized remote rsync probes per connection identity + probed binary (failures clear the memo so a fixed host re-probes next run). */
    private readonly remoteProbes = new Map<string, Promise<string>>();

    /** Memoized `host:port` per remote name, so the per-tick reachability probe re-runs `ssh -G` only after it failed. */
    private readonly remoteEndpoints = new Map<string, Promise<RemoteEndpoint | null>>();

    /** The remotes whose key was in the agent at some time in this process, by name: `retryKey` looks after those at a terminal too. */
    private readonly hadKey = new Set<string>();

    /** Why a remote cannot be used - one of its files, or its key: remote name -> actionable message. Its targets fail individually. */
    private keyFailures = new Map<string, string>();

    /** The snapshots that were in the archive of each target when this process last looked. */
    private readonly listed = new Map<string, readonly string[]>();

    /** The run of each target that goes on, by its `runId`, once it has written something down (`noteProgress`). */
    private readonly going = new Map<string, string>();

    /** Sticky disk-low state per target (one error log per transition). */
    private readonly diskLowTargets = new Set<string>();

    /** When each disk-low target's guard last ran a full evaluation (epoch ms) and what it found, for the DISK_LOW_RECHECK_MS damping. */
    private readonly diskLowCheckedAt = new Map<string, { at: number; error: string | null }>();

    /**
     * What the lock that a target waits for was called, or absent when it is
     * not blocked; another holder is another episode. Damps the synthetic `lock-held` report to one per
     * episode: a target stuck behind a leaked lock is re-tried every tick, and
     * one report per tick rotates its own run history off disk in minutes.
     */
    private readonly lockHeldBy = new Map<string, string | null>();

    /** The backoff tracker (rehydrated lazily per target from run reports). */
    private readonly backoff: BackoffTracker;

    /** What is known to be in the snapshots of each target, by name (`sortArchive`). */
    private readonly kinds = new Map<string, Map<string, SnapshotKind>>();

    /** Targets whose backoff state has been rehydrated from disk. */
    private readonly rehydrated = new Set<string>();

    /** Targets whose last run report could not be written, so the reports on disk are behind what this process knows. */
    private readonly unsaved = new Set<string>();

    /** The snapshots that runs of this process made of each target and could not write down. */
    private readonly unwritten = new Map<string, Set<string>>();

    /** The running scheduler while `start()` is active. */
    private scheduler: Scheduler | null = null;

    /** The pending `start()` loop promise. */
    private startPromise: Promise<void> | null = null;

    /** Set by `stop()`; makes a stop that lands before the scheduler exists still prevent the loop. */
    private stopRequested = false;

    /** Abort controller for the in-flight transfer during graceful shutdown. */
    private abortController: AbortController | null = null;

    /** The same for each running restore. They have their own: one can run next to a backup, and end before it does. */
    private readonly restoring = new Set<AbortController>();

    /** When a `quietFailures` pass handed its caller a "not backed up" row, per target (epoch ms); see `SchedulerDeps.saidAt`. */
    private readonly saidAt = new Map<string, number>();

    /** Load + validate config from `path` (default: the resolution order) and construct. Synchronous: no I/O beyond the config file. */
    static fromConfig(path?: string): Backupkit {
        return new Backupkit(loadConfig(path));
    }

    /** Construct from an already-resolved config (library use). The second parameter is an internal test seam. */
    constructor(config: ResolvedConfig, deps: BackupkitDeps = {}) {
        this.config = config;
        this.lockJournal = new LockJournal(join(config.stateDir, "locks"));
        this.restores = new RestoreNotes(config.stateDir);
        this.deps = {
            now: deps.now ?? (() => new Date()),
            env: deps.env ?? process.env,
            execFn: deps.execFn ?? exec,
            transfer: deps.transfer ?? runTransfer,
            estimate: deps.estimate ?? dryRunStats,
            probeRsync: deps.probeRsync ?? probeLocalRsync,
            probeRemote: deps.probeRemote ?? probeRemoteRsync,
            loadKeysFn: deps.loadKeysFn ?? loadKeys,
            permissionDeps: deps.permissionDeps ?? defaultPermissionDeps(),
            hasTty: deps.hasTty,
            tickMs: deps.tickMs,
            reach: deps.reach ?? reachRemote,
        };
        this.log =
            deps.logger ??
            new Logger({
                level: config.logging.level,
                now: this.deps.now,
                fileSink: config.logging.file === null ? undefined : this.deferredFileSink(config.logging.file),
                human: deps.logStyle?.human,
                timestamps: deps.logStyle?.timestamps,
                consoleMute: deps.logStyle?.consoleMute,
            });
        this.backoff = new BackoffTracker(this.log, this.deps.now);
        this.runtimeDir =
            deps.runtimeDir ??
            defaultRuntimeDir(this.deps.env, this.deps.permissionDeps.euid, this.deps.env.HOME ?? homedir(), process.platform);
        for (const warning of config.warnings) {
            this.log.warn(warning);
        }
    }

    /**
     * The `logging.file` sink, held CLOSED until `checkFilePermissions` has
     * judged the path (invariant 8: nothing privileged before the gate). The
     * constructor wires the sink and then immediately emits `config.warnings`, so
     * the first thing every verb used to do as root was
     * `openSync(path, O_CREAT|O_APPEND, 0600)` plus a write - upstream of the
     * config-file permission row and of `checkLoggingFile`. With a
     * group/other-writable config that turned `"logging": {"file": "<anything>"}`
     * into a root-owned 0600 file at an attacker-chosen path, or an append to an
     * existing root-owned one (`/etc/sudoers.d/*` -> parse error -> sudo refuses
     * everything). `O_NOFOLLOW` only closed the symlink variant of that; nothing
     * closed the direct path.
     *
     * Buffering rather than dropping the sink, because the alternative loses the
     * config warnings entirely - they are emitted before any verb runs, and they
     * are exactly what an operator needs. It also keeps the fail-safe property
     * intact: the buffer and the flush cannot throw, so a log line still cannot
     * kill the call site that logged it. Lines held by a process that never
     * preflights (`status`) are dropped at exit; stdout/stderr logging carries
     * them regardless.
     */
    private deferredFileSink(path: string): (line: string) => void {
        this.fileSink = fileSinkFor(path);
        return (line): void => {
            if (this.logFileTrusted) {
                this.fileSink?.(line);
                return;
            }
            if (this.pendingLogLines.length < PENDING_LOG_LINES_MAX) {
                this.pendingLogLines.push(line);
            }
        };
    }

    /** Open the log sink and drain everything buffered before the gate passed. Never throws (the sink swallows its own failures). */
    private trustLogFile(): void {
        this.logFileTrusted = true;
        const sink = this.fileSink;
        const pending = this.pendingLogLines.splice(0);
        if (sink === null) {
            return;
        }
        for (const line of pending) {
            sink(line);
        }
    }

    /**
     * Ensure agent + keys + permission checks for every enabled target (spec
     * section 4; alias remotes skip key priming; without an explicit remote no
     * agent is started). Each remote once per process; called by start, and
     * every other verb does the same for the targets it is about. Never prompts
     * without a TTY.
     *
     * A remote whose files or key cannot be used fails its own targets only, and
     * the files of a remote that no enabled target uses are not looked at.
     *
     * `serviceMode` marks this process as the installed service (what
     * `backupkit daemon` passes): a passphrase-protected key is then a fatal
     * startup error instead of a per-remote failure, because no unattended
     * process can ever unlock one.
     *
     * `requireKeys` (what `backupkit start` passes) makes any remote that
     * cannot be used fatal, and any backup server that refuses this machine for
     * good (see `requireRemotes`) - but only when a TTY is present, so a person
     * is there to fix it. Without one (e.g. `start` under the user's own
     * launchd/systemd file) it stays per-remote fault-isolated, or a single bad
     * key would become a crash loop. That person has often just repaired
     * something, so no target waits for what failed before.
     */
    preflight(options?: { serviceMode?: boolean; requireKeys?: boolean }): Promise<void> {
        this.serviceMode ||= options?.serviceMode === true;
        return this.prepare(this.remotesOf(this.config.targets.filter((t) => t.enabled)), options?.requireKeys === true);
    }

    /** The remotes that these targets use, each once. */
    private remotesOf(targets: ResolvedTarget[]): ResolvedRemote[] {
        return [...new Map(targets.map(remoteOf).flatMap((r) => (r === null ? [] : [[r.name, r] as const]))).values()];
    }

    /**
     * The gate before any network I/O (invariant 8): backupkit's own files, then
     * the files and keys of the `remotes` that were not prepared before.
     */
    private prepare(remotes: ResolvedRemote[], requireKeys = false): Promise<void> {
        const done = this.preparing.then(async () => {
            const running = this.abortController;
            const controller = running ?? new AbortController();
            // So Ctrl-C (`stop()`) ends the prompt for a passphrase, or the probe
            // of a server, instead of waiting for an answer.
            this.abortController = controller;
            try {
                await this.runPreflight(remotes, requireKeys, controller.signal);
            } catch (error) {
                if (!controller.signal.aborted) {
                    throw error;
                }
            } finally {
                if (running === null && this.abortController === controller) {
                    this.abortController = null;
                }
            }
        });
        this.preparing = done.catch(() => undefined);
        return done;
    }

    /** The actual preflight work of `prepare`. */
    private async runPreflight(remotes: ResolvedRemote[], requireKeys: boolean, signal: AbortSignal): Promise<void> {
        if (!this.logFileTrusted) {
            const configFiles = [this.config.configPath, ...this.config.includedFiles];
            if (this.configVersions === null) {
                this.configVersions = new Map(
                    await Promise.all(configFiles.map(async (file) => [file, await versionOf(file)] as const)),
                );
                this.readVersions = new Map(this.configVersions);
            }
            await checkFilePermissions(
                {
                    configFiles,
                    stateDir: this.config.stateDir,
                    runtimeDir: this.runtimeDir,
                    loggingFile: this.config.logging.file,
                },
                this.deps.permissionDeps,
            );
            // The log path has now been judged (`checkLoggingFile`): open the sink
            // and drain what was logged before this point.
            this.trustLogFile();
        }
        const fresh = remotes.filter((remote) => !this.prepared.has(remote.name));
        if (fresh.length > 0) {
            await this.loadKeys(fresh, signal);
        }
        if (signal.aborted) {
            return;
        }
        const failed = remotes.filter((remote) => this.keyFailures.has(remote.name));
        if (requireKeys && failed.length > 0 && this.isInteractive()) {
            const list = failed.map((remote) => `remote "${remote.name}": ${this.keyFailures.get(remote.name)}`).join("; ");
            throw new SshError(
                `a remote cannot be used, so the scheduler was not started - ${list}. ` +
                    "Fix that (or retype the passphrase) and start again.",
            );
        }
        for (const remote of fresh) {
            this.prepared.add(remote.name);
        }
        if (requireKeys && this.isInteractive()) {
            await this.requireRemotes(signal);
            // `start` refused for want of a key, and once that was added it waited an hour, for failures from before.
            this.config.targets.forEach((target) => this.backoff.tryNow(target.name));
        }
    }

    /**
     * Say so when a config file has changed since this process read it, or has gone. `check`
     * and `run` read the new one and say that all is well, while a target that
     * was added to it gets no backup and not a line here. Not `watchFile`: that
     * looks at the files in this process, and with four of them on a share whose
     * server was gone no target was started any more, without a word (rule 87).
     */
    private async lookAtConfig(signal: AbortSignal): Promise<void> {
        let changed = false;
        for (const [file, before] of this.configVersions ?? []) {
            const now = await versionNow(file, signal);
            if (now !== null && now !== before) {
                this.configVersions?.set(file, now);
                changed = true;
            }
        }
        if (changed) {
            this.log.warn("the config was changed or moved, but this scheduler goes on with the old one - stop it and start it again");
        }
    }

    /**
     * Whether the config on disk no longer says the same of `target` as the one that
     * this process read, as far as that decides what is deleted. The scheduler goes on
     * with the old one, and that was said once. But a mirror that was moved to a folder of its own, so that
     * snapshots could go next to it, went on emptying the whole disk by the old one,
     * with every snapshot that the new one had made there, and called it a success.
     *
     * One that is not there or cannot be read any more counts as changed: another name, `config.jsonc` for
     * `config.json`, was taken for no change at all, and the same happened again. Nobody knows what it says now.
     * After a stop there is no answer either, and nothing that this could still prevent.
     */
    private async outdated(target: ResolvedTarget, signal?: AbortSignal): Promise<boolean> {
        for (const [file, before] of this.readVersions) {
            const now = await versionNow(file, signal);
            if (now === before) {
                continue;
            }
            // Reading it from a dead share would stop this process.
            if (now === null) {
                return signal?.aborted !== true;
            }
            /** What decides what a run of a target deletes. */
            const deciding = ({ enabled, mode, src, dst, exclude, retention }: ResolvedTarget): unknown[] =>
                mode === "mirror" ? [enabled, mode, src, dst, exclude] : [mode, retention];
            try {
                const [found] = loadConfig(this.config.configPath).targets.filter(({ name }) => name === target.name);
                return found === undefined || !isDeepStrictEqual(deciding(found), deciding(target));
            } catch {
                return true;
            }
        }
        return false;
    }

    /**
     * Judge the files of `remotes` and load their keys into the agent, as far as
     * they are in order. What is wrong with one goes to `keyFailures`, never to
     * the caller: it is the problem of that remote's targets. `again`: see `AgentDeps.again`.
     */
    private async loadKeys(remotes: ResolvedRemote[], signal?: AbortSignal, again = false): Promise<void> {
        const failures = new Map<string, string>();
        for (const remote of remotes) {
            try {
                await checkRemoteFiles(remote, this.deps.permissionDeps);
            } catch (error) {
                const message = describeError(error);
                failures.set(remote.name, message);
                this.log.error(`remote "${remote.name}" cannot be used - every target using it will fail until that is fixed`, {
                    remote: remote.name,
                    error: message,
                });
            }
        }
        const sound = remotes.filter((remote) => !failures.has(remote.name));
        const keys = await this.deps.loadKeysFn(sound, {
            runtimeDir: this.runtimeDir,
            log: this.log,
            hasTty: this.deps.hasTty,
            serviceMode: this.serviceMode,
            signal,
            again,
        });
        if (signal?.aborted === true) {
            // It stopped halfway, so what it did not say means nothing.
            return;
        }
        if (sound.some((remote) => remote.kind === "explicit")) {
            this.agentSock = keys.sock;
        }
        for (const { name } of remotes) {
            const message = failures.get(name) ?? keys.failures.get(name);
            if (message === undefined) {
                this.keyFailures.delete(name);
                this.hadKey.add(name);
            } else {
                this.keyFailures.set(name, message);
            }
        }
    }

    /**
     * Look at the files and the key of a target's remote again, right before
     * this target needs them. A single `ssh-add` that timed out while the machine
     * was starting used to keep a target without backups until the daemon was
     * restarted. An agent that was killed, or lost its socket at a logout, did
     * the same, and the error blamed the server. A key that is still loaded costs
     * three short commands. One that never loaded is left alone while a person is
     * there: they have just been asked for the passphrase.
     */
    private async retryKey(target: ResolvedTarget, signal?: AbortSignal): Promise<void> {
        const remote = remoteOf(target);
        if (remote?.kind !== "explicit") {
            return;
        }
        const again = this.hadKey.has(remote.name);
        if (!again && this.isInteractive()) {
            return;
        }
        try {
            await this.loadKeys([remote], signal, again);
        } catch (error) {
            this.keyFailures.set(remote.name, describeError(error));
        }
    }

    /**
     * Refuse a target whose LOCAL archive root is missing or not safe to use, or
     * is the place of something else (rules 81 and 82). Of a remote one only the
     * place is looked at, and only without the jail; the rest is the server's to
     * judge. Deliberately not part of `preflight`: there one unplugged disk
     * stopped every target. Whatever opens an archive calls this first (rule 75),
     * a remote one after its key was seen to, and looks again each time, so a
     * disk that is back is used without a restart.
     */
    private async checkRoot(target: ResolvedTarget, signal?: AbortSignal): Promise<void> {
        const { dst } = target;
        if (dst.kind === "local") {
            // A dead one stopped every other target as well: without an error, and
            // without an end. Of a disabled target it is often why that is so.
            if (!(await answers(dst.path, target.enabled ? OWN_DISK_MS : undefined, signal))) {
                if (signal?.aborted === true) {
                    throw new Error("stopped before the disk of the archive answered");
                }
                throw new ConfigError(noAnswer(dst.path));
            }
            await checkDestinationRoot(dst.path, this.deps.permissionDeps, () => this.isOwnCopy(target));
            await checkPlace(target, this.config, this.runtimeDir);
        } else if (!target.jail) {
            const log = this.log.with({ target: target.name });
            const run = async (argv: readonly string[]): Promise<ExecResult> =>
                runRemote(dst.remote, argv, {
                    sshBin: this.sshBin(),
                    context: "unattended",
                    authSock: this.authSockFor(dst.remote),
                    log,
                    timeoutMs: 20_000,
                    signal,
                });
            await checkServerPlace(target, this.config, run, log);
        }
    }

    /**
     * Whether the folder of a mirror on this machine is one that a run of it wrote to. rsync gives it the mode of the source when
     * it begins, where a group often may write, and backupkit takes that right away at the end. After a power cut nobody had, and
     * every run was refused until somebody did it by hand. By its number alone, because a Mac also gives it another date meanwhile;
     * but not by the 2 that the top of nearly every disk has, or another disk in its place was taken for it.
     */
    private async isOwnCopy(target: ResolvedTarget): Promise<boolean> {
        const here = target.mode === "mirror" ? await this.folderOf(target) : null;
        return here !== null && knownFolders(await this.reportsOf(target)).some((id) => id === here.id || (!id.startsWith("2:") && id.split(":")[0] === here.id.split(":")[0]));
    }

    /**
     * Why every run of this target would fail on its server, or null.
     *
     * Of an archive there, whether a run may write in it: with a folder that root had made `check` said "ready", and no
     * backup was ever made. A mirror's is only looked at, because a run writes nothing in it but the copy. And of both, whether
     * all that was there is gone, as every run asks first.
     *
     * Of every other one, whether the push jail turns it away. The jail answers `rsync --version` for any key it holds, also one
     * that it holds in the folder of another target, so this asks something about the target's own. Of a pull as well: with the
     * key of a jailed one it is turned away too. Any other answer than a refusal is fine: a restricted account need not have `df`.
     *
     * And of a pull, whether its source is there: with a typo in it `check` said "ready", and every run failed.
     */
    private async serverProblem(target: ResolvedTarget): Promise<string | null> {
        const place = target.direction === "push" ? target.dst : target.src;
        if (place.kind !== "remote") {
            return null;
        }
        // Such a server is sent bare words only. rsync gets this path there all the same, and every `check` failed.
        if (target.direction === "pull" && place.remote.restrictedShell && !isBareWord(place.path)) {
            return null;
        }
        const ask = (...argv: string[]): Promise<ExecResult> =>
            runRemote(place.remote, argv, {
                sshBin: this.sshBin(),
                context: "unattended",
                authSock: this.authSockFor(place.remote),
                log: this.log,
                timeoutMs: 20_000,
            });
        /** The same, or null when it takes too long: a very large folder, or a disk that has to wake up. That is no error, a run waits for it. */
        const askPatiently = (...argv: string[]): Promise<ExecResult | null> =>
            ask(...argv).catch((error: unknown) => {
                if (describeError(error).includes(SSH_TOO_SLOW_MESSAGE)) {
                    return null;
                }
                throw error;
            });
        /** What is in a folder there. */
        const list = (path: string): Promise<ExecResult | null> => askPatiently("ls", "-A", "--", path);
        /** Whether the server says yes to a test of `path`. */
        const is = async (test: "-d" | "-e" | "-h" | "-O" | "-r" | "-w", path: string): Promise<boolean> => (await ask("test", test, path)).exitCode === 0;
        try {
            if (target.dst.kind === "remote" && target.mode === "snapshot") {
                const store = this.storeFor(target, "unattended");
                await store.tryWrite();
                const names = await store.listComplete();
                const hasBegun = names.length === 0 && (await store.newestPartial()) !== null;
                return await this.emptied(target, names, hasBegun);
            }
            const disk = await askPatiently("df", "-Pk", "--", place.path);
            if (disk === null) {
                return null;
            }
            if (JAIL_REFUSED.needle.test(disk.stderr)) {
                return JAIL_REFUSED.meaning;
            }
            const path = sanitize(place.path);
            if (target.direction === "pull") {
                const listed = await list(`${place.path}/`);
                if (listed?.exitCode === 0) {
                    return listed.stdout.trim() === "" ? await this.emptySource(target) : null;
                }
                // A program in the place of rsync, as one for sudo, can read more than the login itself. And 127 is a server without `ls`.
                if (listed === null || listed.exitCode === 127 || target.rsync.remoteRsyncBin !== null || !(await is("-e", "/"))) {
                    return null;
                }
                if (await is("-d", place.path)) {
                    // Also when its mode allows it: a Mac guards some folders against every program that it was not told to let in.
                    const said = sshStderrTail(listed.stderr.trim().replace(/\s*\n/g, "; "));
                    return /denied|not permitted/i.test(said) || !(await is("-r", place.path))
                        ? `the source ${path} on the server cannot be read by this account (the server said: ${said})`
                        : null;
                }
                return (await is("-e", place.path))
                    ? `the source ${path} on the server is a file - name the folder that it is in`
                    : `the source ${path} on the server does not exist, or this account may not look there`;
            }
            // One that says no to everything, or knows no `test`, says nothing about this folder.
            if (!(await is("-e", "/"))) {
                return null;
            }
            const isThere = await is("-d", place.path);
            if (!isThere && ((await is("-e", place.path)) || (await is("-h", place.path)))) {
                return `${path} on the server is not a folder`;
            }
            // rsync makes the folder itself, but not the one it is in. The top of a copy has the mode of its source, and when
            // that forbids to write, rsync allows it to its owner for the time it takes.
            const folder = isThere ? place.path : posix.dirname(place.path);
            if (!(await is("-w", folder)) && !(isThere && (await is("-O", folder)))) {
                return `${sanitize(folder)} on the server is not there, or this account may not write in it`;
            }
            const there = isThere ? await list(place.path) : null;
            return isThere && there?.exitCode !== 0 ? null : await this.emptied(target, there?.stdout.split("\n").filter((name) => name !== "") ?? []);
        } catch (error) {
            return describeError(error);
        }
    }

    /**
     * `prepare` for a verb that only opens archives. The remote of a target whose
     * archive is on this machine is its source, which `list` or `restore` does
     * not need: they asked for its passphrase, and without its key or an agent a
     * local archive could not be restored.
     */
    private prepareArchives(targets: ResolvedTarget[]): Promise<void> {
        return this.prepare(this.remotesOf(targets.filter((target) => target.dst.kind === "remote")));
    }

    /**
     * Refuse to start scheduling while a backup server an enabled target needs
     * will refuse every run: a key nobody loaded, a changed host key, an rsync
     * that is too old. Loading keys (above) says nothing about an ssh-ALIAS
     * remote, whose key is ssh's own business - and that is the one that sat
     * with an empty ssh-agent for eleven days, failing on schedule.
     *
     * Only a PERMANENT refusal counts. A server that is down or a laptop that
     * is offline is what the scheduler exists to wait out. The probe is the
     * memoized one every run makes anyway, so nothing is dialled twice.
     */
    private async requireRemotes(signal: AbortSignal): Promise<void> {
        const refused = new Map<string, string>();
        const asked = new Set<string>();
        for (const target of this.config.targets.filter((t) => t.enabled)) {
            const remote = remoteOf(target);
            // Once per server and rsync binary: one that hangs would cost
            // every target the full ssh timeouts again.
            const probe = `${remote?.name}\0${target.rsync.remoteRsyncBin ?? ""}`;
            if (remote === null || asked.has(probe) || refused.has(remote.name) || signal.aborted) {
                continue;
            }
            asked.add(probe);
            if (!(await this.reachTarget(target)).ok) {
                continue;
            }
            await this.remoteRsyncFor(target, remote, signal).catch((error) => {
                if (!isTransientFailure(error) && !signal.aborted) {
                    refused.set(remote.name, describeError(error));
                }
            });
        }
        if (refused.size > 0) {
            const list = [...refused].map(([remote, message]) => `remote "${remote}": ${message}`).join("; ");
            throw new SshError(
                `a backup server refuses this machine, so the targets that use it would never be backed up and the scheduler was not started - ${list}`,
            );
        }
    }

    /** The probed local rsync binary + version, and what to start it with (memoized; failures clear the memo). */
    private localRsync(): Promise<{ bin: string; version: string; execFn: ExecFn }> {
        if (this.rsyncProbe === null) {
            this.rsyncProbe = this.deps.probeRsync(this.config.rsyncBin, this.deps.execFn).then((found) => ({ ...found, execFn: execForRsync(found, this.deps.execFn) }));
            this.rsyncProbe.catch(() => {
                this.rsyncProbe = null;
            });
        }
        return this.rsyncProbe;
    }

    /** The local ssh binary (config override or PATH "ssh"). */
    private sshBin(): string {
        return this.config.sshBin ?? "ssh";
    }

    /**
     * The complete `-e` command for rsync: the ssh BINARY followed by
     * `sshArgs`' options, or [] when no remote is involved.
     *
     * `sshArgs` returns options only - it is shared with `runRemote`, which
     * spawns ssh directly and supplies the binary itself. rsync's `-e` value is
     * a whole command line, so handing it the bare option list made rsync try to
     * exec `-o` ("Failed to exec -o: No such file or directory", exit 14) and
     * every remote transfer, estimate and restore failed. THE one producer of
     * that command - the transfer path and restore both come through here, so
     * they cannot drift apart again.
     *
     * Being a command string is also why every token has to be free of
     * whitespace and quotes: rsync word-splits the value, so one space turns the
     * remainder of a token into EXTRA ssh arguments. `validate.ts` enforces that
     * on every explicitly-written path, but the default `knownHostsFile` is
     * synthesized from `configPath` downstream of that gate - which made
     * `--config "/tmp/a -o ProxyCommand=/tmp/evil/x/config.jsonc"` emit the token
     * `-o ProxyCommand=/tmp/evil/x/known_hosts` and ssh execute it as root
     * (config.ts now refuses such a path). This is the boundary assertion for the
     * NEXT path that reintroduces whitespace: throw here, never sanitize - a
     * silently rewritten known_hosts or identity path is a host-key check
     * pointed at the wrong file.
     */
    private sshCommandFor(remote: ResolvedRemote | null): string[] {
        if (remote === null) {
            return [];
        }
        const tokens = [this.sshBin(), ...sshArgs(remote, "unattended")];
        for (const token of tokens) {
            if (/[\s'"]/.test(token)) {
                throw new ConfigError(
                    `refusing to build the rsync -e command for remote ${remote.name}: token "${sanitize(token)}" ` +
                        "contains whitespace or quote characters, which rsync would split into further ssh arguments",
                );
            }
        }
        return tokens;
    }

    /** Whether an interactive TTY is available (deps override, else the real stdin) - the accept-new gate of invariant 5. */
    private isInteractive(): boolean {
        return this.deps.hasTty ?? process.stdin.isTTY === true;
    }

    /**
     * SSH_AUTH_SOCK for spawns against a remote: the backupkit agent for
     * explicit, the inherited value for aliases. Every connection asks here, so
     * here one is refused to a remote whose key or known_hosts is not in order,
     * or was not looked at (invariant 8).
     */
    private authSockFor(remote: ResolvedRemote): string | null {
        const failure = this.prepared.has(remote.name)
            ? this.keyFailures.get(remote.name)
            : `remote ${remote.name} is not ready: its files and its key have not been checked`;
        if (failure !== undefined) {
            throw new SshError(failure);
        }
        if (remote.kind === "explicit") {
            return this.agentSock;
        }
        return this.deps.env.SSH_AUTH_SOCK ?? null;
    }

    /** COMPLETE rsync child env for a target: minimal env plus at most one SSH_AUTH_SOCK. */
    private childEnvFor(target: ResolvedTarget): Record<string, string> | undefined {
        const remote = remoteOf(target);
        if (remote === null) {
            return undefined;
        }
        const sock = this.authSockFor(remote);
        return sock === null ? undefined : { ...minimalEnv(), SSH_AUTH_SOCK: sock };
    }

    /**
     * Open the snapshot store for a target in the given ssh context. `signal`
     * is the graceful-shutdown signal: passing it makes the store's remote
     * commands abortable, which is what keeps a stop inside the unit's
     * `TimeoutStopSec` even when the archive host has gone unresponsive.
     */
    private storeFor(target: ResolvedTarget, context: SshContext, signal?: AbortSignal): SnapshotStore {
        // A mirror target has no snapshot store, and opening one for it would
        // not merely be useless - the store root would be `<destination>`, which
        // for a mirror IS the mirrored tree, so listing it would report the
        // user's own files and removing from it would delete them. Every caller
        // must branch on `mode` before asking; this is the backstop that turns
        // "forgot to" into a crash.
        if (target.mode === "mirror") {
            throw new ConfigError(
                `target ${target.name} is a mirror - it has no snapshot store (this is a bug: the caller should have skipped it)`,
            );
        }
        const log = this.log.with({ target: target.name });
        const store = openStore(
            { name: target.name, dst: target.dst, jail: target.jail },
            {
                log,
                now: this.deps.now,
                lockJournal: this.lockJournal,
                ssh:
                    target.dst.kind === "remote"
                        ? {
                              sshBin: this.sshBin(),
                              context,
                              authSock: this.authSockFor(target.dst.remote),
                              signal,
                          }
                        : undefined,
            },
        );
        const list = store.listComplete.bind(store);
        store.listComplete = async () => {
            const names = await list();
            this.listed.set(target.name, names);
            return names;
        };
        return store;
    }

    /**
     * The names of the snapshots that are known to be backups of this target: those that its runs made, in this archive
     * or in one that it came from, and one of another machine that a run found to be of the same source, which is in its
     * report as the last backup. Also what only this process knows, when no report can be written. Those that were made
     * `here`, in the folder that the archive is in, and those that were made `elsewhere`: one that has such a name can be of another target.
     */
    private async madeBy(target: ResolvedTarget): Promise<{ here: ReadonlySet<string>; elsewhere: ReadonlySet<string> }> {
        const isAway = await this.awayFrom(target);
        const { archive } = this.aboutTarget(target);
        const here = new Set(this.unwritten.get(target.name) ?? []);
        const elsewhere = new Set<string>();
        for (const report of await this.reportsOf(target, true)) {
            const place = (report.archive ?? archive) === archive && !isAway(report.folders?.[0]) ? here : elsewhere;
            const made = madeSnapshot(report);
            const last = validDate(report.lastSuccessAt ?? "");
            if (made !== null) {
                place.add(made);
            }
            if (last !== null) {
                // Of a run that found this window's backup in the archive. A failed one hands on what the runs before it had, wherever that was.
                (report.reason === "window" ? place : elsewhere).add(formatSnapshotName(last));
            }
        }
        const last = this.backoff.lastSuccessFor(target.name);
        return { here, elsewhere: last === null ? elsewhere : elsewhere.add(formatSnapshotName(last)) };
    }

    /**
     * What tells whether a run of this target wrote to another folder than the one that its archive is in now. A disk that gives
     * its folders other numbers when it is mounted again still knows when each was made. With two such disks in each
     * other's place each target deleted the backups of the other, and going by the number, an archive of dated files was that
     * of something else after every mount.
     */
    private async awayFrom(target: ResolvedTarget): Promise<IsAway> {
        const here = target.dst.kind === "local" ? await this.folderOf(target) : null;
        const madeAt = (id: string): string => id.split(" ")[0].split(":").at(-1) as string;
        /**
         * Whether two of those are one. A FAT disk has the local time, and a Mac takes it for that of today's: with every change to
         * or from summer time each folder there was made an hour later or earlier, and the archive was another one.
         */
        const isSameTime = (one: string, other: string): boolean => one === other || Math.round(Math.abs(Number(one) - Number(other)) / 1e6) === HOUR_MS;
        return (folder) =>
            folder === MOVED ||
            (folder !== undefined && here !== null && !isSameFolder(folder, here.id) && (here.lasting || (folder !== NAMELESS && !isSameTime(madeAt(folder), madeAt(here.id)))));
    }

    /**
     * The snapshot that a run has made in the archive it was to, or has found there and knows to be a backup of its target, by its
     * name; else null. A run that failed, or could not compare, has its last backup from the runs before it, wherever those were.
     */
    private settled(report: TargetRunReport): string | null {
        const last = report.reason === "window" && report.folders?.[0] !== MOVED ? validDate(report.lastSuccessAt ?? "") : null;
        return madeSnapshot(report) ?? (last === null ? null : formatSnapshotName(last));
    }

    /**
     * The reports of the runs to the place that the snapshots of a target came from: its `destination` was changed, and the newest
     * snapshot that any run on record knows is known there, and not where it is now (`settled`). None when it is, or when nobody has
     * listed the archive, or for a mirror. The newest, because an archive can come back to where it was: what had been found out about
     * it at the other place was forgotten, and deleted. The run that goes on does not count, whatever it has written down already.
     * With `late` also when there have been runs here, before the snapshots of the other place came.
     */
    private async movedFrom(target: ResolvedTarget, late = false): Promise<TargetRunReport[]> {
        const names = target.mode === "mirror" ? [] : (this.listed.get(target.name) ?? []);
        const place = this.aboutTarget(target).archive;
        const reports = ofMode(await this.reportsOf(target, true), target.mode).filter(({ runId }) => runId !== this.going.get(target.name));
        const here = reports.filter(({ archive }) => (archive ?? place) === place);
        const elsewhere = reports.filter((report) => !here.includes(report));
        for (const name of [...names].reverse()) {
            const knows = ({ lastSuccessAt }: TargetRunReport): boolean => {
                const date = validDate(lastSuccessAt ?? "");
                return date !== null && formatSnapshotName(date) === name;
            };
            if (!late && here.some((report) => this.settled(report) === name)) {
                return [];
            }
            // The report of the run that made it goes after 50 more, and those have its date.
            const last = elsewhere.find((report) => madeSnapshot(report) === name) ?? elsewhere.find(knows);
            if (last !== undefined || (!late && here.some(knows))) {
                return elsewhere.filter(({ archive }) => archive === last?.archive);
            }
        }
        return [];
    }

    /**
     * The reports that say what keeps retention from deleting: how many files there were, a shrink that nobody has accepted,
     * and snapshots of something else. Those of the place that the archive came from until there is a run here, as if about
     * another disk: somebody moved an archive that only grew, because of a shrink, to a bigger disk, and the first run there
     * deleted every full snapshot.
     */
    private async guardedBy(target: ResolvedTarget): Promise<TargetRunReport[]> {
        const moved = await this.movedFrom(target);
        // Everywhere that a folder is written down: one that was renamed on its disk kept its number, and an older report was taken for the one about it.
        // But not what somebody has accepted of the archive where it is now, before the first run there: that one asked for the same `--force` again.
        const place = this.aboutTarget(target).archive;
        const away = <T extends HistoryMark & { archive?: string }>(mark: T | null | undefined): T | undefined => (mark ? { ...mark, folder: mark.archive === place ? mark.folder : MOVED } : undefined);
        return moved.length === 0
            ? this.reportsOf(target)
            : moved.map((report) => ({ ...report, folders: [MOVED], historyMark: away(report.historyMark), historyAccepted: away(report.historyAccepted) }));
    }

    /** What keeps retention from deleting in an archive with the snapshots `complete`: a shrink that nobody has accepted, and snapshots of something else. */
    private async guardsOf(target: ResolvedTarget, complete: string[]): Promise<Pick<TargetRunReport, "historyInsertion"> & { mark: HistoryMark | null; collapse: ReturnType<typeof openCollapse> }> {
        // The snapshots of an archive that was moved here have their reports at the old place.
        const reports = await this.guardedBy(target);
        const mark = newestHistoryMark(reports, complete, await this.awayFrom(target));
        const historyInsertion = detectHistoryInsertion(complete, mark);
        // Those that came after the first run here: `--force` accepts them, and deleted every full one of a source that had shrunk.
        return { mark, historyInsertion, collapse: openCollapse(reports) ?? (historyInsertion === null ? null : openCollapse(await this.movedFrom(target, true))) };
    }

    /** Those of the snapshots `names` in the archive that are backups of this target (`ownAmong`). */
    private async oursAmong(target: ResolvedTarget, names: string[]): Promise<string[]> {
        const { here } = await this.madeBy(target);
        return ownAmong(names, await this.reportsOf(target), new Set([...here, ...(await this.byNameAmong(target, names))]), await this.awayFrom(target));
    }

    /** Those of them that nothing but their name says it of (`TargetRunnerDeps.byName`). */
    private async byNameAmong(target: ResolvedTarget, names: string[]): Promise<string[]> {
        const { here, elsewhere } = await this.madeBy(target);
        const [reports, isAway] = [await this.reportsOf(target), await this.awayFrom(target)];
        // Two disks that take turns, and are made equal then: what is new here was made on the other one.
        const mark = isJudged(names, reports, isAway) ? newestHistoryMark(reports, names, isAway) : null;
        const isNew = (name: string): boolean => name > (mark?.newest ?? "") && !mark?.strangers?.includes(name) && !mark?.others?.includes(name);
        return names.filter((name) => elsewhere.has(name) && !here.has(name) && isNew(name));
    }

    /** The newest backup among `some` of the snapshots `all` in the archive of a target. One without files is none while there are files in another. */
    private async newestOf(target: ResolvedTarget, store: SnapshotStore, some: string[], all: string[]): Promise<string | null> {
        /** Whether there is nothing in a snapshot that `newestIn` has looked into. */
        const isEmpty = (name: string | null): boolean => this.kindsOf(target).get(name ?? "") === "empty";
        const newest = await this.newestIn(target, store, some);
        return isEmpty(newest) && !isEmpty(await this.newestIn(target, store, all)) ? null : newest;
    }

    /**
     * When a target last fulfilled a schedule window, or null when it never
     * has - the single input to every due-ness decision (`run`, the scheduler
     * tick, and the `status` row).
     *
     * The two modes answer from different records, and it has to be this way. A
     * snapshot target answers from its ARCHIVE, because the archive is the truth
     * about what exists, as far as it is known to be of this target
     * (`oursAmong`). A mirror writes no snapshot and keeps no history, so its
     * only record that a window was fulfilled is its own run reports.
     *
     * `record: false` (a dry run) leaves the run reports alone.
     */
    private async lastFulfilledAt(target: ResolvedTarget, signal: AbortSignal, record = true): Promise<Date | null> {
        if (target.mode === "mirror") {
            return fulfilledAt(await this.historyOf(target));
        }
        /** The backup of this window that this host has on record, or null. */
        const onRecord = async (): Promise<Date | null> => {
            const lastSuccessAt = fulfilledAt(await this.historyOf(target));
            return isDue(target.schedule, lastSuccessAt, this.deps.now()) ? null : lastSuccessAt;
        };
        // One that no report tells of can be of another target: the run itself
        // finds out (`runTarget`). A name dated in the
        // future is a wrong clock or a plant, never a last backup.
        let newest: string | null;
        let genuine: string | null;
        /** Whether there are snapshots, and none that is a backup of this target. */
        let strange: boolean;
        try {
            [newest, genuine, strange] = await this.audibly(target, "the archive has still not answered", async () => {
                if (target.dst.kind === "remote") {
                    await this.retryKey(target, signal);
                }
                await this.checkRoot(target, signal);
                const store = this.storeFor(target, "unattended", signal);
                const all = await store.listComplete();
                const names = await this.oursAmong(target, all);
                const past = splitFutureSnapshots(names, this.deps.now()).genuine;
                const any = await this.newestOf(target, store, names, all);
                return [any, await this.newestOf(target, store, past, all), names.length < all.length && any === null];
            });
        } catch (error) {
            // Its disk or its server is away, but this window's backup was made:
            // nothing is due, so nothing has failed either.
            const made = await onRecord().catch(() => null);
            if (made !== null) {
                return made;
            }
            throw error;
        }
        const now = this.deps.now();
        const seen = parseSnapshotName(genuine ?? "");
        // By nothing but its name it is not known to be one of this target. A run finds out and puts it on record; without that,
        // `status` said for a month that there was no backup, and `run` that there was nothing to do.
        if (strange) {
            return null;
        }
        if (seen !== null && (await this.byNameAmong(target, [formatSnapshotName(seen)])).length > 0) {
            // A run has looked in this window, and a source that did not answer or an open warning kept it by its name: not again at every tick.
            // The report has the time to the millisecond (`stampLastSuccess`), and the name of a snapshot to the second.
            const last = await this.lastReport(target);
            const known = validDate(last?.lastSuccessAt ?? "");
            return last?.reason === "window" && known !== null && formatSnapshotName(known) === formatSnapshotName(seen) ? seen : null;
        }
        if (seen !== null) {
            await this.ensureBackoffState(target);
            const settled = this.backoff.sawBackup(target.name, seen, !isDue(target.schedule, seen, now));
            if (settled && record) {
                // `status` reads nothing but reports, and would go on showing
                // the failure this backup has settled, or no backup at all.
                this.log.info(`this window's backup is already in the archive - snapshot ${formatSnapshotName(seen)}`, {
                    target: target.name,
                });
                const skip = this.syntheticReport(target, "skipped", "window", null);
                await this.persistReport(target, { ...skip, lastSuccessAt: seen.toISOString() });
            }
        }
        // This window has its backup, and one that was made while the clock was ahead can wait for the next one.
        if (seen !== null && !isDue(target.schedule, seen, now)) {
            return seen;
        }
        // Empty: a new archive, or the bare mount point of a disk that is away.
        return newest === null ? onRecord() : parseSnapshotName(newest);
    }

    /**
     * A target's run reports, newest first by this instance's clock, corrected by
     * what is known of its archive. Only those about this archive, unless they are
     * asked about one snapshot by name: that one can have come along `fromElsewhere`.
     */
    private async reportsOf(target: ResolvedTarget, fromElsewhere = false): Promise<TargetRunReport[]> {
        const reports = await this.recorded(target, fromElsewhere);
        if (fromElsewhere) {
            // Two configs can both have made one of this name.
            const own = new Set((await this.reportsOf(target)).map((report) => report.runId));
            const here = this.aboutTarget(target).archive;
            return reports.filter((report) => (report.archive ?? here) === here || !own.has(report.runId));
        }
        const kinds = [...this.kindsOf(target)];
        const empty = kinds.filter(([, kind]) => kind === "empty").map(([name]) => name);
        return empty.length < kinds.length ? disownEmpty(reports, empty) : reports;
    }

    /** The newest report of a target, if there is one: for the skips that are put on record once and not every time. */
    private async lastReport(target: ResolvedTarget): Promise<TargetRunReport | undefined> {
        return (await this.reportsOf(target).catch(() => []))[0];
    }

    /** What every report has to say of the target it is about, or it would count for another archive or mode. */
    private aboutTarget({ dst, mode }: ResolvedTarget): Required<Pick<TargetRunReport, "archive" | "mode">> {
        return { archive: this.placeOf(dst), mode };
    }

    /** What names an endpoint in the reports. Two servers behind one router differ in nothing but the port, and the second had "had its backup". */
    private placeOf(at: Endpoint): string {
        const port = at.kind === "remote" && at.remote.kind === "explicit" && at.remote.port !== 22 ? ` (port ${at.remote.port})` : "";
        return `${formatEndpoint(at)}${port}`;
    }

    /**
     * What tells the folder of a mirror's copy from every other one, whatever is in it
     * and also when another disk is mounted in its place: its number, and when it was
     * made. With the source, because the copy of another one is something else. Null
     * when the disk or the server does not say.
     *
     * Linux gives a folder on an exFAT or FAT disk, and on some network shares, another
     * number when it is mounted again. So an unknown one says something only on a disk
     * that is known to keep them. A Linux from before 2017, as on many a NAS, does not tell Node when a folder was
     * made, and Node then gives the time of its last change: the archive was "another folder" at every run. So does a
     * share or an old driver that does not know it, on any system.
     */
    private async folderOf({ name, mode, src, dst }: ResolvedTarget, signal?: AbortSignal): Promise<DestinationFolder | null> {
        let lasting = false;
        const ask = async (): Promise<string> => {
            if (dst.kind === "local") {
                const { ino, birthtimeNs, ctimeNs } = await stat(dst.path, { bigint: true });
                lasting = await keepsNumbers(dst.path);
                if (birthtimeNs === ctimeNs) {
                    // A new folder has the same two. The one of the reports has changed at every run.
                    const runs = await stat(reportDir(this.config.stateDir, name), { bigint: true }).catch(() => null);
                    // And on a Mac each folder of an exFAT disk has, for good. It has changed since its newest snapshot was begun, so
                    // a time before that is when it was made. An hour, for a server whose clock is behind.
                    const newest = parseSnapshotName(splitFutureSnapshots(this.listed.get(name) ?? [], this.deps.now()).genuine.at(-1) ?? "");
                    const isReal = newest !== null && BigInt(newest.getTime() - HOUR_MS) * 1_000_000n > birthtimeNs;
                    if ((mode === "snapshot" && !lasting && !isReal) || (runs !== null && runs.birthtimeNs === runs.ctimeNs)) {
                        return "";
                    }
                }
                return `${ino}:${birthtimeNs}`;
            }
            // Linux, and then a Mac or BSD.
            for (const format of [["-c", "%i:%W"], ["-f", "%i:%B"]]) {
                const { exitCode, stdout } = await runRemote(dst.remote, ["stat", "-L", ...format, "--", dst.path], {
                    sshBin: this.sshBin(),
                    context: "unattended",
                    authSock: this.authSockFor(dst.remote),
                    log: this.log,
                    timeoutMs: 20_000,
                    signal,
                });
                if (exitCode === 0) {
                    return stdout.trim();
                }
            }
            return "";
        };
        const id = await ask().catch(() => "");
        return /^\d+:[1-9]\d*$/.test(id) ? { id: `${id} ${this.placeOf(src)}`, lasting } : null;
    }

    /**
     * How many snapshots there are in the destination of a mirror, and how many of
     * them it cannot have put there: they were made after it last wrote to it. A
     * mirror of an archive has some of its own, and when the clock of the machine that
     * made them runs ahead, one can seem to be later. That one is in the source too.
     */
    private async snapshotsUnder(target: ResolvedTarget, signal?: AbortSignal): Promise<{ all: number; strange: number }> {
        // Only a list of names: nothing is ever deleted through this store.
        const list = (dst: Endpoint): Promise<string[]> => this.storeFor({ ...target, dst, mode: "snapshot" }, "unattended", signal).listComplete();
        const names = await list(target.dst);
        const last = lastMirrorAt(await this.reportsOf(target));
        if (last === null) {
            return { all: names.length, strange: names.length };
        }
        const later = names.filter((name) => (parseSnapshotName(name) as Date) > last);
        const source = later.length === 0 ? [] : await list(target.src).catch((): string[] => []);
        return { all: names.length, strange: later.filter((name) => !source.includes(name)).length };
    }

    /** The run reports of `reportsOf` as they are on disk. */
    private async recorded(target: ResolvedTarget, fromElsewhere = false): Promise<TargetRunReport[]> {
        const archive = fromElsewhere ? undefined : this.aboutTarget(target).archive;
        const reports = await readTargetReports(this.config.stateDir, target.name, this.log, this.deps.now(), archive);
        return fromElsewhere ? reports : ofMode(reports, target.mode);
    }

    /** What is known to be in each snapshot of a target; to be filled by whoever looks. */
    private kindsOf(target: ResolvedTarget): Map<string, SnapshotKind> {
        const known = this.kinds.get(target.name) ?? new Map<string, SnapshotKind>();
        this.kinds.set(target.name, known);
        return known;
    }

    /**
     * The reports to go by for what is in a target's snapshots; none when they
     * cannot be read. On this disk a look costs nothing, so there nobody takes an
     * earlier look for an answer: a name can have come in between since.
     */
    private async wordOf(target: ResolvedTarget): Promise<TargetRunReport[]> {
        const reports = await this.reportsOf(target).catch(() => []);
        return target.dst.kind === "remote" ? reports : reports.map((report) => ({ ...report, lookedUpTo: undefined }));
    }

    /** `sortArchive` for a target. */
    private async sortFor(target: ResolvedTarget, store: SnapshotStore, names: string[]): Promise<ArchiveContents> {
        const contents = await sortArchive(names, await this.wordOf(target), store, this.kindsOf(target));
        this.disownLast(target);
        return contents;
    }

    /**
     * `SnapshotStore.removeEmpty` for a target. The run history has to be corrected
     * for every later process while it can still be known. And a snapshot that has
     * something in it after all has to be looked into again.
     */
    private async removeEmpty(target: ResolvedTarget, store: SnapshotStore, name: string): Promise<boolean> {
        const removed = await store.removeEmpty(name);
        if (removed) {
            await this.correctHistory(target, (reports) => recordEmpty(this.config.stateDir, reports, name));
        } else {
            this.kindsOf(target).delete(name);
        }
        return removed;
    }

    /** Change the run history of a target as it is on disk, each place that has something to say of the archive by itself. What was done to the archive is done, so a state directory that takes nothing is a warning. */
    private async correctHistory(target: ResolvedTarget, change: (reports: TargetRunReport[]) => Promise<void>): Promise<void> {
        try {
            const moved = await this.movedFrom(target);
            // Also those of runs here that got nowhere: they hand on what is dealt with now.
            for (const reports of moved.length === 0 ? [await this.recorded(target)] : [moved, await this.recorded(target)]) {
                await change(reports);
            }
        } catch (error) {
            this.log.warn("could not correct the run history, so `backupkit status` can be out of date", {
                target: target.name,
                error: describeError(error),
            });
        }
    }

    /** `newestBackup` for a target. */
    private async newestIn(target: ResolvedTarget, store: SnapshotStore, names: string[]): Promise<string | null> {
        const newest = await newestBackup(names, await this.wordOf(target), store, this.kindsOf(target));
        this.disownLast(target);
        return newest;
    }

    /**
     * Correct what this process holds for the last backup, once the snapshot of
     * that time is known to be empty while there are files in the archive. It came
     * from the reports, before anybody had looked, and every failed run would write
     * it down again.
     */
    private disownLast(target: ResolvedTarget): void {
        const last = this.backoff.lastSuccessFor(target.name);
        const kinds = this.kindsOf(target);
        if (last !== null && kinds.get(formatSnapshotName(last)) === "empty" && [...kinds.values()].some((kind) => kind !== "empty")) {
            this.backoff.disown(target.name);
        }
    }

    /**
     * What a target's run reports say about its failures and its last backup.
     *
     * `toRun`: for a process that is about to run it. One that has read the config of now has nothing to do with what was
     * refused because of an old one. The scheduler waited for up to 6 hours after the restart that the refusal
     * had asked for, and said again that it had to be started again.
     */
    private async historyOf(target: ResolvedTarget, signal?: AbortSignal, toRun = false): Promise<DerivedBackoff & { unclaimed?: Date }> {
        const now = this.deps.now();
        const reports = await this.reportsOf(target);
        const settled = toRun && reports.some(({ reason }) => reason === "config-changed") && !(await this.outdated(target, signal));
        let names: string[] = [];
        // Not what the run that goes on has written down of itself, in case it is killed: a failed one counted for two.
        const others = ({ runId }: TargetRunReport): boolean => runId !== this.going.get(target.name);
        const derive = (all: TargetRunReport[]): DerivedBackoff =>
            deriveBackoff(
                all.filter(others).map((report) =>
                    settled && report.reason === "config-changed"
                        ? // It has the date of the last backup as well, so it counts as a run that was skipped.
                          { ...report, status: "skipped" }
                        : maybeSaved(report) && names.includes(report.snapshot ?? "")
                          ? // Killed, or cut off, right after its snapshot had got its name: that is the backup, with what is missing from it.
                            { ...report, status: snapshotCaveat(report) === null ? "success" : "warning", error: null }
                          : report,
                ),
                now,
            );
        const onRecord = derive(reports);
        // Not while the run that begins it goes on, in another process. That one wrote the newest report: with an older one that the
        // scheduler could not finish, on a full disk, no other process said any more that this has no backup.
        const by = onRecord.startedOver === true ? reports[0].by : undefined;
        if (typeof by?.pid === "number" && (await isRunning(by))) {
            onRecord.startedOver = false;
        }
        // A local archive can be asked at once; a remote one is on record from its next due check on.
        if (target.mode === "mirror" || target.dst.kind !== "local" || !(await answers(target.dst.path, undefined, signal))) {
            return onRecord;
        }
        const store = this.storeFor(target, "unattended");
        names = await store.listComplete().catch((): string[] => []);
        /**
         * With why `prune` refuses, which is not about one backup. It was only in the report of the run that found it: with its snapshot
         * deleted by hand, or killed before it could say so, `status` said nothing.
         */
        const guarded = async (history: DerivedBackoff): Promise<DerivedBackoff> => {
            const { historyInsertion, collapse } = await this.guardsOf(target, names);
            const problems = [...collapseProblem({ target: target.name, contentCollapse: collapse }), insertionProblem({ target: target.name, historyInsertion }).join("; ")];
            // Not what a run has found of the snapshots that somebody has deleted since, as it had asked for.
            const lastWarning = names.length === 0 ? history.lastWarning : without(history.lastWarning, reports.flatMap(insertionProblem));
            return { ...history, lastWarning: alsoSaying(lastWarning, problems) };
        };
        // With a snapshot in it, it is not the new one, or that has its first.
        const startedOver = onRecord.startedOver === true && names.length === 0;
        const derived = { ...derive(reports), startedOver };
        /** Whether the snapshot of `last` was deleted. An archive without a single one is a disk that is not mounted. */
        const gone = (last: Date | null): boolean => last !== null && names.length > 0 && !names.includes(formatSnapshotName(last));
        this.backoff.unsee(target.name, gone);
        // Fifty failures in a row leave no success among the reports that are
        // kept, and those of 2.5.0 do not carry its date, or call an empty
        // snapshot one.
        if (derived.lastSuccessAt !== null && !gone(derived.lastSuccessAt) && !reports.some(mayBeEmpty)) {
            return guarded(derived);
        }
        const newestAmong = async (some: string[]): Promise<Date | null> => {
            const { genuine, future } = splitFutureSnapshots(some, now);
            return parseSnapshotName((await this.newestOf(target, store, genuine, names)) ?? (await this.newestOf(target, store, future, names)) ?? "");
        };
        const newest = await newestAmong(await this.oursAmong(target, names));
        const corrected = derive(await this.reportsOf(target));
        const known = gone(corrected.lastSuccessAt) ? null : corrected.lastSuccessAt;
        const lastSuccessAt = latestBackup(known, newest, now);
        // A warning is about the backup of its own run, not about a later one.
        const lastWarning = lastSuccessAt?.getTime() === corrected.lastSuccessAt?.getTime() ? corrected.lastWarning : null;
        // Nobody has looked yet whose they are: the state directory is a new one, or the target is.
        const unclaimed = lastSuccessAt === null ? await newestAmong(names) : null;
        return { ...(await guarded({ ...corrected, lastSuccessAt, startedOver, lastWarning })), ...(unclaimed === null ? {} : { unclaimed }) };
    }

    /** Resolve target names to targets in CONFIG order; unknown names are a ConfigError listing the valid ones. */
    private selectTargets(names?: string[]): ResolvedTarget[] {
        if (names === undefined) {
            return this.config.targets;
        }
        const known = new Map(this.config.targets.map((t) => [t.name, t]));
        for (const name of names) {
            if (!known.has(name)) {
                throw new ConfigError(
                    `unknown target "${sanitize(name)}" (configured: ${this.config.targets.map((t) => t.name).join(", ")})`,
                );
            }
        }
        const wanted = new Set(names);
        return this.config.targets.filter((t) => wanted.has(t.name));
    }

    /**
     * Persist a report for a run that produced none of its own and feed the
     * backoff tracker - the ONE owner of that write, called by the scheduler
     * tick and by `runPass`, each for a due check that threw and a run that
     * did. Every path that decides "this target did not run, and that is the
     * target's fault" routes through here, because a target that silently never
     * runs is the failure mode `status()` exists to make impossible.
     */
    private async recordOutcome(
        target: ResolvedTarget,
        status: RunStatus,
        reason: RunReason,
        error: string,
    ): Promise<TargetRunReport> {
        const report = this.syntheticReport(target, status, reason, sanitize(error));
        await this.persistReport(target, report);
        return report;
    }

    /**
     * Write one report and feed the backoff from it - the one place both
     * happen, so a report can never be recorded in one and not the other.
     * The history is read again BEFORE the write: a run can then never count
     * its own failure twice, and a backup another backupkit on this host made
     * meanwhile (a manual `run`, a cron job) ends the failure streak.
     *
     * A state directory that cannot be written is said once and never thrown.
     * It says nothing about the backup, and used to turn a saved one into
     * "FAILED on an unexpected error" every 30 s, with a mirror sent again each
     * time, and to drop every later target of a one-shot run. The backoff then
     * lives in memory only, which is why it is not read back meanwhile.
     */
    private async persistReport(target: ResolvedTarget, report: TargetRunReport): Promise<void> {
        if (!this.unsaved.has(target.name)) {
            await this.loadBackoffState(target);
        }
        if (typeof report.lastSuccessAt === "string") {
            this.backoff.sawBackup(target.name, new Date(report.lastSuccessAt), report.reason === "window");
        }
        try {
            await this.writeDown(target, report).finally(() => this.going.delete(target.name));
            this.unsaved.delete(target.name);
            if (target.mode === "snapshot" && (report.status === "success" || report.status === "warning")) {
                await this.correctHistory(target, (reports) =>
                    forgetAhead(this.config.stateDir, reports, this.deps.now(), () => this.storeFor(target, "unattended").listComplete()),
                );
            }
        } catch (error) {
            // Of a run that found this window's backup there, that one: it looked again every 30 seconds otherwise.
            const found = report.reason === "window" ? validDate(report.lastSuccessAt ?? "") : null;
            const made = found === null ? madeSnapshot(report) : formatSnapshotName(found);
            if (made !== null) {
                // Retention left them alone for good: as far as it knew, nobody had made them.
                this.unwritten.set(target.name, (this.unwritten.get(target.name) ?? new Set()).add(made));
            }
            if (!this.unsaved.has(target.name)) {
                this.unsaved.add(target.name);
                // A warning, not an error: `backupkit run` mutes errors because
                // its rows repeat them, and no row says this.
                this.log.warn("could not save this run in the history, so `backupkit status` is out of date", {
                    target: target.name,
                    error: describeError(error),
                });
            }
        }
        if (report.startedOver === true) {
            this.backoff.startOver(target.name);
        }
        const extra = !isDue(target.schedule, this.backoff.fulfilledFor(target.name), this.deps.now());
        this.backoff.record(target.name, report.status, new Date(report.finishedAt), new Date(report.startedAt), report.error, extra);
    }

    /**
     * Write down how far a run is, in case it is killed. Also after another reading of the history: another backupkit
     * can have deleted the backup that this process takes for the last one. When it fails, `persistReport` says so for the final report.
     */
    private async noteProgress(target: ResolvedTarget, report: TargetRunReport): Promise<void> {
        if (!this.unsaved.has(target.name)) {
            await this.loadBackoffState(target);
        }
        await this.writeDown(target, { ...report, by: { pid: process.pid, ...(await startTime(process.pid)) } }).catch(() => undefined);
    }

    /** Write a report to disk, with what it has to hand on of the ones before it: those go after 50 more. */
    private async writeDown(target: ResolvedTarget, report: TargetRunReport): Promise<void> {
        this.stampLastSuccess(report);
        Object.assign(report, this.aboutTarget(target));
        // Without what this run has written down of itself already.
        this.going.set(target.name, report.runId);
        const earlier = (await this.guardedBy(target)).filter(({ runId }) => runId !== report.runId);
        if (report.contentCollapse && report.snapshot !== null) {
            report.contentCollapse.since = openCollapse(earlier)?.since ?? report.snapshot;
        }
        if (report.lastSuccessAt !== undefined) {
            const baseline = newestStats(earlier, this.deps.now());
            report.baselineFiles = baseline?.totalFiles;
            report.baselineFolders = baseline?.folders;
            report.openCollapse = openCollapse(earlier) ?? undefined;
        }
        // Fifty runs that failed before they got there, and nobody knew any more that a new archive had been begun.
        if (report.lastSuccessAt !== undefined && report.reason !== "window" && isStartedOver((await this.reportsOf(target)).filter(({ runId }) => runId !== report.runId))) {
            report.startedOver = true;
        }
        const settled = this.settled(report) !== null;
        const folders = handOnFolders(report.folders ?? [], knownFolders(earlier).filter((id) => id !== MOVED));
        if (folders.length > 0) {
            report.folders = folders;
        }
        if (typeof report.completeCount !== "number" && report.historyMark === undefined) {
            const mark = newestHistoryMark(earlier);
            // Once this run has seen that it is the same archive, it is about this one, also when it comes from another place.
            report.historyMark = mark === null ? undefined : mark.folder === MOVED && settled ? { ...mark, folder: undefined } : mark;
        }
        await writeTargetReport(this.config.stateDir, report);
    }

    /**
     * Put the target's last successful backup on a report that is not one
     * itself. Left off when it is not known because the history cannot be read:
     * null would claim that there never was one.
     */
    private stampLastSuccess(report: TargetRunReport): void {
        const last = this.backoff.lastSuccessFor(report.target);
        if (report.status !== "success" && report.status !== "warning" && (last !== null || this.rehydrated.has(report.target))) {
            // What this run has found in the archive counts too: after a change of `stateDir` no report knows of it yet, and
            // another machine can have made a later one.
            report.lastSuccessAt = latestBackup(last, validDate(report.lastSuccessAt ?? ""), this.deps.now())?.toISOString() ?? null;
        }
    }

    /**
     * Record a due check that threw as a FAILED RUN - the `lastFulfilledAt`
     * listing is an ssh round-trip for a push target, so a revoked key, a
     * changed host key or a renamed jail script all land here rather than in
     * the pipeline.
     *
     * The level follows the CAUSE, the same rule every other failure site in
     * this package uses: a dropped link is a warning the next attempt may fix,
     * a permanent failure is an error that will still be there tomorrow.
     */
    private async recordDueCheckFailure(target: ResolvedTarget, error: unknown): Promise<TargetRunReport> {
        const message = describeError(error);
        const transient = isTransientFailure(error);
        this.log.failure(
            transient ? "warn" : "error",
            transient
                ? "could not reach the backup server for the due check - recorded as failed, carrying on with the other targets"
                : "could not list snapshots for the due check - target run recorded as failed",
            { target: target.name, error: message },
        );
        return this.recordOutcome(target, "failed", "due-check-failed", message);
    }

    /** Read one target's backoff state from its persisted reports unless this instance already has it. */
    private async ensureBackoffState(target: ResolvedTarget, signal?: AbortSignal): Promise<void> {
        if (!this.rehydrated.has(target.name)) {
            await this.loadBackoffState(target, signal);
        }
    }

    /**
     * Read one target's backoff state from its persisted reports. An unreadable
     * history keeps what this process knows already. It is not said here: the
     * run that needs it fails on it, and any other says it was not saved.
     */
    private async loadBackoffState(target: ResolvedTarget, signal?: AbortSignal): Promise<void> {
        try {
            this.backoff.rehydrate(target.name, await this.historyOf(target, signal, true), this.unsaved.has(target.name));
            this.rehydrated.add(target.name);
        } catch (error) {
            this.rehydrated.delete(target.name);
            this.backoff.unreadable(target.name);
            this.log.debug("cannot read the run history", { target: target.name, error: describeError(error) });
        }
    }

    /**
     * A report for a run that never entered the pipeline: an unavailable
     * remote, a throttled disk-low re-check, a held destination lock, or a due
     * check that could not reach the archive. Every one of those paths MUST
     * produce a report - a target that silently never runs is the failure mode
     * `status()` exists to make impossible.
     */
    private syntheticReport(
        target: ResolvedTarget,
        status: TargetRunReport["status"],
        reason: RunReason,
        error: string | null,
    ): TargetRunReport {
        const start = this.deps.now();
        return {
            runId: runIdFor(start, target.name),
            target: target.name,
            direction: target.direction,
            snapshot: null,
            status,
            reason,
            startedAt: start.toISOString(),
            finishedAt: start.toISOString(),
            attempts: [],
            stats: null,
            skippedFiles: [],
            error,
        };
    }

    /** A row for the caller alone, with the last success on it: nothing goes on record. */
    private unrecorded(
        target: ResolvedTarget,
        status: TargetRunReport["status"],
        reason: RunReason,
        error: string | null,
    ): TargetRunReport {
        const row = this.syntheticReport(target, status, reason, error);
        this.stampLastSuccess(row);
        return row;
    }

    /**
     * The probed remote rsync version for a target's remote, memoized so the
     * floor costs one ssh round-trip per host+binary per process (invariant 11
     * on the transfer path). A failed probe clears the memo, so a fixed or
     * upgraded host is re-probed on its next run.
     *
     * The memo key includes `rsync.remoteRsyncBin`, because that is a
     * per-TARGET setting: two targets may share one remote while pointing
     * `--rsync-path` at different binaries, and a host-only key would let one
     * target's probe stand in for the other's - leaving a binary the transfer
     * really uses never checked against the floor.
     *
     * `signal` is the engine's shutdown signal, so this ssh child dies with a
     * `systemctl stop` like every other one (invariant 22) instead of running
     * its 60 s timeout times the control policy's three attempts - ~186 s
     * against a `TimeoutStopSec` of 30. The memo binds the FIRST caller's
     * signal, which is correct: an abort only ever happens at shutdown, when
     * every target is stopping together, and a rejected probe clears the memo
     * so the next start re-probes.
     */
    private remoteRsyncFor(target: ResolvedTarget, remote: ResolvedRemote, signal?: AbortSignal): Promise<string> {
        const identity = remoteIdentity(remote);
        const key = `${identity}\0${target.rsync.remoteRsyncBin ?? ""}`;
        let probe = this.remoteProbes.get(key);
        if (probe === undefined) {
            probe = this.deps.probeRemote({
                identity,
                runRemote: (argv) =>
                    runRemote(remote, argv, {
                        sshBin: this.sshBin(),
                        context: "unattended",
                        authSock: this.authSockFor(remote),
                        log: this.log.with({ remote: remote.name }),
                        signal,
                    }),
                remoteRsyncBin: target.rsync.remoteRsyncBin,
            });
            this.remoteProbes.set(key, probe);
            probe.catch(() => this.remoteProbes.delete(key));
        }
        return probe;
    }

    /**
     * The per-remote availability gate run before a target's pipeline: null
     * when the remote is usable (or the transfer is purely local), else the
     * failed report that replaces the run. Covers the two per-remote failure
     * modes with one model: a key or another file of the remote that cannot be
     * used (spec section 4 step 5) and a remote rsync below the version floor or
     * unreachable at probe time (invariant 11) - either fails only this
     * remote's targets, never the daemon.
     */
    private async remoteGate(target: ResolvedTarget, { signal, force }: TargetRunOptions): Promise<TargetRunReport | null> {
        const remote = remoteOf(target);
        if (remote === null) {
            return null;
        }
        await this.retryKey(target, signal);
        const keyFailure = this.keyFailures.get(remote.name);
        if (keyFailure !== undefined) {
            this.log.error("cannot use this backup server", {
                target: target.name,
                remote: remote.name,
                error: keyFailure,
            });
            return this.syntheticReport(target, "failed", "remote-unavailable", keyFailure);
        }
        try {
            await this.remoteRsyncFor(target, remote, signal);
            return null;
        } catch (error) {
            const kept = force !== true && signal?.aborted !== true && isTransientFailure(error) ? await this.keptByName(target, signal) : null;
            if (kept !== null) {
                this.log.info(`this window's backup is already in the archive - snapshot ${kept}`, { target: target.name });
                return { ...this.syntheticReport(target, "skipped", "window", null), lastSuccessAt: (parseSnapshotName(kept) as Date).toISOString(), folders: [MOVED] };
            }
            return this.serverFailure(target, remote, error, signal);
        }
    }

    /**
     * The backup of this window in a local archive that a run knows by its name only, because the archive was moved, or null. It is to be
     * compared with the source, and when that is off by now, the next window's run does it (as in `runTarget`).
     */
    private async keptByName(target: ResolvedTarget, signal?: AbortSignal): Promise<string | null> {
        if (target.mode === "mirror" || target.dst.kind === "remote") {
            return null;
        }
        const now = this.deps.now();
        const names = await this.storeFor(target, "unattended", signal).listComplete().catch(() => []);
        const newest = names.at(-1);
        const at = parseSnapshotName(newest ?? "");
        return newest !== undefined && at !== null && at <= now && !isDue(target.schedule, at, now) && (await this.byNameAmong(target, [newest])).length > 0 ? newest : null;
    }

    /** The report, after its log line, of a run that ended because the server of its target could not be used. */
    private serverFailure(target: ResolvedTarget, remote: ResolvedRemote, error: unknown, signal?: AbortSignal): TargetRunReport {
        const message = describeError(error);
        if (signal?.aborted === true) {
            // Ctrl-C is no failure of the target's: counted as one, it made
            // the next start wait 15 minutes before trying again.
            return this.syntheticReport(target, "aborted", "aborted", message);
        }
        // Level follows the CAUSE, same rule as the scheduler's due check:
        // an unreachable host is a warning the next attempt may well fix,
        // a refused key or a changed host key is an error that needs a
        // human. Logging both at error level is what made a night of flaky
        // Wi-Fi read exactly like a broken configuration.
        const transient = isTransientFailure(error);
        this.log.failure(
            transient ? "warn" : "error",
            // The wrapper stays SHORT because the `error` field is the
            // payload: on a human line it is appended to this sentence, and
            // a wrapper that restates the cause turns one fact into two
            // clauses that say the same thing.
            transient ? "backup server not reachable - will retry" : "cannot use this backup server",
            { target: target.name, remote: remote.name, error: message },
        );
        return this.syntheticReport(target, "failed", "remote-unavailable", message);
    }

    /** `checkRoot` as a gate before the pipeline: null when the archive root is usable, else the failed report. */
    private async rootGate(target: ResolvedTarget, { signal, dryRun }: TargetRunOptions): Promise<TargetRunReport | null> {
        try {
            await this.checkRoot(target, signal);
            if (target.mode === "mirror" && target.dst.kind === "local" && dryRun !== true) {
                await closeTop(target.dst.path);
            }
            return null;
        } catch (error) {
            if (target.dst.kind === "remote" && error instanceof SshError) {
                return this.serverFailure(target, target.dst.remote, error, signal);
            }
            const message = describeError(error);
            if (signal?.aborted === true) {
                return this.syntheticReport(target, "aborted", "aborted", message);
            }
            this.log.failure("error", "cannot use the destination folder", { target: target.name, error: message });
            return this.syntheticReport(target, "failed", "destination-unavailable", message);
        }
    }

    /**
     * A gate for a source on this machine: null when its disk answers, else the
     * failed report. rsync waits for a dead network share for as long as that one
     * is gone, whatever its own time limit is, and no other target runs meanwhile.
     */
    private async sourceGate(target: ResolvedTarget, signal?: AbortSignal): Promise<TargetRunReport | null> {
        const { name, src } = target;
        if (src.kind !== "local" || (await answers(src.path, OWN_DISK_MS, signal))) {
            return null;
        }
        if (signal?.aborted === true) {
            return this.syntheticReport(target, "aborted", "aborted", "stopped before the disk of the source answered");
        }
        const message = noAnswer(src.path);
        this.log.failure("error", "cannot read the source", { target: name, error: message });
        return this.syntheticReport(target, "failed", "source-unavailable", message);
    }

    /**
     * Whether this target's backup server is reachable right now. Local
     * targets (no remote) always are. Every failure to answer is reported as
     * REACHABLE: the probe exists to recognise a dead network, and an
     * inconclusive probe is not one - a wrong "unreachable" would silently
     * stop backups, which is far worse than the noisy log it prevents.
     */
    private async reachTarget(target: ResolvedTarget): Promise<ReachResult> {
        const remote = remoteOf(target);
        if (remote === null) {
            return { ok: true, failure: null, detail: "" };
        }
        try {
            let endpoint = this.remoteEndpoints.get(remote.name);
            if (endpoint === undefined) {
                endpoint = remoteEndpoint(remote, { sshBin: this.sshBin() });
                this.remoteEndpoints.set(remote.name, endpoint);
                endpoint.catch(() => this.remoteEndpoints.delete(remote.name));
            }
            const result = await this.deps.reach(remote, { sshBin: this.sshBin(), endpoint: await endpoint });
            if (!result.ok) {
                // Resolve it again next time: the user may be correcting the
                // very ssh_config entry this address came from.
                this.remoteEndpoints.delete(remote.name);
            }
            return result;
        } catch {
            return { ok: true, failure: null, detail: "" };
        }
    }

    /**
     * Do `work` for one target and keep it audible for as long as it takes. One
     * target runs at a time, so a transfer that hangs (rsync can deadlock with
     * its own --timeout never firing), or an archive on a dead mount, silences
     * ALL of them. Around every run, scheduled or not: the opening pass of
     * `start --force` once hung for three days on one "backing up" line.
     */
    private async audibly<T>(target: ResolvedTarget, what: string, work: () => Promise<T>): Promise<T> {
        const startedAt = this.deps.now().getTime();
        const slow = setInterval(() => {
            const at = this.deps.now();
            const lasted = at.getTime() - startedAt;
            // From a day on it is an error: no first upload is worth every other
            // target's backups, and `logging.level: "error"` must hear of it. A
            // caller that mutes errors prints rows instead - when the pass ENDS.
            this.log[lasted >= 4 * REMIND_MS && !this.log.mutes("error") ? "error" : "warn"](
                `${what} after ${formatDuration(lasted)}, and no other target runs until it ends` +
                    ` - ${this.backoff.describeLast(target.name, at)}`,
                { target: target.name },
            );
        }, REMIND_MS);
        try {
            return await work();
        } finally {
            clearInterval(slow);
        }
    }

    /** Run one target now, audibly: the one entry to a run for the scheduler and for `runPass`. */
    private runOne(
        target: ResolvedTarget,
        options: TargetRunOptions,
    ): Promise<TargetRunReport> {
        return this.audibly(target, "this backup is still running", () => this.attempt(target, options));
    }

    /**
     * Nothing keeps this target from its backups (any more): the next lock or full
     * disk that does is a new episode, with a report and an error of its own. Also
     * when it is not due, because somebody else made the backup it was kept from.
     * Left set by that, a dead lock blocked the windows after it without a report,
     * and `status` went on saying `success`.
     */
    private unblocked(target: ResolvedTarget): void {
        this.lockHeldBy.delete(target.name);
        this.diskLowCheckedAt.delete(target.name);
        this.diskLowTargets.delete(target.name);
    }

    /**
     * What the pipeline of a target threw, passed on, with a held lock on record first. Nothing else gets out of it.
     */
    private async keptOut(target: ResolvedTarget, options: TargetRunOptions, error: unknown): Promise<never> {
        // LockHeldError is the one error the pipeline lets escape. It used
        // to escape here too, unrecorded: the scheduler logged a warn and
        // continued, so a target stuck behind a lock nobody releases (a
        // future-dated remote marker, an operator's forgotten manual run)
        // kept reporting `lastResult: success` with 0 failures forever.
        // The report is written first, then the error is rethrown - the
        // invocation-aborting semantics are unchanged.
        if (!isBackupkitError(error) || error.code !== "lock-held") {
            throw error;
        }
        const held = this.syntheticReport(target, "skipped", "lock-held", sanitize(error.message));
        // One report per EPISODE, not one per tick - the same damping
        // the disk-low path below already does, and for a worse reason.
        // A target blocked behind a lock nobody releases is re-tried
        // every 30 s, and reports rotate at REPORTS_KEPT: 25 minutes of
        // being stuck erased the entire 50-report history that backoff
        // rehydration and `status` derive from, so the evidence of what
        // went wrong was destroyed by the reporting of it. So did a cron
        // job, a new process every ten minutes, during one long backup.
        // Another holder is another episode: `status` named the one of yesterday.
        const repeat = this.lockHeldBy.get(target.name) === held.error || (await this.lastReport(target))?.error === held.error;
        this.lockHeldBy.set(target.name, held.error);
        if (options.dryRun !== true && !repeat) {
            await this.persistReport(target, held);
        }
        throw error;
    }

    /**
     * The lock that keeps two runs from mirroring to one place at a time: an hourly cron job began a second rsync while the
     * first was still busy with a big file, and its `--delete` removed what that one had of it. In the state directory, by
     * the place that is mirrored to: in the copy itself `--delete` would remove it. By the folder on the disk when that is
     * here, or a symlink to it, or its name in capitals on a Mac, had a lock of its own. ponytail: two state directories,
     * as of two users or two machines, do not see each other's, and neither do two names of one server.
     */
    private async mirrorLock({ dst }: ResolvedTarget, patienceMs = OWN_DISK_MS): Promise<string> {
        const folder = dst.kind === "local" && (await answers(dst.path, patienceMs)) ? await realpath(dst.path).catch(() => null) : null;
        return join(this.config.stateDir, "mirrors", archiveKey(folder ?? this.placeOf(dst)));
    }

    /** What takes and clears that lock; it makes the folder that it is in. */
    private async mirrorLocks(target: ResolvedTarget): Promise<SnapshotStore> {
        const path = await this.mirrorLock(target);
        await mkdir(path, { recursive: true, mode: 0o700 });
        return openStore({ name: target.name, dst: { kind: "local", path }, jail: false }, { log: this.log.with({ target: target.name }), now: this.deps.now });
    }

    /** Mirror while no other run does so to the same place. A state directory that cannot be written has never stopped a backup, so then without the lock. */
    private async aloneIn(target: ResolvedTarget, mirror: () => Promise<TargetRunReport>): Promise<TargetRunReport> {
        let begun = false;
        try {
            return await (await this.mirrorLocks(target)).withLock(() => {
                begun = true;
                return mirror();
            });
        } catch (error) {
            if (begun || (isBackupkitError(error) && error.code === "lock-held")) {
                throw error;
            }
            this.log.debug("cannot lock this mirror against another run", { target: target.name, error: describeError(error) });
            return mirror();
        }
    }

    /** Run one target through the pipeline, persist its report, and feed the backoff tracker. */
    private async attempt(
        target: ResolvedTarget,
        options: TargetRunOptions,
    ): Promise<TargetRunReport> {
        // Disk-low damping: while the archive stayed low, the full evaluation
        // (lock, listing, dry-run estimate) re-runs at most every
        // DISK_LOW_RECHECK_MS instead of every scheduler tick. The synthetic
        // skip is never persisted and `force` bypasses the throttle.
        const lastLowCheck = this.diskLowCheckedAt.get(target.name);
        // Absolute, so a clock that is set back cannot stop the re-checks.
        if (
            options.force !== true &&
            lastLowCheck !== undefined &&
            Math.abs(this.deps.now().getTime() - lastLowCheck.at) < DISK_LOW_RECHECK_MS
        ) {
            return this.syntheticReport(target, "skipped", "disk-low", lastLowCheck.error);
        }

        // A local root costs nothing to look at. For one on the server, the
        // server and its key have to be in order first.
        const gates = [() => this.rootGate(target, options), () => this.remoteGate(target, options)];
        const [first, second] = target.dst.kind === "local" ? gates : gates.reverse();
        let report = (await this.sourceGate(target, options.signal)) ?? (await first()) ?? (await second());
        const macReceiver = target.dst.kind === "remote" && isRemoteMac(remoteIdentity(target.dst.remote), target.rsync.remoteRsyncBin);
        if (report === null && target.mode === "mirror") {
            const { bin, execFn } = await this.localRsync();
            const mirrorDeps: MirrorRunnerDeps = {
                log: this.log.with({ target: target.name }),
                now: this.deps.now,
                rsyncBin: bin,
                sshTokens: this.sshCommandFor(remoteOf(target)),
                macReceiver,
                env: this.childEnvFor(target),
                transfer: this.deps.transfer,
                estimate: this.deps.estimate,
                execFn,
                previousStats: async () =>
                    newestStats(await this.reportsOf(target), this.deps.now()),
                lastRunAt: async () => (await this.historyOf(target)).lastSuccessAt,
                startedOver: async () => isStartedOver(await this.reportsOf(target)),
                mirroredBefore: async () => lastWroteMirror(await this.reportsOf(target)),
                snapshotsThere: () => this.snapshotsUnder(target, options.signal),
                serverTop: async () => {
                    const { remote, path } = target.dst as Extract<Endpoint, { kind: "remote" }>;
                    const how = { sshBin: this.sshBin(), context: "unattended" as const, authSock: this.authSockFor(remote), log: this.log, timeoutMs: 20_000 };
                    return (await runRemote(remote, ["ls", "-A", "--", path], { ...how, signal: options.signal })).stdout.split("\n");
                },
                folder: () => this.folderOf(target, options.signal),
                knownFolders: async () => knownFolders(await this.reportsOf(target)),
                outdated: () => this.outdated(target, options.signal),
                saved: (saved) => this.noteProgress(target, saved),
            };
            const mirror = (): Promise<TargetRunReport> => runMirror(target, mirrorDeps, options);
            report = options.dryRun === true ? await mirror() : await this.aloneIn(target, mirror).catch((error: unknown) => this.keptOut(target, options, error));
        } else if (report === null) {
            const { bin, execFn } = await this.localRsync();
            const store = this.storeFor(target, "unattended", options.signal);
            const deps: TargetRunnerDeps = {
                store,
                log: this.log.with({ target: target.name }),
                now: this.deps.now,
                rsyncBin: bin,
                sshTokens: this.sshCommandFor(remoteOf(target)),
                macReceiver,
                env: this.childEnvFor(target),
                transfer: this.deps.transfer,
                estimate: this.deps.estimate,
                execFn,
                // A dry run says it for itself: the real one after it was refused without a word.
                diskLowTargets: options.dryRun === true ? new Set() : this.diskLowTargets,
                previousStats: async () =>
                    newestStats(await this.guardedBy(target), this.deps.now()),
                previousHistory: async (complete, seen) =>
                    markFor(complete, await this.guardedBy(target), { ...seen, ours: [...seen.ours, ...(await this.madeBy(target)).here] }, await this.awayFrom(target)),
                ours: (names) => this.oursAmong(target, names),
                byName: (names) => this.byNameAmong(target, names),
                sort: (names) => this.sortFor(target, store, names),
                removeEmpty: (name) => this.removeEmpty(target, store, name),
                lastSuccessAt: async () =>
                    (await this.historyOf(target)).lastSuccessAt,
                startedOver: async () => isStartedOver(await this.reportsOf(target)),
                saved: (saved) => this.noteProgress(target, saved),
                beingRestored: (snapshot) => this.restores.reading(target.name, snapshot),
                folder: () => this.folderOf(target, options.signal),
                knownFolders: async () => knownFolders(await this.reportsOf(target)),
                outdated: () => this.outdated(target, options.signal),
            };
            report = await runTarget(target, deps, options).catch((error: unknown) => this.keptOut(target, options, error));
        }

        // The lock cleared: the next block behind one is a new episode, and
        // gets its own report.
        this.lockHeldBy.delete(target.name);

        // Disk-low bookkeeping for the damping above.
        const isLow = report.status === "skipped" && report.reason === "disk-low";
        if (isLow && options.dryRun !== true) {
            this.diskLowCheckedAt.set(target.name, { at: this.deps.now().getTime(), error: report.error });
        } else if (!isLow) {
            this.unblocked(target);
        }

        // A repeat disk-low skip is not persisted: one report per episode keeps
        // the condition from erasing the 50-report history that backoff
        // rehydration and status() derive from. What is on disk decides: a cron
        // job is a new process each time, and after a `prune` by hand had held the
        // lock for a moment, `status` named that lock for as long as the disk was full.
        // One that began a new archive is news: without its word every run after it said that the archive is empty.
        const last = isLow ? await this.lastReport(target) : undefined;
        const repeatDiskLow = last?.reason === "disk-low" && (last.startedOver === true || report.startedOver !== true);
        if (options.dryRun !== true && !repeatDiskLow) {
            await this.persistReport(target, report);
        } else {
            // Whoever prints it says when the last backup was, on the second run too, and with --force, which asks nobody whether one is due.
            await this.loadBackoffState(target);
            this.stampLastSuccess(report);
        }
        return report;
    }

    /**
     * Run every due target once (or the named subset). `force` bypasses
     * due-ness, backoff, and bucket dedup. Naming a target bypasses backoff too,
     * and only with BOTH does a run do what the guards against an unmounted disk
     * refuse: empty a mirror, or start a new archive. One-shot runs are abortable:
     * `stop()` aborts the in-flight target (its report lands as "aborted",
     * the rsync child gets SIGTERM) and no further target starts - the same
     * graceful-shutdown contract the daemon loop has (spec section 6). A target
     * it did not get to and that is due has a `skipped` row, reason `aborted`.
     *
     * What goes wrong with a target is in its report, never thrown: a held
     * lock too, which is `skipped` with reason `lock-held`. It throws for an
     * unknown target name and when preflight refuses the setup.
     */
    async run(
        options: { targets?: string[]; force?: boolean; dryRun?: boolean; quietFailures?: boolean } = {},
    ): Promise<RunReport> {
        const startedAt = this.deps.now().toISOString();
        // `quietFailures`: the caller prints `<target>: FAILED - <reason>` off
        // the returned report, so the ERROR console lines for this pass would
        // be the same sentence a second time. Only the CONSOLE and only for
        // the duration - the log file still gets every line, and the scheduler
        // loop that `backupkit start` enters afterwards gets its errors back.
        const unmute = options.quietFailures === true ? this.log.mute(["error"]) : null;
        // Before the preflight: a stop() that landed in it was lost, and the
        // whole pass ran anyway.
        const controller = new AbortController();
        if (this.abortController === null) {
            this.abortController = controller;
        }
        try {
            // Disabled targets never run unless explicitly named.
            const targets = this.selectTargets(options.targets).filter((t) => t.enabled || options.targets !== undefined);
            await this.prepare(this.remotesOf(targets));
            const report = await this.runPass(startedAt, controller.signal, targets, options);
            for (const row of options.quietFailures === true ? report.targets : []) {
                if (row.status === "failed" || row.status === "skipped") {
                    this.saidAt.set(row.target, this.deps.now().getTime());
                }
            }
            return report;
        } finally {
            if (this.abortController === controller) {
                this.abortController = null;
            }
            unmute?.();
        }
    }

    /**
     * The run() pass over the selected targets, threaded with the abort signal.
     *
     * Nothing that goes wrong with ONE target reaches another, exactly as the
     * scheduler's tick has always contained it: a held lock becomes that target's
     * skipped report, anything else it throws a failed one, and the pass moves
     * on. Letting an error unwind the invocation meant every LATER target of a
     * one-shot `backupkit run` silently never ran - no report, no log line naming
     * it - so `status` showed them with their last successful snapshot,
     * `success`, 0 failures, for weeks. Rethrowing it at the END was no better:
     * it threw away the reports of the targets that had FAILED in the same pass,
     * and nothing on the terminal named them.
     */
    private async runPass(
        startedAt: string,
        signal: AbortSignal,
        targets: ResolvedTarget[],
        options: { targets?: string[]; force?: boolean; dryRun?: boolean },
    ): Promise<RunReport> {
        const reports: TargetRunReport[] = [];
        for (const target of targets) {
            // A stop() during the pass aborts the in-flight target and starts no
            // further one. Each gets a row unless its backup is there: without
            // one the pass ended on "every target is already backed up".
            if (signal.aborted) {
                await this.ensureBackoffState(target);
                if (options.force === true || isDue(target.schedule, this.backoff.fulfilledFor(target.name), this.deps.now())) {
                    reports.push(this.unrecorded(target, "skipped", "aborted", null));
                }
                continue;
            }
            if (options.force !== true) {
                await this.ensureBackoffState(target);
                // Somebody who names a target does not want to be told to wait.
                // The only way around it used to be `--force`, which every line
                // about a failure then advised - also after a guard had refused
                // to empty a mirror, and following it did just that.
                const until = options.targets === undefined ? this.backoff.untilFor(target.name) : null;
                const now = this.deps.now();
                if (until !== null && now.getTime() < until.getTime()) {
                    if (!isDue(target.schedule, this.backoff.fulfilledFor(target.name), now)) {
                        // An extra run by hand failed; this window has its backup.
                        continue;
                    }
                    // In the report, not only in the log: left out of it, a pass
                    // whose every target was waiting out a failure ended on
                    // "every target is already backed up".
                    const times = this.backoff.failuresFor(target.name);
                    const cause = this.backoff.lastErrorFor(target.name);
                    const waiting = this.syntheticReport(
                        target,
                        "skipped",
                        "backoff",
                        `failed ${times} time${times === 1 ? "" : "s"} in a row, next try ${formatUtc(until)}, or now with ` +
                            `\`backupkit run ${target.name}\`${cause === null ? "" : `; the last error: ${cause}`}`,
                    );
                    this.stampLastSuccess(waiting);
                    reports.push(waiting);
                    continue;
                }
                // A failed due check is a FAILED RUN, not a quiet skip, and it
                // must not unwind the pass - exactly the contract the scheduler
                // tick already keeps on this same sink. For a push target this
                // listing is an ssh round-trip, so every persistent condition
                // (archive host down, key revoked, jail script renamed) lands
                // here; letting it escape wrote NO report for this target OR ANY
                // LATER ONE, so `status` reported the last success forever with 0
                // failures and no backoff while nothing ran - the same silent
                // failure the `lock-held` catch below was already fixed for.
                let newest: Date | null;
                try {
                    newest = await this.lastFulfilledAt(target, signal, options.dryRun !== true);
                } catch (error) {
                    if (signal.aborted) {
                        reports.push(this.unrecorded(target, "aborted", "aborted", describeError(error)));
                        continue;
                    }
                    // A dry run on record as a failure made the next real run
                    // wait 15 minutes.
                    reports.push(
                        options.dryRun === true
                            ? this.unrecorded(target, "failed", "due-check-failed", describeError(error))
                            : await this.recordDueCheckFailure(target, error),
                    );
                    continue;
                }
                if (!isDue(target.schedule, newest, now)) {
                    this.unblocked(target);
                    continue;
                }
            }
            try {
                reports.push(
                    await this.runOne(target, {
                        force: options.force,
                        override: options.force === true && options.targets !== undefined,
                        dryRun: options.dryRun,
                        signal,
                    }),
                );
            } catch (error) {
                const message = describeError(error);
                if (signal.aborted) {
                    reports.push(
                        options.dryRun === true
                            ? this.unrecorded(target, "aborted", "aborted", message)
                            : await this.recordOutcome(target, "aborted", "aborted", message),
                    );
                    continue;
                }
                const locked = isBackupkitError(error) && error.code === "lock-held";
                this.log.failure(
                    locked ? "warn" : "error",
                    locked ? "skipped, the archive is locked" : "backup FAILED before it could start",
                    { target: target.name, error: message },
                );
                if (!locked && options.dryRun !== true) {
                    reports.push(await this.recordOutcome(target, "failed", "run-threw", message));
                    continue;
                }
                // `runOne` has already persisted a locked target's report.
                await this.ensureBackoffState(target);
                const row = locked
                    ? this.syntheticReport(target, "skipped", "lock-held", message)
                    : this.syntheticReport(target, "failed", "run-threw", message);
                this.stampLastSuccess(row);
                reports.push(row);
            }
        }
        return { startedAt, finishedAt: this.deps.now().toISOString(), targets: reports };
    }

    /**
     * Foreground scheduler loop; resolves after `stop()` completes. A `stop()`
     * that arrives BEFORE the loop exists (during preflight or backoff
     * rehydration - both do real I/O, and the daemon wires its signal handlers
     * before either) still counts: it would otherwise be a no-op that leaves the
     * process ignoring SIGTERM and then starting backups anyway.
     */
    async start(): Promise<void> {
        if (this.startPromise !== null) {
            return this.startPromise;
        }
        await this.preflight();
        this.abortController = new AbortController();
        const signal = this.abortController.signal;
        if (this.stopRequested) {
            this.abortController.abort();
        }
        // All at once: a share that is gone can hold the archives of many targets,
        // and each look at one of them takes seconds.
        await Promise.all(this.config.targets.map((target) => this.ensureBackoffState(target, signal)));
        if (this.stopRequested) {
            // Consumed here so a later start() is unaffected - the request
            // applies to the one startup it interrupted, nothing more.
            this.stopRequested = false;
            this.abortController = null;
            this.log.info("stopped before the scheduler started");
            return;
        }
        let looking: Promise<void> | null = null;
        /** Look at the config files, unless the last look is still waiting for a disk. */
        const look = (): void => {
            looking ??= this.lookAtConfig(signal).finally(() => (looking = null));
        };
        look();
        const watch = setInterval(look, this.deps.tickMs ?? 30_000);
        this.scheduler = new Scheduler({
            targets: this.config.targets.filter((t) => t.enabled),
            log: this.log,
            now: this.deps.now,
            tickMs: this.deps.tickMs,
            backoff: this.backoff,
            lastFulfilledAt: (target) => this.lastFulfilledAt(target, signal),
            runTarget: (target) => this.runOne(target, { signal }),
            reachable: (target) => this.reachTarget(target),
            notDue: (target) => this.unblocked(target),
            // Not while the history cannot be written: the failures since then
            // are in memory only (see `persistReport`).
            refresh: async (target) => {
                if (!this.unsaved.has(target.name)) {
                    await this.loadBackoffState(target);
                }
                return aheadOf(await this.reportsOf(target).catch(() => []), this.deps.now()).length;
            },
            repaired: async (target) => {
                const remote = remoteOf(target);
                const error = this.backoff.lastErrorFor(target.name);
                // Not `authSockFor`, which can throw: nothing connects here, and only an alias is looked at.
                return remote !== null && error !== null && isKeyBack(remote, error, { sshBin: this.sshBin(), authSock: this.deps.env.SSH_AUTH_SOCK ?? null });
            },
            startedOver: async (target) => isStartedOver(await this.reportsOf(target).catch(() => [])),
            saidAt: this.saidAt,
            recordOutcome: async (target, status, reason, error) => {
                await this.recordOutcome(target, status, reason, error);
            },
        });
        this.startPromise = this.scheduler.start().finally(() => {
            clearInterval(watch);
            this.scheduler = null;
            this.startPromise = null;
            this.abortController = null;
            this.stopRequested = false;
        });
        return this.startPromise;
    }

    /**
     * Graceful stop: end the tick loop, abort the in-flight transfer - of the
     * daemon loop OR of a one-shot `run()` pass (its aborted report is written
     * by the pipeline; lock release is structural via `withLock`), and resolve
     * once the loop has exited. Second-signal semantics belong to the CLI.
     */
    async stop(): Promise<void> {
        this.stopRequested = true;
        const pending = this.startPromise;
        this.scheduler?.stop();
        this.abortController?.abort();
        this.restoring.forEach((controller) => controller.abort());
        if (pending !== null) {
            await pending.catch(() => undefined);
        }
    }

    /**
     * One row per target: last snapshot, next due, last result, consecutive failures, lock state. Read-only, always instant.
     * A target whose run history cannot be read is an error. With `onError` it only has no row, and the others do.
     */
    async status(options: { targets?: string[]; onError?: (error: unknown) => void } = {}): Promise<TargetStatus[]> {
        const { onError } = options;
        // All at once, for the same reason as in `start`.
        const rows = this.selectTargets(options.targets).map(async (target): Promise<TargetStatus> => {
            // Once this process has looked at the config it is `start`, which says when the next backup is.
            const derived = await this.historyOf(target, undefined, this.configVersions !== null);
            const now = this.deps.now();
            const until = this.backoff.triesNow(target.name) ? null : backoffUntil(derived.consecutiveFailures, derived.lastFailedAt, now);
            // Deliberately NOT `lastFulfilledAt`: `status` is documented as
            // read-only and always instant, and that method lists the archive
            // (an ssh round-trip for a push target). Reports are what it reads,
            // so a snapshot another writer added shows up here only after this
            // host's next run - the same trade this row has always made.
            const last = derived.lastSuccessAt;
            const fulfilled = fulfilledAt(derived);
            const newest = last ?? derived.unclaimed ?? null;
            // Named after the last backup rather than taken from the last report
            // that created one: another host may have made it, or a run that lost
            // the reply to its last command. A snapshot's name IS its start time.
            const lastSnapshot = target.mode === "mirror" || newest === null ? null : formatSnapshotName(newest);
            // ponytail: lockHeld is knowable instantly only for local stores; a
            // remote lock probe would be an ssh round-trip, so push targets
            // report false here (the run/prune verbs still see the real lock).
            // That of a mirror is in the state directory, wherever it goes to.
            let lockHeld = false;
            const lockRoot = target.mode === "mirror" ? await this.mirrorLock(target, ANSWER_MS) : target.dst.kind === "local" ? target.dst.path : null;
            // On a dead network share the look never came back, and `start` shows this table first.
            if (lockRoot !== null && (await answers(lockRoot))) {
                lockHeld = await lstat(join(lockRoot, ".backupkit.lock")).then(
                    () => true,
                    () => false,
                );
            }
            return {
                target: target.name,
                lastSnapshot,
                nextDueAt: target.enabled ? nextDueAt(target.schedule, fulfilled, until, now).toISOString() : null,
                due: target.enabled && isDue(target.schedule, fulfilled, now),
                overdue: target.enabled && isOverdue(target.schedule, fulfilled, now),
                lastResult: derived.lastResult,
                lastSuccessAt: last === null ? null : last.toISOString(),
                consecutiveFailures: derived.consecutiveFailures,
                lockHeld,
                lastError: derived.lastError,
                lastErrorAt: derived.lastErrorAt === null ? null : derived.lastErrorAt.toISOString(),
                lastWarning: derived.lastWarning,
            };
        });
        const found = await Promise.all(onError === undefined ? rows : rows.map((row) => row.catch((error) => void onError(error))));
        return found.filter((row) => row !== undefined);
    }

    /**
     * List complete snapshots, oldest first, per target in config order.
     *
     * Preflights first: for a push target `listComplete()` is an ssh round-trip,
     * and invariant 8 puts the permission gate before ANY network I/O. Without
     * it this verb and `prune` were the two siblings that would happily open ssh
     * with a world-readable private key and report success, so the operator's
     * evidence that the archive is healthy came from precisely the paths that
     * skipped the check.
     */
    async listSnapshots(options: { targets?: string[] } = {}): Promise<SnapshotInfo[]> {
        // A mirror has no snapshots - it has one live copy at its
        // destination - so it contributes no rows.
        const targets = this.selectTargets(options.targets).filter((target) => target.mode !== "mirror");
        await this.prepareArchives(targets);
        const infos: SnapshotInfo[] = [];
        for (const target of targets) {
            await this.checkRoot(target);
            const store = this.storeFor(target, "unattended");
            const names = await store.listComplete();
            // A look into every snapshot takes no time on a disk, and a command each on a server.
            if (target.dst.kind === "local") {
                await this.sortFor(target, store, names);
            }
            const caveats = await this.caveatsFor(target, names);
            for (const name of names) {
                const createdAt = parseSnapshotName(name);
                if (createdAt !== null) {
                    infos.push({ target: target.name, name, createdAt, caveat: caveats.get(name) ?? null });
                }
            }
        }
        return infos;
    }

    /** What is wrong with each of `names`, a target's snapshots, as far as its run reports still know, or somebody has looked. */
    private async caveatsFor(target: ResolvedTarget, names: readonly string[]): Promise<Map<string, string>> {
        const caveats = new Map<string, string>();
        // The snapshots are what was asked for: another user's run history must
        // not stand between them and a restore.
        const reports = await this.reportsOf(target, true).catch((error: unknown) => {
            this.log.warn("cannot tell which snapshots are incomplete", { target: target.name, error: describeError(error) });
            return [];
        });
        // Those of a source that has shrunk, also when their own reports are gone: `restore latest` put back
        // a fifth of the files without a word, two weeks after the first of them.
        const open = openCollapse(await this.guardedBy(target).catch(() => []));
        for (const name of open?.since === undefined ? [] : names.filter((name) => name >= (open.since as string))) {
            caveats.set(name, `possibly NOT complete - it has far fewer files than an earlier one, which had ${open?.previousFiles}`);
        }
        // Whatever its report is read as by now, a snapshot that is there was saved.
        for (const report of reports) {
            const caveat = snapshotCaveat(report);
            if (report.snapshot !== null && caveat !== null) {
                caveats.set(report.snapshot, caveat);
            }
        }
        for (const [name, kind] of this.kindsOf(target)) {
            if (kind !== "files") {
                caveats.set(name, KIND_CAVEAT[kind]);
            }
        }
        return caveats;
    }

    /**
     * Clear a leaked destination lock, per target in config order.
     *
     * The escape hatch for the one lock state nothing else can resolve: a
     * remote lock has no pid to probe, so a holder on another machine killed
     * before its release blocks the target until the 24 h TTL. Before this verb
     * the only cure was an ssh session and an `rm -rf` typed by hand against a
     * live archive root.
     *
     * A LIVE lock is reported and left alone unless `force`: "held" means a
     * pipeline may be writing into that root right now, and two pipelines over
     * one root is the exact thing the lock prevents. One target's failure never
     * stops the rest - it is reported as `failed` and the loop continues, the
     * same shape `prune` uses.
     *
     * Preflights first: clearing a push target's lock is an ssh round-trip, and
     * invariant 8 puts the permission gate before ANY network I/O.
     */
    async unlock(options: { targets?: string[]; force?: boolean } = {}): Promise<TargetUnlockReport[]> {
        const targets = this.selectTargets(options.targets);
        await this.prepareArchives(targets.filter((target) => target.mode !== "mirror"));
        const rows: TargetUnlockReport[] = [];
        for (const target of targets) {
            try {
                if (target.mode !== "mirror") {
                    await this.checkRoot(target);
                }
                const store = target.mode === "mirror" ? await this.mirrorLocks(target) : this.storeFor(target, "unattended");
                const outcome = await store.unlock(options.force === true);
                rows.push({
                    target: target.name,
                    status: outcome.status,
                    detail: outcome.status === "none" ? "" : outcome.detail,
                });
                if (outcome.status === "removed") {
                    // Whoever asked for it says so.
                    this.log.debug("lock cleared by hand", { target: target.name, detail: outcome.detail });
                }
            } catch (error) {
                const message = describeError(error);
                this.log.error("could not remove the lock", { target: target.name, error: message });
                rows.push({ target: target.name, status: "failed", detail: message });
            }
        }
        return rows;
    }

    /**
     * Copy one snapshot (`"latest"` accepted) to a non-existent output path;
     * optional checksum verify pass. With `dryRun`, every check still runs
     * (snapshot exists, output is fresh and outside every archive root, remote
     * rsync is new enough) but rsync is passed `--dry-run`, so nothing is
     * written and the report carries the projected file count and byte size
     * instead. `verify` has nothing to verify then, so the combination is
     * refused rather than silently ignored. `stop()` ends it, and the error says
     * what is left.
     */
    async restore(options: RestoreOptions): Promise<RestoreReport> {
        const controller = new AbortController();
        this.restoring.add(controller);
        let left = "nothing was copied";
        try {
            return await this.restoreUntil(options, controller.signal, (text) => {
                left = text;
            });
        } catch (error) {
            throw controller.signal.aborted ? new RestoreError(`stopped before the restore was done - ${left}`) : error;
        } finally {
            this.restoring.delete(controller);
        }
    }

    /** The work of `restore`, which `signal` ends. `leaves` is told what there will be when that happens, each time it changes. */
    private async restoreUntil(options: RestoreOptions, signal: AbortSignal, leaves: (text: string) => void): Promise<RestoreReport> {
        const dryRun = options.dryRun === true;
        if (dryRun && options.verify === true) {
            throw new RestoreError("a dry run writes nothing, so there is nothing to verify - drop one of dryRun/verify");
        }
        const target = this.config.targets.find((t) => t.name === options.target);
        if (target === undefined) {
            throw new ConfigError(
                `unknown target "${sanitize(options.target)}" (configured: ${this.config.targets.map((t) => t.name).join(", ")})`,
            );
        }
        if (target.mode === "mirror") {
            throw new RestoreError(
                `target ${target.name} is a mirror, so it has no point in time to restore from - it holds one ` +
                    `live copy and no history. Fix: copy from ${sanitize(target.destination)} directly.`,
            );
        }
        await this.prepareArchives([target]);
        await this.checkRoot(target, signal);
        const store = this.storeFor(target, "unattended", signal);
        // Invariant 11: restore's rsync talks to the remote as SENDER - the
        // server-to-client-write direction the >= 3.2.5 floor exists for. Every
        // scheduled transfer gates on this probe; restore used to be the one
        // sibling entrypoint that skipped it.
        if (target.dst.kind === "remote") {
            try {
                await this.remoteRsyncFor(target, target.dst.remote, signal);
            } catch (error) {
                throw new RestoreError(
                    `remote rsync check failed for ${target.dst.remote.name} - refusing to restore: ${sanitize(
                        describeError(error),
                    )}`,
                );
            }
        }
        const complete = await store.listComplete();
        // A name dated in the future is not the latest backup: anything that
        // can write in the archive can plant one, and an empty one "restored"
        // successfully with 0 files.
        /** The newest snapshot worth restoring, or null when there is none at all. */
        const latest = async (): Promise<string | null> =>
            (await this.newestIn(target, store, splitFutureSnapshots(complete, this.deps.now()).genuine)) ??
            (await this.newestIn(target, store, complete)) ??
            newestUndeletable(complete, this.deps.now());
        // The shell completes a folder with a slash behind it.
        const snapshot = options.snapshot === "latest" ? await latest() : options.snapshot.replace(/\/$/, "");
        if (snapshot === null || !complete.includes(snapshot)) {
            const newest = snapshot === null ? null : await latest();
            const last = complete.length > 0 ? null : (await this.historyOf(target)).lastSuccessAt;
            throw new RestoreError(
                `no complete snapshot ${options.snapshot === "latest" ? "" : `"${sanitize(options.snapshot)}" `}for target ${target.name}` +
                    (last !== null
                        ? ` - the archive is EMPTY, but this target was last backed up ${formatUtc(last)}: is its disk mounted?`
                        : newest === null ? " (no snapshots exist yet)" : ` - newest complete is ${newest}, and \`backupkit list ${target.name}\` shows all of them`),
            );
        }

        const kinds = this.kindsOf(target);
        const passed = complete.filter((name) => name > snapshot && (kinds.get(name) ?? "files") !== "files");
        if (options.snapshot === "latest" && passed.length > 0) {
            this.log.warn(
                `there is a newer snapshot than ${snapshot}, but the source was missing or empty when it was saved, so it is no backup: ` +
                    `${passed.slice(-3).join(", ")}${passed.length > 3 ? ` and ${passed.length - 3} more` : ""}`,
                { target: target.name },
            );
        }
        const caveat = (await this.caveatsFor(target, [snapshot])).get(snapshot);
        if (caveat !== undefined) {
            this.log.warn(`snapshot ${snapshot} is ${caveat}`, { target: target.name });
        }

        // Output safety: must not exist; its realpath'd parent must not resolve inside any archive root.
        const output = resolve(options.output);
        const exists = await lstat(output).then(
            () => true,
            () => false,
        );
        if (exists) {
            throw outputExists(output);
        }
        let realParent: string;
        try {
            realParent = await realpath(dirname(output));
        } catch {
            throw new RestoreError(`output parent directory ${dirname(output)} does not exist`);
        }
        const outputPlace = await placeOf(realParent);
        for (const root of new Set(this.config.targets.filter((t) => t.dst.kind === "local").map((t) => t.dst.path))) {
            // A root that does not exist yet (a configured target that has never
            // run) still has to be honored: skipping it on a failed realpath let
            // `restore web --output /srv/B/out` write straight into target B's
            // archive root. Every ResolvedConfig path is already normalized, so
            // the literal prefix comparison is the correct fallback.
            const there = await answers(root);
            const realRoot = there ? await realpath(root).catch(() => resolve(root)) : resolve(root);
            // By place as well: a disk that does not tell upper from lower case
            // takes the root under either name, and keeps the one that was typed.
            if (realParent === realRoot || realParent.startsWith(realRoot + sep) || holds(there ? await placeOf(root) : null, outputPlace)) {
                throw new RestoreError(`output ${output} resolves inside the archive root ${root} - choose a path outside every archive`);
            }
        }

        const copyOut = () =>
            target.dst.kind === "local"
                ? withoutSidecars(join(target.dst.path, snapshot), (skip) => this.copyOut(target, snapshot, output, options, skip, signal, leaves))
                : this.copyOut(target, snapshot, output, options, [], signal, leaves);
        if (dryRun) {
            return copyOut();
        }
        const report = await this.restores.during(target.name, snapshot, this.log, copyOut);
        // The run that saved it may be too long ago to have a caveat on record.
        if (caveat === undefined && (await readdir(output).catch(() => null))?.length === 0) {
            this.log.warn(`there are no files in snapshot ${snapshot}, so ${output} is EMPTY`, { target: target.name });
        }
        return report;
    }

    /** The second half of `restore`, once everything it was asked has been found in order: copy `snapshot` to `output`, and check it. */
    private async copyOut(
        target: ResolvedTarget,
        snapshot: string,
        output: string,
        options: { verify?: boolean; dryRun?: boolean },
        /** The rsync options of `withoutSidecars`. */
        skip: string[],
        signal: AbortSignal,
        leaves: (text: string) => void,
    ): Promise<RestoreReport> {
        const dryRun = options.dryRun === true;
        // The snapshot endpoint on the destination side.
        const snapEndpoint: Endpoint =
            target.dst.kind === "local"
                ? { kind: "local", path: join(target.dst.path, snapshot) }
                : { kind: "remote", remote: target.dst.remote, path: posix.join(target.dst.path, snapshot) };
        const sshTokens = this.sshCommandFor(target.dst.kind === "remote" ? target.dst.remote : null);
        const env =
            target.dst.kind === "remote" && this.authSockFor(target.dst.remote) !== null
                ? { ...minimalEnv(), SSH_AUTH_SOCK: this.authSockFor(target.dst.remote) as string }
                : undefined;
        const remoteArgs = sshTokens.length === 0 ? [] : ["-e", sshTokens.join(" ")];
        const src = rsyncOperand(snapEndpoint, target.jail) + "/";

        // Restore writes with the SAME hardening ingest applies (invariant 12).
        // `-a` implies -p and -D, so without these a snapshot holding a
        // setuid-root binary or a /dev/mem node - which a compromised push
        // source CAN place in its own archive, since the client's --chmod never
        // reaches the server argv - would be faithfully recreated by a root
        // `backupkit restore`. The output is deliberately forced outside every
        // archive root, so the nosuid/nodev mount that covers the archive cannot
        // cover it either. `preserveDevices` is honored exactly as on ingest.
        const hardening = ["--numeric-ids", NO_SETUID];
        if (!target.rsync.preserveDevices) {
            hardening.push("--no-devices", "--no-specials");
        }
        // A backupkit that is not root records in an attribute what it may not
        // set in the archive itself (--fake-super on ingest): owners, modes such
        // as 0400, and on Linux even symlinks, which are stored as text files.
        // Read the archive with the same option, or the restore silently hands
        // back the stand-ins. The -M half switches it off again for the output
        // side, which has to get the real thing. An archive written by root has
        // no such attributes and reads as it is.
        const recorded =
            target.dst.kind === "local" ? ["--fake-super", process.getuid?.() === 0 ? "-M--super" : "-M--no-super", ...skip] : [];
        if (target.rsync.xattrs) {
            recorded.push("--xattrs");
        }
        const { bin, execFn } = await this.localRsync();
        // The copy: never --delete, symlinks copied as symlinks, awaited and exit-checked.
        const preview = [dryRun ? "--dry-run" : "--partial", "--info=stats2"];
        /** The error for a copy that did not work out. A folder that is still empty goes again, so a second try needs nothing. */
        const failure = async (text: string): Promise<RestoreError> => {
            const nothing = dryRun || (await rmdir(output).then(() => true, () => false));
            if (nothing) {
                leaves("nothing was copied");
            }
            return new RestoreError(nothing ? text : `${text} - whatever was copied is in ${output}; delete that before you try again`);
        };
        if (!dryRun) {
            // Made here and not by rsync, because only one can make it: the look at
            // it above was some ssh round-trips ago, and two restores that both
            // found it free mixed two snapshots in it, and both said "Restored".
            await mkdir(output, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
                throw error.code === "EEXIST" ? outputExists(output) : new RestoreError(`cannot make the output folder: ${describeError(error)}`);
            });
            leaves(`${output} is NOT complete, so delete it before you try again`);
        }
        // On a disk without hard links (exFAT, most network shares) every name is a file of its own, or all but one were missing.
        const links = !dryRun && (await lacksHardLinks(output)) ? [] : ["-H"];
        /** Whether a pass got everything over; what only concerns macOS's own `._name` files does not count. */
        const whole = (result: ExecResult): boolean =>
            result.exitCode === 0 || (result.exitCode === 23 && !result.truncated && isRestored(result.stderr));
        /** One rsync, tried again when only its link has dropped. */
        const overLink = (label: string, args: string[]): Promise<ExecResult> => withTransientRetry(
            async () => {
                const result = await execFn(bin, args, { env, signal, maxCapturedChars: TRANSFER_CAPTURE_CHARS, fewOf: ofEveryRestoredFile });
                // Only a dropped link is thrown here, and so retried: it goes on
                // where it stopped, where a second `restore` has to start over.
                const cls = classifyExit(result.exitCode, sshStderrTail(result.stderr), result.stderr);
                if (cls.retriable) {
                    throw new TransferError(cls.message, { exitCode: result.exitCode, retriable: true, stderrTail: "" });
                }
                return result;
            },
            transferRetryPolicy(target.retry.attempts),
            this.log,
            label,
            signal,
        );
        // Without `--no-inc-recursive` it can hang on a retry; see `buildArgs`.
        const pass = () => overLink("restore", ["-a", "--sparse", ...links, "--no-inc-recursive", ...hardening, ...recorded, ...preview, ...remoteArgs, src, output]).catch(
            async (error: unknown) => {
                throw await failure(`restore ${dryRun ? "dry run" : "copy"} failed: ${describeError(error)}`);
            },
        );
        let copy = await pass();
        // With --xattrs and without root, a read-only directory gets its mode
        // before its files, which then cannot be written. A pass that leaves every
        // directory open to its owner gets them in, and one more gives the modes.
        if (copy.exitCode === 23 && !whole(copy) && !dryRun) {
            const chmod = hardening.indexOf(NO_SETUID);
            hardening[chmod] = `${NO_SETUID},Du+rwx`;
            await pass();
            hardening[chmod] = NO_SETUID;
            copy = await pass();
        }
        // On a disk that keeps attributes in `._name` files, macOS lets nobody
        // read those of a `._name` that came with the source, and rsync leaves
        // out what it cannot read them of. Without them it copies the file, and
        // takes nothing from the others.
        if (copy.exitCode === 23 && whole(copy) && copy.stderr.split("\n").some(isSidecar) && !dryRun && target.rsync.xattrs) {
            recorded.splice(recorded.indexOf("--xattrs"), 1);
            copy = await pass();
        }
        if (!whole(copy)) {
            throw await failure(
                `restore ${dryRun ? "dry run" : "copy"} failed (rsync exit ${copy.exitCode ?? "signal"}): ${sanitize(copy.stderr).slice(-500)}`,
            );
        }
        const refused = refusedByDisk(copy.stderr);
        if (refused !== null) {
            this.log.warn(`every file was restored to ${output}, but not with all of their owners, permissions, times or attributes: ${sanitize(refused)}`, {
                target: target.name,
            });
        }
        // Of a device that this account may not make, rsync says so on stdout, and exits 0.
        const pipes = [...uncopiedPaths(copy.stderr, "", output).pipes, ...(target.rsync.preserveDevices ? nonRegularPaths(copy.stdout) : [])];
        if (pipes.length > 0) {
            this.log.warn(
                `every file was restored to ${output}, but ${pipes.length} ${pipes.length === 1 ? "socket, pipe or device" : "sockets, pipes or devices"} could not be made there: ` +
                    `${pipes.slice(0, 5).map((path) => sanitize(readableName(path))).join(", ")}${pipes.length > 5 ? ", ..." : ""}`,
                { target: target.name },
            );
        }
        const stats = parseStats2(copy.stdout);
        if (dryRun) {
            return {
                target: target.name,
                snapshot,
                output,
                verified: false,
                plan: stats === null ? null : { files: stats.filesTransferred, bytes: stats.totalTransferredSize },
            };
        }

        // The disk restored TO can merge names just like the one of a backup.
        const merged = stats === null ? 0 : await mergedNames(output, stats.entries);
        if (merged > 0) {
            throw new RestoreError(
                `${merged} name${merged === 1 ? "" : "s"} of snapshot ${snapshot} could not be restored: ${MERGED_NAMES}, and the snapshot has ` +
                    `such names. Everything else is in ${output}. To get all of them, restore to a disk that keeps them apart: a case-sensitive ` +
                    "one, or for accents one that is not formatted by macOS",
            );
        }

        // Opt-in verify: checksum dry-run; any content-change itemize line fails.
        let verified = false;
        if (options.verify === true) {
            leaves(`everything is in ${output}, but it was not checked`);
            const unchecked = `Everything is in ${output}, but it was not checked`;
            // What could not be made was said above, and is no difference as well.
            const notMade = pipes.length > 0 ? ["--no-devices", "--no-specials"] : [];
            // Its link can drop as well: that was a "difference", in a good copy that the docs then said to delete.
            const verify = await overLink("restore verify", [
                "-a", "--checksum", "--dry-run", "--itemize-changes", ...hardening, ...notMade, ...recorded, ...onlyContent(target.rsync.xattrs), ...remoteArgs, src, output,
            ]).catch((error: unknown) => {
                throw new RestoreError(`restore verify did not finish: ${describeError(error)}. ${unchecked}`);
            });
            const changed: string[] = [];
            const closed: string[] = [];
            for (const line of verify.stdout.split("\n").filter((entry) => /^[<>ch*]/.test(entry))) {
                // Mode 0000: a file its own owner may not read back looks
                // different to rsync, which could not open it either.
                const path = changedPath(line);
                if (path !== null && (await isUnreadable(output, path))) {
                    closed.push(sanitize(readableName(path)));
                } else {
                    changed.push(line.trim());
                }
            }
            if (closed.length > 0) {
                this.log.warn(
                    `${closed.length} restored file${closed.length === 1 ? "" : "s"} could not be checked, because you may not read ` +
                        `${closed.length === 1 ? "it" : "them"}: ${closed.slice(0, 5).join(", ")}${closed.length > 5 ? ", ..." : ""}`,
                );
            }
            if (verify.truncated) {
                throw new RestoreError(`restore verify did not finish: rsync printed more than backupkit can read. ${unchecked}`);
            }
            const finished = whole(verify) || verify.exitCode === 24 || (closed.length > 0 && onlyClosed(verify.stderr));
            if (changed.length > 0) {
                throw new RestoreError(`restore verify found differences (exit ${verify.exitCode ?? "signal"}): ${changed.slice(0, 20).map(sanitize).join(", ")}`);
            }
            if (!finished) {
                throw new RestoreError(
                    `restore verify did not finish (rsync exit ${verify.exitCode ?? "signal"}): ${sanitize(verify.stderr).trim().slice(-500) || "it did not say why"}. ${unchecked}`,
                );
            }
            verified = true;
        }
        await this.warnUnknownOwner(target, output);
        return { target: target.name, snapshot, output, verified, plan: null };
    }

    /**
     * Say so when root has restored files that now belong to nobody (user 99). A Mac shows every file on an external
     * disk as one of the user who looks, and to root as one of that user. Backupkit records only an owner that is not
     * the user it runs as, so of an archive made without root nothing says that the files were theirs.
     */
    private async warnUnknownOwner(target: ResolvedTarget, output: string): Promise<void> {
        if (process.platform !== "darwin" || process.getuid?.() !== 0 || target.dst.kind !== "local") {
            return;
        }
        const paths = [output, ...(await readdir(output).catch((): string[] => [])).map((name) => join(output, name))];
        const owners = await Promise.all(paths.map((path) => lstat(path).then(({ uid }) => uid, () => null)));
        if (owners.includes(99)) {
            this.log.warn(
                `files in ${output} have no known owner (user 99): the disk of the archive ignores owners, and the backups were made without sudo. ` +
                    "Restore without sudo, as the user who made them, to get files that belong to that user",
                { target: target.name },
            );
        }
    }

    /**
     * Apply retention now (or plan only with `dryRun`). This is also the
     * operator's override for the pipeline's content-collapse tripwire: a run
     * that tripped it promotes but prunes nothing, and `prune` is what clears
     * the backlog once a human has confirmed the shrink is real.
     */
    async prune(options: { targets?: string[]; dryRun?: boolean; force?: boolean } = {}): Promise<PruneReport> {
        // Before any ssh: this verb DELETES, so invariant 8's "fail closed on
        // permissive modes before any network I/O" matters here more than
        // anywhere. See listSnapshots for the sibling-path history.
        // A mirror has no snapshots to plan over and nothing to prune.
        const targets = this.selectTargets(options.targets).filter((target) => target.mode !== "mirror");
        await this.prepareArchives(targets);
        const reports: TargetPruneReport[] = [];
        for (const target of targets) {
            try {
                await this.checkRoot(target);
                reports.push(await this.pruneTarget(target, options));
            } catch (error) {
                // A held lock, or a disk or a server that is away, is that target's problem:
                // it used to end the command, and the targets after it were never
                // pruned. With one target there is nobody else to go on to, and
                // the caller gets the error itself (exit 3 for a held lock).
                if (targets.length === 1) {
                    throw error;
                }
                const plan = { keep: [], prune: [] };
                reports.push({ target: target.name, plan, executed: false, errors: [describeError(error)] });
            }
        }
        return { targets: reports };
    }

    /** `prune()` for one snapshot target; throws when its archive cannot be listed or locked. */
    private async pruneTarget(
        target: ResolvedTarget,
        options: { dryRun?: boolean; force?: boolean },
    ): Promise<TargetPruneReport> {
        const store = this.storeFor(target, "unattended");
        const errors: string[] = [];
        /** Why this listing may not be pruned; empty when it may be. The reports are read as late as the listing: a run may just have ended. */
        const refusals = async (complete: string[], contents: ArchiveContents): Promise<string[]> => {
            const stuck = this.onlyFuture(target, complete, contents);
            if (stuck !== null || options.force === true) {
                return stuck === null ? [] : [stuck];
            }
            const { mark, collapse } = await this.guardsOf(target, complete);
            return this.pruneRefusals(target, complete, contents, mark, collapse, await this.reportsOf(target, true));
        };

        /** Those that nobody knows the maker of (`leftAlone`). They are accepted with `--force`, like everything else. */
        const unknown = async (complete: string[]): Promise<string[]> => {
            if (options.force === true) {
                return [];
            }
            const { here, elsewhere } = await this.madeBy(target);
            const moved = await this.movedFrom(target);
            // An archive that was moved here is judged as it was there: it is not another disk in the same place.
            return moved.length > 0
                ? leftAlone(complete, moved, new Set([...here, ...elsewhere]), () => false)
                : leftAlone(complete, await this.reportsOf(target), here, await this.awayFrom(target));
        };

        // --dry-run is READ-ONLY, so it takes no lock: it writes nothing
        // either way, and a listing that goes stale under it can only make
        // the PREVIEW stale, never the archive wrong. (Same trade the run
        // pipeline's dry run makes, and for the same reason - locking an
        // advisory estimate made it fail against a real run in flight.)
        if (options.dryRun === true) {
            const complete = await store.listComplete();
            const contents = await this.sortFor(target, store, complete);
            // A refusal must still SHOW the plan: --dry-run is the review
            // step the refusal message sends the operator to, and a
            // refusal that also refuses to explain itself is a dead end.
            errors.push(...(await refusals(complete, contents)));
            const plan = planPruning(complete, contents, target.retention, this.deps.now(), await unknown(complete));
            return { target: target.name, plan, executed: false, errors };
        }

        // The DESTRUCTIVE path takes ONE listing, inside the lock, and both
        // the insertion guard and the plan run over THAT array.
        //
        // Listing twice - once to count, once to plan - reopened the exact
        // window the guard exists to close (invariant 41: the listing counted
        // and the listing retention plans over must be the SAME listing).
        // Between the two sat `ensureRoot` and the lock-acquire mkdir, two
        // ssh round-trips on a push target, and names planted in that gap
        // were never counted but were still planned over. Retention selects
        // purely on names and the future-dated split cannot see a PAST-dated
        // plant, so the plants take the keep slots and the genuine snapshots
        // go into the prune list - which this path then deletes. The run
        // pipeline has always pinned one listing; prune, the more dangerous
        // verb, did not. Sibling paths drifting apart is this codebase's most
        // repeated bug shape.
        const plan = await store.withLock(async () => {
            const complete = await store.listComplete();
            const contents = await this.sortFor(target, store, complete);
            errors.push(...(await refusals(complete, contents)));
            if (errors.length > 0) {
                return { keep: [], prune: [] };
            }
            const others = await unknown(complete);
            if (others.length > 0) {
                const one = others.length === 1;
                this.log.info(
                    `left ${others.length} snapshot${one ? "" : "s"} alone that no run of this target is known to have made - ` +
                        `\`backupkit prune ${target.name} --force\` accepts ${one ? "it" : "them"}`,
                    { target: target.name, newest: sanitize(others.at(-1) as string) },
                );
            }
            const inner = planPruning(complete, contents, target.retention, this.deps.now(), others);
            // There is no "would remove all snapshots" check here: the floor
            // is planRetention always claiming a "newest" plus the store's own
            // newest-complete guard (`newestUndeletable`), which no plan can
            // talk past. A `keep.length === 0` test was unreachable code.
            const kept = new Set<string>();
            for (const name of [...inner.prune].reverse()) {
                try {
                    const restore = await this.restores.reading(target.name, name);
                    if (restore !== null) {
                        this.log.info(`not pruning ${sanitize(name)} yet - ${restore}`, { target: target.name });
                        kept.add(name);
                        continue;
                    }
                    await deletePlanned(name, contents, {
                        remove: (old) => store.remove(old),
                        removeEmpty: (empty) => this.removeEmpty(target, store, empty),
                    });
                    if (splitFutureSnapshots([name], this.deps.now()).future.length > 0) {
                        await this.correctHistory(target, (reports) => forgetReport(this.config.stateDir, reports, name));
                    }
                    this.log.info(`pruned snapshot ${sanitize(name)}`, { target: target.name, snapshot: name });
                } catch (error) {
                    errors.push(`${name}: ${describeError(error)}`);
                    kept.add(name);
                }
            }
            // The insertion guard counts from here on.
            if (options.force === true || inner.prune.length > 0) {
                // One that is kept in spite of its date in the future is no point
                // to count from: every later run saves an older one.
                const left = splitFutureSnapshots(await store.listComplete(), this.deps.now()).genuine;
                const newest = left.at(-1);
                if (newest !== undefined) {
                    const alone = others.filter((name) => left.includes(name));
                    const folder = target.dst.kind === "local" ? (await this.folderOf(target))?.id : undefined;
                    const { archive } = this.aboutTarget(target);
                    const mark = { newest, count: left.length - alone.length, archive, ...(alone.length === 0 ? {} : { others: alone }), ...(folder === undefined ? {} : { folder }) };
                    const isAway = await this.awayFrom(target);
                    await this.correctHistory(target, (reports) => acceptHistory(this.config.stateDir, reports, complete, mark, isAway));
                }
            }
            // The message about a source that has shrunk sends people here.
            if (options.force === true && errors.length === 0) {
                let files: number | null = null;
                let isUnknown = false;
                await this.correctHistory(target, async (reports) => {
                    const accepted = await acceptShrink(this.config.stateDir, reports);
                    files ??= accepted;
                    isUnknown ||= accepted === null && openCollapse(reports) !== null;
                });
                if (isUnknown) {
                    this.log.warn("the smaller source is not accepted yet: how many files its last backup has is not known. The next one counts them", {
                        target: target.name,
                    });
                } else if (files !== null) {
                    this.log.info(`the smaller source is accepted: later backups are compared with its ${files} files`, {
                        target: target.name,
                    });
                }
            }
            return { ...inner, prune: inner.prune.filter((name) => !kept.has(name)) };
        });
        return { target: target.name, plan, executed: plan.prune.length > 0, errors };
    }

    /**
     * Why `prune` must not touch this listing without `--force`; empty when it may.
     *
     * First the clock: when it is behind, every good snapshot newer than it looks
     * like one with a made-up date - 10 of 12 were deleted, by the very command the
     * clock-skew error sends people to. Whoever made them: that this host's reports
     * did not know them only meant that the state directory was new, or that there
     * is a second host. Empty ones may go, there is nothing in them.
     *
     * And a history that GREW underneath us - the past-dated-insertion guard
     * on the operator's path.
     *
     * The run pipeline skips retention when names appear below the previous
     * run's newest, but `prune` is the documented way to clear that state - so
     * it cannot simply refuse, or an operator is left with a tripwire and no way
     * out. It also cannot quietly proceed: retention selects on names, so a
     * poisoned listing makes prune delete the REAL history (measured: 10 of 11)
     * while the planted names take every keep slot. So: detect, refuse by
     * default, require `--force`, and let `--dry-run` still print the plan.
     *
     * And a source that has SHRUNK. The runs since then deleted nothing, so the
     * snapshots with everything in them are the oldest, and the first to go: `prune`
     * is what a person reaches for when the disk is full, which is how an endless
     * "nothing is deleted" ends, and it said what it had accepted when they were gone.
     *
     * Deliberately NOT "delete the unattested names and keep the rest": run
     * reports rotate, so a genuine snapshot older than the report window is
     * unattested exactly like a plant. The count knows HOW MANY names appeared,
     * never WHICH - naming suspects is best-effort context for a human, never
     * grounds for the machine to delete.
     *
     * All are said at once: `--force` overrules them all, and whoever has checked only
     * the clock would accept planted snapshots with it.
     *
     * A method rather than two inline copies because `prune` asks it on two
     * paths - the lock-free preview and the destructive pass inside the lock -
     * and those must ask the same question of whichever listing they will act
     * on. `complete` is the listing the CALLER will plan over; passing a
     * different one is the bug this shape exists to prevent. `mark` is what is on record of that one.
     */
    private pruneRefusals(
        target: ResolvedTarget,
        complete: readonly string[],
        contents: ArchiveContents,
        mark: HistoryMark | null,
        collapse: ReturnType<typeof openCollapse>,
        everyReport: readonly TargetRunReport[],
    ): string[] {
        const now = this.deps.now();
        const refusals: string[] = [];
        const ahead = splitFutureSnapshots(contents.hasFiles ? contents.good : [], now).future;
        if (ahead.length > 0) {
            const newest = ahead.at(-1) as string;
            this.log.error("not pruning - this host's clock is behind good snapshots", { target: target.name, newest, count: ahead.length });
            refusals.push(
                `this host's clock reads ${formatUtc(now)}, but snapshot ${newest} ` +
                    `${ahead.length === 1 ? "is dated after that and has" : `and ${ahead.length - 1} more are dated after that and have`} files. ` +
                    "Check the clock first: if it is behind, pruning now would delete good backups, so fix it and try again. Only if it is " +
                    `right, delete every snapshot dated after it with \`backupkit prune ${target.name} --force\`.`,
            );
        }
        if (collapse !== null) {
            this.log.error("not pruning - the last backup has far fewer files than an earlier one", {
                target: target.name, files: collapse.files ?? "unmeasured", previousFiles: collapse.previousFiles,
            });
            refusals.push(
                `the last backup has ${collapse.files ?? "an unknown number of"} files where an earlier one had ${collapse.previousFiles}, so pruning now ` +
                    "may delete the last snapshots that have everything. Look at the source first: a folder or a disk may be missing there. Only if it " +
                    `really is that much smaller, or you added to "exclude", prune and accept it with \`backupkit prune ${target.name} --force\`.`,
            );
        }
        const insertion = detectHistoryInsertion(complete, mark);
        if (insertion === null || mark === null) {
            return refusals;
        }
        if (insertion.previousCount === 0 || insertion.strangers !== undefined) {
            const problems = insertionProblem({ target: target.name, historyInsertion: insertion });
            this.log.error(`not pruning - ${problems[0]}`, { target: target.name });
            const { strangers = [] } = insertion;
            const which = strangers.length === 0 ? "" : `. The newest of them: ${strangers.slice(-10).reverse().map(sanitize).join(", ")}`;
            return [...refusals, problems.join("; ") + which];
        }
        const suspects = unattestedBelow(complete, everyReport, mark);
        this.log.error("not pruning - snapshots appeared below the previous run's newest", {
            target: target.name,
            previousNewest: sanitize(insertion.previousNewest),
            previousCount: insertion.previousCount,
            count: insertion.count,
        });
        refusals.push(
            `${insertion.count - insertion.previousCount} snapshot(s) appeared at or below ` +
            `${sanitize(insertion.previousNewest)} since the last run recorded ${insertion.previousCount} ` +
            `there - this client only ever creates snapshots dated now, so something else wrote into the ` +
            `archive. Retention selects on names, so pruning now may delete real history instead of the ` +
            `additions.` +
            (suspects.length === 0
                ? ""
                : " Not created by any recorded run (best effort - reports rotate): " +
                  `${suspects.slice(0, 10).map(sanitize).join(", ")}.`) +
            ` Review with \`backupkit prune ${target.name} --dry-run\`, remove anything that is not yours, then prune ` +
            `anyway with \`backupkit prune ${target.name} --force\`.`,
        );
        return refusals;
    }

    /**
     * Why there is nothing `prune` can do for an archive whose every backup is
     * dated in the future, with or without `--force`, or null. They may be the
     * only copy of the data, so a person has to take them away; without the
     * folder's name, `run` sent people here and `prune` said all was well.
     */
    private onlyFuture(target: ResolvedTarget, complete: readonly string[], contents: ArchiveContents): string | null {
        const { genuine, future } = splitFutureSnapshots(complete, this.deps.now());
        if (genuine.some((name) => contents.good.includes(name)) || future.length === 0) {
            return null;
        }
        const names = `${future.slice(0, 3).join(", ")}${future.length > 3 ? ", ..." : ""}`;
        return (
            `every good snapshot is dated in the future (${names}), and may be the only copy, so none was deleted. Check this ` +
            `host's clock. If it is right, ${moveAway(target, future)}`
        );
    }

    /**
     * Readiness gate (spec section 7): verify local binaries + versions, run
     * the interactive key flow, probe each remote (TOFU pinning happens by
     * running the probe in interactive context on a TTY), resolve aliases via
     * `ssh -G`, and produce jail-line DATA for push targets with the jail
     * enabled (`jail: false` targets are omitted; whether a key is really
     * jailed is not probed) - printing is the CLI's job.
     *
     * The trust gate runs FIRST, and a failed gate ENDS the verb (invariant 8).
     * Two bugs lived in the old order. The local probes came before
     * `preflight()`, so `rsyncBin`/`sshBin` - values read from a config the gate
     * had not yet judged - were SPAWNED as root: with a group/other-writable
     * config a local user set `"rsyncBin": "/tmp/evil"` and the next
     * `backupkit check` (the very command `init` tells the operator to run) ran
     * their binary. And a failed gate was merely collected into `errors[]`,
     * after which check went on to open ssh to every remote with the key and
     * `known_hosts` it had just condemned - on a TTY pinning fresh host keys into
     * an untrusted pin store.
     *
     * `check` is still the diagnostic verb, so it reports as much as it can
     * rather than throwing on the first problem: the gate failure and every
     * per-remote key-priming failure land in `errors[]` and the caller gets a
     * complete `ok: false` report. What it must not do is act on an untrusted
     * config, so once the gate has failed there is no spawn, no ssh, and no
     * reading of config-named files (the `.pub` sidecar included) - the report
     * comes back with the local rows unknown and no remote rows at all.
     */
    /**
     * What is in a local destination that makes the next run fail, or go wrong, or
     * null: snapshots where a mirror is to come, nothing at all where there were
     * backups (its disk is not mounted), or the pre-2.0 archive layout, found where
     * the config now says the archive root is: `<destination>/<name>/<snapshot>/`
     * instead of `<destination>/<snapshot>/`.
     *
     * The last one exists because the upgrade fails SILENTLY otherwise, and the silence
     * is expensive. `destination` used to be a shared parent that backupkit
     * appended the target name to; it is now the target's own archive root. A
     * config carried over unchanged therefore still validates, still runs, and
     * starts a SECOND archive one level up - while the real history sits in a
     * subdirectory whose name fails the snapshot regex, so it is invisible to
     * `list`, never pruned by retention, and never used as a `--link-dest` base.
     * The next run makes a full un-hardlinked copy of everything and the disk
     * usage doubles. The fix is a one-line config edit and no data movement at
     * all (append `/<name>` to the destination), which is precisely why it is
     * worth naming instead of leaving to be discovered.
     *
     * ponytail: LOCAL destinations only - one `readdir` per target, no ssh. A
     * push target does not need this, because it fails LOUDLY on its own: the
     * 2.x client sends `$ROOT/<snap>.partial` where the archive server's older
     * jail still demands `$ROOT/<target>/<snap>.partial`, so every push is
     * rejected outright until `backupkit jail install` is rerun there (which
     * `jail status`, and every command's drift warning, already say).
     */
    private async destinationProblem(target: ResolvedTarget): Promise<string | null> {
        const isSnapshot = (name: string): boolean => parseSnapshotName(name) !== null;
        // The top of a copy has the mode of its source. When that forbids to write, rsync allows it to its owner for the time it takes.
        const own = target.mode === "mirror" && (await stat(target.dst.path)).uid === process.getuid?.();
        await access(target.dst.path, fsConstants.R_OK | fsConstants.X_OK | (own ? 0 : fsConstants.W_OK));
        const there = await readdir(target.dst.path);
        const strange = target.mode === "mirror" ? (await this.snapshotsUnder(target)).strange : 0;
        if (strange > 0) {
            return (
                `there ${strange === 1 ? "is 1 snapshot" : `are ${strange} snapshots`} in ${target.dst.path}, and a mirror deletes what the source does not ` +
                `have. Give the mirror a "destination" of its own, or, if they can go, run \`backupkit run --force ${target.name}\``
            );
        }
        const legacy = join(target.dst.path, target.name);
        if (target.mode === "snapshot" && (await readdir(legacy).catch(() => [] as string[])).some(isSnapshot)) {
            return (
                `snapshots found one level below its destination, at ${legacy}, so this ` +
                `target would start a second empty archive at ${target.dst.path} and orphan that history ` +
                "(backupkit 2.0 no longer appends the target name - a destination IS the archive root). " +
                `Fix the config, not the disk: set "destination": "${legacy}"`
            );
        }
        return this.emptied(target, there);
    }

    /**
     * What every run says of a destination that was backed up to before and has nothing in it now, or null: its disk is not mounted.
     * `there` is what is in it, and `hasBegun` whether that is an unfinished snapshot. The same questions as each runner asks.
     */
    private async emptied(target: ResolvedTarget, there: string[], hasBegun = there.some((name) => name.endsWith(".partial"))): Promise<string | null> {
        const isSnapshot = (name: string): boolean => parseSnapshotName(name) !== null;
        const empty = target.mode === "snapshot" ? !there.some(isSnapshot) : there.every((name) => isDiskFolder(name) || name === ".DS_Store");
        if (!empty) {
            return null;
        }
        const reports = await this.reportsOf(target);
        const seen = knownFolders(reports);
        // The jail knows no `stat`.
        const here = target.dst.kind === "local" || target.mode === "mirror" ? await this.folderOf(target) : null;
        // A mirror of a source without files is rightly empty, and so is the very folder that was mirrored to last.
        const rightly = target.mode === "mirror" && (hasNoFiles(newestStats(reports, this.deps.now()) ?? { totalFiles: 0 }) || isSameFolder(seen[0], here?.id));
        const last = (await this.historyOf(target)).lastSuccessAt;
        const isNew = target.mode === "snapshot" && isStartedOver(reports) && isNewArchive(here, seen, hasBegun);
        const wrong = last === null ? !hasBegun && isElsewhere(here, seen) : !rightly && !isNew;
        return wrong ? emptyDestination(sanitize(formatEndpoint(target.dst)), last, target) : null;
    }

    /** What every run says of a source with nothing in it, or null when that is fine: it had no files before either, and is not mirrored. */
    private async emptySource(target: ResolvedTarget): Promise<string | null> {
        const before = newestStats(await this.reportsOf(target), this.deps.now());
        return target.mode === "mirror" || (before !== null && !hasNoFiles(before))
            ? `the source ${sanitize(formatEndpoint(target.src))} is EMPTY, so every run is refused - is its disk mounted?`
            : null;
    }

    /**
     * What the disk of a local snapshot target is short of before anything is copied, or null: "backupkit is ready",
     * and every run was skipped. Without a `minFree` nobody had looked, and nothing fits on one that is full.
     */
    private async diskProblem(target: ResolvedTarget): Promise<string | null> {
        if (target.mode === "mirror") {
            return null;
        }
        const store = this.storeFor(target, "unattended");
        await store.tryWrite();
        if (target.minFree === null) {
            return null;
        }
        const [freeBytes, freeInodes, totalBytes] = [await store.freeBytes(), await store.freeInodes(), await store.totalBytes()];
        const short = shortOf(evaluateDiskGuard({ deltaBytes: 0, newFiles: 0, freeBytes, freeInodes, totalBytes, minFree: target.minFree }));
        return short === null ? null : `not enough free disk space, so every run is skipped: ${short}`;
    }

    /**
     * The readiness report. `options.onProgress` receives each part the moment
     * it settles - the local probes first, then one event per remote as its
     * row is finalized - so a caller can render a report that fills in rather
     * than a minute of silence while an unreachable host burns its connect
     * timeout. The returned report is complete either way.
     */
    async check(options?: CheckOptions): Promise<CheckReport> {
        const errors: string[] = [];
        /** Emit one progress event, if anyone is listening. */
        const emit = (event: CheckProgress): void => options?.onProgress?.(event);
        try {
            // Every remote, also the ones nothing uses yet.
            await this.prepare(Object.values(this.config.remotes));
        } catch (error) {
            errors.push(describeError(error));
            // The "local" event is emitted on THIS path too - it is the caller's
            // signal that the local section is settled (at nothing), so a
            // streaming printer never waits for an event that will not come.
            emit({ kind: "local", localRsync: null, sshOk: false, untested: true });
            return { ok: false, localRsync: null, sshOk: false, untested: true, remotes: [], jailLines: [], encryptedKeys: [], errors };
        }

        /**
         * One problem with a target. That is no reason to refuse to run the others, but it is one
         * to fail the check. Not for a disabled target: that one stops no backup.
         */
        const complain = (target: ResolvedTarget, problem: string): void => {
            const line = `target ${target.name}: ${problem}`;
            if (target.enabled) {
                errors.push(...(errors.includes(line) ? [] : [line]));
            } else {
                this.log.warn("this disabled target could not be used now", { target: target.name, error: problem });
            }
        };
        /** Which of `targets` have a root that can be used. */
        const checkRoots = async (targets: ResolvedTarget[]): Promise<ResolvedTarget[]> => {
            const usable: ResolvedTarget[] = [];
            for (const target of targets) {
                await this.checkRoot(target).then(() => usable.push(target), (error: unknown) => complain(target, describeError(error)));
            }
            return usable;
        };
        const localRoots = await checkRoots(this.config.targets.filter((target) => target.dst.kind === "local"));

        // Only past the gate: this reads directories the config names.
        for (const target of localRoots) {
            // A folder or a run history that this user cannot use is a problem as well.
            const problem = await this.destinationProblem(target)
                .then(async (found) => found ?? (await this.diskProblem(target)))
                .catch(describeError);
            if (problem !== null) {
                complain(target, problem);
            }
        }

        // One of root, after a run with sudo: every run without it was refused, and `check` said "ready".
        const unreadable = new Set<string>();
        for (const target of this.config.targets.filter(({ enabled }) => enabled)) {
            await this.reportsOf(target).catch((error: unknown) => {
                unreadable.add(target.name);
                complain(target, describeError(error));
            });
        }

        // Every run would say that it cannot write its history down. What else is wrong with that folder is said elsewhere.
        const { stateDir, targets } = this.config;
        const isThere = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
        const [runs, mirrors] = [join(stateDir, "runs"), join(stateDir, "mirrors")];
        const outer = (await isThere(runs)) ? runs : stateDir;
        /** Where the runs write, and whether nothing has been said yet of who may use that. */
        const dirs = new Map<string, boolean>();
        for (const { name, mode } of targets.filter(({ enabled }) => enabled)) {
            const own = reportDir(stateDir, name);
            const dir = (await isThere(own)) ? own : outer;
            dirs.set(dir, !unreadable.has(name));
            // And a mirror would run without its lock.
            if (mode === "mirror" && (await isThere(mirrors))) {
                dirs.set(mirrors, true);
            }
        }
        const closed: string[] = [];
        for (const [dir, isNew] of dirs) {
            const probe = join(dir, `.check-${process.pid}`);
            const refused = await writeFile(probe, Buffer.alloc(4096), { mode: 0o600 }).then(() => null, (error: NodeJS.ErrnoException) => error);
            await rm(probe, { force: true }).catch(() => undefined);
            // A symlink to a folder that is away is there, and nothing can be in it.
            const lost = dir === stateDir ? [] : ["ENOENT", "ENOTDIR"];
            const isFull = ["ENOSPC", "EDQUOT", "EROFS"].includes(refused?.code ?? "");
            if (isFull || (isNew && ["EACCES", "EPERM", ...lost].includes(refused?.code ?? ""))) {
                closed.push(closed.length === 0 ? describeError(refused) : dir);
            }
            // That goes for all of them.
            if (isFull) {
                break;
            }
        }
        if (closed.length > 0) {
            errors.push(`the state directory ${stateDir} cannot be written: ${closed[0]}${closed.length === 1 ? "" : ` - and neither can ${closed.slice(1).join(", ")}`}`);
        }

        // Which of the two ways to schedule this config supports. Reported, not
        // judged: an encrypted key is a valid setup that belongs to
        // `backupkit start`, so it must not become a check error.
        const used = this.remotesOf(this.config.targets.filter((t) => t.enabled));
        const encryptedKeys = await findEncryptedKeys(used, {
            runtimeDir: this.runtimeDir,
            log: this.log,
            hasTty: this.deps.hasTty,
        });

        let localRsync: { bin: string; version: string } | null = null;
        try {
            const { bin, version } = await this.localRsync();
            localRsync = { bin, version };
        } catch (error) {
            errors.push(describeError(error));
        }
        let sshOk = false;
        try {
            const probe = await this.deps.execFn(this.sshBin(), ["-V"], { timeoutMs: 5000 });
            sshOk = probe.exitCode === 0;
            if (!sshOk) {
                errors.push(`${this.sshBin()} -V failed (exit ${probe.exitCode ?? "signal"})`);
            }
        } catch (error) {
            errors.push(`ssh binary not found: ${describeError(error)}`);
        }
        emit({ kind: "local", localRsync, sshOk });

        const remoteChecks: RemoteCheck[] = [];
        for (const remote of Object.values(this.config.remotes)) {
            const row: RemoteCheck = {
                remote: remote.name,
                kind: remote.kind,
                reachable: false,
                rsyncVersion: null,
                resolved: null,
                error: this.keyFailures.get(remote.name) ?? null,
            };
            /** One problem with this remote. It stops no backup when no enabled target uses the remote; the row still shows it. */
            const problem = (message: string): void => {
                row.error ??= message;
                if (used.some((r) => r.name === remote.name)) {
                    errors.push(remoteCheckError(remote.name, message));
                }
            };
            if (row.error !== null) {
                // No connection with a key or a known_hosts that is not in order.
                problem(row.error);
                remoteChecks.push(row);
                emit({ kind: "remote", remote: row });
                continue;
            }
            if (remote.kind === "alias") {
                row.resolved = await resolveAlias(remote, { sshBin: this.sshBin() });
            }
            // EVERY distinct remote rsync binary in play on this remote is
            // probed, not just the first override: `remoteRsyncBin` is a
            // per-target setting, so two targets on one host can use different
            // binaries, and checking one of them would leave the other's floor
            // (invariant 11) unverified until a transfer used it. The row
            // reports the first accepted version, and is only good when all are.
            // One of a disabled target counts when no other target uses the
            // remote: a Mac's own old rsync failed every check for a target that was switched off.
            const users = this.config.targets.filter((t) => remoteOf(t)?.name === remote.name);
            const inUse = users.some((t) => t.enabled) ? users.filter((t) => t.enabled) : users;
            const binsInUse = [...new Set(inUse.map((t) => t.rsync.remoteRsyncBin))];
            const remoteRsyncBins = binsInUse.length === 0 ? [null] : binsInUse;
            // Invariant 5: accept-new (TOFU pinning) only while a human watches a
            // real TTY; any non-TTY check() pins strictly like every unattended path.
            for (const remoteRsyncBin of remoteRsyncBins) {
                try {
                    const version = await this.deps.probeRemote({
                        identity: remoteIdentity(remote),
                        runRemote: (argv) => {
                            const options = {
                                sshBin: this.sshBin(),
                                authSock: this.authSockFor(remote),
                                log: this.log.with({ remote: remote.name }),
                            };
                            return this.isInteractive()
                                ? runRemotePinning(remote, argv, options)
                                : runRemote(remote, argv, { ...options, context: "unattended" });
                        },
                        remoteRsyncBin,
                    });
                    row.rsyncVersion = row.rsyncVersion ?? version;
                } catch (error) {
                    if (error instanceof SshError) {
                        // It is about the server, so the same for each of them.
                        problem(describeError(error));
                        break;
                    }
                    const names = inUse.filter((t) => t.rsync.remoteRsyncBin === remoteRsyncBin).map((t) => t.name);
                    problem(`${describeError(error)}${binsInUse.length > 1 ? ` (this is about the rsync of ${names.join(", ")})` : ""}`);
                }
            }
            row.reachable = row.error === null;
            remoteChecks.push(row);
            emit({ kind: "remote", remote: row });
        }
        // Only now: a server's host key may just have been pinned, and one that
        // did not answer need not be waited for again. One of which only one rsync is too old did.
        const answered = new Set(remoteChecks.filter((row) => row.rsyncVersion !== null).map((row) => row.remote));
        const pushes = this.config.targets.filter((target) => target.dst.kind === "remote" && answered.has(target.dst.remote.name));
        const usablePushes = await checkRoots(pushes);
        for (const target of this.config.targets.filter(({ enabled, src }) => enabled && src.kind === "local")) {
            const { path } = target.src;
            const why = await sourceProblem(path)
                .then(async (found) => found ?? ((await readdir(path)).length === 0 ? await this.emptySource(target) : null))
                .catch(describeError);
            if (why !== null) {
                complain(target, why);
            }
        }
        for (const target of this.config.targets.filter((entry) => entry.enabled && answered.has(remoteOf(entry)?.name ?? ""))) {
            // In the place of another target it would only make a folder there.
            const why = pushes.includes(target) && !usablePushes.includes(target) ? null : await this.serverProblem(target);
            if (why !== null) {
                complain(target, why);
            }
        }

        const jailLines: JailLine[] = [];
        /** The targets by the key and account they log in with. */
        const byKey = new Map<string, string[]>();
        for (const target of this.config.targets) {
            const remote = remoteOf(target);
            if (remote === null || this.keyFailures.has(remote.name)) {
                // Reported above. Its .pub may be one that somebody else wrote.
                continue;
            }
            const jailed = target.direction === "push" && target.jail;
            /** Note that `target` logs in with `key`, and the line for it when it is to be jailed. */
            const addLine = (key: string, line: string): void => {
                const account = `${remoteIdentity(remote)} ${key}`;
                byKey.set(account, [...(byKey.get(account) ?? []), target.name]);
                if (jailed) {
                    jailLines.push({ target: target.name, remote: remote.name, line, sharesKeyWith: [] });
                }
            };
            const prefix = jailCommandPrefix(target.destination);
            if (remote.kind === "alias") {
                addLine(
                    "",
                    `${prefix} <append the public key your ssh_config uses for "${remote.alias}": ssh-add -L, or the .pub of its IdentityFile>`,
                );
                continue;
            }
            try {
                const pub = sanitize((await readFile(`${remote.identityFile}.pub`, "utf8")).split("\n")[0].trim());
                // The rest is a comment.
                addLine(pub.split(/\s+/).slice(0, 2).join(" "), `${prefix} ${pub}`);
            } catch {
                const message = `cannot read ${remote.identityFile}.pub for the jail line - run "backupkit check" interactively to generate it`;
                if (jailed) {
                    errors.push(message);
                }
                addLine(remote.identityFile, `${prefix} <${message}>`);
            }
        }
        for (const jail of jailLines) {
            const [others] = [...byKey.values()].filter((names) => names.includes(jail.target));
            jail.sharesKeyWith = others.filter((name) => name !== jail.target);
        }

        return { ok: errors.length === 0, localRsync, sshOk, remotes: remoteChecks, jailLines, encryptedKeys, errors };
    }
}
