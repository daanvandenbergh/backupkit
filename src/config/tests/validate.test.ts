import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../shared/errors.js";
import { parseJsonc } from "../internal/jsonc.js";
import { validateConfig, type ValidatedConfig } from "../internal/validate.js";

/** A minimal valid explicit remote object. */
const REMOTE = { host: "10.0.0.11", user: "backup-reader", identityFile: "/etc/backupkit/keys/id" };

/** A minimal valid pull target referencing remote "r1". */
const TARGET = { mode: "snapshot", direction: "pull", remote: "r1", source: "/var/www", destination: "/srv/backups" };

/** Serialize a plain object as JSON (a strict subset of JSONC) and validate it. */
function validate(config: unknown): ValidatedConfig {
    return validateConfig(parseJsonc(JSON.stringify(config, null, 2), "test.jsonc"), "/home/dan");
}

/** Build a config from the minimal base with deep-ish overrides applied per section. */
function base(overrides?: {
    remotes?: Record<string, unknown>;
    targets?: Record<string, unknown>;
    top?: Record<string, unknown>;
}): unknown {
    return {
        remotes: overrides?.remotes ?? { r1: REMOTE },
        targets: overrides?.targets ?? { t1: TARGET },
        ...overrides?.top,
    };
}

/** Assert validation fails with a ConfigError containing every fragment. */
function expectFail(config: unknown, ...fragments: string[]): ConfigError {
    try {
        validate(config);
    } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        for (const fragment of fragments) {
            expect((error as ConfigError).message).toContain(fragment);
        }
        return error as ConfigError;
    }
    expect.unreachable("expected a validation failure");
}

describe("minimal valid config", () => {
    it("passes and preserves document order", () => {
        const result = validate(base());
        expect(result.remotes.map((entry) => entry.name)).toEqual(["r1"]);
        expect(result.targets.map((entry) => entry.name)).toEqual(["t1"]);
        expect(result.warnings).toEqual([]);
    });

    it("keeps integer-like target names in document order", () => {
        // Raw text: a JS object literal would already reorder integer-like keys.
        const target = (destination: string) =>
            `{ "mode": "snapshot", "direction": "pull", "remote": "r1", "source": "/var/www", "destination": "${destination}" }`;
        const text = `{
            "remotes": { "r1": ${JSON.stringify(REMOTE)} },
            "targets": { "2024": ${target("/srv/a")}, "zeta": ${target("/srv/b")}, "10": ${target("/srv/c")} }
        }`;
        const result = validateConfig(parseJsonc(text, "test.jsonc"), "/home/dan");
        expect(result.targets.map((entry) => entry.name)).toEqual(["2024", "zeta", "10"]);
    });
});

describe("root level", () => {
    it("rejects a non-object root", () => {
        expect(() => validateConfig(parseJsonc("[1]", "test.jsonc"), "/home/dan")).toThrow("expected an object");
    });

    it("rejects an unknown root key", () => {
        expectFail(base({ top: { verbose: true } }), 'unknown key "verbose"', "verbose");
    });

    // `unknown key "mode "`, of a line that was copied from a web page.
    it("names the character in a key that nobody sees", () => {
        expectFail(base({ top: { "logging\u00a0": {} } }), 'unknown key "logging\u00a0" - it has U+00A0, an invisible character, in it: delete that');
    });

    it.each([
        ["a path", { source: "/srv/\u200bweb" }, 'targets.t1.source: "/srv/\u200bweb" has U+200B, an invisible character, in it'],
        ["a pattern", { exclude: ["\u00a0*.log"] }, 'targets.t1.exclude: "\u00a0*.log" has U+00A0, an invisible character, in it'],
        ["the second place of a pattern", { exclude: ["a\u00a0b"] }, 'targets.t1.exclude: "a\u00a0b" has U+00A0, an invisible character, in it'],
        ["a pattern with a sign", { exclude: ["- a\ufeffb"] }, 'targets.t1.exclude: "- a\ufeffb" has U+FEFF, an invisible character, in it'],
    ])("warns about one in %s", (_name, over, says) => {
        expect(validate(base({ targets: { t1: { ...TARGET, ...over } } })).warnings).toEqual([`${says} - delete that, unless the name on the disk has it too`]);
    });

    // A path that is copied out of a window of macOS can have one for the direction of the text around it.
    it.each(["00ad", "061c", "200e", "200f", "202a", "202e", "2060", "2066", "2069"])("knows U+%s", (code) => {
        const ch = String.fromCharCode(Number.parseInt(code, 16));
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, source: `/srv/web${ch}` } } }));
        expect(warnings).toEqual([expect.stringContaining(`has U+${code.toUpperCase()}, an invisible character, in it - delete that`)]);
    });

    // `invalid name "web"`, of a name that looks like any other.
    it.each(["targets", "remotes"])("names one in a name of %s", (what) => {
        const key = "web\u200b";
        const raw = what === "targets" ? { targets: { [key]: TARGET } } : { remotes: { [key]: REMOTE }, targets: { t1: { ...TARGET, remote: key } } };
        expectFail(base(raw), "be at most 64 characters - it has U+200B, an invisible character, in it: delete that");
    });

    // `expected one of "snapshot", "mirror"`, of a value that said "snapshot".
    it("names one in a value that is refused for it, and in no other", () => {
        expectFail(base({ targets: { t1: { ...TARGET, mode: "snapshot\u200b" } } }), 'expected one of "snapshot", "mirror" - its value has U+200B, an invisible character, in it: delete that');
        expectFail(base({ targets: { t1: { ...TARGET, minFree: "5\u00a0%" } } }), "its value has U+00A0, an invisible character, in it: delete that");
        // The key is wrong and has none: "unknown key "sourc" - it has U+2068".
        expectFail(base({ targets: { t1: { ...TARGET, sourc: "\u2068/srv" } } }), 'unknown key "sourc" - its value has U+2068, an invisible character, in it: delete that');
        // And here it is the key that has one, which looks like the one field that is allowed.
        expectFail(base({ remotes: { hetz: { alias: "hetz", "restrictedShell\u200b": true } } }), "use an explicit remote for per-field control - this field has U+200B, an invisible character, in it: delete that");
        let message = "";
        try {
            validate(base({ targets: { t1: { ...TARGET, mode: "snapshots" } } }));
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toMatch(/expected one of "snapshot", "mirror"$/);
    });

    // Two patterns gave a warning, and one alone excluded nothing without a word.
    it("warns about one behind the sign of the only pattern", () => {
        expect(validate(base({ targets: { t1: { ...TARGET, exclude: ["-\u00a0*.log"] } } })).warnings).toEqual([
            expect.stringContaining('has U+00A0, an invisible character, and no space after the "-", so it only excludes what is called that - write "- *.log"'),
        ]);
        expect(validate(base({ targets: { t1: { ...TARGET, exclude: ["-x"] } } })).warnings).toEqual([]);
    });

    // The ones that backupkit puts in front were cancelled as well: accented names on an HFS+ disk were "NOT in this backup".
    it.each([[["a", "!", "b"], ["b"]], [["!", "b", "c"], ["b", "c"]], [["a", "!", "b", "!", "c"], ["c"]], [["a", "- !", "!b"], ["a", "- !", "!b"]]])("a lone ! and what is before it go no further: %j", (exclude, left) => {
        expect(validate(base({ targets: { t1: { ...TARGET, exclude } } })).targets[0].target.exclude).toEqual(left);
    });

    it("not about a character that belongs in a name, nor twice", () => {
        const exclude = ["\u65e5\u672c\u3000\u8a9e","\u{1f468}\u200d\u{1f469}/", "\u0645\u06cc\u200c\u062e", "Screenshot 10.00.00\u202fPM.png"];
        expect(validate(base({ targets: { t1: { ...TARGET, exclude } } })).warnings).toEqual([]);
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, exclude: ["*.log", "+\u00a0keep.log"] } } }));
        expect(warnings).toEqual([expect.stringContaining("no space after the")]);
    });

    it.each([["remotes"], ["targets"]])("requires %s", (key) => {
        const config = base() as Record<string, unknown>;
        delete (config as Record<string, unknown>)[key];
        expectFail(config, `${key}: required field missing`);
    });

    it("rejects an empty remotes record", () => {
        expectFail(base({ remotes: {} }), "remotes: at least one remote is required");
    });

    it("rejects an empty targets record", () => {
        expectFail(base({ targets: {} }), "targets: at least one target is required");
    });

    it.each([
        ["an empty name", ""],
        ["a newline in name", "a\nb"],
    ] as const)("rejects %s", (_label, name) => {
        expectFail(base({ top: { name } }), "name: must be a non-empty single-line string");
    });

    it("accepts a plain instance name", () => {
        expect(validate(base({ top: { name: "prod backups" } })).name).toBe("prod backups");
    });
});

