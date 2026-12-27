/**
 * Shared CLI plumbing: the injectable dependency seam every command receives,
 * the structural engine type (so tests can substitute a fake engine), the
 * usage-error class that maps to exit code 64, the parseArgs wrapper that
 * turns unknown flags into usage errors listing the valid ones, and the
 * target-name validation shared by every command taking positional targets.
 */

import { join } from "node:path";
import { parseArgs } from "node:util";

import { SYSTEM_CONFIG_DIR } from "../../config/config.js";
import type { ResolvedConfig } from "../../config/types.js";
import type { ExecOptions, ExecResult } from "../../exec/exec.js";
import type {
    CheckOptions,
    CheckReport,
    PruneReport,
    RestoreOptions,
    RestoreReport,
    RunReason,
    RunReport,
    TargetStatus,
    TargetUnlockReport,
} from "../../engine/types.js";
import { describeError } from "../../shared/errors.js";
import { pasteable } from "../../ssh/internal/quote.js";
import type { LoggerOptions } from "../../shared/logger.js";
import { CLOCK_SLACK_MS, describeLastSuccess, firstFew, formatBytes, formatDuration } from "../../shared/format.js";
import type { SnapshotInfo } from "../../snapshots/types.js";

/** The exec/ spawn function shape used by the service/logs passthroughs. */
export type ExecFn = (bin: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/**
 * The structural subset of `Backupkit` the CLI consumes. Commands depend on
 * this shape, never the class, so tests inject a plain fake object.
 */
export interface EngineLike {
    /** Ensure agent + keys + permission checks; `serviceMode` refuses passphrase-protected keys, `requireKeys` makes any remote that cannot be used fatal at a TTY. */
    preflight(options?: { serviceMode?: boolean; requireKeys?: boolean }): Promise<void>;
    /** Run every due target once (or the named subset); `quietFailures` leaves the per-target ERROR console lines to the caller's own report. */
    run(options?: { targets?: string[]; force?: boolean; dryRun?: boolean; quietFailures?: boolean }): Promise<RunReport>;
    /** Foreground scheduler loop; resolves after stop() completes. */
    start(): Promise<void>;
    /** Graceful stop: abort in-flight work and end the loop. */
    stop(): Promise<void>;
    /** One row per target: last snapshot, next due, last result, failures, lock state. With `onError`, one that cannot be read has no row. */
    status(options?: { targets?: string[]; onError?: (error: unknown) => void }): Promise<TargetStatus[]>;
    /** List complete snapshots, oldest first. */
    listSnapshots(options?: { targets?: string[] }): Promise<SnapshotInfo[]>;
    /** Copy one snapshot ("latest" accepted) to a non-existent output path; `dryRun` only reports what it would write. */
    restore(options: RestoreOptions): Promise<RestoreReport>;
    /** Apply retention now. */
    prune(options?: { targets?: string[]; dryRun?: boolean; force?: boolean }): Promise<PruneReport>;
    /** Clear a leaked destination lock; a live lock needs `force`. */
    unlock(options?: { targets?: string[]; force?: boolean }): Promise<TargetUnlockReport[]>;
    /** Validate config, probe binaries and hosts, produce jail-line data; `onProgress` streams each part as it settles. */
    check(options?: CheckOptions): Promise<CheckReport>;
}

/** The loaded config plus the engine constructed over it. */
export interface CliContext {
    /** The fully resolved config. */
    config: ResolvedConfig;
    /** The engine over that config. */
    engine: EngineLike;
}

/**
 * The ` --config <path>` that a command printed for somebody to run needs, or
 * nothing for the two files that a root service finds by itself. Not for any other
 * one next to them: `service start` then changed the service to `config.jsonc`.
 */
export function configFlag(configPath: string): string {
    const found = ["config.jsonc", "config.json"].map((name) => join(SYSTEM_CONFIG_DIR, name)).includes(configPath);
    return found ? "" : ` --config ${pasteable(configPath)}`;
}

/**
 * `configFlag` for a command that got its config from `--config`, from
 * `$BACKUPKIT_CONFIG`, which sudo does not pass on, or from the home of this
 * user, where root does not look. Without it the printed command looks for a
 * config of its own, and may install another one.
 */
export function givenConfigFlag(configArg: string | undefined, deps: Pick<CliDeps, "env" | "configPath">): string {
    const given = configArg ?? (deps.env.BACKUPKIT_CONFIG || undefined);
    try {
        return configFlag(deps.configPath(configArg));
    } catch {
        // None at all: the printed command says so itself.
        return given === undefined ? "" : configFlag(given);
    }
}

/** Filesystem seam for the service/init commands (fake-able; tests never touch /etc). */
export interface FileOps {
    /** True when a filesystem entry exists at the path. */
    exists(path: string): boolean;
    /** Read a UTF-8 text file. */
    read(path: string): string;
    /** Write a UTF-8 text file, optionally with an explicit mode. */
    write(path: string, content: string, mode?: number): void;
    /** Remove a file if it exists (no error when absent). */
    remove(path: string): void;
    /** Create a directory recursively, optionally with an explicit mode. */
    mkdir(path: string, mode?: number): void;
    /** Set a file's mode exactly (unlike write()'s mode, not masked by umask). */
    chmod(path: string, mode: number): void;
    /** The permission bits of the file at the path. */
    mode(path: string): number;
    /** Atomically rename `from` to `to`, replacing an existing `to`. */
    rename(from: string, to: string): void;
}

/**
 * How the engine a command builds should talk to the terminal. The default -
 * pass nothing - is the right answer for every interactive verb: human log
 * lines, everything shown.
 */
export interface LoadContextOptions {
    /**
     * This process IS the installed service (`backupkit daemon`), whose
     * "console" is journald/launchd - keep the machine log format there, so
     * timestamps and `key=value` fields survive into the system log.
     */
    service?: boolean;
    /**
     * This command prints its own per-target failure report, so the engine's
     * error-level console lines are suppressed (the log file still gets them).
     * Without this, `backupkit run` printed each failure twice: once as an
     * ERROR line and once as `<target>: FAILED - <the same sentence>`.
     */
    printsFailures?: boolean;
    /**
     * This command keeps running and is read later (`backupkit start`): put the
     * time on every log line. "FAILED" with no date is what a person coming
     * back to the terminal after a week cannot place.
     */
    longRunning?: boolean;
    /** Stdout is for one JSON document (`--json`): log lines that go there otherwise go to stderr. */
    json?: boolean;
}

/**
 * The engine's console log style for one command's options - the single place
 * that decides who is reading backupkit's log lines.
 *
 * `undefined` means "leave the Logger's defaults alone", which is the machine
 * format: that is what the service wants, because its console IS the journal.
 * Everything else is a person at a terminal.
 */
export function logStyleFor(options?: LoadContextOptions): Pick<LoggerOptions, "human" | "timestamps" | "consoleMute" | "stdout"> | undefined {
    if (options?.service === true) {
        return undefined;
    }
    return {
        human: true,
        timestamps: options?.longRunning === true,
        consoleMute: options?.printsFailures === true ? ["error"] : undefined,
        stdout: options?.json === true ? process.stderr : undefined,
    };
}

/** Everything a CLI command needs from the outside world - injectable for tests. */
export interface CliDeps {
    /** Write one line to stdout (newline appended). */
    stdout(line: string): void;
    /** Write one line to stderr (newline appended). */
    stderr(line: string): void;
    /** Platform discriminator ("linux" | "darwin" | other). */
    platform: string;
    /** Effective uid, or null when unavailable (non-POSIX). */
    euid: number | null;
    /** Process environment seam. */
    env: Record<string, string | undefined>;
    /** Spawn function - always exec/'s `exec` in production (the choke point). */
    execFn: ExecFn;
    /** Filesystem operations for service/init. */
    files: FileOps;
    /** Absolute path of the node binary (ExecStart / ProgramArguments). */
    nodeBin: string;
    /** Absolute path of this CLI entry script (ExecStart / ProgramArguments). */
    cliPath: string;
    /** Package version for --version. */
    version: string;
    /** True after loadContext saw `logging.level: "debug"` - enables stack traces on stderr. */
    debugEnabled: boolean;
    /** The absolute path of the config that `loadContext` would load. Throws when there is none. */
    configPath(configArg?: string): string;
    /** Load config (honoring --config / $BACKUPKIT_CONFIG) and build the engine. */
    loadContext(configArg?: string, options?: LoadContextOptions): CliContext;
    /** Register SIGINT/SIGTERM to call `stop` once; a second signal exits 1 immediately. */
    wireSignals(stop: () => Promise<void>): void;
}

/** Bad CLI usage (unknown flag, subcommand, or target name) - exit code 64. */
export class UsageError extends Error {
    /** Construct a usage error with its human message. */
    constructor(message: string) {
        super(message);
        this.name = "UsageError";
    }
}

/** One flag definition for `parseFlags`. */
export interface FlagSpec {
    /** parseArgs option type. */
    type: "boolean" | "string";
    /** Optional single-character short form (e.g. "f" for -f). */
    short?: string;
}

/** The parsed outcome of one command line. */
export interface ParsedFlags {
    /** Flag values keyed by long name. */
    values: Record<string, string | boolean | undefined>;
    /** Positional arguments in order. */
    positionals: string[];
}

/**
 * Parse a command's argv with node:util parseArgs (strict): `--flag value`
 * and `--flag=value` both accepted, unknown flags become a UsageError that
 * lists the command's valid flags. Every command implicitly accepts -h/--help.
 */
export function parseFlags(argv: string[], flags: Record<string, FlagSpec>, allowPositionals: boolean): ParsedFlags {
    const options: Record<string, { type: "boolean" | "string"; short?: string }> = {
        help: { type: "boolean", short: "h" },
    };
    for (const name of Object.keys(flags)) {
        options[name] = flags[name];
    }
    try {
        const { values, positionals } = parseArgs({ args: argv, options, allowPositionals, strict: true });
        return { values: values as Record<string, string | boolean | undefined>, positionals };
    } catch (error) {
        // parseArgs capitalizes ("Unknown option '--nope'"), which reads as a
        // second sentence start right after this CLI's own `Error: ` prefix.
        // Every other message backupkit prints begins lower-case.
        // Only its first sentence: the next ones are on lines of their own.
        const first = describeError(new Error((error as Error).message.split("\n")[0])).split(/\.(?:\s|$)/)[0];
        const lowered = first.charAt(0).toLowerCase() + first.slice(1);
        const valid = Object.keys(options)
            .map((name) => `--${name}`)
            .join(", ");
        throw new UsageError(`${lowered} (valid flags: ${valid})`);
    }
}

/**
 * Validate positional target names against the configured targets. Returns
 * undefined for "all targets" when none were given; an unknown name is a
 * UsageError (exit 64) listing the configured names.
 */
export function selectTargets(positionals: string[], config: ResolvedConfig): string[] | undefined {
    if (positionals.length === 0) {
        return undefined;
    }
    const known = new Set(config.targets.map((target) => target.name));
    for (const name of positionals) {
        if (!known.has(name)) {
            throw new UsageError(`unknown target "${name}" (configured: ${[...known].join(", ")})`);
        }
    }
    return positionals;
}

/**
 * "1 target", "2 targets" - a count with its noun, pluralised. Every CLI line
 * that reports a count goes through this instead of writing "target(s)": a
 * person reading "1 problem(s) above need fixing" is reading a template that
 * was never finished, and that is the whole impression the message leaves.
 * `plural` is for the irregulars; the default is the English "+s".
 */
export function count(n: number, singular: string, plural: string = `${singular}s`): string {
    return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * How long ago something happened, as a person reads it - "20h ago",
 * "3d 4h ago", or a caller-chosen word for "it never did".
 *
 * The status table shows RELATIVE times where the persisted data is absolute,
 * and that is the whole point: its columns answer "are my backups current" and
 * "when does this run next", and an absolute timestamp makes the reader do the
 * arithmetic that IS the question. The exact instants stay in `--json`.
 *
 * A timestamp in the FUTURE never gives a negative age: within an ordinary
 * clock correction it is "just now", further ahead a clock was wrong and the
 * column says so - "just now" there read as a backup made today.
 */
export function timeAgo(iso: string | null, now: Date, never = "never"): string {
    if (iso === null) {
        return never;
    }
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) {
        return "-";
    }
    const elapsed = now.getTime() - at.getTime();
    if (elapsed < -CLOCK_SLACK_MS) {
        return "in the future";
    }
    return elapsed <= 0 ? "just now" : `${formatDuration(elapsed)} ago`;
}

/**
 * How long until something is scheduled to happen - "in 12h", "in 3d 4h", or
 * "due now" for a time already passed.
 *
 * The twin of `timeAgo`, and separate from it precisely because the two
 * disagree about which direction is impossible: a past due time is ORDINARY
 * (the target is waiting for the next tick, at most 30 s away) where a future
 * success is a broken clock. Folding them into one signed formatter would have
 * to pick one of those readings and be wrong about the other.
 */
export function timeUntil(iso: string | null, now: Date, never = "-"): string {
    if (iso === null) {
        return never;
    }
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) {
        return "-";
    }
    const remaining = at.getTime() - now.getTime();
    // Under a second is now: `start` printed "Next backup in 2ms".
    return remaining < 1000 ? "due now" : `in ${formatDuration(remaining)}`;
}

