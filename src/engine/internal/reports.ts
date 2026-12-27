/**
 * Run-report persistence and the backoff derivation (spec section 6/8): one
 * JSON per run at `<stateDir>/runs/<target>/<runId>.<archive>.json`, written
 * atomically (tmp + rename, 0600), newest 50 kept per target and archive, and the last one about each other disk. There is no state file -
 * backoff counters, `lastResult`, and restart recovery all derive from these
 * reports. A report that reads fine but is unparseable/wrong-shaped is renamed
 * aside to `.corrupt` and ignored (treat as absent, never block). A report that
 * cannot be READ (permission, transient I/O) is left untouched - a read failure
 * is not corruption, and renaming it would destroy valid history.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describeError, SnapshotStoreError } from "../../shared/errors.js";
import { CLOCK_SLACK_MS } from "../../shared/format.js";
import type { Logger } from "../../shared/logger.js";
import { sanitize } from "../../shared/sanitize.js";
import { formatSnapshotName } from "../../shared/snapshot-name.js";
import type { RunStats, RunStatus, TargetRunReport } from "../types.js";

/** Reports already named as unreadable by this process, which reads them again for every line it logs. */
const reportedUnreadable = new Set<string>();

/** Reports kept per target - an order of magnitude more than the backoff derivation consumes. */
export const REPORTS_KEPT = 50;

/**
 * Content-collapse tripwire threshold: a run whose file count is below this
 * fraction of the previous run's is treated as a collapse.
 *
 * Why it exists: every transfer runs `--delete --force`, so a compromised source
 * that presents an empty (or selectively emptied) tree on each scheduled run
 * promotes empty snapshots, and retention - which selects purely on names and
 * counts - then ages the real history out bucket by bucket. That is the one way
 * a source can destroy its own archive despite the jail, and it contradicts the
 * README's promise that a compromised source cannot corrupt the archive.
 *
 * A MIRROR has no snapshot to fall back on, so the same threshold is applied
 * one step earlier there - to the pre-transfer estimate, refusing the run
 * outright - because "promote and skip retention" has no mirror equivalent: by
 * the time a mirror's transfer has run, the previous contents are already gone.
 * That is the same failure this wire exists for (a source that presents an empty
 * or emptied tree), reached by the shorter path: an unmounted volume, a
 * half-restored home directory, a compromised sender.
 *
 * ponytail: one flat halving, file count only, no per-target knob. rsync's
 * `--info=stats2` reports the transferred delta but never the tree's total size,
 * so bytes are not a usable signal here - the file count is. A halving is well
 * clear of normal churn; if a project legitimately halves its file count a
 * snapshot target loses one prune cycle (`backupkit prune --force` clears the backlog)
 * and a mirror target skips one run (`backupkit run --force <target>` performs
 * it, which is the operator confirming the shrink is real).
 */
export const COLLAPSE_FRACTION = 0.5;

/** The valid report statuses, for shape-checking files read back from disk. */
const STATUSES: readonly RunStatus[] = ["success", "warning", "failed", "skipped", "aborted"];

/** The run id for a run started at `start`: `<formatSnapshotName(start)>_<target>` (the snapshot codec, reused). */
export function runIdFor(start: Date, target: string): string {
    return `${formatSnapshotName(start)}_${target}`;
}

/** The report directory for one target: `<stateDir>/runs/<target>`. */
export function reportDir(stateDir: string, target: string): string {
    return join(stateDir, "runs", target);
}

/**
 * How the file name of a report ends: with eight characters that stand for its
 * archive. Two configs with a target of the same name can start it in the same
 * second, as cron does, and the one report then replaced the other. A target that
 * loses its reports has nothing for its guards to compare with.
 */
function fileSuffix(archive: string | undefined): string {
    return `${archive === undefined ? "" : `.${archiveKey(archive)}`}.json`;
}

/** The eight characters that stand for an archive, or for the place that a mirror goes to, in the name of a file. */
export function archiveKey(archive: string): string {
    return createHash("sha256").update(archive).digest("hex").slice(0, 8);
}

/** The file of a report. */
function fileOf(stateDir: string, report: TargetRunReport): string {
    return join(reportDir(stateDir, report.target), `${report.runId}${fileSuffix(report.archive)}`);
}

/**
 * Persist one target run report atomically: write a `.tmp` file (0600), rename
 * it over the final name, then rotate the directory down to the newest 50
 * reports (lexical order on the runId filename = chronological). Reports
 * dated after this one ENDED were written while the clock ran ahead, or it is
 * behind now. They are counted on their own: together with the others they would
 * push out every real one from here on, or be pushed out. Those about another
 * archive stay as well: the target of the same name in another config, run every
 * hour, pushed out all that the weekly one had to compare with. And so does the last one about each other disk that
 * takes turns at this destination (`lastElsewhere`).
 */
