import { performance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";
import { isPermanentSshStderr, sshStderrTail } from "../../ssh/classify.js";
import {
    changedPath,
    classifyExit,
    damagedFiles,
    deletionsStopped,
    deletionSwitchedOff,
    goesRound,
    hasBrokenRecord,
    isAttributeRefused,
    isMetadataOnly,
    isNotDeleted,
    noAttributes,
    nonRegularPaths,
    relativePath,
    isRestored,
    describeRsyncStderr,
    type Difference,
    type ExitClass,
    extraPath,
    parseDifference,
    sawVanished,
    skippedPaths,
    sourceGone,
    spoiledBy,
    uncheckedBy,
    unreadableDifferences,
    uncopiedPaths,
    isSidecar,
    ofEveryFile,
    ofEveryRestoredFile,
    pathOf,
    onlyClosed,
    refusedByDisk,
} from "../internal/classify.js";

/** One row of the exit-code matrix: input exit + stderr tail, expected classification. */
interface MatrixRow {
    exitCode: number | null;
    stderr: string;
    cls: ExitClass;
    retriable: boolean;
    promote: boolean;
}

const MATRIX: MatrixRow[] = [
    { exitCode: 0, stderr: "", cls: "ok", retriable: false, promote: true },
    { exitCode: 24, stderr: "file has vanished: x", cls: "warning", retriable: false, promote: true },
    { exitCode: 23, stderr: "rsync: opendir failed", cls: "warning", retriable: false, promote: true },
    { exitCode: 10, stderr: "", cls: "transient", retriable: true, promote: false },
    { exitCode: 12, stderr: "", cls: "transient", retriable: true, promote: false },
    // 13/14/21 are the same dropped link as 10/12, seen from the message pipe,
    // the IPC layer and the child reaper. Falling through to the fatal default
    // lost the run on exactly the flaky networks retrying exists for.
    { exitCode: 13, stderr: "rsync error: errors with program diagnostics", cls: "transient", retriable: true, promote: false },
    { exitCode: 14, stderr: "rsync error: error in IPC code", cls: "transient", retriable: true, promote: false },
    { exitCode: 21, stderr: "rsync error: some error returned by waitpid()", cls: "transient", retriable: true, promote: false },
    { exitCode: 30, stderr: "", cls: "transient", retriable: true, promote: false },
    { exitCode: 35, stderr: "", cls: "transient", retriable: true, promote: false },
    // A mirror's --max-delete: worth another look at the source, never a success.
    { exitCode: 25, stderr: "Deletions stopped due to --max-delete limit (3 skipped)", cls: "transient", retriable: true, promote: false },
    { exitCode: 11, stderr: "write failed: No space left on device", cls: "disk", retriable: false, promote: false },
    { exitCode: 1, stderr: "", cls: "hard", retriable: false, promote: false },
    { exitCode: 2, stderr: "", cls: "hard", retriable: false, promote: false },
    { exitCode: 4, stderr: "", cls: "hard", retriable: false, promote: false },
    { exitCode: 5, stderr: "", cls: "hard", retriable: false, promote: false },
    { exitCode: 6, stderr: "", cls: "hard", retriable: false, promote: false },
    { exitCode: 20, stderr: "", cls: "transient", retriable: true, promote: false },
    { exitCode: null, stderr: "", cls: "signal", retriable: false, promote: false },
    { exitCode: 3, stderr: "", cls: "fatal", retriable: false, promote: false },
    { exitCode: 42, stderr: "", cls: "fatal", retriable: false, promote: false },
];

describe("classifyExit: the full exit-code matrix", () => {
    it.each(MATRIX)("exit $exitCode -> $cls (retriable=$retriable, promote=$promote)", (row) => {
        const result = classifyExit(row.exitCode, row.stderr);
        expect(result.class).toBe(row.cls);
        expect(result.retriable).toBe(row.retriable);
        expect(result.promote).toBe(row.promote);
        expect(result.message.length).toBeGreaterThan(0);
    });
});

describe("classifyExit: the 255 x stderr cross-table", () => {
    const permanentTails = [
        "backup@10.0.0.11: Permission denied (publickey,password).",
        "Host key verification failed.",
        "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@ someone could be eavesdropping",
    ];

    it.each(permanentTails)("permanent pattern -> fatal, never retried: %s", (tail) => {
        const result = classifyExit(255, tail);
        expect(result.class).toBe("fatal");
        expect(result.retriable).toBe(false);
        expect(result.promote).toBe(false);
    });

    // ssh ends both on the same line. A changed key is the one to tell people about.
    it("tells a changed host key from one that is not pinned yet", () => {
        const changed = "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!Offending ED25519 key in /k:1Host key verification failed.";
        expect(classifyExit(255, changed).message).toContain("remote host key changed");
        expect(classifyExit(255, "Host key verification failed.").message).toContain("pin the host key");
    });

    it.each([
        "",
        "Connection reset by peer",
        "kex_exchange_identification: read: Connection reset",
        "banner exchange: Connection timed out",
        "total garbage éè output",
        "permission denied lowercase does not match",
    ])("anything else -> transient, retried: %j", (tail) => {
        const result = classifyExit(255, tail);
        expect(result.class).toBe("transient");
        expect(result.retriable).toBe(true);
    });

    it("a permanent pattern buried in a longer tail still wins", () => {
        const tail = "warning: something first Permission denied (publickey). trailing noise";
        expect(classifyExit(255, tail).retriable).toBe(false);
    });

    it("permanent patterns only apply to exit 255, not to transient rsync exits", () => {
        expect(classifyExit(10, "Permission denied (publickey).").retriable).toBe(true);
    });

    // These substrings used to be duplicated here AND in ssh/classify.ts. Two
    // copies agreeing today is not the same as one source: adding a fourth
    // permanent class to the owner would leave a transfer's exit 255 retrying
    // it for the target's whole attempt budget while runRemote gave up at once.
    // ssh/classify.ts is now the single owner; this pins the two in agreement.
    it("agrees with ssh/classify.ts on every tail - one owner for what 'permanent' means", () => {
        const tails = [
            ...permanentTails,
            "",
            "Connection reset by peer",
            "permission denied lowercase does not match",
            "Host key verification failed.",
        ];
        for (const tail of tails) {
            expect({ tail, permanent: classifyExit(255, tail).retriable === false }).toEqual({
                tail,
                permanent: isPermanentSshStderr(tail),
            });
        }
    });
});

describe("a record of --fake-super that was cut short", () => {
    const PARTIAL = "2026-12-24T010000Z.partial";
    const line = (path: string, record = "", name = "rsync.%stat"): string => `Corrupt ${name} xattr attached to "${path}": "${record}"`;

    it.each([
        [line(`/v/a/${PARTIAL}/d1/.f417.sHo5Gg`), true],
        [`rsync: warning\n${line(`/v/a/${PARTIAL}/x`, "100644 0", "user.rsync.%stat")}\nrsync error: error in file IO (code 11)`, true],
        // The tail of a stderr is one line.
        [`before${line(`/v/a/${PARTIAL}/x`)}rsync error`, true],
        [line("/v/a/2026-12-23T010000Z/x"), false],
        [line("/v/a/x", `/${PARTIAL}/`), false],
        [line(`/v/a/${PARTIAL}2/x`), false],
        // What rsync says of the one that --link-dest names: a good unfinished snapshot was deleted for it, or the run began again without end.
        [line(`/v/a/${PARTIAL}/../2026-12-23T010000Z/d/x`), false],
        [line(`/v/my "own" disk/${PARTIAL}/x`, "\n"), true],
        [line(`/v/my "own" disk/${PARTIAL}/../2026-12-23T010000Z/x`), false],
        [`Corrupt rsync.%stat xattr attached to "/v/a/${PARTIAL}/x`, true],
        [`rsync: [receiver] mkstemp "/v/a/${PARTIAL}/x" failed: No space left on device (28)`, false],
        ["", false],
    ])("in the unfinished snapshot: %j is %s", (text, is) => {
        expect(hasBrokenRecord(text, PARTIAL)).toBe(is);
    });

    // "disk full or destination unwritable", with a line about something else behind it.
    it("is named, with the file", () => {
        const stderr = `rsync: [generator] failed to set times on "/v/a/._x": Operation not permitted (1)\n${line("/v/a/2026-12-23T010000Z/x")}\nrsync error: error in file IO (code 11) at xattrs.c(1257)`;
        const { message } = classifyExit(11, stderr.replaceAll("\n", ""), stderr);
        expect(message).toMatch(/^the owner and mode that were recorded for a file in the archive cannot be read/);
        expect(message).toContain('[rsync said: Corrupt rsync.%stat xattr attached to "/v/a/2026-12-23T010000Z/x": ""]');
        expect(message).not.toContain("disk full");
    });
});

describe("describeRsyncStderr", () => {
    it("says that the source itself cannot be listed, however rsync found out", () => {
        for (const line of ['rsync: [sender] opendir "/s/." failed: Permission denied (13)', 'rsync: [sender] readdir("/s/."): Permission denied (13)']) {
            expect(describeRsyncStderr(line)).toContain("the SOURCE directory could not be listed");
        }
        expect(describeRsyncStderr('rsync: [sender] readdir("/s/sub"): Permission denied (13)')).not.toContain("the SOURCE directory");
    });

    // The failure most likely to be seen and least self-explanatory: the jail
    // refuses, rsync reports a protocol error, and the operator was told to
    // look for "a backupkit bug" while the server was turning the command away.
    it("names a jail refusal and what to do about it", () => {
        const explained = describeRsyncStderr("backupkit-remote: rejected\nrsync error: error in rsync protocol data stream (code 12) at io.c(228)");
        expect(explained).toContain("jail REFUSED this command");
        expect(explained).toContain("backupkit jail");
        expect(explained).toContain("[rsync said: backupkit-remote: rejected]");
    });

    it.each([
        ["rsync: write failed on \"/archive/x\": No space left on device (28)", "destination filesystem is FULL"],
        ['rsync: change_dir "/srv/data" failed: No such file or directory (2)', "SOURCE directory could not be entered"],
        ["rsync: --link-dest arg does not exist: /archive/2026-08-10T120000Z", "hard-link against is gone"],
        ["@ERROR: auth failed on module archive", "rsync DAEMON on the far side refused"],
        ["rsync: connection unexpectedly closed (0 bytes received so far)", "far side went away before finishing"],
        ["rsync: mkdir \"/archive/new\" failed: Read-only file system (30)", "mounted read-only"],
        ["rsync: [receiver] failed to set times on \"/archive/x\": Operation not permitted (1)", "cannot store the metadata"],
    ])("reads %s", (tail, expected) => {
        expect(describeRsyncStderr(tail)).toContain(expected);
    });

    // The generic `at io.c(228)` summary line is rsync telling you where in ITS
    // source it gave up. Quoting that instead of the real failure is how the
    // useful line got lost in the first place.
    it("quotes the specific failure line, never rsync's own source-location summary", () => {
        const said = describeRsyncStderr(
            'rsync: change_dir "/srv/data" failed: No such file or directory (2)\nrsync error: some files could not be transferred (code 23) at main.c(1338) [sender=3.2.7]',
        );
        expect(said).toContain("[rsync said: rsync: change_dir");
        expect(said).not.toContain("main.c");
    });

    it("is null when the tail says nothing recognisable", () => {
        expect(describeRsyncStderr("")).toBeNull();
        expect(describeRsyncStderr("some unrelated chatter on stderr")).toBeNull();
    });

    // The failure that reaches the log is the exit row PLUS the reading: the
    // exit code is what decided retry vs fail, and the reader needs both.
    // The SPECIFIC reading replaces the exit-code row's generic guess rather
    // than following it. Appending produced sentences that said the same thing
    // twice and contradicted themselves in between - "rsync file I/O error
    // (exit 11) - disk full or destination unwritable - the destination
    // filesystem is FULL". The exit code stays, because it decided retry vs
    // fail, but it is now a parenthetical fact rather than the headline.
    it("lets the specific cause replace the generic exit-code guess", () => {
        const cls = classifyExit(2, "rsync: --link-dest arg does not exist: /archive/x");
        expect(cls.message).toContain("hard-link against is gone");
        expect(cls.message).toContain("(rsync exit 2)");
        expect(cls.message).not.toContain("likely a backupkit bug");
        // `Docs` and `docs` in a mirror on a FAT disk.
        const basis = classifyExit(2, 'got a block match with no basis file for "docs/a" [receiver]\nrsync error: protocol incompatibility (code 2) at receiver.c(385)');
        expect(basis.message).toContain("such as Docs and docs (then rename one of them); the next run goes on (rsync exit 2)");
        expect(basis.message).not.toContain("likely a backupkit bug");

        const disk = classifyExit(11, 'rsync: write failed on "/archive/x": No space left on device (28)');
        expect(disk.message).toContain("the destination filesystem is FULL (rsync exit 11)");
        expect(disk.message).not.toContain("disk full or destination unwritable");
    });

    // The generic row is the FALLBACK, kept in full whenever stderr named
    // nothing this recognises - an unreadable tail must never leave the reader
    // with less than the exit code already told them.
    it("keeps the generic reading when stderr names no cause", () => {
        const cls = classifyExit(12, "");
        expect(cls.message).toBe("the link to the remote died mid-transfer (rsync exit 12) - a network drop, not your data");
    });

    // Regression, found by the line above disagreeing with itself: the jail
    // prints `rejected` and dies, so rsync sees its peer vanish and returns a
    // TRANSPORT code (12). That put the failure on the transient row, which
    // told the reader "a network drop, not your data" about a server that had
    // just refused the command in writing - and then retried the identical
    // command for the target's whole attempt budget. A written refusal is not
    // the ambiguous stderr the retry bias exists for.
    it("a jail refusal is permanent however rsync exits, and never called a network drop", () => {
        for (const exitCode of [12, 13, 30, 2]) {
            const cls = classifyExit(exitCode, "backupkit-remote: rejected");
            expect(cls.retriable).toBe(false);
            expect(cls.promote).toBe(false);
            expect(cls.message).toContain("jail REFUSED this command");
            expect(cls.message).toContain(`(rsync exit ${exitCode})`);
            expect(cls.message).not.toContain("network drop");
        }
    });

    // Exit 23 is a WARNING that still promotes a snapshot - and the one case
    // where rsync silently disables deletion, which the reader must be told.
    it("explains the exit-23 case where rsync disabled deletion", () => {
        const cls = classifyExit(23, "rsync: [sender] IO error encountered -- skipping file deletion");
        expect(cls.promote).toBe(true);
        expect(cls.message).toContain("disabled deletion for this run");
    });

    // Exit 255 belongs to ssh. rsync's own `Permission denied (13)` for an
    // unreadable source file must never be read as an ssh auth failure - that
    // exact confusion turned a network drop into "permanent, not retried".
    it("leaves exit 255 to the ssh classifier", () => {
        const cls = classifyExit(255, 'send_files failed to open "/srv/x": Permission denied (13)');
        expect(cls.retriable).toBe(true);
        expect(cls.message).not.toContain("authentication failed");
    });
});

/** The line rsync 3.4.4 ends every exit 23 with. */
const SUMMARY = "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1356) [sender=3.4.4]";

// Every line below was captured from rsync 3.4.4, not written from memory.
describe("spoiledBy: which exit 23 may still be saved as a backup", () => {
    it.each([
        'rsync: [sender] send_files failed to open "/s/a": Permission denied (13)',
        'rsync: [sender] opendir "/s/sub" failed: Permission denied (13)',
        // A share lets it be opened by an account that may not list it. One such folder stopped every backup.
        'rsync: [sender] readdir("/s/sub"): Permission denied (13)',
        'rsync: [sender] readdir("/s/sub"): Input/output error (5)',
        'rsync: readdir("/s/sub"): Permission denied (13)',
        'rsync: [sender] readlink_stat("/s/sub/x") failed: Permission denied (13)',
        'rsync: [generator] failed to set permissions on "/d/a": Operation not permitted (1)',
        'rsync: [generator] failed to set times on "/d/a": Operation not permitted (1)',
        'rsync: [generator] chown "/d/a" failed: Operation not permitted (1)',
        'rsync: [receiver] mkstemp "/d/.x.AbCdEf" failed: File name too long (63)',
        'rsync: [sender] get_xattr_names: llistxattr("/s/./a",1024) failed: Permission denied (13)',
        'rsync: [sender] failed to read xattr rsync.%stat for "/s/a": Permission denied (13)',
        // exFAT and most SMB shares hold no links at all.
        'rsync: [generator] symlink "/d/l" -> "x" failed: Operation not permitted (1)',
        'rsync: [generator] link "/d/b" => a failed: Operation not supported (45)',
        // The second try was good, or an ERROR line would follow.
        'rsync: [sender] read errors mapping "/s/log": No message available on STREAM (96)',
        'rsync: [sender] get_xattr_data: lgetxattr("/s/./a","user.x",0) failed: Permission denied (13)',
        "filename overflows max-path len by 182: deep/deeper",
        // The old copy could not be read to compare with, so the whole file was sent.
        'rsync: [generator] failed to open "/d/shadow", continuing: Permission denied (13)',
        'rsync: [generator] open "/d/shadow": Permission denied (13)',
        // HFS+ and exFAT have no hard links for symlinks: rsync makes a new one instead.
        "rsync: [generator] failed to hard-link ../2026-08-10T000000Z/link with link: Operation not supported (45)",
        // BUILD next to build/, on a disk that takes them for one name.
        'recv_files: "/d/BUILD" is a directory',
        'rsync: [generator] stat "/d/build/y" failed: Not a directory (20)',
        'rsync: [receiver] mkstemp "/d/a/.b.tzdAFW" failed: No such file or directory (2)',
        'rsync: [receiver] rename "/d/.Ab.bmyivZ" -> "Ab": Is a directory (21)',
        // exFAT on a Mac: the content of such a file is there, its own attributes nobody may read.
        'rsync: [receiver] get_xattr_names: llistxattr("/d/._x.AbCdEf",1024) failed: Operation not permitted (1)',
        'rsync: [generator] get_xattr_names: llistxattr("/d/sub/._x",1024) failed: Operation not permitted (1)',
    ])("may: %s", (line) => {
        expect(spoiledBy(`${line}\n${SUMMARY}\n`, false)).toBeNull();
        // ssh, the remote login shell and rsync's own remarks share the stream.
        for (const remark of [
            "Warning: Permanently added 'nas' (ED25519) to the list of known hosts.",
            "WARNING: db failed verification -- update discarded (will try again).",
            'file has vanished: "/s/tmp"',
        ]) {
            expect(spoiledBy(`${remark}\n${line}\n${SUMMARY}\n`, false)).toBeNull();
        }
    });

    // Only what is said of every file of a copy may be left out of the output. In a restore that copy is the source.
    it.each([
        { line: 'rsync: [generator] failed to read xattr rsync.%stat for "/d/sub/._x": Operation not permitted (1)', copy: true, restore: true, sidecar: true },
        { line: 'rsync: [receiver] get_xattr_names: llistxattr("/d/._x.AbCdEf",1024) failed: Operation not permitted (1)', copy: true, restore: true, sidecar: true },
        // rsync leaves out a file of the source for this one, so each of those has to be read.
        { line: 'rsync: [sender] get_xattr_names: llistxattr("/s/._x",1024) failed: Operation not permitted (1)', copy: false, restore: true, sidecar: true },
        { line: 'rsync: [generator] failed to read xattr rsync.%stat for "/d/x": Operation not permitted (1)', copy: true, restore: false, sidecar: false },
        // An owner that a disk refuses, a symlink of the snapshot before, a hard link on exFAT: 16 MiB of each, and no run was ever saved.
        { line: 'rsync: [receiver] chown "/d/.x.AbCdEf" failed: Operation not permitted (1)', copy: true, restore: true, sidecar: false },
        { line: 'rsync: [generator] chgrp "/d/x" failed: Operation not permitted (1)', copy: true, restore: true, sidecar: false },
        { line: 'rsync: [generator] failed to set times on "/d/x": Operation not permitted (1)', copy: true, restore: true, sidecar: false },
        { line: 'rsync: [generator] failed to set permissions on "/d/x": Operation not permitted (1)', copy: true, restore: true, sidecar: false },
        { line: 'rsync: [receiver] failed to write xattr rsync.%stat for "/d/x": Operation not supported (45)', copy: true, restore: true, sidecar: false },
        { line: 'rsync: [generator] failed to hard-link /d/2026/l with l: Operation not supported (45)', copy: true, restore: false, sidecar: false },
        { line: 'rsync: [generator] link "/d/b" => a failed: Operation not supported (45)', copy: true, restore: false, sidecar: false },
        { line: 'rsync: link "/d/b" => a failed: Operation not permitted (1)', copy: true, restore: false, sidecar: false },
        // Some disks that a program provides (FUSE), and one that keeps no attributes.
        { line: 'rsync: [generator] link "/d/b" => a failed: Function not implemented (38)', copy: true, restore: false, sidecar: false },
        { line: 'rsync: [receiver] rsync_xal_set: lsetxattr("/d/x","user.a") failed: Operation not supported (95)', copy: true, restore: true, sidecar: false },
        // One that can be anything, and what is missing for sure.
        { line: 'rsync: [generator] link "/d/b" => a failed: No such file or directory (2)', copy: false, restore: false, sidecar: false },
        { line: 'rsync: [generator] symlink "/d/b" -> "a" failed: Operation not permitted (1)', copy: false, restore: false, sidecar: false },
        { line: 'rsync: [receiver] mkstemp "/d/.x.AbCdEf" failed: Invalid argument (22)', copy: false, restore: false, sidecar: false },
        { line: 'rsync: [sender] send_files failed to open "/s/._x": Permission denied (13)', copy: false, restore: false, sidecar: false },
        { line: "", copy: false, restore: false, sidecar: false },
        { line: SUMMARY, copy: false, restore: false, sidecar: false },
    ])("a line about something that every file can have: $line", ({ line, copy, restore, sidecar }) => {
        expect([ofEveryFile(line) !== null, ofEveryRestoredFile(line) !== null, isSidecar(line)]).toEqual([copy, restore, sidecar]);
    });

    // The first hundred of each kind are kept. As one kind, a hundred owners hid that the disk keeps no attributes.
    it("two lines are of one kind when they differ only in the name", () => {
        const chown = (name: string, error = "Operation not permitted (1)") => ofEveryFile(`rsync: [receiver] chown "${name}" failed: ${error}`);
        expect(chown("/d/a")).toBe('rsync: [receiver] chown : Operation not permitted (1)');
        expect(chown("/d/b: x (3)")).toBe(chown("/d/a"));
        expect(chown("/d/a", "Invalid argument (22)")).not.toBe(chown("/d/a"));
        const written = (name: string) => ofEveryFile(`rsync: [receiver] failed to write xattr rsync.%stat for "${name}": Operation not supported (45)`);
        expect(written("/d/a")).not.toBe(chown("/d/a"));
        expect(written("/d/a")).toBe(written(`/d/${"b".repeat(5000)}`));
        const linked = (name: string) => ofEveryFile(`rsync: [generator] failed to hard-link /d/2026/${name} with ${name}: Operation not supported (45)`);
        expect(linked("a")).toBe(linked("some/other"));
    });

    it("refusedByDisk: the first owner, mode or time that was refused", () => {
        const chown = 'rsync: [receiver] chown "/o/x" failed: Operation not permitted (1)';
        const sidecar = 'rsync: [sender] failed to read xattr rsync.%stat for "/a/._x": Operation not permitted (1)';
        expect(refusedByDisk(`${sidecar}\n${chown}\nrsync: [generator] failed to set times on "/o/y": Operation not permitted (1)\n${SUMMARY}\n`)).toBe(chown);
        expect(refusedByDisk(`${sidecar}\n${SUMMARY}`)).toBeNull();
        expect(isRestored(`${sidecar}\n${chown}\n${SUMMARY}\n`)).toBe(true);
        expect(isRestored(`${chown}\nrsync: [receiver] mkstemp "/o/.y.AbCdEf" failed: Permission denied (13)\n${SUMMARY}`)).toBe(false);
        expect(refusedByDisk("")).toBeNull();
        // With `xattrs`, every restore to a disk that keeps none failed, and all of it was there.
        const attribute = 'rsync: [receiver] rsync_xal_set: lsetxattr("/o/x","user.a") failed: Operation not supported (95)';
        expect(refusedByDisk(`${attribute}\n${chown}\n${SUMMARY}`)).toBe(attribute);
        expect(refusedByDisk(attribute.replace("Operation not supported (95)", "No space left on device (28)"))).toBeNull();
    });

    // `/etc/shadow` of mode 0000: every restore with `xattrs` and without root failed, with the file there.
    it("refusedByDisk: the attributes of a restored file that this user may not look at", () => {
        const closed = (who: string, path = "/o/shadow"): string => `rsync: [${who}] get_xattr_names: llistxattr("${path}",1024) failed: Permission denied (13)`;
        for (const line of [closed("generator"), closed("receiver", "/o/.shadow.AbCdEf"), closed("receiver", `/o/${"long/".repeat(200)}x`), closed("generator", '/o/a "b", (c)')]) {
            expect(refusedByDisk(`${line}\n${SUMMARY}`), line).toBe(line);
            expect(ofEveryRestoredFile(line), line).not.toBeNull();
        }
        // Then the file itself was not sent.
        expect(refusedByDisk(`${closed("sender")}\n${SUMMARY}`)).toBeNull();
        expect(refusedByDisk(`${closed("generator").replace("Permission denied (13)", "Input/output error (5)")}\n${SUMMARY}`)).toBeNull();
        expect(isRestored(`${closed("generator")}\n${SUMMARY}`)).toBe(true);
        expect(isRestored(`${closed("generator")}\nrsync: [receiver] mkstemp "/o/d/.one.AbCdEf" failed: Permission denied (13)\n${SUMMARY}`)).toBe(false);
    });

    it("onlyClosed: every line is about the copy, and that this user may not look at it", () => {
        const stat = 'rsync: [generator] recv_generator: failed to stat "/o/d/one": Permission denied (13)';
        const opendir = 'rsync: [generator] opendir "/o/d" failed: Permission denied (13)';
        expect(onlyClosed(`${stat}\n${opendir}\n${SUMMARY}`)).toBe(true);
        expect(onlyClosed(`${stat}\nrsync: [sender] opendir "/a/d" failed: Permission denied (13)\n${SUMMARY}`)).toBe(false);
        expect(onlyClosed(`${stat}\nrsync: [generator] opendir "/o/e" failed: Input/output error (5)\n${SUMMARY}`)).toBe(false);
    });

    // A line that a login script of the server prints made a failure of a restore that has every file.
    it("refusedByDisk, isRestored: only what rsync itself says counts", () => {
        const noise = "/home/me/.bashrc: line 12: /usr/local/cargo/env: No such file or directory";
        const chown = 'rsync: [receiver] chown "/o/x" failed: Operation not permitted (1)';
        const sidecar = 'rsync: [sender] failed to read xattr rsync.%stat for "/a/._x": Operation not permitted (1)';
        expect(refusedByDisk(`${noise}\n${chown}\n${SUMMARY}`)).toBe(chown);
        expect(isRestored(`${noise}\n${sidecar}\n${SUMMARY}`)).toBe(true);
        expect(isRestored(`${noise}\n${SUMMARY}`)).toBe(false);
        for (const line of [
            "ERROR: x failed verification -- update discarded.",
            'recv_files: "/o/x" is a directory',
            "could not make way for new regular file: x",
            'file has vanished: "/a/x"',
            "IO error encountered -- skipping file deletion",
            "cannot delete non-empty directory: x",
        ]) {
            expect([isRestored(`${chown}\n${line}`), isRestored(`${sidecar}\n${line}`)], line).toEqual([false, false]);
        }
    });

    // One socket with a path that macOS makes none for, and no restore of that snapshot was ever a success.
    it("isRestored: a socket, a pipe or a device that cannot be made is no file", () => {
        const mknod = (reason: string): string => `rsync: [generator] mknod "/o/d/sock" failed: ${reason}`;
        for (const reason of ["Invalid argument (22)", "File name too long (63)", "Operation not supported (45)", "Operation not permitted (1)"]) {
            expect(isRestored(`${mknod(reason)}\n${SUMMARY}`), reason).toBe(true);
        }
        // This says something of the folder, and so of the files in it.
        for (const reason of ["No space left on device (28)", "Permission denied (13)", "Input/output error (5)"]) {
            expect(isRestored(`${mknod(reason)}\n${SUMMARY}`), reason).toBe(false);
        }
        expect(isRestored(`${mknod("Invalid argument (22)")}\nrsync: [generator] symlink "/o/l" -> "x" failed: Operation not permitted (1)\n${SUMMARY}`)).toBe(false);
    });

    it("pathOf: the name of a difference as a byte string", () => {
        expect(pathOf("docs/a")).toBe("docs/a");
        expect(pathOf("caf\\#303\\#251")).toBe("caf\u00c3\u00a9");
        expect(pathOf("../x")).toBeNull();
    });

    // Exit 23 means something is missing. When no line says what, saving it is a
    // guess: "filename overflows max-path len" was saved as a clean backup.
    it.each(["Warning: Permanently added 'nas' (ED25519) to the list of known hosts.", "some new message without a prefix", 'file has vanished: "/s/tmp"'])(
        "may not, when it is all there is: %s",
        (line) => {
            expect(spoiledBy(`${line}\n${SUMMARY}\n`, true)).toBe(line);
        },
    );

    it("may not when rsync says nothing at all", () => {
        expect(spoiledBy(`${SUMMARY}\n`, true)).toContain("not what");
    });

    it.each([
        'rsync: [sender] change_dir "/s" failed: No such file or directory (2)',
        'rsync: [sender] opendir "/s/." failed: Permission denied (13)',
        'rsync: [sender] readdir("/s/."): Permission denied (13)',
        'rsync: [receiver] mkstemp "/d/.t.NQ1mId" failed: No space left on device (28)',
        'rsync: [receiver] mkstemp "/d/.t.NQ1mId" failed: Operation not permitted (1)',
        'rsync: [generator] recv_generator: mkdir "/d/sub" failed: No space left on device (28)',
        'rsync: [generator] symlink "/d/l" -> "x" failed: No space left on device (28)',
        // A word in the PATH says nothing about the message.
        'rsync: [generator] recv_generator: mkdir "/d/xattr-1.0" failed: Disk quota exceeded (69)',
        'rsync: [receiver] mkstemp "/d/xattr/.x.AbCdEf" failed: No space left on device (28)',
        'rsync: [generator] opendir "/d/old" failed: Permission denied (13)',
        'rsync: [generator] readdir("/d/old"): Permission denied (13)',
        'rsync: [receiver] rename "/d/.top.24TVq8" -> "top": Operation not permitted (1)',
        "rsync: [generator] delete_file: unlink(gone/x) failed: Permission denied (13)",
        "ERROR: db failed verification -- update discarded.",
        // Half a file of an interrupted pass may still have that name.
        "could not make way for new regular file: cur",
        'rsync: [receiver] get_xattr_names: llistxattr("/d/x.AbCdEf",1024) failed: Operation not permitted (1)',
        "rsync: [sender] some message nobody has classified yet",
        // Close to the harmless ones, but about the copy as a whole or a delete that failed.
        'rsync: [receiver] change_dir "/d" failed: No such file or directory (2)',
        "rsync: [generator] delete_file: rmdir(sub) failed: Not a directory (20)",
        'rsync: [receiver] open "/d/x": Permission denied (13)',
        "rsync: [generator] failed to hard-link ../2026-08-10T000000Z/a with a: No space left on device (28)",
    ])("may not: %s", (line) => {
        // Found wherever it stands, behind any number of harmless ones.
        const harmless = 'rsync: [sender] send_files failed to open "/s/a": Permission denied (13)\n'.repeat(3);
        expect(spoiledBy(`${harmless}${line}\r\n${SUMMARY}`, false)).toBe(line);
    });
});

// The other machine writes these lines, and the source of a pull can be in somebody else's hands. Three patterns
// needed the square of the length: one line of 240,000 characters stopped every target for 15 seconds, and one
// of 16 MiB, which is what is kept, would have for most of a day.
describe("a line without end", () => {
    const readers: Record<string, (text: string) => unknown> = {
        changedPath,
        damagedFiles: (text) => damagedFiles(text, "/s"),
        describeRsyncStderr,
        extraPath,
        goesRound: (text) => goesRound(text, "/d"),
        hasBrokenRecord: (text) => hasBrokenRecord(text, "p.partial"),
        isMetadataOnly,
        noAttributes,
        nonRegularPaths,
        isRestored,
        parseDifference,
        skippedPaths,
        spoiledBy: (text) => spoiledBy(text, false),
        uncheckedBy,
        uncopiedPaths: (text) => uncopiedPaths(text, "/s", "/d"),
        unreadableDifferences: (text) => unreadableDifferences(text, "/s", []),
    };
    it.each([
        ["", 'opendir "'],
        ["rsync: [sender] ", 'readdir("'],
        ["rsync: [generator] failed to hard-link ", " with "],
        ["rsync: [generator] failed to hard-link ", ": "],
        ["rsync: [sender] failed to read xattr ", ' for "'],
        ['rsync: [sender] get_xattr_data: lgetxattr("', '","'],
        ['rsync: [sender] get_xattr_data: lgetxattr("', "/._"],
        ['rsync: [sender] send_files failed to open "/s/', "/./"],
        ['rsync: [generator] link "', '" => a failed: '],
        ['rsync: [receiver] mkstemp "/d/', ".a"],
        // Each dot was a new place to begin: 60,000 of them stopped every target for 18 seconds.
        ['rsync: [generator] link "', ".", '" failed: Operation not supported (45)'],
        ['rsync: [generator] link "/d/.', "1.", '" failed: Operation not supported (45)'],
        ['rsync: [receiver] mkstemp "/d/.', "/.a", '.AbCdEf" failed: File name too long (63)'],
        ['recv_files: "', '" is a directory'],
        ["*deleting   ", "/"],
        [">f..t...... ", " [1 "],
        ['skipping non-regular file "', '"'],
        ["could not make way for new ", "a: "],
        ['rsync: [sender] send_files failed to open "/s/a": x', " ", "y: File name too long (36)"],
    ])("%s%s... is read in no time", (start, bit, end = "") => {
        const text = start + bit.repeat(200_000 / bit.length) + end;
        for (const [name, read] of Object.entries(readers)) {
            const began = performance.now();
            read(text);
            expect({ name, slow: performance.now() - began > 1000 }).toEqual({ name, slow: false });
        }
    });
});

describe("isNotDeleted", () => {
    it("tolerates an extra file at the destination only where the caller says so", () => {
        for (const line of [
            'rsync: [generator] opendir "/d/.Trashes" failed: Permission denied (13)',
            'rsync: [generator] readdir("/d/#recycle"): Permission denied (13)',
            "rsync: [generator] delete_file: unlink(x) failed: Operation not permitted (1)",
            "rsync: delete_file: rmdir(x) failed: Permission denied (13)",
        ]) {
            expect(isNotDeleted(line)).toBe(true);
            expect(spoiledBy(`${line}\ncould not make way for new symlink: x`, true)).toBeNull();
            expect(spoiledBy(line, true)).toBeNull();
            expect(spoiledBy(line, false)).toBe(line);
        }
        expect(isNotDeleted('rsync: [sender] opendir "/s/sub" failed: Permission denied (13)')).toBe(false);
        expect(isNotDeleted('rsync: [sender] readdir("/s/sub"): Permission denied (13)')).toBe(false);
    });
});

describe("uncopiedPaths", () => {
    const open = 'rsync: [sender] send_files failed to open "/s/a b": Permission denied (13)';

    it.each([
        [
            "every kind of unreadable",
            `${open}\nrsync: [sender] opendir "/s/sub" failed: Permission denied (13)\nrsync: [sender] readlink_stat("/s/c") failed: Permission denied (13)`,
            { unreadable: ["a b", "sub", "c"], unopened: ["a b"], hidesNames: true },
        ],
        // --xattrs prints the source as "/s/." and fails on the attributes first.
        [
            "attributes that could not be read",
            'rsync: [sender] get_xattr_names: llistxattr("/s/./a",1024) failed: Permission denied (13)\nrsync: [sender] get_xattr_data: lgetxattr("/s/./b","user.x",0) failed: Permission denied (13)',
            { unreadable: ["a", "b"] },
        ],
        ["metadata lines leave nothing out", `${open}\nrsync: [sender] failed to read xattr rsync.%stat for "/s/a b": Permission denied (13)`, { unreadable: ["a b"], unopened: ["a b"], hidesNames: true }],
        // Cut at the first quote, this was `docs/` - and all of docs was left out.
        ["quotes in the name", 'rsync: [sender] send_files failed to open "/s/docs/"Draft".pdf": Permission denied (13)', { unreadable: ['docs/"Draft".pdf'], unopened: ['docs/"Draft".pdf'], hidesNames: true }],
        ["a quote right behind a slash", 'file has vanished: "/s/docs/"x""', { vanished: ['docs/"x"'], hidesNames: true }],
        // Counted twice, it hid a name that the disk had merged.
        [
            "a link that was refused twice",
            'rsync: [generator] link "/d/two" => one failed: Operation not supported (45)\nrsync: [generator] link "/d/.two.a1B2c3" => one failed: Operation not supported (45)',
            { unstorable: ["two"], linksRefused: true },
        ],
        // Byte for byte, or the exclude does not match: é is two bytes, \351 alone is not UTF-8.
        ["an escaped name", 'rsync: [sender] opendir "/s/caf\\#303\\#251" failed: Permission denied (13)', { unreadable: ["caf\xc3\xa9"] }],
        ["a name that is not UTF-8", 'rsync: [sender] opendir "/s/caf\\#351" failed: Permission denied (13)', { unreadable: ["caf\xe9"] }],
        ["a name printed as it is", 'rsync: [sender] opendir "/s/café" failed: Permission denied (13)', { unreadable: ["caf\xc3\xa9"] }],
        ["vanished files", `${open}\nfile has vanished: "/s/tmp/x"`, { unreadable: ["a b"], unopened: ["a b"], vanished: ["tmp/x"], hidesNames: true }],
        ["nothing at all", "", {}],
        ["one that could be opened, but not listed", 'rsync: [sender] readdir("/s/a "b" c"): Permission denied (13)', { unreadable: ['a "b" c'] }],
        ["a directory that could not be read had nothing listed", 'rsync: [sender] opendir "/s/sub" failed: Permission denied (13)', { unreadable: ["sub"] }],
        // The receiver names its temp file, the generator the real one.
        [
            "files the destination cannot store",
            'rsync: [receiver] mkstemp "/d/sub/.x.y.AbCdEf" failed: File name too long (63)\nrsync: [generator] symlink "/d/l" -> "x" failed: Operation not supported (45)',
            { unstorable: ["sub/x.y", "l"], unsaved: 1, hidesNames: true },
        ],
        [
            "links the destination cannot store: each is named",
            'rsync: [generator] link "/d/b" => a failed: Operation not supported (45)\nrsync: [generator] symlink "/d/l" -> "x" failed: Operation not supported (45)',
            { unstorable: ["b", "l"], linksRefused: true },
        ],
        [
            "a folder that could not be made there",
            'rsync: [generator] recv_generator: mkdir "/d/z" failed: File name too long (63)\n*** Skipping any contents from this failed directory ***',
            { unstorable: ["z"], unmade: 1 },
        ],
        // It links to a name of its own first when there is a file in the way.
        [
            "a link that was to replace a file: not the name rsync made up for it",
            'rsync: [generator] link "/d/sub/.two.56036" => one failed: Operation not supported (45)',
            { unstorable: ["sub/two"], linksRefused: true },
        ],
        [
            "a file where the disk has a folder of that name",
            'recv_files: "/d/BUILD" is a directory\nrsync: [generator] stat "/d/build/y" failed: Not a directory (20)',
            { unstorable: ["BUILD", "build/y"], hidesNames: true },
        ],
        [
            "and one whose folder is not there, because a file has that name",
            'rsync: [receiver] mkstemp "/d/a/.b.tzdAFW" failed: No such file or directory (2)\nrsync: [generator] recv_generator: mkdir "/d/a/B" failed: No such file or directory (2)\nrsync: [generator] link "/d/A" => a/z failed: No such file or directory (2)',
            { unmade: 1, unsaved: 1, unstorable: ["a/b", "a/B", "A"], hidesNames: true, linksRefused: true },
        ],
        ["one that cannot be placed at the destination still counts", 'rsync: [generator] symlink "/real/d/l" -> "x" failed: Operation not supported (45)', { unstorable: [null] }],
        [
            "what is harmless in the copy",
            'rsync: [receiver] get_xattr_names: llistxattr("/d/._x.AbCdEf",1024) failed: Operation not permitted (1)\nrsync: [generator] failed to open "/d/shadow", continuing: Permission denied (13)',
            {},
        ],
        [
            "nor a symlink that could not be linked to the snapshot before, or a file whose mode forbids to compare it",
            'rsync: [generator] failed to hard-link ../2026-08-10T000000Z/link with link: Operation not supported (45)\nrsync: [generator] open "/d/shadow": Permission denied (13)',
            {},
        ],
        ["a file rsync copied a second time", 'rsync: [sender] read errors mapping "/s/log": No message available on STREAM (96)', {}],
        // rsync does not count these among the files, so one that is missing must not count either.
        [
            "a pipe that the disk cannot hold",
            'rsync: [generator] mknod "/d/run/p" failed: Operation not supported (45)\nrsync: [generator] mknod "/d/.sock.3074" failed: Operation not supported (45)\nrsync: [generator] mknod "/elsewhere/p" failed: Operation not permitted (1)',
            { pipes: ["run/p", "sock"] },
        ],
        ["any other line", `${open}\nrsync: [receiver] mkstemp "/d/.x" failed: Permission denied (13)`, { unreadable: ["a b"], unopened: ["a b"], hidesNames: true, unclear: true }],
        ["attributes of a file whose name only looks like one that macOS makes", 'rsync: [receiver] get_xattr_names: llistxattr("/d/a._b",1024) failed: Operation not permitted (1)', { unclear: true }],
        ["the destination's own directory", 'rsync: [generator] opendir "/s/sub" failed: Permission denied (13)', { unclear: true }],
        ["a path that is not in the source", 'rsync: [sender] opendir "/elsewhere" failed: Permission denied (13)', { unclear: true }],
        ["the source itself", 'rsync: [sender] opendir "/s/" failed: Permission denied (13)', { unclear: true }],
        ["what has no place in the copy", "could not make way for new regular file: caf\\#303\\#251/x\ncould not make way for new symlink: ../y", { blocked: ["caf\xc3\xa9/x"] }],
        // The other machine wrote these. None is a path in the source, so what rsync meant is anybody's guess.
        ["a name with a NUL", 'file has vanished: "/s/x\\#000.- /root/.ssh/id"', { hidesNames: true, unclear: true }],
        ["one that leads out of the source", 'file has vanished: "/s/a/../../x"\nrsync: [sender] opendir "/s/.." failed: Permission denied (13)', { hidesNames: true, unclear: true }],
    ])("%s", (_label, stderr, expected) => {
        expect(uncopiedPaths(stderr, "/s", "/d")).toEqual({
            pipes: [],
            unreadable: [],
            unopened: [],
            vanished: [],
            unstorable: [],
            blocked: [],
            unmade: 0,
            unsaved: 0,
            hidesNames: false,
            linksRefused: false,
            unclear: false,
            ...expected,
        });
    });
});

// A sanitized tail is one line. With a warning of ssh before it, or a long stderr, nothing of what rsync had said was quoted.
describe("what rsync said", () => {
    const LINE = 'rsync: [Receiver] some new failure "x" (71)';
    const END = "rsync error: protocol (code 22) at main.c(801) [Receiver=3.4.4]";

    it.each([
        ["alone", ""],
        ["after a warning of ssh", "** WARNING: connection is not using a post-quantum key exchange algorithm.\n"],
        ["after a lot more", "x".repeat(5000) + "\n"],
    ])("is quoted: %s", (_label, first) => {
        const stderr = `${first}${LINE}\n${END}\n`;
        expect(classifyExit(22, sshStderrTail(stderr), stderr).message).toBe(`rsync failed (exit 22) - not retried [rsync said: ${LINE}]`);
    });

    // "disk full or destination unwritable [rsync said: ... Broken pipe]", about one film that is too big for a FAT disk.
    describe("the line that says why, and not the end that noticed", () => {
        const WHY = 'rsync: [receiver] write failed on "/copy/film.mkv": File too large (27)';
        const PIPE = "rsync: [sender] write error: Broken pipe (32)";
        const said = (code: number, ...lines: string[]): string => /\[rsync said: (.*)\]$/.exec(classifyExit(code, "", `${lines.join("\n")}\n`).message)?.[1] ?? "";

        it.each([PIPE, "rsync: connection unexpectedly closed (100 bytes received so far) [generator]", "rsync: [receiver] waitpid: No child processes (10)"])("before: %s", (after) => {
            expect(said(11, WHY, END, after)).toBe(WHY);
            // Alone it is all there is.
            expect(said(12, END, after)).toBe(after);
        });

        it.each([
            'rsync: [sender] send_files failed to open "/s/locked": Permission denied (13)',
            'rsync: [sender] read errors mapping "/s/log": Input/output error (5)',
            'rsync: [generator] symlink "/d/l" -> "x" failed: Operation not permitted (1)',
            'rsync: [generator] failed to set times on "/d/a": Operation not permitted (1)',
            "rsync: [generator] delete_file: unlink(old.txt) failed: Permission denied (13)",
        ])("not one that ends no run: %s", (line) => {
            expect(said(12, line, PIPE)).toBe(PIPE);
            expect(said(12, WHY, line, PIPE)).toBe(WHY);
            expect(said(23, WHY, line)).toBe(line);
        });

        it("a link that went quiet, and not a file that nobody may read", () => {
            const quiet = "[generator] io timeout after 300 seconds -- exiting";
            expect(said(30, 'rsync: [sender] send_files failed to open "/s/locked": Permission denied (13)', quiet, END)).toBe(quiet);
        });
    });

    it("both ends of a long line: which file, and why", () => {
        const line = `rsync: [receiver] write failed on "/copy/${"d".repeat(400)}/film.mkv": File too large (27)`;
        const { message } = classifyExit(11, "", line);
        expect(message).toContain(`[rsync said: ${line.slice(0, 150)}...${line.slice(-150)}]`);
        const exact = `rsync: ${"x".repeat(293)}`;
        expect(classifyExit(11, "", exact).message).toContain(`[rsync said: ${exact}]`);
    });

    it("without control characters", () => {
        expect(classifyExit(22, "", "rsync: a\u001b[31mb\r\n").message).toContain("[rsync said: rsync: a[31mb]");
    });

    // A Mac that pulls from Linux failed on every run, and "exit 22" was all there was to go by.
    it("a path that is too long for the receiving side is named by the one before it", () => {
        const stderr = `overflow: xflags=0x20f8 l1=255 l2=845 lastname=docs/deep/one [Receiver]\n[Receiver] buffer overflow: recv_file_entry (file=flist.c, line=740)\nrsync error: error allocating core memory buffers (code 22) at util2.c(129) [Receiver=3.4.4]\n`;
        const { message, retriable } = classifyExit(22, sshStderrTail(stderr), stderr);
        expect(message).toMatch(/^one path in the source is longer than the rsync that receives it can take .* add its folder to the exclude list.* \(rsync exit 22\) \[rsync said: overflow: .*lastname=docs\/deep\/one \[Receiver\]\]$/);
        expect(retriable).toBe(false);
    });
});

describe("skippedPaths", () => {
    it("names every file with rsync's own reason, and does not stop at 100", () => {
        const many = Array.from({ length: 3000 }, (_, i) => `rsync: [sender] send_files failed to open "/s/f${i}": Permission denied (13)`).join("\n");
        const found = skippedPaths(`${many}\n${SUMMARY}`);
        expect(found).toHaveLength(3000);
        expect(found[2999]).toEqual({ path: "/s/f2999", inCopy: false, reason: "Permission denied" });
    });

    it.each([
        ['rsync: [sender] send_files failed to open "/s/docs/"Draft".pdf": Permission denied (13)', '/s/docs/"Draft".pdf', "Permission denied"],
        ['rsync: [sender] get_xattr_data: lgetxattr("/s/./b","user.x",0) failed: Permission denied (13)', "/s/b", "Permission denied"],
        ['rsync: [generator] symlink "/d/l" -> "x" failed: Operation not permitted (1)', "/d/l", "Operation not permitted"],
        ["filename overflows max-path len by 182: deep/deeper", "deep/deeper", "the path is too long for rsync"],
        ['rsync: [receiver] mkstemp "/d/.a:b.AbCdEf" failed: Invalid argument (22)', "/d/a:b", "Invalid argument"],
        ["could not make way for new regular file: sub/cur", "sub/cur", "what has this name in the copy could not be deleted"],
        ['recv_files: "/d/BUILD" is a directory', "/d/BUILD", "the disk of the copy takes this name, or that of its folder, for another one"],
        ['rsync: [receiver] rename "/d/.Ab.bmyivZ" -> "Ab": Is a directory (21)', "/d/Ab", "the disk of the copy takes this name, or that of its folder, for another one"],
        ['rsync: [generator] link "/d/.two.56036" => one failed: Operation not supported (45)', "/d/two", "Operation not supported"],
        // A pull prints codes for every letter outside English, and a name that is no text keeps them.
        ['rsync: [sender] send_files failed to open "/s/r\\#303\\#251sum\\#303\\#251": Permission denied (13)', "/s/r\u00e9sum\u00e9", "Permission denied"],
        ['rsync: [sender] send_files failed to open "/s/\u00c9t\u00e9": Permission denied (13)', "/s/\u00c9t\u00e9", "Permission denied"],
        // The icon of a folder on a Mac. An \`Icon\` next to it is another file, and was in the backup.
        ['rsync: [sender] send_files failed to open "/s/Icon\\#015": Permission denied (13)', "/s/Icon\\#015", "Permission denied"],
        ['rsync: [receiver] mkstemp "/d/.\\#351a.AbCdEf" failed: Illegal byte sequence (92)', "/d/\\#351a", "Illegal byte sequence"],
    ])("%s", (line, path, reason) => {
        expect(skippedPaths(line)).toEqual([{ path, reason, inCopy: path.startsWith("/d/") }]);
    });

    it("says nothing about metadata, or about a file rsync copied after all", () => {
        expect(skippedPaths(`rsync: [generator] failed to set times on "/d/a": Operation not permitted (1)\nrsync: [sender] read errors mapping "/s/log": x (96)\n${SUMMARY}`)).toEqual([]);
    });
});

// A server in somebody else's hands writes what it wants here. With a NUL, a
// name became two filter rules, and the second one read any file of this machine
// and sent it over. With `../`, the clean-up deleted an older snapshot.
describe("a name that is no path in the copy", () => {
    const BAD = ["x\\#000.- /root/.ssh/id_ed25519", "../2026-01-01T000000Z", "a/../../x", "/etc/passwd", "a//b", "./a", "a/.", "..", ".", "a/", ""];

    it.each(BAD)("%j is never used as one", (name) => {
        expect(damagedFiles(`ERROR: ${name} failed verification -- update discarded.`, "/s")).toBeNull();
        expect(nonRegularPaths(`skipping non-regular file "${name}"\nskipping non-regular file "ok"\n`)).toEqual(["ok"]);
        expect(changedPath(`>f+++++++++ ${name}`)).toBeNull();
        expect(changedPath(`cd+++++++++ ${name}`.replace(/\/$/, "//"))).toBeNull();
        const { unreadable, vanished, unopened, unstorable, blocked } = uncopiedPaths(
            [
                `rsync: [sender] send_files failed to open "/s/${name}": Permission denied (13)`,
                `file has vanished: "/s/${name}"`,
                `rsync: [generator] symlink "/d/${name}" -> "x" failed: Operation not permitted (1)`,
                `could not make way for new regular file: ${name}`,
            ].join("\n"),
            "/s",
            "/d",
        );
        // The last pattern drops "/./" on purpose: with --xattrs rsync prints it itself.
        const told = [...unreadable, ...vanished, ...unopened, ...unstorable, ...blocked].filter((path) => path !== null);
        expect(told.filter((path) => path !== "a")).toEqual([]);
        expect(blocked).toEqual([]);
    });

    it("names with dots in them are fine", () => {
        for (const name of ["..a", "a..", "...", "a/.b", "a/..b/c.", " ", "\n"]) {
            expect(relativePath(name)).toBe(name);
        }
        expect(extraPath("*deleting   ../x")).toBeNull();
        expect(extraPath("*deleting   ..x/")).toBe("..x");
    });
});

describe("nonRegularPaths", () => {
    it("reads what rsync skipped, as bytes, and nothing else", () => {
        const stdout = 'skipping non-regular file "run/a "b".sock"\nskipping non-regular file "caf\\#303\\#251"\nskipping directory x\nNumber of files: 3\n';
        expect(nonRegularPaths(stdout)).toEqual(['run/a "b".sock', "caf\xc3\xa9"]);
        expect(nonRegularPaths("")).toEqual([]);
    });
});

describe("a mirror's deletions", () => {
    it("deletionsStopped reads the line, because the exit code can be 24 or 23 all the same", () => {
        expect(deletionsStopped('file has vanished: "/s/x"\nDeletions stopped due to --max-delete limit (456 skipped)\n')).toBe(true);
        expect(deletionsStopped('file has vanished: "/s/Deletions stopped due to --max-delete limit"')).toBe(false);
    });

    it("deletionSwitchedOff reads rsync's own words on stdout", () => {
        expect(deletionSwitchedOff("IO error encountered -- skipping file deletion\nNumber of files: 3")).toBe(true);
        expect(deletionSwitchedOff("Number of files: 3")).toBe(false);
    });

    it("extraPath reads what --itemize-changes calls extra, as bytes", () => {
        expect(extraPath("*deleting   closed/")).toBe("closed");
        expect(extraPath("*deleting    lead\\#303\\#251 x")).toBe(" lead\xc3\xa9 x");
        expect(extraPath(">f+++++++++ a")).toBeNull();
    });
});

describe("uncheckedBy: whether an exit 23 of a checksum pass still compared everything", () => {
    it("does not take a file it could not read in full for one that matched", () => {
        const unread = 'rsync: [sender] read errors mapping "/s/a": Input/output error (5)';
        const metadata = 'rsync: [sender] failed to read xattr rsync.%stat for "/s/a": Permission denied (13)';
        expect(uncheckedBy(`${metadata}\n${unread}\n${SUMMARY}`)).toBe(unread);
        expect(uncheckedBy(`${metadata}\n${SUMMARY}`)).toBeNull();
        expect(uncheckedBy(SUMMARY)).not.toBeNull();
    });
});

describe("unreadableDifferences: what a checksum pass was not allowed to read", () => {
    it("names each one, relative to the source, and nothing that could be read", () => {
        const stderr = [
            'rsync: [sender] opendir "/s/caf\\#303\\#251" failed: Permission denied (13)',
            'rsync: [sender] send_files failed to open "/s/a": Permission denied (13)',
            'rsync: [sender] failed to read xattr rsync.%stat for "/s/b": Permission denied (13)',
            SUMMARY,
        ].join("\n");
        const named = (...names: string[]) => names.map((name) => ({ line: `${name} (could not be read)`, name, stamp: "unreadable", damaged: false }));
        expect(unreadableDifferences(stderr, "/s", [])).toEqual(named("caf\u00e9", "a"));
        // New ones, which rsync lists as well.
        const listed = ["cd+++++++++ caf\\#303\\#251/", ">f+++++++++ b"].map((line) => parseDifference(line) as Difference);
        expect(unreadableDifferences(stderr, "/s", listed)).toEqual(named("a"));
        expect(uncheckedBy(stderr)).toBeNull();
        expect(unreadableDifferences(SUMMARY, "/s", [])).toEqual([]);
    });
});

describe("parseDifference: a further name of a file", () => {
    // On an external disk of a Mac one such name made every checksum pass fail, for ever: its group is never the one of the source.
    it.each([
        ["hf.....g... second [6 2026/08/10-03:15:00]", null],
        ["hf...po.... second [6 2026/08/10-03:15:00]", null],
        ["hL.....g... second [6 2026/08/10-03:15:00]", null],
        ["hf+++++++++ second => first [6 2026/08/10-03:15:00]", "second"],
        ["hf          second => first [6 2026/08/10-03:15:00]", "second"],
        ["hf.....g... second => first [6 2026/08/10-03:15:00]", "second"],
        ["hf+++++++++ second [6 2026/08/10-03:15:00]", "second"],
        [">f.st...... second [6 2026/08/10-03:15:00]", "second"],
        // Only those two kinds have something behind the name.
        [">fcst...... a -> b => c [6 2026/08/10-03:15:00]", "a -> b => c"],
        ["*deleting   a -> b => c", "a -> b => c"],
        ["cLc.t...... link -> to [6 2026/08/10-03:15:00]", "link"],
        ["cd+++++++++ a -> b/ [6 2026/08/10-03:15:00]", "a -> b/"],
    ])("%s", (line, name) => {
        expect(parseDifference(line)?.name ?? null).toBe(name);
    });
});

describe("sourceGone", () => {
    it("tells the source itself from something inside it, and from the destination", () => {
        expect(sourceGone('x\nrsync: [sender] change_dir "/s" failed: Permission denied (13)')).toContain("change_dir");
        expect(sourceGone('rsync: [sender] opendir "/s/." failed: Permission denied (13)')).toContain("opendir");
        expect(sourceGone('rsync: [sender] opendir "/s/sub" failed: Permission denied (13)')).toBeNull();
        expect(sourceGone('rsync: [sender] readdir("/s/."): Permission denied (13)')).toContain("readdir");
        expect(sourceGone('rsync: [sender] readdir("/s/sub"): Permission denied (13)')).toBeNull();
        expect(sourceGone('rsync: [Receiver] change_dir "/d" failed: No such file or directory (2)')).toBeNull();
        expect(sourceGone("")).toBeNull();
    });
});

describe("damagedFiles", () => {
    const misread = 'rsync: [sender] read errors mapping "/s/sub/db": Input/output error (5)';

    it.each([
        ["nothing damaged", 'rsync: [sender] send_files failed to open "/s/a": Permission denied (13)', "/s", []],
        ["failed both tries", `${misread}\n${misread}\nERROR: sub/db failed verification -- update discarded.`, "/s", ["sub/db"]],
        ["failed once, then vanished", `${misread}\nfile has vanished: "/s/sub/db"`, "/s", ["sub/db"]],
        ["the same, with a source written as /", `${misread}\nfile has vanished: "/s/sub/db"`, "/", ["s/sub/db"]],
        ["failed once, then could not be opened", `${misread}\nrsync: [sender] send_files failed to open "/s/sub/db": Permission denied (13)`, "/s", ["sub/db"]],
        ["failed once, then copied", misread, "/s", []],
        ["another file vanished", `${misread}\nfile has vanished: "/s/tmp"`, "/s", []],
        ["named outside the source", `${misread}\nfile has vanished: "/s/sub/db"`, "/other", null],
        ["reported twice", "ERROR: a failed verification -- update discarded.\nERROR: a failed verification -- update discarded.", "/s", ["a"]],
        ["a name rsync had to escape", "ERROR: caf\\#303\\#251 \\#134#1 failed verification -- update retained.", "/s", ["caf\xc3\xa9 \\#1"]],
    ])("%s", (_label, stderr, sourceRoot, expected) => {
        expect(damagedFiles(stderr, sourceRoot)).toEqual(expected);
    });
});

describe("sawVanished", () => {
    it("reads rsync's own line, not the word", () => {
        expect(sawVanished('a\nfile has vanished: "/s/x"\n')).toBe(true);
        expect(sawVanished('directory has vanished: "/s/d"')).toBe(true);
        expect(sawVanished("rsync warning: some files vanished before they could be transferred (code 24)")).toBe(false);
    });
});

// Lines measured on rsync 3.4.4 with an exFAT disk on macOS.
describe("attributes that macOS keeps in `._name` files", () => {
    const names = 'rsync: [sender] get_xattr_names: llistxattr("/Volumes/x/s/sub/._a b",1024) failed: Operation not permitted (1)';
    const stat = 'rsync: [sender] failed to read xattr rsync.%stat for "/Volumes/x/s/._a": Operation not permitted (1)';
    const code = "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1356) [sender=3.4.4]";

    it.each([
        ["only those", `${names}\n${stat}\n${code}`, true],
        ["a file with such a name that could not be read", `${names}\nrsync: [sender] send_files failed to open "/s/._a": Permission denied (13)`, false],
        ["the attributes of an ordinary file", names.replace("._a b", "a b"), false],
        ["an ordinary file in a directory with such a name", names.replace("sub/._a b", "._sub/a"), false],
        ["no reason at all", code, false],
        ["nothing", "", false],
    ])("%s -> harmless: %#", (_label, stderr, harmless) => {
        expect(isRestored(stderr)).toBe(harmless);
    });

    it("says nothing about the files themselves, so it is no reason for a warning", () => {
        expect(isMetadataOnly(stat)).toBe(false);
        expect(isMetadataOnly(stat.replace("._a", "a"))).toBe(true);
    });
});

describe("isAttributeRefused", () => {
    it.each([
        ['rsync: [receiver] rsync_xal_set: lsetxattr(""/d/a"","user.x") failed: Operation not supported (45)', true],
        ['rsync: [receiver] failed to write xattr rsync.%stat for "/d/a": Operation not permitted (1)', false],
        // The content of a file did not arrive, whatever its name is.
        ['rsync: [receiver] mkstemp "/d/xattr/.a.x" failed: Operation not supported (45)', false],
    ])("%s: %s", (line, refused) => {
        expect(isAttributeRefused(line)).toBe(refused);
    });
});

describe("noAttributes", () => {
    it.each([
        ['rsync: [receiver] failed to write xattr rsync.%stat for "/d/a": Operation not supported (45)', true],
        ['rsync: [generator] failed to write xattr user.rsync.%stat for "/d/a": Operation not supported (95)', true],
        // One file that may not have them, on a disk that does.
        ['rsync: [receiver] failed to write xattr rsync.%stat for "/d/._a": Operation not permitted (1)', false],
        ['rsync: [receiver] mkstemp "/d/.failed to write xattr.x" failed: Operation not supported (45)', false],
        ["", false],
    ])("%s -> %s", (stderr, expected) => {
        expect(noAttributes(stderr)).toBe(expected);
    });
});

describe("changedPath", () => {
    it.each([
        [">fc.t...... sub/a b", "sub/a b"],
        ["<fcst...... caf\\#303\\#251", "caf\xc3\xa9"],
        [">f+++++++++ new", "new"],
        ["cd+++++++++ sub/new folder/", "sub/new folder"],
        ["cd+++++++++ ../up/", null],
        ["*deleting   old", null],
        [".d..t...... ./", null],
        ["cL+++++++++ l -> x", null],
    ])("%s -> %s", (line, path) => {
        expect(changedPath(line)).toBe(path);
    });
});

describe("goesRound", () => {
    it.each([
        ["a name that is not in the list", "could not make way for new regular file: .", true],
        ["the same for a symlink", "could not make way for new symlink: .", true],
        ["further on", 'x\ncould not make way for new regular file: .\nFile-list index 100 not in -1 - 24 (finish_hard_link) [generator]', true],
        ["a name linked to itself, all that is left of it in a push", 'rsync: [generator] link "/d/2026-08-11T000000Z.partial/y/q" => y/q failed: No such file or directory (2)', true],
        ["the words about a real file", "could not make way for new regular file: .bashrc", false],
        ["a name linked to another", 'rsync: [generator] link "/d/xy/q" => y/q failed: Operation not supported (45)', false],
        ["a name linked to one with the same end", 'rsync: [generator] link "/d/b/LICENSE" => a/LICENSE failed: Operation not supported (45)', false],
        ["a name linked to the end of its own path", 'rsync: [generator] link "/d/2026-08-11T000000Z.partial/a/b/foo" => b/foo failed: Operation not supported (45)', false],
        ["a name with an accent linked to itself", 'rsync: [generator] link "/d/2026-08-11T000000Z.partial/caf\\#303\\#251" => caf\\#303\\#251 failed: No such file or directory (2)', true],
        ["a path outside the copy, that ends the same", 'rsync: [generator] link "/private/d/y/q" => y/q failed: No such file or directory (2)', true],
        ["nothing", "", false],
    ])("%s", (_, stderr, expected) => {
        expect(goesRound(stderr, "/d/2026-08-11T000000Z.partial")).toBe(expected);
    });

    // It is asked for every part of what a remote sends.
    it("is quick, whatever a remote sends", () => {
        const start = Date.now();
        for (const part of ['rsync: [generator] link "/', "could not make way for new ", 'rsync: [generator] link "a" => ']) {
            goesRound(part + "/a => ".repeat(100_000), "/");
            goesRound(`${part}\n`.repeat(20_000), "/");
        }
        expect(Date.now() - start).toBeLessThan(1000);
    });
});