/**
 * The "here is what happens next" line both scheduler entry points print
 * under their started line: ONE sentence naming the soonest backup.
 *
 * `daemon` already argued the case for its start/stop lines: without them a
 * healthy daemon is indistinguishable from one that died during preflight.
 * The same holds one step further in. A scheduler with nothing due for six
 * hours prints nothing for six hours, and a person watching it has no way to
 * tell that from a wedged one - short of reading the config and working out
 * the window arithmetic themselves.
 *
 * That is the whole job, and one fact does it. This used to be a table:
 *
 * ```
 * TARGET                                       NEXT DUE
 * persistance@personal-backup-server           in 11h 10m
 * persistance-snapshot@personal-backup-server  in 11h 10m
 * ```
 *
 * Three lines and two columns for one thing, in a CLI whose every other line
 * is a sentence - and targets sharing one schedule, the ordinary config,
 * always agree, so the second column was one value repeated. The per-target
 * breakdown is `backupkit status`, which exists, is read-only, and is where a
 * person goes when they want it. Here the SOONEST time answers the question
 * the block is for; the rest is a table nobody opened a scheduler to read.
 *
 * The line names the target only when it refers to one in particular - a
 * single scheduled target, or the soonest of several that disagree - and adds
 * a failure count only then too, because a time pushed out by backoff
 * otherwise reads as a wrong schedule.
 */