describe("record-key charset", () => {
    it.each([["Web"], ["-x"], [".x"], ["_x"], ["a b"], ["a/b"], ["a".repeat(65)]])(
        "rejects remote key %s",
        (key) => {
            expectFail(base({ remotes: { [key]: REMOTE }, targets: { t1: { ...TARGET, remote: key } } }), "invalid name");
        },
    );

    it.each([["Web"], ["a b"], ["a".repeat(65)]])("rejects target key %s", (key) => {
        expectFail(base({ targets: { [key]: TARGET } }), "invalid name");
    });

    it.each([["@x"]])("rejects a key starting with @: %s", (key) => {
        expectFail(base({ targets: { [key]: TARGET } }), "invalid name");
    });

    it.each([["web1"], ["2024"], ["a.b-c_d"], ["mail@srv1"], ["a".repeat(64)]])("accepts key %s", (key) => {
        expect(() => validate(base({ targets: { [key]: TARGET } }))).not.toThrow();
    });
});

describe("explicit remotes", () => {
    it.each([["host"], ["user"], ["identityFile"]])("names a missing required field: %s", (field) => {
        const remote: Record<string, unknown> = { ...REMOTE };
        delete remote[field];
        expectFail(base({ remotes: { r1: remote } }), `remotes.r1.${field}: required field missing`);
    });

    it("rejects an unknown remote key", () => {
        expectFail(base({ remotes: { r1: { ...REMOTE, hostname: "x" } } }), 'unknown key "hostname"');
    });

    it.each([
        ["a host with whitespace", "bad host"],
        ["a host with @", "user@host"],
        ["a quoted host", 'h"x'],
        ["an empty host", ""],
    ] as const)("rejects %s", (_label, host) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, host } } }), "remotes.r1.host", "invalid host");
    });

    // `host` mirrors ALIAS_REGEX, which excludes ':', '/', and a leading '-'
    // because they "confuse host:path splitting, option parsing, or quoting" -
    // and host has the same three problems. formatEndpoint emits
    // `user@host:path`, and rsync reads an argument whose first '/' precedes the
    // first ':' as a LOCAL path, so "10.0.0.5/x" silently turned a push target's
    // destination into a local relative directory. A leading '-' is an ssh
    // option, a NUL makes spawn throw a raw ERR_INVALID_ARG_VALUE instead of a
    // config error, and an ESC reaches the operator's terminal through
    // SshError messages.
    it.each([
        ["a host that is an ssh option", "-oProxyCommand=x"],
        ["a leading dash", "-h"],
        ["a slash", "10.0.0.5/x"],
        ["a trailing path", "host/../x"],
        ["a NUL", "\u0000evil"],
        ["an escape sequence", "h\u001b[2Jost"],
        ["a DEL character", "host\u007f"],
        ["a colon in a hostname", "host:2222"],
        ["a colon in a hostname that could be hexadecimal", "dead:22"],
        ["a bracketed IPv6 literal (formatEndpoint adds the brackets)", "[::1]"],
        ["a 254-character host", `${"a".repeat(250)}.com`],
    ] as const)("rejects %s", (_label, host) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, host } } }), "remotes.r1.host", "invalid host");
    });

    it.each([["fe80::1"], ["::1"], ["fe80::1%eth0"], ["backup.example.com"], ["_svc-1"], ["10.0.0.11"], ["Host."]])(
        "accepts host %s",
        (host) => {
            expect(() => validate(base({ remotes: { r1: { ...REMOTE, host } } }))).not.toThrow();
        },
    );

    it.each([["1user"], ["-user"], ["us er"], ["a".repeat(33)]])("rejects user %s", (user) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, user } } }), "remotes.r1.user", "invalid ssh user");
    });

    it.each([["backup-reader"], ["_svc"], ["Root"], ["a".repeat(32)]])("accepts user %s", (user) => {
        expect(() => validate(base({ remotes: { r1: { ...REMOTE, user } } }))).not.toThrow();
    });

    it.each([[0], [65536], [22.5], ["22"]])("rejects port %s", (port) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, port } } }), "remotes.r1.port");
    });

    it.each([[1], [22], [65535]])("accepts port %d", (port) => {
        expect(() => validate(base({ remotes: { r1: { ...REMOTE, port } } }))).not.toThrow();
    });

    it.each([
        ["a relative path", "keys/id", "must be an absolute path"],
        ["whitespace in the path", "/etc/backup kit/id", "whitespace or quote"],
        ["a quote in the path", "/etc/backupkit/'id'", "whitespace or quote"],
    ] as const)("rejects identityFile with %s", (_label, identityFile, fragment) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, identityFile } } }), "remotes.r1.identityFile", fragment);
    });

    it.each([
        ["a raw passphrase", "hunter2"],
        ["an env form", "env:BACKUP_PASS"],
        ["a relative file form", "file:relative/path"],
        ["a bare file:", "file:"],
    ] as const)("rejects %s", (_label, passphrase) => {
        expectFail(
            base({ remotes: { r1: { ...REMOTE, passphrase } } }),
            "remotes.r1.passphrase",
            'passphrase must be "file:/path" or "prompt" - never the passphrase itself',
        );
    });

    it.each([["file:/etc/backupkit/keys/pass"], ["prompt"]])("accepts passphrase %s", (passphrase) => {
        expect(() => validate(base({ remotes: { r1: { ...REMOTE, passphrase } } }))).not.toThrow();
    });

    // defaults.ts publishes the part after "file:" as an absolute passphrase-file
    // path, so it must get the same treatment identityFile gets. The prefix test
    // alone (/^file:\/.+/, unanchored, and `.` never matches \n) accepted ".."
    // escapes, duplicate slashes, spaces, quotes, and embedded newlines - a
    // ResolvedConfig path outside the one normal form.
    it.each([
        ["a .. escape", "file:/etc/keys/../../home/attacker/pass", '"." or ".." component'],
        ["a . component", "file:/etc/./keys/pass", '"." or ".." component'],
        ["whitespace", "file:/etc/my keys/pass", "whitespace or quote"],
        ["a quote", "file:/etc/'keys'/pass", "whitespace or quote"],
        ["an embedded newline", "file:/etc/keys/pass\nExecStartPre=/bin/sh", "NUL or newline"],
    ] as const)("rejects a file: passphrase with %s", (_label, passphrase, fragment) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, passphrase } } }), "remotes.r1.passphrase", fragment);
    });

    // The docs say that it works, and it was "never the passphrase itself".
    it("a file: passphrase may be in the home of this user, and of no other", () => {
        const { remote } = validate(base({ remotes: { r1: { ...REMOTE, passphrase: "file:~/keys/pass" } } })).remotes[0];
        expect("passphrase" in remote && remote.passphrase).toBe("file:/home/dan/keys/pass");
        expectFail(base({ remotes: { r1: { ...REMOTE, passphrase: "file:~eve/pass" } } }), "remotes.r1.passphrase", '"~user" is not supported');
    });

    it("normalizes duplicate slashes in a file: passphrase path", () => {
        const result = validate(base({ remotes: { r1: { ...REMOTE, passphrase: "file://etc//keys//pass" } } }));
        const remote = result.remotes[0].remote;
        expect("passphrase" in remote && remote.passphrase).toBe("file:/etc/keys/pass");
    });

    // ssh looked for a file of another name, and `check` said that the server
    // had refused the key.
    it.each([
        ["identityFile", "/keys/50%h"],
        ["identityFile", "/keys/${USER}/id"],
        ["knownHostsFile", "/keys/%%/known_hosts"],
        ["knownHostsFile", "/keys/${HOME}/kh"],
    ])("rejects a %s in which ssh would replace something: %s", (field, value) => {
        expectFail(base({ remotes: { r1: { ...REMOTE, [field]: value } } }), `remotes.r1.${field}`, 'may not contain "%" or "${"');
    });

    it("leaves a lone $ alone, which ssh does not replace", () => {
        expect(() => validate(base({ remotes: { r1: { ...REMOTE, identityFile: "/keys/$USER" } } }))).not.toThrow();
    });

    it("rejects a knownHostsFile with whitespace", () => {
        expectFail(
            base({ remotes: { r1: { ...REMOTE, knownHostsFile: "/e t c/kh" } } }),
            "remotes.r1.knownHostsFile",
        );
    });

    // The explicit branch used to accept `restrictedShell` into the allow-list
    // and then never read it, so it resolved to false and every remote command
    // went out quoted - the exact failure the flag exists to avoid, silently.
    it("carries restrictedShell through on an explicit remote", () => {
        const result = validate(base({ remotes: { r1: { ...REMOTE, restrictedShell: true } } }));
        const remote = result.remotes[0].remote;
        expect("restrictedShell" in remote && remote.restrictedShell).toBe(true);
    });

    it("rejects a non-boolean restrictedShell on an explicit remote", () => {
        expectFail(
            base({ remotes: { r1: { ...REMOTE, restrictedShell: "yes" } } }),
            "remotes.r1.restrictedShell",
        );
    });
});

