/**
 * Two spellings of one folder. The config check compares how destinations are
 * written; a symlink, a bind mount, or upper and lower case hid from it that a
 * mirror wrote into another target's archive. The mirror then deleted every
 * snapshot there and reported a success. The same for a mirror over the config,
 * the state or the keys of backupkit itself.
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedConfig, ResolvedTarget } from "../../config/types.js";
import { exec } from "../../exec/exec.js";
import { SshError } from "../../shared/errors.js";
import { checkPlace, checkServerPlace, holds, keepsNumbers, placeOf, remoteIdentity } from "../internal/places.js";
import { captureLogger, makeConfig, makeKit, makeRemote, makeTarget, type KitFixture } from "./fakes.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, statfs: vi.fn(real.statfs) };
});

/** A mirror target into `path`. */
function mirror(name: string, path: string, over: Partial<ResolvedTarget> = {}): ResolvedTarget {
    return makeTarget({ name, mode: "mirror", destination: path, dst: { kind: "local", path }, ...over });
}

describe("keepsNumbers", () => {
    afterEach(() => vi.restoreAllMocks());

    // A Mac gives APFS another number after another start, and here HFS+ had 0x19 where every table says 0x11.
    it.each<{ platform: NodeJS.Platform; name: string; type: number; files: number; says: boolean }>([
        { platform: "darwin", name: "APFS", type: 0x1c, files: 606040, says: true },
        { platform: "darwin", name: "HFS+", type: 0x19, files: 4294967279, says: true },
        { platform: "darwin", name: "exFAT", type: 0x18, files: 1, says: false },
        { platform: "darwin", name: "FAT", type: 0x18, files: 0, says: false },
        { platform: "darwin", name: "a share", type: 0x1e, files: 65535, says: false },
        { platform: "linux", name: "ext4", type: 0xef53, files: 1000, says: true },
        { platform: "linux", name: "XFS", type: 0x58465342, files: 1000, says: true },
        { platform: "linux", name: "Btrfs", type: 0x9123683e, files: 0, says: true },
        { platform: "linux", name: "ZFS", type: 0x2fc12fc1, files: 1000, says: true },
        { platform: "linux", name: "exFAT", type: 0x2011bab0, files: 0, says: false },
        { platform: "linux", name: "NFS", type: 0x6969, files: 4294967279, says: false },
        { platform: "freebsd", name: "anything", type: 0xef53, files: 1000, says: false },
    ])("$platform, $name: $says", async ({ platform, type, files, says }) => {
        vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        const real = vi.mocked(statfs).getMockImplementation() as typeof statfs;
        vi.mocked(statfs).mockImplementation((async (path: string) => (path === "/" ? { type: 0x1c, files: 9 } : { type, files })) as unknown as typeof statfs);
        try {
            expect(await keepsNumbers("/copy")).toBe(says);
        } finally {
            vi.mocked(statfs).mockImplementation(real);
        }
    });

    it.runIf(process.platform === "darwin")("the disk of this Mac does", async () => {
        expect(await keepsNumbers(tmpdir())).toBe(true);
    });

    it("cannot say it of a folder that is not there", async () => {
        await expect(keepsNumbers("/no/such/folder")).rejects.toThrow("ENOENT");
    });
});

describe("placeOf and holds", () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-places-"));
        await mkdir(join(root, "a", "b"), { recursive: true });
        await mkdir(join(root, "ab"));
        await symlink(join(root, "a"), join(root, "link"));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it.each([
        ["a", "a", true],
        ["a", "a/b", true],
        ["a", "link", true],
        ["link", "a", true],
        ["a", "link/b", true],
        ["link", "a/b", true],
        ["a/b", "a", false],
        // A name that begins with the other one is another folder.
        ["a", "ab", false],
        ["a", "gone", false],
        ["gone", "a", false],
        ["gone", "gone", false],
    ])("%s holds %s: %s", async (outer, inner, expected) => {
        expect(holds(await placeOf(join(root, outer)), await placeOf(join(root, inner)))).toBe(expected);
    });

    it("knows a folder under another case, on a disk that takes both", async () => {
        const same = existsSync(join(root, "A"));
        expect(holds(await placeOf(join(root, "a")), await placeOf(join(root, "A", "B")))).toBe(same);
    });

    it("ends at the root of the disk", async () => {
        expect(await placeOf("/")).toHaveLength(1);
        expect(holds(await placeOf("/"), await placeOf(root))).toBe(true);
    });
});

