/**
 * Human formatting (timestamps, bytes, durations), the size grammar shared by
 * `minFree` and `bwlimit`, and `formatEndpoint` - the ONLY place `user@host:`
 * prefixing and IPv6 bracketing happen in the codebase.
 */

import type { Endpoint } from "./types.js";

/** Left-pad a non-negative integer with zeros to the given width. */
function pad(value: number, width = 2): string {
    return String(value).padStart(width, "0");
}

/**
 * THE human-facing timestamp: `YYYY-MM-DDTHH:mm:ssZ` in UTC, truncated to
 * whole seconds. Every timestamp a USER reads goes through here - CLI table
 * columns, lock details - so the whole tool speaks one format and one
 * timezone. The one exception is the LOG line prefix, which is this format
 * plus `.sss` (i.e. `toISOString()`): a busy run emits many lines inside a
 * second, and second precision would lose their order irrecoverably.
 *
 * The `Z` is load-bearing, not decoration: it is the ISO-8601 zone designator
 * for UTC. Without it the same string denotes LOCAL time by the standard (and
 * to `Date.parse`), so a reader in another timezone would misread every
 * backup time by their offset.
 *
 * MACHINE-facing timestamps are deliberately NOT this either: `--json` output,
 * the on-disk run reports, and the lock meta stay strict `toISOString()` so
 * existing `jq` and `Date.parse` consumers keep working. Snapshot DIRECTORY
 * names are this string with the colons removed (`:` is illegal on exFAT/
 * NTFS/SMB destinations) - see `shared/snapshot-name.ts`, which derives them
 * from here so the two can never drift.
 */
