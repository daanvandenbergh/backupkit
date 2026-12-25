import { describe, expect, it } from "vitest";
import {
    describeTransientSshStderr,
    isPermanentSshStderr,
    matchPermanentSshPattern,
    matchTransientSshCause,
    offendingKey,
    SSH_NO_ANSWER_MESSAGE,
    sshStderrTail,
    describeRemoteStderr,
} from "../classify.js";

/**
 * Shared permanent-pattern fixtures (the rsync 255-cross-table reuses these
 * shapes so the two callers cannot diverge).
 */
export const PERMANENT_FIXTURES = [
    {
        label: "auth failure",
        stderr: "daan@10.0.0.11: Permission denied (publickey,password).",
        pattern: "auth-failure",
    },
    {
        label: "host key verification failure",
        stderr: "Host key verification failed.",
        pattern: "host-key-verification",
    },
    {
        // All that OpenSSH 9.9 prints, the last line included: with the banner
        // alone in here, a changed key passed for one that is not pinned yet.
        label: "host key changed",
        stderr:
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n" +
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n" +
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n" +
            "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\n" +
            "Someone could be eavesdropping on you right now (man-in-the-middle attack)!\n" +
            "It is also possible that a host key has just been changed.\n" +
            "The fingerprint for the ED25519 key sent by the remote host is\n" +
            "SHA256:C7OzNHSS73v/eksra8J/R+iDDe1x9X2TEDxLXjKzOvw.\n" +
            "Please contact your system administrator.\n" +
            "Add correct host key in /cfg/known_hosts to get rid of this message.\n" +
            "Offending ED25519 key in /cfg/known_hosts:3\n" +
            "Host key for [10.0.0.11]:22622 has changed and you have requested strict checking.\n" +
            "Host key verification failed.\n",
        pattern: "host-key-changed",
    },
] as const;

describe("offendingKey", () => {
    it("finds the file and the line in ssh's own output, whose line breaks are gone by then", () => {
        const tail = sshStderrTail(PERMANENT_FIXTURES[2].stderr);
        expect(tail).toContain("/cfg/known_hosts:3Host key for [10.0.0.11]:22622");
        expect(offendingKey(tail)).toEqual({ file: "/cfg/known_hosts", line: "3" });
    });

    it.each(["", "Host key verification failed.", "Offending ED25519 key in nowhere"])("is null when ssh names none: %j", (tail) => {
        expect(offendingKey(tail)).toBeNull();
    });
});

describe("matchPermanentSshPattern / isPermanentSshStderr", () => {
    it.each([...PERMANENT_FIXTURES])("$label is permanent", ({ stderr, pattern }) => {
        const tail = sshStderrTail(stderr);
        expect(matchPermanentSshPattern(tail)).toBe(pattern);
        expect(isPermanentSshStderr(tail)).toBe(true);
    });

    it.each([
        ["empty stderr", ""],
        ["garbage", "kex_exchange_identification: read: Connection reset by peer"],
        ["timeout text", "Connection timed out during banner exchange"],
        ["connection refused", "connect to host 10.0.0.11 port 22: Connection refused"],
        ["permission denied without paren (not the auth pattern)", "Permission denied"],
        // rsync writes EACCES in ssh's own shape for every unreadable source
        // file. Reading it as an auth failure makes a network drop over a tree
        // holding one root-owned file permanent, so the run is never retried.
        [
            "rsync EACCES on a source file (errno, not an ssh method list)",
            'rsync: [sender] send_files failed to open "/var/www/secret.txt": Permission denied (13)\n' +
                "rsync error: unexplained error (code 255) at io.c(231)",
        ],
        ["random binary-ish noise", "partial"],
    ])("%s is transient", (_label, stderr) => {
        const tail = sshStderrTail(stderr);
        expect(matchPermanentSshPattern(tail)).toBeNull();
        expect(isPermanentSshStderr(tail)).toBe(false);
    });
});

describe("sshStderrTail", () => {
    it("sanitizes control characters before slicing", () => {
        expect(sshStderrTail("a\x1b[31mred\x1b[0m\nb")).toBe("a[31mred[0mb");
    });

    it("keeps only the last 2 KiB, sanitizing first so a control flood cannot hide a pattern", () => {
        const flood = "\n".repeat(4096) + "x".repeat(2040) + "Permission denied (publickey).";
        const tail = sshStderrTail(flood);
        expect(tail.length).toBeLessThanOrEqual(2048);
        expect(isPermanentSshStderr(tail)).toBe(true);
    });
});

