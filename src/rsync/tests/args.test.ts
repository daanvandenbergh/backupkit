import { describe, expect, it } from "vitest";
import { isBackupkitError } from "../../shared/errors.js";
import type { Endpoint } from "../../shared/types.js";
import { buildArgs, rsyncOperand, type BuildMode, type TransferOptions, type TransferSpec } from "../internal/args.js";

/** Default resolved rsync options (every config default filled). */
function defaultOptions(overrides?: Partial<TransferOptions>): TransferOptions {
    return {
        compress: true,
        bwlimit: null,
        ioTimeoutSec: 600,
        xattrs: false,
        preserveOwnership: true,
        preserveDevices: false,
        remoteRsyncBin: null,
        ...overrides,
    };
}

/** An explicit-remote endpoint on host 10.0.0.11 as user "backup". */
function explicitRemote(path: string, host = "10.0.0.11"): Endpoint {
    return {
        kind: "remote",
        remote: {
            kind: "explicit",
            restrictedShell: false,
            name: "example",
            host,
            user: "backup",
            port: 22,
            identityFile: "/etc/backupkit/keys/k",
            passphrase: null,
            knownHostsFile: "/etc/backupkit/known_hosts",
        },
        path,
    };
}

/** An alias-remote endpoint via ssh_config alias "myserver". */
function aliasRemote(path: string): Endpoint {
    return { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path };
}

/** A local endpoint. */
function local(path: string): Endpoint {
    return { kind: "local", path };
}

const MODES: BuildMode[] = ["transfer", "estimate", "verify"];

/** The mode-dependent argv suffix inserted before src/dst. */
function modeSuffix(mode: BuildMode): string[] {
    if (mode === "transfer") return [];
    if (mode === "estimate") return ["--dry-run"];
    return ["--dry-run", "--out-format=%i %n%L [%l %M]", "--no-perms", "--no-owner", "--no-group"];
}

