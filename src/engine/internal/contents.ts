/**
 * Which snapshots in an archive are backups. An archive goes by names, and a name
 * looks the same with nothing in it. Version 2.5.0 saved a snapshot on every run
 * while the disk of the source was not mounted, and taken for backups those
 * pushed every real one out, with exit 0. The run reports do not settle it: they
 * rotate, they go with the state directory, and in them an empty mount point is
 * the same as a source that has no files yet. So the archive itself is asked.
 */

import { SshError } from "../../shared/errors.js";
import type { SnapshotStore } from "../../snapshots/store.js";
import type { RunStats, TargetRunReport } from "../types.js";
import { foundNoSource, hasNoFiles } from "./reports.js";

/** What is in one snapshot: "leftover" is what an earlier, killed run had copied, saved by a run that found no source. */
export type SnapshotKind = "files" | "empty" | "leftover";

/** The snapshots of an archive by what is in them, each list oldest first. */
export interface ArchiveContents {
    /** The backups. With no files in any snapshot, the empty ones: a source can simply have none yet. */
    good: string[];
    /** The other ones with nothing in them. */
    empty: string[];
    /** Not complete, and no backup, but it can have the only copy of a file. */
    leftover: string[];
    /** Whether there are files in any of them. Then an empty one holds nothing that anybody could miss. */
    hasFiles: boolean;
}

/** The part of a snapshot store that can look into a snapshot. */
type Looker = Pick<SnapshotStore, "isEmpty">;

/**
 * Sort the snapshots `names` of one archive by what is in them, going by its run
 * `reports` (newest first) where those are enough. `seen` keeps the answers for
 * the next time: a finished snapshot does not change.
 */
export async function sortArchive(
    names: readonly string[],
    reports: readonly TargetRunReport[],
    store: Looker,
    seen: Map<string, SnapshotKind>,
): Promise<ArchiveContents> {
    const kindOf = asker(reports, store, seen);
    const contents: ArchiveContents = { good: [], empty: [], leftover: [], hasFiles: false };
    for (const name of names) {
        const kind = await kindOf(name);
        contents[kind === "files" ? "good" : kind].push(name);
    }
    // One of a source that had nothing but folders is a backup of that. But there are no files in it, so the next one like it is no loss.
    const bare = new Set(reports.filter(({ stats }) => (stats?.totalFiles ?? 0) > 1 && hasNoFiles(stats as RunStats)).map((report) => report.snapshot));
    contents.hasFiles = [...contents.good, ...contents.leftover].some((name) => !bare.has(name));
    if (!contents.hasFiles) {
        const sourceless = new Set(reports.filter(foundNoSource).map((report) => report.snapshot));
        contents.good = names.filter((name) => !sourceless.has(name));
        contents.empty = names.filter((name) => sourceless.has(name));
    }
    return contents;
}

/** The newest backup among `names` (`ArchiveContents.good`), or null, without looking further back than that takes. */
export async function newestBackup(
    names: readonly string[],
    reports: readonly TargetRunReport[],
    store: Looker,
    seen: Map<string, SnapshotKind>,
): Promise<string | null> {
    const kindOf = asker(reports, store, seen);
    for (const name of [...names].reverse()) {
        if ((await kindOf(name)) === "files") {
            return name;
        }
    }
    return (await sortArchive(names, reports, store, seen)).good.at(-1) ?? null;
}

/**
 * The question of what is in a snapshot. It is only looked into when no report
 * answers: they say how many files a run found, and up to which name everything
 * was looked at before (`TargetRunReport.lookedUpTo`).
 */
function asker(reports: readonly TargetRunReport[], store: Looker, seen: Map<string, SnapshotKind>): (name: string) => Promise<SnapshotKind> {
    const byName = new Map(reports.map((report) => [report.snapshot, report]));
    const lookedUpTo = reports.find((report) => typeof report.lookedUpTo === "string")?.lookedUpTo ?? "";
    return async (name) => {
        const known = seen.get(name);
        if (known !== undefined) {
            return known;
        }
        const report = byName.get(name);
        const files = report?.stats?.totalFiles;
        // The run counted no files, so files in it are not from that run.
        const sourceless = files !== undefined && files <= 1;
        // With files that could not be copied, it can be that none was.
        const settled = !sourceless && (name <= lookedUpTo || (files !== undefined && report?.skippedFiles.length === 0));
        const empty = !settled && (await looksEmpty(name, store));
        const kind = empty ? "empty" : sourceless ? "leftover" : "files";
        seen.set(name, kind);
        return kind;
    };
}

/**
 * Whether there is nothing in a snapshot. One that cannot be opened is not called
 * empty, so it stays what it was without this look. But a server that cannot be
 * reached is no answer at all.
 */
async function looksEmpty(name: string, store: Looker): Promise<boolean> {
    try {
        return await store.isEmpty(name);
    } catch (error) {
        if (error instanceof SshError) {
            throw error;
        }
        return false;
    }
}
