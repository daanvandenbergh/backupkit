/**
 * End-to-end engine integration against a REAL local rsync: the full
 * pull-mode pipeline over tmpdirs - first snapshot content, second snapshot
 * hardlink proof (--link-dest), promote semantics, retention prune, and a
 * real restore. SKIPS LOUDLY when the local rsync is below the 3.2.5 floor
 * (e.g. macOS openrsync); CI-grade rsync runs it fully.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Backupkit } from "../backupkit.js";
import { probeLocalRsync } from "../../rsync/rsync.js";
import { makeConfig, makeTarget } from "./fakes.js";

let rsyncProbe: { bin: string; version: string } | null = null;
try {
    rsyncProbe = await probeLocalRsync(null);
} catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[engine integration] SKIPPED - no usable local rsync: ${(error as Error).message}`);
}

describe.skipIf(rsyncProbe === null)("engine integration (real local rsync, full pipeline)", () => {
    let root = "";
    let source = "";
    let destination = "";
    let stateDir = "";
    let clock = { now: new Date("2026-08-10T12:00:00Z") };

    /** Build a fresh engine over the fixture dirs with the real transfer stack. */
    function makeEngine(retention: { keepLast: number } | null, mode: "snapshot" | "mirror" = "snapshot", verify = false, xattrs = false): Backupkit {
        const target = makeTarget({
            mode,
            source,
            destination,
            retention,
            rsync: { ...makeTarget().rsync, verify, xattrs },
            minFree: { kind: "percent", percent: 0 }, // exercises the estimate + statfs path, floor 0
            src: { kind: "local", path: source },
            dst: { kind: "local", path: destination },
        });
        return new Backupkit(makeConfig({ configPath: join(root, "config.jsonc"), stateDir, targets: [target] }), {
            now: () => clock.now,
            runtimeDir: join(root, "run"),
            env: {},
            hasTty: false,
        });
    }

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "backupkit-e2e-"));
        source = join(root, "src");
        destination = join(root, "archive");
        stateDir = join(root, "state");
        clock = { now: new Date("2026-08-10T12:00:00Z") };
        await writeFile(join(root, "config.jsonc"), "{}\n", { mode: 0o600 });
        await mkdir(join(source, "sub"), { recursive: true, mode: 0o700 });
        await mkdir(destination, { recursive: true, mode: 0o700 });
        await writeFile(join(source, "a.txt"), "alpha v1\n");
        await writeFile(join(source, "sub", "b.txt"), "beta\n");
        await writeFile(join(source, "we ird $file'name.txt"), "hostile name\n");
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    // macOS puts an attribute on every file that nobody can change or copy: it never
    // matched, so each snapshot was a full copy, and the run said "no new or changed files".
    it("a file that did not change is on the disk once, also with its attributes", async () => {
        const files = new Set<number>();
        for (const day of ["10", "11", "12"]) {
            clock.now = new Date(`2026-08-${day}T12:00:00Z`);
            expect((await makeEngine(null, "snapshot", false, true).run()).targets[0]).toMatchObject({ status: "success", error: null });
            files.add((await stat(join(destination, `2026-08-${day}T120000Z`, "a.txt"))).ino);
        }
        expect(files.size).toBe(1);
    });

    it("full pipeline: first snapshot, hardlink proof, retention prune, restore", async () => {
        const kit = makeEngine({ keepLast: 2 });

        // Run 1: first snapshot, promoted, report persisted.
        const first = await kit.run({ force: true });
        expect(first.targets[0].status).toBe("success");
        const snap1 = join(destination, "2026-08-10T120000Z");
        expect(existsSync(snap1)).toBe(true);
        expect(existsSync(`${snap1}.partial`)).toBe(false);
        expect(await readFile(join(snap1, "a.txt"), "utf8")).toBe("alpha v1\n");
        expect(await readFile(join(snap1, "we ird $file'name.txt"), "utf8")).toBe("hostile name\n");
        expect((await readdir(join(stateDir, "runs", "web"))).length).toBe(1);
        expect(first.targets[0].stats?.filesTransferred).toBeGreaterThan(0);

        // Run 2: changed file diverges, unchanged file hardlinks into snap1.
        await writeFile(join(source, "a.txt"), "alpha v2 - changed\n");
        clock.now = new Date("2026-08-11T12:00:00Z");
        const second = await kit.run();
        expect(second.targets[0].status).toBe("success");
        const snap2 = join(destination, "2026-08-11T120000Z");
        const unchanged1 = await stat(join(snap1, "sub", "b.txt"));
        const unchanged2 = await stat(join(snap2, "sub", "b.txt"));
        expect(unchanged2.ino).toBe(unchanged1.ino);
        const changed1 = await stat(join(snap1, "a.txt"));
        const changed2 = await stat(join(snap2, "a.txt"));
        expect(changed2.ino).not.toBe(changed1.ino);
        expect(await readFile(join(snap2, "a.txt"), "utf8")).toBe("alpha v2 - changed\n");
        expect(await readFile(join(snap1, "a.txt"), "utf8")).toBe("alpha v1\n");

        // Run 3: keepLast 2 prunes the first snapshot, keeps the two newest.
        clock.now = new Date("2026-08-12T12:00:00Z");
        const third = await kit.run();
        expect(third.targets[0].status).toBe("success");
        expect(existsSync(snap1)).toBe(false);
        expect(existsSync(snap2)).toBe(true);
        expect(existsSync(join(destination, "2026-08-12T120000Z"))).toBe(true);

        // Restore latest to a fresh path, verified, byte-identical.
        const out = join(root, "restored");
        const restore = await kit.restore({ target: "web", snapshot: "latest", output: out, verify: true });
        expect(restore.snapshot).toBe("2026-08-12T120000Z");
        expect(restore.verified).toBe(true);
        expect(await readFile(join(out, "a.txt"), "utf8")).toBe("alpha v2 - changed\n");
        expect(await readFile(join(out, "sub", "b.txt"), "utf8")).toBe("beta\n");
        expect(await readFile(join(out, "we ird $file'name.txt"), "utf8")).toBe("hostile name\n");
    }, 60_000);

    // A program that saves twice in one second. rsync goes by size and time, so nothing ever replaced the first
    // version, and `verify` failed on every run from then on.
    it.each(["snapshot", "mirror"] as const)("verify: a file with other content at the same size and time is copied again (%s)", async (mode) => {
        const file = join(source, "a.txt");
        const time = new Date("2026-08-01T00:00:00Z");
        await utimes(file, time, time);
        const kit = makeEngine(null, mode, true);
        expect((await kit.run()).targets[0].status).toBe("success");
        await writeFile(file, "alpha v2\n");
        await utimes(file, time, time);
        clock.now = new Date("2026-08-11T12:00:00Z");
        expect((await kit.run()).targets[0]).toMatchObject({ status: "success", error: null });
        const copies = mode === "mirror" ? [destination] : [join(destination, "2026-08-10T120000Z"), join(destination, "2026-08-11T120000Z")];
        // The older snapshot keeps what was there then.
        expect(await Promise.all(copies.map((dir) => readFile(join(dir, "a.txt"), "utf8")))).toEqual(["alpha v1\n", "alpha v2\n"].slice(-copies.length));
    }, 60_000);

    // The copy of before was left next to the snapshots, and had more in common with the source than they had files.
    it("a mirror that was a snapshot target for some days keeps those snapshots as well", async () => {
        await mkdir(join(source, "cache"));
        await Promise.all(Array.from({ length: 30 }, (_, index) => writeFile(join(source, "cache", `${index}`), "x")));
        await makeEngine(null, "mirror").run();
        await rm(join(source, "cache"), { recursive: true });
        clock.now = new Date("2026-08-11T12:00:00Z");
        await makeEngine(null).run();
        await mkdir(join(source, "cache"));
        await Promise.all(Array.from({ length: 30 }, (_, index) => writeFile(join(source, "cache", `${index}`), "x")));
        clock.now = new Date("2026-08-12T12:00:00Z");
        const [target] = (await makeEngine(null, "mirror").run()).targets;
        expect(target).toMatchObject({ status: "failed", error: expect.stringMatching(/ is not only a copy of the source: .* with 1 snapshot\. Nothing was changed\./) });
        expect(await readdir(join(destination, "2026-08-11T120000Z"))).toHaveLength(3);
    });

    it("a target that becomes a mirror keeps its snapshots until the operator lets them go", async () => {
        await makeEngine(null).run();
        const snapshot = join(destination, "2026-08-10T120000Z");
        clock.now = new Date("2026-08-11T12:00:00Z");
        const mirror = makeEngine(null, "mirror");
        expect((await mirror.check()).errors).toEqual([expect.stringContaining(`target web: there is 1 snapshot in ${destination}, and a mirror deletes`)]);
        for (const options of [{ dryRun: true }, {}, { force: true }]) {
            const [target] = (await mirror.run(options)).targets;
            expect(target).toMatchObject({ status: "failed", error: expect.stringContaining("with 1 snapshot. Nothing was changed.") });
            expect(await readFile(join(snapshot, "a.txt"), "utf8")).toBe("alpha v1\n");
        }
        const [target] = (await mirror.run({ force: true, targets: ["web"] })).targets;
        // The snapshot, the folder in it, and three files.
        expect(target).toMatchObject({ status: "success", stats: { deletedFiles: 5 } });
        expect((await readdir(destination)).sort()).toEqual(["a.txt", "sub", "we ird $file'name.txt"]);
        expect((await mirror.check()).errors).toEqual([]);

        // From then on it is a mirror like any other.
        await rm(join(source, "sub"), { recursive: true });
        await writeFile(join(source, "c.txt"), "c\n");
        clock.now = new Date("2026-08-12T12:00:00Z");
        const [next] = (await mirror.run()).targets;
        expect(next).toMatchObject({ status: "success", stats: { deletedFiles: 2 } });
    }, 60_000);

    it("resumes an orphaned partial via claimPartial instead of restarting", async () => {
        const kit = makeEngine(null);
        // Plant a stale partial (as a crashed run would leave behind).
        const stale = join(destination, "2026-08-09T000000Z.partial");
        await mkdir(stale, { recursive: true });
        await writeFile(join(stale, "left-behind.txt"), "from the dead run\n");
        const report = await kit.run({ force: true });
        expect(report.targets[0].status).toBe("success");
        const snap = join(destination, "2026-08-10T120000Z");
        expect(existsSync(snap)).toBe(true);
        expect(existsSync(stale)).toBe(false);
        // rsync --delete cleaned the leftover from the resumed partial.
        expect(existsSync(join(snap, "left-behind.txt"))).toBe(false);
        expect(await readFile(join(snap, "a.txt"), "utf8")).toBe("alpha v1\n");
    }, 60_000);
});