describe("buildArgs: exact full-argv equality across all three modes", () => {
    const pullMinimal: TransferSpec = {
        src: explicitRemote("/var/www"),
        dst: local("/srv/backups/web/2026-08-10T031500Z.partial"),
        options: defaultOptions(),
        exclude: [],
        sshTokens: ["ssh", "-o", "BatchMode=yes", "-p", "22", "-i", "/etc/backupkit/keys/k"],
        linkDestBase: null,
        fakeSuper: false,
    };

    it.each(MODES)("pull + minimal options, mode %s", (mode) => {
        expect(buildArgs(pullMinimal, mode)).toEqual([
            "-a",
            "-H",
            "--numeric-ids",
            "--sparse",
            "--no-inc-recursive",
            "--no-devices",
            "--no-specials",
            "--chmod=ug-s",
            "-z",
            "--delete",
            "--delete-excluded",
            "--force",
            "--partial",
            // Silent while it reads: a file that takes longer than this to read would end every check.
            mode === "verify" ? "--checksum" : "--timeout=600",
            "--info=stats2",
            "-e",
            "ssh -o BatchMode=yes -p 22 -i /etc/backupkit/keys/k",
            ...modeSuffix(mode),
            "backup@10.0.0.11:/var/www/",
            "/srv/backups/web/2026-08-10T031500Z.partial",
        ]);
    });

    const hostileExcludes = ["cache/", "*.tmp", "we ird $(rm -rf ~)", "--delete", "semi;colon'quo\"te"];

    const pushMaximal: TransferSpec = {
        src: local("/var/www"),
        dst: aliasRemote("/backups/web/2026-08-10T031500Z.partial"),
        options: defaultOptions({
            compress: false,
            bwlimit: "10M",
            ioTimeoutSec: 300,
            xattrs: true,
            preserveOwnership: false,
            preserveDevices: true,
            remoteRsyncBin: "/usr/local/bin/rsync",
        }),
        exclude: hostileExcludes,
        sshTokens: ["ssh", "-o", "BatchMode=yes"],
        linkDestBase: "2026-08-09T031500Z",
        fakeSuper: true,
    };

    it.each(MODES)("push + maximal options, mode %s", (mode) => {
        expect(buildArgs(pushMaximal, mode)).toEqual([
            "-a",
            "-H",
            "--numeric-ids",
            "--sparse",
            "--no-inc-recursive",
            "--chmod=ug-s,Du+rwx,Fu+r",
            "--delete",
            "--delete-excluded",
            "--force",
            "--partial",
            mode === "verify" ? "--checksum" : "--timeout=300",
            "--info=stats2",
            "--no-owner",
            "--no-group",
            "-M--fake-super",
            "--xattrs",
            "--bwlimit=10M",
            "--exclude=cache/",
            "--exclude=*.tmp",
            "--exclude=we ird $(rm -rf ~)",
            "--exclude=--delete",
            "--exclude=semi;colon'quo\"te",
            "-e",
            "ssh -o BatchMode=yes",
            // Not to check: a file that is missing in the copy is found there.
            ...(mode === "verify" ? [] : ["--link-dest=../2026-08-09T031500Z"]),
            ...modeSuffix(mode),
            ...(mode === "verify" ? ["--no-xattrs"] : []),
            "/var/www/",
            "myserver:/backups/web/2026-08-10T031500Z.partial",
        ]);
    });

    // macOS puts a mark on every file, and nobody can change it: each snapshot was a full copy.
    it.each(MODES)("attributes to a Mac go without the mark of macOS itself, mode %s", (mode) => {
        const args = buildArgs({ ...pushMaximal, macReceiver: true }, mode);
        expect(args.filter((arg) => arg.startsWith("--filter=-x"))).toEqual(["--filter=-xsr com.apple.provenance", "--filter=-xsr system.*"]);
        const without = buildArgs({ ...pushMaximal, macReceiver: true, options: { ...pushMaximal.options, xattrs: false } }, mode);
        expect(without.filter((arg) => arg.startsWith("--filter"))).toEqual([]);
    });

    it("a disk that keeps no owner is given none, unless they go in attributes", () => {
        const spec: TransferSpec = { ...pushMaximal, options: { ...pushMaximal.options, preserveOwnership: true } };
        const owners = (over: Partial<TransferSpec>): string[] => buildArgs({ ...spec, ...over }, "transfer").filter((arg) => /^(--no-owner|--no-group|-M--fake-super)$/.test(arg));
        expect(owners({ ignoresOwners: true, fakeSuper: true })).toEqual(["-M--fake-super"]);
        expect(owners({ ignoresOwners: true, fakeSuper: "refused" })).toEqual(["--no-owner", "--no-group"]);
        expect(owners({ fakeSuper: "refused" })).toEqual([]);
    });

    // The second copy of `verify`. rsync is silent while it reads there too.
    it("a transfer that goes by content has no --timeout; the look before it goes by size and time", () => {
        const spec = { ...pullMinimal, checksum: true };
        expect(buildArgs(spec, "transfer")).toEqual(buildArgs(pullMinimal, "transfer").map((arg) => (arg === "--timeout=600" ? "--checksum" : arg)));
        expect(buildArgs(spec, "estimate")).toEqual(buildArgs(pullMinimal, "estimate"));
        expect(buildArgs(spec, "verify")).toEqual(buildArgs(pullMinimal, "verify"));
    });

    it("hostile exclude strings stay single, unmodified argv elements", () => {
        const args = buildArgs(pushMaximal, "transfer");
        for (const pattern of hostileExcludes) {
            expect(args).toContain(`--exclude=${pattern}`);
        }
    });
});

