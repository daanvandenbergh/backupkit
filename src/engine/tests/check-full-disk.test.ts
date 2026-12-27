/**
 * `check` with a state directory on a disk that is full or read-only. The
 * filesystem call is mocked, so this is a file of its own.
 */

import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { Backupkit } from "../backupkit.js";
import { captureLogger, makeConfig, makeKit, type KitFixture } from "./fakes.js";

/** With what error the test file of `check` cannot be written, or null when it can. */
const refused = vi.hoisted(() => ({ code: null as string | null, asked: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...real,
        writeFile: vi.fn(async (...args: Parameters<typeof real.writeFile>) => {
            if (String(args[0]).includes("/.check-")) {
                refused.asked += 1;
                if (refused.code !== null) {
                    throw Object.assign(new Error(`${refused.code}: refused`), { code: refused.code });
                }
            }
            return real.writeFile(...args);
        }),
    };
});

const fixtures: KitFixture[] = [];

afterEach(async () => {
    refused.code = null;
    refused.asked = 0;
    for (const { root } of fixtures.splice(0)) {
        await rm(root, { recursive: true, force: true });
    }
});

// Every run saved its backup, and no history of it: "ready", said `check`, and `status` had known nothing for weeks.
it.each(["ENOSPC", "EDQUOT", "EROFS", "EACCES", "EPERM"])("a state directory that takes no file fails the check (%s)", async (code) => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    refused.code = code;
    const { ok, errors } = await fixture.kit.check();
    expect([ok, errors]).toEqual([false, [expect.stringMatching(new RegExp(`^the state directory ${fixture.stateDir} cannot be written: ${code}`))]]);
});

// The service writes there as root, and what is wrong is said already: this is somebody else's history.
it.skipIf(process.getuid?.() === 0)("one that cannot be read either is said once", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    const dir = join(fixture.stateDir, "runs", "web");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(fixture.stateDir, 0o700);
    await chmod(dir, 0o000);
    refused.code = "EACCES";
    const { errors } = await fixture.kit.check();
    await chmod(dir, 0o700);
    expect(errors).toEqual([expect.stringContaining("cannot read the run history of web")]);
});

// A folder of mode 0500 that has the one for the reports in it already: every run is saved.
it("the one that the reports go to decides, once it is there", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    await fixture.kit.check();
    await mkdir(join(fixture.stateDir, "runs"));
    await fixture.kit.check();
    const asked = vi.mocked(writeFile).mock.calls.map(([path]) => dirname(String(path))).filter((dir, index, all) => dir.startsWith(fixture.stateDir) && all.indexOf(dir) === index);
    expect(asked).toEqual([fixture.stateDir, join(fixture.stateDir, "runs")]);
});

// On another disk, which was away: "ready", and no run was ever in the history.
it("a link to a folder that is away takes no reports", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    await mkdir(fixture.stateDir, { recursive: true, mode: 0o700 });
    await symlink(join(fixture.root, "away"), join(fixture.stateDir, "runs"));
    const { errors } = await fixture.kit.check();
    expect(errors).toEqual([expect.stringMatching(new RegExp(`^the state directory ${fixture.stateDir} cannot be written: .*ENOENT.*/runs/`))]);
});

// Of root, after one run with sudo, or a link to a disk that is away. The folder above it took a file, so all was well.
it.skipIf(process.getuid?.() === 0).each(["may not write in it", "away"])("the folder of a target that is on has to take one (%s)", async (how) => {
    for (const enabled of [true, false]) {
        const fixture = await makeKit({ target: { enabled } });
        fixtures.push(fixture);
        const before = (await fixture.kit.check()).errors;
        await mkdir(join(fixture.stateDir, "runs"), { mode: 0o700 });
        const dir = join(fixture.stateDir, "runs", "web");
        await (how === "away" ? symlink(join(fixture.root, "away"), dir) : mkdir(dir, { mode: 0o500 }));
        const found = (await fixture.kit.check()).errors.filter((line) => !before.includes(line));
        expect(found).toEqual(enabled ? [expect.stringMatching(new RegExp(`^the state directory ${fixture.stateDir} cannot be written: .*(EACCES|ENOENT).*/runs/web/`))] : []);
    }
});