describe("alias remotes (alias XOR explicit)", () => {
    it("accepts a lone alias", () => {
        const result = validate(
            base({
                remotes: { r1: REMOTE, myserver: { alias: "myserver" } },
                targets: { t1: TARGET, t2: { ...TARGET, remote: "myserver", destination: "/srv/other" } },
            }),
        );
        expect(result.remotes[1].remote).toEqual({ alias: "myserver" });
    });

    it.each([
        ["host", "10.0.0.1"],
        ["user", "u"],
        ["identityFile", "/k/id"],
        ["port", 22],
        ["passphrase", "prompt"],
        ["knownHostsFile", "/k/kh"],
        ["unknownField", "x"],
    ] as const)("rejects alias + sibling %s with the targeted message", (key, value) => {
        expectFail(
            base({
                remotes: { m: { alias: "m", [key]: value } },
                targets: { t1: { ...TARGET, remote: "m" } },
            }),
            `remotes.m.${key}`,
            "alias remotes take no other fields - host, user, key, and port come from ssh_config; use an explicit remote for per-field control",
        );
    });

    // The one legal companion: it describes the remote's SHELL (a Storage Box
    // parses no quoting), which ssh_config has no way to express.
    it("accepts alias + restrictedShell", () => {
        const result = validate(
            base({
                remotes: { m: { alias: "m", restrictedShell: true } },
                targets: { t1: { ...TARGET, remote: "m" } },
            }),
        );
        expect(result.remotes[0].remote).toEqual({ alias: "m", restrictedShell: true });
    });

    it("rejects a non-boolean restrictedShell", () => {
        expectFail(
            base({
                remotes: { m: { alias: "m", restrictedShell: "yes" } },
                targets: { t1: { ...TARGET, remote: "m" } },
            }),
            "remotes.m.restrictedShell",
            "expected a boolean",
        );
    });

    it.each([
        ["whitespace", "my server"],
        ["a colon", "my:server"],
        ["an at sign", "my@server"],
        ["a slash", "my/server"],
        ["a quote", 'my"server'],
        ["a leading dash", "-myserver"],
        ["an empty string", ""],
        ["65 characters", "a".repeat(65)],
    ] as const)("rejects an alias containing %s", (_label, alias) => {
        expectFail(
            base({ remotes: { m: { alias } }, targets: { t1: { ...TARGET, remote: "m" } } }),
            "remotes.m.alias",
            "invalid alias",
        );
    });

    it.each([["myserver"], ["My_Server.01"], ["_x"], ["a".repeat(64)]])("accepts alias %s", (alias) => {
        expect(() =>
            validate(base({ remotes: { m: { alias } }, targets: { t1: { ...TARGET, remote: "m" } } })),
        ).not.toThrow();
    });

    it("accepts mixed alias and explicit remotes in one config", () => {
        const result = validate(
            base({
                remotes: { r1: REMOTE, m: { alias: "myserver" } },
                targets: {
                    t1: TARGET,
                    t2: { ...TARGET, remote: "m", destination: "/srv/other" },
                },
            }),
        );
        expect(result.remotes).toHaveLength(2);
    });
});