/**
 * Real stderr lines per transient cause, one per wording the platforms
 * actually emit. The whole point of the classifier is that a reader can tell
 * "my Wi-Fi dropped" from "the server is off", so each fixture also states
 * which side the message must blame.
 */
const TRANSIENT_FIXTURES = [
    { label: "linux network unreachable", stderr: "ssh: connect to host backup port 22: Network is unreachable", cause: "no-network" },
    { label: "network down", stderr: "ssh: connect to host backup port 22: Network is down", cause: "no-network" },
    { label: "no route", stderr: "ssh: connect to host 10.0.0.11 port 22: No route to host", cause: "unanswered" },
    { label: "host unreachable", stderr: "ssh: connect to host 10.0.0.11 port 22: Host is unreachable", cause: "unanswered" },
    { label: "dns could not resolve", stderr: "ssh: Could not resolve hostname backup: Name or service not known", cause: "dns" },
    { label: "dns temporary failure", stderr: "ssh: Could not resolve hostname backup: Temporary failure in name resolution", cause: "dns" },
    { label: "dns macos wording", stderr: "ssh: Could not resolve hostname backup: nodename nor servname provided, or not known", cause: "dns" },
    { label: "dns no address", stderr: "ssh: Could not resolve hostname backup: No address associated with hostname", cause: "dns" },
    { label: "refused", stderr: "ssh: connect to host 10.0.0.11 port 22: Connection refused", cause: "refused" },
    { label: "linux timeout", stderr: "ssh: connect to host 10.0.0.11 port 22: Connection timed out", cause: "unanswered" },
    { label: "macos host asleep", stderr: "ssh: connect to host 10.0.0.11 port 22: Host is down", cause: "unanswered" },
    { label: "keep-alive gave up", stderr: "Timeout, server 10.0.0.11 not responding.", cause: "dropped" },
    { label: "macos timeout", stderr: "ssh: connect to host 10.0.0.11 port 22: Operation timed out", cause: "unanswered" },
    { label: "reset", stderr: "Connection reset by peer", cause: "dropped" },
    { label: "closed by remote", stderr: "Connection closed by remote host", cause: "dropped" },
    { label: "broken pipe", stderr: "client_loop: send disconnect: Broken pipe", cause: "dropped" },
    { label: "handshake drop", stderr: "kex_exchange_identification: read: Connection reset by peer", cause: "dropped" },
] as const;

describe("transient ssh cause", () => {
    it.each(TRANSIENT_FIXTURES)("names the cause for $label", ({ stderr, cause }) => {
        const tail = sshStderrTail(stderr);
        expect(matchTransientSshCause(tail)).toBe(cause);
        expect(describeTransientSshStderr(tail)).toBeTruthy();
    });

    it("blames THIS machine for a dead link, and names it first for DNS", () => {
        for (const { stderr } of TRANSIENT_FIXTURES.filter((f) => f.cause === "no-network" || f.cause === "dns")) {
            expect(describeTransientSshStderr(sshStderrTail(stderr))).toContain("this machine");
        }
    });

    // "not the host", "not a configuration problem": and the NAS was off, or its fail2ban had this machine on its list.
    it.each([
        ["ssh: connect to host 192.168.1.9 port 22: No route to host", "the host is offline"],
        ["ssh: Could not resolve hostname nas.local: nodename nor servname provided, or not known", "a host that is off"],
        ["kex_exchange_identification: Connection closed by remote host", "the host turns this machine away for now"],
    ])("%s can be the host as well", (stderr, says) => {
        expect(describeTransientSshStderr(sshStderrTail(stderr))).toContain(says);
    });

    it("says the host is UP when it actively refused the port", () => {
        const message = describeTransientSshStderr(sshStderrTail("ssh: connect to host h port 22: Connection refused"));
        expect(message).toContain("UP");
    });

    it("refuses to pick a side when nothing answered - the whole point of the change", () => {
        const message = describeTransientSshStderr(sshStderrTail("ssh: connect to host h port 22: Connection timed out"));
        expect(message).toBe(SSH_NO_ANSWER_MESSAGE);
        // Still refuses to pick a side - an offline host and a dead local link
        // are indistinguishable from here - now in one clause instead of three.
        expect(message).toContain("the host is offline");
        expect(message).toContain("this machine cannot reach it");
    });

    it("returns null for stderr it does not recognise, and for empty stderr", () => {
        expect(matchTransientSshCause("")).toBeNull();
        expect(describeTransientSshStderr("")).toBeNull();
        expect(describeTransientSshStderr(sshStderrTail("some rsync noise nobody classified"))).toBeNull();
    });

    it("is purely explanatory: a permanent failure still classifies permanent", () => {
        // A cause match must never be read as "transient" on its own - only
        // isPermanentSshStderr decides retry, and an auth failure whose stderr
        // ALSO carries a reset line must stay permanent.
        const tail = sshStderrTail("Connection reset by peer\ndaan@h: Permission denied (publickey).");
        expect(matchTransientSshCause(tail)).toBe("dropped");
        expect(isPermanentSshStderr(tail)).toBe(true);
    });

    it("survives a 2 KiB control-character flood pushing the needle to the tail edge", () => {
        const tail = sshStderrTail(`${"\u0000".repeat(4000)}ssh: connect to host h port 22: Network is unreachable`);
        expect(tail.length).toBeLessThanOrEqual(2048);
        expect(matchTransientSshCause(tail)).toBe("no-network");
    });
});