describe("buildArgs: a mirror", () => {
    const mirror: TransferSpec = {
        src: local("/var/www"),
        dst: explicitRemote("/srv/www"),
        options: defaultOptions(),
        exclude: ["cache/"],
        sshTokens: ["ssh"],
        linkDestBase: null,
        fakeSuper: false,
        mirror: { maxDelete: 17 },
    };

    // --partial puts half of a new file in the place of the only good copy.
    it("never gets --partial, and a limit on deletions only where it deletes", () => {
        for (const mode of ["transfer", "estimate", "verify"] as const) {
            const args = buildArgs(mirror, mode);
            expect(args).not.toContain("--partial");
            expect(args.filter((arg) => arg.startsWith("--max-delete"))).toEqual(mode === "transfer" ? ["--max-delete=17"] : []);
        }
        expect(buildArgs({ ...mirror, mirror: undefined }, "transfer")).toContain("--partial");
    });

    it("deletes in spite of read errors only when it is told to", () => {
        expect(buildArgs(mirror, "transfer")).not.toContain("--ignore-errors");
        expect(buildArgs({ ...mirror, ignoreErrors: true }, "transfer")).toContain("--ignore-errors");
    });

    it("keeps modes as they are, also on another machine", () => {
        expect(buildArgs(mirror, "transfer")).toContain("--chmod=ug-s");
    });

    it("reads the paths to leave out from a file, before every pattern of the user", () => {
        const args = buildArgs({ ...mirror, excludeFile: "/tmp/x/left-out" }, "transfer");
        const at = args.indexOf("--from0");
        expect(args.slice(at, at + 3)).toEqual(["--from0", "--filter=merge /tmp/x/left-out", "--exclude=cache/"]);
    });
});

// `Photos [2020]` was `Photos 2` to the shell of the server, and that folder was saved under "Success".
describe("rsyncOperand: the signs that the shell of a server expands", () => {
    const NAME = "/srv/Photos [2020]*?\\$x";

    it("have a backslash in front in a remote path, and nothing else has", () => {
        expect(rsyncOperand(aliasRemote(NAME), false)).toBe("myserver:/srv/Photos \\[2020\\]\\*\\?\\$x");
        expect(rsyncOperand(explicitRemote("/a[1]", "fe80::1"), false)).toBe("backup@[fe80::1]:/a\\[1\\]");
    });

    it("stay as they are where no shell reads them", () => {
        expect(rsyncOperand(local(NAME), false)).toBe(NAME);
        expect(rsyncOperand(aliasRemote(NAME), true)).toBe(`myserver:${NAME}`);
        const remote = { kind: "alias" as const, restrictedShell: true, name: "srv", alias: "myserver" };
        expect(rsyncOperand({ kind: "remote", remote, path: NAME }, false)).toBe(`myserver:${NAME}`);
    });

    it.each(MODES)("both ends of a run go through it: %s", (mode) => {
        const base = { options: defaultOptions(), exclude: [], sshTokens: ["ssh"], linkDestBase: null, fakeSuper: false };
        expect(buildArgs({ ...base, src: aliasRemote("/s[1]"), dst: local("/d[1]") }, mode).slice(-2)).toEqual(["myserver:/s\\[1\\]/", "/d[1]"]);
        expect(buildArgs({ ...base, src: local("/s[1]"), dst: aliasRemote("/d[1]") }, mode).slice(-2)).toEqual(["/s[1]/", "myserver:/d\\[1\\]"]);
        expect(buildArgs({ ...base, src: local("/s[1]"), dst: aliasRemote("/d[1]"), jail: true }, mode).slice(-2)).toEqual(["/s[1]/", "myserver:/d[1]"]);
    });
});

