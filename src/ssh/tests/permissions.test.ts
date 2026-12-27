import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SshError } from "../../shared/errors.js";
import type { ResolvedRemote } from "../../shared/types.js";
import {
    checkDestinationRoot,
    checkFilePermissions,
    checkRemoteFiles,
    defaultPermissionDeps,
    type FileStatInfo,
    type PermissionDeps,
    type PermissionPreflightInput,
} from "../permissions.js";

/** One path creation a fake deps recorded. */
interface Created {
    /** Created path. */
    path: string;
    /** Mode it was created with. */
    mode: number;
    /** "dir" for mkdir, "file" for createFile. */
    kind: "dir" | "file";
}

/** Build injectable deps over a fabricated stat table, recording creations. */
function makeDeps(euid: number, entries: Record<string, FileStatInfo>): { deps: PermissionDeps; created: Created[] } {
    const created: Created[] = [];
    return {
        created,
        deps: {
            stat: async (path) => entries[path] ?? null,
            // The real dep is `fsMkdir(path, { recursive: true, mode })`, so it
            // MATERIALIZES the path and every missing ancestor at that mode -
            // recording the call without adding the entries modelled a mkdir
            // that creates nothing, and a later stat of what was just created
            // would wrongly come back null.
            mkdir: async (path, mode) => {
                created.push({ path, mode, kind: "dir" });
                for (let at = path; at !== "/" && at !== "."; at = at.slice(0, at.lastIndexOf("/")) || "/") {
                    entries[at] ??= dir(mode, euid);
                }
            },
            createFile: async (path, mode) => {
                created.push({ path, mode, kind: "file" });
            },
            euid,
        },
    };
}

/** Shorthand stat entries. */
function file(mode: number, uid: number): FileStatInfo {
    return { mode, uid, kind: "file" };
}

/** Shorthand directory stat entry. */
function dir(mode: number, uid: number): FileStatInfo {
    return { mode, uid, kind: "directory" };
}

/** Shorthand stat entry for anything that is neither a regular file nor a directory (symlink, fifo, device). */
function other(mode: number, uid: number): FileStatInfo {
    return { mode, uid, kind: "other" };
}

/** The explicit remote fixture. */
const EXPLICIT: ResolvedRemote = {
    kind: "explicit",
    restrictedShell: false,
    name: "example",
    host: "10.0.0.11",
    user: "backup",
    port: 22,
    identityFile: "/keys/id_ed25519",
    passphrase: { kind: "file", value: "/keys/id.pass" },
    knownHostsFile: "/cfg/known_hosts",
};

/** The alias remote fixture. */
const ALIAS: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "myserver", alias: "myserver" };

/** The input of `checkAll`. */
type FullInput = PermissionPreflightInput & { remotes: ResolvedRemote[] };

/** The whole matrix, as the engine runs it: backupkit's own files, then those of each remote. */
async function checkAll({ remotes, ...own }: FullInput, deps: PermissionDeps): Promise<void> {
    await checkFilePermissions(own, deps);
    for (const remote of remotes) {
        await checkRemoteFiles(remote, deps);
    }
}

/** A baseline input where every always-row passes for euid 501. */
function baseInput(remotes: ResolvedRemote[], loggingFile: string | null = null): FullInput {
    return {
        configFiles: ["/cfg/config.jsonc"],
        stateDir: "/state",
        runtimeDir: "/run/backupkit",
        remotes,
        loggingFile,
    };
}

/**
 * A stat table where every row of the full matrix passes for the given euid,
 * including the PARENT directory of every checked file (a writable parent is
 * itself a finding - see the parent-directory suite).
 */
function goodEntries(euid: number): Record<string, FileStatInfo> {
    return {
        "/": dir(0o755, 0),
        "/cfg": dir(0o755, euid),
        "/run": dir(0o755, 0),
        "/srv": dir(0o755, 0),
        "/keys": dir(0o700, euid),
        "/var/log/backupkit": dir(0o755, euid),
        "/cfg/config.jsonc": file(0o644, euid),
        "/state": dir(0o700, euid),
        "/run/backupkit": dir(0o700, euid),
        "/srv/backups": dir(0o755, euid),
        "/keys/id_ed25519": file(0o600, euid),
        "/keys/id_ed25519.pub": file(0o644, euid),
        "/keys/id.pass": file(0o600, euid),
        "/cfg/known_hosts": file(0o600, euid),
    };
}