export async function writeTargetReport(stateDir: string, report: TargetRunReport): Promise<void> {
    const dir = reportDir(stateDir, report.target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const final = fileOf(stateDir, report);
    const tmp = `${final}.tmp`;
    await writeFile(tmp, JSON.stringify(report, null, 4) + "\n", { mode: 0o600 });
    await rename(tmp, final);
    // Both families rotate to the same depth. `.corrupt` files are kept for
    // forensics, but they are set aside by `readTargetReports` and nothing ever
    // removes them, so without their own pass a directory that keeps producing
    // unparseable reports grows without bound. A `.tmp` is what a run that was killed right there has left.
    const names = await readdir(dir);
    const own = [fileSuffix(undefined), fileSuffix(report.archive)].map((suffix) => `_${report.target}${suffix}`);
    const ended = formatSnapshotName(new Date(report.finishedAt));
    for (const suffixes of [own, [".json.corrupt"], [".json.tmp"]]) {
        for (const ahead of [false, true]) {
            const kept = names.filter((name) => suffixes.some((suffix) => name.endsWith(suffix)) && name.slice(0, ended.length) > ended === ahead).sort();
            const old = kept.splice(0, Math.max(0, kept.length - REPORTS_KEPT));
            const last = suffixes === own ? await lastElsewhere(dir, old, kept, report) : new Set<string>();
            for (const stale of old.filter((name) => !last.has(name))) {
                await rm(join(dir, stale), { force: true });
            }
        }
    }
}

/**
 * Those of the `old` reports in `dir`, oldest first, that are the last word on a folder that neither `report` nor one of the
 * `kept` ones is about. Two disks that were changed every week, with a backup every two hours: the one that came back was compared
 * with the snapshots of the other one, its own looked planted, and nothing on it was ever deleted again.
 *
 * A word on a folder is what was counted there (its history mark), or a run that ended there. The note that a run has
 * begun is neither: it names the folder of the disk that has just come back, with the mark of the other one. It took the place
 * of the last report about that disk before anything was compared with it, and then snapshots that somebody had put there were
 * no longer too many, and the real ones were deleted.
 */
async function lastElsewhere(dir: string, old: readonly string[], kept: readonly string[], report: TargetRunReport): Promise<Set<string>> {
    /** What a report is the word on: the folders that its mark and its run are about, without what was put in them. */
    const wordOn = (one: TargetRunReport): string[] =>
        [["counted", markOn(one)?.folder], ["ended", one.reason === "unfinished" ? undefined : one.folders?.[0]]]
            .filter(([, folder]) => Array.isArray(one.folders) && typeof folder === "string")
            .map(([what, folder]) => `${what} ${(folder as string).split(" ")[0]}`);
    const read = async (name: string): Promise<string[]> => readFile(join(dir, name), "utf8").then((text) => wordOn(JSON.parse(text) as TargetRunReport)).catch(() => []);
    const last = new Set<string>();
    const seen = new Set(wordOn(report));
    const unread = [...kept];
    for (const name of [...old].reverse()) {
        const words = await read(name);
        const isNews = (): boolean => words.some((word) => !seen.has(word));
        // The newest first, and no more than it takes: with one disk that is a look or two per run.
        while (isNews() && unread.length > 0) {
            (await read(unread.pop() as string)).forEach((word) => seen.add(word));
        }
        if (isNews() && last.size < FOLDERS_KEPT) {
            last.add(name);
        }
        words.forEach((word) => seen.add(word));
    }
    return last;
}

/** Whether `value` is absent, or an object with the text `name` and the number `count`, as the history fields have them. */
function isMark(value: unknown, name: string, count: string): boolean {
    const mark = (value ?? { [name]: "", [count]: 0 }) as Record<string, unknown>;
    return typeof mark[name] === "string" && typeof mark[count] === "number" && areNames(mark.strangers) && areNames(mark.others) && typeof (mark.folder ?? "") === "string";
}

/** Whether `value` is absent, or a list of names. */
function areNames(value: unknown): boolean {
    return value === undefined || (Array.isArray(value) && value.every((name) => typeof name === "string"));
}

/** Whether a parsed value has the TargetRunReport shape this module relies on. */
function isReportShaped(value: unknown): value is TargetRunReport {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const report = value as Partial<TargetRunReport>;
    return (
        typeof report.runId === "string" &&
        typeof report.target === "string" &&
        typeof report.startedAt === "string" &&
        typeof report.finishedAt === "string" &&
        STATUSES.includes(report.status as RunStatus) &&
        isMark(report.historyInsertion, "previousNewest", "previousCount") &&
        isMark(report.historyAccepted, "newest", "count") &&
        isMark(report.historyMark, "newest", "count") &&
        areNames(report.others)
    );
}

/**
 * Read a target's persisted reports, NEWEST FIRST by when each run ENDED. By
 * start time, a second `backupkit run` refused by the lock of a long one sorted
 * above it, and `status` called the target FAILED until the next window although
 * the long run had saved its backup. An unparseable or wrong-shaped file is renamed
 * aside to `<file>.corrupt` with one warn and skipped - it degrades to
 * "treat as absent", never blocks. A missing directory is an empty history; one
 * that cannot be READ throws, because "no history" is an answer - it made
 * `status`, run as another user, say `never` with 0 failures.
 *
 * Reports dated ahead of `now` were written while this host's clock was wrong.
 * They sort LAST: as the newest, one of them hid every later run for as long as
 * the clock had been wrong.
 *
 * With `archive`, only the reports about that one: a target can be moved to
 * another archive, and two configs of one user can both have a target of this
 * name. The second was then never backed up, because the first had been, and
 * said that all was well. A report of 2.5.0 does not say which archive it is
 * about, and counts for every one.
 */
export async function readTargetReports(
    stateDir: string,
    target: string,
    log: Logger,
    now: Date = new Date(),
    archive?: string,
): Promise<TargetRunReport[]> {
    const dir = reportDir(stateDir, target);
    let names: string[];
    try {
        names = await readdir(dir);
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "ENOENT") {
            return [];
        }
        throw new SnapshotStoreError(
            `cannot read the run history of ${target}: ${describeError(error)}` +
                (code === "EACCES" ? ". Fix: run it as the user the backups run as, usually with sudo" : ""),
        );
    }
    const reports: TargetRunReport[] = [];
    /** The archive of the oldest report that names one. */
    let oldest: string | undefined;
    const paths = names.filter((entry) => entry.endsWith(".json")).sort().reverse().map((name) => join(dir, name));
    // A few at a time: a run asks for its history dozens of times, and one after another took seconds on a busy machine. All at
    // once, `status` of many targets needed more open files than a process may have, and lost the history of some.
    const texts: (string | { error: unknown })[] = [];
    while (texts.length < paths.length) {
        const some = paths.slice(texts.length, texts.length + 8);
        texts.push(...(await Promise.all(some.map((path) => readFile(path, "utf8").catch((error: unknown) => ({ error }))))));
    }
    for (const [index, path] of paths.entries()) {
        // Split READ failure from CORRUPTION. A failed read is NOT corruption:
        // a permission error (reports written by a root daemon, read by a
        // non-root `status`), a transient EMFILE/EIO, or a concurrent unlink.
        // The old code caught reads and parses in one catch and renamed the file
        // to `.corrupt` - so an unreadable-but-valid report was destroyed, and a
        // transient error could wipe EVERY report (history + backoff state).
        // Only rename aside when the file READ fine but is not a valid report.
        const text = texts[index];
        if (typeof text !== "string") {
            const { error } = text;
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                if (!reportedUnreadable.has(path)) {
                    reportedUnreadable.add(path);
                    log.warn(`could not read run report ${sanitize(path)} - left in place, not treated as corrupt`, {
                        error: describeError(error),
                    });
                }
            }
            continue;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = null;
        }
        if (!isReportShaped(parsed)) {
            log.warn(`skipping corrupt run report ${sanitize(path)}`, { file: path });
            await rename(path, `${path}.corrupt`).catch(() => undefined);
            continue;
        }
        oldest = parsed.archive ?? oldest;
        if (archive !== undefined && (parsed.archive ?? archive) !== archive) {
            continue;
        }
        const skippedFiles = Array.isArray(parsed.skippedFiles) ? parsed.skippedFiles.filter((path) => typeof path === "string") : [];
        const report = { ...parsed, skippedFiles };
        reports.push(completed(report) && foundNoSource(report) ? { ...report, status: "failed", error: NOTHING_SAVED } : report);
    }
    // The first run after the upgrade was about the archive that all those before it were about.
    if (archive !== undefined && oldest !== undefined && oldest !== archive) {
        reports.splice(0, reports.length, ...reports.filter((report) => report.archive !== undefined));
    }
    // Stable, so runs that ended in the same instant keep their start order.
    return (reports.some(provesFiles) ? disownEmpty(reports) : reports).sort(
        (a, b) =>
            Number(isAhead(new Date(a.finishedAt), now)) - Number(isAhead(new Date(b.finishedAt), now)) ||
            Date.parse(b.finishedAt) - Date.parse(a.finishedAt) ||
            0,
    );
}

/** What a report says from now on whose run found no source, or no files in it. */
const NOTHING_SAVED = "nothing was backed up - the source was missing or empty";

/** The same for a run that did find files, but whose snapshot turned out to have none. */
const NOTHING_IN_IT = "nothing was backed up - there were no files in its snapshot";

/**
 * Whether the run of this report found no source to back up, which version 2.5.0
 * recorded as a warning. rsync always counts the source folder itself, so 0 files
 * is a source that was not there. A disk that is not mounted usually leaves its
 * empty folder behind, and that counts as 1 - like a source that really is empty,
 * which somebody may want backed up. So that one needs an earlier run that did
 * find files. Not for a mirror: there the owner said so, with `--force`.
 */