describe("a destination that is another target's folder under a second name", () => {
    const fixtures: KitFixture[] = [];

    afterEach(async () => {
        for (const { root } of fixtures.splice(0)) {
            await rm(root, { recursive: true, force: true });
        }
    });

    /** `web`, which has a snapshot, and a mirror `clone` into what `at` makes of the kit's root. */
    async function pair(at: (root: string) => Promise<string>, over: Partial<ResolvedTarget> = {}): Promise<KitFixture & { ran: string[] }> {
        const ran: string[] = [];
        const { log } = captureLogger("error");
        const fixture = await makeKit({
            extraTargets: async (root) => {
                await mkdir(join(root, "archive", "2026-08-01T120000Z"), { recursive: true });
                return [mirror("clone", await at(root), over)];
            },
            deps: {
                logger: log,
                transfer: async (params) => {
                    ran.push(params.spec.dst.path);
                    throw new Error("no transfer may start");
                },
            },
        });
        fixtures.push(fixture);
        return { ...fixture, ran };
    }

    /** The archive, through a symlink. */
    const linked = async (root: string): Promise<string> => {
        await symlink(join(root, "archive"), join(root, "link"));
        return join(root, "link");
    };

    it.each([
        { label: "the same", at: linked, says: "are the same folder on the disk" },
        {
            label: "a folder around it",
            at: async (root: string) => {
                await symlink(root, join(root, "link"));
                return join(root, "link");
            },
            says: "lie one inside the other on the disk",
        },
        {
            label: "a folder in it",
            at: async (root: string) => {
                await mkdir(join(root, "archive", "in"));
                return join(await linked(root), "in");
            },
            says: "lie one inside the other on the disk",
        },
    ])("is refused for both targets, before anything is written: $label", async ({ at, says }) => {
        const fixture = await pair(at);
        for (const options of [{ force: true }, { force: true, dryRun: true }, {}]) {
            const { targets } = await fixture.kit.run(options);
            expect(targets.map((t) => [t.target, t.status])).toEqual(
                // The passes before left a wait after a failure, without --force.
                [["web", options.force === true ? "failed" : "skipped"], ["clone", options.force === true ? "failed" : "skipped"]],
            );
            expect(targets.every((t) => t.error?.includes(says))).toBe(true);
        }
        expect(fixture.ran).toEqual([]);
        expect(await readdir(join(fixture.destination))).toContain("2026-08-01T120000Z");
        await expect(fixture.kit.prune({ targets: ["web"], force: true })).rejects.toThrow(says);
        const { ok, errors } = await fixture.kit.check();
        expect(ok).toBe(false);
        expect(errors.filter((error) => error.includes(says)).map((error) => error.split(":")[0])).toEqual(["target web", "target clone"]);
        expect((await fixture.kit.status()).map((row) => row.lastResult)).toEqual(["failed", "failed"]);
    });

    it("counts a disabled target: its archive is there all the same", async () => {
        const fixture = await pair(linked, { enabled: false });
        expect((await fixture.kit.run({ force: true })).targets).toMatchObject([{ target: "web", status: "failed", reason: "destination-unavailable" }]);
    });

    it("leaves the other target alone while the folder is not there", async () => {
        const fixture = await pair(async (root) => join(root, "usb"));
        await rm(join(fixture.root, "usb"), { recursive: true });
        await symlink(join(fixture.root, "not-mounted"), join(fixture.root, "usb"));
        const { targets } = await fixture.kit.run({ force: true });
        expect(fixture.ran).toHaveLength(1);
        expect(targets[1].error).toContain("does not exist - plug in or mount its disk");
    });

    it("does not compare with a folder on a server", async () => {
        const fixture = await pair(async (root) => join(root, "archive"), {
            direction: "push",
            dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "nas", alias: "nas" }, path: "/" },
        });
        await fixture.kit.run({ targets: ["web"], force: true });
        expect(fixture.ran).toHaveLength(1);
    });
});