/** The configured log path used by the logging suite. */
const LOG_PATH = "/var/log/backupkit/backupkit.log";

// The main one was checked and an included one was not: whoever could write that
// one chose `sshBin`, a program that backupkit runs, as root in the service.
describe("the real stat", () => {
    let dir: string;
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-stat-"));
    });
    afterEach(async () => {
        await chmod(join(dir, "shut"), 0o700).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
    });

    it("tells what is there, and null for what is not", async () => {
        const { stat } = defaultPermissionDeps();
        await writeFile(join(dir, "key"), "x", { mode: 0o600 });
        expect(await stat(join(dir, "key"))).toMatchObject({ mode: 0o600, kind: "file" });
        expect(await stat(dir)).toMatchObject({ kind: "directory" });
        expect(await stat("/dev/null")).toMatchObject({ kind: "other" });
        expect(await stat(join(dir, "none"))).toBeNull();
        expect(await stat(join(dir, "key", "below"))).toBeNull();
    });

    // "private key ... does not exist" about root's own key: a forgotten sudo made people create a second one.
    it.skipIf(process.getuid?.() === 0)("does not call something missing that this user may not see", async () => {
        const { stat } = defaultPermissionDeps();
        await mkdir(join(dir, "shut"), { mode: 0o000 });
        await expect(stat(join(dir, "shut", "key"))).rejects.toThrow(
            new SshError(`cannot look at ${dir}/shut/key: this user may not look in the folder it is in - run this with sudo, or as the user it belongs to`),
        );
        await symlink("loop", join(dir, "loop"));
        await expect(stat(join(dir, "loop"))).rejects.toThrow(/^cannot look at .*loop: .*ELOOP/);
    });
});

describe("checkFilePermissions - included config files", () => {
    it.each([
        ["the file is writable by others", { "/inc/base.jsonc": file(0o666, 501) }, /config file \/inc\/base\.jsonc is group\/other-writable/],
        ["its folder is", { "/inc": dir(0o777, 501) }, /\/inc/],
        ["another user owns it", { "/inc/base.jsonc": file(0o644, 502) }, /\/inc\/base\.jsonc is owned by uid 502/],
    ])("refuses when %s", async (_label, wrong, message) => {
        const input = { ...baseInput([]), configFiles: ["/cfg/config.jsonc", "/inc/base.jsonc"] };
        const good = { ...goodEntries(501), "/inc": dir(0o755, 501), "/inc/base.jsonc": file(0o644, 501) };
        await expect(checkAll(input, makeDeps(501, good).deps)).resolves.toBeUndefined();
        await expect(checkAll(input, makeDeps(501, { ...good, ...wrong }).deps)).rejects.toThrow(message);
    });
});

// `/Volumes/My Backups` is a good place, and the command said "chmod: /Volumes/My: No such file or directory".
describe("the command that puts it right", () => {
    it.each([
        ["a state directory", { stateDir: "/srv/My State" }, dir(0o755, 501), "chmod 700 '/srv/My State'"],
        ["a log file", { loggingFile: "/srv/My State" }, file(0o644, 501), "chmod 640 '/srv/My State'"],
        ["a log file others can write", { loggingFile: "/srv/My State" }, file(0o666, 501), "chmod 640 '/srv/My State'"],
    ])("can be pasted: %s", async (_label, input, info, command) => {
        const { deps } = makeDeps(501, { ...goodEntries(501), "/srv/My State": info });
        await expect(checkAll({ ...baseInput([]), ...input }, deps)).rejects.toThrow(`run: ${command}`);
    });

    it("can be pasted: a key", async () => {
        const { deps } = makeDeps(501, { ...goodEntries(501), "/keys/R&D": file(0o644, 501) });
        await expect(checkAll(baseInput([{ ...EXPLICIT, identityFile: "/keys/R&D" } as ResolvedRemote]), deps)).rejects.toThrow("run: chmod 600 '/keys/R&D'");
    });
});