describe("targets", () => {
    it.each([["mode"], ["direction"], ["remote"], ["source"], ["destination"]])(
        "names a missing required field: %s",
        (field) => {
            const target: Record<string, unknown> = { ...TARGET };
            delete target[field];
            expectFail(base({ targets: { t1: target } }), `targets.t1.${field}: required field missing`);
        },
    );

    it("rejects an unknown target key", () => {
        expectFail(base({ targets: { t1: { ...TARGET, bwlimit: "10M" } } }), 'unknown key "bwlimit"');
    });

    it("rejects a bad direction", () => {
        expectFail(base({ targets: { t1: { ...TARGET, direction: "sideways" } } }), 'expected one of "pull", "push"');
    });

    it("rejects a bad mode", () => {
        expectFail(base({ targets: { t1: { ...TARGET, mode: "copy" } } }), 'expected one of "snapshot", "mirror"');
    });

    it("accepts a mirror target", () => {
        const parsed = validate(base({ targets: { t1: { ...TARGET, mode: "mirror" } } }));
        expect(parsed.targets[0].target.mode).toBe("mirror");
    });

    // Rejected rather than ignored: a mirror keeps one live copy and no
    // history, so both keys describe behaviour it will never have - and a
    // silently dropped retention block reads as "my versions are kept".
    it("rejects retention on a mirror target", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, mode: "mirror", retention: { keepLast: 5 } } } }),
            "targets.t1.retention",
            'only valid on a "snapshot" target',
        );
    });

    it("rejects retention: false on a mirror target too", () => {
        expectFail(base({ targets: { t1: { ...TARGET, mode: "mirror", retention: false } } }), "targets.t1.retention");
    });

    it("rejects minFree on a mirror target", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, mode: "mirror", minFree: "5%" } } }),
            "targets.t1.minFree",
            'only valid on a "snapshot" target',
        );
    });

    // The jail pins every rsync destination to <root>/<snap>.partial, which is
    // what confines the --delete it also permits. A mirror writes the root
    // itself, so a jailed push mirror would be rejected by the archive host on
    // every single transfer - a mystery failure unless it is refused here.
    it("rejects a jailed push mirror (the jail's default) with a fix for each way out", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, mode: "mirror", direction: "push" } } }),
            "targets.t1.jail",
            'a "mirror" push cannot be jailed',
            '"jail": false',
        );
    });

    it("rejects an explicitly jailed push mirror too", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, mode: "mirror", direction: "push", jail: true } } }),
            "targets.t1.jail",
        );
    });

    it("accepts a push mirror that writes down jail: false", () => {
        const parsed = validate(
            base({ targets: { t1: { ...TARGET, mode: "mirror", direction: "push", jail: false } } }),
        );
        expect(parsed.targets[0].target.jail).toBe(false);
    });

    it("a PULL mirror needs no such declaration - there is no jail on that side", () => {
        expect(() => validate(base({ targets: { t1: { ...TARGET, mode: "mirror" } } }))).not.toThrow();
    });

    it("keeps every other knob available on a mirror", () => {
        const parsed = validate(
            base({
                targets: {
                    t1: {
                        ...TARGET,
                        mode: "mirror",
                        exclude: ["*.tmp"],
                        schedule: { interval: "hour" },
                        retry: { attempts: 3 },
                        rsync: { bwlimit: "10M", verify: true },
                        enabled: false,
                    },
                },
            }),
        );
        expect(parsed.targets[0].target.rsync).toEqual({ bwlimit: "10M", verify: true });
        expect(parsed.targets[0].target.retry).toEqual({ attempts: 3 });
    });

    it("rejects an unknown remote reference listing the configured names", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, remote: "nope" } } }),
            "targets.t1.remote",
            'unknown remote "nope"',
            "configured remotes: r1",
        );
    });

    it.each([
        ["a relative source", { source: "var/www" }, "must be an absolute path"],
        ["a newline in destination", { destination: "/srv/back\nups" }, "NUL or newline"],
    ] as const)("rejects %s", (_label, patch, fragment) => {
        expectFail(base({ targets: { t1: { ...TARGET, ...patch } } }), fragment);
    });

    it("rejects a non-array exclude", () => {
        expectFail(base({ targets: { t1: { ...TARGET, exclude: "cache/" } } }), "expected an array of strings");
    });

    it("rejects a non-string exclude element", () => {
        expectFail(base({ targets: { t1: { ...TARGET, exclude: [1] } } }), "targets.t1.exclude[0]");
    });

    it("rejects a newline in an exclude pattern", () => {
        expectFail(base({ targets: { t1: { ...TARGET, exclude: ["a\nb"] } } }), "NUL, newline or carriage return");
        expectFail(base({ targets: { t1: { ...TARGET, exclude: ["Icon\r"] } } }), "(`Icon?` is for the `Icon` file of a Mac folder)");
    });

    it("accepts hostile-but-legal exclude patterns", () => {
        const exclude = ["cache/", "*.tmp", "a b", "$(rm -rf /)", "'quoted'"];
        expect(validate(base({ targets: { t1: { ...TARGET, exclude } } })).targets[0].target.exclude).toEqual(exclude);
    });

    // Written as the whole path, which is what one copies from a terminal. The folder was backed up, and nothing said so.
    it.each([
        ["/var/www/cache", "/cache"],
        ["/var/www/cache/", "/cache/"],
        ["./cache", "/cache"],
    ])("warns that the exclude %s excludes nothing", (pattern, right) => {
        const { warnings, targets } = validate(base({ targets: { t1: { ...TARGET, exclude: [pattern] } } }));
        expect(warnings).toEqual([`targets.t1.exclude: "${pattern}" excludes nothing, because a pattern is compared with the path inside the source - write "${right}"`]);
        expect(targets[0].target.exclude).toEqual([pattern]);
    });

    // The file that was to be kept was in no backup, and nothing said so.
    it.each([
        ["+ /var/www/keep.log", 'keeps nothing, because a pattern is compared with the path inside the source - write "+ /keep.log"'],
        ["+ ./keep.log", 'keeps nothing, because a pattern is compared with the path inside the source - write "+ /keep.log"'],
        ["- /var/www/cache", 'excludes nothing, because a pattern is compared with the path inside the source - write "- /cache"'],
    ])("the same behind a sign: %s", (pattern, says) => {
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, source: "/var/www", exclude: [pattern, "*.log"] } } }));
        expect(warnings).toEqual([`targets.t1.exclude: "${pattern}" ${says}`]);
    });

    // The first of the two said to write twenty patterns that keep nothing either.
    it("says only that of an exception with the whole path", () => {
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, source: "/var/www", exclude: ["*", "+ /var/www/docs/"] } } }));
        expect(warnings).toEqual([expect.stringContaining('"+ /var/www/docs/" keeps nothing, because a pattern is compared with the path inside the source')]);
    });

    // As in a .gitignore. The file was in no backup, and `check` passed.
    it("warns that an exception with ! is none, and that a lone ! cancels the list", () => {
        const { warnings, targets } = validate(base({ targets: { t1: { ...TARGET, exclude: ["*.log", "!keep.log", "!"] } } }));
        expect(warnings).toEqual([
            'targets.t1.exclude: "!keep.log" takes nothing back from the other patterns, and only excludes what is called that - to keep "keep.log" in the backup, write "+ keep.log" at the start of the list instead (if that is the name, write "- !keep.log")',
            'targets.t1.exclude: "!" cancels every pattern before it',
        ]);
        expect(targets[0].target.exclude).toEqual([]);
    });

    // What the warning said to write kept nothing either, and it was gone: rsync never looks into a folder that is left out.
    it("says what does keep a file in a folder that is left out", () => {
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, exclude: ["uploads/", "!uploads/customers.db"] } } }));
        expect(warnings).toEqual([expect.stringContaining('write "+ uploads/", "+ uploads/customers.db", "uploads/*" right before "uploads/" instead')]);
    });

    it.each([
        [["+ uploads/customers.db", "uploads/"], '"+ uploads/customers.db" keeps nothing, because "uploads/" leaves out the folder "uploads", and nothing in it is looked at - write "+ uploads/", "+ uploads/customers.db", "uploads/*" right before "uploads/" instead'],
        [["*.log", "+ keep.log"], '"+ keep.log" keeps nothing, because "*.log" comes before it, and the first pattern that matches decides - write "+ keep.log" right before "*.log" instead'],
        // What it said to write saved the folders in there empty, and the folders of a list like that of a .gitignore too.
        [["+ Documents/*", "*"], '"+ Documents/*" keeps nothing, because "*" leaves out the folder "Documents", and nothing in it is looked at - write "+ Documents/***" right before "*" instead'],
        [["+ Documents/", "+ Documents/*", "*"], '"+ Documents/*" keeps what is directly in the folder, but "*" leaves out what is in the folders there - to keep that as well, add "+ Documents/***" right before "*"'],
        [["+ Documents/", "*/"], '"+ Documents/" keeps the folder, but "*/" leaves out the folders in it - to keep that as well, add "+ Documents/***" right before "*/"'],
        [["+ Documents", "+ .zshrc", "*"], '"+ Documents" keeps a file of that name, but a folder only without what is in it, because "*" leaves that out - to keep that as well, add "+ Documents/***" right before "*"'],
        [["*.tmp", "*", "!Documents"], '"!Documents" takes nothing back from the other patterns, and only excludes what is called that - to keep "Documents" in the backup, write "+ Documents", "+ Documents/***" right before "*" instead (if that is the name, write "- !Documents")'],
        [["*/", "+ **/*.pdf"], '"+ **/*.pdf" keeps nothing that is in a folder, because "*/" leaves out every folder, and nothing in those is looked at'],
        [["build/", "+ tools/build"], '"+ tools/build" keeps no folder, because "build/" comes before it, and the first pattern that matches decides - write "+ tools/build" right before "build/" instead'],
        [["build/", "+ tools/build/"], '"+ tools/build/" keeps nothing, because "build/" comes before it, and the first pattern that matches decides - write "+ tools/build/" right before "build/" instead'],
        [["+ uploads", "*/"], '"+ uploads" keeps a file of that name, but of a folder only the files directly in it, because "*/" leaves out the folders there - to keep that as well, add "+ uploads/***" right before "*/"'],
        // Without the space it is a name, and the folder was in no backup.
        [["+Documents/***", "*.tmp"], '"+Documents/***" has no space after the "+", so it only excludes what is called that - write "+ Documents/***" (if that is the name, write "- +Documents/***")'],
        [["*.tmp", "-cache/"], '"-cache/" has no space after the "-", so it only excludes what is called that - write "- cache/" (if that is the name, write "- -cache/")'],
        [["+ Documents/", "+ /Pictures/***", "*"], '"+ Documents/" keeps the folder, but "*" leaves out what is in it - to keep that as well, add "+ Documents/***" right before "*"'],
        // The advice kept nothing either, and with it there was no warning any more.
        ...[["[Bb]uild/", "!build/keep/"], ["build\\*", "!build/keep/"], ["build/", "!build/[Kk]eep/"]].map((list): [string[], string] => [
            list,
            `"${list[1]}" takes nothing back from the other patterns, and only excludes what is called that - an exception is written with a "+ " and goes before the pattern that leaves it out, ` +
                `and every folder above it has to be let in as well (if that is the name, write "- ${list[1]}")`,
        ]),
        // What stood here had no word about the folder, and "+ customers.db" in front of it kept nothing of what is in uploads.
        [["uploads/", "!customers.db"], '"!customers.db" takes nothing back from the other patterns, and only excludes what is called that - to keep "customers.db" in the backup, write "+ customers.db" at the start of the list instead, and for one in a folder that "uploads/" leaves out its whole path, as in "+ folder/customers.db" (if that is the name, write "- !customers.db")'],
        [["uploads/", "!keep/"], '"!keep/" takes nothing back from the other patterns, and only excludes what is called that - to keep "keep/" in the backup, write "+ keep/***" at the start of the list instead, and for one in a folder that "uploads/" leaves out its whole path, as in "+ folder/keep/" (if that is the name, write "- !keep/")'],
        [["uploads/", "!**/keep/"], '"!**/keep/" takes nothing back from the other patterns, and only excludes what is called that - to keep "**/keep/" in the backup, write "+ **/keep/***" at the start of the list instead, and for one in a folder that "uploads/" leaves out its whole path, as in "+ folder/keep/" (if that is the name, write "- !**/keep/")'],
        [["*.log", "uploads", "!keep.log"], '"!keep.log" takes nothing back from the other patterns, and only excludes what is called that - to keep "keep.log" in the backup, write "+ keep.log" right before "*.log" instead, and for one in a folder that "uploads" leaves out its whole path, as in "+ folder/keep.log" (if that is the name, write "- !keep.log")'],
        [[".*", "!settings"], '"!settings" takes nothing back from the other patterns, and only excludes what is called that - to keep "settings" in the backup, write "+ settings" at the start of the list instead, and for one in a folder that ".*" leaves out its whole path, as in "+ folder/settings" (if that is the name, write "- !settings")'],
        // Of a folder that is named by a `*`, nobody knows which ones are above it. "+ **/cache/keep/***" in front saved nothing of var/cache/keep.
        ...[["var/cache/", "!**/cache/keep/"], ["Documents/", "!*/work/plan.doc"], ["Documents/", "!*/plan.doc"], ["a/", "!/b*/c"]].map((list): [string[], string] => [
            list,
            `"${list[1]}" takes nothing back from the other patterns, and only excludes what is called that - an exception is written with a "+ " and goes before the pattern that leaves it out, and every folder above it has to be let in as well (if that is the name, write "- ${list[1]}")`,
        ]),
        // The one that is about a folder, when there is one.
        [[".DS_Store", "*.tmp", "uploads/", "!customers.db"], '"!customers.db" takes nothing back from the other patterns, and only excludes what is called that - to keep "customers.db" in the backup, write "+ customers.db" at the start of the list instead, and for one in a folder that "uploads/" leaves out its whole path, as in "+ folder/customers.db" (if that is the name, write "- !customers.db")'],
        // No path has two slashes in a row, and "+ Documents//work/***" was the advice.
        [["+ Documents//work/", "*"], '"+ Documents//work/" keeps nothing, because no path has two slashes in a row - write "+ Documents/work/"'],
        [["uploads//"], '"uploads//" excludes nothing, because no path has two slashes in a row - write "uploads/"'],
        // A space that slipped in: all of node_modules was in every backup.
        [["node_modules/ "], '"node_modules/ " ends with a space, so it is only about what is called that - write "node_modules/" (if that is the name, write "node_modules/?")'],
        [["  Archive/"], '"  Archive/" begins with a space, so it is only about what is called that - write "Archive/" (if that is the name, write "??Archive/")'],
        [["- *.log\t"], '"- *.log\t" ends with a space, so it is only about what is called that - write "- *.log" (if that is the name, write "- *.log?")'],
        // A path says where it is.
        [["uploads/", "!/customers.db"], '"!/customers.db" takes nothing back from the other patterns, and only excludes what is called that - to keep "/customers.db" in the backup, write "+ /customers.db" at the start of the list instead (if that is the name, write "- !/customers.db")'],
        [["uploads/", "!a/customers.db"], '"!a/customers.db" takes nothing back from the other patterns, and only excludes what is called that - to keep "a/customers.db" in the backup, write "+ a/customers.db" at the start of the list instead (if that is the name, write "- !a/customers.db")'],
        // Nor of one that is no folder, or that is about this name as well.
        [["*.tmp", "- *.o", "+ a/", "*.log", "!keep.log"], '"!keep.log" takes nothing back from the other patterns, and only excludes what is called that - to keep "keep.log" in the backup, write "+ keep.log" right before "*.log" instead (if that is the name, write "- !keep.log")'],
        // Another one in the list does not matter once it is known which one leaves it out.
        [["[Tt]mp", "build/", "!build/keep"], '"!build/keep" takes nothing back from the other patterns, and only excludes what is called that - to keep "build/keep" in the backup, write "+ build/", "+ build/keep", "build/*" right before "build/" instead (if that is the name, write "- !build/keep")'],
        // One at the top is in no folder that could be left out.
        [["[Bb]uild/", "!Build/"], '"!Build/" takes nothing back from the other patterns, and only excludes what is called that - to keep "Build/" in the backup, write "+ Build/***" at the start of the list instead (if that is the name, write "- !Build/")'],
        [["*", "! Documents"], '"! Documents" takes nothing back from the other patterns, and only excludes what is called that - to keep "Documents" in the backup, write "+ Documents", "+ Documents/***" right before "*" instead (if that is the name, write "- ! Documents")'],
        [["~/Library/Caches"], '"~/Library/Caches" excludes nothing, because a pattern is compared with the path inside the source - write "/Library/Caches" when the source is that home folder'],
        [["+ ~/keep", "*.log"], '"+ ~/keep" keeps nothing, because a pattern is compared with the path inside the source - write "+ /keep" when the source is that home folder'],
        [["*/", "!**/a.pdf"], '"!**/a.pdf" takes nothing back from the other patterns, and only excludes what is called that (if that is the name, write "- !**/a.pdf")'],
        // Written as advised, these kept nothing, and with the first one there was no warning any more.
        [["*", "! ~/Documents"], '"! ~/Documents" takes nothing back from the other patterns, and only excludes what is called that - to keep "/Documents" in the backup, write "+ /Documents", "+ /Documents/***" right before "*" instead when the source is that home folder (if that is the name, write "- ! ~/Documents")'],
        // A folder of any name in front: the folders were kept, and all of them empty.
        [["+ */Documents/", "*"], '"+ */Documents/" keeps nothing, because "*" leaves out the folder "*", and nothing in it is looked at - write "+ */", "+ */Documents/***", "*/*" right before "*" instead'],
        [["+ photos/*/", "*"], '"+ photos/*/" keeps nothing, because "*" leaves out the folder "photos", and nothing in it is looked at - write "+ photos/", "+ photos/*/***", "photos/*" right before "*" instead'],
        [["+ */keep", "*/"], '"+ */keep" keeps nothing, because "*/" leaves out the folder "*", and nothing in it is looked at - write "+ */", "+ */keep", "+ */keep/***", "*/*" right before "*/" instead'],
        [["+ */", "+ */Documents/", "*/*", "*"], '"+ */Documents/" keeps the folder, but "*/*" leaves out what is in it - to keep that as well, add "+ */Documents/***" right before "*/*"'],
        // The folders in it were still left out, by the first of the two.
        [["+ Documents/", "*/", "*"], '"+ Documents/" keeps the folder, but "*" leaves out what is in it - to keep that as well, add "+ Documents/***" right before "*/"'],
        [["*", "!./x"], '"!./x" takes nothing back from the other patterns, and only excludes what is called that - to keep "/x" in the backup, write "+ /x", "+ /x/***" right before "*" instead (if that is the name, write "- !./x")'],
        // A no-break space, as from a web page: the advice was the same pattern once more.
        [["+\u00a0tmp", "*.o"], '"+\u00a0tmp" has U+00A0, an invisible character, and no space after the "+", so it only excludes what is called that - write "+ tmp" (if that is the name, write "- +\u00a0tmp")'],
        [["*.o", "-\u200b tmp"], '"-\u200b tmp" has U+200B, an invisible character, and no space after the "-", so it only excludes what is called that - write "- tmp" (if that is the name, write "- -\u200b tmp")'],
        // rsync takes "+ Documents//***" for something that no path looks like.
        [["*", "!Documents//"], '"!Documents//" takes nothing back from the other patterns, and only excludes what is called that - to keep "Documents/" in the backup, write "+ Documents/***" right before "*" instead (if that is the name, write "- !Documents//")'],
        [["*", "!/"], '"!/" takes nothing back from the other patterns, and only excludes what is called that (if that is the name, write "- !/")'],
        [["*", "!~/"], '"!~/" takes nothing back from the other patterns, and only excludes what is called that (if that is the name, write "- !~/")'],
        [["*", "+  keep"], '"+  keep" has more than one space after the "+", so it is about a name that begins with a space - write "+ keep"'],
        [["-  tmp"], '"-  tmp" has more than one space after the "-", so it is about a name that begins with a space - write "- tmp"'],
        // It has to be a string of the config.
        [["*.txt", '!my "new" a\\ b.txt'], '"!my "new" a\\ b.txt" takes nothing back from the other patterns, and only excludes what is called that - to keep "my "new" a\\ b.txt" in the backup, ' +
            'write "+ my \\"new\\" a\\\\ b.txt" at the start of the list instead (if that is the name, write "- !my \\"new\\" a\\\\ b.txt")'],
    ])("warns about an exception that keeps nothing: %j", (exclude, says) => {
        expect(validate(base({ targets: { t1: { ...TARGET, exclude } } })).warnings).toEqual([`targets.t1.exclude: ${says}`]);
    });

    // Followed to the letter it had saved the whole of the folder, with the cache that was to stay out.
    it("asks for no more than the way in to a folder, when another exception is for something in there", () => {
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, exclude: ["/*", "!/web/", "/web/*", "!/web/uploads/"] } } }));
        expect(warnings).toEqual([
            expect.stringContaining('to keep "/web/" in the backup, write "+ /web/" right before "/*" instead'),
            expect.stringContaining('to keep "/web/uploads/" in the backup, write "+ /web/", "+ /web/uploads/", "/web/*" right before "/*" instead'),
        ]);
    });

    // The docs say that an exception goes first.
    it("warns about ! in front of the others too", () => {
        const { warnings } = validate(base({ targets: { t1: { ...TARGET, exclude: ["!keep.log", "*.log"] } } }));
        expect(warnings).toEqual([expect.stringContaining('"!keep.log" takes nothing back from the other patterns')]);
    });

    it.each([[["!Archive"]], [["+Archive"]], [["- !Archive", "*.log"]], [["- +Archive", "*.log"]], [["+", "*.log"]], [["!", "*.log"]], [["+ keep.log", "*.log"]], [["*.log", "a!b"]], [["+ up/", "+ up/a", "up/*"]], [["+ */", "+ *.js", "*"]], [["+ */", "+ */Documents/", "+ alice/Documents/work/***", "*/*"]], [["+ photos/", "+ photos/*/", "photos/*"]], [["+ */", "+ */keep/***", "*/*"]]])("does not warn about %j", (exclude) => {
        expect(validate(base({ targets: { t1: { ...TARGET, exclude } } })).warnings).toEqual([]);
    });

    // "likely a backupkit bug", on every run.
    it.each(["- ", "+ "])("refuses the exclude %j, which has no pattern", (pattern) => {
        expectFail(base({ targets: { t1: { ...TARGET, exclude: ["a", pattern] } } }), "targets.t1.exclude[1]", "has no pattern behind it");
    });

    it.each([
        { source: "/var/www", exclude: ["/cache", "cache/", "/var/wwwroot", ".cache", "./", "**/www/cache"] },
        { source: "/", exclude: ["/var/cache", "/proc"] },
    ])("does not warn about a pattern that can match, in $source", ({ source, exclude }) => {
        expect(validate(base({ targets: { t1: { ...TARGET, source, exclude } } })).warnings).toEqual([]);
    });

    it("rejects a non-boolean enabled", () => {
        expectFail(base({ targets: { t1: { ...TARGET, enabled: "yes" } } }), "expected a boolean");
    });

    it.each([[true], [false]])("accepts jail: %s on a push target", (jail) => {
        const parsed = validate(base({ targets: { t1: { ...TARGET, direction: "push", jail } } }));
        expect(parsed.targets[0].target.jail).toBe(jail);
    });

    it("rejects jail on a pull target", () => {
        expectFail(base({ targets: { t1: { ...TARGET, jail: false } } }), "only valid on a push target");
    });

    it("rejects a non-boolean jail", () => {
        expectFail(base({ targets: { t1: { ...TARGET, direction: "push", jail: "no" } } }), "expected a boolean");
    });
});