// Made with sudo, and its folders were given back one by one: every run writes in those, and `check` failed.
it.skipIf(process.getuid?.() === 0)("the folder above those is not asked when nothing is written in it", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    await mkdir(join(fixture.stateDir, "runs", "web"), { recursive: true, mode: 0o700 });
    await chmod(fixture.stateDir, 0o700);
    await chmod(join(fixture.stateDir, "runs"), 0o500);
    const { ok, errors } = await fixture.kit.check();
    await chmod(join(fixture.stateDir, "runs"), 0o700);
    expect([ok, errors]).toEqual([true, []]);
});

// Repaired, checked, and there was the next one.
it.skipIf(process.getuid?.() === 0)("all that cannot be written are named at once, next to one that cannot be read", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    const runs = join(fixture.stateDir, "runs");
    const targets = ["a", "b", "c", "d"].map((name) => ({ ...fixture.target, name, destination: join(fixture.root, name), dst: { kind: "local" as const, path: join(fixture.root, name) } }));
    for (const [{ name, destination }, mode] of targets.map((target, index) => [target, [0o000, 0o500, 0o700, 0o500][index]] as const)) {
        await mkdir(destination, { mode: 0o700 });
        await mkdir(join(runs, name), { recursive: true });
        await chmod(join(runs, name), mode);
    }
    await chmod(fixture.stateDir, 0o700);
    const kit = new Backupkit(makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets }), {
        now: () => fixture.clock.now, runtimeDir: join(fixture.root, "run"), env: {}, hasTty: false, logger: captureLogger("error").log,
        probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
    });
    const { errors } = await kit.check();
    await chmod(join(runs, "a"), 0o700);
    const said = errors.filter((line) => /run history|state directory/.test(line));
    expect(said).toEqual([expect.stringContaining("cannot read the run history of a"), expect.stringMatching(new RegExp(`cannot be written: EACCES.*/runs/b/.* - and neither can ${join(runs, "d")}$`))]);
    // A full disk is one thing that is wrong, however many there are.
    refused.code = "ENOSPC";
    expect((await kit.check()).errors.filter((line) => line.includes("state directory"))).toEqual([expect.not.stringContaining("neither")]);
});

it("a file in its place is said once", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    await mkdir(fixture.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(join(fixture.stateDir, "runs"), "");
    expect((await fixture.kit.check()).errors).toEqual([expect.stringContaining("cannot read the run history of web")]);
});

// Of root, after a run with sudo: every run went on without the lock.
it.skipIf(process.getuid?.() === 0)("the folder for the locks of mirrors has to take one, when there is a mirror", async () => {
    for (const [mode, enabled, said] of [["mirror", true, 1], ["mirror", false, 0], ["snapshot", true, 0]] as const) {
        const fixture = await makeKit({ target: { mode, enabled, retention: null, minFree: null } });
        fixtures.push(fixture);
        const { errors } = await fixture.kit.check();
        await mkdir(join(fixture.stateDir, "mirrors"), { mode: 0o500 });
        const found = (await fixture.kit.check()).errors.filter((line) => !errors.includes(line));
        expect(found).toEqual(said === 0 ? [] : [expect.stringMatching(new RegExp(`^the state directory ${fixture.stateDir} cannot be written: .*EACCES.*/mirrors/`))]);
    }
});

it("another error is not taken for that, and a good one leaves nothing behind", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    for (const code of ["ENOENT", null]) {
        refused.code = code;
        expect(await fixture.kit.check()).toMatchObject({ ok: true, errors: [] });
    }
    expect(refused.asked).toBe(2);
    expect((await readdir(fixture.stateDir)).filter((name) => name.startsWith(".check"))).toEqual([]);
});