describe("checkFilePermissions - passing matrices", () => {
    it.each([
        ["non-root", 501],
        ["root", 0],
    ])("full explicit matrix passes (%s)", async (_label, euid) => {
        const { deps, created } = makeDeps(euid, goodEntries(euid));
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
        expect(created).toEqual([]);
    });

    it("non-root euid accepts root-owned key, passphrase file, and config", async () => {
        const entries = goodEntries(501);
        entries["/cfg/config.jsonc"] = file(0o600, 0);
        entries["/keys/id_ed25519"] = file(0o600, 0);
        entries["/keys/id.pass"] = file(0o600, 0);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
    });

    it("creates runtimeDir and stateDir 0700 when absent", async () => {
        const entries = goodEntries(501);
        delete entries["/state"];
        delete entries["/run/backupkit"];
        const { deps, created } = makeDeps(501, entries);
        await checkAll(baseInput([EXPLICIT]), deps);
        expect(created).toEqual([
            { path: "/run/backupkit", mode: 0o700, kind: "dir" },
            { path: "/state", mode: 0o700, kind: "dir" },
        ]);
    });

    it("creates the dedicated known_hosts 0600 when absent", async () => {
        const entries = goodEntries(501);
        delete entries["/cfg/known_hosts"];
        const { deps, created } = makeDeps(501, entries);
        await checkAll(baseInput([EXPLICIT]), deps);
        expect(created).toEqual([{ path: "/cfg/known_hosts", mode: 0o600, kind: "file" }]);
    });

    it("missing .pub sidecar is fine (checked only when present)", async () => {
        const entries = goodEntries(501);
        delete entries["/keys/id_ed25519.pub"];
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
    });
});