export function formatUtc(date: Date): string {
    return (
        `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
        `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`
    );
}

/** Binary multiplier per size-suffix letter. */
const SIZE_MULTIPLIER: Record<string, number> = {
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
};

/** Absolute size token: digits (optional decimal) + one of K/M/G/T (binary units). */
const SIZE_REGEX = /^([0-9]+(?:\.[0-9]+)?)([KMGT])$/;

/** Percent token: digits (optional decimal) + "%". */
const PERCENT_REGEX = /^([0-9]+(?:\.[0-9]+)?)%$/;

/** rsync bwlimit token: digits (optional decimal) + optional K/M/G suffix. */
const BWLIMIT_REGEX = /^[0-9]+(\.[0-9]+)?[KMG]?$/;

/**
 * Parse an absolute size token ("500M", "10G", "1.5T") into bytes using
 * binary units. Returns null when the token does not match the grammar.
 */
export function parseSize(text: string): number | null {
    const match = SIZE_REGEX.exec(text);
    if (match === null) {
        return null;
    }
    return Number(match[1]) * SIZE_MULTIPLIER[match[2]];
}

/** Parsed minFree floor: a percentage of the filesystem or an absolute byte count. */
export type MinFree =
    | {
          /** Discriminator: percentage of the archive filesystem. */
          kind: "percent";
          /** Percentage value, 0-50. */
          percent: number;
      }
    | {
          /** Discriminator: absolute byte floor. */
          kind: "bytes";
          /** Byte count (binary units). */
          bytes: number;
      };

/**
 * Parse a minFree token: "N%" (0-50) or an absolute size "10G"/"500M"
 * (binary units, K/M/G/T). Returns null for anything outside the grammar,
 * including a percentage above 50.
 */
export function parseMinFree(text: string): MinFree | null {
    const percentMatch = PERCENT_REGEX.exec(text);
    if (percentMatch !== null) {
        const percent = Number(percentMatch[1]);
        return percent <= 50 ? { kind: "percent", percent } : null;
    }
    const bytes = parseSize(text);
    return bytes === null ? null : { kind: "bytes", bytes };
}

/**
 * Whether rsync takes a bwlimit token: a bare number (KiB/s) or a number with a
 * K/M/G suffix, passed on verbatim as one `--bwlimit=<v>` argv element. "0" is
 * no limit. Below 512 bytes a second rsync refuses it, so every run failed; from
 * 2 TiB on it overflows into some other limit, which can be a very slow one.
 */
export function isValidBwlimit(text: string): boolean {
    if (!BWLIMIT_REGEX.test(text)) {
        return false;
    }
    const bytes = parseSize(/[KMG]$/.test(text) ? text : `${text}K`) as number;
    return bytes === 0 || (bytes >= 512 && bytes <= 1024 ** 4);
}

/** Binary byte-unit labels, ascending. */
const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * Format a byte count for humans using binary units: "812 B", "10.0 MiB",
 * "1.5 GiB". One decimal from KiB upward.
 */
export function formatBytes(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

/**
 * Format a duration for humans: "743ms", "41s", "2m 5s", "1h 4m", "2d 3h".
 * Two largest applicable units, integer values. A negative one (the clock moved
 * back in between) reads as 0ms.
 */
export function formatDuration(ms: number): string {
    if (ms < 1000) {
        return `${Math.max(0, Math.round(ms))}ms`;
    }
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) {
        return `${seconds}s`;
    }
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
        const rest = seconds % 60;
        return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        const rest = minutes % 60;
        return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
    }
    const days = Math.floor(hours / 24);
    const rest = hours % 24;
    return rest === 0 ? `${days}d` : `${days}d ${rest}h`;
}

/**
 * Format an endpoint for rsync/display - the single owner of `user@host:`
 * prefixing and IPv6 bracketing. Local endpoints are the bare path. Explicit
 * remotes are `user@host:path` with an IPv6 host bracketed. Alias remotes are
 * `alias:path` - no `user@`, no brackets (the alias charset cannot contain
 * `:` or `@`, so rsync's host split is unambiguous). Ports never appear here;
 * they travel in the ssh tokens.
 */
export function formatEndpoint(endpoint: Endpoint): string {
    if (endpoint.kind === "local") {
        return endpoint.path;
    }
    const remote = endpoint.remote;
    if (remote.kind === "alias") {
        return `${remote.alias}:${endpoint.path}`;
    }
    const host = remote.host.includes(":") ? `[${remote.host}]` : remote.host;
    return `${remote.user}@${host}:${endpoint.path}`;
}

/**
 * True when ANSI color may be written to this stream: a terminal is on the
 * other end that knows colours (not `TERM=dumb`), and the user has not opted
 * out with a non-empty `NO_COLOR` (https://no-color.org). A pipe, a file, the journal, launchd's log - none
 * is a TTY - so those keep the plain bytes they are grepped for.
 */
export function wantsColor(stream: { isTTY?: boolean }, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
    return stream.isTTY === true && (env.NO_COLOR ?? "") === "" && env.TERM !== "dumb";
}

/**
 * The blocks that lead an outcome on a terminal, each with its SGR colour. The
 * WORD says whether there is a backup, the colour who has to act: a yellow
 * `FAILED` is tried again by itself, a red one needs a person. All nine wide, so
 * a screen of scrollback is read down one column.
 */
const BADGE = {
    ok: ["   OK    ", "32"],
    warning: [" WARNING ", "33"],
    retrying: [" FAILED  ", "33"],
    failed: [" FAILED  ", "31"],
    error: ["  ERROR  ", "31"],
} as const;

/** What stands in for a block on a log line that is no outcome, so that the targets stay below each other. */
export const NO_BADGE = " ".repeat(10);

/**
 * The words that make a line an outcome, exactly where backupkit's own lines put
 * them: first, or right after `<target>: `. Anchored there on purpose - the same
 * word later in a sentence is quoted text, often a remote peer's, and must never
 * colour the line. A label itself is no target: `Error: NOT BACKED UP: web`.
 */
const OUTCOME = /^((?!(?:Success|Warning|Error): )\S+: )?(Success: |Warning: |Error: |FAILED - |FAILED\b|NOT BACKED UP\b|Check FAILED\b|Check passed\b|Restored snapshot\b)/;

/** A row of the `status` table, which begins with the state of its target. */
const STATE_ROW = /^(OK|WARNING|FAILED) {2,}/;

/** The labels that say no more than their block does, and are left out next to it. */
const SAID_BY_BADGE = ["Success: ", "Warning: ", "Error: ", "FAILED - "];

/** Which block a line gets, by its label, whether that is about one target, and what follows it. */
function badgeFor(label: string, target: boolean, rest: string): keyof typeof BADGE {
    switch (label) {
        case "Success: ":
        case "Check passed":
        case "Restored snapshot":
            return "ok";
        case "Warning: ":
            return /^(?:\d+ of \d+ targets? )?(?:not backed up|backup failed)\b/i.test(rest) ? "retrying" : "warning";
        case "Error: ":
            return target || rest.startsWith("NOT BACKED UP") ? "failed" : "error";
        default:
            return "failed";
    }
}

/**
 * What stands out in the sentence behind a block. In its colour (the group): that there is no backup, or not a whole one,
 * how old the last one is, and the targets to look at. In cyan: a command of ours, and where the advice begins.
 */
const KEY_WORDS =
    /(\bNOT (?:BACKED UP|backed up|complete)\b|\bFAILED\b|\bNO successful backup\b|\bnever backed up\b|\blast (?:successful )?backup (?:was )?(?:just now|\d[\da-z ]*? ago)\b|(?<=but look at )[^:]+)|`backupkit [^`]+`|\bFix:/g;

/** `text` in the SGR style `code`, and the normal one after it. */
function style(code: string, text: string): string {
    return `\x1b[${code}m${text}\x1b[0m`;
}

/**
 * Render one line for a terminal by its outcome: a solid block that says `OK`,
 * `WARNING`, `FAILED` or `ERROR`, always in the same column. A label in the
 * middle of the line, behind target names of all lengths, had to be read to be
 * seen, and a week of failures was missed that way. Behind it only what leads the
 * sentence has the colour of the block: the target, or without one what comes
 * before the first comma, colon or dash. The rest is text like any other, except
 * for its `KEY_WORDS` and, of a success, the details behind the dash, which are
 * grey: with every line in one colour, nothing in it stood out. A line that is no
 * outcome is returned unchanged.
 */
export function paintLine(line: string): string {
    /** The block, what leads the sentence, the sentence with its key words, and its details. */
    const paint = ([word, color]: (typeof BADGE)[keyof typeof BADGE], lead: string, text: string, details = ""): string => {
        const said = text.replace(KEY_WORDS, (words, strong?: string) => style(strong === undefined ? "36" : `1;${color}`, words));
        return `${style(`1;7;${color}`, word)} ${style(`1;${color}`, lead)}${said}${details === "" ? "" : paintDim(details)}`;
    };
    const row = STATE_ROW.exec(line);
    if (row !== null) {
        const [target] = /^\S*/.exec(line.slice(NO_BADGE.length)) as RegExpExecArray;
        return paint(BADGE[row[1].toLowerCase() as "ok" | "warning" | "failed"], target, line.slice(NO_BADGE.length + target.length));
    }
    const match = OUTCOME.exec(line);
    if (match === null) {
        return line;
    }
    const [all, target = "", label] = match;
    const rest = line.slice(all.length);
    const kind = badgeFor(label, target !== "", rest);
    const text = (SAID_BY_BADGE.includes(label) ? "" : label) + rest;
    const lead = target === "" ? (/^.*?(?=[,:] | - |$)/.exec(text)?.[0] ?? "") : target;
    const said = target === "" ? text.slice(lead.length) : text;
    // Not when there is a command in them.
    const details = kind === "ok" ? (/ - [^`]*$/.exec(said)?.[0] ?? "") : "";
    return paint(BADGE[kind], lead, said.slice(0, said.length - details.length), details);
}

/** Render a line that is no outcome, but progress: below the sentences next to the blocks, and grey behind its target. */
export function paintProgress(line: string): string {
    const target = /^\S+: /.exec(line)?.[0] ?? "";
    return `${NO_BADGE}${target}${paintDim(line.slice(target.length))}`;
}

/** The first five of `names`, and how many more there are. */
export function firstFew(names: readonly string[]): string {
    return `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
}

/** Grey: a timestamp, progress and details, so that the outcomes are what is read. */
export function paintDim(text: string): string {
    return style("2", text);
}

/** How far ahead of now a recorded time may lie before the clock is to blame: 5 minutes of ordinary correction. */
export const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * The one sentence every "this did not back up" line ends on: when the data
 * was last safe, as an age (the question) and an instant (the evidence).
 * `null` means no completed backup is on record. A date far AHEAD of now is a
 * clock that was wrong when it was written, and says so: "just now (2029-...)"
 * read as a fresh backup.
 */
export function describeLastSuccess(at: Date | null, now: Date): string {
    if (at === null) {
        return "there is NO successful backup on record";
    }
    const age = now.getTime() - at.getTime();
    if (age < -CLOCK_SLACK_MS) {
        return `last successful backup is dated in the FUTURE (${formatUtc(at)}), so this host's clock is or was wrong`;
    }
    return `last successful backup was ${age < 1000 ? "just now" : `${formatDuration(age)} ago`} (${formatUtc(at)})`;
}
