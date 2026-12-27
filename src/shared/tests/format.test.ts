import { describe, expect, it } from "vitest";
import {
    describeLastSuccess,
    formatBytes,
    formatDuration,
    formatEndpoint,
    formatUtc,
    isValidBwlimit,
    firstFew,
    NO_BADGE,
    paintDim,
    paintLine,
    paintProgress,
    parseMinFree,
    parseSize,
    wantsColor,
} from "../format.js";
import { formatSnapshotName } from "../snapshot-name.js";
import type { Endpoint, ResolvedRemote } from "../types.js";

/** A fully resolved explicit remote fixture. */
function explicitRemote(overrides?: Partial<Extract<ResolvedRemote, { kind: "explicit" }>>): ResolvedRemote {
    return {
        kind: "explicit",
        restrictedShell: false,
        name: "r1",
        host: "10.0.0.11",
        user: "backup-reader",
        port: 22,
        identityFile: "/etc/backupkit/keys/id",
        passphrase: null,
        knownHostsFile: "/etc/backupkit/known_hosts",
        ...overrides,
    };
}

describe("parseSize", () => {
    it.each([
        ["500K", 500 * 1024],
        ["10M", 10 * 1024 ** 2],
        ["10G", 10 * 1024 ** 3],
        ["1.5T", 1.5 * 1024 ** 4],
        ["0K", 0],
        ["0.5M", 0.5 * 1024 ** 2],
    ] as const)("parses %s as binary bytes", (text, expected) => {
        expect(parseSize(text)).toBe(expected);
    });

    it.each([["10"], ["10GB"], ["10g"], ["K"], ["-5M"], [""], ["1..5G"], ["1,5G"], ["10 G"], ["10P"]])(
        "rejects %s",
        (text) => {
            expect(parseSize(text)).toBeNull();
        },
    );
});

describe("parseMinFree", () => {
    it.each([
        ["5%", { kind: "percent", percent: 5 }],
        ["0%", { kind: "percent", percent: 0 }],
        ["50%", { kind: "percent", percent: 50 }],
        ["2.5%", { kind: "percent", percent: 2.5 }],
        ["10G", { kind: "bytes", bytes: 10 * 1024 ** 3 }],
        ["500M", { kind: "bytes", bytes: 500 * 1024 ** 2 }],
        ["1T", { kind: "bytes", bytes: 1024 ** 4 }],
    ] as const)("parses %s", (text, expected) => {
        expect(parseMinFree(text)).toEqual(expected);
    });

    it.each([["51%"], ["100%"], ["-5%"], ["%"], ["10"], ["abc"], ["10GB"], [""], ["5 %"]])(
        "rejects %s",
        (text) => {
            expect(parseMinFree(text)).toBeNull();
        },
    );
});

describe("isValidBwlimit", () => {
    it.each([["500K"], ["10M"], ["2G"], ["1"], ["1.5"], ["1.5M"], ["0"]])("accepts %s", (text) => {
        expect(isValidBwlimit(text)).toBe(true);
    });

    it.each([["10Kbps"], ["10T"], ["K"], ["-1"], [""], ["1 M"], ["10m"], ["1,5"]])("rejects %s", (text) => {
        expect(isValidBwlimit(text)).toBe(false);
    });
});

