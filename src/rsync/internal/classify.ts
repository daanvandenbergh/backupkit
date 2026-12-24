/**
 * The rsync exit-code table from spec section 3, as one pure classifier:
 * `classifyExit(exitCode, stderrTail)` decides promote vs retry vs fail and
 * sets the `retriable` flag the retry loop reads. Exit 255 (ssh transport) is
 * transient unless the sanitized stderr tail matches one of the three fixed
 * permanent ssh patterns, which `ssh/classify.ts` owns for the whole codebase
 * (spec section 4).
 */

import {
    describeTransientSshStderr,
    matchPermanentSshPattern,
    type PermanentSshPattern,
} from "../../ssh/classify.js";

/**
 * The message this classifier reports per permanent ssh failure class. The
 * PATTERNS themselves are deliberately NOT restated here:
 * `matchPermanentSshPattern` is the one place that owns which stderr text means
 * what. A second copy of the substrings would silently disagree the day a
 * fourth class is added - `runRemote` would stop retrying it while a transfer's
 * exit 255 kept retrying it for the target's whole attempt budget (up to ten
 * attempts with 15 s-300 s backoff).
 *
 * This is a type-level dependency too: adding a `PermanentSshPattern` variant
 * without a message here fails `npm run typecheck`, so the two cannot drift.
 */
const PERMANENT_SSH_MESSAGE: Record<PermanentSshPattern, string> = {
    "auth-failure": "ssh authentication failed (exit 255) - permanent, not retried",
    "host-key-verification":
        'ssh host key verification failed (exit 255) - permanent; pin the host key via "backupkit check"',
    "host-key-changed": "remote host key changed (exit 255) - permanent, possible MITM; a human must fix known_hosts",
};

/**
 * rsync exit codes that are transient: 10 socket I/O, 12 protocol stream,
 * 13 message I/O, 14 IPC, 21 waitpid, 30/35 timeouts.
 *
 * All seven are ONE event seen from different layers - the transport died
 * mid-transfer. Which code rsync happens to return depends on where it was
 * when the link dropped (reading the socket, writing the message pipe, reaping
 * the ssh child), and treating only some of them as retriable means a flaky
 * link loses the run on the codes that fell through to the fatal default. The
 * cost of being wrong here is asymmetric: a retry resumes the same `.partial`
 * so it costs one attempt out of the target's budget, while a missed retry
 * costs the whole run.
 */
const TRANSIENT_EXIT_CODES = new Set([10, 12, 13, 14, 21, 30, 35]);

/** rsync exit codes that are a backupkit bug or rsync-version escape: usage, protocol, unsupported action. */
const HARD_FAIL_EXIT_CODES = new Set([1, 2, 4, 5, 6]);


/**
 * What rsync's OWN stderr says, in the reader's terms.
 *
 * The exit code alone names a CLASS of failure - "rsync hard failure (exit
 * 12)" - while the one line that says WHICH failure sits in stderr and never
 * reached the log. The worst case was the jail: a `backupkit-remote` that
 * refuses a command prints `rejected` and dies, rsync reports a protocol
 * error, and the operator was told to look for "a backupkit bug or an
 * unsupported rsync" while the backup server was in fact turning the command
 * away. Every row below is a line rsync actually writes.
 *
 * Deliberately excluded: anything auth- or host-key-shaped. Exit 255 is ssh's
 * failure, `ssh/classify.ts` owns its wording, and rsync writes its own
 * unrelated `Permission denied (13)` for every unreadable source file - the
 * two were confused here once already.
 */