export async function schedulePreview(engine: CliContext["engine"], now: Date = new Date()): Promise<string[]> {
    const rows = await engine.status();
    const scheduled = rows.filter((row): row is TargetStatus & { nextDueAt: string } => row.nextDueAt !== null);
    if (scheduled.length === 0) {
        return [];
    }
    const soonest = scheduled.reduce((earliest, row) =>
        new Date(row.nextDueAt).getTime() < new Date(earliest.nextDueAt).getTime() ? row : earliest,
    );
    // `timeUntil` yields "in 11h 10m" or "due now", both of which finish the
    // sentence on their own - and "-" for a timestamp it cannot parse, which
    // is no sentence at all. The preview is a convenience; it stays silent
    // rather than printing a shrug.
    const when = timeUntil(soonest.nextDueAt, now);
    if (when === "-") {
        return [];
    }
    // As the line says it: three that were all due now differed by a millisecond.
    const agree = scheduled.every((row) => timeUntil(row.nextDueAt, now) === when);
    const named = scheduled.length === 1 || !agree;
    const who = named
        ? scheduled.length === 1
            ? ""
            : ` - ${soonest.target}, the soonest of ${count(scheduled.length, "target")}`
        : ` - ${scheduled.length === 2 ? "both targets" : `all ${scheduled.length} targets`}`;
    // Only on a line that names ONE target: hung off "all 3 targets" it would
    // claim every one of them is failing.
    const failing = named && soonest.consecutiveFailures > 0 ? ` (after ${count(soonest.consecutiveFailures, "failure")} in a row)` : "";
    return [`Next backup ${when}${who}${failing}.`];
}