describe("schedule matrix", () => {
    it.each([
        [{ interval: "minute" }],
        [{ interval: "minute", intervalCount: 5 }],
        [{ interval: "hour", intervalCount: 6 }],
        [{ interval: "day" }],
        [{ interval: "day", at: "03:00" }],
        [{ interval: "day", intervalCount: 3, at: "12:00" }],
        [{ interval: "week", on: "sun" }],
        [{ interval: "week", on: "mon", at: "01:00" }],
        [{ interval: "week", intervalCount: 2 }],
        [{ interval: "month" }],
        [{ interval: "month", dayOfMonth: 15 }],
        [{ interval: "month", dayOfMonth: 28, at: "23:59" }],
        [{ interval: "month", intervalCount: 2, dayOfMonth: 1, at: "00:00" }],
        [{ interval: "day", intervalCount: 1 }],
    ])("accepts %j", (schedule) => {
        expect(() => validate(base({ targets: { t1: { ...TARGET, schedule } } }))).not.toThrow();
    });

    it("requires interval", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { at: "03:00" } } } }),
            "targets.t1.schedule.interval: required field missing",
        );
    });

    it("rejects a bad interval", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "fortnight" } } } }),
            'expected one of "minute", "hour", "day", "week", "month"',
        );
    });

    it.each([
        ["minute"],
        ["hour"],
    ] as const)('rejects "at" on interval %s with the targeted message', (interval) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval, at: "03:00" } } } }),
            "targets.t1.schedule.at",
            '"at" is only valid for intervals "day", "week", and "month"',
        );
    });

    it.each([["minute"], ["hour"], ["day"], ["month"]] as const)(
        'rejects "on" on interval %s with the targeted message',
        (interval) => {
            expectFail(
                base({ targets: { t1: { ...TARGET, schedule: { interval, on: "sun" } } } }),
                "targets.t1.schedule.on",
                '"on" is only valid for interval "week"',
            );
        },
    );

    it.each([["minute"], ["hour"], ["day"], ["week"]] as const)(
        'rejects "dayOfMonth" on interval %s with the targeted message',
        (interval) => {
            expectFail(
                base({ targets: { t1: { ...TARGET, schedule: { interval, dayOfMonth: 5 } } } }),
                "targets.t1.schedule.dayOfMonth",
                '"dayOfMonth" is only valid for interval "month"',
            );
        },
    );

    it.each([[0], [-1], [1.5], ["2"], [525_601]])("rejects intervalCount %s", (intervalCount) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "day", intervalCount } } } }),
            "expected an integer between 1 and 525600",
        );
    });

    it.each([[0], [29], [2.5]])("rejects dayOfMonth %s", (dayOfMonth) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "month", dayOfMonth } } } }),
            "expected an integer between 1 and 28",
        );
    });

    it.each([["24:00"], ["3:00"], ["03:60"], ["0300"], ["aa:bb"], ["03:00:00"]])("rejects at %s", (at) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "day", at } } } }),
            '"at" must be "HH:MM"',
        );
    });

    it("rejects a bad weekday", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "week", on: "monday" } } } }),
            'expected one of "mon", "tue", "wed", "thu", "fri", "sat", "sun"',
        );
    });

    it("rejects an unknown schedule key", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, schedule: { interval: "day", cron: "* * *" } } } }),
            'unknown key "cron"',
        );
    });

    it('accepts "at" with intervalCount > 1 (legal and unambiguous)', () => {
        expect(() =>
            validate(base({ targets: { t1: { ...TARGET, schedule: { interval: "week", intervalCount: 2, at: "04:30" } } } })),
        ).not.toThrow();
    });
});