describe("buildArgs: modes in a snapshot", () => {
    const spec: TransferSpec = { src: local("/s"), dst: local("/d/p"), options: defaultOptions(), exclude: [], sshTokens: ["ssh"], linkDestBase: null, fakeSuper: true };
    /** The `--chmod` option of every mode, which must be the same one. */
    const chmod = (over: Partial<TransferSpec>): string[] => [...new Set(MODES.map((mode) => buildArgs({ ...spec, ...over }, mode).find((arg) => arg.startsWith("--chmod")) ?? ""))];

    // An /etc/shadow of mode 0000 was in the backup, and no restore could read it.
    it("the owner may read everything that --fake-super on this side does not keep the mode of", () => {
        expect(chmod({ dst: aliasRemote("/d/p") })).toEqual(["--chmod=ug-s,Du+rwx,Fu+r"]);
        expect(chmod({ fakeSuper: "refused" })).toEqual(["--chmod=ug-s,Du+rwx,Fu+r"]);
        expect(chmod({})).toEqual(["--chmod=ug-s"]);
        expect(chmod({ fakeSuper: false })).toEqual(["--chmod=ug-s"]);
    });

    it("nobody but the owner gets anything", () => {
        const added = chmod({ fakeSuper: "refused" })[0].replace("--chmod=", "").split(",").filter((change) => change.includes("+"));
        expect(added).toHaveLength(2);
        added.forEach((change) => expect(change).toMatch(/^[DF]u\+[rwx]+$/));
    });

    // With a folder of mode 0000 in it, no look before a run and no check could see what is in there.
    it("a mirror stays open to an owner who is not root, and no more than that", () => {
        const mirror = { mirror: { maxDelete: 10 }, fakeSuper: false };
        expect(chmod({ ...mirror, ownerReads: true })).toEqual(["--chmod=ug-s,Du+rx,Fu+r"]);
        expect(chmod({ ...mirror, ownerReads: true, dst: aliasRemote("/d/p") })).toEqual(["--chmod=ug-s,Du+rx,Fu+r"]);
        expect(chmod({ ...mirror, ownerReads: false })).toEqual(["--chmod=ug-s"]);
        expect(chmod(mirror)).toEqual(["--chmod=ug-s"]);
        expect(chmod({ ownerReads: true })).toEqual(["--chmod=ug-s"]);
    });

    it("asks for --fake-super only while the disk takes it", () => {
        expect(MODES.map((mode) => [true, "refused" as const, false].map((fakeSuper) => buildArgs({ ...spec, fakeSuper }, mode).includes("-M--fake-super")))).toEqual(
            MODES.map(() => [true, false, false]),
        );
    });
});

describe("buildArgs: a disk that lists names in another way", () => {
    const spec: TransferSpec = { src: explicitRemote("/s"), dst: local("/d"), options: defaultOptions(), exclude: ["*.tmp"], sshTokens: ["ssh"], linkDestBase: null, fakeSuper: false };
    const DISK_FOLDERS = [".Spotlight-V100", ".Trashes", ".fseventsd", ".TemporaryItems", ".DocumentRevisions-V100", "lost+found"].map((name) => `--filter=P,p /${name}`);
    const kept = (over: Partial<TransferSpec>): string[][] =>
        MODES.map((mode) => buildArgs({ ...spec, ...over }, mode).filter((arg) => arg.startsWith("--filter=") || arg.startsWith("--exclude=")));

    it("a mirror keeps such names there, in every rsync of the run, after what the user leaves out", () => {
        for (const rules of kept({ mirror: { maxDelete: 0 }, rewritesNames: true, sidecars: true })) {
            expect(rules).toEqual([
                "--exclude=*.tmp",
                "--filter=P,p *[! -~]*.[a-z][a-z][a-z][a-z][a-z][a-z]",
                "--filter=P,p *[! -~]*.[0-9][0-9][0-9][0-9][0-9][0-9]",
                `--filter=R .*[! -~]*.${"[0-9A-Za-z]".repeat(6)}`,
                "--filter=P,p *[! -~]*",
                "--filter=P,p *%[89A-F][0-9A-F]*.[a-z][a-z][a-z][a-z][a-z][a-z]",
                "--filter=P,p *%[89A-F][0-9A-F]*.[0-9][0-9][0-9][0-9][0-9][0-9]",
                `--filter=R .*%[89A-F][0-9A-F]*.${"[0-9A-Za-z]".repeat(6)}`,
                "--filter=P,p *%[89A-F][0-9A-F]*",
                "--filter=P,p ._*",
                ...DISK_FOLDERS,
            ]);
        }
        expect(kept({ mirror: { maxDelete: 0 }, rewritesNames: false, sidecars: true })).toEqual(MODES.map(() => ["--exclude=*.tmp", "--filter=P,p ._*", ...DISK_FOLDERS]));
    });

    // Nobody may delete them, and every run was a warning because of that.
    it("a mirror leaves the folders of the disk itself, at its top, on this machine and on a server", () => {
        for (const dst of [local("/d"), explicitRemote("/d")]) {
            expect(kept({ src: local("/s"), dst, mirror: { maxDelete: 0 } })).toEqual(MODES.map(() => ["--exclude=*.tmp", ...DISK_FOLDERS]));
        }
    });

    // Without this, a first backup that was interrupted began again with everything in a folder like `Bücher`.
    it("an unfinished snapshot keeps such names too, and only those", () => {
        const [rules] = kept({ mirror: { maxDelete: 0 }, rewritesNames: true });
        expect(kept({ rewritesNames: true, sidecars: true })).toEqual(MODES.map(() => rules.filter((rule) => !DISK_FOLDERS.includes(rule))));
        expect(kept({ sidecars: true })).toEqual(MODES.map(() => ["--exclude=*.tmp"]));
    });

    // Apple's converter turns every emoji into another sign, and two other signs into `/` and `..`.
    it("no rsync converts names", () => {
        for (const mirror of [undefined, { maxDelete: 0 }]) {
            MODES.forEach((mode) => expect(buildArgs({ ...spec, mirror, rewritesNames: true }, mode).join(" ")).not.toContain("iconv"));
        }
    });
});