// The same on a server, which a push writes to. There "/backups/web" and
// "/backups/link" went by their names only, and the mirror deleted the archive.
describe("two push destinations on one server", () => {
    const fixtures: KitFixture[] = [];

    afterEach(async () => {
        for (const { root } of fixtures.splice(0)) {
            await rm(root, { recursive: true, force: true });
        }
    });

    /** Runs the command that ssh is given here, as a server does: this disk is the server. */
    const SERVER = 'for last; do :; done; echo "$last" >> asked; exec sh -c "$last"';

    /**
     * `web`, which pushes to `<root>/server/web`, where a snapshot is, and the
     * mirror `clone`, which pushes to `<root>/server/link`, a symlink to it.
     */
    async function pair(over: Partial<ResolvedTarget> = {}, ssh = SERVER, remote: object = {}): Promise<KitFixture & { ran: string[]; asked: () => boolean }> {
        const ran: string[] = [];
        const fixture = await makeKit({
            remote: "dst",
            ssh,
            target: { jail: false },
            extraTargets: async (root) => {
                await mkdir(join(root, "server", "web", "2026-08-01T120000Z"), { recursive: true });
                await symlink(join(root, "server", "web"), join(root, "server", "link"));
                const srv = { ...(await makeRemote(root)), ...remote };
                return [mirror("clone", "", { direction: "push", jail: false, dst: { kind: "remote", remote: srv, path: join(root, "server", "link") }, ...over })];
            },
            deps: {
                logger: captureLogger("error").log,
                loadKeysFn: async () => ({ sock: null, failures: new Map() }),
                probeRemote: async () => "3.2.7",
                transfer: async (params) => {
                    ran.push(params.spec.dst.path);
                    throw new Error("no transfer may start");
                },
            },
        });
        fixtures.push(fixture);
        fixture.target.dst.path = join(fixture.root, "server", "web");
        return { ...fixture, ran, asked: () => existsSync(join(fixture.root, "asked")) && readFileSync(join(fixture.root, "asked"), "utf8").includes("for root;") };
    }

    it("are refused for both targets when they are one folder, by every verb, before anything is written", async () => {
        const { kit, ran, root } = await pair();
        const says = `the destinations of target web (${root}/server/web) and target clone (${root}/server/link) are the same folder on the disk`;
        const { targets } = await kit.run({ force: true });
        expect(targets).toMatchObject([
            { target: "web", status: "failed", reason: "destination-unavailable", error: expect.stringContaining(says) },
            { target: "clone", status: "failed", reason: "destination-unavailable", error: expect.stringContaining("are the same folder on the disk") },
        ]);
        await expect(kit.prune({ targets: ["web"], force: true })).rejects.toThrow(says);
        await expect(kit.listSnapshots({ targets: ["web"] })).rejects.toThrow(says);
        const { errors } = await kit.check();
        expect(errors.filter((error) => error.includes("same folder")).map((error) => error.split(":")[0])).toEqual(["target web", "target clone"]);
        expect(ran).toEqual([]);
        expect(await readdir(join(root, "server", "web"))).toEqual(["2026-08-01T120000Z"]);
    });

    it.each([
        ["disabled", { enabled: false }],
        ["jailed", { jail: true }],
    ])("counts one that is %s: its archive is there all the same", async (_label, over) => {
        const { kit } = await pair(over);
        expect((await kit.run({ targets: ["web"], force: true })).targets).toMatchObject([{ status: "failed", error: expect.stringContaining("are the same folder") }]);
    });

    // The jail lets no such command through, and an account of its own can have a "/" of its own.
    it("are not asked about for a jailed target, nor when the other one uses another account", async () => {
        const [jailed, other] = [await pair(), await pair({}, SERVER, { user: "other" })];
        jailed.target.jail = true;
        for (const { kit, target, asked, ran } of [jailed, other]) {
            target.mode = "mirror";
            await kit.run({ targets: ["web"], force: true });
            expect({ asked: asked(), transfers: ran.length }).toEqual({ asked: false, transfers: 1 });
        }
    });

    it.each([
        ["has no stat", 'for last; do :; done; PATH=/nowhere; eval "$last"'],
        ["takes no such command", 'echo "Command not found. Try: help"; exit 1'],
    ])("stop no backup on a server that %s", async (_label, ssh) => {
        const { kit, target, ran } = await pair({}, ssh);
        target.mode = "mirror";
        target.retry = { ...target.retry, attempts: 1 };
        await kit.run({ targets: ["web"], force: true });
        expect(ran).toHaveLength(1);
    }, 30_000);

    // Going on after a drop of a moment left the mirror unchecked, and with a
    // server that is away every wait and every warning came twice.
    it("a server that cannot be reached then ends the run, as the server's problem", async () => {
        const { kit, target, ran, root } = await pair({}, 'echo x >> asked; echo "Permission denied (publickey)." >&2; exit 255');
        target.mode = "mirror";
        const { targets } = await kit.run({ targets: ["web"], force: true });
        expect(targets).toMatchObject([{ status: "failed", reason: "remote-unavailable", error: expect.stringContaining("refused the SSH key") }]);
        expect(ran).toEqual([]);
        expect(readFileSync(join(root, "asked"), "utf8")).toBe("x\n");
    });

    it("a server that did not answer before is not asked", async () => {
        const { kit, asked } = await pair();
        const { deps } = kit as unknown as { deps: { probeRemote: unknown } };
        deps.probeRemote = async () => {
            throw new Error("no answer");
        };
        expect((await kit.check()).errors.filter((error) => error.startsWith("target web"))).toEqual([]);
        expect((await kit.run({ targets: ["web"], force: true })).targets).toMatchObject([{ status: "failed", reason: "remote-unavailable" }]);
        expect(asked()).toBe(false);
    });

    // sshd uses the first line with a key. Both lines had the same one, so the second target was never backed up, and `check` passed.
    it("`check` says it once for each, and makes nothing in the folder of the other one", async () => {
        const { kit, root } = await pair({ mode: "snapshot", src: { kind: "local", path: "/" } });
        const clone = (kit as unknown as { config: { targets: ResolvedTarget[] } }).config.targets[1];
        Object.assign(clone, { dst: { ...clone.dst, path: join(root, "server", "link", "new") } });
        await mkdir(join(root, "server", "web", "new"));
        const errors = (await kit.check()).errors.filter((error) => error.startsWith("target"));
        expect(errors.map((error) => error.split(":")[0])).toEqual(["target web", "target clone"]);
        expect(readFileSync(join(root, "asked"), "utf8")).not.toContain("mkdir");
    });

    describe("in the push jail", () => {
        /** The jail, for the folder of `web`, whatever target logs in. */
        const JAIL = `for last; do :; done; SSH_ORIGINAL_COMMAND="$last" exec /bin/sh '${fileURLToPath(new URL("../../snapshots/internal/backupkit-remote.sh", import.meta.url))}' "$PWD/server/web"`;
        const jailed = { mode: "snapshot" as const, jail: true };

        it("`check` fails for the target that the jail turns away, and names the cause that they share a key", async () => {
            const { kit, target, root } = await pair({ ...jailed, src: { kind: "local", path: "/" } }, JAIL);
            target.jail = true;
            const { ok, errors, jailLines } = await kit.check();
            expect(ok).toBe(false);
            // It has no .pub here either.
            expect(errors.filter((error) => error.startsWith("target"))).toEqual([expect.stringMatching(/^target clone: .*jail REFUSED this command.*each push target needs its own key/)]);
            expect(jailLines.map(({ target: name, sharesKeyWith }) => [name, sharesKeyWith])).toEqual([["web", ["clone"]], ["clone", ["web"]]]);
            // A question, and nothing else.
            expect(await readdir(join(root, "server"))).toEqual(["link", "web"]);
        });

        // `web` in the jail, and a mirror to the same server, which cannot be: with one key every run of the mirror
        // was refused, and `check` had passed without a word.
        it.each(["push", "pull"] as const)("a %s that is not to be jailed is turned away as well when it uses that key", async (direction) => {
            const { kit, target, root } = await pair({ mode: "mirror", jail: false, src: { kind: "local", path: "/" } }, JAIL);
            target.jail = true;
            const clone = (kit as unknown as { config: { targets: ResolvedTarget[] } }).config.targets[1];
            if (direction === "pull") {
                const path = join(root, "pulled");
                await mkdir(path, { mode: 0o700 });
                Object.assign(clone, { direction, src: clone.dst, dst: { kind: "local", path }, destination: path });
            }
            const { errors, jailLines } = await kit.check();
            expect(errors.filter((error) => error.startsWith("target"))).toEqual([expect.stringMatching(/^target clone: .*jail REFUSED this command/)]);
            expect(jailLines.map(({ target: name, sharesKeyWith }) => [name, sharesKeyWith])).toEqual([["web", ["clone"]]]);
        });

        it("without any jail there is nothing to say", async () => {
            const { kit, target } = await pair({ mode: "mirror", jail: false, src: { kind: "local", path: "/" } }, 'for last; do :; done; case "$last" in *mkdir*|*rm*|*ls*) exit 0 ;; esac; exit 1');
            target.jail = false;
            const { errors, jailLines } = await kit.check();
            expect({ errors, jailLines }).toEqual({ errors: [], jailLines: [] });
        });

        it("a disabled one is not asked about", async () => {
            const { kit, target } = await pair({ ...jailed, enabled: false }, JAIL);
            target.jail = true;
            expect((await kit.check()).errors.filter((error) => error.startsWith("target"))).toEqual([]);
        });

        it("one that is allowed in, or whose folder is not there yet, is fine", async () => {
            const { kit, target, root } = await pair({ enabled: false }, JAIL);
            target.jail = true;
            await rm(join(root, "server", "web"), { recursive: true });
            expect((await kit.check()).errors.filter((error) => error.startsWith("target"))).toEqual([]);
        });

        it("a connection that is refused is said for that target", async () => {
            const { kit, target } = await pair({ enabled: false }, 'echo "Permission denied (publickey)." >&2; exit 255');
            target.jail = true;
            expect((await kit.check()).errors).toContainEqual(expect.stringMatching(/^target web: .*refused the SSH key/));
        });

        it("another account, or another key, shares nothing", async () => {
            for (const remote of [{ user: "other" }, { host: "other.test" }]) {
                const { kit, target } = await pair({ ...jailed, enabled: false }, JAIL, remote);
                target.jail = true;
                expect((await kit.check()).jailLines.map((line) => line.sharesKeyWith)).toEqual([[], []]);
            }
            const { kit, target, root } = await pair({ ...jailed, enabled: false }, JAIL);
            target.jail = true;
            const key = join(root, "other.key");
            const { dst } = (kit as unknown as { config: { targets: ResolvedTarget[] } }).config.targets[1];
            (dst as { remote: { identityFile: string } }).remote.identityFile = key;
            const own = (target.dst as { remote: { identityFile: string } }).remote.identityFile;
            await writeFile(`${own}.pub`, "ssh-ed25519 AAAA me@one\n");
            await writeFile(`${key}.pub`, "ssh-ed25519 BBBB me@one\n");
            expect((await kit.check()).jailLines.map((line) => line.sharesKeyWith)).toEqual([[], []]);
            // The same key under another name, with another comment.
            await writeFile(`${key}.pub`, "ssh-ed25519  AAAA me@two\n");
            expect((await kit.check()).jailLines.map((line) => line.sharesKeyWith)).toEqual([["clone"], ["web"]]);
        });
    });

    describe("checkServerPlace", () => {
        let root: string;

        beforeEach(async () => {
            root = await mkdtemp(join(tmpdir(), "backupkit-places-"));
            await mkdir(join(root, "a dir", "in"), { recursive: true });
            await mkdir(join(root, "b"));
            await symlink(join(root, "a dir"), join(root, "link"));
        });

        afterEach(async () => {
            await rm(root, { recursive: true, force: true });
        });

        /** Compare the destinations `one` and `two`, in `root`, on a server that answers with what `reply` makes of the real answer. */
        async function compare(one: string, two: string, reply = (stdout: string) => stdout): Promise<string[]> {
            const { log, lines } = captureLogger("debug");
            const remote = await makeRemote(root);
            const [first, second] = [one, two].map((path, i) => mirror(`t${i}`, "", { dst: { kind: "remote", remote, path: join(root, path) } }));
            await checkServerPlace(
                first,
                makeConfig({ configPath: "", stateDir: "", targets: [first, second] }),
                async ([bin, ...args]) => {
                    const result = await exec(bin, args);
                    return { ...result, stdout: reply(result.stdout) };
                },
                log,
            );
            return lines;
        }

        it.each([
            ["a dir", "link", "are the same folder"],
            ["link", "a dir/in", "lie one inside the other"],
            ["link/in", "a dir", "lie one inside the other"],
        ])("refuses %s beside %s", async (one, two, says) => {
            await expect(compare(one, two)).rejects.toThrow(says);
            await expect(compare(one, two, (stdout) => `Welcome!\n${stdout}`)).rejects.toThrow(says);
        });

        it("says nothing about two folders, and about one that is not there yet", async () => {
            expect(await compare("a dir", "b")).toEqual([]);
            expect(await compare("a dir", "gone")).toEqual([]);
        });

        it.each([
            ["a destination that is not there", "gone", undefined],
            ["no answer", "b", () => ""],
            ["half an answer", "b", (stdout: string) => stdout.split("\n")[0]],
        ])("goes on with a debug line at %s", async (_label, one, reply) => {
            const lines = await compare(one, "a dir", reply);
            expect(lines).toEqual([expect.stringMatching(/DEBUG the server does not say which folders the destinations are/)]);
        });

        // A folder of the other target can lie on a disk of the server that hangs.
        it("goes on when a server that was reached does not answer in time, and not when it cannot be reached", async () => {
            /** `compare`, with an ssh that fails in this way. */
            const failing = (noConnection: boolean) =>
                compare("a dir", "b", () => {
                    throw new SshError("gave up", { retriable: true, noConnection });
                });
            expect(await failing(false)).toEqual([expect.stringMatching(/DEBUG could not compare the destinations on the server/)]);
            await expect(failing(true)).rejects.toThrow("gave up");
        });
    });

    it("the host counts in any case, the user and the alias as they are", async () => {
        const remote = { kind: "explicit", user: "Backup", host: "NAS.Local", port: 22 } as Parameters<typeof remoteIdentity>[0];
        expect(remoteIdentity(remote)).toBe("Backup@nas.local:22");
        expect(remoteIdentity({ kind: "alias", restrictedShell: false, name: "n", alias: "Nas" })).toBe("Nas");
    });
});