/**
 * Plain English for each machine-readable skip/failure `reason`. A person
 * reading `skipped db - window` learns nothing; the reason codes stay in the
 * persisted reports and in `--json`, and this is the only place they are
 * turned into a sentence for a terminal.
 *
 * Typed `Record<RunReason, string>` so the two cannot drift: adding a reason
 * without a sentence for it fails `npm run typecheck`. It drifted while it was
 * keyed by `string` - the engine emitted `due-check-failed` and `run-threw`
 * and this map knew neither, so a person was shown the raw code. Reports
 * PERSISTED before a rename are still older than this map, which is why the
 * lookup keeps its fallback to the code itself rather than printing
 * "undefined".
 */
const REASON_TEXT: Record<RunReason, string> = {
    window: "already backed up in this schedule window",
    "disk-low": "not enough free disk space",
    "clock-skew": "this host's clock is behind the newest snapshot",
    "verify-failed": "the copy does not match the source",
    aborted: "the run was stopped before its turn",
    unfinished: "the run is not finished, or was killed",
    "dry-run": "dry run, nothing was written",
    "remote-unavailable": "could not reach the backup server",
    "destination-unavailable": "the destination folder cannot be used",
    "source-unavailable": "the source cannot be read",
    "config-changed": "the config was changed since backupkit read it",
    "content-collapse": "the source holds far fewer files than last time",
    "lock-held": "the archive is locked",
    backoff: "waiting after a failure",
    "due-check-failed": "could not read the archive to see whether a backup was due",
    "run-threw": "an unexpected error inside backupkit",
};