describe("buildArgs: a file with several names", () => {
    const spec: TransferSpec = { src: local("/s"), dst: local("/d"), options: defaultOptions(), exclude: [], sshTokens: [], linkDestBase: null, fakeSuper: false };

    // Without --no-inc-recursive rsync waits for ever when one name of such a
    // file fails. See the integration tests, which run into it.
    it.each(["transfer", "estimate", "verify"] as const)("rsync never recurses in steps (%s)", (mode) => {
        for (const separateLinks of [undefined, true]) {
            const args = buildArgs({ ...spec, separateLinks }, mode);
            expect(args).toContain("--no-inc-recursive");
            expect(args.includes("-H")).toBe(separateLinks !== true);
        }
    });
});

describe("buildArgs: whole files", () => {
    it("only when it is told to: what differs is all that has to be sent", () => {
        const spec: TransferSpec = { src: local("/s"), dst: aliasRemote("/d"), options: defaultOptions(), exclude: [], sshTokens: ["ssh"], linkDestBase: null, fakeSuper: false };
        expect(buildArgs(spec, "transfer")).not.toContain("--whole-file");
        expect(buildArgs({ ...spec, wholeFiles: true }, "transfer")).toContain("--whole-file");
    });
});

describe("buildArgs: link-dest handling", () => {
    const base: TransferSpec = {
        src: explicitRemote("/data"),
        dst: local("/srv/backups/t/2026-08-10T031500Z.partial"),
        options: defaultOptions(),
        exclude: [],
        sshTokens: ["ssh"],
        linkDestBase: null,
        fakeSuper: false,
    };

    it("absent when linkDestBase is null (first snapshot)", () => {
        expect(buildArgs(base, "transfer").some((a) => a.startsWith("--link-dest"))).toBe(false);
    });

    it("present as exactly one single-level ../<base> token", () => {
        const args = buildArgs({ ...base, linkDestBase: "2026-08-09T031500Z" }, "transfer");
        expect(args.filter((a) => a.startsWith("--link-dest"))).toEqual(["--link-dest=../2026-08-09T031500Z"]);
    });

    it.each(["../evil", "2026-13-40T996699Z", "20260810T031500Z1", "x", "2026-08-09T031500Z.partial"])(
        "refuses a non-snapshot link-dest base: %s",
        (bad) => {
            expect.assertions(2);
            try {
                buildArgs({ ...base, linkDestBase: bad }, "transfer");
            } catch (error) {
                expect(isBackupkitError(error)).toBe(true);
                expect((error as { code: string }).code).toBe("transfer");
            }
        },
    );
});

