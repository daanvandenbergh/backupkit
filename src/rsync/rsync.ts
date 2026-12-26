/**
 * The rsync engine: `runTransfer` (the retry loop around one snapshot
 * transfer), `dryRunStats` (delta estimation for the disk guard), and the
 * local/remote version probes (hard floor rsync >= 3.2.5, openrsync refused).
 * All spawning goes through exec/; ssh identity and connections arrive as
 * prebuilt DATA (`sshTokens` on the TransferSpec, an injected runner for remote
 * probes), so this module never reaches ssh/ to make a connection. The imports
 * it does take on ssh/ are the pure stderr helpers - the classifier
 * (`internal/classify.ts` -> `ssh/classify.ts`) and `sshStderrTail` - because
 * how a stderr tail is cut, and which text in it means "permanently failed",
 * must have exactly one owner.
 */

import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";

import { exec, type ExecOptions, type ExecResult } from "../exec/exec.js";
import { SshError, TransferError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { CONTROL_RETRY_POLICY, transferRetryPolicy, withTransientRetry } from "../shared/retry.js";
import { sanitize } from "../shared/sanitize.js";
import { describeTransientSshStderr, sshStderrTail } from "../ssh/classify.js";
import { asServerCopy, buildArgs, DISK_FOLDERS, isPattern, REWRITTEN, REWRITTEN_PATTERNS, type TransferSpec } from "./internal/args.js";
import {
    changedPath,
    classifyExit,
    damagedFiles,
    DELETIONS_STOPPED,
    deletionsStopped,
    deletionSwitchedOff,
    describeRsyncStderr,
    type Difference,
    type ExitClass,
    extraPath,
    goesRound,
    IN_THE_WAY,
    NO_DEVICE,
    isAttributeRefused,
    isMetadataOnly,
    isNotDeleted,
    hasBrokenRecord,
    lostItsBasis,
    lostItsPlace,
    noAttributes,
    nonRegularPaths,
    ofEveryFile,
    parseDifference,
    readableName,
    sawVanished,
    type SkippedPath,
    skippedPaths,
    SERVER_TALKS,
    sourceGone,
    spoiledBy,
    uncheckedBy,
    uncopiedPaths,
    unreadableDifferences,
} from "./internal/classify.js";
import {
    deleteRewritten,
    entriesIn,
    existing,
    hasDiskFolder,
    hasSidecar,
    isDiskFolder,
    isUnreadable,
    ignoresOwners,
    lacksHardLinks,
    sizeOf,
    listsDecomposed,
    mergedNames,
    sidecarsAmong,
    type Sweep,
    withExcludeFile,
    sweepProbes,
} from "./internal/local-files.js";
import { parseStats2, type RsyncStats } from "./internal/stats.js";

export { asServerCopy, buildArgs, onlyContent, rsyncOperand, type BuildMode, type TransferOptions, type TransferSpec } from "./internal/args.js";
export {
    changedPath,
    classifyExit,
    type Difference,
    type ExitClass,
    type ExitClassification,
    isSidecar,
    ofEveryRestoredFile,
    onlyClosed,
    isRestored,
    pathOf,
    readableName,
    refusedByDisk,
    nonRegularPaths,
    uncopiedPaths,
} from "./internal/classify.js";
export { hasBrokenRecord } from "./internal/classify.js";
export { hasKept, isDiskFolder, isUnreadable, lacksHardLinks, mergedNames, withoutSidecars } from "./internal/local-files.js";
export { parseStats2, type RsyncStats } from "./internal/stats.js";

/** The exec/ spawn function shape, injectable for tests (fake exec, no real child). */
export type ExecFn = (bin: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/**
 * A remote command runner: ssh/'s `runRemote` partially applied to one remote.
 * Injected as a plain function (ssh/ is built in parallel; this module takes
 * no import on it). Resolves with the ExecResult of the ssh invocation - exit
 * 255 means the transport failed - and rejects only when ssh itself cannot be
 * spawned.
 */
export type RemoteRunner = (argv: readonly string[]) => Promise<ExecResult>;

/** The minimum supported rsync version on both ends (spec: CVE-2022-29154 class). */
export const RSYNC_VERSION_FLOOR = "3.2.5";

/** Default local rsync discovery order when config sets no rsyncBin override. */
const LOCAL_RSYNC_CANDIDATES = ["/opt/homebrew/bin/rsync", "/usr/local/bin/rsync", "rsync"];

/** Fix instruction appended to every local version refusal. */
const LOCAL_FIX = 'install rsync >= 3.2.5 (macOS: "brew install rsync"; Debian/Ubuntu: "apt install rsync")';

/** Matches the version triple in an rsync --version banner ("rsync  version 3.2.7  protocol version 31"). */
const VERSION_BANNER = /rsync\s+version\s+v?([0-9]+)\.([0-9]+)\.([0-9]+)/;

/** Throw the standard non-retriable TransferError for a probe/build failure (no child exit involved). */
function refuse(message: string): never {
    throw new TransferError(message, { exitCode: null, retriable: false, stderrTail: "" });
}

/**
 * Judge one `rsync --version` output against the floor: refuses openrsync and
 * anything below 3.2.5 with an error naming the binary, the found version,
 * the floor, and the fix. Returns the accepted version string.
 */
function judgeVersionBanner(binLabel: string, output: string, fix: string): string {
    if (output.includes("openrsync")) {
        refuse(`${binLabel} is openrsync, which is not supported (floor: rsync ${RSYNC_VERSION_FLOOR}) - ${fix}`);
    }
    const match = VERSION_BANNER.exec(output);
    if (match === null) {
        refuse(`${binLabel} did not print a recognizable rsync version banner - ${fix}`);
    }
    const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const [floorMajor, floorMinor, floorPatch] = RSYNC_VERSION_FLOOR.split(".").map(Number);
    const meetsFloor =
        major !== floorMajor
            ? major > floorMajor
            : minor !== floorMinor
              ? minor > floorMinor
              : patch >= floorPatch;
    const version = `${major}.${minor}.${patch}`;
    if (!meetsFloor) {
        refuse(`${binLabel} is rsync ${version}, below the required floor ${RSYNC_VERSION_FLOOR} - ${fix}`);
    }
    return version;
}

/**
 * `execFn` for the rsync that `probeLocalRsync` found. The one place that knows of the versions that cannot be given `-M` in a
 * copy on this machine (`asServerCopy`); the version says it, as a try can go well by chance. rsync 3.3.0 has it repaired.
 */
export function execForRsync({ bin, version }: { bin: string; version: string }, execFn: ExecFn): ExecFn {
    const [major, minor] = version.split(".").map(Number);
    if (major > 3 || (major === 3 && minor >= 3)) {
        return execFn;
    }
    return (command, args, options) => {
        if (command !== bin || !args.some((arg) => arg.startsWith("-M"))) {
            return execFn(command, args, options);
        }
        const dst = args[args.length - 1];
        // Only then: in its errors rsync names the files by the real path of the folder that it was started in, not by a symlink to it.
        const isInside = isPattern(dst) && existsSync(dst);
        return execFn(command, asServerCopy(args, bin, isInside), isInside ? { ...options, cwd: dst } : options);
    };
}

/**
 * Resolve and probe the local rsync binary once at startup: the config
 * override if set, else /opt/homebrew/bin/rsync, /usr/local/bin/rsync, then
 * PATH. The first spawnable candidate is THE binary; a candidate that exists
 * but is openrsync or below the floor is refused, never worked around.
 */
export async function probeLocalRsync(
    rsyncBin: string | null,
    execFn: ExecFn = exec,
): Promise<{ bin: string; version: string }> {
    const candidates = rsyncBin !== null ? [rsyncBin] : LOCAL_RSYNC_CANDIDATES;
    for (const bin of candidates) {
        let result: ExecResult;
        try {
            result = await execFn(bin, ["--version"], { timeoutMs: 5000 });
        } catch {
            continue;
        }
        if (result.exitCode !== 0) {
            refuse(`${bin} --version failed (exit ${result.exitCode ?? "signal"}) - ${LOCAL_FIX}`);
        }
        return { bin, version: judgeVersionBanner(bin, result.stdout, LOCAL_FIX) };
    }
    refuse(`no rsync binary found (tried: ${candidates.join(", ")}) - ${LOCAL_FIX}`);
}

/**
 * Successful remote probes, so each host+binary pair is probed once per
 * process. The key is `<identity>\0<remoteRsyncBin>`, NOT the identity alone:
 * `remoteRsyncBin` is a per-TARGET setting, so two targets may legitimately
 * share one host while pointing `--rsync-path` at different binaries. Keying
 * on the host alone would let the first target's result stand in for the
 * second's, leaving a binary that the transfer really uses never checked
 * against the version floor.
 */
const remoteVersionCache = new Map<string, Promise<string>>();

/** The probes, by the same key, that found a Mac at the far end. */
const macs = new Set<string>();

/** Whether the last probe of this server and binary found a Mac: only an rsync for those (and Cygwin) copies creation times. */
export function isRemoteMac(identity: string, remoteRsyncBin: string | null): boolean {
    return macs.has(probeCacheKey(identity, remoteRsyncBin));
}

/** The cache key for one probe: the connection identity plus the binary being probed. */
function probeCacheKey(identity: string, remoteRsyncBin: string | null): string {
    return `${identity}\0${remoteRsyncBin ?? ""}`;
}

/** Drop every cached remote probe result (tests, and nothing else, need this). */
export function clearRemoteVersionCache(): void {
    remoteVersionCache.clear();
    macs.clear();
}

/**
 * Probe the remote rsync version over one connection identity (`user@host:port`
 * for explicit remotes, the alias string for alias remotes). A version below
 * the floor (or openrsync) is a permanent refusal. Successful probes are cached
 * per identity for the process lifetime; failures are not cached, so the next
 * run re-probes a host that got fixed.
 *
 * TRANSIENT RETRIES BELONG TO THE RUNNER, not to this function. `runRemote` is
 * already wrapped in the control-path retry, so a second ladder here MULTIPLIED
 * with it: 3 outer attempts x 3 inner ones was 9 ssh connects for one probe.
 * Against a host that is simply down, at ConnectTimeout=15 that is over two
 * minutes of `backupkit check` sitting silent, and eight near-identical
 * "retrying" lines for one dead host. The runner's own ladder is the control
 * policy - the exact thing the outer wrapper was there to provide.
 */
export function probeRemoteRsync(params: {
    /** Cache key: the connection identity this probe travels over. */
    identity: string;
    /** The ssh runner for this remote (injected; see RemoteRunner). */
    runRemote: RemoteRunner;
    /** The target's remoteRsyncBin override, or null for the remote default "rsync". */
    remoteRsyncBin: string | null;
}): Promise<string> {
    const key = probeCacheKey(params.identity, params.remoteRsyncBin);
    const cached = remoteVersionCache.get(key);
    if (cached !== undefined) {
        return cached;
    }
    const bin = params.remoteRsyncBin ?? "rsync";
    const install = `install rsync >= ${RSYNC_VERSION_FLOOR} on the remote, or, for a pull target, point rsync.remoteRsyncBin at one`;
    const probe = (async (): Promise<string> => {
        const result = await params.runRemote([bin, "--version"]);
        const tail = sshStderrTail(result.stderr);
        if (result.exitCode === 255 || result.exitCode === null || result.timedOut) {
            const why = describeTransientSshStderr(tail) ?? "the ssh transport failed before rsync could answer";
            throw new SshError(
                `could not ask ${params.identity} for its rsync version: ${why}` +
                    (tail === "" ? "" : ` [ssh said: ${tail}]`),
                { retriable: classifyExit(255, tail).retriable },
            );
        }
        // A key for the push jail runs the jail script in the place of rsync, and
        // where that is missing or old, installing rsync changes nothing. One that
        // works and finds no rsync has its name in the message all the same.
        // An account that may not log in says so with `echo`, and the advice was to install rsync.
        const said = tail !== "" || result.exitCode === 0 ? tail : sanitize(result.stdout).trim().slice(0, 200);
        const jail = /backupkit-remote/.test(tail) && !/rsync: (command )?not found/.test(tail);
        const fix = `${jail ? 'run "sudo backupkit jail install" on the server, or copy the script there again' : install}${said === "" ? "" : ` [the server said: ${said}]`}`;
        if (jail) {
            refuse(`the push jail on ${params.identity} did not run rsync - ${fix}`);
        }
        if (result.exitCode === 127) {
            refuse(`${bin} not found on ${params.identity} - ${fix}`);
        }
        if (result.exitCode !== 0) {
            refuse(`${bin} --version failed on ${params.identity} (exit ${result.exitCode}) - ${fix}`);
        }
        if (/, crtimes\b/.test(result.stdout)) {
            macs.add(key);
        }
        const version = judgeVersionBanner(`${bin} on ${params.identity}`, result.stdout, fix);
        // A greeting: `check` said that all was well, and rsync took it for a version that it does not know.
        const before = result.stdout.slice(0, VERSION_BANNER.exec(result.stdout)?.index);
        if (before !== "") {
            refuse(`cannot copy to or from ${params.identity}: ${SERVER_TALKS} [the server said: ${sanitize(before).trim().slice(0, 100) || "an empty line"}]`);
        }
        return version;
    })();
    remoteVersionCache.set(key, probe);
    probe.catch(() => remoteVersionCache.delete(key));
    return probe;
}

/** One transfer attempt as recorded in the run report's `attempts` array. */
export interface TransferAttempt {
    /** rsync exit code, or null when the child died on a signal. */
    exitCode: number | null;
    /** Exit-code table row the attempt landed on. */
    class: ExitClass;
    /** Wall-clock duration of the attempt in milliseconds. */
    durationMs: number;
    /** Sanitized last 2 KiB of the attempt's stderr. */
    stderrTail: string;
}

/** Outcome of a successful (promotable) transfer. */
export interface TransferResult {
    /** "success" on exit 0/24; "warning" on exit 23, when source files could not be read (still promoted). */
    status: "success" | "warning";
    /** Every attempt this run made, first to last. */
    attempts: TransferAttempt[];
    /** Parsed stats2 block of the final attempt, or null when unparsable. */
    stats: RsyncStats | null;
    /** On exit 23: up to 100 offending paths extracted from stderr (sanitized). Empty otherwise. */
    skippedFiles: string[];
    /** How many paths are missing in all; `skippedFiles` names the first 100. */
    skippedCount: number;
    /** How many more are missing because the destination disk gave two files the same name; see `mergedNames`. */
    mergedNames: number;
    /** What else is wrong with the copy, one sentence each: what could not be deleted from it, and what the disk did not keep. */
    flaws: string[];
    /** How many files and folders of the source are in the copy, the top folder included; null when rsync did not say. */
    stored: number | null;
    /**
     * How many of those are more than a folder, or null. At most: files that
     * vanished are in it, and so is what rsync does not say about a folder that
     * the disk of the copy did not take.
     */
    storedFiles: number | null;
    /** Every source path that is known not to be in the copy, for `verifyTransfer`. */
    leftOut: string[];
    /** Whether the copy may still hold files the source no longer has, also for `verifyTransfer`. */
    extrasLeft: boolean;
    /** How the last pass was told to copy, which `verifyTransfer` has to compare in the same way: the disk may not do all of what the spec asks for. */
    how: Pick<TransferSpec, "fakeSuper" | "separateLinks" | "wholeFiles">;
}

/** Extra passes one run spends on leaving out files that could not be copied intact, and on folders that lock too early. */
const MAX_REPAIRS = 3;

/** What a disk does that merges names, for a sentence that has said how many are missing; see `mergedNames`. */
export const MERGED_NAMES =
    "the disk treats names as the same that differ only in upper and lower case or in how an accent is written";

/**
 * How much of a transfer's output is kept (exec's default is 1 MiB). The whole
 * of it decides whether an exit 23 may be saved: a source with thousands of
 * unreadable files pushed the one line that said "disk full" out of the window.
 */
export const TRANSFER_CAPTURE_CHARS = 16 * 1024 * 1024;

/** Cap on the paths a result names. */
const SKIPPED_FILES_CAP = 100;

/**
 * Run the transfer for one snapshot with the spec's retry loop: up to
 * `retryAttempts` total attempts (the target's `retry.attempts`, default 5)
 * via shared/retry's transfer policy - 15 s doubling to a 300 s cap, ±20%
 * jitter - always resuming into the same `.partial` (the argv, and therefore
 * the destination, is built once). Classification is `classifyExit` and
 * nothing else; a non-retriable failure throws its TransferError immediately.
 * Resolves only for promotable exits (0/23/24).
 *
 * Abort: when `signal` is aborted, no further attempt starts (a TransferError
 * with the aborted message is thrown before the next spawn). Killing the
 * in-flight child on engine SIGTERM is the spawner's concern; a child that
 * dies on a signal classifies non-retriable, so an aborted run is never
 * retried in-process.
 */
export async function runTransfer(params: {
    /** Absolute local rsync binary (from probeLocalRsync). */
    rsyncBin: string;
    /** The transfer spec; argv is built once, so every attempt resumes the same .partial. */
    spec: TransferSpec;
    /** Total attempts including the first (the target's retry.attempts, 1-10). */
    retryAttempts: number;
    /** Logger for retry warns and the exit-23/24 warnings. */
    log: Logger;
    /** COMPLETE child env (exec semantics: PATH/HOME/LC_ALL plus at most one SSH_AUTH_SOCK). Omit for exec's minimal default. */
    env?: Record<string, string>;
    /** Abort signal: set = start no further attempts. */
    signal?: AbortSignal;
    /** Spawn function, injectable for tests. */
    execFn?: ExecFn;
    /**
     * Snapshot runs only: the staging directory this transfer fills. Its
     * presence turns on the rule that keeps leftovers out of a snapshot.
     *
     * An interrupted pass leaves half-written files behind under their real
     * names. A later pass replaces them, unless it cannot read that file any
     * more - and then the half-written copy would be saved as if it were the
     * backup. So a pass that could not copy everything after an interruption
     * is followed by one WITHOUT those files, which deletes what was left of
     * them (see `leftovers`); when rsync says anything that names no file, the
     * backup starts over from an empty directory.
     *
     * Files that VANISHED during a pass always get a second one. If it was a
     * temp file, the second pass deletes its leftover and ends clean; if it was
     * the source disk being unplugged (6 files of 212 copied, same exit code),
     * the second pass finds the source gone or empty and nothing is saved.
     *
     * A mirror has no staging directory and omits this: its destination is live,
     * and a second `--delete` pass over a source that just lost files is the one
     * thing its collapse guard exists to prevent. So it is repeated less often,
     * and never without a `recheck` first.
     */
    staging?: {
        /** True when the directory already held an earlier run's unfinished transfer. */
        resumed: boolean;
        /** How many files an earlier transfer of this same run found in the source, when there was one. */
        files?: number;
        /** Empty the directory. */
        discard: () => Promise<void>;
        /** Called before every pass but the first of the run: takes out what a finished snapshot has as well (`SnapshotStore.separatePartial`). */
        separate?: () => Promise<void>;
    };
    /**
     * Mirror runs only: called before every pass but the first, and after a last
     * one that lost files; throws when the source must not be mirrored any
     * more. A retry can start minutes after the check that allowed the run, and
     * it deletes from the live copy whatever the source no longer has - so this
     * also renews `spec.mirror.maxDelete`.
     */
    recheck?: () => Promise<void>;
    /** Caller-provided sink receiving every attempt record even when the transfer ultimately throws (for the run report). */
    attemptLog?: TransferAttempt[];
}): Promise<TransferResult> {
    const execFn = params.execFn ?? exec;
    const attempts = params.attemptLog ?? [];
    /**
     * Where the staging directory may still hold half-written files of an
     * interrupted pass: under any name, only under the names left out since
     * (`leftOut`, `vanished`), or nowhere (null).
     *
     * A pass that runs to its end has replaced every half-written file it could
     * copy and - unless a read error made rsync stop deleting - removed every
     * one whose source is gone. What remains can only have the name of a file
     * that pass reported as not copied, so leaving those out of ONE more pass
     * settles it. Files that this last pass loses do not matter: what is there
     * of them is whole, from the pass before. Asking for a pass that loses
     * nothing meant that a machine where some file always comes and goes threw
     * its unfinished backup away on every run, and never had a first one.
     */
    let leftovers: "anywhere" | "left out" | null = params.staging?.resumed === true ? "anywhere" : null;
    /**
     * Whether passes delete in spite of read errors, which the one that settles
     * `leftovers` has to. Not from the start: a source disk that is failing
     * must not cost what an earlier run already sent.
     */
    let sweeping = false;
    /** Whether the staging directory has something of an interrupted pass that rsync was to clean up. */
    let interrupted = params.staging?.resumed === true;
    /** What the next pass has to sweep away on a disk where rsync cannot, after an interruption; see `deleteRewritten`. */
    let sweep: Sweep | undefined = interrupted ? "half" : undefined;
    /** Whether everything with such a name has been swept away since then. */
    let swept = false;
    /** Whether owners and modes are still recorded with --fake-super: off for good once the disk refuses. */
    let fakeSuper = params.spec.fakeSuper;
    /** Whether a pass that lost files has been repeated since the last interruption. */
    let settled = false;
    /**
     * How passes treat a file with several names (hard links). "kept" is the
     * ordinary way, but there rsync says nothing about the other names of a file
     * it gave up on: missing from a snapshot, still the old content in a mirror.
     * So after such a pass comes one that copies every name on its own
     * ("apart"): what is not named then is there. Only when that one copied
     * something, a last pass links the names again ("restored"); what it loses
     * hides nothing, because the pass before has been over every name.
     */
    let links: "kept" | "apart" | "restored" = params.spec.separateLinks === true ? "apart" : "kept";
    /** Whether that last pass may come: not on a disk where linking goes wrong, which keeps the names apart. */
    let relink = links === "kept";
    /**
     * Whether the disk is known to take names of the source for one, as `Docs`
     * and `docs`. From then on every name is copied by itself, in full: one can
     * have replaced the file that another is linked to or built from.
     */
    let merges = false;
    /**
     * Whether passes only add, as the extra ones over a snapshot do. rsync
     * deletes from `Docs` what only `docs` has, and the last one brings it back.
     */
    let adding = false;
    /** Whether a pass has counted names that are missing, as if the disk merged them. */
    let sawMerged = false;
    /** Whether that was the disk, and not a file with several names that nobody could read. */
    let surelyMerged = false;
    /** Whether an "apart" pass copied anything. */
    let unlinked = false;
    /** Source paths this run leaves out from now on: `damaged`, and unreadable ones that may have a leftover or hide other names. */
    const leftOut = new Set<string>();
    /**
     * Paths that are a socket, a pipe or a device now, and something else in the
     * copy. rsync skips them and leaves what is there: half a file from an
     * interrupted pass, or for ever the old one in a mirror. Null until looked for.
     */
    let replaced: string[] | null = null;
    /**
     * Vanished files that may have a leftover, left out as well: a file that is
     * deleted and created again all the time can be listed and gone in every
     * pass, and what an interrupted one left of it was then saved. Nothing is
     * missing without them, so they do not make the run a warning.
     */
    const vanished = new Set<string>();
    /** Files rsync could not copy intact; see `damagedFiles`. */
    const damaged = new Set<string>();
    /** Whether this run has started over because of a broken record (`hasBrokenRecord`). */
    let mended = false;
    /** Unreadable paths reported by a pass before this one, which no longer mentions them. */
    const unread: SkippedPath[] = [];
    /** Devices that the account which writes the copy may not make, by path. */
    const devices = new Set<string>();
    /** What the completed passes before this one copied: the last pass alone would report "nothing changed". */
    const copied = { files: 0, bytes: 0, created: 0, folders: 0 };
    /** The most files a pass has found in the source. */
    let mostFiles = params.staging?.files ?? 0;
    /** Passes repeated for damaged files and locked folders - bounded, or files failing one after another would never end. */
    let repairs = 0;

    /** One pass, repeated at once while its result may not be used as it is. */
    const pass = async (): Promise<TransferResult> => {
        if (params.signal?.aborted === true) {
            throw new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" });
        }
        if (attempts.length > 0) {
            await params.recheck?.();
            await params.staging?.separate?.();
        }
        // An exclude, because `--delete-excluded` then also REMOVES what an
        // earlier pass left of it. Only a mirror keeps its older version.
        const how = { fakeSuper, separateLinks: links === "apart", wholeFiles: merges };
        const unwanted = [...(params.staging === undefined ? [] : leftOut), ...vanished, ...(replaced ?? [])];
        if (params.staging !== undefined && params.spec.rewritesNames === true) {
            await deleteRewritten(params.spec.dst.path, unwanted, sweep).catch(params.staging.discard);
            sweep = undefined;
        }
        // The look before the run did not count these: rsync only skips a pipe, also where the copy has a folder.
        const { mirror } = params.spec;
        const extra = mirror === undefined ? 0 : await entriesIn(params.spec.dst, replaced ?? []);
        const limits = mirror === undefined ? {} : { mirror: { maxDelete: mirror.maxDelete + extra } };
        const result = await withExcludeFile(
            unwanted,
            (excludeFile) =>
                execFn(params.rsyncBin, buildArgs({ ...params.spec, ...how, ...limits, excludeFile, ignoreErrors: sweeping, adding }, "transfer"), {
                    env: params.env,
                    maxCapturedChars: TRANSFER_CAPTURE_CHARS,
                    fewOf: ofEveryFile,
                    stopOn: (part) => goesRound(part, params.spec.dst.path),
                }),
            params.staging === undefined ? leftOut : [],
        );
        const tail = sshStderrTail(result.stderr);
        const cls = classifyExit(result.exitCode, tail, result.stderr);
        attempts.push({ exitCode: result.exitCode, class: cls.class, durationMs: result.durationMs, stderrTail: tail });

        /** End the run without a backup. */
        const refuse = (message: string): never => {
            throw new TransferError(message, { exitCode: result.exitCode, retriable: false, stderrTail: tail });
        };
        /** The same, on the rsync line that decided it. */
        const refuseLine = (line: string): never => refuse(describeRsyncStderr(sanitize(line)) ?? sanitize(line));
        /** Copy everything again: nothing an earlier pass left in the staging directory can be trusted. */
        const startOver = async (): Promise<TransferResult> => {
            params.log.warn(
                "what an interrupted transfer left behind could not be cleaned up - starting this backup over, so no half-copied file ends up in it",
            );
            await params.staging?.discard();
            leftovers = null;
            interrupted = false;
            sweeping = false;
            adding = false;
            settled = false;
            links = relink && !merges ? "kept" : "apart";
            vanished.clear();
            Object.assign(copied, { files: 0, bytes: 0, created: 0, folders: 0 });
            return pass();
        };

        // Read on EVERY exit: a link that drops right after a file was damaged
        // exits 12, and the retry must know about that file all the same.
        const found = damagedFiles(result.stderr, params.spec.src.path);
        const fresh = params.staging === undefined ? [] : (found ?? []).filter((path) => !damaged.has(path));
        fresh.forEach((path) => {
            damaged.add(path);
            leftOut.add(path);
        });

        if (!cls.promote) {
            leftovers = params.staging === undefined ? null : "anywhere";
            interrupted = params.staging !== undefined;
            sweep = interrupted ? "half" : undefined;
            swept = false;
            sweeping = false;
            adding = false;
            settled = false;
            replaced = null;
            // It would do the same again, unless every name is a file of its own.
            merges ||= goesRound(result.stderr, params.spec.dst.path) || lostItsBasis(result.stderr);
            // Once: a disk that breaks every one that it is given would have this go on for ever.
            if (params.staging !== undefined && !mended && hasBrokenRecord(result.stderr, basename(params.spec.dst.path))) {
                mended = true;
                return startOver();
            }
            const again = links !== "apart" && (merges || lostItsPlace(result.stderr));
            links = again || merges || !relink ? "apart" : "kept";
            if (again) {
                return pass();
            }
            throw new TransferError(cls.message, {
                exitCode: result.exitCode,
                retriable: cls.retriable,
                stderrTail: tail,
            });
        }
        // One line per file, so more of them than are kept is no surprise.
        const unrecorded = fakeSuper === true && noAttributes(result.stderr);
        if (result.exitCode === 23 && result.truncated && !unrecorded) {
            refuse("rsync reported more problems than backupkit can read, so it cannot tell what is missing - exclude the unreadable directories");
        }
        // Before anything that empties the staging directory: an unplugged disk
        // must not cost the data an interrupted run already sent.
        const gone = sourceGone(result.stderr);
        if (gone !== null) {
            refuseLine(gone);
        }
        if (params.staging === undefined && deletionsStopped(result.stderr)) {
            throw new TransferError(DELETIONS_STOPPED, { exitCode: result.exitCode, retriable: true, stderrTail: tail });
        }
        const uncopied = uncopiedPaths(result.stderr, params.spec.src.path, params.spec.dst.path);
        const stats = parseStats2(result.stdout, devicesAsFiles({ ...params.spec, ...how }));
        // rsync counts a file before it tries to open it. Not on a pull: there it only counts what arrives.
        const unopened = uncopied.unopened.length;
        if (stats !== null) {
            // The mount point of an unplugged disk is an ordinary empty
            // directory: this pass would end clean and save next to nothing.
            const hidden = replaced?.length ?? 0;
            if (stats.totalFiles < (mostFiles - leftOut.size - hidden) / 2) {
                refuse(
                    `the source had ${mostFiles} files when this backup started and has ${stats.totalFiles} now - was its disk unplugged? Nothing was saved`,
                );
            }
            // This pass was told to leave these out. They are in the source all the same: a folder of sockets had "shrunk".
            // Not where nothing but the top folder is left of more than that: then the source is gone, and they are as well.
            stats.totalFiles += stats.totalFiles > 1 || mostFiles - hidden <= 1 ? hidden : 0;
            mostFiles = Math.max(mostFiles, stats.totalFiles);
            if (params.spec.src.kind === "local") {
                stats.filesTransferred = Math.max(0, stats.filesTransferred - unopened);
                stats.totalTransferredSize = Math.max(0, stats.totalTransferredSize - (await sizeOf(params.spec.src.path, uncopied.unopened)));
            }
            // "6 files copied" was said on a day when the only new thing was that the disk refused the same two names three times.
            stats.filesTransferred = Math.max(0, stats.filesTransferred - uncopied.unsaved);
            stats.totalTransferredSize = stats.filesTransferred === 0 ? 0 : stats.totalTransferredSize;
            unlinked ||= links === "apart" && stats.filesTransferred > 0;
            stats.filesTransferred += copied.files;
            stats.totalTransferredSize += copied.bytes;
            stats.createdFiles += copied.created;
            stats.createdFolders += copied.folders;
            Object.assign(copied, { files: stats.filesTransferred, bytes: stats.totalTransferredSize, created: stats.createdFiles, folders: stats.createdFolders });
        }
        // A mirror still has its old copy of the file. It fails, so that the next
        // run - after its own look at the source - copies the file once more.
        if (found === null || (params.staging === undefined && found.length > 0)) {
            await params.staging?.discard();
            refuseLine(`ERROR: ${readableName(found?.[0] ?? "a file")} failed verification`);
        }
        if (fresh.length > 0) {
            repairs += 1;
            if (repairs > MAX_REPAIRS) {
                await params.staging?.discard();
                refuseLine(`ERROR: ${readableName(fresh[0])} failed verification`);
            }
            leftovers ??= "left out";
            // What there is of it now has to go, and only a pass that deletes does that.
            adding = false;
            links = links === "kept" ? "apart" : links;
            fakeSuper = unrecorded ? "refused" : fakeSuper;
            return pass();
        }
        // On Linux, --fake-super stores a symlink as a text file and its type in
        // the attribute that was just refused. The same pass without it puts the
        // real links in their place, and copies nothing twice.
        if (unrecorded) {
            fakeSuper = "refused";
            return pass();
        }
        // The interrupted pass left another name there, that this disk takes for
        // the one of the file. rsync cannot delete it, today nor on any later run.
        if (interrupted && uncopied.blocked.length > 0) {
            return startOver();
        }
        if (params.spec.options.preserveDevices) {
            // The next pass can have them in its excludes, and then says nothing of them.
            nonRegularPaths(result.stdout).forEach((path) => devices.add(path));
        }
        const known: string[] | null = replaced;
        if (known === null && (params.staging === undefined || leftovers === "anywhere")) {
            const skipped = nonRegularPaths(result.stdout);
            replaced = params.spec.dst.kind === "local" ? await existing(params.spec.dst.path, skipped) : skipped;
        }
        /** Whether the next pass has something to remove that this one left in place. */
        const stale = known === null && replaced !== null && replaced.length > 0;
        if (leftovers !== null && result.exitCode !== 0) {
            const lost = [...uncopied.unreadable, ...uncopied.vanished];
            const undeleted = deletionSwitchedOff(result.stdout);
            const stuck = (sweeping && undeleted) || lost.some((path) => leftOut.has(path) || vanished.has(path));
            if (uncopied.unclear || result.truncated || stuck) {
                return startOver();
            }
            if (undeleted || (leftovers === "anywhere" && lost.length > 0)) {
                if (leftovers === "anywhere") {
                    uncopied.unreadable.forEach((path) => leftOut.add(path));
                    uncopied.vanished.forEach((path) => vanished.add(path));
                    unread.push(...skippedPaths(result.stderr, true));
                }
                // Names it did not mention may have a leftover too.
                const hidden = links === "kept" && uncopied.hidesNames;
                links = hidden ? "apart" : links;
                leftovers = undeleted || hidden ? leftovers : "left out";
                sweeping = true;
                settled ||= uncopied.vanished.length > 0;
                return pass();
            }
        }
        // What is stale here may be half a file, and only a pass that deletes removes it.
        leftovers = stale && params.staging !== undefined ? "left out" : null;
        sweeping = false;
        if (params.staging !== undefined && !settled && (result.exitCode === 24 || sawVanished(result.stderr))) {
            settled = true;
            return pass();
        }
        const lines = result.exitCode === 23 ? result.stderr.split("\n").map((line) => line.trim()) : [];
        // These are in rsync's count, but not copied. When a folder could not be
        // made at the destination, nobody knows how many more are not.
        const absent = uncopied.vanished.length + unopened + uncopied.unstorable.length;
        const countable = !lines.includes("*** Skipping any contents from this failed directory ***");
        // rsync had been deleting until it came to what it could not read.
        const notAllDeleted = deletionSwitchedOff(result.stdout);
        const { dst } = params.spec;
        const counts = stats !== null && dst.kind === "local" && countable;
        const mirrored = counts && params.staging === undefined;
        // A mirror still has its older version of what was not copied.
        const older = mirrored ? (await existing(dst.path, [...uncopied.vanished, ...uncopied.unopened, ...uncopied.pipes])).length : 0;
        /**
         * What another run would still do, with these patterns left out as well, or null when that could not be found out. They come first:
         * behind an exception like `+ *.jpg` they left nothing out, and names were missing that were there.
         */
        const lookAgain = (exclude: readonly string[], all = false): Promise<RsyncStats | null> => {
            const other = { ignoreErrors: true, linkDestBase: null, ...(all ? { rewritesNames: false, sidecars: false } : {}) };
            const spec = { ...params.spec, ...how, ...other, exclude: [...exclude, ...params.spec.exclude] };
            return dryRunStats({ ...params, spec }).catch((error: unknown) => {
                // A stop: nobody may take this run for one that was finished.
                if (params.signal?.aborted === true) {
                    throw error;
                }
                return null;
            });
        };
        // The folders of the disk itself are not in the source's list. Each file
        // in them hid a name that was missing, and one that nobody may list made
        // that all of them. The source can have such folders as well, and then
        // only another look tells how much of the list is in there.
        const ownFolders = mirrored ? DISK_FOLDERS.map((name) => `/${name}`) : [];
        const skipOwn = (path: string): boolean => mirrored && isDiskFolder(path);
        let surplus = counts ? await mergedNames(dst.path, stats.entries, absent - older, undefined, skipOwn) : 0;
        if (mirrored && surplus > 0 && (await hasDiskFolder(dst.path))) {
            const look = await lookAgain(ownFolders);
            surplus = look === null ? surplus : await mergedNames(dst.path, look.entries, look.createdFiles, undefined, skipOwn);
        }
        // It can also have what the source deleted: after a read error, or
        // because it never deletes such a name. That hid as many names that were
        // missing, and a hard link then got the content of another file. Another
        // look tells what is not there yet and what should not be there.
        // ponytail: not for two such names that the disk took for one, `Été` and
        // `été`, next to one that was kept. That takes a list of the ones in the source.
        let merged = surplus;
        const doubtful = params.spec.rewritesNames === true && (params.staging === undefined ? copied.files > 0 : interrupted);
        if (counts && (doubtful || (mirrored && notAllDeleted))) {
            // After a read error it lists everything that is only in the copy, so nothing is kept from it there.
            const all = mirrored && notAllDeleted;
            const look = await lookAgain([...ownFolders, ...(params.spec.rewritesNames === true ? REWRITTEN_PATTERNS : [])], all);
            if (look !== null) {
                const seen = all
                    ? mergedNames(dst.path, look.entries + look.deletedEntries, look.createdFiles, uncopied.unreadable, skipOwn)
                    : mergedNames(dst.path, look.entries, look.createdFiles, undefined, (path) => skipOwn(path) || REWRITTEN.test(path));
                merged = Math.max(merged, await seen);
            }
        }
        // rsync was to delete these and did not say that it could not: one can
        // be half a file. A name that is missing makes up for one of them.
        const tooMany = older - absent - surplus + (mirrored ? 0 : Math.max(0, merged));
        const extras = tooMany > 0;
        // Not when the source is empty: that can be a disk that is not mounted.
        if (extras && interrupted && !adding && !stale && vanished.size === 0 && stats !== null && stats.entries > 1) {
            if (swept) {
                return startOver();
            }
            // First once more. Something can have got in while rsync ran: one
            // `.DS_Store` of the Finder cost everything that had been sent. Or
            // rsync could not delete a name that this disk lists in its own way.
            swept = true;
            sweep = "all";
            return pass();
        }
        if (stats !== null && extras && params.staging !== undefined) {
            stats.deletedFiles += tooMany;
        }
        // rsync links a further name to the PATH of the file it copied. When the
        // disk merges two names, that path can be the other file by then, and
        // the further name got its content. Where the disk has no hard links at
        // all, that name is missing.
        // Not all of those that it refused are named, so nobody knows whether there are more.
        const taken = merged > 0 && !uncopied.linksRefused;
        sawMerged ||= taken;
        // A further name of a file that could not be read is missing for that reason. The next pass names each of them.
        surelyMerged ||= taken && !uncopied.hidesNames;
        merges ||= sawMerged;
        relink &&= !merges && !uncopied.linksRefused;
        // A snapshot has nothing to delete any more by now.
        const clean = params.staging !== undefined && !stale;
        if ((merges && clean && !adding) || (links !== "apart" && (!relink || (links === "kept" && uncopied.hidesNames)))) {
            links = "apart";
            adding = clean;
            return pass();
        }
        // The pass without the vanished files has removed what was left of them,
        // so a file that was only being replaced gets its place back.
        if (stale || vanished.size > 0 || (links === "apart" && unlinked && relink)) {
            links = links === "apart" && relink ? "restored" : links;
            vanished.clear();
            uncopied.unopened.forEach((path) => leftOut.add(path));
            unread.push(...skippedPaths(result.stderr, true));
            return pass();
        }
        // One deleted folder, or the whole disk: only another look can tell.
        if (params.staging === undefined && sawVanished(result.stderr)) {
            await params.recheck?.();
        }
        const spoiled = result.exitCode === 23 ? spoiledBy(result.stderr, params.staging === undefined) : null;
        // With --xattrs and without root, rsync gives a new read-only folder its
        // mode before its files, which then cannot be written. It does not do so
        // for a folder that is there already.
        if (spoiled !== null && params.spec.options.xattrs && repairs < MAX_REPAIRS && / failed: Permission denied \(13\)$/.test(spoiled)) {
            repairs += 1;
            return pass();
        }
        if (spoiled !== null) {
            refuseLine(spoiled);
        }

        // By path: what the disk cannot store is reported by every pass.
        const skipped = [
            ...new Map([...unread, ...(result.exitCode === 23 ? skippedPaths(result.stderr) : [])].map((entry) => [entry.path, entry])).values(),
        ].map((entry) => {
            // The unfinished snapshot has another name by the time that somebody reads this.
            const copy = `${sanitize(params.spec.dst.path)}/`;
            return entry.inCopy && entry.path.startsWith(copy) ? { ...entry, path: entry.path.slice(copy.length) } : entry;
        });
        devices.forEach((path) => skipped.push({ path: sanitize(readableName(path)), inCopy: true, reason: NO_DEVICE }));
        const notIntact = [...damaged].map((path) => sanitize(readableName(path)));
        if (damaged.size > 0) {
            const paths = notIntact;
            params.log.warn(
                `could not copy ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""} intact, ` +
                    "so it is not in this backup. A file that is rewritten all the time does this, and so does a failing disk.",
            );
        }
        if (skipped.length > 0) {
            // ponytail: names the first 5 paths inline - the result names the first 100.
            const shown = skipped
                .slice(0, 5)
                .map((entry) => (entry.reason === null ? entry.path : `${entry.path} (${entry.reason})`))
                .join(", ");
            const more = skipped.length > 5 ? ` and ${skipped.length - 5} more` : "";
            const one = skipped.length === 1;
            const them = one ? "it" : "them";
            const advice = skipped.every((entry) => entry.reason === IN_THE_WAY)
                ? `Delete what has ${one ? "that name" : "those names"} from the copy yourself`
                : skipped.every((entry) => entry.reason === NO_DEVICE)
                ? "Write the copy as root, set `preserveDevices` to false"
                : skipped.every((entry) => entry.inCopy)
                ? `The disk of the copy cannot store ${them} - rename ${them}, use another disk`
                : `Check that ${one ? "it exists and is readable" : "they exist and are readable"}`;
            const missing =
                params.staging === undefined
                    ? "so the copy has at most an older version"
                    : `so ${one ? "it is" : "they are"} not in this backup`;
            params.log.warn(
                (one ? `could not copy ${shown}, ${missing}. ` : `could not copy ${skipped.length} paths, ${missing}: ${shown}${more}. `) +
                    `${advice}, or add ${them} to this target's exclude list.`,
            );
        }
        // Most often a temporary file, so no warning in the report. But a mail that is read gets another name, and when that is
        // gone from under the one and not yet seen under the other, it is in neither: a "Success" without a word.
        const missed = params.staging === undefined ? 0 : result.stderr.split("\n").filter(sawVanished).length;
        if (missed > 0) {
            params.log.warn(
                `${missed === 1 ? "a file or folder was" : `${missed} files or folders were`} gone from the source before rsync got to ${missed === 1 ? "it" : "them"}, in the last pass too. ` +
                    `If ${missed === 1 ? "it was" : "one was"} renamed and not deleted, it can be missing from this backup, and the next one has it.`,
            );
        }
        const flaws: string[] = [];
        /** Say what is wrong with the copy, also in the report: `status` showed `warning`, and no reason. */
        const flaw = (text: string): void => {
            params.log.warn(text);
            flaws.push(text);
        };
        const undeleted = lines.find(isNotDeleted);
        if (undeleted !== undefined) {
            flaw(`some files that the source no longer has could not be deleted from the copy: ${sanitize(undeleted)}`);
        }
        if (params.staging === undefined && notAllDeleted) {
            flaw("part of the source could not be read, so the copy may still have files that the source no longer has");
        }
        // Only when it is the whole story: rsync also prints one of these for
        // every unreadable file, which is named above.
        const metadata = lines.find(isMetadataOnly);
        const wholeStory = skipped.length === 0 && damaged.size === 0 && undeleted === undefined;
        // It never prints this one about a file that it could not read.
        const refusal = lines.find(isAttributeRefused);
        if (refusal !== undefined || (metadata !== undefined && wholeStory)) {
            flaw(
                `${wholeStory ? "every file was copied, but some" : "some"} permissions, owners, times or attributes were not${wholeStory ? "" : " copied"}: ` +
                    sanitize(refusal ?? (metadata as string)) +
                    (refusal === undefined || params.staging === undefined ? "" : ". A file that has attributes takes its full size in every snapshot on this disk"),
            );
        }
        const ownersLost = fakeSuper === "refused";
        if (ownersLost) {
            flaw(
                "owners are not in this backup, and some permissions may not be: backupkit records them in extended attributes " +
                    "here, and the disk of the archive has none. The files themselves are not affected.",
            );
        }
        if (result.exitCode === 24) {
            params.log.debug("some files were deleted from the source while the backup was running");
        }
        // A pass that only adds keeps what the source deleted meanwhile, and that
        // can make up for a name that is missing. The disk merges names all the
        // same. But when this pass has named what the disk did not take, and
        // nothing shows that the source has lost anything, that is all.
        const told = merged === 0 && uncopied.unstorable.length > 0 && uncopied.unreadable.length + uncopied.vanished.length === 0;
        const nameless = Math.max(adding && surelyMerged && !told ? 1 : 0, merged);
        const incomplete = skipped.length > 0 || leftOut.size > 0 || nameless > 0;
        // Not a warning: that would be on every run from the first such file on.
        if (extras && params.staging === undefined && params.spec.rewritesNames === true && !incomplete && !notAllDeleted) {
            params.log.info(
                `${tooMany} ${tooMany === 1 ? "file or folder is" : "files or folders are"} still in the copy that the source does not have: ` +
                    "on this disk a mirror never deletes a name with an accent, an emoji or another sign that English does not have",
            );
        }
        if (nameless > 0) {
            params.log.warn(
                `${nameless} name${nameless === 1 ? " is" : "s are"} NOT in this backup: ${MERGED_NAMES}, and the source has such names. ` +
                    "Rename one of each pair, or, when it is the case that differs, use a case-sensitive disk (or disk image) for this backup.",
            );
        }
        return {
            // 24 is a success: the only files it leaves out are ones the
            // source no longer has either. Counting it as a warning put a
            // yellow line on every other backup of a live machine, which is
            // how people learn to stop reading them.
            // The same goes for an exit 23 that only says a file changed
            // while it was read: rsync copied it again, and got it right.
            status:
                incomplete || undeleted !== undefined || (params.staging === undefined && notAllDeleted) || metadata !== undefined || ownersLost
                    ? ("warning" as const)
                    : ("success" as const),
            attempts,
            stats,
            skippedFiles: [...notIntact, ...skipped.map((entry) => entry.path)].slice(0, SKIPPED_FILES_CAP),
            skippedCount: notIntact.length + skipped.length,
            mergedNames: nameless,
            flaws,
            stored: stats === null || stats.entries === 0 ? null : stats.entries - absent - nameless,
            storedFiles:
                stats === null || stats.entries === 0
                    ? null
                    : stats.entries - stats.folders - unopened - (uncopied.unstorable.length - uncopied.unmade),
            leftOut: [...leftOut, ...uncopied.unreadable, ...uncopied.vanished, ...uncopied.unstorable.filter((path) => path !== null), ...uncopied.blocked, ...uncopied.pipes, ...devices],
            // In a snapshot these are whole files: `leftovers` has seen to the others.
            extrasLeft: notAllDeleted || (params.staging === undefined && (undeleted !== undefined || params.spec.rewritesNames === true)),
            how,
        };
    };
    return withTransientRetry(
        pass,
        transferRetryPolicy(params.retryAttempts),
        params.log,
        "transfer",
        // Without this a stop lands in a backoff sleep of up to the 300 s cap,
        // long past any service unit's stop timeout, before the next attempt's
        // aborted-check would even run.
        params.signal,
    );
}

/** Whether the copy that `spec` makes has an ordinary file for every device, socket and pipe, with what it is in an attribute. */
function devicesAsFiles(spec: TransferSpec): boolean {
    return spec.fakeSuper === true && spec.options.preserveDevices;
}

/**
 * `spec` with what the disk of the copy does, for every rsync of one run. A disk at
 * the far end cannot be asked. Where a snapshot cannot have the owners themselves,
 * root records them in attributes too, as everybody else does.
 */
export async function fitToDisk(spec: TransferSpec): Promise<TransferSpec> {
    if (spec.dst.kind === "remote") {
        return spec;
    }
    const root = spec.mirror === undefined ? dirname(spec.dst.path) : spec.dst.path;
    await sweepProbes(root);
    const noOwners = spec.mirror === undefined && spec.options.preserveOwnership && (await ignoresOwners(root));
    return {
        ...spec,
        macReceiver: process.platform === "darwin",
        rewritesNames: await listsDecomposed(root),
        sidecars: await hasSidecar(root),
        ...((await lacksHardLinks(root)) ? { separateLinks: true } : {}),
        ...(noOwners ? { ignoresOwners: true, fakeSuper: true } : {}),
    };
}

/**
 * Delta estimation for the disk guard: one estimate-mode pass (same argv as
 * the transfer plus --dry-run, same --link-dest) whose stats2 block yields
 * "Total transferred file size" as the projected delta. Wrapped in the
 * control-path transient retry (3 attempts, 2 s/8 s) - a momentary blip never
 * skips a run - and tolerant of exit 23/24 (an unreadable file surfaces in
 * the real transfer, not here).
 */
export async function dryRunStats(params: {
    /** Absolute local rsync binary (from probeLocalRsync). */
    rsyncBin: string;
    /** The transfer spec (dst = the .partial endpoint, identical to the transfer pass). */
    spec: TransferSpec;
    /** Logger for the retry helper's per-attempt warns. */
    log: Logger;
    /** COMPLETE child env (exec semantics). Omit for exec's minimal default. */
    env?: Record<string, string>;
    /** Spawn function, injectable for tests. */
    execFn?: ExecFn;
    /** Count what is not in the snapshot before, also on a disk where an unchanged file has to be copied again. */
    compare?: boolean;
    /** Abort signal: set = start no further attempts. */
    signal?: AbortSignal;
}): Promise<RsyncStats> {
    const execFn = params.execFn ?? exec;
    const { dst, mirror, separateLinks } = params.spec;
    // Without hard links rsync copies an unchanged file out of the last snapshot. It counts that as nothing, and
    // every snapshot of an exFAT disk was a full one until the disk was. The same goes for each further name of a file.
    const copies = params.compare !== true && mirror === undefined && dst.kind === "local" && separateLinks === true;
    const argv = buildArgs(copies ? { ...params.spec, linkDestBase: null } : params.spec, "estimate");
    return withTransientRetry(
        async () => {
            // The stats come last, after a line for every socket in the source.
            const result = await execFn(params.rsyncBin, argv, { env: params.env, maxCapturedChars: TRANSFER_CAPTURE_CHARS, fewOf: ofEveryFile });
            const tail = sshStderrTail(result.stderr);
            const cls = classifyExit(result.exitCode, tail, result.stderr);
            if (!cls.promote) {
                throw new TransferError(`sizing up the changes failed: ${cls.message}`, {
                    exitCode: result.exitCode,
                    retriable: cls.retriable,
                    stderrTail: tail,
                });
            }
            // Its stats say "no files", which reads as an empty source, not as one that is not there.
            const gone = sourceGone(result.stderr);
            if (gone !== null) {
                throw new TransferError(describeRsyncStderr(sanitize(gone)) ?? sanitize(gone), {
                    exitCode: result.exitCode,
                    retriable: false,
                    stderrTail: tail,
                });
            }
            const stats = parseStats2(result.stdout, devicesAsFiles(params.spec));
            if (stats === null) {
                throw new TransferError("sizing up the changes produced no parsable rsync stats output", {
                    exitCode: result.exitCode,
                    retriable: false,
                    stderrTail: tail,
                });
            }
            return stats;
        },
        CONTROL_RETRY_POLICY,
        params.log,
        "sizing up the changes",
        params.signal,
    );
}

/**
 * The optional checksum pass after a transfer: rsync reads every file on both
 * sides again and lists what it would still change. Resolves with those that
 * mean a difference in content, sanitized - none means the copy matches.
 * Rejects when the comparison itself did not finish: that says nothing about
 * the copy, and a dropped link used to be reported as "differences found".
 *
 * What the transfer already reported as missing is left out here. Counting it
 * as a difference meant that one unreadable file and `verify` together never
 * produced a backup at all.
 *
 * Nor is a file in the copy that this user may not read back: one of mode `0000` from a
 * server where the account of the source may read it. rsync could not open it either, and said that it differs.
 */
export async function verifyTransfer(params: {
    /** Absolute local rsync binary (from probeLocalRsync). */
    rsyncBin: string;
    /** The spec the transfer ran with. */
    spec: TransferSpec;
    /** What the transfer returned. */
    transferred: TransferResult;
    /** Logger for the retry helper's per-attempt warns. */
    log: Logger;
    /** COMPLETE child env (exec semantics). Omit for exec's minimal default. */
    env?: Record<string, string>;
    /** Abort signal: set = start no further attempts. */
    signal?: AbortSignal;
    /** Spawn function, injectable for tests. */
    execFn?: ExecFn;
}): Promise<Difference[]> {
    const execFn = params.execFn ?? exec;
    const { extrasLeft, how, leftOut } = params.transferred;
    const { dst } = params.spec;
    return withTransientRetry(
        async () => {
            const result = await withExcludeFile(leftOut, (excludeFile) =>
                execFn(params.rsyncBin, buildArgs({ ...params.spec, ...how, excludeFile }, "verify"), {
                    env: params.env,
                    // On an exFAT disk of a Mac there is a line in stdout as well for every file, about its `._name`.
                    maxCapturedChars: 4 * TRANSFER_CAPTURE_CHARS,
                    fewOf: ofEveryFile,
                }),
            );
            const tail = sshStderrTail(result.stderr);
            const cls = classifyExit(result.exitCode, tail, result.stderr);
            /** Give up on this pass: not everything was compared. */
            const unfinished = (why: string): never => {
                throw new TransferError(`checking the copy against the source did not finish: ${why}`, {
                    exitCode: result.exitCode,
                    retriable: cls.retriable,
                    stderrTail: tail,
                });
            };
            if (!cls.promote) {
                unfinished(cls.message);
            }
            if (result.truncated) {
                unfinished("rsync printed more than backupkit can read");
            }
            const unchecked = result.exitCode === 23 ? uncheckedBy(result.stderr) : null;
            if (unchecked !== null) {
                unfinished(describeRsyncStderr(sanitize(unchecked)) ?? sanitize(unchecked));
            }
            /**
             * Whether the line is about something the transfer knew it would leave
             * in the copy: rsync lists what is excluded here as extra. And what the
             * disk lists in its own way looks like one, whether it is or not. The disk
             * of a server can be one that does that, and nobody can ask it: one name
             * with an accent, and a push to such a Mac never was a backup.
             */
            const expected = (line: string): boolean => {
                const extra = extraPath(line);
                return (
                    extra !== null &&
                    (extrasLeft ||
                        ((params.spec.rewritesNames === true || dst.kind === "remote") && REWRITTEN.test(extra)) ||
                        leftOut.some((path) => extra === path || extra.startsWith(`${path}/`)))
                );
            };
            const listed = result.stdout.split("\n").map(parseDifference).filter((entry) => entry !== null) as Difference[];
            const changed = [...unreadableDifferences(result.stderr, params.spec.src.path, listed), ...listed.filter((entry) => !expected(entry.line))];
            const extras = changed.map((entry) => extraPath(entry.line)).filter((path) => path !== null);
            const madeByMac = dst.kind === "local" ? await sidecarsAmong(dst.path, extras) : new Set<string>();
            /** The changed files that nobody can compare. */
            const closed = new Set<Difference>();
            for (const entry of dst.kind === "local" ? changed : []) {
                const path = changedPath(entry.line);
                if (path !== null && (await isUnreadable(dst.path, path))) {
                    closed.add(entry);
                }
            }
            if (closed.size > 0) {
                const names = [...closed].slice(0, 5).map(({ name }) => sanitize(name));
                params.log.warn(
                    `${closed.size} file${closed.size === 1 ? "" : "s"} in the copy could not be checked, because you may not read ` +
                        `${closed.size === 1 ? "it" : "them"}: ${names.join(", ")}${closed.size > 5 ? ", ..." : ""}`,
                );
            }
            return changed
                .filter((entry) => !closed.has(entry) && !madeByMac.has(extraPath(entry.line) ?? ""))
                .map((entry) => ({ ...entry, line: sanitize(entry.line), name: sanitize(entry.name) }));
        },
        CONTROL_RETRY_POLICY,
        params.log,
        "checking the copy",
        params.signal,
    );
}