/** What a saved backup is missing, or "" when that is nothing. */
function skippedClause(target: RunReport["targets"][number]): string {
    const paths = target.skippedCount ?? target.skippedFiles.length;
    const merged = target.mergedNames ?? 0;
    const more = paths > 1 ? ` and ${paths - 1} more` : "";
    return (
        (paths === 0
            ? ""
            : ` - but ${count(paths, "path")} could not be read, so ${target.snapshot === null ? "the copy has at most an older version" : `${paths === 1 ? "it is" : "they are"} not in the backup`}: ${target.skippedFiles[0]}${more}`) +
        (merged === 0
            ? ""
            : ` - but ${count(merged, "name")} that ${merged === 1 ? "differs" : "differ"} from another only in upper and lower case or in how an accent is written ${merged === 1 ? "is" : "are"} not in the backup`)
    );
}

/**
 * One target's line: `<target>: <what happened>`, written as a sentence.
 *
 * Deliberately NOT a padded status column. `OK     web - 0 files copied, 0 B;
 * dry-run` made the reader decode a table to learn that nothing had happened,
 * and padding a word to seven characters is the kind of alignment that only
 * pays off in a table with more than one column. A sentence per target says
 * the same thing in the order a person asks it: which target, what happened
 * to it, and what is wrong if anything.
 */
function runLine(target: RunReport["targets"][number]): string {
    const name = target.target;
    const reason = target.reason === null ? null : (REASON_TEXT[target.reason] ?? target.reason);
    if (target.reason === "dry-run") {
        const does = [
            ...((target.stats?.deltaBytes ?? 0) > 0 ? [`copy about ${formatBytes(target.stats?.deltaBytes ?? 0)}`] : []),
            ...((target.stats?.deletedFiles ?? 0) > 0 ? [`delete ${target.stats?.deletedFiles} ${target.stats?.deletedFiles === 1 ? "file or folder" : "files and folders"} that the source does not have`] : []),
        ];
        const problem = target.error === null ? "" : `, and there is nothing to back up - ${target.error}`;
        return `${name}: ${problem === "" ? "" : "Warning: "}dry run, nothing was written${does.length === 0 ? "" : ` (a real run would ${does.join(" and ")})`}${problem}`;
    }
    // Undefined = the run was never recorded, so nothing looked it up.
    const lastSuccess =
        target.lastSuccessAt === undefined
            ? ""
            : ` - ${describeLastSuccess(target.lastSuccessAt === null ? null : new Date(target.lastSuccessAt), new Date(target.finishedAt))}`;
    if (target.status === "failed") {
        return `${name}: FAILED - ${target.error ?? reason ?? "no reason recorded"}${lastSuccess}`;
    }
    if (target.status === "aborted") {
        return `${name}: Warning: stopped before it finished, nothing was lost${lastSuccess}`;
    }
    if (target.status === "skipped") {
        return target.reason === "window"
            ? `${name}: skipped, ${reason}`
            : `${name}: Warning: NOT backed up, ${reason ?? "no reason recorded"}${target.error === null ? "" : ` (${target.error})`}${lastSuccess}`;
    }
    const into = target.snapshot === null ? "" : ` into snapshot ${target.snapshot}`;
    const label = target.status === "warning" ? "Warning:" : "Success:";
    // `run` mutes the engine's error lines, so what is wrong with a backup that
    // was saved anyway has to be on this one.
    const problem = target.error === null ? "" : ` - ${target.error}`;
    return `${name}: ${label} backed up${into}${skippedClause(target)}${problem}`;
}