export function foundNoSource(report: TargetRunReport): boolean {
    const files = report.stats?.totalFiles;
    return files === 0 || (files === 1 && report.snapshot !== null && (report.contentCollapse ?? null) !== null);
}

/** Whether a report claims a completed backup. */
function completed(report: TargetRunReport): boolean {
    return report.status === "success" || report.status === "warning";
}

/** The error of a run that was killed while it gave its snapshot its name, or right after. */
export const STOPPED_WHILE_SAVING = "backupkit stopped while it saved the snapshot";

/** Whether a run ended while its snapshot got its name, so that only the archive knows whether it has it. */
export function maybeSaved(report: TargetRunReport): boolean {
    return report.error === STOPPED_WHILE_SAVING || report.maybeSaved === true;
}

/** The snapshot that a run made, or may have, and null for one that failed before: another target can have made one of that name in the same second. */
export function madeSnapshot(report: TargetRunReport): string | null {
    return completed(report) || maybeSaved(report) ? report.snapshot : null;
}

/** Whether a run wrote something to the destination, or may have. */
function wrote(report: TargetRunReport): boolean {
    return completed(report) || report.attempts?.length > 0 || report.reason === "unfinished";
}

/**
 * Those of `reports`, newest first, that say something about a target that has this
 * `mode` now: none of the other mode, and nothing older than what a run of the other
 * mode last wrote there. A mirror that was changed into snapshots "had its backup"
 * for the rest of the window, `status` named a snapshot that never was, and after
 * that every run said that the archive had been emptied.
 */
export function ofMode(reports: readonly TargetRunReport[], mode: "snapshot" | "mirror"): TargetRunReport[] {
    /** Whether a run was made in the other mode. A failed one of 2.5.0 without a snapshot can have been either. */
    const other = (report: TargetRunReport): boolean =>
        (report.mode ?? (report.snapshot !== null ? "snapshot" : completed(report) ? "mirror" : mode)) !== mode;
    const before = reports.findIndex((report) => other(report) && wrote(report));
    return reports.slice(0, before < 0 ? undefined : before).filter((report) => !other(report));
}

/**
 * Whether the last run that wrote something to the destination wrote a mirror
 * there, and no snapshot: a "whole" one, or "part" of one when it was cut off. A
 * failed run that hands on when the last one was counts as well: after 50 of those
 * there is no other left. It says nothing about what is in that place now (`foreignFolder`).
 */
export function lastWroteMirror(reports: readonly TargetRunReport[]): "whole" | "part" | "no" {
    const mirrors = ofMode(reports, "mirror").filter((report) => wrote(report) || typeof report.lastSuccessAt === "string");
    const last = mirrors.find(wrote);
    return last !== undefined && completed(last) ? "whole" : mirrors.length > 0 ? "part" : "no";
}

/** When a run of this mirror last wrote to its destination, or may have; null when there is none on record. */
export function lastMirrorAt(reports: readonly TargetRunReport[]): Date | null {
    const mirrors = ofMode(reports, "mirror");
    const last = mirrors.find(wrote)?.finishedAt ?? mirrors.find((report) => typeof report.lastSuccessAt === "string")?.lastSuccessAt;
    return typeof last === "string" ? new Date(last) : null;
}

/** How many folders a report of a mirror names (`TargetRunReport.folders`): that many disks can take turns. */
export const FOLDERS_KEPT = 20;

/** The folders that the runs of a mirror went to, the last one first: each run hands on the ones it knew of. */
export function knownFolders(reports: readonly TargetRunReport[]): readonly string[] {
    return reports.find((report) => Array.isArray(report.folders))?.folders ?? [];
}

/** Those of a run and then the `earlier` ones. Without what an earlier one had put into the same folder: a copy of another source is no longer there. */
export function handOnFolders(own: readonly string[], earlier: readonly string[]): string[] {
    const written = new Set(own.map((id) => id.split(" ")[0]));
    return [...own, ...earlier.filter((id) => !written.has(id.split(" ")[0]))].slice(0, FOLDERS_KEPT);
}

/** The two counts of `RunStats` that say how many files a source or a snapshot has. */
type FileCount = Pick<RunStats, "totalFiles" | "folders">;

/** How many files that is, without the folders when somebody has counted those. */
export function countFiles({ totalFiles, folders }: FileCount): number {
    return totalFiles - (folders ?? 0);
}

/**
 * Whether there is not one file in it. rsync counts folders as well, the source folder itself among
 * them: a source with nothing left but a folder for every database "had 6 files", and a mirror deleted
 * its whole copy under "Success".
 */
export function hasNoFiles(count: FileCount): boolean {
    return count.totalFiles <= 1 || countFiles(count) <= 0;
}

/** Whether the snapshot of a run has far fewer files than an earlier one, and nobody has said since that this is right. */
function shrunk(report: TargetRunReport): boolean {
    return (report.contentCollapse ?? null) !== null && report.collapseAccepted !== true;
}

/** The last backup of a target, or null when it is in an archive that was given up for a new one: then this schedule window has none. */
export function fulfilledAt({ lastSuccessAt, startedOver }: Pick<DerivedBackoff, "lastSuccessAt" | "startedOver">): Date | null {
    return startedOver === true ? null : lastSuccessAt;
}

/**
 * Whether somebody has begun a new archive with `--force` where the old one was gone, and there is no backup in it yet (`reports`:
 * newest first). A run that found this window's backup in the archive says that the old one is back, or that it has one.
 */
export function isStartedOver(reports: readonly TargetRunReport[]): boolean {
    const last = reports.find((report) => completed(report) || report.reason === "window" || report.startedOver === true);
    return last !== undefined && !completed(last) && last.reason !== "window";
}

/** Whether a report claims a snapshot of a source without a single file: a backup only while no other snapshot has any. */
function savedEmpty(report: TargetRunReport): boolean {
    return completed(report) && report.snapshot !== null && typeof report.stats?.totalFiles === "number" && report.stats.totalFiles <= 1;
}

/**
 * Whether the snapshot of a report that claims a backup can have nothing in it.
 * The count is that of the source: when some of its files could not be copied, it
 * can be that none was.
 */
export function mayBeEmpty(report: TargetRunReport): boolean {
    return savedEmpty(report) || (completed(report) && report.snapshot !== null && report.skippedFiles.length > 0);
}

/**
 * `stats` with how many files and folders a run put in its snapshot: those it found in the
 * source, without the ones it could not copy. A source whose files nobody may
 * read any more lists as many as ever, and retention went on until the last
 * snapshot with files was gone.
 */
export function savedStats(stats: RunStats, missing: Pick<TargetRunReport, "skippedFiles" | "skippedCount" | "mergedNames" | "stored" | "storedFiles">): RunStats {
    const totalFiles = missing.stored ?? stats.totalFiles - (missing.skippedCount ?? missing.skippedFiles.length) - (missing.mergedNames ?? 0);
    const folders = missing.storedFiles === undefined ? stats.folders : Math.max(0, totalFiles - missing.storedFiles);
    return { ...stats, totalFiles, ...(stats.folders === undefined ? {} : { folders }) };
}

/** What the runs that failed since hand on of the last good one, for the guards that compare with it; null when this report has nothing of the kind. */
function handedOn(report: TargetRunReport): FileCount | null {
    if (typeof report.baselineFiles === "number") {
        return { totalFiles: report.baselineFiles, folders: report.baselineFolders };
    }
    // Version 2.5.0 compared with a count that can be too high (see `newestStats`).
    if (!shrunk(report) || report.archive === undefined || typeof report.contentCollapse?.previousFiles !== "number") {
        return null;
    }
    const { previousFiles, previousFolders } = report.contentCollapse;
    return { totalFiles: previousFiles + (previousFolders ?? 0), folders: previousFolders };
}

