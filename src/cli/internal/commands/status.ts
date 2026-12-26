/**
 * The `backupkit status` command: one padEnd-aligned row per target (or a
 * single JSON document with --json). A pure view over `Backupkit.status()`;
 * `service status` reuses the row formatter under its unit-state header.
 */

import type { TargetStatus } from "../../../engine/types.js";
import { describeLastSuccess, formatUtc } from "../../../shared/format.js";
import { describeError } from "../../../shared/errors.js";
import type { CliDeps, EngineLike } from "../context.js";
import { alignRows, parseFlags, selectTargets, timeAgo, timeUntil } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/** How much of a failure explanation one status line carries before it is trimmed. */
const ERROR_MAX_CHARS = 800;

/**
 * The "why is this target failing" block printed under the table.
 *
 * The table answers everything except the one question a person opens
 * `backupkit status` to ask. `failed 9` and a next-due six hours out told them
 * something was wrong, how badly, and nothing whatever about what - so the
 * only way to find out was to go and read the log. A column cannot hold a
 * sentence, so this goes underneath, once per failing target - and once per
 * target that is simply not being backed up: no failure is recorded when the
 * server cannot be reached or nothing is running, and the table then read
 * `success` and 0 failures for as long as that lasted. The last backup of any
 * other target can miss a file, and `warning` does not say which.
 */
function failureNotes(rows: TargetStatus[], now: Date): string[] {
    const lines: string[] = [];
    /** A message, cut off where it gets too long for a line. */
    const short = (text: string): string => (text.length > ERROR_MAX_CHARS ? `${text.slice(0, ERROR_MAX_CHARS)}...` : text);
    for (const row of rows) {
        // Also of a target that fails since: it can be why. After a source has
        // shrunk nothing is deleted, and then the disk is full.
        if (row.lastWarning !== null) {
            lines.push("", `${row.target}: Warning: the last backup has a problem`, `  ${short(row.lastWarning)}`);
        }
        if (row.lastError === null && !row.overdue) {
            continue;
        }
        const error = row.lastError;
        const when = row.lastErrorAt === null ? "" : `${formatUtc(new Date(row.lastErrorAt))}: `;
        const times = row.consecutiveFailures > 1 ? `, failed ${row.consecutiveFailures} times in a row` : "";
        const lastSuccess = describeLastSuccess(row.lastSuccessAt === null ? null : new Date(row.lastSuccessAt), now);
        const unclaimed =
            row.lastSuccessAt !== null || row.lastSnapshot === null
                ? []
                : [
                      `  No run of this target is known to have made the newest snapshot there, ${row.lastSnapshot}: another target can have ` +
                          'the same "destination", and may have deleted what this one made, or the run history is gone or could not be written (`backupkit check` says so). The next backup finds out.',
                  ];
        lines.push("");
        if (error === null) {
            lines.push(`${row.target}: NOT BACKED UP - ${lastSuccess}`, ...unclaimed);
            lines.push(
                "  No failed run is on record, and one can be going on right now. If not: is `backupkit start`, the service or your cron job running, was it started again after the " +
                    `last change of the config, and can it reach the server? \`backupkit run ${row.target}\` backs it up now, or says what is wrong.`,
            );
            continue;
        }
        lines.push(`${row.target}: FAILED - ${lastSuccess}${times}`);
        lines.push(`  ${when}${short(error)}`, ...unclaimed);
        if ((row.consecutiveFailures > 0 || !row.due) && row.nextDueAt !== null) {
            const when = timeUntil(row.nextDueAt, now);
            const at = `${when} (${formatUtc(new Date(row.nextDueAt))})`;
            lines.push(
                row.due
                    ? `  ${when === "due now" ? "Another try is due now" : `Trying again ${at}`}; \`backupkit run ${row.target}\` tries it now.`
                    : `  That was an extra run: this schedule window has its backup, the next one is due ${at}.`,
            );
        }
    }
    return lines;
}

/**
 * Render status rows as aligned plain-text lines: the table, then a short
 * explanation under it for every target that is failing or overdue, or whose
 * last backup has a problem. `now` is
 * injectable so the relative LAST SUCCESS column is testable.
 */
export function formatStatusRows(rows: TargetStatus[], now: Date = new Date()): string[] {
    if (rows.length === 0) {
        return ["no targets configured"];
    }
    const table = alignRows(
        ["TARGET", "LAST SNAPSHOT", "LAST SUCCESS", "NEXT DUE", "LAST RESULT", "FAILS", "LOCK"],
        rows.map((row) => [
            row.target,
            row.lastSnapshot ?? "-",
            // Both time columns read the same way, and the exact instants stay
            // in `--json` for anything that needs to compute on them.
            timeAgo(row.lastSuccessAt, now),
            timeUntil(row.nextDueAt, now),
            row.lastResult ?? "-",
            String(row.consecutiveFailures),
            row.lockHeld ? "held" : "-",
        ]),
    );
    return [...table, ...failureNotes(rows, now)];
}

/**
 * The rows of `status` for the named targets, or all, those as lines to print, and the exit code: 1 when there is one whose run history cannot be
 * read. That is said on stderr, and the others have their rows: one such folder hid that another target was failing.
 */
export async function readStatus(engine: EngineLike, targets: string[] | undefined, deps: CliDeps): Promise<{ rows: TargetStatus[]; lines: string[]; code: number }> {
    let code = 0;
    const onError = (error: unknown): void => {
        code = 1;
        deps.stderr(`Error: ${describeError(error)}`);
    };
    const rows = await engine.status({ ...(targets === undefined ? {} : { targets }), onError });
    return { rows, lines: code !== 0 && rows.length === 0 ? [] : formatStatusRows(rows), code };
}

/** The `backupkit status` command entry. */
export async function statusCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseFlags(
        argv,
        { json: { type: "boolean" }, config: { type: "string" } },
        true,
    );
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.status);
        return 0;
    }
    const { config, engine } = deps.loadContext(values.config as string | undefined, { json: values.json === true });
    const targets = selectTargets(positionals, config);
    const { rows, lines, code } = await readStatus(engine, targets, deps);
    if (values.json === true) {
        deps.stdout(JSON.stringify(rows, null, 2));
        return code;
    }
    lines.forEach((line) => deps.stdout(line));
    return code;
}