describe("checkFilePermissions - failing rows", () => {
    it.each([
        ["config file group-writable", "/cfg/config.jsonc", file(0o664, 501), /group\/other-writable/],
        ["config file foreign-owned", "/cfg/config.jsonc", file(0o644, 777), /owned by uid 777/],
        ["runtime dir group-readable", "/run/backupkit", dir(0o750, 501), /group\/other-accessible/],
        ["runtime dir foreign-owned", "/run/backupkit", dir(0o700, 777), /owned by uid 777/],
        ["state dir other-accessible", "/state", dir(0o701, 501), /group\/other-accessible/],
        ["private key group-readable", "/keys/id_ed25519", file(0o640, 501), /group\/other-accessible/],
        ["private key foreign-owned", "/keys/id_ed25519", file(0o600, 777), /owned by uid 777/],
        ["private key a directory", "/keys/id_ed25519", dir(0o700, 501), /not a regular file/],
        ["pub sidecar other-writable", "/keys/id_ed25519.pub", file(0o646, 501), /group\/other-writable/],
        // The engine prints the .pub content as the archive server's
        // authorized_keys line: a foreign-owned sidecar installs a foreign key.
        ["pub sidecar foreign-owned", "/keys/id_ed25519.pub", file(0o644, 777), /public key .* owned by uid 777/],
        ["passphrase file world-readable", "/keys/id.pass", file(0o604, 501), /group\/other-accessible/],
        ["passphrase file foreign-owned", "/keys/id.pass", file(0o600, 777), /owned by uid 777/],
        ["known_hosts group-writable", "/cfg/known_hosts", file(0o620, 501), /group\/other-writable/],
        ["known_hosts a directory", "/cfg/known_hosts", dir(0o700, 501), /not a regular file/],
        // A foreign-owned known_hosts pins a host key of the attacker's
        // choosing, and StrictHostKeyChecking=yes then accepts the MITM.
        ["known_hosts foreign-owned", "/cfg/known_hosts", file(0o600, 777), /known_hosts .* owned by uid 777/],
    ])("fails hard on %s", async (_label, path, info, message) => {
        const entries = goodEntries(501);
        entries[path] = info;
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(message);
    });

    // The advice was "chmod 600", of a file that everybody may read, and then it had an "invalid format".
    it("says that a key is the public half, before anything about its mode", async () => {
        for (const mode of [0o644, 0o600]) {
            const { deps } = makeDeps(501, { ...goodEntries(501), "/keys/id_ed25519.pub": file(mode, 501) });
            await expect(checkAll(baseInput([{ ...EXPLICIT, identityFile: "/keys/id_ed25519.pub" }]), deps)).rejects.toThrowError(
                /\/keys\/id_ed25519\.pub is the public half of a key - name the private one, most likely \/keys\/id_ed25519$/,
            );
        }
    });

    // Intentional exception (security invariant 8): a root process (euid 0) can
    // read/write/chown any file, so requiring files be chown'd to root is pure
    // friction. Ownership is waived for root; the MODE check still runs. These
    // two tests LOCK that - a revert to a "root must own it" rule turns the first
    // red. Do not delete them to make an audit "pass".
    it("root (euid 0) accepts a foreign-owned key, config, and stateDir (mode still enforced)", async () => {
        const entries = goodEntries(0);
        // Everything owned by the operator's normal user (501), not root, good modes.
        entries["/keys/id_ed25519"] = file(0o600, 501);
        entries["/keys/id_ed25519.pub"] = file(0o644, 501);
        entries["/keys/id.pass"] = file(0o600, 501);
        entries["/cfg/config.jsonc"] = file(0o644, 501);
        entries["/cfg/known_hosts"] = file(0o600, 501);
        entries["/state"] = dir(0o700, 501);
        entries["/run/backupkit"] = dir(0o700, 501);
        entries["/srv/backups"] = dir(0o755, 501);
        const { deps } = makeDeps(0, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
    });

    it("root (euid 0) still fails closed on a permissive MODE (ownership waived, mode is not)", async () => {
        const entries = goodEntries(0);
        entries["/keys/id_ed25519"] = file(0o640, 501); // group-readable: leaks to other users
        const { deps } = makeDeps(0, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(/group\/other-accessible/);
    });

    it.each([
        ["config file", "/cfg/config.jsonc", /config file .* does not exist/],
        ["private key", "/keys/id_ed25519", /private key .* does not exist/],
        ["passphrase file", "/keys/id.pass", /passphrase file .* does not exist/],
    ])("fails when the %s is missing", async (_label, path, message) => {
        const entries = goodEntries(501);
        delete entries[path];
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(message);
    });
});

describe("checkFilePermissions - alias scoping", () => {
    it("alias config skips every explicit-only row but still checks config and dirs", async () => {
        // Only backupkit-owned rows exist in the stat table: an alias config
        // must never stat keys, passphrase files, or known_hosts.
        const statted: string[] = [];
        const entries: Record<string, FileStatInfo> = {
            "/": dir(0o755, 0),
            "/cfg": dir(0o755, 501),
            "/run": dir(0o755, 0),
            "/cfg/config.jsonc": file(0o644, 501),
            "/state": dir(0o700, 501),
            "/run/backupkit": dir(0o700, 501),
        };
        const deps: PermissionDeps = {
            stat: async (path) => {
                statted.push(path);
                return entries[path] ?? null;
            },
            mkdir: async () => {},
            createFile: async () => {},
            euid: 501,
        };
        await expect(checkAll(baseInput([ALIAS]), deps)).resolves.toBeUndefined();
        // The parent-directory rows are always-rows too; what alias mode must
        // never touch is /keys/*, the passphrase file, or a known_hosts.
        expect([...new Set(statted)].sort()).toEqual([
            "/",
            "/cfg",
            "/cfg/config.jsonc",
            "/run",
            "/run/backupkit",
            "/state",
        ]);
    });

    it("alias mode still fails closed on backupkit's own files", async () => {
        const { deps } = makeDeps(501, {
            "/": dir(0o755, 0),
            "/cfg": dir(0o755, 501),
            "/run": dir(0o755, 0),
            "/cfg/config.jsonc": file(0o666, 501),
            "/state": dir(0o700, 501),
            "/run/backupkit": dir(0o700, 501),
        });
        await expect(checkAll(baseInput([ALIAS]), deps)).rejects.toThrowError(/group\/other-writable/);
    });
});

describe("checkFilePermissions - parent directories", () => {
    // A 0600 file inside a world-writable directory is not protected at all:
    // any local user can unlink it and drop their own file in its place, so the
    // parent's mode is part of every checked file's security, not a nicety.
    it.each([
        ["config file", "/cfg", /the directory holding the config file, \/cfg is group\/other-writable/],
        ["private key", "/keys", /the directory holding the private key, \/keys is group\/other-writable/],
        ["runtime dir", "/run", /the directory holding the runtime dir, \/run is group\/other-writable/],
        ["state dir", "/", /the directory holding the state dir, \/ is group\/other-writable/],
    ])("fails when the %s's parent is group/other-writable", async (_label, parent, message) => {
        const entries = goodEntries(501);
        entries[parent] = dir(0o777, 0);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(message);
    });

    // A directory's OWNER has full write+unlink rights over every child name
    // regardless of its mode, which is exactly the capability this rule exists to
    // deny. `requireOwner` was null on every directory row, so /opt/bk owned by
    // uid 1000 at mode 0700 holding a root-owned 0600 key PASSED the preflight.
    it.each([
        ["config file", "/cfg", /the directory holding the config file, \/cfg is owned by uid 1000/],
        ["private key", "/keys", /the directory holding the private key, \/keys is owned by uid 1000/],
        ["runtime dir", "/run", /the directory holding the runtime dir, \/run is owned by uid 1000/],
        ["state dir", "/", /the directory holding the state dir, \/ is owned by uid 1000/],
    ])("fails when the %s's parent is owned by another uid", async (_label, parent, message) => {
        const entries = goodEntries(501);
        entries[parent] = dir(0o700, 1000);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(message);
    });

    it("the passphrase file's own parent is checked when it differs from the key's", async () => {
        const entries = goodEntries(501);
        entries["/secrets"] = dir(0o775, 501);
        entries["/secrets/id.pass"] = file(0o600, 501);
        const remote: ResolvedRemote = { ...EXPLICIT, passphrase: { kind: "file", value: "/secrets/id.pass" } };
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([remote]), deps)).rejects.toThrowError(
            /the directory holding the passphrase file, \/secrets is group\/other-writable/,
        );
    });

    it("the known_hosts parent is checked BEFORE the file is created, so no file lands in a writable dir", async () => {
        const entries = goodEntries(501);
        entries["/hosts"] = dir(0o757, 501);
        const remote: ResolvedRemote = { ...EXPLICIT, knownHostsFile: "/hosts/known_hosts" };
        const { deps, created } = makeDeps(501, entries);
        await expect(checkAll(baseInput([remote]), deps)).rejects.toThrowError(
            /the directory holding the known_hosts, \/hosts is group\/other-writable/,
        );
        expect(created).toEqual([]);
    });

    // backupkit's OWN private directories are CREATED, then their parent is
    // judged. The default runtime dir for a non-root user is `~/.backupkit/run`,
    // and `~/.backupkit` exists on no fresh machine - checking the parent first
    // made the FIRST command any user ever ran die on "~/.backupkit does not
    // exist", a directory they never chose. Nothing else catches this: every
    // other fixture pre-creates the parent.
    it("creates its own runtime/state dirs when their parent does not exist yet", async () => {
        const entries = goodEntries(501);
        delete entries["/run"];
        delete entries["/run/backupkit"];
        delete entries["/state"];
        const { deps, created } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
        expect(created).toEqual([
            { path: "/run/backupkit", mode: 0o700, kind: "dir" },
            { path: "/state", mode: 0o700, kind: "dir" },
        ]);
    });

    // ...but a parent that ALREADY exists and is group/other-writable still
    // fails: creating a 0700 directory inside it stores nothing, and the check
    // that follows is the same one as before.
    it("still refuses a pre-existing world-writable parent for a dir it creates", async () => {
        const entries = goodEntries(501);
        delete entries["/run/backupkit"];
        entries["/run"] = dir(0o777, 0);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(
            /the directory holding the runtime dir, \/run is group\/other-writable/,
        );
    });

    it("a missing parent directory fails closed", async () => {
        const entries = goodEntries(501);
        delete entries["/keys"];
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(
            /the directory holding the private key does not exist: \/keys/,
        );
    });

    it("a parent that is not a directory fails closed", async () => {
        const entries = goodEntries(501);
        entries["/keys"] = file(0o600, 501);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).rejects.toThrowError(
            /the directory holding the private key is not a directory: \/keys/,
        );
    });

    it("a group-READABLE (not writable) parent is fine - only unlink rights matter", async () => {
        const entries = goodEntries(501);
        entries["/keys"] = dir(0o750, 501);
        entries["/cfg"] = dir(0o755, 501);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
    });

    it("a root-owned parent is accepted for a non-root euid (packaged /etc layout)", async () => {
        const entries = goodEntries(501);
        entries["/cfg"] = dir(0o755, 0);
        entries["/keys"] = dir(0o755, 0);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT]), deps)).resolves.toBeUndefined();
    });
});