/** Whether a report shows by itself that there have been files in the archive. */
function provesFiles(report: TargetRunReport): boolean {
    return (
        typeof report.lookedUpTo === "string" ||
        (report.contentCollapse ?? null) !== null ||
        (typeof report.baselineFiles === "number" && !hasNoFiles({ totalFiles: report.baselineFiles, folders: report.baselineFolders })) ||
        (completed(report) && report.snapshot !== null && !hasNoFiles(report.stats ?? { totalFiles: 0 }))
    );
}

/**
 * `reports` once it is known that the archive has files: then a run that saved an
 * empty snapshot backed nothing up. The report tells that of a source without
 * files. Of one whose files could not be read it does not, so `known` has the
 * snapshots that somebody has looked into.
 */
export function disownEmpty(reports: readonly TargetRunReport[], known: readonly string[] = []): TargetRunReport[] {
    return disown(reports, new Set([...known, ...reports.filter(savedEmpty).map((report) => report.snapshot)]));
}

/**
 * `reports` with the runs that saved the empty snapshots `names` as failed. Taken
 * for a backup such a one was the last successful one, and the count to compare
 * the next source with. Its date goes from the reports that carry it on, too.
 */
function disown(reports: readonly TargetRunReport[], names: ReadonlySet<string | null>): TargetRunReport[] {
    return reports.map((report) => {
        if (completed(report) && report.snapshot !== null && names.has(report.snapshot)) {
            return { ...report, status: "failed", error: savedEmpty(report) ? NOTHING_SAVED : NOTHING_IN_IT };
        }
        const last = validDate(report.lastSuccessAt ?? "");
        return last !== null && names.has(formatSnapshotName(last)) ? { ...report, lastSuccessAt: undefined } : report;
    });
}

/**
 * Write down in the run history of a target that `snapshot` was deleted because
 * it was empty. Nobody can look into it any more, and its run went on counting as
 * the last successful backup: the window had its backup, and nothing was tried.
 */
export async function recordEmpty(stateDir: string, reports: readonly TargetRunReport[], snapshot: string): Promise<void> {
    for (const [index, report] of disown(reports, new Set([snapshot])).entries()) {
        if (report !== reports[index]) {
            await writeTargetReport(stateDir, report);
        }
    }
}

/** Whether a recorded time lies further ahead of `now` than an ordinary clock correction explains. */
export function isAhead(time: Date, now: Date): boolean {
    return time.getTime() - now.getTime() > CLOCK_SLACK_MS;
}

/** The later of two backup times. One from a clock that ran ahead never wins over a real one. */
export function latestBackup(a: Date | null, b: Date | null, now: Date): Date | null {
    if (a === null || b === null) {
        return a ?? b;
    }
    if (isAhead(a, now) !== isAhead(b, now)) {
        return isAhead(a, now) ? b : a;
    }
    return a > b ? a : b;
}

/**
 * Stats of the newest TRUSTED run (of a snapshot, what is in it: `savedStats`) -
 * the newest report that completed a transfer
 * AND did not itself trip the content-collapse tripwire (reports newest first,
 * as `readTargetReports` returns them), or null when no such run is on record.
 * The baseline the tripwire compares this run against.
 *
 * Skipping the collapsed reports is what makes the tripwire mean anything.
 * Taking the newest report with ANY stats made the wire disarm itself after
 * exactly one run: the collapsed run persists its own (tiny) stats, so the next
 * run compared empty against empty, saw no collapse, and pruned normally. A
 * source presenting an empty tree therefore lost one prune cycle and then aged
 * the real history out on schedule - the archive-destruction path invariant 27
 * exists to close, reopened by the baseline rather than by the comparison.
 * Measured before the fix: run 2 tripped and pruned nothing, run 3 deleted the
 * last two genuine snapshots, and by run 7 the archive was two empty snapshots.
 *
 * A sustained collapse therefore keeps retention off until a person has looked,
 * however many runs that takes: each one hands on what it was compared with.
 * Reports rotate at REPORTS_KEPT, and once the last good one was gone, retention
 * resumed. For an hourly target that is two days: a disk that broke on a Friday
 * evening had cost all 48 good snapshots by Monday, and nothing said so.
 * `backupkit prune --force` is the way out: it makes the smaller count the baseline
 * (`acceptShrink`).
 *
 * Reports dated ahead of `now` are kept apart and never rotate (`writeTargetReport`),
 * so they stop counting once as many others are there as would have pushed them out.
 */
export function newestStats(reports: readonly TargetRunReport[], now: Date = new Date()): RunStats | null {
    const past = reports.filter((report) => !isAhead(new Date(report.finishedAt), now));
    const known = past.length < REPORTS_KEPT ? reports : past;
    for (const report of known) {
        const handed = handedOn(report);
        if (handed !== null) {
            return { filesTransferred: 0, bytesTransferred: 0, ...handed, deltaBytes: 0 };
        }
        if (shrunk(report)) {
            continue;
        }
        // Version 2.5.0 kept the names of 100 files it could not copy, and not how many
        // there were. With more of them its count is too high, and every snapshot
        // after the upgrade looked like a collapse.
        if (report.archive === undefined && report.skippedFiles.length === 100 && report.skippedCount === undefined) {
            continue;
        }
        // Only a run that SAVED something is a baseline. A verify-failed run
        // carries stats too, so a source that collapsed and then failed
        // verification made its own tiny count the trusted one - and the next
        // run saw no collapse and pruned the last good snapshot.
        if (!completed(report)) {
            continue;
        }
        if (report.stats !== null && report.stats !== undefined) {
            return report.snapshot === null ? report.stats : savedStats(report.stats, report);
        }
    }
    return null;
}

/** The newest report that hands on what the runs before it knew, when that is newer than the last backup on record, or undefined. */
function newestHanded(reports: readonly TargetRunReport[]): TargetRunReport | undefined {
    const last = reports.findIndex(completed);
    return reports.slice(0, last < 0 ? undefined : last).find((report) => typeof report.baselineFiles === "number");
}

/**
 * The shrink of the last backup that nobody has accepted, or null. The runs after it
 * hand it on: a full disk is what most often follows, and once 50 runs have failed on
 * that, `prune` deleted the last full snapshots as if nothing were wrong with them. They know better than the last
 * backup on record: an archive that was moved, and moved back, can have shrunk in between, at the other place.
 */
export function openCollapse(reports: readonly TargetRunReport[]): NonNullable<TargetRunReport["contentCollapse"]> | null {
    // One that hands on none can have failed on the server while the backup that found it was still going on.
    const handed = newestHanded(reports)?.openCollapse;
    if (handed) {
        return handed;
    }
    const saved = reports.filter(completed);
    const whole = saved.findIndex((report) => !shrunk(report));
    const small = saved.slice(0, whole < 0 ? undefined : whole);
    // The oldest that any of them knows of: version 2.5.0 did not say, and neither does a run that was killed.
    const [since] = small.flatMap((report) => [report.contentCollapse?.since, report.snapshot ?? undefined]).filter((name) => name !== undefined).sort();
    return small.length === 0 ? null : { ...(small[0].contentCollapse as NonNullable<TargetRunReport["contentCollapse"]>), since };
}