describe("retention", () => {
    it("rejects an empty retention object at top level", () => {
        expectFail(base({ top: { retention: {} } }), "retention", "empty retention {}");
    });

    it("rejects an empty retention object on a target", () => {
        expectFail(base({ targets: { t1: { ...TARGET, retention: {} } } }), "targets.t1.retention", "empty retention {}");
    });

    it("accepts retention: false on a target", () => {
        expect(validate(base({ targets: { t1: { ...TARGET, retention: false } } })).targets[0].target.retention).toBe(
            false,
        );
    });

    it("rejects retention: true", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, retention: true } } }),
            "expected a retention object or false",
        );
    });

    it("rejects false at top level (targets-only spelling)", () => {
        expectFail(base({ top: { retention: false } }), "retention: expected an object");
    });

    it.each([[-1], [1.5], ["3"]])("rejects a count of %s", (count) => {
        expectFail(base({ top: { retention: { keepLast: count } } }), "expected a non-negative integer");
    });

    it("accepts zero counts (non-empty object)", () => {
        expect(validate(base({ top: { retention: { keepLast: 0 } } })).retention).toEqual({ keepLast: 0 });
    });

    it("rejects an unknown retention key", () => {
        expectFail(base({ top: { retention: { keepFortnightly: 2 } } }), 'unknown key "keepFortnightly"');
    });

    it("accepts the full rule set", () => {
        const rules = { keepLast: 7, keepHourly: 24, keepDaily: 14, keepWeekly: 8, keepMonthly: 12, keepYearly: 3 };
        expect(validate(base({ top: { retention: rules } })).retention).toEqual(rules);
    });
});

describe("retry", () => {
    it.each([[0], [11], [2.5], ["5"]])("rejects attempts %s", (attempts) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, retry: { attempts } } } }),
            "targets.t1.retry.attempts",
            "expected an integer between 1 and 10",
        );
    });

    it.each([[1], [5], [10]])("accepts attempts %d", (attempts) => {
        expect(
            validate(base({ targets: { t1: { ...TARGET, retry: { attempts } } } })).targets[0].target.retry,
        ).toEqual({ attempts });
    });

    it("rejects an unknown key inside retry", () => {
        expectFail(base({ targets: { t1: { ...TARGET, retry: { delays: [1] } } } }), 'unknown key "delays"');
    });
});

describe("minFree", () => {
    it.each([["5%"], ["0%"], ["50%"], ["2.5%"], ["10G"], ["500M"], ["1T"], ["3K"]])("accepts %s", (minFree) => {
        expect(() => validate(base({ targets: { t1: { ...TARGET, minFree } } }))).not.toThrow();
    });

    it("accepts false", () => {
        expect(validate(base({ targets: { t1: { ...TARGET, minFree: false } } })).targets[0].target.minFree).toBe(
            false,
        );
    });

    it.each([["51%"], ["10"], ["10GB"], ["abc"], ["%"], ["-5%"], [""]])("rejects %s", (minFree) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, minFree } } }),
            'minFree must be "N%" (0-50) or an absolute size like "10G"/"500M", or false',
        );
    });

    it("rejects true", () => {
        expectFail(base({ targets: { t1: { ...TARGET, minFree: true } } }), "expected a string");
    });
});

describe("rsync options", () => {
    it("accepts the full option set", () => {
        const rsync = {
            compress: false,
            bwlimit: "10M",
            ioTimeoutSec: 300,
            xattrs: true,
            preserveOwnership: false,
            preserveDevices: true,
            remoteRsyncBin: "/opt/homebrew/bin/rsync",
            verify: true,
        };
        expect(validate(base({ targets: { t1: { ...TARGET, rsync } } })).targets[0].target.rsync).toEqual(rsync);
    });

    it.each([["10Kbps"], ["10T"], ["K"], ["1 M"], [""], ["0.4"], ["0.4K"], ["1025G"]])("rejects bwlimit %s", (bwlimit) => {
        expectFail(
            base({ targets: { t1: { ...TARGET, rsync: { bwlimit } } } }),
            "bwlimit must be a number with an optional K/M/G suffix",
        );
    });

    it.each([["500K"], ["10M"], ["2G"], ["1"], ["1.5"], ["0"], ["0.5"], ["1024G"]])("accepts bwlimit %s", (bwlimit) => {
        expect(() => validate(base({ targets: { t1: { ...TARGET, rsync: { bwlimit } } } }))).not.toThrow();
    });

    it.each([[0], [-1], [1.5], [86_401]])("rejects ioTimeoutSec %s", (ioTimeoutSec) => {
        expectFail(base({ targets: { t1: { ...TARGET, rsync: { ioTimeoutSec } } } }), "expected an integer between 1 and 86400 (a day)");
    });

    it("rejects a relative remoteRsyncBin", () => {
        expectFail(base({ targets: { t1: { ...TARGET, rsync: { remoteRsyncBin: "rsync" } } } }), "absolute path");
    });

    it("rejects remoteRsyncBin on a push target (the jail forces the remote binary)", () => {
        expectFail(
            base({
                targets: {
                    t1: { ...TARGET, direction: "push", rsync: { remoteRsyncBin: "/opt/homebrew/bin/rsync" } },
                },
            }),
            "not allowed on a push target",
        );
    });

    it("rejects an unknown rsync key", () => {
        expectFail(base({ targets: { t1: { ...TARGET, rsync: { inplace: true } } } }), 'unknown key "inplace"');
    });

    it("rejects a non-boolean flag", () => {
        expectFail(base({ targets: { t1: { ...TARGET, rsync: { compress: "yes" } } } }), "expected a boolean");
    });
});

describe("top-level settings", () => {
    it("rejects a relative stateDir", () => {
        expectFail(base({ top: { stateDir: "state" } }), "stateDir: must be an absolute path");
    });

    it("rejects a bad logging level", () => {
        expectFail(base({ top: { logging: { level: "verbose" } } }), 'expected one of "error", "warn", "info", "debug"');
    });

    it("rejects an unknown logging key", () => {
        expectFail(base({ top: { logging: { rotate: true } } }), 'unknown key "rotate"');
    });

    it("rejects a relative logging file", () => {
        expectFail(base({ top: { logging: { file: "log.txt" } } }), "must be an absolute path");
    });

    it.each([["rsyncBin"], ["sshBin"]])("rejects a %s with whitespace", (key) => {
        expectFail(base({ top: { [key]: "/usr/local/bin/my rsync" } }), "whitespace or quote");
    });

    it("accepts valid binary overrides", () => {
        const result = validate(base({ top: { rsyncBin: "/opt/homebrew/bin/rsync", sshBin: "/usr/bin/ssh" } }));
        expect(result.rsyncBin).toBe("/opt/homebrew/bin/rsync");
        expect(result.sshBin).toBe("/usr/bin/ssh");
    });
});

