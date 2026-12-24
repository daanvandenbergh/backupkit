/**
 * Two spellings of one folder. The config check compares how destinations are
 * written; a symlink, a bind mount, or upper and lower case hid from it that a
 * mirror wrote into another target's archive. The mirror then deleted every
 * snapshot there and reported a success. The same for a mirror over the config,
 * the state or the keys of backupkit itself.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ResolvedConfig, ResolvedTarget } from "../../config/types.js";
import { checkPlace, holds, placeOf } from "../internal/places.js";
import { captureLogger, makeConfig, makeKit, makeRemote, makeTarget, type KitFixture } from "./fakes.js";

/** A mirror target into `path`. */
function mirror(name: string, path: string, over: Partial<ResolvedTarget> = {}): ResolvedTarget {
    return makeTarget({ name, mode: "mirror", destination: path, dst: { kind: "local", path }, ...over });
}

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
        await expect(check(over(file.replace("/home/", "/link/")))).rejects.toThrow("Fix: move it somewhere else, or give the mirror another destination");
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