/**
 * `backupkit prune --force` has succeeded, and that is how a person says that a
 * source really did shrink: the last backup is the one to compare with from now on.
 * Without this every later run went on asking for that `prune`, and pruned
 * nothing. The runs before it with the same problem are right as well, back to
 * the last one that was not, and none goes on saying that retention is off. Except
 * one that has far fewer files than what is accepted now: that one is still wrong.
 * Returns the number of files that was accepted, or null when there was nothing to
 * accept: no shrink, or a count that is not known.
 */
export async function acceptShrink(stateDir: string, reports: readonly TargetRunReport[]): Promise<number | null> {
    const open = openCollapse(reports);
    const files = open?.files ?? null;
    if (files === null) {
        return null;
    }
    const runs = reports.filter(completed);
    const newest = newestHanded(reports);
    if (newest !== undefined) {
        // The one that hands the old count on takes the new one.
        await writeTargetReport(stateDir, {
            ...newest,
            // With the source folder, as rsync counts, when it is without the folders.
            ...(open?.previousFolders === undefined ? { baselineFiles: files, baselineFolders: undefined } : { baselineFiles: files + 1, baselineFolders: 1 }),
            openCollapse: undefined,
        });
    }
    const whole = runs.findIndex((report) => !shrunk(report));
    for (const report of runs.slice(0, whole < 0 ? undefined : whole)) {
        if ((report.contentCollapse?.files ?? 0) < files * COLLAPSE_FRACTION) {
            continue;
        }
        await writeTargetReport(stateDir, { ...report, error: without(report.error, collapseProblem(report)), collapseAccepted: true });
    }
    return files;
}

/** The error of a report without `problems`, which somebody has dealt with. */
export function without(error: string | null, problems: readonly (string | null)[]): string | null {
    return error?.split("; ").filter((problem) => !problems.includes(problem)).join("; ") || null;
}

/** A warning with those of `problems` that it does not have yet, or null when there is nothing to say. */
export function alsoSaying(warning: string | null, problems: readonly (string | null)[]): string | null {
    return [warning, ...problems.filter((problem) => problem && !warning?.includes(problem))].filter(Boolean).join("; ") || null;
}

/**
 * What a run says that saved far fewer files than an earlier one, and when that is fine; nothing when it did not.
 * Without the second part, a longer `exclude` looked like a loss of data, and the reports did not say that it can be why.
 */
export function collapseProblem({ target, contentCollapse }: Pick<TargetRunReport, "target" | "contentCollapse">): string[] {
    if (!contentCollapse) {
        return [];
    }
    const { files, previousFiles } = contentCollapse;
    return files === null
        ? ["could not measure this run's file count - retention skipped"]
        : [
              `this snapshot has ${files} files where an earlier one had ${previousFiles} - no old ones are deleted until you accept that ` +
                  `with \`backupkit prune ${target} --force\``,
              'do that if you deleted a lot or added to "exclude" since, and if not, look at the source first: a folder or a disk may be missing there',
          ];
}

/** What a run says that found older snapshots which its target did not make, and what to do about it. */
export function insertionProblem({ target, historyInsertion }: Pick<TargetRunReport, "target" | "historyInsertion">): string[] {
    if (!historyInsertion) {
        return [];
    }
    const added = historyInsertion.count - historyInsertion.previousCount;
    const accept = `or accept them with \`backupkit prune ${target} --force\``;
    // Those of something else can be the good backups of another target: nobody is told to delete them.
    return historyInsertion.previousCount === 0 || (historyInsertion.strangers ?? []).length > 0
        ? [
              `there ${added === 1 ? "is 1 older snapshot" : `are ${added} older snapshots`} that no run of this target is known to have made here - no old ones are deleted`,
              `is "destination" right, and is it the right disk? Give each target its own, ${accept}`,
          ]
        : [
              `${added} older snapshot${added === 1 ? "" : "s"} appeared that this backupkit did not make here - retention skipped`,
              `another target or another machine may have the same "destination", or the source may have planted them. Review with \`backupkit prune ${target} --dry-run\`, delete what is not yours, ${accept}`,
          ];
}

/** A known point in a target's history: how much of it existed, and up to which name. */
export interface HistoryMark {
    /** Newest complete snapshot name at that point. */
    newest: string;
    /** How many complete snapshots existed at that point, without the `strangers` and the `others`. */
    count: number;
    /**
     * Those up to `newest` that are of something else, where that is known. By their
     * number alone the guard went away once somebody had deleted as many of this target's
     * own, as it had asked for itself: the ones that were left were those
     * of another target, and retention deleted them.
     */
    strangers?: string[];
    /**
     * Those that no run of this target is known to have made or compared with the source, and that are nobody's fault:
     * another machine with the same files can have made them. They are left alone. Such a one of a target with
     * another source was not the newest at any run, so nobody looked at it, and retention deleted it without a word.
     */
    others?: string[];
    /** Those of the `others` that were not among them at the last run: they are worth a line in the log. Never in a report. */
    appeared?: string[];
    /** The folder of the archive that this is about (`TargetRunReport.folders`), when a run on this machine wrote to it. */
    folder?: string;
}

/**
 * Whether a folder that a run wrote to is certainly not the one that the archive is in now. The names of the snapshots do not
 * tell: they are times in whole seconds, and two targets that start together make the same ones. With their disks exchanged
 * each took the archive of the other for its own, and retention deleted it, a snapshot a day.
 */
export type IsAway = (folder: string | undefined) => boolean;

/** For an archive on a server: nothing is known of its folder. */
const nobodyKnows: IsAway = () => false;

/** Whether the mark on `report` is about the archive with the snapshots `complete`, and not about another disk in its place. */
function isAbout(report: TargetRunReport | undefined, complete: readonly string[], isAway: IsAway): boolean {
    const mark = report === undefined ? null : markOn(report);
    return (
        mark !== null &&
        !isAway(mark.folder) &&
        ([mark.newest, ...(mark.strangers ?? [])].some((name) => complete.includes(name)) ||
            // The mark that a tripped run hands on is older than the run, and all of its snapshots can be gone.
            (Boolean(report?.historyInsertion) && !report?.historyAccepted && complete.includes(report?.snapshot ?? "")))
    );
}

/**
 * The history mark on one report, or null. A run that found snapshots it did not
 * make hands on the mark it compared against, never its own count: that count
 * includes the foreign names, and taking it as the new normal switched the guard
 * off after exactly one run - the next one pruned every real snapshot and kept the
 * planted ones. The guard stays up until the extra names are gone or
 * `backupkit prune --force` accepts them (`historyAccepted`).
 */
function markOn({ snapshot, completeCount, historyAccepted, historyInsertion, historyMark, others, folders }: TargetRunReport): HistoryMark | null {
    const place = folders?.[0] === undefined ? {} : { folder: folders[0] };
    if (historyAccepted) {
        return historyAccepted;
    }
    if (historyInsertion) {
        const { previousNewest: newest, previousCount: count, strangers, others: left } = historyInsertion;
        return { newest, count, ...(strangers === undefined ? {} : { strangers }), ...(left === undefined ? {} : { others: left }), ...place };
    }
    return snapshot !== null && typeof completeCount === "number"
        ? { newest: snapshot, count: completeCount - (others?.length ?? 0), ...(others === undefined ? {} : { others }), ...place }
        : (historyMark ?? null);
}