describe("formatUtc", () => {
    it.each([
        // The canonical shape, and the one every other surface is compared to.
        ["2026-08-10T03:15:02.000Z", "2026-08-10T03:15:02Z"],
        // Sub-second precision is TRUNCATED, never rounded: .999 must not roll
        // the second forward, or a displayed time could sit ahead of the
        // snapshot name minted from the same instant.
        ["2026-08-10T03:15:02.999Z", "2026-08-10T03:15:02Z"],
        // Every field zero-padded to its full width.
        ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05Z"],
        // Boundaries: midnight, the last second of a day, a leap day, and the
        // epoch itself.
        ["2026-08-10T00:00:00Z", "2026-08-10T00:00:00Z"],
        ["2026-12-31T23:59:59Z", "2026-12-31T23:59:59Z"],
        ["2028-02-29T12:00:00Z", "2028-02-29T12:00:00Z"],
        ["1970-01-01T00:00:00Z", "1970-01-01T00:00:00Z"],
    ] as const)("formats %s as %s", (input, expected) => {
        expect(formatUtc(new Date(input))).toBe(expected);
    });

    // The whole point of the `Z`: the output is the UTC wall clock, never the
    // host's. A host at UTC+02:00 must still print 03:15:02Z for this instant.
    it("renders UTC, not the host timezone", () => {
        const instant = new Date(Date.UTC(2026, 7, 10, 3, 15, 2));
        expect(formatUtc(instant)).toBe("2026-08-10T03:15:02Z");
        // Same instant, expressed via a local-time offset - same UTC rendering.
        expect(formatUtc(new Date(instant.getTime()))).toBe("2026-08-10T03:15:02Z");
    });

    // The two formats are one format: the snapshot DIRECTORY name is this
    // string with the colons removed (`:` is illegal on exFAT/NTFS/SMB). If
    // this ever fails the display and on-disk forms have drifted apart.
    it("is the snapshot name with colons - the two forms cannot drift", () => {
        for (const iso of ["2026-08-10T03:15:02Z", "1999-12-31T23:59:59Z", "2028-02-29T00:00:00Z"]) {
            const date = new Date(iso);
            expect(formatSnapshotName(date)).toBe(formatUtc(date).replaceAll(":", ""));
        }
    });
});

describe("formatBytes", () => {
    it.each([
        [0, "0 B"],
        [812, "812 B"],
        [1023, "1023 B"],
        [1024, "1.0 KiB"],
        [10 * 1024 ** 2, "10.0 MiB"],
        [1.5 * 1024 ** 3, "1.5 GiB"],
        [2 * 1024 ** 4, "2.0 TiB"],
        [3 * 1024 ** 5, "3.0 PiB"],
    ] as const)("formats %d as %s", (bytes, expected) => {
        expect(formatBytes(bytes)).toBe(expected);
    });
});

describe("formatDuration", () => {
    it.each([
        [0, "0ms"],
        [-7_200_000, "0ms"],
        [743, "743ms"],
        [1000, "1s"],
        [41_000, "41s"],
        [125_000, "2m 5s"],
        [120_000, "2m"],
        [3_840_000, "1h 4m"],
        [3_600_000, "1h"],
        [183_600_000, "2d 3h"],
        [86_400_000, "1d"],
    ] as const)("formats %d ms as %s", (ms, expected) => {
        expect(formatDuration(ms)).toBe(expected);
    });
});

describe("formatEndpoint", () => {
    it("passes a local endpoint through as its bare path", () => {
        const endpoint: Endpoint = { kind: "local", path: "/srv/backups" };
        expect(formatEndpoint(endpoint)).toBe("/srv/backups");
    });

    it("prefixes user@host: for an explicit remote", () => {
        const endpoint: Endpoint = { kind: "remote", remote: explicitRemote(), path: "/var/www" };
        expect(formatEndpoint(endpoint)).toBe("backup-reader@10.0.0.11:/var/www");
    });

    it("brackets an IPv6 host", () => {
        const endpoint: Endpoint = { kind: "remote", remote: explicitRemote({ host: "fe80::1" }), path: "/var/www" };
        expect(formatEndpoint(endpoint)).toBe("backup-reader@[fe80::1]:/var/www");
    });

    it("ignores the port - ports travel in the ssh tokens", () => {
        const endpoint: Endpoint = { kind: "remote", remote: explicitRemote({ port: 2222 }), path: "/var/www" };
        expect(formatEndpoint(endpoint)).not.toContain("2222");
    });

    it("formats an alias remote as alias:path - no user@, no brackets", () => {
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "r1", alias: "myserver" };
        const endpoint: Endpoint = { kind: "remote", remote, path: "/var/www" };
        expect(formatEndpoint(endpoint)).toBe("myserver:/var/www");
        expect(formatEndpoint(endpoint)).not.toContain("@");
        expect(formatEndpoint(endpoint)).not.toContain("[");
    });
});

