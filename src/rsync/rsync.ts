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

import { exec, type ExecOptions, type ExecResult } from "../exec/exec.js";
import { SshError, TransferError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { CONTROL_RETRY_POLICY, transferRetryPolicy, withTransientRetry } from "../shared/retry.js";
import { sanitize } from "../shared/sanitize.js";
import { describeTransientSshStderr, sshStderrTail } from "../ssh/classify.js";
import { buildArgs, type TransferSpec } from "./internal/args.js";
import {
    classifyExit,
    damagedFiles,
    DELETIONS_STOPPED,
    deletionsStopped,
    deletionSwitchedOff,
    describeRsyncStderr,
    type ExitClass,
    extraPath,
    isMetadataOnly,
    isNotDeleted,
    readableName,
    sawVanished,
    type SkippedPath,
    skippedPaths,
    sourceGone,
    spoiledBy,
    uncheckedBy,
    uncopiedPaths,
} from "./internal/classify.js";
import { mergedNames, withExcludeFile } from "./internal/local-files.js";
import { parseStats2, type RsyncStats } from "./internal/stats.js";

export { buildArgs, type BuildMode, type TransferOptions, type TransferSpec } from "./internal/args.js";
export { classifyExit, type ExitClass, type ExitClassification } from "./internal/classify.js";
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

/** The cache key for one probe: the connection identity plus the binary being probed. */
function probeCacheKey(identity: string, remoteRsyncBin: string | null): string {
    return `${identity}\0${remoteRsyncBin ?? ""}`;
}

/** Drop every cached remote probe result (tests, and nothing else, need this). */
export function clearRemoteVersionCache(): void {
    remoteVersionCache.clear();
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
    const fix = `install rsync >= ${RSYNC_VERSION_FLOOR} on the remote, or point rsync.remoteRsyncBin at one`;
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
        if (result.exitCode === 127) {
            refuse(`${bin} not found on ${params.identity} - ${fix}`);
        }
        if (result.exitCode !== 0) {
            refuse(`${bin} --version failed on ${params.identity} (exit ${result.exitCode}) - ${fix}`);
        }
        return judgeVersionBanner(`${bin} on ${params.identity}`, result.stdout, fix);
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
    /** Every source path that is known not to be in the copy, for `verifyTransfer`. */
    leftOut: string[];
    /** Whether the copy (a mirror) still holds files the source no longer has, also for `verifyTransfer`. */
    extrasLeft: boolean;
}

/** Extra passes one run spends on leaving out files that could not be read or not be copied intact. */
const MAX_REPAIRS = 3;

/**
 * How much of a transfer's stderr is kept (exec's default is 1 MiB). The whole
 * of it decides whether an exit 23 may be saved: a source with thousands of
 * unreadable files pushed the one line that said "disk full" out of the window.
 */
const TRANSFER_CAPTURE_CHARS = 16 * 1024 * 1024;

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
     * backup. So an exit 23 after an interruption runs once more WITHOUT the
     * files it could not read, which deletes what was left of them; when it
     * says anything else, the backup starts over from an empty directory.
     *
     * Files that VANISHED during a pass always get a second one. If it was a
     * temp file, the second pass deletes its leftover and ends clean; if it was
     * the source disk being unplugged (6 files of 212 copied, same exit code),
     * the second pass finds the source gone or empty and nothing is saved.
     *
     * A mirror has no staging directory and omits this: its destination is live,
     * and a second `--delete` pass over a source that just lost files is the one
     * thing its collapse guard exists to prevent. It calls `recheck` instead.
     */
    staging?: {
        /** True when the directory already held an earlier run's unfinished transfer. */
        resumed: boolean;
        /** Empty the directory. */
        discard: () => Promise<void>;
    };
    /**
     * Mirror runs only: called before every attempt but the first, and after a
     * pass that lost files; throws when the source must not be mirrored any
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
    /** Whether the staging directory may hold half-written files of an interrupted pass. */
    let leftovers = params.staging?.resumed === true;
    /** Whether a pass that lost files has been repeated since the last interruption. */
    let settled = false;
    /** Source paths this run leaves out from now on: `damaged`, and unreadable ones that may have a leftover. */
    const leftOut = new Set<string>();
    /**
     * Vanished files that may have a leftover, left out as well: a file that is
     * deleted and created again all the time can be listed and gone in every
     * pass, and what an interrupted one left of it was then saved. Nothing is
     * missing without them, so they do not make the run a warning.
     */
    const vanished = new Set<string>();
    /** Files rsync could not copy intact; see `damagedFiles`. */
    const damaged = new Set<string>();
    /** Unreadable paths reported by a pass before this one, which no longer mentions them. */
    const unread: SkippedPath[] = [];
    /** What the completed passes before this one copied: the last pass alone would report "nothing changed". */
    const copied = { files: 0, bytes: 0 };
    /** The most files a pass has found in the source. */
    let mostFiles = 0;
    /** Passes repeated because of `leftOut` - bounded, or files failing one after another would never end. */
    let repairs = 0;

    /** One pass, repeated at once while its result may not be used as it is. */
    const pass = async (): Promise<TransferResult> => {
        if (params.signal?.aborted === true) {
            throw new TransferError("transfer aborted", { exitCode: null, retriable: false, stderrTail: "" });
        }
        if (attempts.length > 0) {
            await params.recheck?.();
        }
        // An exclude, because `--delete-excluded` then also REMOVES what an
        // earlier pass left of it.
        const result = await withExcludeFile([...leftOut, ...vanished], (excludeFile) =>
            execFn(params.rsyncBin, buildArgs({ ...params.spec, excludeFile }, "transfer"), {
                env: params.env,
                maxCapturedChars: TRANSFER_CAPTURE_CHARS,
            }),
        );
        const tail = sshStderrTail(result.stderr);
        const cls = classifyExit(result.exitCode, tail);
        attempts.push({ exitCode: result.exitCode, class: cls.class, durationMs: result.durationMs, stderrTail: tail });

        /** End the run without a backup. */
        const refuse = (message: string): never => {
            throw new TransferError(message, { exitCode: result.exitCode, retriable: false, stderrTail: tail });
        };
        /** The same, on the rsync line that decided it. */
        const refuseLine = (line: string): never => refuse(describeRsyncStderr(sanitize(line)) ?? sanitize(line));
        /** Empty the staging directory: nothing an earlier pass left there can be trusted. */
        const startOver = async (): Promise<void> => {
            await params.staging?.discard();
            leftovers = false;
            settled = false;
            vanished.clear();
            copied.files = 0;
            copied.bytes = 0;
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
            leftovers = params.staging !== undefined;
            settled = false;
            throw new TransferError(cls.message, {
                exitCode: result.exitCode,
                retriable: cls.retriable,
                stderrTail: tail,
            });
        }
        if (result.exitCode === 23 && result.truncated) {
            refuse("rsync reported more problems than backupkit can read, so it cannot tell what is missing - exclude the unreadable directories");
        }
        // Before anything that empties the staging directory: an unplugged disk
        // must not cost the data an interrupted run already sent.
        const gone = sourceGone(result.stderr);
        if (gone !== null) {
            refuseLine(gone);
        }
        if (params.staging === undefined) {
            if (deletionsStopped(result.stderr)) {
                throw new TransferError(DELETIONS_STOPPED, { exitCode: result.exitCode, retriable: true, stderrTail: tail });
            }
            // One deleted folder, or the whole disk: only another look can tell.
            if (sawVanished(result.stderr)) {
                await params.recheck?.();
            }
        }
        const uncopied = uncopiedPaths(result.stderr, params.spec.src.path);
        const stats = parseStats2(result.stdout);
        if (stats !== null) {
            // The mount point of an unplugged disk is an ordinary empty
            // directory: this pass would end clean and save next to nothing.
            if (stats.totalFiles < (mostFiles - leftOut.size) / 2) {
                refuse(
                    `the source had ${mostFiles} files when this backup started and has ${stats.totalFiles} now - was its disk unplugged? Nothing was saved`,
                );
            }
            mostFiles = Math.max(mostFiles, stats.totalFiles);
            // rsync counts a file before it tries to open it.
            const unopened = result.stderr.match(/^rsync: (\[sender\] )?send_files failed to open /gm)?.length ?? 0;
            stats.filesTransferred = Math.max(0, stats.filesTransferred - unopened) + copied.files;
            stats.totalTransferredSize += copied.bytes;
            copied.files = stats.filesTransferred;
            copied.bytes = stats.totalTransferredSize;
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
            leftovers = true;
            return pass();
        }
        if (leftovers && result.exitCode !== 0) {
            const added = uncopied.unreadable.filter((path) => !leftOut.has(path));
            const lost = uncopied.vanished.filter((path) => !vanished.has(path));
            // A read error stops rsync from deleting, so what is left of a file
            // that no longer exists may still be there.
            const again = added.length > 0 || lost.length > 0 || deletionSwitchedOff(result.stdout);
            const stuck = uncopied.unreadable.length > 0 && added.length === 0;
            if (uncopied.unclear || stuck || (again && repairs >= MAX_REPAIRS)) {
                params.log.warn(
                    "some files could not be copied after an interrupted transfer - starting this backup over, so no half-copied file ends up in it",
                );
                await startOver();
                return pass();
            }
            if (again) {
                repairs += 1;
                added.forEach((path) => leftOut.add(path));
                lost.forEach((path) => vanished.add(path));
                unread.push(...(added.length > 0 ? skippedPaths(result.stderr) : []));
                return pass();
            }
        }
        if (params.staging !== undefined && !settled && (result.exitCode === 24 || sawVanished(result.stderr))) {
            settled = true;
            return pass();
        }
        const lines = result.exitCode === 23 ? result.stderr.split("\n").map((line) => line.trim()) : [];
        const spoiled = result.exitCode === 23 ? spoiledBy(result.stderr, params.staging === undefined) : null;
        if (spoiled !== null) {
            refuseLine(spoiled);
        }

        const skipped = [...unread, ...(result.exitCode === 23 ? skippedPaths(result.stderr) : [])];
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
            params.log.warn(
                (one
                    ? `could not read ${shown}, so it is not in this backup. `
                    : `could not read ${skipped.length} paths, so they are not in this backup: ${shown}${more}. `) +
                    `Check that ${one ? "it exists and is readable" : "they exist and are readable"}, or add ${one ? "it" : "them"} to this target's exclude list.`,
            );
        }
        const undeleted = lines.find(isNotDeleted);
        if (undeleted !== undefined) {
            params.log.warn(`some files that the source no longer has could not be deleted from the copy: ${sanitize(undeleted)}`);
        }
        const nothingDeleted = params.staging === undefined && deletionSwitchedOff(result.stdout);
        if (nothingDeleted) {
            params.log.warn("part of the source could not be read, so files that it no longer has were NOT deleted from the copy this time");
        }
        // Only when it is the whole story: rsync also prints one of these for
        // every unreadable file, which is named above.
        const metadata = lines.find(isMetadataOnly);
        if (metadata !== undefined && skipped.length === 0 && damaged.size === 0 && undeleted === undefined) {
            params.log.warn(`every file was copied, but some permissions, owners, times or attributes were not: ${sanitize(metadata)}`);
        }
        if (result.exitCode === 24) {
            params.log.debug("some files were deleted from the source while the backup was running");
        }
        // Files this pass reported as not copied are in rsync's count, not on the disk.
        const absent = uncopied.vanished.length + lines.filter((line) => line.startsWith("rsync: ")).length;
        const merged = stats === null || params.spec.dst.kind === "remote" ? 0 : await mergedNames(params.spec.dst.path, stats.entries - absent);
        if (merged > 0) {
            params.log.warn(
                `${merged} name${merged === 1 ? " is" : "s are"} NOT in this backup: the disk it is on treats upper and lower case as the same, ` +
                    "and the source has names that differ in nothing else. Use a case-sensitive disk (or disk image) for this backup.",
            );
        }
        const incomplete = skipped.length > 0 || leftOut.size > 0 || merged > 0;
        return {
            // 24 is a success: the only files it leaves out are ones the
            // source no longer has either. Counting it as a warning put a
            // yellow line on every other backup of a live machine, which is
            // how people learn to stop reading them.
            // The same goes for an exit 23 that only says a file changed
            // while it was read: rsync copied it again, and got it right.
            status: incomplete || undeleted !== undefined || nothingDeleted || metadata !== undefined ? ("warning" as const) : ("success" as const),
            attempts,
            stats,
            skippedFiles: [...notIntact, ...skipped.map((entry) => entry.path)].slice(0, SKIPPED_FILES_CAP),
            skippedCount: notIntact.length + skipped.length,
            mergedNames: merged,
            leftOut: [...leftOut, ...vanished, ...uncopied.unreadable, ...uncopied.vanished],
            extrasLeft: params.staging === undefined && (undeleted !== undefined || nothingDeleted),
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
}): Promise<RsyncStats> {
    const execFn = params.execFn ?? exec;
    const argv = buildArgs(params.spec, "estimate");
    return withTransientRetry(
        async () => {
            // The stats come last, after a line for every socket in the source.
            const result = await execFn(params.rsyncBin, argv, { env: params.env, maxCapturedChars: TRANSFER_CAPTURE_CHARS });
            const tail = sshStderrTail(result.stderr);
            const cls = classifyExit(result.exitCode, tail);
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
            const stats = parseStats2(result.stdout);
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
    );
}

/**
 * The optional checksum pass after a transfer: rsync reads every file on both
 * sides again and lists what it would still change. Resolves with the lines
 * that mean a difference in content, sanitized - none means the copy matches.
 * Rejects when the comparison itself did not finish: that says nothing about
 * the copy, and a dropped link used to be reported as "differences found".
 *
 * What the transfer already reported as missing is left out here. Counting it
 * as a difference meant that one unreadable file and `verify` together never
 * produced a backup at all.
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
}): Promise<string[]> {
    const execFn = params.execFn ?? exec;
    return withTransientRetry(
        async () => {
            const result = await withExcludeFile(params.transferred.leftOut, (excludeFile) =>
                execFn(params.rsyncBin, buildArgs({ ...params.spec, excludeFile }, "verify"), {
                    env: params.env,
                    maxCapturedChars: TRANSFER_CAPTURE_CHARS,
                }),
            );
            const tail = sshStderrTail(result.stderr);
            const cls = classifyExit(result.exitCode, tail);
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
            const { leftOut, extrasLeft } = params.transferred;
            /** Whether the line is about something the transfer knew it would leave in the copy: rsync lists what is excluded here as extra. */
            const expected = (line: string): boolean => {
                const extra = extraPath(line);
                return extra !== null && (extrasLeft || leftOut.some((path) => extra === path || extra.startsWith(`${path}/`)));
            };
            return result.stdout
                .split("\n")
                .filter((line) => isContentChange(line) && !expected(line))
                .map((line) => sanitize(line.trim()));
        },
        CONTROL_RETRY_POLICY,
        params.log,
        "checking the copy",
        params.signal,
    );
}

/**
 * Whether an `--itemize-changes` line is about content or existence: transfers
 * (`>`/`<`), creations/changes (`c`), hardlink changes (`h`), and deletions
 * (`*deleting`). Attribute-only lines start with `.`.
 */
function isContentChange(line: string): boolean {
    return /^[<>ch*]/.test(line);
}
