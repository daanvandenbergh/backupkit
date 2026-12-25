/**
 * The folder of an archive on a system that does not tell Node when a folder was made (Linux before 4.11, as on many a NAS):
 * Node gives the time of the last change then, and that of the archive changes with every snapshot.
 */

import type { BigIntStats } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackupkitDeps } from "../backupkit.js";
import { Backupkit } from "../backupkit.js";
import { captureLogger, makeConfig, makeKit, makeStats, makeTransferResult, type KitFixture } from "./fakes.js";

/** Whether this system is such a one, or only the disk of this folder; and how often the disk of the archive has been plugged in, where that gives its folders other numbers. */
const old = vi.hoisted(() => ({ system: false, disk: "", mounts: 0 }));

vi.mock("node:fs/promises", async (load) => {
    const real = await load<typeof import("node:fs/promises")>();
    return {
        ...real,
        stat: async (...args: Parameters<typeof real.stat>) => {
            const found = await real.stat(...args);
            const { ctimeNs, ino } = found as BigIntStats;
            if (ctimeNs === undefined) {
                return found;
            }
            return Object.assign(found, {
                ...(old.system || args[0] === old.disk ? { birthtimeNs: ctimeNs } : {}),
                ...(String(args[0]).endsWith("/archive") ? { ino: ino + BigInt(old.mounts) * 1000n } : {}),
            });
        },
    };
});

describe("the folder of an archive", () => {
    let fixture: KitFixture | undefined;

    afterEach(async () => {
        Object.assign(old, { system: false, disk: "", mounts: 0 });
        vi.restoreAllMocks();
        await rm(fixture?.root ?? "", { recursive: true, force: true });
    });

    /** Run a target with `keepLast` 2 whose files are all new, once a day, and `then` in between; returns what each run said. */
    async function days(count: number, then: (made: KitFixture) => void = () => undefined): Promise<(string | null)[]> {
        const made = await makeKit({ target: { retention: { keepLast: 2 } } });
        fixture = made;
        then(made);
        const transfer: BackupkitDeps["transfer"] = async (params) => {
            await mkdir(params.spec.dst.path, { recursive: true });
            await writeFile(join(params.spec.dst.path, "dump.sql"), "x");
            return makeTransferResult();
        };
        const said: (string | null)[] = [];
        for (let day = 1; day <= count; day += 1) {
            made.clock.now = new Date(Date.UTC(2026, 7, day, 12));
            const engine = new Backupkit(makeConfig({ configPath: join(made.root, "config.jsonc"), stateDir: made.stateDir, targets: [made.target] }), {
                now: () => made.clock.now,
                runtimeDir: join(made.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.2.7" }),
                estimate: async () => makeStats({ filesTransferred: 10, createdFiles: 10 }),
                transfer,
            });
            said.push((await engine.run()).targets[0].error);
            then(made);
        }
        return said;
    }

    // "there are 5 older snapshots that no run of this target is known to have made here", of its own, on every run.
    it.each([true, false])("is the same one on every run, and retention works (a system that does not say when it was made: %s)", async (system) => {
        old.system = system;
        expect(await days(5)).toEqual([null, null, null, null, null]);
        const { destination, stateDir } = fixture as KitFixture;
        expect((await readdir(destination)).filter((name) => name.endsWith("Z"))).toHaveLength(2);
        const [last] = (await readdir(join(stateDir, "runs", "web"))).sort().reverse();
        const { folders } = JSON.parse(await readFile(join(stateDir, "runs", "web", last), "utf8")) as { folders: string[] };
        expect(folders[0]).toMatch(system ? /^\?$/ : /^\d+:\d+ /);
    });

    // The dated dumps of a week on an exFAT disk, on Linux: 11 of 12 runs warned, and nothing was ever pruned.
    it("is the same one after its disk was plugged in again, where that gives it another number", async () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
        expect(await days(5, () => void (old.mounts += 1))).toEqual([null, null, null, null, null]);
        const { destination, stateDir } = fixture as KitFixture;
        expect((await readdir(destination)).filter((name) => name.endsWith("Z"))).toHaveLength(2);
        const [last] = (await readdir(join(stateDir, "runs", "web"))).sort().reverse();
        const { folders } = JSON.parse(await readFile(join(stateDir, "runs", "web", last), "utf8")) as { folders: string[] };
        expect(new Set(folders.map((id) => id.split(":")[0])).size).toBeGreaterThan(1);
    });

    // A copy that kept the dates of the folders as well is another one, and so is the disk that it is on.
    it("is another one with another number, where a disk keeps those", async () => {
        const said = await days(3, () => void (old.mounts += 1));
        expect(said.slice(1)).toEqual([expect.stringContaining("no run of this target is known to have made here"), expect.stringContaining("no run of this target is known to have made here")]);
        expect((await readdir((fixture as KitFixture).destination)).filter((name) => name.endsWith("Z"))).toHaveLength(3);
    });

    // A network share that does not know when a folder was made, on a Linux that would say so.
    it("is not known on a share that gives the time of the last change for it", async () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
        expect(await days(5, ({ destination }) => void (old.disk = destination))).toEqual([null, null, null, null, null]);
        const made = fixture as KitFixture;
        expect((await readdir(made.destination)).filter((name) => name.endsWith("Z"))).toHaveLength(2);
        expect(await made.kit["folderOf"](made.target)).toBeNull();
        // For a mirror it is one that nobody can tell, not one without a number.
        expect(await made.kit["folderOf"]({ ...made.target, mode: "mirror" })).toMatchObject({ lasting: false });
    });

    it("a new folder has the same two times, and is known all the same while no run is on record", async () => {
        const made = await makeKit({});
        fixture = made;
        await chmod(made.destination, 0o700);
        old.system = true;
        const { ino } = await stat(made.destination, { bigint: true });
        expect((await made.kit["folderOf"](made.target))?.id).toMatch(new RegExp(`^${ino}:\\d+ `));
    });
});