const STDERR_MEANING: readonly { needle: RegExp; meaning: string }[] = [
    {
        needle: /backupkit-remote: rejected/,
        meaning:
            "the backup server's backupkit-remote jail REFUSED this command - the jail script there and this client " +
            'disagree about the command shape; re-run "backupkit jail" on the server to reinstall it',
    },
    { needle: /No space left on device/, meaning: "the destination filesystem is FULL" },
    { needle: /Read-only file system/, meaning: "the destination filesystem is mounted read-only" },
    { needle: /Disk quota exceeded/, meaning: "the destination account is over its disk quota" },
    {
        needle: /Too many links/,
        meaning: "the destination filesystem's hard-link limit is exhausted - too many snapshots share one file",
    },
    {
        needle: /change_dir "([^"]*)" failed/,
        meaning: "the SOURCE directory could not be entered - it does not exist, or this user may not read it",
    },
    {
        needle: /link_stat "([^"]*)" failed/,
        meaning: "a source path could not be read - it vanished mid-run, or this user may not read it",
    },
    {
        needle: /--link-dest arg does not exist/,
        meaning:
            "the previous snapshot this run was going to hard-link against is gone - the next run makes a full copy instead",
    },
    {
        needle: /@ERROR: auth failed/,
        meaning: "the rsync DAEMON on the far side refused the login (this is rsync's own auth, not ssh's)",
    },
    { needle: /@ERROR: (chdir|Unknown module)/, meaning: "the rsync daemon has no such module, or cannot enter it" },
    {
        needle: /protocol version mismatch/,
        meaning: "the two rsync versions cannot talk to each other - upgrade the older side",
    },
    {
        needle: /connection unexpectedly closed/,
        meaning: "the far side went away before finishing - a dropped link, a killed process, or a jail that refused",
    },
    {
        needle: /IO error encountered/,
        meaning:
            "rsync hit read errors in the source, so it disabled deletion for this run - files removed at the source stay in the snapshot",
    },
    {
        needle: /failed to set (times|permissions|ownership)/,
        meaning: "the destination filesystem cannot store the metadata being copied (often exFAT, NTFS, or SMB)",
    },
    {
        needle: /mkdir "?([^"\s]*)"? failed|failed to create directory/,
        meaning: "a destination directory could not be created - check the path exists and this user may write it",
    },
    {
        needle: /opendir ".*\/\." failed/,
        meaning: "the SOURCE directory could not be listed - this user may enter it but not read it",
    },
    {
        needle: /failed verification/,
        meaning:
            "a file could not be copied intact, not even on a second try - the source disk may be failing; if only this file is affected, add it to the exclude list",
    },
];

/**
 * The jail's refusal, which is PERMANENT however rsync happens to exit.
 *
 * `backupkit-remote` prints this and dies, so rsync sees its peer vanish and
 * returns a transport code - usually 12. That put the failure on the transient
 * row: the log said "the link to the remote died mid-transfer - a network drop,
 * not your data" about a backup server that had just refused the command in
 * writing, and then retried the identical command up to ten times over the
 * target's whole backoff budget. A rejection is not ambiguous the way unknown
 * stderr is, so the retry bias does not apply to it.
 */
const JAIL_REJECTED = /backupkit-remote: rejected/;

/**
 * Lines of an exit 23 that touched metadata only: the file's content is in the
 * backup. Every word is anchored to the start of rsync's own message, never
 * searched for: a PATH may contain "xattr", and that made an unreadable
 * `xattr-notes.txt` read as "every file was copied".
 */
const METADATA_ONLY =
    /^rsync: (\[\w+\] )?(failed to (set|read xattr|re-read xattr|write xattr) |chown |chgrp |set_acl|get_acl|set_xattr_acl|copy_xattrs|rsync_xal_set|delete of stat xattr)/;

/**
 * Lines of an exit 23 about ONE source file that is therefore simply absent:
 * unreadable (with `--xattrs`, the attribute read is what fails and the file is
 * left out with it), or something the destination filesystem cannot store - a
 * name, or a link on exFAT and most SMB shares.
 */
const ONE_FILE_MISSING = new RegExp(
    [
        "^rsync: (\\[sender\\] )?(send_files failed to open |opendir |readlink_stat\\(|readlink |read errors mapping |get_xattr_(names|data): )",
        ": (File name too long|Illegal byte sequence|Invalid argument) \\(\\d+\\)$",
        '^rsync: (\\[\\w+\\] )?(symlink|link) ".* failed: (Operation not permitted|Operation not supported|Function not implemented) \\(\\d+\\)$',
    ].join("|"),
);