describe("buildArgs: endpoints and -e", () => {
    const options = defaultOptions();

    it("local-to-local carries no -e", () => {
        const args = buildArgs(
            {
                src: local("/snap/2026-08-10T031500Z"),
                dst: local("/restore/out"),
                options,
                exclude: [],
                sshTokens: [],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args).not.toContain("-e");
        expect(args.slice(-2)).toEqual(["/snap/2026-08-10T031500Z/", "/restore/out"]);
    });

    it("-e joins the ssh tokens with spaces when the destination is remote (push)", () => {
        const args = buildArgs(
            {
                src: local("/var/www"),
                dst: explicitRemote("/backups/web/2026-08-10T031500Z.partial"),
                options,
                exclude: [],
                sshTokens: ["ssh", "-o", "ConnectTimeout=15"],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        const eIndex = args.indexOf("-e");
        expect(eIndex).toBeGreaterThan(-1);
        expect(args[eIndex + 1]).toBe("ssh -o ConnectTimeout=15");
    });

    it("builder is kind-blind: alias and explicit token sets are joined identically", () => {
        const tokens = ["ssh", "-o", "BatchMode=yes"];
        const viaAlias = buildArgs(
            { src: aliasRemote("/d"), dst: local("/s/t/2026-08-10T031500Z.partial"), options, exclude: [], sshTokens: tokens, linkDestBase: null, fakeSuper: false },
            "transfer",
        );
        const viaExplicit = buildArgs(
            { src: explicitRemote("/d"), dst: local("/s/t/2026-08-10T031500Z.partial"), options, exclude: [], sshTokens: tokens, linkDestBase: null, fakeSuper: false },
            "transfer",
        );
        expect(viaAlias[viaAlias.indexOf("-e") + 1]).toBe(viaExplicit[viaExplicit.indexOf("-e") + 1]);
    });

    it("IPv6 hosts arrive bracketed via the shared endpoint formatter", () => {
        const args = buildArgs(
            {
                src: explicitRemote("/var/www", "fd00::11"),
                dst: local("/srv/backups/web/2026-08-10T031500Z.partial"),
                options,
                exclude: [],
                sshTokens: ["ssh"],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args.at(-2)).toBe("backup@[fd00::11]:/var/www/");
    });

    it("alias sources format as the bare alias:path with no user@ and no brackets", () => {
        const args = buildArgs(
            {
                src: aliasRemote("/var/www"),
                dst: local("/srv/backups/web/2026-08-10T031500Z.partial"),
                options,
                exclude: [],
                sshTokens: ["ssh"],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args.at(-2)).toBe("myserver:/var/www/");
    });

    it("normalizes the source to exactly one trailing slash", () => {
        const args = buildArgs(
            {
                src: local("/var/www/"),
                dst: local("/s/t/2026-08-10T031500Z.partial"),
                options,
                exclude: [],
                sshTokens: [],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args.at(-2)).toBe("/var/www/");
    });

    it("strips a stray trailing slash from the destination", () => {
        const args = buildArgs(
            {
                src: local("/var/www"),
                dst: local("/s/t/2026-08-10T031500Z.partial/"),
                options,
                exclude: [],
                sshTokens: [],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args.at(-1)).toBe("/s/t/2026-08-10T031500Z.partial");
    });
});

describe("buildArgs: option toggles", () => {
    const spec = (options: TransferOptions, fakeSuper = false): TransferSpec => ({
        src: local("/a"),
        dst: local("/s/t/2026-08-10T031500Z.partial"),
        options,
        exclude: [],
        sshTokens: [],
        linkDestBase: null,
        fakeSuper,
    });

    it("--chmod=ug-s and --no-devices --no-specials are on by default", () => {
        const args = buildArgs(spec(defaultOptions()), "transfer");
        expect(args).toContain("--chmod=ug-s");
        expect(args).toContain("--no-devices");
        expect(args).toContain("--no-specials");
    });

    it("preserveDevices drops --no-devices --no-specials but never --chmod=ug-s", () => {
        const args = buildArgs(spec(defaultOptions({ preserveDevices: true })), "transfer");
        expect(args).toContain("--chmod=ug-s");
        expect(args).not.toContain("--no-devices");
        expect(args).not.toContain("--no-specials");
    });

    // For both sides of a local copy it read the records of the source: a file out of an archive that says "I am a pipe"
    // was not in the backup, and one nobody could read the attributes of was a warning on every run, excluded or not.
    it("--fake-super is about the copy alone, also when the source is on this machine", () => {
        const asked = (over: Partial<TransferSpec>) => buildArgs({ ...spec(defaultOptions(), true), ...over }, "transfer").filter((arg) => arg.includes("fake-super"));
        expect(asked({ src: explicitRemote("/src") })).toEqual(["--fake-super"]);
        expect(asked({ src: local("/src") })).toEqual(["-M--fake-super"]);
    });

    // A mirror of an archive that was made without root had lost every owner and mode, and said "Success".
    it("--xattrs twice in a mirror, which copies the records of --fake-super as well", () => {
        const asked = (over: Partial<TransferSpec>, xattrs = true) =>
            buildArgs({ ...spec(defaultOptions({ xattrs })), ...over }, "transfer").filter((arg) => arg === "--xattrs");
        expect(asked({})).toHaveLength(1);
        expect(asked({ mirror: { maxDelete: 1 } })).toHaveLength(2);
        expect(asked({ mirror: { maxDelete: 1 } }, false)).toHaveLength(0);
    });

    it("--fake-super appears only for a non-root receiver", () => {
        expect(buildArgs(spec(defaultOptions()), "transfer")).not.toContain("-M--fake-super");
        expect(buildArgs(spec(defaultOptions(), true), "transfer")).toContain("-M--fake-super");
    });

    it("compress false drops -z", () => {
        expect(buildArgs(spec(defaultOptions({ compress: false })), "transfer")).not.toContain("-z");
    });

    it("--bwlimit token is passed verbatim", () => {
        expect(buildArgs(spec(defaultOptions({ bwlimit: "512" })), "transfer")).toContain("--bwlimit=512");
    });
});

describe("buildArgs: remoteRsyncBin is a pull-only knob (jail compatibility)", () => {
    const bin = "/opt/homebrew/bin/rsync";

    it("emits --rsync-path for a pull (remote source)", () => {
        const args = buildArgs(
            {
                src: explicitRemote("/var/www"),
                dst: local("/srv/backups/web/2026-08-10T031500Z.partial"),
                options: defaultOptions({ remoteRsyncBin: bin }),
                exclude: [],
                sshTokens: ["ssh"],
                linkDestBase: null,
                fakeSuper: false,
            },
            "transfer",
        );
        expect(args).toContain(`--rsync-path=${bin}`);
    });

    it("never emits --rsync-path for a push (remote destination), even with remoteRsyncBin set", () => {
        // A push destination is the jailed archive server; a client-supplied
        // --rsync-path would make ssh run `<bin> --server ...`, which the jail
        // rejects. The forced command fixes the server binary instead.
        for (const mode of MODES) {
            const args = buildArgs(
                {
                    src: local("/var/www"),
                    dst: aliasRemote("/backups/web/2026-08-10T031500Z.partial"),
                    options: defaultOptions({ remoteRsyncBin: bin }),
                    exclude: [],
                    sshTokens: ["ssh"],
                    linkDestBase: null,
                    fakeSuper: false,
                },
                mode,
            );
            expect(args.some((a) => a.startsWith("--rsync-path"))).toBe(false);
        }
    });
});