/**
 * The report whose mark the insertion guard goes by for an archive with the
 * snapshots `complete`: the newest one that was counted in that very archive.
 * Two disks that take turns at one destination have a history each, and compared
 * with the other's every swap looked like planted snapshots. When none is known
 * to be, it is the newest one that counted up to a snapshot that is there: a copy of the archive that is taken into use
 * later has fewer than the newest report of all counted, so those that somebody had planted were not too many any more, and
 * the real ones were deleted. Else it is the newest of all: a false alarm costs disk, a missed one the archive.
 */
function historyReport(reports: readonly TargetRunReport[], complete: readonly string[], isAway: IsAway): TargetRunReport | undefined {
    const marked = reports.filter((report) => markOn(report) !== null);
    return marked.find((report) => isAbout(report, complete, isAway)) ?? marked.find((report) => complete.includes((markOn(report) as HistoryMark).newest)) ?? marked[0];
}

/** Whether a run on record has counted the archive with the snapshots `complete`, and so has seen whose they are. */
export function isJudged(complete: readonly string[], reports: readonly TargetRunReport[], isAway: IsAway = nobodyKnows): boolean {
    return reports.some((report) => isAbout(report, complete, isAway));
}

/**
 * The history mark to compare an archive with the snapshots `complete` with, or
 * null when no run is on record that counted one (a first run, a fresh state
 * dir). A run that never got to counting has the mark of the one before it
 * (`TargetRunReport.historyMark`): 50 failures in a row pushed out every other
 * report, and the next good run deleted the real snapshots and kept the planted ones.
 */
export function newestHistoryMark(reports: readonly TargetRunReport[], complete: readonly string[] = [], isAway: IsAway = nobodyKnows): HistoryMark | null {
    const report = historyReport(reports, complete, isAway);
    return report === undefined ? null : markOn(report);
}

/**
 * Those of the snapshots `names` in an archive that are backups of this target: the
 * ones that it is known to have `made`, and all that was there when one of its runs last
 * counted them, as long as nothing has been added to those since. A later one that
 * somebody else made is not. With the `destination` of another target copied along,
 * that one was backed up at the same times, and this one never: `run` and `status` said
 * that all was well.
 */
export function ownAmong(names: readonly string[], reports: readonly TargetRunReport[], made: ReadonlySet<string>, isAway: IsAway = nobodyKnows): string[] {
    const report = historyReport(reports, names, isAway);
    const mark = report === undefined ? null : markOn(report);
    const counted = names.filter((name) => mark !== null && name <= mark.newest && !isForeign(name, mark));
    const known = new Set(mark !== null && isAbout(report, names, isAway) && counted.length <= mark.count ? counted : []);
    return names.filter((name) => made.has(name) || known.has(name));
}

/** Whether a mark has `name` for one that is not known to be of this target. */
function isForeign(name: string, { strangers, others }: HistoryMark): boolean {
    return (strangers?.includes(name) ?? false) || (others?.includes(name) ?? false);
}

/** What a run has seen in the archive before it saved its own snapshot. */
export interface SeenArchive {
    /** The newest snapshot there, or undefined when there was none. */
    newest: string | undefined;
    /** Whether that one is of something else: most files in it were not those of the source. */
    strange: boolean;
    /** Those that are backups of this target. */
    ours: readonly string[];
}

/**
 * What the insertion guard compares an archive with the snapshots `complete` with, in a run that has `seen` it.
 *
 * What was added since the last run is this target's when it has made it. Else it is of something else (`strangers`) when
 * the newest one is, and left alone (`others`) when that one is a backup of the same source. That also goes for an older copy of
 * an archive that a run has counted: another target had written to the copy, and its snapshots were deleted without a word.
 *
 * It goes on from run to run, up to the newest snapshot there was, also while the guard is up. For which ones
 * of a longer time this target had made, there are only 50 reports: its own good backups of before that were
 * called foreign, in a warning that asks to delete them, or were nobody's, and stayed for good after the guard had come down.
 *
 * One of the `others` that this target turns out to have made, or that is the newest now, is judged again.
 *
 * Both targets that write to one archive see it, also the one that was there first. Its own retention took the
 * snapshots of the other one for its newest ones, and deleted its own.
 */
export function markFor(
    complete: readonly string[],
    reports: readonly TargetRunReport[],
    { newest, strange, ours }: SeenArchive,
    isAway: IsAway = nobodyKnows,
): HistoryMark | null {
    const report = historyReport(reports, complete, isAway);
    const mark = report === undefined ? null : markOn(report);
    if (newest === undefined) {
        return mark;
    }
    const isCopy = !strange && mark !== null && complete.includes(mark.newest) && mark.newest <= newest;
    const here = isCopy || isAbout(report, complete, isAway) ? mark : null;
    if (!strange && here === null) {
        return mark;
    }
    const known: HistoryMark = here ?? { newest: "", count: 0 };
    const left = complete.filter((name) => known.others?.includes(name));
    const others = left.filter((name) => name !== newest && !ours.includes(name));
    const since = complete.filter((name) => (name > known.newest && name <= newest) || (left.includes(name) && !others.includes(name)));
    const unknown = since.filter((name) => !ours.includes(name));
    const strangers = [...complete.filter((name) => known.strangers?.includes(name)), ...(strange ? unknown : [])];
    const counted = complete.filter((name) => name <= known.newest && !isForeign(name, known)).length;
    return {
        newest,
        count: Math.min(known.count, counted) + since.length - unknown.length,
        ...(strangers.length === 0 ? {} : { strangers }),
        others: strange ? others : [...others, ...unknown],
        ...(strange || unknown.length === 0 ? {} : { appeared: unknown }),
    };
}

/**
 * Those of the snapshots `complete` that `prune` leaves alone, because nobody knows whose they are: the `others` of the
 * last run, and what has come since that this target has not `made`. In an archive that no run on record was about that is
 * all of them: another disk in the same place, or one where somebody has deleted every snapshot of this target, and left those
 * of another one. None when there is no run on record at all: then the archive is judged as it is.
 */
export function leftAlone(complete: readonly string[], reports: readonly TargetRunReport[], made: ReadonlySet<string>, isAway: IsAway = nobodyKnows): string[] {
    const report = historyReport(reports, complete, isAway);
    const mark = report === undefined ? null : markOn(report);
    const known = isAbout(report, complete, isAway);
    return mark === null ? [] : complete.filter((name) => !made.has(name) && (mark.others?.includes(name) || name > mark.newest || !known));
}

/**
 * Forget the run that made `snapshot`, which `prune` deleted for its date in the
 * future, and that date in the reports that hand it on: once that time came, it
 * would pass for the backup of that day.
 */
export async function forgetReport(stateDir: string, reports: readonly TargetRunReport[], snapshot: string): Promise<void> {
    for (const [index, report] of disown(reports, new Set([snapshot])).entries()) {
        if (report.snapshot === snapshot) {
            await rm(fileOf(stateDir, report), { force: true });
        } else if (report !== reports[index]) {
            await writeTargetReport(stateDir, report);
        }
    }
}

/** Those of `reports` whose run is dated in the future. */
export function aheadOf(reports: readonly TargetRunReport[], now: Date): TargetRunReport[] {
    return reports.filter((report) => isAhead(new Date(report.startedAt), now));
}