describe("checkDestinationRoot", () => {
    it("accepts a safe root, and for root (euid 0) one that a user owns", async () => {
        await expect(checkDestinationRoot("/srv/backups", makeDeps(501, goodEntries(501)).deps)).resolves.toBeUndefined();
        const entries = { ...goodEntries(0), "/srv/backups": dir(0o755, 501) };
        await expect(checkDestinationRoot("/srv/backups", makeDeps(0, entries).deps)).resolves.toBeUndefined();
    });

    it.each([
        ["other-writable", { "/srv/backups": dir(0o757, 501) }, /destination root .* is group\/other-writable/],
        ["a file", { "/srv/backups": file(0o644, 501) }, /not a directory/],
        // Demonstrated gap: /srv/archive uid 1000 mode 0755 passed, and its owner
        // can unlink or replace every snapshot directory under it.
        ["owned by another uid, even at mode 0755", { "/srv/backups": dir(0o755, 1000) }, /destination root \/srv\/backups is owned by uid 1000/],
        // The archive root's parent decides who may rename the whole archive away.
        ["in a writable parent", { "/srv": dir(0o777, 0) }, /the directory holding the destination root, \/srv is group\/other-writable/],
        ["in another uid's parent", { "/srv": dir(0o700, 1000) }, /the directory holding the destination root, \/srv is owned by uid 1000/],
    ])("refuses a root that is %s", async (_label, over, message) => {
        const { deps } = makeDeps(501, { ...goodEntries(501), ...over });
        await expect(checkDestinationRoot("/srv/backups", deps)).rejects.toThrowError(message);
    });

    // rsync gives the copy of a mirror the mode of the source, until the run ends. After a power cut every run was refused.
    it("a mode that a run of this mirror gave it is no reason to refuse, and an owner still is", async () => {
        const root = (mode: number, uid = 501) => makeDeps(501, { ...goodEntries(501), "/srv/backups": dir(mode, uid) }).deps;
        await expect(checkDestinationRoot("/srv/backups", root(0o775), async () => true)).resolves.toBeUndefined();
        await expect(checkDestinationRoot("/srv/backups", root(0o775), async () => false)).rejects.toThrowError(/group\/other-writable \(mode 775\)/);
        await expect(checkDestinationRoot("/srv/backups", root(0o775, 1000), async () => true)).rejects.toThrowError(/owned by uid 1000/);
        // It is not asked for nothing: that takes a look at the reports.
        await checkDestinationRoot("/srv/backups", root(0o755), () => Promise.reject(new Error("asked")));
    });

    // With the disk not mounted, a folder made here is a second archive on the
    // system disk.
    it("refuses a missing root, names the disk, and never creates it", async () => {
        const entries = goodEntries(501);
        delete entries["/srv/backups"];
        const { deps } = makeDeps(501, entries);
        const made: string[] = [];
        const spied = { ...deps, mkdir: async (path: string) => void made.push(path) };
        await expect(checkDestinationRoot("/srv/backups", spied)).rejects.toThrowError(
            /destination root \/srv\/backups does not exist - plug in or mount its disk/,
        );
        expect(made).toEqual([]);
    });
});