describe("describeRemoteStderr", () => {
    // The archive host's `mkdir`/`mv`/`rm`/`ls`/`find`/`df` fail with an exit
    // code and one line of shell output. That line used to be passed through
    // verbatim, so `remote listing failed (exit 1): backupkit-remote: rejected`
    // told an operator that something was rejected and nothing more.
    it.each([
        ["backupkit-remote: rejected", "jail REFUSED this command"],
        ["bash: line 1: /usr/local/bin/backupkit-remote: No such file or directory", 'does not run on the backup server - run "sudo backupkit jail install" there'],
        ["bash: /usr/local/bin/backupkit-remote: Permission denied", "does not run on the backup server"],
        ["sh: 1: /usr/local/bin/backupkit-remote: not found", "does not run on the backup server"],
        ["zsh:1: no such file or directory: /usr/local/bin/backupkit-remote", "does not run on the backup server"],
        ["/usr/local/bin/backupkit-remote: 570: exec: rsync: not found", "does not have that program installed"],
        ["mkdir: cannot create directory '/archive/x': Permission denied", "may not touch that path"],
        ["ls: cannot access '/archive': No such file or directory", "does not exist on the backup server"],
        ["mv: cannot move '/a' to '/b': Invalid cross-device link", "an archive root must be ONE filesystem"],
        ["cp: error writing '/archive/x': No space left on device", "filesystem is FULL"],
        ["mkdir: cannot create directory '/archive': Read-only file system", "mounted read-only"],
        ["rm: cannot remove '/archive/x': Directory not empty", "is not empty"],
        ["df: /archive: Input/output error", "disk may be failing"],
        ["ls: /archive: Stale file handle", "may need remounting"],
        ["backupkit-remote: another transfer into this archive is still running", "usually within 10 minutes"],
    ])("reads %s", (tail, expected) => {
        expect(describeRemoteStderr(tail)).toContain(expected);
    });

    // `status` cuts at 300 characters, and the advice that was left could not help a target that shares its key.
    it("a refusal by the jail names the key first, and all three causes", () => {
        const said = describeRemoteStderr("backupkit-remote: rejected") as string;
        expect(said.slice(0, 260)).toContain("first line with a key only");
        for (const part of ["each push target needs its own key", 'run "sudo backupkit jail install" on the server, or copy it there again', "a symlink"]) {
            expect(said).toContain(part);
        }
    });

    it("is null when the tail says nothing recognisable", () => {
        expect(describeRemoteStderr("")).toBeNull();
        expect(describeRemoteStderr("some unrelated chatter")).toBeNull();
    });

    // Explanatory ONLY. Every needle here could miss and no run would be lost -
    // `isPermanentSshStderr` alone decides retriability, and it is deliberately
    // not consulted by this table.
    it("never changes what the retry loop does", () => {
        const tail = "mkdir: cannot create directory '/archive/x': Permission denied";
        expect(describeRemoteStderr(tail)).not.toBeNull();
        expect(isPermanentSshStderr(tail)).toBe(false);
    });
});