/**
 * A backup has succeeded, so the clock is right now: forget the runs dated ahead
 * of it, unless their snapshot is still in the archive. Somebody moved
 * those away, as the message about them asks, and once the date of such a run came
 * it was the newest one: a shrink that had been accepted was reported again. Not
 * for a mirror. Its success does not say that the clock is right: nothing at its
 * destination has a date to compare with, and one run with a clock that was behind
 * made it forget every real one.
 */
export async function forgetAhead(
    stateDir: string,
    reports: readonly TargetRunReport[],
    now: Date,
    listComplete: () => Promise<readonly string[]>,
): Promise<void> {
    const ahead = aheadOf(reports, now);
    const complete = ahead.length > 0 ? await listComplete() : [];
    for (const report of ahead) {
        if (report.snapshot === null) {
            await rm(fileOf(stateDir, report), { force: true });
        } else if (!complete.includes(report.snapshot)) {
            await forgetReport(stateDir, reports, report.snapshot);
        }
    }
}

/**
 * `backupkit prune --force` has looked at the archive and accepted what is in
 * it, the snapshots `complete`: put `mark` on the report that the insertion guard
 * goes by. Without this one
 * old snapshot copied back by hand would switch retention off for ever, whether a
 * run has noticed it already or only this `prune`.
 */
export async function acceptHistory(
    stateDir: string,
    reports: readonly TargetRunReport[],
    complete: readonly string[],
    mark: HistoryMark,
    isAway: IsAway = nobodyKnows,
): Promise<void> {
    // The last backup as well, when runs have failed since: `status` went on asking for the `prune` that had just been done.
    // Not one to another disk in the same place: nobody has looked at that one, and the next run deleted what was on it.
    const last = reports.find((one) => completed(one) && one.historyInsertion && complete.includes(one.snapshot ?? "") && !isAway(one.folders?.[0]));
    for (const report of new Set([historyReport(reports, complete, isAway), last])) {
        if (report !== undefined) {
            // What a run found wrong on the other disk is still wrong there.
            const error = isAway(report.folders?.[0]) ? report.error : without(report.error, insertionProblem(report));
            await writeTargetReport(stateDir, { ...report, error, historyAccepted: mark });
        }
    }
}

/**
 * The insertion detail when complete snapshots have APPEARED at or below the
 * previous run's newest name, else null. Null `mark` (no run on record) is
 * always null - there is nothing to compare against.
 *
 * This client only ever creates snapshots named for the current time, so the
 * number of names at or below a fixed past point can shrink as retention removes
 * them, or hold, but never grow. Growth means something else wrote into the
 * archive. It is the past-dated counterpart to `splitFutureSnapshots`, which
 * cannot see a plant whose timestamp the planter chose to put in the past.
 *
 * Those that are known to be of something else count for as long as they are there,
 * however few others are left.
 *
 * ONE owner, called by both the run pipeline and `prune`. The run path and the
 * prune path drifting apart is the single most repeated bug shape in this
 * codebase - a guard added where the bug was noticed and its sibling left open -
 * so the comparison lives here rather than inline at either call site.
 */
export function detectHistoryInsertion(
    complete: readonly string[],
    mark: HistoryMark | null,
): NonNullable<TargetRunReport["historyInsertion"]> | null {
    if (mark === null) {
        return null;
    }
    const count = complete.filter((name) => name <= mark.newest && !mark.others?.includes(name)).length;
    const strangers = complete.filter((name) => mark.strangers?.includes(name));
    const others = (mark.others ?? []).length === 0 ? {} : { others: mark.others };
    if (strangers.length > 0) {
        return { previousNewest: mark.newest, previousCount: Math.min(mark.count, count - strangers.length), count, strangers, ...others };
    }
    if (count <= mark.count) {
        return null;
    }
    return { previousNewest: mark.newest, previousCount: mark.count, count, ...others };
}

/**
 * Complete snapshot names at or below `mark.newest` that no run report claims -
 * the likely plants, for an operator to eyeball.
 *
 * BEST EFFORT, and it must be presented that way: reports rotate at
 * REPORTS_KEPT, so a genuine snapshot older than the report window is unattested
 * too. This narrows the operator's search; it is never grounds to delete
 * anything, which is why nothing acts on it.
 */
export function unattestedBelow(
    complete: readonly string[],
    reports: readonly TargetRunReport[],
    mark: HistoryMark,
): string[] {
    const attested = new Set(
        reports.map((report) => report.snapshot).filter((name): name is string => typeof name === "string"),
    );
    return complete.filter((name) => name <= mark.newest && !attested.has(name) && !mark.others?.includes(name));
}

/** What a backup says that has nothing in it. */
export const NO_FILES = "there were no files in the source, or `exclude` leaves them all out";

/** What is known of a snapshot that a run without a source saved, before anybody has looked into it. */
const NO_SOURCE = "EMPTY or NOT complete - the source was missing or empty when it was saved";

/** What is wrong with a snapshot of each kind that is not simply a backup (`SnapshotKind`), once somebody has looked. */
export const KIND_CAVEAT = {
    empty: "EMPTY - there are no files in it",
    leftover: "NOT complete - the source was missing or empty when it was saved",
};

/**
 * What is wrong with a snapshot that was saved anyway, in a few words, or null
 * when its run was clean. The one place that judgement is worded, for the
 * finish line, `list` and `restore` alike.
 */
export function snapshotCaveat(report: TargetRunReport): string | null {
    if (foundNoSource(report) && report.snapshot !== null) {
        return NO_SOURCE;
    }
    const collapse = shrunk(report) ? (report.contentCollapse ?? null) : null;
    if (collapse !== null) {
        return `possibly NOT complete - it has ${collapse.files ?? "an unknown number of"} files, an earlier one had ${collapse.previousFiles}`;
    }
    const merged = report.mergedNames ?? 0;
    if (report.skippedFiles.length > 0) {
        const more = (report.skippedCount ?? report.skippedFiles.length) - 1 + merged;
        // Only a mirror has no snapshot, and it keeps the copy it had of a file.
        return `NOT ${report.snapshot === null ? "up to date - could not copy" : "complete - missing"} ${sanitize(report.skippedFiles[0])}${more === 0 ? "" : ` and ${more} more`}`;
    }
    if (merged > 0) {
        return `NOT complete - missing ${merged} file${merged === 1 ? "" : "s"} or folders whose names differ from another one only in upper and lower case or in how an accent is written`;
    }
    if (typeof report.stats?.totalFiles === "number" && hasNoFiles(report.stats)) {
        return `EMPTY - ${NO_FILES}`;
    }
    return null;
}

/** Parse an ISO time out of a report, or null when it is not one. */
export function validDate(iso: string): Date | null {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? null : date;
}

