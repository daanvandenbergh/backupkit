/**
 * The rsync exit-code table from spec section 3, as one pure classifier:
 * `classifyExit(exitCode, stderrTail)` decides promote vs retry vs fail and
 * sets the `retriable` flag the retry loop reads. Exit 255 (ssh transport) is
 * transient unless the sanitized stderr tail matches one of the three fixed
 * permanent ssh patterns, which `ssh/classify.ts` owns for the whole codebase
 * (spec section 4).
 */

import { sanitize } from "../../shared/sanitize.js";
import {
    describeTransientSshStderr,
    JAIL_REFUSED,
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
    "auth-failure": 'ssh authentication failed (exit 255) - the server refused the key; "backupkit check" says what to do',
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


/** What is wrong when a server writes something of its own before what it was asked for. */
export const SERVER_TALKS =
    "the server prints text of its own when backupkit logs in, and rsync cannot read past that - " +
    "take what prints it out of `~/.bashrc` (or the like) of that account, or let it print in a terminal only";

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
    JAIL_REFUSED,
    { needle: /No space left on device/, meaning: "the destination filesystem is FULL" },
    { needle: /Read-only file system/, meaning: "the destination filesystem is mounted read-only" },
    { needle: /Disk quota exceeded/, meaning: "the destination account is over its disk quota" },
    {
        needle: /Too many links/,
        meaning: "the destination filesystem's hard-link limit is exhausted - too many snapshots share one file",
    },
    {
        needle: /change_dir "([^"]*)" failed/,
        meaning: "the SOURCE directory could not be entered - it does not exist, is a file, or this user may not read it",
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
        needle: /Corrupt \S*rsync\.%stat xattr attached to/,
        meaning:
            "the owner and mode that were recorded for a file in the archive cannot be read, as after a crash while it was written, and rsync stops at such a file - " +
            "delete its attribute rsync.%stat (user.rsync.%stat on Linux), or that file",
    },
    {
        needle: /got a block match with no basis file/,
        meaning:
            "the older version of a file was gone while rsync updated it - another program changed the copy, or the disk of the copy takes two names in the " +
            "source for one, such as Docs and docs (then rename one of them); the next run goes on",
    },
    {
        needle: /@ERROR: auth failed/,
        meaning: "the rsync DAEMON on the far side refused the login (this is rsync's own auth, not ssh's)",
    },
    {
        needle: /overflow: xflags=|buffer overflow: recv_file_entry/,
        meaning:
            "one path in the source is longer than the rsync that receives it can take (1023 bytes on a Mac, 4095 on Linux, " +
            "and most letters outside English are 2 or 3), and that ends every run - shorten that path, or add its folder to the " +
            "exclude list; it comes right after the one that rsync names behind lastname=",
    },
    { needle: /@ERROR: (chdir|Unknown module)/, meaning: "the rsync daemon has no such module, or cannot enter it" },
    {
        needle: /protocol version mismatch/,
        // The version of the other side was looked at before, so what rsync read there is no number of another version.
        meaning: SERVER_TALKS,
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
        needle: /(opendir |readdir\()"[^"]*\/\."/,
        meaning: "the SOURCE directory could not be listed - this user may enter it but not read it",
    },
    {
        needle: /failed verification/,
        meaning:
            "a file could not be copied intact, not even on a second try - a file that is rewritten all the time does this, and so does a failing disk; if it is always the same file, copy it to another one first and back that up, or add it to the exclude list",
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
 * Lines of an exit 23 about ONE source file that could not be read and is
 * therefore absent. With `--xattrs`, the attribute read is what fails and the
 * file is left out with it. The path is matched up to the LAST quote it can
 * be: a name may contain quotes itself, and cutting `docs/"Draft".pdf` at the
 * first one left the whole of `docs` out of the backup. A folder on a share can
 * be opened by an account that may not list it: that is `readdir`.
 */
const UNREADABLE =
    /^rsync: (?:\[sender\] )?(?:send_files failed to open "(.*)"|opendir "(.*)" failed|readdir\("(.*)"\): |readlink_stat\("(.*)"\) failed|readlink "(.*)" failed|get_xattr_names: llistxattr\("(.*)",|get_xattr_data: lgetxattr\("(.*)","[^"]*",)/;

/**
 * Lines of an exit 23 about one file that is not in the copy because its disk
 * takes two names for one, and one of the two is a folder: `BUILD` next to
 * `build/`. Whichever comes second finds the wrong thing there, or no folder.
 */
const NAME_TAKEN =
    /^(recv_files: ".*" is a directory|rsync: \[(generator|receiver)\] (recv_generator: )?(failed to )?(stat|mkdir|mkstemp|rename|link|symlink) ".*: (Not a directory|Is a directory|No such file or directory) \(\d+\))$/;

/**
 * Lines of an exit 23 about one source file the DESTINATION cannot store - a
 * name, a link on exFAT and most SMB shares (see also `NAME_TAKEN`) - or that
 * rsync itself cannot handle (see `UNLISTED`). Such a file never leaves a
 * half-copied one behind.
 */
const CANNOT_STORE =
    /^rsync: (.*: (File name too long|Illegal byte sequence|Invalid argument)|(\[\w+\] )?(symlink|link|mknod) ".* failed: (Operation not permitted|Operation not supported|Function not implemented)) \(\d+\)$/;

/** One of those about a device or a pipe, which rsync does not count among the files. */
const NO_DEVICES = /^rsync: (\[\w+\] )?mknod "/;

/** Lines about a source path that rsync left out of its own list, relative to the source, and what is wrong with it. */
const UNLISTED: readonly { line: RegExp; reason: string }[] = [
    { line: /^(?:filename overflows max-path len by \d+|skipping overly long name): (.*)$/, reason: "the path is too long for rsync" },
];

/**
 * A file that changed or failed while it was read. Not a missing file by
 * itself: rsync copies it once more, and says so on a line of its own when
 * that fails too (see `damagedFiles`).
 */
const MISREAD = /^rsync: (?:\[sender\] )?read errors mapping "(.*)"/;

/**
 * An attribute that could not be read from a `._name` file. On a disk that has
 * no extended attributes, macOS keeps those of `name` in such a file, shows it
 * in every listing, and lets nobody read attributes of the file itself.
 */
const SIDECAR = {
    /** Whether the line is about that. In two parts: as one pattern, a single long line took minutes. */
    test: (line: string): boolean =>
        /^rsync: (\[\w+\] )?(failed to (re-)?read xattr |get_xattr_names: llistxattr\("|get_xattr_data: lgetxattr\(")/.test(line) &&
        /\/\._[^/]*"/.test(line),
};

/** Something at the DESTINATION that the source no longer has and rsync could not delete. */
const NOT_DELETED = /^rsync: (\[generator\] (opendir "|readdir\("|delete_file: )|delete_file: )/;

/**
 * A file that is not in the copy because rsync could not delete the old thing
 * of that name there. One of the few lines without "rsync: " in front.
 */
const NO_ROOM = /^could not make way for new [a-z ]+: (.*)$/;

/** The reason that `skippedPaths` gives for such a file. */
export const IN_THE_WAY = "what has this name in the copy could not be deleted";

/** The reason for a device that the account which writes the copy may not make. rsync says that on stdout only, and exits 0. */
export const NO_DEVICE = "only root can make a device";

/**
 * Whether the line is about a file whose content did arrive: only metadata is
 * missing; or the old copy could not be read to compare with, and rsync sent
 * the whole file; or the disk refused a second name for a symlink of the
 * snapshot before (HFS+, exFAT), and rsync made a new one; or it is a `._name`
 * file at the DESTINATION, whose own attributes nobody may read there (see
 * `SIDECAR`).
 */
function contentArrived(line: string): boolean {
    return (
        METADATA_ONLY.test(line) ||
        /^rsync: \[generator\] (failed to open ".*", continuing: |open ".*": Permission denied \(\d+\)$)/.test(line) ||
        /^rsync: \[generator\] failed to hard-link .*: Operation not supported \(\d+\)$/.test(line) ||
        (SIDECAR.test(line) && /^rsync: \[(receiver|generator)\] /.test(line))
    );
}

/**
 * What the line says of a file whose content is in the copy, or null for a line that says anything else: the
 * beginning of rsync's sentence, without the name, and the error. A disk can make rsync say the same of each file: about
 * the `._name` files of macOS on exFAT, an owner that it refuses, or a hard link that it does not have.
 * After 100,000 of them the output was cut off, and then nobody could tell what was missing: every run failed, for ever.
 *
 * A hard link that was refused is missing. But that it was refused once is all there is to know: the next pass copies
 * every name by itself, and says what is missing then.
 */
export function ofEveryFile(line: string): string | null {
    const refused = /^rsync: (\[\w+\] )?link "/.test(line) && /: (Operation not (supported|permitted)|Function not implemented) \(\d+\)$/.test(line.slice(-60));
    return refused || contentArrived(line) ? sayingOf(line) : null;
}

/** Whether the line is about an attribute of one of macOS's own `._name` files (`SIDECAR`). */
export function isSidecar(line: string): boolean {
    return SIDECAR.test(line);
}

/** The same in a restore, where the copy is what is read. */
export function ofEveryRestoredFile(line: string): string | null {
    return SIDECAR.test(line) || isRefusedByDisk(line) ? sayingOf(line) : null;
}

/** The line up to the first name in it, and its error. */
function sayingOf(line: string): string {
    return `${/^[^"/]*/.exec(line)?.[0]}${/: [^:]*$/.exec(line.slice(-60))?.[0] ?? ""}`;
}

/** Lines of a restore about a file that is there, but for an owner, a mode or a time that the disk does not take. */
const REFUSED_BY_DISK = /^rsync: (\[\w+\] )?(chown |chgrp |failed to set (times|permissions) )/;

/**
 * Whether it is one of those lines, or one about an extended attribute that the disk does not take, or that nobody may
 * look at: those of a restored file of mode 0000, which is there with all that is in it.
 */
function isRefusedByDisk(line: string): boolean {
    const closed = /^rsync: \[(generator|receiver)\] get_xattr_names: llistxattr\("/.test(line) && /"[^"]*\) failed: Permission denied \(\d+\)$/.test(line.slice(-60));
    return closed || REFUSED_BY_DISK.test(line) || isAttributeRefused(line);
}

/** How the lines begin that are rsync's own. A login script of the server can print others. */
const BY_RSYNC = /^(rsync: |recv_|send_|ERROR|WARNING|IO error|Invalid |cannot |could not |skipping |filename |(file|directory) has vanished)/;

/** What rsync itself says on stderr, without the line that sums it up. */
function rsyncLines(stderr: string): string[] {
    return stderrLines(stderr).filter((line) => BY_RSYNC.test(line));
}

/**
 * The first line about an owner, a mode, a time or an attribute that the disk a snapshot is restored to refused, or null.
 */
export function refusedByDisk(stderr: string): string | null {
    return rsyncLines(stderr).find(isRefusedByDisk) ?? null;
}

/**
 * Whether every file of a snapshot was restored, by what rsync says in an exit 23: all lines are about an attribute of a `._name`
 * file, about something that the disk refused, or about a socket, pipe or device that could not be made. macOS makes no socket
 * with a path of more than 104 characters, and one of those made every restore "failed".
 */
export function isRestored(stderr: string): boolean {
    const lines = rsyncLines(stderr);
    return lines.length > 0 && lines.every((line) => SIDECAR.test(line) || isRefusedByDisk(line) || (NO_DEVICES.test(line) && CANNOT_STORE.test(line)));
}

/** Whether all that went wrong in a check of a restored copy is that this user may not look into a file or folder of the copy. */
export function onlyClosed(stderr: string): boolean {
    return rsyncLines(stderr).every((line) => line.startsWith("rsync: [generator] ") && line.endsWith(": Permission denied (13)"));
}

/** Whether an rsync stderr line reports a metadata failure, i.e. the content did arrive. */
export function isMetadataOnly(line: string): boolean {
    return METADATA_ONLY.test(line) && !SIDECAR.test(line);
}

/** Whether an rsync stderr line says that the disk of the copy refused an attribute of a file, because it stores none. */
export function isAttributeRefused(line: string): boolean {
    return isMetadataOnly(line) && /xattr.*: Operation not supported \(\d+\)$/.test(line);
}

/** Whether every problem behind an exit 23 is an unreadable attribute of one of macOS's own `._name` files: nothing is missing. */
export function onlySidecars(stderr: string): boolean {
    const lines = rsyncLines(stderr);
    return lines.length > 0 && lines.every((line) => SIDECAR.test(line));
}

/**
 * Whether the destination disk refused the attribute in which `--fake-super`
 * records owners, modes and symlinks because it stores no attributes at all.
 */
export function noAttributes(stderr: string): boolean {
    return stderrLines(stderr).some((line) => /^rsync: (\[\w+\] )?failed to write xattr .*: Operation not supported \(\d+\)$/.test(line));
}

/**
 * Whether rsync goes round among the names of one file (hard links), as 3.4.4
 * does when a disk takes the folders `Docs` and `docs` for one: it deleted a
 * name there that others were to be linked to. It then works on a name that is
 * not in its list (`.`) or links one to itself, and ends in exit 2 or never.
 * `destinationRoot` tells `a/foo`, linked to `foo`, from a name linked to itself.
 */
export function goesRound(stderr: string, destinationRoot: string): boolean {
    return (
        /^could not make way for new [a-z ]+: \.$/m.test(stderr) ||
        [...stderr.matchAll(/^rsync: \[generator\] link "([^"\n]+)" => ([^"\n]+) failed: /gm)].some(([, path, name]) => {
            const linked = below(destinationRoot, path);
            // Not a path that is expected here: rather a pass too many than one without end.
            return linked === null ? path.endsWith(`/${name}`) : linked === unescapeName(name);
        })
    );
}

/**
 * Whether rsync gave up on a file with several names (hard links) of which one
 * could not be read or was gone, and went past its own end of the transfer:
 * 3.4.4 tries those names one after another, and with four or more it ends in
 * exit 2 or 12 on every run.
 */
export function lostItsPlace(stderr: string): boolean {
    return stderrLines(stderr).some((line) => line.startsWith("Invalid packet at end of run"));
}

/**
 * Whether rsync gave up because the file it was to build a new version from is
 * gone: on a disk that takes three names for one, the third had replaced it.
 */
export function lostItsBasis(stderr: string): boolean {
    return stderrLines(stderr).some((line) => line.startsWith("got a block match with no basis file for "));
}

/**
 * Whether rsync stopped at a record of --fake-super that was cut short, in the unfinished snapshot `partial` (the name of its
 * folder; `text` is a stderr or its tail). A `kill -9` or a crash while a small file is written leaves one on exFAT, where macOS
 * keeps an attribute in a file of its own. A file of the last finished snapshot is named by way of the unfinished one:
 * `<partial>/../<snapshot>/x`.
 */
export function hasBrokenRecord(text: string, partial: string): boolean {
    const path = /Corrupt \S*rsync\.%stat xattr attached to "(.*?)(?:": "|$)/m.exec(text)?.[1] ?? "";
    return path.includes(`/${partial}/`) && !path.includes(`/${partial}/../`);
}

/** Whether an rsync stderr line reports an extra entry left at the destination; nothing is missing from the copy. */
export function isNotDeleted(line: string): boolean {
    return NOT_DELETED.test(line);
}

/** The source directory itself could not be entered or listed, so nothing below it was seen. */
const SOURCE_GONE = /^rsync: (\[sender\] )?(change_dir "|opendir ".*\/\." failed|readdir\(".*\/\."\): )/;

/** The stderr line saying the source directory itself was not there or not readable, or null. */
export function sourceGone(stderr: string): string | null {
    return stderrLines(stderr).find((line) => SOURCE_GONE.test(line)) ?? null;
}

/** Whether source files disappeared while rsync ran - one temp file, or the whole disk. */
export function sawVanished(stderr: string): boolean {
    return stderrLines(stderr).some((line) => /^(file|directory) has vanished: /.test(line));
}

/**
 * Whether a pass over a MIRROR ran into its `--max-delete` limit. The line has
 * to be read: when files vanished as well - the source going away is exactly
 * when both happen - rsync exits 24, not 25.
 */
export function deletionsStopped(stderr: string): boolean {
    return stderrLines(stderr).some((line) => line.startsWith("Deletions stopped due to --max-delete limit"));
}

/**
 * Whether rsync, in its own words on STDOUT, deleted nothing (more) because
 * part of the source could not be read.
 */
export function deletionSwitchedOff(stdout: string): boolean {
    return /^IO error encountered -- skipping file deletion$/m.test(stdout);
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
    /** A line that explains the exit 23 as something a backup may be saved with. */
    const harmless = (line: string): boolean =>
        !SOURCE_GONE.test(line) &&
        (contentArrived(line) ||
            UNREADABLE.test(line) ||
            CANNOT_STORE.test(line) ||
            NAME_TAKEN.test(line) ||
            UNLISTED.some((kind) => kind.line.test(line)) ||
            MISREAD.test(line) ||
            (extrasAreHarmless && (NOT_DELETED.test(line) || NO_ROOM.test(line))));
    const lines = stderrLines(stderr).filter((line) => line !== "" && !line.startsWith("rsync error: "));
    const bad = lines.find(
        (line) => /^ERROR: .* failed verification/.test(line) || ((line.startsWith("rsync: ") || NO_ROOM.test(line)) && !harmless(line)),
    );
    if (bad !== undefined || lines.some(harmless)) {
        return bad ?? null;
    }
    // Not one line says what is missing. Some messages have no "rsync: " in
    // front, and one of those was once saved as a clean backup.
    return lines.at(-1) ?? "rsync reported that something was not copied, but not what";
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
            const path = relativePath(unescapeName(failed[1]));
            if (path === null) {
                return null;
            }
            damaged.add(path);
            continue;
        }
        const misread = MISREAD.exec(line);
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

/** The source paths one pass did not copy, relative to the source, as byte strings (see `unescapeName`). */
export interface UncopiedPaths {
    /** Files and directories that could not be read. */
    unreadable: string[];
    /** Those of `unreadable` that rsync had listed, and could not open when it was their turn to be sent. */
    unopened: string[];
    /** Files that were gone by the time rsync got to them. */
    vanished: string[];
    /** Files the destination could not store, each once, relative to the destination; null for one that cannot be placed under it. */
    unstorable: (string | null)[];
    /** Files that did not get their place because what has their name in the copy could not be deleted. */
    blocked: string[];
    /** Devices and pipes that the destination could not store. */
    pipes: string[];
    /** How many of `unstorable` are folders. rsync says nothing of what is in those. */
    unmade: number;
    /** How many of `unstorable` rsync has counted as transferred: they were sent, and the disk would not begin with them. */
    unsaved: number;
    /**
     * Whether rsync gave up on a file it had begun with. Every other name of
     * that file (a hard link) may then be missing as well, or still have its
     * old content, and rsync does not say so.
     */
    hidesNames: boolean;
    /** Whether the disk of the copy refused to give a file a second name. */
    linksRefused: boolean;
    /** Whether anything else went wrong, so that a half-copied file could be anywhere. */
    unclear: boolean;
}

/**
 * Which source paths one pass did not copy, read from its stderr. Lines about
 * metadata, about a file the destination cannot store and about a file rsync
 * copied a second time do not count: none of them can leave a half-copied file
 * behind.
 */
export function uncopiedPaths(stderr: string, sourceRoot: string, destinationRoot: string): UncopiedPaths {
    const paths: UncopiedPaths = {
        unreadable: [],
        unopened: [],
        vanished: [],
        unstorable: [],
        blocked: [],
        pipes: [],
        unmade: 0,
        unsaved: 0,
        hidesNames: false,
        linksRefused: false,
        unclear: false,
    };
    for (const line of stderrLines(stderr)) {
        const unopened = /^rsync: (\[sender\] )?send_files failed to open /.test(line);
        const unstorable = unstorablePath(line);
        paths.hidesNames ||= unopened || line.startsWith("file has vanished: ") || (unstorable !== null && /^(rsync: \[receiver\] |recv_files: )/.test(line));
        paths.linksRefused ||= unstorable !== null && /^rsync: (\[\w+\] )?link "/.test(line);
        const gone = /^file has vanished: "(.*)"/.exec(line)?.[1] ?? null;
        const printed = gone ?? unreadablePath(line);
        const path = printed === null ? null : below(sourceRoot, printed);
        if (path !== null) {
            (gone === null ? paths.unreadable : paths.vanished).push(path);
            if (unopened) {
                paths.unopened.push(path);
            }
        } else if (NO_DEVICES.test(line) && unstorable !== null) {
            paths.pipes.push(...[below(destinationRoot, unstorable)].filter((entry) => entry !== null));
        } else if (unstorable !== null) {
            paths.unstorable.push(below(destinationRoot, unstorable));
            paths.unmade += / mkdir "/.test(line) ? 1 : 0;
            paths.unsaved += /^rsync: (\[receiver\] )?mkstemp "/.test(line) ? 1 : 0;
        } else if (printed !== null || (line.startsWith("rsync: ") && !contentArrived(line) && !MISREAD.test(line))) {
            paths.unclear = true;
        }
    }
    paths.blocked = stderrLines(stderr)
        .map((line) => relativePath(unescapeName(NO_ROOM.exec(line)?.[1] ?? "")))
        .filter((path) => path !== null);
    // rsync reports a name that it cannot link once for every try.
    const seen = new Set<string>();
    paths.unstorable = paths.unstorable.filter((path) => path === null || (!seen.has(path) && seen.add(path)));
    return paths;
}

/**
 * The stderr line of an exit 23 that means a checksum pass did not get to
 * compare everything, or null. Not a folder it could not look into, which is a
 * difference: see `unreadableDifferences`.
 */
export function uncheckedBy(stderr: string): string | null {
    return spoiledBy(stderr, true) ?? stderrLines(stderr).find((line) => MISREAD.test(line)) ?? null;
}

/**
 * What a checksum pass could not read below `sourceRoot`, as differences. What
 * the transfer had left out is excluded from that pass, so this appeared - or
 * was locked - after it: another transfer has to see it. Not what is in `listed`,
 * the differences that rsync printed itself.
 */
export function unreadableDifferences(stderr: string, sourceRoot: string, listed: readonly Difference[]): Difference[] {
    const names = new Set(listed.map((entry) => readableName(unescapeName(entry.name)).replace(/\/$/, "")));
    return stderrLines(stderr)
        .filter((line) => UNREADABLE.test(line))
        .map((line) => {
            const printed = unreadablePath(line) as string;
            const name = readableName(below(sourceRoot, printed) ?? printed);
            return { line: `${name} (could not be read)`, name, stamp: "unreadable", damaged: false };
        })
        .filter((entry) => !names.has(entry.name));
}

/** The path of a line about an unreadable source file, as rsync printed it, or null for any other line. */
function unreadablePath(line: string): string | null {
    return UNREADABLE.exec(line)?.slice(1).find((path) => path !== undefined) ?? null;
}

/**
 * The path at the destination, as rsync printed it, in a line about a file that
 * could not be stored there; null for any other line.
 */
function unstorablePath(line: string): string | null {
    if (unreadablePath(line) !== null || contentArrived(line) || MISREAD.test(line) || !(CANNOT_STORE.test(line) || NAME_TAKEN.test(line))) {
        return null;
    }
    const path = /"(.*?)"(?: failed| is a directory$| -> | => |: )/.exec(line)?.[1] ?? line;
    // The receiver writes to `.name.AbCdEf` and the generator links to
    // `.name.12345` before the file there gets replaced, and they name that.
    // Of the name only: a pattern for the whole path begins again at every dot in it.
    const name = path.slice(path.lastIndexOf("/") + 1);
    const own = /^rsync: (\[receiver\] (mkstemp|rename)|(\[\w+\] )?(link|mknod)) /.test(line) ? /^\.(.+)\.(?:\w{6}|\d+)$/.exec(name)?.[1] : undefined;
    return own === undefined ? path : path.slice(0, path.length - name.length) + own;
}

/** One source path that is not in the backup. */
export interface SkippedPath {
    /** The path as rsync printed it, sanitized, with its accents where it wrote codes for them. */
    path: string;
    /** Whether it is the path in the copy, whose disk could not store it, and not the one at the source. */
    inCopy: boolean;
    /** rsync's own reason ("Permission denied"), or null when the line had none. */
    reason: string | null;
}

/**
 * Every file an exit 23 left out of the backup, for a person to read, each with
 * rsync's own reason for it when the line carries one ("Permission denied",
 * "No such file or directory"). `onlyUnreadable`: only what could not be read. What the disk of the copy did not take
 * is said again by every pass, and can be there after a pass that goes about it in another way.
 */
export function skippedPaths(stderr: string, onlyUnreadable = false): SkippedPath[] {
    const found: SkippedPath[] = [];
    for (const line of stderrLines(stderr).filter((line) => !onlyUnreadable || unreadablePath(line) !== null)) {
        const unlisted = UNLISTED.find((kind) => kind.line.test(line));
        const noRoom = NO_ROOM.exec(line)?.[1];
        const inCopy = unstorablePath(line);
        const path = unreadablePath(line) ?? inCopy ?? unlisted?.line.exec(line)?.[1] ?? noRoom;
        if (path === undefined) {
            continue;
        }
        // rsync's tail is `...: <reason> (<errno>)`; keep the words, drop the number.
        // Of the end only: the line can be as long as the other machine likes.
        const reason = /:\s*([A-Za-z][^:()]*?)\s*\(\d+\)\s*$/.exec(line.slice(-200))?.[1] ?? null;
        // Not of a name that is no text, or that has a character nobody sees: the
        // icon of a folder is `Icon\r` on a Mac, and an `Icon` next to it is another file.
        const text = readableName(unescapeName(path));
        found.push({
            path: sanitize((text.includes("\ufffd") || sanitize(text) !== text ? path : text).replaceAll("/./", "/")),
            inCopy: inCopy !== null,
            reason:
                unlisted !== undefined
                    ? unlisted.reason
                    : noRoom !== undefined
                      ? IN_THE_WAY
                      : NAME_TAKEN.test(line)
                        ? "the disk of the copy takes this name, or that of its folder, for another one"
                        : reason,
        });
    }
    return found;
}

/**
 * The byte string `path` when it is a path below some folder, else null. Every
 * name that rsync printed passes this before anybody uses it as a path: the
 * other machine writes these lines, and it may be in somebody else's hands. A
 * NUL in one ended its rule in the file of `withExcludeFile`, and what followed
 * was a rule of its own, which sent a private key to the source. A `../` led the
 * clean-up of an unfinished copy to an older snapshot, and deleted that.
 */
export function relativePath(path: string): string | null {
    return path.includes("\0") || path.split("/").some((part) => ["", ".", ".."].includes(part)) ? null : path;
}

/**
 * A path as rsync printed it, relative to `sourceRoot`; null when it is not
 * below it. With `--xattrs`, rsync prints `/src/./file`.
 */
function below(sourceRoot: string, printed: string): string | null {
    const path = unescapeName(printed).replaceAll("/./", "/");
    const root = Buffer.from(sourceRoot.endsWith("/") ? sourceRoot : `${sourceRoot}/`, "utf8").toString("latin1");
    return path.startsWith(root) && path.length > root.length ? relativePath(path.slice(root.length)) : null;
}

/**
 * Undo rsync's `\#ooo` (octal byte) escaping of the characters it does not
 * print. The result is a BYTE string (one character per byte): a file name
 * need not be valid UTF-8, and an exclude pattern has to match its exact bytes.
 * `readableName` makes it fit to print.
 */
function unescapeName(name: string): string {
    return Buffer.from(name, "utf8")
        .toString("latin1")
        .replace(/\\#([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * The paths rsync, on STDOUT, says it skipped because they are a socket, a pipe
 * or a device at the source, as byte strings relative to it. rsync leaves
 * whatever the destination has under such a name.
 */
export function nonRegularPaths(stdout: string): string[] {
    return [...stdout.matchAll(/^skipping non-regular file "(.*)"$/gm)].map((match) => relativePath(unescapeName(match[1]))).filter((path) => path !== null);
}

/**
 * The path in an `--itemize-changes` line about a file with other content or a folder that is not there, as a
 * byte string without its trailing slash, or null for any other line.
 */
export function changedPath(line: string): string | null {
    // A file with a slash at the end does not exist, and a folder always has one.
    const name = (/^[<>]f\S{9} (.*)$/.exec(line) ?? /^cd\S{9} (.*)\/$/.exec(line))?.[1];
    return name === undefined ? null : relativePath(unescapeName(name));
}

/**
 * The path in an `--itemize-changes` line about something only the copy has, as
 * a byte string without its trailing slash, or null for any other line.
 */
export function extraPath(line: string): string | null {
    const name = /^\*deleting {3}(.*?)\/?$/.exec(line)?.[1];
    return name === undefined ? null : relativePath(unescapeName(name));
}

/** One thing that a checksum pass found different at the two ends. */
export interface Difference {
    /** What rsync printed about it: how it differs, as `--itemize-changes` writes that, and the name. */
    line: string;
    /** The name alone. */
    name: string;
    /** Size and time at the source. The same ones again in a later pass mean that it did not change in between. */
    stamp: string;
    /** Whether the content differs although size and time do not: no program that writes to a file does that, a bad disk does. */
    damaged: boolean;
}

/**
 * The difference that one stdout line of a checksum pass (`buildArgs`,
 * "verify") reports, or null for any other line and for one about attributes
 * only. That starts with a dot, or, for a further name of a file, with an `h`: one that is to be linked again
 * has the name it is linked to behind it.
 */
export function parseDifference(line: string): Difference | null {
    if (!/^[<>ch*]/.test(line) || (/^h[fLDS]\.\./.test(line) && !line.includes(" => "))) {
        return null;
    }
    const [, shown, stamp = ""] = /^(.*?)(?: \[(\d+ \S+)\])?$/.exec(line.trim()) ?? ["", line, ""];
    // Only a symlink and a further name of a file have something behind the name. Any other can have an arrow in it.
    const name = shown.slice("*deleting   ".length).replace(shown.startsWith("h") ? / => .*$/ : /^[^*]L/.test(shown) ? / -> .*$/ : /$/, "");
    return { line: shown, name, stamp, damaged: /^[<>c][fL]c\.\./.test(shown) };
}

/** The path of a `Difference.name`, as a byte string like those of `UncopiedPaths`; null for one that is not below the source. */
export function pathOf(name: string): string | null {
    return relativePath(unescapeName(name));
}

/** A byte string from this module as text. */
export function readableName(bytes: string): string {
    return Buffer.from(bytes, "latin1").toString("utf8");
}

/** The trimmed lines of a raw stderr capture. */
function stderrLines(stderr: string): string[] {
    return stderr.split("\n").map((line) => line.trim());
}

/** Lines that one end writes because the other one ended. Why it did is on a line before them. */
const AFTERMATH = /write error: Broken pipe|No child processes|connection unexpectedly closed/;

/**
 * The line of a raw stderr that says what went wrong, sanitized, or null: the
 * last one in which rsync reports an error, since a retry can come before it.
 * When that is only the end that noticed (`AFTERMATH`), the last one before it
 * that can end a run: `write failed on "/copy/film.mkv": File too large`.
 */
function rsyncErrorLine(stderr: string): string | null {
    const lines = stderrLines(stderr)
        .filter((line) => /^(rsync:|ERROR:|@ERROR|Corrupt |backupkit-remote:|overflow:|\[\w+\] io timeout)/.test(line))
        .reverse();
    const cause = AFTERMATH.test(lines[0] ?? "")
        ? lines.find((line) => !AFTERMATH.test(line) && !NOT_DELETED.test(line) && !MISREAD.test(line) && !contentArrived(line) && unreadablePath(line) === null && unstorablePath(line) === null)
        : undefined;
    const line = cause ?? lines[0];
    return line === undefined ? null : sanitize(line);
}

/** How much of rsync's own stderr line is carried into the message before it is trimmed. */
const SAID_MAX_CHARS = 300;

/**
 * The matched meaning (or null) and the quoted `[rsync said: ...]` clause (or "") for one tail. The line comes out of the
 * raw `stderr`: a sanitized tail is one line, and nothing was quoted as soon as ssh had printed a warning before it.
 */
function rsyncStderrParts(stderrTail: string, stderr: string): { meaning: string | null; quoted: string } {
    const meaning = STDERR_MEANING.find(({ needle }) => needle.test(stderrTail))?.meaning ?? null;
    const said = rsyncErrorLine(stderr);
    // What happened is at the start and why at the end, so a long path loses its middle.
    const half = SAID_MAX_CHARS / 2;
    const trimmed = said === null || said.length <= SAID_MAX_CHARS ? said : `${said.slice(0, half)}...${said.slice(-half)}`;
    return { meaning, quoted: trimmed === null ? "" : ` [rsync said: ${trimmed}]` };
}

/**
 * The plain-language reading of an rsync stderr tail plus the one line rsync
 * actually wrote, or null when the tail says nothing recognisable. `tail` must
 * already be sanitized.
 */
export function describeRsyncStderr(stderrTail: string): string | null {
    const { meaning, quoted } = rsyncStderrParts(stderrTail, stderrTail);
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
function transferMessage(generic: string, exitCode: number | null, stderrTail: string, stderr: string): string {
    const { meaning, quoted } = rsyncStderrParts(stderrTail, stderr);
    if (meaning === null) {
        return `${generic}${quoted}`;
    }
    return `${meaning} (rsync exit ${exitCode ?? "signal"})${quoted}`;
}

/** What a mirror run that hit its `--max-delete` limit says (see `deletionsStopped`). */
export const DELETIONS_STOPPED =
    "files are disappearing from the source while it is being mirrored - is its disk going away? Stopped deleting from the copy";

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
export function classifyExit(exitCode: number | null, stderrTail: string, stderr = stderrTail): ExitClassification {
    if (exitCode === null) {
        return row("signal", false, false, "rsync terminated by signal - not retried (shutdown path)");
    }
    if (exitCode === 0) {
        return row("ok", false, true, "rsync completed");
    }
    if (exitCode === 24) {
        return row("warning", false, true, "rsync completed with vanished source files (exit 24)");
    }
    if (exitCode === 23) {
        return row("warning", false, true, transferMessage("rsync completed with skipped files (exit 23)", exitCode, stderrTail, stderr));
    }
    if (JAIL_REJECTED.test(stderrTail)) {
        return row(
            "fatal",
            false,
            false,
            transferMessage(`the backup server refused the command (rsync exit ${exitCode})`, exitCode, stderrTail, stderr),
        );
    }
    if (exitCode === 20) {
        // Whoever stops backupkit itself also ends the retries.
        return row("transient", true, false, transferMessage("rsync was told to stop (rsync exit 20) - the server may be shutting down", exitCode, stderrTail, stderr));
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
                stderr,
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
            transferMessage("rsync file I/O error (exit 11) - disk full or destination unwritable", exitCode, stderrTail, stderr),
        );
    }
    if (exitCode === 25) {
        // Mirrors only. Retried, because the next attempt looks at the source
        // again first: it is gone and the run fails, or it is fine and the
        // files were really deleted.
        return row("transient", true, false, DELETIONS_STOPPED);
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
                stderr,
            ),
        );
    }
    return row("fatal", false, false, transferMessage(`rsync failed (exit ${exitCode}) - not retried`, exitCode, stderrTail, stderr));
}