describe("checkFilePermissions - logging.file", () => {
    // The daemon appends to this path as root with a symlink-following
    // appendFileSync and the default mode: without a row here it is the one
    // root-written file outside the whole matrix.
    it("loggingFile null skips the rows entirely", async () => {
        const statted: string[] = [];
        const entries = goodEntries(501);
        const deps: PermissionDeps = {
            stat: async (path) => {
                statted.push(path);
                return entries[path] ?? null;
            },
            mkdir: async () => {},
            createFile: async () => {},
            euid: 501,
        };
        await expect(checkAll(baseInput([EXPLICIT], null), deps)).resolves.toBeUndefined();
        expect(statted).not.toContain(LOG_PATH);
        expect(statted).not.toContain("/var/log/backupkit");
    });

    it("an absent log file with a sane directory passes and is NEVER created", async () => {
        const { deps, created } = makeDeps(501, goodEntries(501));
        await expect(checkAll(baseInput([EXPLICIT], LOG_PATH), deps)).resolves.toBeUndefined();
        expect(created).toEqual([]);
    });

    // 0640 is the floor, not 0600, because rotation tools commonly recreate
    // a log as 640 - anything stricter would fail every preflight after the
    // first rotation.
    it("an existing 0640 log file owned by euid passes", async () => {
        const entries = goodEntries(501);
        entries[LOG_PATH] = file(0o640, 501);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT], LOG_PATH), deps)).resolves.toBeUndefined();
    });

    it("an existing root-owned 0600 log file passes for a non-root euid", async () => {
        const entries = goodEntries(501);
        entries[LOG_PATH] = file(0o600, 0);
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT], LOG_PATH), deps)).resolves.toBeUndefined();
    });

    // backupkit CREATES this file 0600 and then appends target names, remote
    // names, jail roots and private-key paths to it. A pre-existing 0644 log was
    // accepted and appended to forever, so every local user could read all of
    // that - the accepted state must never be weaker than the state we produce.
    it.each([
        ["world-readable (0644)", file(0o644, 501)],
        ["other-readable only (0604)", file(0o604, 501)],
        ["group-executable (0650)", file(0o650, 501)],
    ])("fails on a pre-existing %s log file", async (_label, info) => {
        const entries = goodEntries(501);
        entries[LOG_PATH] = info;
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT], LOG_PATH), deps)).rejects.toThrowError(
            /log file .* is group\/other-accessible/,
        );
    });

    it.each([
        ["log directory missing", "/var/log/backupkit", null, /the directory holding the log file does not exist: \/var\/log\/backupkit/],
        [
            "log directory group/other-writable",
            "/var/log/backupkit",
            dir(0o777, 0),
            /the directory holding the log file, \/var\/log\/backupkit is group\/other-writable/,
        ],
        ["log directory is a file", "/var/log/backupkit", file(0o644, 501), /the directory holding the log file is not a directory: .*/],
        ["log file group-writable", LOG_PATH, file(0o664, 501), /log file .* is group\/other-accessible/],
        ["log file that only its group may write", LOG_PATH, file(0o620, 501), /log file .* is group\/other-accessible/],
        ["log file foreign-owned", LOG_PATH, file(0o644, 777), /log file .* owned by uid 777/],
        ["log file is a symlink or fifo", LOG_PATH, other(0o644, 501), /log file .* is not a regular file/],
        ["log file is a directory", LOG_PATH, dir(0o755, 501), /log file .* is not a regular file/],
    ])("fails hard on %s", async (_label, path, info: FileStatInfo | null, message) => {
        const entries = goodEntries(501);
        if (info === null) {
            delete entries[path];
        } else {
            entries[path] = info;
        }
        const { deps } = makeDeps(501, entries);
        await expect(checkAll(baseInput([EXPLICIT], LOG_PATH), deps)).rejects.toThrowError(message);
    });
});