describe("wantsColor", () => {
    it("is true only for a TTY with NO_COLOR unset or empty", () => {
        expect(wantsColor({ isTTY: true }, {})).toBe(true);
        expect(wantsColor({ isTTY: true }, { NO_COLOR: "" })).toBe(true);
    });

    it("is false for a pipe, a file, or a stream that does not say", () => {
        expect(wantsColor({ isTTY: false }, {})).toBe(false);
        expect(wantsColor({}, {})).toBe(false);
    });

    it("is false for a terminal that knows no colours", () => {
        expect(wantsColor({ isTTY: true }, { TERM: "dumb" })).toBe(false);
        expect(wantsColor({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true);
    });

    it("honours a non-empty NO_COLOR even on a TTY", () => {
        expect(wantsColor({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    });
});

describe("paintLine", () => {
    /** The blocks as they are printed, all as wide. */
    const [OK, WARNING, FAILED, ERROR] = ["   OK    ", " WARNING ", " FAILED  ", "  ERROR  "];
    /** The expected sentence: `*words*` in bold and in the colour of the block, `{command}` in cyan and `<details>` in grey. */
    const styled = (text: string, sgr: number) =>
        text.replace(/\*([^*]+)\*/g, `\x1b[1;${sgr}m$1\x1b[0m`).replace(/\{([^}]+)\}/g, "\x1b[36m$1\x1b[0m").replace(/<([^>]+)>/g, "\x1b[2m$1\x1b[0m");

    it.each([
        // A target leads, or what comes before the first comma, colon or dash. The details of a success are grey.
        ["Success: 2 targets backed up.", OK, 32, "*2 targets backed up.*"],
        ["Success: both targets are backed up - next backup in 1h", OK, 32, "*both targets are backed up*< - next backup in 1h>"],
        ["web1@srv: Success: backup finished in 3s, 2 files copied - saved as snapshot x - y", OK, 32, "*web1@srv: *backup finished in 3s, 2 files copied< - saved as snapshot x - y>"],
        ["web1: Success: installed - see `backupkit logs`", OK, 32, "*web1: *installed - see {`backupkit logs`}"],
        ["Check passed - ready", OK, 32, "*Check passed*< - ready>"],
        ["Restored snapshot x of web", OK, 32, "*Restored snapshot x of web*"],
        ["Warning: jail drift", WARNING, 33, "*jail drift*"],
        ["web1: Warning: backup finished, but it is NOT complete", WARNING, 33, "*web1: *backup finished, but it is *NOT complete*"],
        // There is no backup, and it is tried again by itself.
        ["web1: Warning: NOT backed up, disk full", FAILED, 33, "*web1: **NOT backed up*, disk full"],
        ["web1: Warning: not backed up this time - last successful backup was 1d 2h ago (2026)", FAILED, 33, "*web1: *not backed up this time - *last successful backup was 1d 2h ago* (2026)"],
        ["web1: Warning: backup FAILED on a temporary problem", FAILED, 33, "*web1: *backup *FAILED* on a temporary problem"],
        ["Warning: 1 of 2 targets NOT backed up: db", FAILED, 33, "*1 of 2 targets NOT backed up*: db"],
        ["Warning: 1 of 1 target NOT backed up: db", FAILED, 33, "*1 of 1 target NOT backed up*: db"],
        // There is no backup, and somebody has to act.
        ["web1: Error: cannot read the source", FAILED, 31, "*web1: *cannot read the source"],
        ["web1@srv: FAILED - key refused. Fix: ssh-add k", FAILED, 31, "*web1@srv: *key refused. {Fix:} ssh-add k"],
        ["FAILED - 1 of 2 targets", FAILED, 31, "*1 of 2 targets*"],
        ["web1: FAILED", FAILED, 31, "*web1: **FAILED*"],
        ["web1: NOT BACKED UP - there is NO successful backup on record", FAILED, 31, "*web1: **NOT BACKED UP* - there is *NO successful backup* on record"],
        ["Check FAILED - 2 problems above", FAILED, 31, "*Check FAILED* - 2 problems above"],
        // `Error: ` in front is no target of that name.
        ["Error: NOT BACKED UP: db (never backed up), x (last backup 2d ago) - 2 of 4 targets", FAILED, 31, "*NOT BACKED UP*: db (*never backed up*), x (*last backup 2d ago*) - 2 of 4 targets"],
        ["Error: config not found", ERROR, 31, "*config not found*"],
        // Which targets to look at, and what to run. Not every other thing that is quoted.
        ["Warning: both targets are backed up, next backup in 1h - but look at db: see `backupkit status`", WARNING, 33, "*both targets are backed up*, next backup in 1h - but look at *db*: see {`backupkit status`}"],
        ["Warning: all 3 targets are backed up, but look at web, db", WARNING, 33, "*all 3 targets are backed up*, but look at *web, db*"],
        ["web: Error: disk full, `minFree` keeps 2 GiB. Prefix: /x", FAILED, 31, "*web: *disk full, `minFree` keeps 2 GiB. Prefix: /x"],
        // The table of `status`, whose next column keeps its place, and whose empty columns are no details.
        ["OK        web  -  4h ago", OK, 32, "*web*  -  4h ago"],
        ["WARNING   web  4h ago", WARNING, 33, "*web*  4h ago"],
        ["FAILED    web  never", FAILED, 31, "*web*  never"],
    ])("puts the outcome in a block in front, and colours what leads and what matters behind it: %s", (line, word, sgr, text) => {
        expect(paintLine(line)).toBe(`\x1b[1;7;${sgr}m${word}\x1b[0m ${styled(text, sgr)}`);
        expect(`${word} `).toHaveLength(NO_BADGE.length);
    });

    // A label further into the sentence is quoted text - often a remote peer's -
    // and must never be able to turn a failure green or a success red.
    it.each(["", "web1: backing up /srv", "web1: ran - Error: x", "an Error: mid-sentence", "web1: FAILEDX", "a b: FAILED", "x: said Success: ok", "STATE     TARGET", "-         web  -", "OK web"])(
        "leaves a line with no label where labels go untouched: %s",
        (line) => {
            expect(paintLine(line)).toBe(line);
        },
    );
});

describe("firstFew", () => {
    it.each([
        [[], ""],
        [["a"], "a"],
        [["a", "b", "c", "d", "e"], "a, b, c, d, e"],
        [["a", "b", "c", "d", "e", "f"], "a, b, c, d, e and 1 more"],
        [["a", "b", "c", "d", "e", "f", "g"], "a, b, c, d, e and 2 more"],
    ])("%j", (names, text) => {
        expect(firstFew(names)).toBe(text);
    });
});

describe("paintProgress", () => {
    it.each([
        ["web1: backing up /srv: all", "web1: \x1b[2mbacking up /srv: all\x1b[0m"],
        ["backing up /srv", "\x1b[2mbacking up /srv\x1b[0m"],
    ])("is grey behind its target, below the sentences next to the blocks: %s", (line, text) => {
        expect(paintProgress(line)).toBe(NO_BADGE + text);
    });
});

describe("paintDim", () => {
    it("dims and resets", () => {
        expect(paintDim("t")).toBe("\x1b[2mt\x1b[0m");
    });
});

describe("describeLastSuccess", () => {
    const now = new Date("2026-12-24T09:00:00Z");

    it.each([
        ["2026-11-27T00:00:00Z", "last successful backup was 27d 9h ago (2026-11-27T00:00:00Z)"],
        ["2026-12-24T08:59:59.500Z", "last successful backup was just now (2026-12-24T08:59:59Z)"],
        // An ordinary clock correction must not print a negative age...
        ["2026-12-24T09:05:00Z", "last successful backup was just now (2026-12-24T09:05:00Z)"],
        // ...and a clock that was wrong must not pass for a fresh backup.
        [
            "2026-12-24T09:05:01Z",
            "last successful backup is dated in the FUTURE (2026-12-24T09:05:01Z), so this host's clock is or was wrong",
        ],
    ])("states the age and the instant: %s", (at, expected) => {
        expect(describeLastSuccess(new Date(at), now)).toBe(expected);
    });

    it("says so when there has never been one", () => {
        expect(describeLastSuccess(null, now)).toBe("there is NO successful backup on record");
    });
});