/** Backoff bookkeeping derived from one target's reports. */
export interface DerivedBackoff {
    /** Consecutive `failed` runs from the newest report, ignoring `aborted` and `skipped`, stopping at the first success/warning. */
    consecutiveFailures: number;
    /** `finishedAt` of the newest failed report (the backoff timer anchor), or null. */
    lastFailedAt: Date | null;
    /** Status of the newest report of any kind, or null when the target never ran. */
    lastResult: RunStatus | null;
    /**
     * `startedAt` of the newest success/warning report, or null when the target
     * never completed a run. A warning counts: a run that finished with skipped
     * or vanished files still backed the source up.
     *
     * Two callers, for two different reasons. Scheduling asks it only for a
     * MIRROR target, whose window-fulfilled record this is - it writes no
     * snapshot, so there is no archive listing to ask, where a snapshot target
     * uses its listing instead (which also sees snapshots this host did not
     * create). `status` asks it for EVERY target, because "when did this last
     * actually work" is a question a snapshot name only half answers and a
     * mirror could not answer at all.
     *
     * When the success report itself has rotated away, the time a later failed
     * report carried forward (`TargetRunReport.lastSuccessAt`) stands in: a
     * target failing for weeks is exactly the one this must not forget.
     */
    lastSuccessAt: Date | null;
    /** Whether that backup is in an archive that somebody has given up for a new one, which has none yet (`isStartedOver`): then it fulfils no window. */
    startedOver?: boolean;
    /**
     * Why this target is not backing up: the `error` of the newest FAILED
     * report, or of a newer BLOCKING skip (`lock-held`, `disk-low`); null when
     * there is neither. Not of a skip while a run went on that saved its backup.
     *
     * Null too once a backup made AFTER that failure is on record - by a
     * completed run, by a `window` skip (the run found this window's backup in
     * the archive), or by the last success a later report carries. `status`
     * went on calling a target FAILED for a week over a good backup that
     * another process, or the "failed" run itself, had saved. The two blocking
     * skips are here because they are not "nothing to do" either - they read as
     * `skipped / no error / 0 failures`, indistinguishable from a healthy tick,
     * which is how a target blocked behind a leaked lock stayed green in
     * `status` for the whole 24 h its lock took to expire.
     */
    lastError: string | null;
    /** `finishedAt` of the report `lastError` came from, or null. */
    lastErrorAt: Date | null;
    /** What the newest completed run says is wrong with its backup, or null. */
    lastWarning: string | null;
}

/**
 * Derive the backoff counters from a target's reports (newest first, as
 * `readTargetReports` returns them) - the disk-derived replacement for a
 * state file. Reports dated ahead of `now` count only when there are no others.
 */
export function deriveBackoff(all: readonly TargetRunReport[], now: Date = new Date()): DerivedBackoff {
    const past = all.filter((report) => !isAhead(new Date(report.startedAt), now));
    const seen = past.length > 0 ? past : all;
    // The hourly job that found a long backup going on began later than that one: "FAILED", said `status`, once it had been saved.
    const done = Math.max(...seen.filter((report) => completed(report) && !isAhead(new Date(report.finishedAt), now)).map(({ finishedAt }) => Date.parse(finishedAt)));
    const reports = seen.filter(({ reason, startedAt }) => reason !== "lock-held" || !(Date.parse(startedAt) <= done));
    let backedUp = false;
    let consecutiveFailures = 0;
    let lastFailedAt: Date | null = null;
    let lastError: string | null = null;
    let lastErrorAt: Date | null = null;
    let lastWarning: string | null = null;
    let lastSuccessAt: Date | null = null;
    /** What a run has found about snapshots of something else since the last backup here, and whether somebody has accepted them. */
    let added: string[] = [];
    let accepted = false;
    for (const report of reports) {
        if (typeof report.lastSuccessAt === "string") {
            lastSuccessAt = latestBackup(lastSuccessAt, validDate(report.lastSuccessAt), now);
        }
        const onlyLooked = report.status === "skipped" && report.reason === "window";
        backedUp ||= onlyLooked;
        accepted ||= Boolean(report.historyAccepted);
        if (onlyLooked && !accepted && added.length === 0) {
            // In an archive that was moved: `prune` refuses, and `status` said nothing.
            added = insertionProblem(report);
        }
        // To the second, like the snapshot name a backup's time may come from:
        // the failed run itself can be the one that saved it.
        const startedAt = Math.floor(Date.parse(report.startedAt) / 1000) * 1000;
        const settled =
            backedUp || (lastSuccessAt !== null && !isAhead(lastSuccessAt, now) && startedAt <= lastSuccessAt.getTime());
        if (settled && report.status !== "success" && report.status !== "warning") {
            continue;
        }
        if (report.status === "failed") {
            consecutiveFailures += 1;
            // Anchored to the newest FAILURE, whether or not a newer blocking
            // skip already claimed `lastError` - without the anchor the backoff
            // those failures earned is forgotten.
            if (consecutiveFailures === 1) {
                lastFailedAt = validDate(report.finishedAt);
            }
            if (lastError === null) {
                // A failed report with no message still marks the newest
                // failure, so the reason code stands in - never leave the
                // scan looking for an older, less relevant failure.
                lastError = report.error ?? report.reason ?? "no reason recorded";
                lastErrorAt = validDate(report.finishedAt);
            }
            continue;
        }
        // A skip is not a failure, and must not touch the failure count or the
        // backoff - but two of them mean the target is NOT BACKING UP, and
        // those have to reach `status`. A target blocked behind a leaked lock,
        // or one refused by the disk guard, read as `skipped / no error / 0
        // failures`: byte-identical to the healthy "already backed up in this
        // window" skip, so `backupkit status` said nothing was wrong while a
        // target had been dead for a day. `window` is the healthy one and is
        // deliberately not here.
        if (
            report.status === "skipped" &&
            (report.reason === "lock-held" || report.reason === "disk-low") &&
            lastError === null
        ) {
            lastError = report.reason === "disk-low" ? `not enough free disk space${report.error === null ? "" : `: ${report.error}`}` : (report.error ?? report.reason);
            lastErrorAt = validDate(report.finishedAt);
            continue;
        }
        // aborted and other skips never increment the count and never stop the scan.
        if (report.status !== "success" && report.status !== "warning") {
            continue;
        }
        // The newest COMPLETED run ends the scan: it stops the failure count and
        // dates the last success, and nothing older can change either.
        // The later of the two: a carried date comes from the memory of the
        // process that wrote it, and a daemon does not know about a backup
        // someone made by hand next to it.
        const own = validDate(report.startedAt);
        lastSuccessAt = latestBackup(lastSuccessAt, own, now);
        // Not once a later backup is known, which another run made.
        // 2.5.0 called one of a source that has shrunk a success, and `prune` refuses for it.
        if ((report.status === "warning" || shrunk(report)) && (lastSuccessAt?.getTime() ?? 0) <= (own?.getTime() ?? 0)) {
            // The error says it all, except which files are missing.
            const missing = report.skippedFiles.length > 0 || (report.mergedNames ?? 0) > 0;
            const caveat = missing && !shrunk(report) ? snapshotCaveat(report) : null;
            lastWarning = [caveat, report.error].filter((text) => typeof text === "string").join("; ") || (shrunk(report) ? null : snapshotCaveat(report));
        }
        break;
    }
    // Its report is gone after 50 runs that failed, or is at the place that the archive was moved from, and `status` said nothing more about it.
    const open = openCollapse(reports);
    const problems = [...collapseProblem({ target: reports[0]?.target ?? "", contentCollapse: open }), added.join("; ")];
    return {
        consecutiveFailures,
        lastFailedAt,
        // One that goes on right now, or was killed, has no result.
        lastResult: reports.find(({ reason }) => reason !== "unfinished")?.status ?? null,
        lastSuccessAt,
        startedOver: isStartedOver(reports),
        lastError,
        lastErrorAt,
        lastWarning: alsoSaying(lastWarning, problems),
    };
}