describe("cross-field rules", () => {
    // restrictedShell sends every remote argv element as a BARE word, while the
    // jail script's case arms match only the single-quoted forms. Since `jail`
    // defaults to true on push, the pair used to validate happily and then have
    // every mkdir/mv/rm answered with a bare `backupkit-remote: rejected` while
    // rsync itself kept working - a mystery failure, at run time, on a live
    // archive. It has to be refused here or nowhere.
    it("rejects a restrictedShell remote serving a jailed push target", () => {
        expectFail(
            base({
                remotes: { box: { alias: "box", restrictedShell: true } },
                targets: { nas: { ...TARGET, direction: "push", remote: "box", destination: "/home/backups" } },
            }),
            "targets.nas.jail",
            'set "jail": false on this target, or drop restrictedShell',
        );
    });

    it("accepts a restrictedShell remote on an UNJAILED push target", () => {
        const result = validate(
            base({
                remotes: { box: { alias: "box", restrictedShell: true } },
                targets: {
                    nas: { ...TARGET, direction: "push", remote: "box", destination: "/home/backups", jail: false },
                },
            }),
        );
        expect(result.targets[0].target.jail).toBe(false);
    });

    // Its shell takes the backslash of rsync for a part of the name: `M&N` was "mirrored" into a new folder `M\\&N`.
    it.each([..."\\!#$&;|<>(){}`"])("refuses %s in a push destination on a restrictedShell remote, and nowhere else", (sign) => {
        const config = (restrictedShell: boolean, target: object) =>
            base({
                remotes: { box: { alias: "box", restrictedShell } },
                targets: { t1: { mode: "snapshot", direction: "push", remote: "box", source: "/var/www", destination: `/backups/M${sign}N`, jail: false, ...target } },
            });
        expectFail(config(true, {}), "targets.t1.destination", 'remote "box" sets restrictedShell, and rsync would write to another folder there');
        expect(() => validate(config(false, {}))).not.toThrow();
        expect(() => validate(config(true, { direction: "pull", jail: undefined }))).not.toThrow();
        expect(() => validate(config(true, { destination: "/backups/M[1]*" }))).not.toThrow();
        // With the jail it is that rule, which comes first.
        expectFail(config(true, { jail: true }), "targets.t1.destination", "the jail lets no path through");
    });

    it("accepts a restrictedShell remote on a pull target, which has no jail", () => {
        const result = validate(
            base({
                remotes: { box: { alias: "box", restrictedShell: true } },
                targets: { t1: { ...TARGET, remote: "box" } },
            }),
        );
        expect(result.targets[0].target.direction).toBe("pull");
    });

    it("rejects a snapshot root nested inside another target's snapshot root", () => {
        expectFail(
            base({
                targets: {
                    web: { ...TARGET, destination: "/srv/backups" },
                    db: { ...TARGET, destination: "/srv/backups/web" },
                },
            }),
            "targets.db.destination",
            "write root /srv/backups/web collides with targets.web's write root /srv/backups",
        );
    });

    // Two names for one server hid that both write into one folder there.
    describe("push targets through two remotes", () => {
        /** Two targets that push into /srv/www, each through its own remote. */
        const twice = (a: object, b: object) =>
            base({
                remotes: { a, b },
                targets: {
                    web: { ...TARGET, direction: "push", jail: false, remote: "a", destination: "/srv/www" },
                    db: { ...TARGET, direction: "push", jail: false, remote: "b", destination: "/srv/www" },
                },
            });
        const server = { ...REMOTE, host: "nas.lan", user: "backup" };

        it.each([
            ["the same account", server, { ...server, identityFile: "/other/key" }],
            ["the host in capitals", server, { ...server, host: "NAS.lan" }],
            ["the default port, written out", server, { ...server, port: 22 }],
            ["one alias", { alias: "nas" }, { alias: "nas", restrictedShell: true }],
        ])("are refused on %s", (_label, a, b) => {
            expectFail(twice(a, b), "targets.db.destination", "destination /srv/www is also targets.web's destination");
        });

        // The sub-accounts of one storage server each see a "/" of their own.
        it.each([
            ["another user", server, { ...server, user: "backup-sub1" }],
            ["another port", server, { ...server, port: 23 }],
            ["another host", server, { ...server, host: "nas2.lan" }],
            ["another alias", { alias: "nas" }, { alias: "nas2" }],
            ["an alias, which only ssh can resolve", server, { alias: "nas.lan" }],
        ])("are fine with %s", (_label, a, b) => {
            expect(() => validate(twice(a, b))).not.toThrow();
        });
    });

    // A mirror's write root is its destination itself, and it transfers with
    // `--delete --force` - so a mirror pointed at a directory that CONTAINS
    // another target's archive would delete that archive on its first run.
    // This is the one config mistake in this file that destroys data instead
    // of failing, which is what makes the check load-bearing rather than tidy.
    it("rejects a snapshot archive sitting inside a mirror's destination", () => {
        expectFail(
            base({
                targets: {
                    clone: { ...TARGET, mode: "mirror", destination: "/srv/backups" },
                    db: { ...TARGET, destination: "/srv/backups/nested" },
                },
            }),
            "targets.db.destination",
            "collides with targets.clone's write root /srv/backups",
        );
    });

    it("rejects a mirror nested inside another target's snapshot root", () => {
        expectFail(
            base({
                targets: {
                    web: { ...TARGET, destination: "/srv/backups" },
                    clone: { ...TARGET, mode: "mirror", destination: "/srv/backups/web/inside" },
                },
            }),
            "targets.clone.destination",
            "collides with targets.web's write root /srv/backups",
        );
    });

    it("rejects two mirrors sharing one destination", () => {
        expectFail(
            base({
                targets: {
                    a: { ...TARGET, mode: "mirror", destination: "/srv/clone" },
                    b: { ...TARGET, mode: "mirror", source: "/other", destination: "/srv/clone" },
                },
            }),
            "targets.b.destination",
            "destination /srv/clone is also targets.a's destination",
        );
    });

    it("allows a mirror beside a snapshot archive in the same parent", () => {
        expect(() =>
            validate(
                base({
                    targets: {
                        web: { ...TARGET, destination: "/srv/backups" },
                        clone: { ...TARGET, mode: "mirror", destination: "/srv/clone" },
                    },
                }),
            ),
        ).not.toThrow();
    });

    // The push jail bakes the LITERAL destination into the authorized_keys
    // forced command as $ROOT, while every operand sent to that jail is built
    // with posix.join (which normalizes) - and the jail compares them as string
    // prefixes. A non-normal destination therefore validates, prints a
    // plausible jail line, and then has every remote command rejected. Paths
    // must leave validation in exactly the form the operands are built in.
    it("returns every path in one normal form, so the jail root and the store operands cannot diverge", () => {
        const validated = validate(
            base({
                targets: { web: { ...TARGET, source: "/var//www/", destination: "/srv/backups//archive/" } },
                top: { stateDir: "/var//lib/backupkit/" },
            }),
        );
        expect(validated.targets[0].target.destination).toBe("/srv/backups/archive");
        expect(validated.targets[0].target.source).toBe("/var/www");
        expect(validated.stateDir).toBe("/var/lib/backupkit");
        // The jail's own prefix rule, applied to the resolved pair: the operand
        // the store really sends is `<root>/<snapshot>.partial`.
        const root = validated.targets[0].target.destination;
        expect(posix.join(root, "2026-08-10T031502Z.partial").startsWith(`${root}/`)).toBe(true);
    });

    // Same seam, the other half: a space in a PUSH destination is the jail root
    // real rsync backslash-escapes and the jail's `set -- $CMD` then
    // word-splits, so every rsync through the jail is rejected while the
    // lifecycle commands still succeed - config validates, `check` reports OK,
    // and no backup ever completes. A PULL destination is purely local.
    it.each([
        ["a space", "/srv/My Backups"],
        ["a tab", "/srv/My\tBackups"],
        ["a single quote", "/srv/'backups'"],
        ["a double quote", '/srv/"backups"'],
    ] as const)("rejects a push destination with %s", (_label, destination) => {
        expectFail(
            base({ targets: { web: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/www", destination } } }),
            "targets.web.destination",
            "a push destination may not contain whitespace or quote characters",
        );
    });

    // `check` said that all was well, and every run was "REFUSED", with advice about authorized_keys.
    describe("a push destination with a sign that rsync puts a backslash before", () => {
        const push = (destination: string, jail?: boolean) =>
            base({ targets: { web: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/www", destination, ...(jail === undefined ? {} : { jail }) } } });

        it.each([..."\\!#$&;|<>(){}`"])("%s: refused with the jail, fine without it", (sign) => {
            for (const jail of [undefined, true]) {
                expectFail(push(`/srv/R${sign}D`, jail), "targets.web.destination", "the jail lets no path through with one of");
            }
            expect(() => validate(push(`/srv/R${sign}D`, false))).not.toThrow();
        });

        it("a backslash at the end is refused without it as well: rsync writes to the folder next to it", () => {
            expectFail(push("/srv/web\\", false), "targets.web.destination", "a push destination may not end in a backslash");
        });

        it.each([..."[]*?%+=,@:~^\u00e9"])("%s is fine with it", (sign) => {
            expect(() => validate(push(`/srv/R${sign}D`))).not.toThrow();
        });

        it("a pull destination may have them all", () => {
            expect(() => validate(base({ targets: { web: { ...TARGET, destination: "/srv/R&D (old)\\" } } }))).not.toThrow();
        });
    });

    it("accepts the same whitespace destination for a pull target", () => {
        const validated = validate(
            base({ targets: { web: { ...TARGET, destination: "/Volumes/My Backups" } } }),
        );
        expect(validated.targets[0].target.destination).toBe("/Volumes/My Backups");
    });

    it("still accepts a clean push destination", () => {
        expect(() =>
            validate(
                base({ targets: { web: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/www", destination: "/srv/backups" } } }),
            ),
        ).not.toThrow();
    });

    it.each([
        ["/srv/./backups", "."],
        ["/srv/x/../backups", ".."],
    ])("rejects %s: a %s component makes the push jail reject every command", (destination) => {
        expectFail(
            base({ targets: { web: { ...TARGET, destination } } }),
            "targets.web.destination",
            'may not contain a "." or ".." component',
        );
    });

    // Every path is inside it, and `//` is the start of none.
    it.each([["/", "/srv/web"], ["/srv/web", "/"]])("a destination %s next to %s", (first, second) => {
        expectFail(base({ targets: { web: { ...TARGET, destination: first }, db: { ...TARGET, destination: second } } }), "targets.db.destination", "collides with targets.web's write root");
    });

    it("normalizes duplicate and trailing slashes before comparing", () => {
        expectFail(
            base({
                targets: {
                    web: { ...TARGET, destination: "/srv//backups/" },
                    db: { ...TARGET, destination: "/srv/backups/web" },
                },
            }),
            "write root",
        );
    });

    // The pre-2.0 arrangement, and the shape a config carried over unchanged
    // lands in: two snapshot targets pointed at one shared parent, kept apart by
    // a `<target>` level backupkit appended for them. There is no such level any
    // more, so this now has to FAIL - both targets would interleave their
    // snapshots in one directory, where each one's retention prunes the other's
    // history and --link-dest hardlinks against a base from the wrong source.
    it("rejects two snapshot targets sharing one destination, and names the fix", () => {
        expectFail(
            base({
                targets: {
                    web: { ...TARGET, destination: "/srv/backups" },
                    db: { ...TARGET, destination: "/srv/backups" },
                },
            }),
            "targets.db.destination",
            "destination /srv/backups is also targets.web's destination",
        );
        // The message has to carry the edit, not just the verdict.
        expectFail(
            base({
                targets: {
                    web: { ...TARGET, destination: "/srv/backups" },
                    db: { ...TARGET, destination: "/srv/backups" },
                },
            }),
            "targets.db.destination",
            "/srv/backups/db and /srv/backups/web",
        );
    });

    it("allows the same two targets once each has its own destination", () => {
        expect(() =>
            validate(
                base({
                    targets: {
                        web: { ...TARGET, destination: "/srv/backups/web" },
                        db: { ...TARGET, destination: "/srv/backups/db" },
                    },
                }),
            ),
        ).not.toThrow();
    });

    it("scopes the collision check per remote for push targets", () => {
        expect(() =>
            validate(
                base({
                    remotes: { r1: REMOTE, r2: { ...REMOTE, host: "10.0.0.12" } },
                    targets: {
                        web: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/www", destination: "/srv/backups" },
                        db: {
                            mode: "snapshot",
                            direction: "push",
                            remote: "r2",
                            source: "/var/db",
                            destination: "/srv/backups/web",
                        },
                    },
                }),
            ),
        ).not.toThrow();
    });

    it("catches the collision on the SAME push remote", () => {
        expectFail(
            base({
                targets: {
                    web: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/www", destination: "/srv/backups" },
                    db: { mode: "snapshot", direction: "push", remote: "r1", source: "/var/db", destination: "/srv/backups/web" },
                },
            }),
            "write root",
        );
    });

    it("does not conflate a local pull root with a remote push root", () => {
        expect(() =>
            validate(
                base({
                    targets: {
                        web: { ...TARGET, destination: "/srv/backups" },
                        db: {
                            mode: "snapshot",
                            direction: "push",
                            remote: "r1",
                            source: "/var/db",
                            destination: "/srv/backups/web",
                        },
                    },
                }),
            ),
        ).not.toThrow();
    });

    it("warns about unreferenced remotes without failing", () => {
        const result = validate(base({ remotes: { r1: REMOTE, spare: { ...REMOTE, host: "10.0.0.99" } } }));
        expect(result.warnings).toEqual(['remote "spare" is not referenced by any target']);
    });
});

describe("error message shape", () => {
    it("carries file:line and the dotted path for a nested error", () => {
        const text = [
            "{",
            '    "remotes": { "r1": { "host": "10.0.0.11", "user": "u", "identityFile": "/k/id" } },',
            '    "targets": {',
            '        "web": {',
            '            "mode": "snapshot",',
            '            "direction": "pull",',
            '            "remote": "r1",',
            '            "source": "/var/www",',
            '            "destination": "/srv/backups",',
            '            "schedule": { "interval": "day", "on": "sun" }',
            "        }",
            "    }",
            "}",
        ].join("\n");
        try {
            validateConfig(parseJsonc(text, "test.jsonc"), "/home/dan");
            expect.unreachable("must throw");
        } catch (error) {
            const configError = error as ConfigError;
            expect(configError.message).toBe(
                'test.jsonc:10: targets.web.schedule.on: "on" is only valid for interval "week"',
            );
            expect(configError.file).toBe("test.jsonc");
            expect(configError.line).toBe(10);
            expect(configError.path).toBe("targets.web.schedule.on");
        }
    });
});

describe("~ expansion", () => {
    /** Validate with an explicit home, so the expansion is not the test host's. */
    function withHome(config: unknown, home: string): ValidatedConfig {
        return validateConfig(parseJsonc(JSON.stringify(config, null, 2), "test.jsonc"), home);
    }

    it("expands a leading ~ in every local path field", () => {
        const result = validate(
            base({
                remotes: { r1: { ...REMOTE, identityFile: "~/keys/id", knownHostsFile: "~/.ssh/known_hosts" } },
                targets: { t1: { ...TARGET, destination: "~/backups" } },
                top: { stateDir: "~/state", logging: { file: "~/logs/backupkit.log" }, rsyncBin: "~/bin/rsync" },
            }),
        );
        const remote = result.remotes[0].remote as { identityFile: string; knownHostsFile?: string };
        expect(remote.identityFile).toBe("/home/dan/keys/id");
        expect(remote.knownHostsFile).toBe("/home/dan/.ssh/known_hosts");
        expect(result.targets[0].target.destination).toBe("/home/dan/backups");
        expect(result.stateDir).toBe("/home/dan/state");
        expect(result.logging?.file).toBe("/home/dan/logs/backupkit.log");
        expect(result.rsyncBin).toBe("/home/dan/bin/rsync");
    });

    it("expands a bare ~ to the home itself and normalizes what follows", () => {
        const result = validate(base({ top: { stateDir: "~" } }));
        expect(result.stateDir).toBe("/home/dan");
        expect(validate(base({ top: { stateDir: "~//state//" } })).stateDir).toBe("/home/dan/state");
    });

    it("expands the local side of each direction and refuses the remote side", () => {
        // pull: source is on the remote, destination is here.
        expectFail(
            base({ targets: { t1: { ...TARGET, source: "~/www" } } }),
            "targets.t1.source",
            "not expanded for a path on the remote",
        );
        // push: the sides swap.
        const push = { ...TARGET, mode: "mirror", direction: "push", jail: false };
        expect(validate(base({ targets: { t1: { ...push, source: "~/www" } } })).targets[0].target.source).toBe(
            "/home/dan/www",
        );
        expectFail(
            base({ targets: { t1: { ...push, destination: "~/backups" } } }),
            "targets.t1.destination",
            "not expanded for a path on the remote",
        );
    });

    it("refuses remoteRsyncBin, which names a binary on the far side", () => {
        expectFail(
            base({ targets: { t1: { ...TARGET, rsync: { remoteRsyncBin: "~/bin/rsync" } } } }),
            "targets.t1.rsync.remoteRsyncBin",
            "not expanded for a path on the remote",
        );
    });

    it("refuses ~user, which would depend on the machine that parsed the config", () => {
        expectFail(base({ top: { stateDir: "~backup/state" } }), "stateDir", '"~user" is not supported');
    });

    it("refuses ~ when no usable home is known", () => {
        expect(() => withHome(base({ top: { stateDir: "~/state" } }), "")).toThrow("no home directory is known");
        expect(() => withHome(base({ top: { stateDir: "~/state" } }), "relative/home")).toThrow("is not absolute");
    });

    it("leaves a path without a leading ~ alone, including one containing a tilde", () => {
        expect(validate(base({ top: { stateDir: "/srv/~backups" } })).stateDir).toBe("/srv/~backups");
    });

    it("applies the remaining path rules to what the expansion produced", () => {
        expect(() => withHome(base({ remotes: { r1: { ...REMOTE, identityFile: "~/id" } } }), "/home/my dan")).toThrow(
            "whitespace or quote",
        );
    });
});