it("`check` shows what is wrong with a disabled target's folder, and passes", async () => {
    const { log, lines } = captureLogger("warn");
    const fixture = await makeKit({
        extraTargets: (root) => [makeTarget({ name: "old", enabled: false, destination: join(root, "usb"), dst: { kind: "local", path: join(root, "usb") } })],
        deps: { logger: log },
    });
    await rm(join(fixture.root, "usb"), { recursive: true });
    const { ok, errors } = await fixture.kit.check();
    await rm(fixture.destination, { recursive: true });
    const broken = await fixture.kit.check();
    await rm(fixture.root, { recursive: true });
    expect({ ok, errors }).toEqual({ ok: true, errors: [] });
    expect(lines[0]).toMatch(/WARN .*this disabled target could not be used now.*old.*does not exist/);
    expect(broken).toMatchObject({ ok: false, errors: [expect.stringMatching(/^target web: .*does not exist/)] });
});

describe("a mirror over backupkit's own files", () => {
    let root: string;
    let config: ResolvedConfig;
    let runtimeDir: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), "backupkit-places-")));
        for (const dir of ["home/.backupkit", "elsewhere", "state", "run", "log"]) {
            await mkdir(join(root, dir), { recursive: true });
        }
        const remote = await makeRemote(join(root, "elsewhere"));
        remote.passphrase = { kind: "file", value: join(root, "elsewhere", "pass") };
        await Promise.all(["config.jsonc", "base.jsonc", "pass", "known_hosts"].map((name) => writeFile(join(root, "elsewhere", name), "")));
        config = {
            ...makeConfig({
                configPath: join(root, "elsewhere", "config.jsonc"),
                stateDir: join(root, "state"),
                targets: [mirror("home", join(root, "home"))],
                remotes: [remote, { kind: "alias", restrictedShell: false, name: "nas", alias: "nas" }],
            }),
            includedFiles: [join(root, "elsewhere", "base.jsonc")],
            logging: { level: "info", file: join(root, "log", "backupkit.log") },
        };
        runtimeDir = join(root, "run");
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    /** `checkPlace` for the one target. */
    const check = (over: Partial<ResolvedConfig> = {}): Promise<void> => {
        const changed = { ...config, ...over };
        return checkPlace(changed.targets[0], changed, runtimeDir);
    };

    /** The explicit remote with one of its files moved. */
    const remoteWith = (over: object): Partial<ResolvedConfig> => ({ remotes: { srv: { ...config.remotes.srv, ...over } as never } });

    it("is fine while they lie elsewhere", async () => {
        await expect(check()).resolves.toBeUndefined();
    });

    it.each([
        ["the config file", (file: string) => ({ configPath: file })],
        ["the included config file", (file: string) => ({ includedFiles: [file] })],
        ['the state directory ("stateDir")', (file: string) => ({ stateDir: dirname(file) })],
        // Not written yet: its folder tells.
        ["the log file", (file: string) => ({ logging: { level: "info" as const, file: `${file}.log` } })],
        ["the key", (file: string) => remoteWith({ identityFile: file })],
        ["the known_hosts file", (file: string) => remoteWith({ knownHostsFile: file })],
        ["the passphrase file", (file: string) => remoteWith({ passphrase: { kind: "file", value: file } })],
    ])("is refused over %s, by either name", async (what, over) => {
        const file = join(root, "home", ".backupkit", "x");
        await writeFile(file, "");
        await symlink(join(root, "home"), join(root, "link"));
        await expect(check(over(file))).rejects.toThrow(`${what} of backupkit, `);
        await expect(check(over(join(root, "link", ".backupkit", "x")))).rejects.toThrow("Fix: move it somewhere else, or give the mirror another destination");
        // A snapshot archive deletes nothing but its own snapshots.
        await expect(check({ ...over(file), targets: [{ ...config.targets[0], mode: "snapshot" }] })).resolves.toBeUndefined();
    });

    it("is refused over the runtime directory, and when it IS the state directory", async () => {
        runtimeDir = join(root, "home", ".backupkit");
        await expect(check()).rejects.toThrow("the runtime directory ($XDG_RUNTIME_DIR) of backupkit");
        runtimeDir = join(root, "run");
        await expect(check({ stateDir: join(root, "home") })).rejects.toThrow('the state directory ("stateDir") of backupkit');
    });

    it("is refused over a symlink that leads out of it: the mirror deletes the symlink", async () => {
        await symlink(config.configPath, join(root, "home", "config.jsonc"));
        await expect(check({ configPath: join(root, "home", "config.jsonc") })).rejects.toThrow("the config file of backupkit");
    });

    it("stops a run before the transfer", async () => {
        let transfers = 0;
        const fixture = await makeKit({
            extraTargets: (dir) => [mirror("home", dir)],
            deps: {
                transfer: async () => {
                    transfers += 1;
                    throw new Error("no transfer may start");
                },
            },
        });
        const { targets } = await fixture.kit.run({ targets: ["home"], force: true });
        await rm(fixture.root, { recursive: true });
        expect(targets).toMatchObject([{ status: "failed", reason: "destination-unavailable" }]);
        expect(transfers).toBe(0);
    });
});
