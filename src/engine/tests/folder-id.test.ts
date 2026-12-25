/**
 * The folder of an archive on a system that does not tell Node when a folder was made (Linux before 4.11, as on many a NAS):
 * Node gives the time of the last change then, and that of the archive changes with every snapshot.
 */

import type { BigIntStats } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackupkitDeps } from "../backupkit.js";
import { Backupkit } from "../backupkit.js";
import { keepsNumbers } from "../internal/places.js";
import { captureLogger, makeConfig, makeKit, makeStats, makeTransferResult, type KitFixture } from "./fakes.js";

/** Whether this system is such a one, or only the disk of this folder; when a Mac made the archive on an exFAT disk, for which it gives that one time for both; and how often the disk of the archive has been plugged in, where that gives its folders other numbers. */
const old = vi.hoisted(() => ({ system: false, disk: "", mounts: 0, exfat: "" }));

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
                ...(old.exfat !== "" && String(args[0]).endsWith("/archive") ? { birthtimeNs: BigInt(Date.parse(old.exfat)) * 1_000_000n, ctimeNs: BigInt(Date.parse(old.exfat)) * 1_000_000n } : {}),
                ...(String(args[0]).endsWith("/archive") ? { ino: ino + BigInt(old.mounts) * 1000n } : {}),
            });
        },
    };
});

describe("the folder of an archive", () => {
    let fixture: KitFixture | undefined;

    afterEach(async () => {
        Object.assign(old, { system: false, disk: "", mounts: 0, exfat: "" });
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
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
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
    it("is another one with another number, where a disk keeps those", async (context) => {
        context.skip(!(await keepsNumbers(tmpdir())));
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

    // A Mac says of every folder on an exFAT disk that it was made when it last changed, and that never moves. Two such disks of one
    // name came back in each other's place, and each of two targets deleted the good backups of the other, one a day, under "Success".
    it("is known by its date on an exFAT disk of a Mac, from the second backup on", async () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
        old.exfat = "2026-07-31T10:00:00Z";
        // Unplugged and back every day, that is the same one.
        expect(await days(5, () => void (old.mounts += 1))).toEqual([null, null, null, null, null]);
        const { destination, stateDir, root } = fixture as KitFixture;
        expect((await readdir(destination)).filter((name) => name.endsWith("Z"))).toHaveLength(2);
        const folders = await Promise.all(
            (await readdir(join(stateDir, "runs", "web"))).sort().map(async (name) => (JSON.parse(await readFile(join(stateDir, "runs", "web", name), "utf8")) as { folders: string[] }).folders[0]),
        );
        expect(folders).toEqual(["?", ...Array.from({ length: 4 }, () => expect.stringMatching(/^\d+:1785492000000000000 /) as string)]);
        await rm(root, { recursive: true });
        // The disk of the other target from the third day on, with snapshots of the same seconds.
        let day = 0;
        const said = await days(5, () => void (day++ === 3 ? (old.exfat = "2026-07-31T10:30:00Z") : 0));
        expect(said).toEqual([null, null, null, ...Array.from({ length: 2 }, () => expect.stringContaining("no run of this target is known to have made here") as string)]);
        expect((await readdir((fixture as KitFixture).destination)).filter((name) => name.endsWith("Z"))).toHaveLength(4);
    });

    // FAT has the local time, and a Mac reads it with the clock of today. Every run warned from then on, and deleted nothing.
    it.each([
        ["an hour later or earlier, as with summer time on a FAT disk, is the same", ["2026-07-31T11:00:00Z", "2026-07-31T10:00:00Z"], null],
        ["two hours are not", ["2026-07-31T12:00:00Z", "2026-07-31T12:00:00Z"], expect.stringContaining("no run of this target is known to have made here") as string],
    ])("a date %s", async (_, dates, last) => {
        vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
        old.exfat = "2026-07-31T10:00:00Z";
        let day = 0;
        const said = await days(6, () => {
            old.mounts += 1;
            day += 1;
            old.exfat = day === 4 ? dates[0] : day === 6 ? dates[1] : old.exfat;
        });
        expect(said).toEqual([null, null, null, last, last, last]);
        expect((await readdir((fixture as KitFixture).destination)).filter((name) => name.endsWith("Z"))).toHaveLength(last === null ? 2 : 5);
    });

    // An hour, because it can be the clock of a server; and a snapshot that is dated ahead of now says nothing.
    it("a date of its last change is not taken for the one it was made", async () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");
        const made = await makeKit({});
        fixture = made;
        const known = async (name: string): Promise<boolean> => {
            await mkdir(join(made.destination, name, "docs"), { recursive: true });
            await made.kit["storeFor"](made.target, "unattended").listComplete();
            const folder = await made.kit["folderOf"](made.target);
            await rm(join(made.destination, name), { recursive: true });
            return folder !== null;
        };
        await chmod(made.destination, 0o700);
        old.exfat = "2026-08-10T10:00:00Z";
        expect([await known("2026-08-09T120000Z"), await known("2026-08-10T105900Z"), await known("2026-08-10T110100Z"), await known("2027-01-01T000000Z")]).toEqual([false, false, true, false]);
    });

    it("a new folder has the same two times, and is known all the same while no run is on record", async (context) => {
        context.skip(!(await keepsNumbers(tmpdir())));
        const made = await makeKit({});
        fixture = made;
        await chmod(made.destination, 0o700);
        old.system = true;
        const { ino } = await stat(made.destination, { bigint: true });
        expect((await made.kit["folderOf"](made.target))?.id).toMatch(new RegExp(`^${ino}:\\d+ `));
    });
});
