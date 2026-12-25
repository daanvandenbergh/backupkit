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

/** Whether this system is such a one. */
const old = vi.hoisted(() => ({ system: false }));

vi.mock("node:fs/promises", async (load) => {
    const real = await load<typeof import("node:fs/promises")>();
    return {
        ...real,
        stat: async (...args: Parameters<typeof real.stat>) => {
            const found = await real.stat(...args);
            const { ctimeNs } = found as BigIntStats;
            return old.system && ctimeNs !== undefined ? Object.assign(found, { birthtimeNs: ctimeNs }) : found;
        },
    };
});

describe("the folder of an archive", () => {
    let fixture: KitFixture | undefined;

    afterEach(async () => {
        old.system = false;
        await rm(fixture?.root ?? "", { recursive: true, force: true });
    });

    /** Run a target with `keepLast` 2 whose files are all changed, once a day; returns what each run said. */
    async function days(count: number): Promise<(string | null)[]> {
        const made = await makeKit({ target: { retention: { keepLast: 2 } } });
        fixture = made;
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
                estimate: async () => makeStats({ filesTransferred: 10 }),
                transfer,
            });
            said.push((await engine.run()).targets[0].error);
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

    it("a new folder has the same two times, and is known all the same while no run is on record", async () => {
        const made = await makeKit({});
        fixture = made;
        await chmod(made.destination, 0o700);
        old.system = true;
        const { ino } = await stat(made.destination, { bigint: true });
        expect((await made.kit["folderOf"](made.target))?.id).toMatch(new RegExp(`^${ino}:\\d+ `));
    });
});