/**
 * Print one line per target that needs reading and a closing summary; returns the
 * number of targets that should have been backed up and were not: failed,
 * stopped, or held back by a full disk or the wait after a failure. That last
 * group used to count as fine, so a cron wrapper got one exit 1 and then 0 on
 * every later run while nothing was saved. Shared by `run` (which exits 1 when
 * it is not 0) and by `start --force` (whose immediate pass reports the same way before the
 * scheduler takes over).
 *
 * The closing line counts WARNINGS as well as failures. "none failed" on its
 * own is true of a run that skipped an unreadable file and of a run that
 * copied everything, and those are not the same news: the first leaves data
 * out of the backup, and the reader has to be told so on the last line they
 * read, not only in a warning further up.
 */
export function printRunReport(report: RunReport, stdout: (line: string) => void): number {
    let skipped = 0;
    let dryRun = 0;
    let ok = 0;
    let failed = false;
    /** The targets that were saved with a problem, and those that were not saved. */
    const warned: string[] = [];
    const missed: string[] = [];
    for (const target of report.targets) {
        // A success was already logged the moment it finished. Repeating it
        // here only pads the rows that do need reading.
        if (target.status !== "success" || target.reason === "dry-run") {
            stdout(runLine(target));
        }
        if (target.status === "warning") {
            warned.push(target.target);
        } else if (target.status === "skipped" && target.reason === "window") {
            skipped += 1;
        } else if (target.status === "failed" || target.status === "skipped" || target.status === "aborted") {
            missed.push(target.target);
            failed ||= target.status === "failed";
        } else if (target.reason === "dry-run") {
            dryRun += 1;
        } else {
            ok += 1;
        }
    }
    // Always a closing line: with several targets the per-target rows scroll,
    // and "did the whole pass succeed?" is the one question the exit code
    // answers but a terminal full of rows does not.
    const total = report.targets.length;
    const behind = `${missed.length} of ${count(total, "target")} NOT backed up: ${firstFew(missed)}`;
    if (failed) {
        stdout(`FAILED - ${behind}. See above or run: backupkit status`);
        return missed.length;
    }
    const clauses = [
        missed.length === 0 ? null : behind,
        ok === 0 ? null : `${count(ok, "target")} backed up`,
        warned.length === 0 ? null : `${count(warned.length, "target")} backed up with problems (see above): ${firstFew(warned)}`,
        dryRun === 0 ? null : `${count(dryRun, "target")} checked, nothing written`,
        skipped === 0 ? null : `${skipped} skipped`,
    ].filter((clause) => clause !== null);
    // "Done." when there is nothing to be happy or worried about: a dry run, or
    // a pass in which every target was already covered.
    const label = warned.length > 0 || missed.length > 0 ? "Warning:" : ok > 0 ? "Success:" : "Done.";
    stdout(`${label} ${clauses.join(", ")}.`);
    return missed.length;
}

/**
 * Render rows as padEnd-aligned plain-text columns (no ANSI, greppable).
 * Column widths fit the widest cell including the header.
 */
export function alignRows(header: string[], rows: string[][]): string[] {
    const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
    const render = (row: string[]): string =>
        row
            .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] + 2)))
            .join("")
            .trimEnd();
    return [render(header), ...rows.map(render)];
}