/** Something at the DESTINATION that the source no longer has and rsync could not delete. */
const NOT_DELETED = /^rsync: (\[generator\] (opendir "|delete_file: )|delete_file: )/;

/** Whether an rsync stderr line reports a metadata failure, i.e. the content did arrive. */
export function isMetadataOnly(line: string): boolean {
    return METADATA_ONLY.test(line);
}

/** Whether an rsync stderr line reports an extra entry left at the destination; nothing is missing from the copy. */
export function isNotDeleted(line: string): boolean {
    return NOT_DELETED.test(line);
}

/** The source directory itself could not be entered or listed, so nothing below it was seen. */
const SOURCE_GONE = /^rsync: (\[sender\] )?(change_dir "|opendir ".*\/\." failed)/;

/** The stderr line saying the source directory itself was not there or not readable, or null. */
export function sourceGone(stderr: string): string | null {
    return stderrLines(stderr).find((line) => SOURCE_GONE.test(line)) ?? null;
}

/** Whether source files disappeared while rsync ran - one temp file, or the whole disk. */
export function sawVanished(stderr: string): boolean {
    return stderrLines(stderr).some((line) => /^(file|directory) has vanished: /.test(line));
}

/**
 * The stderr line that makes an exit 23 UNFIT to save as a backup, or null when
 * the exit 23 is the harmless kind. `stderr` is the raw, multi-line capture.
 *
 * rsync uses one exit code for "a file in your home directory could not be
 * read", for "the source was not there" and for "the server could not write".
 * All three used to be saved as a snapshot with a warning: a source that may be
 * entered but not listed gave an EMPTY one, a full server 76 files of 3001.
 *
 * An ALLOWLIST on purpose: a line nobody has classified means nothing is saved,
 * the run is reported as failed, and the line is quoted. A wrong refusal is loud
 * and costs one run; a wrong acceptance is found at restore.
 *
 * `extrasAreHarmless`: a file rsync could not DELETE is an extra one, which a
 * mirror may carry (a volume root has directories nobody may remove). In a
 * staging directory it can be the half-copied file the run is trying to get
 * rid of, so only the caller knows.
 */
export function spoiledBy(stderr: string, extrasAreHarmless: boolean): string | null {
    return (
        stderrLines(stderr).find(
            (line) =>
                /^ERROR: .* failed verification/.test(line) ||
                SOURCE_GONE.test(line) ||
                (line.startsWith("rsync: ") &&
                    !METADATA_ONLY.test(line) &&
                    !ONE_FILE_MISSING.test(line) &&
                    !(extrasAreHarmless && NOT_DELETED.test(line))),
        ) ?? null
    );
}

/**
 * The files rsync itself reports it left DAMAGED at the destination, as paths
 * relative to `sourceRoot` - or null when one of them cannot be placed under it.
 *
 * A file that changes or fails to read while it is copied is caught by rsync's
 * own checksum and copied again. When the second try fails too, rsync says
 * "update discarded" - and with `--partial` it still leaves the damaged copy
 * under the file's real name, at full size (measured, rsync 3.4.4). The same
 * happens, without that line, when the file is gone or cannot be opened any
 * more by the second try.
 */
export function damagedFiles(stderr: string, sourceRoot: string): string[] | null {
    const unread = new Set<string>();
    const damaged = new Set<string>();
    for (const line of stderrLines(stderr)) {
        const failed = /^ERROR: (.*) failed verification -- update/.exec(line);
        if (failed !== null) {
            damaged.add(unescapeName(failed[1]));
            continue;
        }
        const misread = /read errors mapping "(.*)": /.exec(line);
        if (misread !== null) {
            unread.add(misread[1]);
            continue;
        }
        const lost = /^(?:file has vanished: |rsync: (?:\[sender\] )?send_files failed to open )"(.*)"/.exec(line);
        if (lost !== null && unread.has(lost[1])) {
            const path = below(sourceRoot, lost[1]);
            if (path === null) {
                return null;
            }
            damaged.add(path);
        }
    }
    return [...damaged];
}

/**
 * The source paths an exit 23 could not read, relative to `sourceRoot` - or
 * null when its stderr reports anything else as well, or a path that cannot be
 * placed under the source. Metadata lines do not count: they leave no file out.
 */
export function unreadablePaths(stderr: string, sourceRoot: string): string[] | null {
    const paths: string[] = [];
    for (const line of stderrLines(stderr)) {
        if (!line.startsWith("rsync: ") || METADATA_ONLY.test(line)) {
            continue;
        }
        const unreadable =
            /^rsync: (?:\[sender\] )?(?:send_files failed to open |opendir |readlink_stat\(|readlink |get_xattr_names: llistxattr\()"([^"]*)"/.exec(line);
        const path = unreadable === null ? null : below(sourceRoot, unreadable[1]);
        if (path === null) {
            return null;
        }
        paths.push(path);
    }
    return paths;
}

/** A path as rsync printed it, relative to `sourceRoot`; null when it is not below it. */
function below(sourceRoot: string, printed: string): string | null {
    const path = unescapeName(printed);
    const root = sourceRoot.endsWith("/") ? sourceRoot : `${sourceRoot}/`;
    return path.startsWith(root) && path.length > root.length ? path.slice(root.length) : null;
}

/** Undo rsync's `\#ooo` (octal byte) escaping of the characters it does not print. */
function unescapeName(name: string): string {
    const bytes: Buffer[] = [];
    let last = 0;
    for (const match of name.matchAll(/\\#([0-7]{3})/g)) {
        bytes.push(Buffer.from(name.slice(last, match.index)), Buffer.from([parseInt(match[1], 8)]));
        last = match.index + match[0].length;
    }
    return Buffer.concat([...bytes, Buffer.from(name.slice(last))]).toString("utf8");
}

/** The trimmed lines of a raw stderr capture. */
function stderrLines(stderr: string): string[] {
    return stderr.split("\n").map((line) => line.trim());
}

/** The last non-empty line of a sanitized tail that looks like rsync reporting an error, or null. */
function rsyncErrorLine(stderrTail: string): string | null {
    const lines = stderrTail
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    // Last match, not first: rsync prints the specific failure and THEN its
    // generic `rsync error: ... at main.c(...)` summary, so scanning forward
    // for the useful line means walking back past the summary.
    for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (/^(rsync:|ERROR:|@ERROR|backupkit-remote:)/.test(line) && !/^rsync error: .* at [a-z_]+\.c\(/.test(line)) {
            return line;
        }
    }
    return null;
}

/** How much of rsync's own stderr line is carried into the message before it is trimmed. */
const SAID_MAX_CHARS = 300;

/** The matched meaning (or null) and the quoted `[rsync said: ...]` clause (or "") for one tail. */
function rsyncStderrParts(stderrTail: string): { meaning: string | null; quoted: string } {
    const meaning = STDERR_MEANING.find(({ needle }) => needle.test(stderrTail))?.meaning ?? null;
    const said = rsyncErrorLine(stderrTail);
    const trimmed = said === null || said.length <= SAID_MAX_CHARS ? said : `${said.slice(0, SAID_MAX_CHARS)}...`;
    return { meaning, quoted: trimmed === null ? "" : ` [rsync said: ${trimmed}]` };
}

/**
 * The plain-language reading of an rsync stderr tail plus the one line rsync
 * actually wrote, or null when the tail says nothing recognisable. `tail` must
 * already be sanitized.
 */
export function describeRsyncStderr(stderrTail: string): string | null {
    const { meaning, quoted } = rsyncStderrParts(stderrTail);
    if (meaning === null && quoted === "") {
        return null;
    }
    return `${meaning ?? "rsync reported a failure"}${quoted}`;
}

/**
 * One rsync failure worded for a person: the SPECIFIC cause when stderr named
 * one, the exit-code row's generic reading when it did not, the exit code
 * itself, and rsync's own line as evidence.
 *
 * The specific reading REPLACES the generic one rather than following it.
 * Appending produced sentences that said the same thing twice and contradicted
 * themselves in between - "rsync file I/O error (exit 11) - disk full or
 * destination unwritable - the destination filesystem is FULL", and worse,
 * "the link to the remote died mid-transfer - a network drop, not your data -
 * the far side went away before finishing ... or a jail that refused". The
 * exit code stays, because it is the fact that decided retry vs fail.
 */
function transferMessage(generic: string, exitCode: number | null, stderrTail: string): string {
    const { meaning, quoted } = rsyncStderrParts(stderrTail);
    if (meaning === null) {
        return `${generic}${quoted}`;
    }
    return `${meaning} (rsync exit ${exitCode ?? "signal"})${quoted}`;
}

/** Outcome class of one rsync exit, mirroring the spec's exit-code table rows. */
export type ExitClass =
    | "ok"
    | "warning"
    | "transient"
    | "disk"
    | "hard"
    | "signal"
    | "fatal";

/** Full classification of one rsync exit for the retry loop and the run report. */
export interface ExitClassification {
    /** Table row this exit landed on. */
    class: ExitClass;
    /** True when the retry loop may run another attempt (the sole flag it reads). */
    retriable: boolean;
    /** True when the partial may be promoted to a complete snapshot (exit 0/23/24). */
    promote: boolean;
    /** Human summary of the row, used as the TransferError message on failure. */
    message: string;
}

/** Build a classification row. */
function row(cls: ExitClass, retriable: boolean, promote: boolean, message: string): ExitClassification {
    return { class: cls, retriable, promote, message };
}

/**
 * Classify one rsync exit per the spec section 3 table. `exitCode` null means
 * the child died on a signal. `stderrTail` MUST already be sanitized
 * (shared/sanitize) - the permanent ssh patterns are matched against the
 * sanitized tail by contract.
 */
export function classifyExit(exitCode: number | null, stderrTail: string): ExitClassification {
    if (exitCode === null || exitCode === 20) {
        return row("signal", false, false, "rsync terminated by signal - not retried (shutdown path)");
    }
    if (exitCode === 0) {
        return row("ok", false, true, "rsync completed");
    }
    if (exitCode === 24) {
        return row("warning", false, true, "rsync completed with vanished source files (exit 24)");
    }
    if (exitCode === 23) {
        return row("warning", false, true, transferMessage("rsync completed with skipped files (exit 23)", exitCode, stderrTail));
    }
    if (JAIL_REJECTED.test(stderrTail)) {
        return row(
            "fatal",
            false,
            false,
            transferMessage(`the backup server refused the command (rsync exit ${exitCode})`, exitCode, stderrTail),
        );
    }
    if (TRANSIENT_EXIT_CODES.has(exitCode)) {
        return row(
            "transient",
            true,
            false,
            transferMessage(
                `the link to the remote died mid-transfer (rsync exit ${exitCode}) - a network drop, not your data`,
                exitCode,
                stderrTail,
            ),
        );
    }
    if (exitCode === 255) {
        const pattern = matchPermanentSshPattern(stderrTail);
        if (pattern !== null) {
            return row("fatal", false, false, PERMANENT_SSH_MESSAGE[pattern]);
        }
        const cause = describeTransientSshStderr(stderrTail);
        return row("transient", true, false, `ssh transport error (exit 255)${cause === null ? "" : ` - ${cause}`}`);
    }
    if (exitCode === 11) {
        return row(
            "disk",
            false,
            false,
            transferMessage("rsync file I/O error (exit 11) - disk full or destination unwritable", exitCode, stderrTail),
        );
    }
    if (HARD_FAIL_EXIT_CODES.has(exitCode)) {
        return row(
            "hard",
            false,
            false,
            transferMessage(
                `rsync hard failure (exit ${exitCode}) - likely a backupkit bug or an unsupported rsync; not retried`,
                exitCode,
                stderrTail,
            ),
        );
    }
    return row("fatal", false, false, transferMessage(`rsync failed (exit ${exitCode}) - not retried`, exitCode, stderrTail));
}
