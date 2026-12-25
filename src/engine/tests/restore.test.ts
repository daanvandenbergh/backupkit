/**
 * Restore safety tests (spec section 8, security invariant 7): existing
 * output refused, output inside an archive root refused, `latest` resolution,
 * unknown-snapshot messaging, and the copy/verify argv - which never carries
 * `--delete`.
 */

import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { exec } from "../../exec/exec.js";
import { probeLocalRsync } from "../../rsync/rsync.js";
import { ConfigError, RestoreError } from "../../shared/errors.js";
import { Backupkit } from "../backupkit.js";
import { captureLogger, makeConfig, makeExecResult, makeKit, makeTarget, type KitFixture } from "./fakes.js";

/** Whether the disks have hard links. */
const disks = vi.hoisted(() => ({ link: true }));

/** Whose a file is said to be, by path: only root can give one away. */
const owners = vi.hoisted(() => new Map<string, number>());

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    const lstat = async (path: string): Promise<unknown> => {
        const found = await real.lstat(path);
        return owners.has(path) ? Object.assign(found, { uid: owners.get(path) }) : found;
    };
    const link = async (from: string, to: string): Promise<void> =>
        disks.link ? real.link(from, to) : Promise.reject(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }));
    return { ...real, lstat, link };
});

/** Snapshot fixture names, oldest to newest. */
const OLD_SNAP = "2026-08-01T000000Z";
const NEW_SNAP = "2026-08-05T000000Z";

/** Create the two complete snapshot directories on disk for a fixture kit. */
async function seedSnapshots(fixture: KitFixture): Promise<void> {
    for (const name of [OLD_SNAP, NEW_SNAP]) {
        const dir = join(fixture.destination, name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "a.txt"), `content of ${name}\n`);
    }
}

describe("restore", () => {
    let fixture: KitFixture | null = null;

    afterEach(async () => {
        if (fixture !== null) {
            await rm(fixture.root, { recursive: true, force: true });
            fixture = null;
        }
    });

    it("rejects an unknown target with the configured names", async () => {
        fixture = await makeKit();
        await expect(
            fixture.kit.restore({ target: "nope", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(ConfigError);
    });

    it("rejects an unknown snapshot naming the newest complete one", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "2026-01-01T000000Z", output: join(fixture.root, "out") }),
        ).rejects.toThrow(new RegExp(`newest complete is ${NEW_SNAP}, and \`backupkit list web\` shows all of them`));
    });

    // As the shell completes it.
    it("takes the name of a snapshot with a slash behind it", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        expect((await fixture.kit.restore({ target: "web", snapshot: `${NEW_SNAP}/`, output: join(fixture.root, "out") })).snapshot).toBe(NEW_SNAP);
    });

    it("rejects when no snapshot exists at all", async () => {
        fixture = await makeKit();
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/no snapshots exist yet/);
    });

    // The disk of the archive was not mounted, and that is when somebody asks for a file back.
    it.each(["latest", "2026-08-10T120000Z"])("says when the last backup was when the archive is empty now (%s)", async (snapshot) => {
        fixture = await makeKit();
        const { clock, kit, destination, root } = fixture;
        const at = clock.now.toISOString().replace(".000", "");
        expect((await kit.run({ force: true })).targets[0].status).toBe("success");
        await expect(kit.restore({ target: "web", snapshot: "2026-01-01T000000Z", output: join(root, "out") })).rejects.toThrow(" - newest complete is ");
        await rm(join(destination, (await readdir(destination)).find((name) => name.endsWith("Z")) as string), { recursive: true });
        await expect(kit.restore({ target: "web", snapshot, output: join(root, "out") })).rejects.toThrow(
            `no complete snapshot ${snapshot === "latest" ? "" : `"${snapshot}" `}for target web - the archive is EMPTY, but this target was last backed up ${at}: is its disk mounted?`,
        );
    });

    it("rejects an existing output path", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        await mkdir(out);
        await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: out })).rejects.toThrow(
            /already exists/,
        );
    });

    it("rejects an output whose parent resolves inside an archive root", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.destination, "out") }),
        ).rejects.toThrow(/inside the archive root/);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.destination, "out") }),
        ).rejects.toThrow(/inside the archive root/);
    });

    // Invariant 11: restore's rsync talks to the remote as SENDER - the exact
    // server-to-client-write direction the >= 3.2.5 floor exists for. Every
    // scheduled transfer gates on the probe; restore used to skip it.
    it("gates on the remote rsync floor for a push target", async () => {
        let probes = 0;
        fixture = await makeKit({
            target: {
                dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "myserver" }, path: "/srv/backups" },
            },
            deps: {
                probeRemote: async () => {
                    probes += 1;
                    throw new Error("rsync 3.1.3 on myserver is below the required floor 3.2.5");
                },
            },
        });
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/below the required floor 3\.2\.5/);
        expect(probes).toBe(1);
        // Refused before any rsync ran.
        expect(fixture.execCalls.filter((call) => call.bin === "/fake/rsync")).toEqual([]);
    });

    it("rejects a missing output parent", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "missing", "out") }),
        ).rejects.toThrow(/does not exist/);
    });

    it("latest resolves to the newest complete snapshot; the copy argv never carries --delete", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        const report = await fixture.kit.restore({ target: "web", snapshot: "latest", output: out });
        expect(report).toEqual({ target: "web", snapshot: NEW_SNAP, output: out, verified: false, plan: null });
        const copy = fixture.execCalls.at(-1);
        expect(copy?.bin).toBe("/fake/rsync");
        expect(copy?.args).toEqual([
            "-a",
            "--sparse",
            "-H",
            "--no-inc-recursive",
            "--numeric-ids",
            "--chmod=ug-s",
            "--no-devices",
            "--no-specials",
            "--fake-super",
            process.getuid?.() === 0 ? "-M--super" : "-M--no-super",
            "--partial",
            "--info=stats2",
            join(fixture.destination, NEW_SNAP) + "/",
            out,
        ]);
        expect(copy?.args.some((arg) => arg.includes("--delete"))).toBe(false);
    });

    it("dryRun passes --dry-run, writes nothing, and reports the projected copy", async () => {
        fixture = await makeKit({
            deps: {
                execFn: async (bin, args, options) => {
                    fixture?.execCalls.push({ bin, args: [...args], options });
                    return makeExecResult({
                        stdout: [
                            "Number of files: 12 (reg: 10, dir: 2)",
                            "Number of regular files transferred: 10",
                            "Total transferred file size: 4,096 bytes",
                        ].join("\n"),
                    });
                },
            },
        });
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        const report = await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, dryRun: true });
        expect(report).toEqual({
            target: "web",
            snapshot: NEW_SNAP,
            output: out,
            verified: false,
            plan: { files: 10, bytes: 4096 },
        });
        // One rsync ran, it carried --dry-run, and it still carried the ingest hardening.
        expect(fixture.execCalls).toHaveLength(1);
        expect(fixture.execCalls[0].args).toContain("--dry-run");
        expect(fixture.execCalls[0].args).toContain("--info=stats2");
        expect(fixture.execCalls[0].args).toContain("--chmod=ug-s");
        expect(existsSync(out)).toBe(false);
    });

    it("dryRun with an unparsable stats block reports a null plan rather than failing", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const report = await fixture.kit.restore({
            target: "web",
            snapshot: "latest",
            output: join(fixture.root, "out"),
            dryRun: true,
        });
        expect(report.plan).toBeNull();
    });

    // The safety gates are the whole point of a preview: a dry run that says
    // "fine" on an output path the real restore would refuse is a lie.
    it("dryRun still refuses an existing output and one inside an archive root", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        await mkdir(out);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: out, dryRun: true }),
        ).rejects.toThrow(/already exists/);
        await expect(
            fixture.kit.restore({
                target: "web",
                snapshot: "latest",
                output: join(fixture.destination, "out"),
                dryRun: true,
            }),
        ).rejects.toThrow(/inside the archive root/);
    });

    it("refuses dryRun together with verify - there is nothing to verify", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({
                target: "web",
                snapshot: "latest",
                output: join(fixture.root, "out"),
                dryRun: true,
                verify: true,
            }),
        ).rejects.toThrow(RestoreError);
        expect(fixture.execCalls).toEqual([]);
    });

    // Invariant 12: `-a` implies -p and -D, so an unhardened restore recreates a
    // setuid-root binary or a /dev/mem node that a compromised push source placed
    // in its own archive - and the output is deliberately forced OUTSIDE every
    // archive root, so the nosuid/nodev mount covering the archive cannot cover
    // it. Restore hardens exactly like ingest, on the copy AND the verify pass.
    it("hardens like ingest: --chmod=ug-s, --numeric-ids and no device/special files", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        await fixture.kit.restore({
            target: "web",
            snapshot: "latest",
            output: join(fixture.root, "out"),
            verify: true,
        });
        expect(fixture.execCalls).toHaveLength(2);
        for (const call of fixture.execCalls) {
            expect(call.args).toContain("--chmod=ug-s");
            expect(call.args).toContain("--numeric-ids");
            expect(call.args).toContain("--no-devices");
            expect(call.args).toContain("--no-specials");
        }
    });

    it("honours preserveDevices: an opted-in target keeps device nodes but still strips setuid", async () => {
        fixture = await makeKit({
            target: { rsync: { ...makeTarget().rsync, preserveDevices: true } },
        });
        await seedSnapshots(fixture);
        await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") });
        const copy = fixture.execCalls.at(-1);
        expect(copy?.args).toContain("--chmod=ug-s");
        expect(copy?.args).not.toContain("--no-devices");
        expect(copy?.args).not.toContain("--no-specials");
    });

    it("restores a named snapshot", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        const report = await fixture.kit.restore({ target: "web", snapshot: OLD_SNAP, output: out });
        expect(report.snapshot).toBe(OLD_SNAP);
    });

    it.each([false, true])("asks for the recorded owners and modes, in the copy and in the check (xattrs: %s)", async (xattrs) => {
        fixture = await makeKit({ target: { rsync: { ...makeTarget().rsync, xattrs } } });
        await seedSnapshots(fixture);
        await fixture.kit.restore({ target: "web", snapshot: NEW_SNAP, output: join(fixture.root, "out"), verify: true });
        expect(fixture.execCalls).toHaveLength(2);
        for (const { args } of fixture.execCalls) {
            expect(args).toContain("--fake-super");
            // For the archive only: the output has to get the real thing.
            expect(args).toContain(process.getuid?.() === 0 ? "-M--super" : "-M--no-super");
            expect(args.includes("--xattrs")).toBe(xattrs);
        }
    });

    // The archive of a push target was written by an ordinary account on the
    // server, without --fake-super: there is nothing to undo, and an installed
    // jail script does not know the option.
    it("a push target asks its server for attributes only", async () => {
        fixture = await makeKit();
        const ssh = join(fixture.root, "ssh");
        await writeFile(ssh, `#!/bin/sh\necho ${NEW_SNAP}\n`, { mode: 0o755 });
        const target = makeTarget({
            direction: "push",
            jail: false,
            dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/srv/back[1]" },
            rsync: { ...makeTarget().rsync, xattrs: true },
        });
        const calls: string[][] = [];
        const kit = new Backupkit(
            { ...makeConfig({ configPath: join(fixture.root, "config.jsonc"), stateDir: fixture.stateDir, targets: [target] }), sshBin: ssh },
            {
                now: () => new Date("2026-08-10T12:00:00Z"),
                runtimeDir: join(fixture.root, "run"),
                env: {},
                hasTty: false,
                logger: captureLogger("error").log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }),
                probeRemote: async () => undefined as never,
                execFn: async (_bin, args) => {
                    calls.push([...args]);
                    return makeExecResult();
                },
            },
        );
        await kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true });
        const passes = calls.filter((args) => args.includes("--numeric-ids"));
        expect(passes).toHaveLength(2);
        for (const args of passes) {
            expect(args).toContain("--xattrs");
            expect(args.at(-2)).toBe(`srv:/srv/back\\[1\\]/${NEW_SNAP}/`);
            expect(args.some((arg) => arg === "--fake-super" || arg.startsWith("-M"))).toBe(false);
        }
    });

    // It was "found differences", of a copy that was right, and the docs say to delete that one.
    it.each([
        { drops: 1, says: null },
        { drops: 9, says: /^restore verify did not finish: .*rsync exit 12.*\. Everything is in \S+, but it was not checked$/s },
    ])("a link that drops during the check is no difference either (drops $drops times)", async ({ drops, says }) => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        try {
            let checks = 0;
            fixture = await makeKit({
                target: { retry: { attempts: 2 } },
                deps: {
                    execFn: async (_bin, args) => {
                        if (!args.includes("--checksum")) {
                            return makeExecResult();
                        }
                        checks += 1;
                        return makeExecResult(checks <= drops ? { exitCode: 12, stderr: "rsync: connection unexpectedly closed" } : {});
                    },
                },
            });
            await seedSnapshots(fixture);
            let done: unknown;
            void fixture.kit
                .restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true })
                .then((report) => (done = report), (error: Error) => (done = error.message));
            while (done === undefined) {
                await vi.advanceTimersByTimeAsync(checks > 0 ? 400_000 : 0);
                await new Promise((resolve) => setImmediate(resolve));
            }
            expect(checks).toBe(2);
            expect(done).toEqual(says === null ? expect.objectContaining({ verified: true }) : expect.stringMatching(says));
        } finally {
            vi.useRealTimers();
        }
    });

    it("a check that says nothing at all did not finish", async () => {
        fixture = await makeKit({ deps: { execFn: async (_bin, args) => makeExecResult(args.includes("--checksum") ? { exitCode: 11 } : {}) } });
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true })).rejects.toThrow(
            `restore verify did not finish (rsync exit 11): it did not say why. Everything is in ${out}, but it was not checked`,
        );
    });

    it("a dropped link is retried into the same output, and a restore that gives up says what to do", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        try {
            let drops = 1;
            const seen: string[][] = [];
            fixture = await makeKit({
                target: { retry: { attempts: 2 } },
                deps: {
                    execFn: async (_bin, args) => {
                        seen.push([...args]);
                        drops -= 1;
                        await writeFile(join(args.at(-1) as string, "half"), "x");
                        return makeExecResult(drops >= 0 ? { exitCode: 12, stderr: "rsync: connection unexpectedly closed" } : {});
                    },
                },
            });
            await seedSnapshots(fixture);
            const out = join(fixture.root, "out");
            const { kit } = fixture;
            /** Restore with every retry delay skipped. */
            const restore = async (): Promise<unknown> => {
                let done = false;
                const before = seen.length;
                const running = kit
                    .restore({ target: "web", snapshot: "latest", output: out })
                    .catch((error: unknown) => error)
                    .finally(() => (done = true));
                while (!done) {
                    // Not before rsync runs: the disk of the archive gets its time to answer.
                    await vi.advanceTimersByTimeAsync(seen.length > before ? 400_000 : 0);
                    await new Promise((resolve) => setImmediate(resolve));
                }
                return running;
            };
            expect(await restore()).toMatchObject({ output: out });
            expect(seen).toHaveLength(2);
            expect(seen[1]).toEqual(seen[0]);
            expect(seen[0]).toContain("--partial");

            drops = 9;
            await rm(out, { recursive: true });
            const failed = await restore();
            expect(failed).toBeInstanceOf(RestoreError);
            expect(String(failed)).toContain(`whatever was copied is in ${out}; delete that before you try again`);
        } finally {
            vi.useRealTimers();
        }
    });

    /** Restore over scripted results of rsync, with the output of the first pass really there. */
    async function scripted(results: Parameters<typeof makeExecResult>[0][], options: { verify?: boolean; dryRun?: boolean } = {}) {
        const calls: string[][] = [];
        const { log, lines } = captureLogger("info");
        const kit = await makeKit({
            deps: {
                logger: log,
                execFn: async (_bin, args) => {
                    calls.push([...args]);
                    if (!args.includes("--dry-run")) {
                        await mkdir(args.at(-1) as string, { recursive: true });
                        await writeFile(join(args.at(-1) as string, "a.txt"), "x");
                    }
                    return makeExecResult(results[Math.min(calls.length, results.length) - 1]);
                },
            },
        });
        fixture = kit;
        await seedSnapshots(kit);
        const outcome = await kit.kit
            .restore({ target: "web", snapshot: "latest", output: join(kit.root, "out"), ...options })
            .catch((error: unknown) => error);
        return { outcome, calls, lines, out: join(kit.root, "out") };
    }

    // Without root and with --xattrs, rsync closes a read-only directory before
    // its files are in. One of mode 0000 stayed empty in a second pass as well.
    it("what the first pass could not write gets one with every folder open, and one that gives the modes", async () => {
        const denied = { exitCode: 23, stderr: 'rsync: [receiver] mkstemp "/out/ro/.f.x" failed: Permission denied (13)' };
        const fine = await scripted([denied, {}, {}]);
        expect(fine.outcome).toMatchObject({ snapshot: NEW_SNAP });
        expect(fine.calls).toHaveLength(3);
        expect(fine.calls[1]).toEqual(fine.calls[0].map((arg) => (arg === "--chmod=ug-s" ? "--chmod=ug-s,Du+rwx" : arg)));
        expect(fine.calls[2]).toEqual(fine.calls[0]);
        await rm(fixture?.root as string, { recursive: true, force: true });

        const failed = await scripted([denied]);
        expect(failed.outcome).toBeInstanceOf(RestoreError);
        expect(failed.calls).toHaveLength(3);
        await rm(fixture?.root as string, { recursive: true, force: true });

        // A preview writes nothing a second pass could build on.
        expect((await scripted([denied], { dryRun: true })).calls).toHaveLength(1);
    });

    // exFAT and most network shares: the further names of a file were missing, and so the restore failed.
    it("on a disk without hard links every name is a file of its own", async () => {
        disks.link = false;
        try {
            const { outcome, calls, out } = await scripted([{}], { verify: true });
            expect(outcome).toMatchObject({ verified: true });
            expect(calls[0]).not.toContain("-H");
            expect(await readdir(out)).toEqual(["a.txt"]);
            // A preview does not make the folder, so it cannot try.
            await rm(fixture?.root as string, { recursive: true, force: true });
            expect((await scripted([{}], { dryRun: true })).calls[0]).toContain("-H");
        } finally {
            disks.link = true;
        }
    });

    describe("owners, modes or times that the disk does not take", () => {
        const chown = 'rsync: [receiver] chown "/out/.a.txt.AbCdEf" failed: Operation not permitted (1)';

        it("are a warning, and no failure", async () => {
            const { outcome, calls, lines, out } = await scripted([{ exitCode: 23, stderr: chown }], { verify: true });
            expect(outcome).toMatchObject({ verified: true });
            // Nothing that a second pass can do about it.
            expect(calls).toHaveLength(2);
            expect(lines.filter((line) => line.includes("WARN"))).toEqual([
                expect.stringContaining(`every file was restored to ${out}, but not with all of their owners, permissions, times or attributes: ${chown}`),
            ]);
        });

        it("a restore with attributes keeps those then", async () => {
            const calls: string[][] = [];
            fixture = await makeKit({
                target: { rsync: { ...makeTarget().rsync, xattrs: true } },
                deps: { execFn: async (_bin, args) => (calls.push([...args]), makeExecResult({ exitCode: 23, stderr: chown })) },
            });
            await seedSnapshots(fixture);
            await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") });
            expect(calls.map((args) => args.includes("--xattrs"))).toEqual([true]);
        });

        it("next to something else are a failure", async () => {
            const { outcome } = await scripted([{ exitCode: 23, stderr: `${chown}\nrsync: [receiver] mkstemp "/out/.b.AbCdEf" failed: File name too long (63)` }]);
            expect(outcome).toBeInstanceOf(RestoreError);
        });
    });

    // With `preserveDevices`: "FAILED ... delete that before you try again", of a copy that has every file, and again at every try.
    it.each([1, 7])("%i sockets that cannot be made there are a warning, and no difference in the check", async (count) => {
        const stderr = (dir: string): string => Array.from({ length: count }, (_, at) => `rsync: [generator] mknod "${dir}/d/sock${at}" failed: Invalid argument (22)`).join("\n");
        const calls: string[][] = [];
        const { log, lines } = captureLogger("warn");
        fixture = await makeKit({
            target: { rsync: { ...makeTarget().rsync, preserveDevices: true } },
            deps: {
                logger: log,
                execFn: async (_bin, args) => {
                    calls.push([...args]);
                    await writeFile(join(args.at(-1) as string, "a.txt"), "x");
                    return makeExecResult(calls.length === 1 ? { exitCode: 23, stderr: stderr(args.at(-1) as string) } : {});
                },
            },
        });
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        expect(await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true })).toMatchObject({ verified: true });
        expect(lines).toEqual([
            expect.stringContaining(
                count === 1
                    ? `every file was restored to ${out}, but 1 socket, pipe or device could not be made there: d/sock0`
                    : `every file was restored to ${out}, but 7 sockets, pipes or devices could not be made there: d/sock0, d/sock1, d/sock2, d/sock3, d/sock4, ...`,
            ),
        ]);
        expect(calls.map((args) => args.includes("--no-specials"))).toEqual([false, true]);
    });

    // Without root, rsync says it on stdout and exits 0: "Restored", "contents verified", and the device was not there.
    it.each([true, false])("devices that this account may not make are named when they are wanted (%s)", async (preserveDevices) => {
        const { log, lines } = captureLogger("warn");
        fixture = await makeKit({
            target: { rsync: { ...makeTarget().rsync, preserveDevices } },
            deps: {
                logger: log,
                execFn: async (_bin, args) => {
                    await writeFile(join(args.at(-1) as string, "a.txt"), "x");
                    return makeExecResult({ stdout: 'skipping non-regular file "dev/null"\nskipping non-regular file "dev/zero"\n' });
                },
            },
        });
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        expect(await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true })).toMatchObject({ verified: true });
        expect(lines).toEqual(preserveDevices ? [expect.stringContaining(`every file was restored to ${out}, but 2 sockets, pipes or devices could not be made there: dev/null, dev/zero`)] : []);
    });

    describe("a snapshot whose attributes macOS keeps in `._name` files", () => {
        const sidecar = 'rsync: [sender] get_xattr_names: llistxattr("/a/2026-08-05T000000Z/._a.txt",1024) failed: Operation not permitted (1)';

        it("problems with only those are none, in the copy and in the check", async () => {
            const { outcome, calls } = await scripted([{ exitCode: 23, stderr: sidecar }], { verify: true });
            expect(outcome).toMatchObject({ verified: true });
            expect(calls).toHaveLength(2);
        });

        it.each([
            { exitCode: 23, stderr: `${sidecar}\nrsync: [sender] send_files failed to open "/a/x": Permission denied (13)` },
            { exitCode: 23, stderr: sidecar, truncated: true },
            { exitCode: 11, stderr: sidecar },
        ])("anything else still fails the restore (%#)", async (result) => {
            expect((await scripted([result])).outcome).toBeInstanceOf(RestoreError);
        });

        // It was missing from the restore, which said that everything was verified.
        it("a file whose attributes cannot be read is copied without them", async () => {
            const calls: string[][] = [];
            fixture = await makeKit({
                target: { rsync: { ...makeTarget().rsync, xattrs: true } },
                deps: {
                    execFn: async (_bin, args) => {
                        calls.push([...args]);
                        return makeExecResult(args.includes("--xattrs") ? { exitCode: 23, stderr: sidecar } : {});
                    },
                },
            });
            await seedSnapshots(fixture);
            await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true });
            expect(calls.map((args) => args.includes("--xattrs"))).toEqual([true, false, false]);
        });

        it.each([
            { platform: "darwin", beside: true, excluded: true },
            { platform: "darwin", beside: false, excluded: false },
            { platform: "linux", beside: true, excluded: false },
        ] as const)("they are not restored as files of their own: $excluded ($platform, one next to the snapshot: $beside)", async ({ platform, beside, excluded }) => {
            const spy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
            try {
                fixture = await makeKit();
                await seedSnapshots(fixture);
                if (beside) {
                    await writeFile(join(fixture.destination, `._${NEW_SNAP}`), "x");
                }
                await fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true });
                expect(fixture.execCalls.map(({ args }) => args.some((arg) => arg.startsWith("--filter=merge ")))).toEqual([excluded, excluded]);
            } finally {
                spy.mockRestore();
            }
        });
    });

    // rsync wrote README over readme, counted both and exited 0.
    it("a disk that merges names fails the restore, and says how many are missing and where the rest is", async () => {
        const spy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        try {
            const stats = (files: number): { stdout: string } => ({
                stdout: `Number of files: ${files} (reg: ${files - 1}, dir: 1)\nNumber of regular files transferred: ${files - 1}\nTotal transferred file size: 9 bytes`,
            });
            const { outcome, out } = await scripted([stats(4)]);
            expect(outcome).toBeInstanceOf(RestoreError);
            expect(String(outcome)).toContain(`2 names of snapshot ${NEW_SNAP} could not be restored`);
            expect(String(outcome)).toContain("only in upper and lower case or in how an accent is written");
            expect(String(outcome)).toContain(`Everything else is in ${out}`);
            await rm(fixture?.root as string, { recursive: true, force: true });
            expect((await scripted([stats(2)])).outcome).toMatchObject({ output: expect.any(String) });
        } finally {
            spy.mockRestore();
        }
    });

    // Mode 0000, like /etc/shadow on some systems: the copy is right, but its
    // owner may not read it back, and rsync calls that a difference.
    it.skipIf(process.getuid?.() === 0)("verify: a restored file you may not read is named as unchecked, not as different", async () => {
        let differs = [">fc........ caf\\#303\\#251"];
        const { log, lines } = captureLogger("info");
        fixture = await makeKit({
            deps: {
                logger: log,
                execFn: async (_bin, args) => {
                    const out = args.at(-1) as string;
                    if (args.includes("--dry-run")) {
                        return makeExecResult({ stdout: `${differs.join("\n")}\n` });
                    }
                    await writeFile(join(out, "caf\u00e9"), "x", { mode: 0o000 });
                    await writeFile(join(out, "open"), "x");
                    return makeExecResult();
                },
            },
        });
        await seedSnapshots(fixture);
        const { kit, root } = fixture;
        const restore = (name: string) => kit.restore({ target: "web", snapshot: "latest", output: join(root, name), verify: true });
        expect(await restore("one")).toMatchObject({ verified: true });
        expect(lines.some((line) => line.includes("1 restored file could not be checked, because you may not read it: caf\u00e9"))).toBe(true);
        differs = [...differs, ">fc........ open"];
        await expect(restore("two")).rejects.toThrow(/open/);
    });

    it.skipIf(process.getuid?.() === 0)("verify: nor is a folder below one that you may not look into", async () => {
        const stat = 'rsync: [generator] recv_generator: failed to stat "/out/d/e": Permission denied (13)';
        let stderr = stat;
        const { log, lines } = captureLogger("info");
        fixture = await makeKit({
            deps: {
                logger: log,
                execFn: async (_bin, args) => {
                    if (args.includes("--dry-run")) {
                        return makeExecResult({ exitCode: 23, stdout: "cd+++++++++ d/e/\n>f+++++++++ d/e/x\n", stderr });
                    }
                    await mkdir(join(args.at(-1) as string, "d", "e"), { recursive: true });
                    await writeFile(join(args.at(-1) as string, "d", "e", "x"), "x");
                    await chmod(join(args.at(-1) as string, "d"), 0o000);
                    return makeExecResult();
                },
            },
        });
        await seedSnapshots(fixture);
        const { kit, root } = fixture;
        const restore = (name: string) =>
            kit.restore({ target: "web", snapshot: "latest", output: join(root, name), verify: true }).finally(() => chmod(join(root, name, "d"), 0o700));
        expect(await restore("one")).toMatchObject({ verified: true });
        expect(lines.some((line) => line.includes("2 restored files could not be checked, because you may not read them: d/e, d/e/x"))).toBe(true);
        // Something that the check itself could not read is no answer.
        stderr = `${stat}\nrsync: [sender] read errors mapping "/a/y": Input/output error (5)`;
        await expect(restore("two")).rejects.toThrow(/^restore verify did not finish \(rsync exit 23\): .*read errors mapping .* Everything is in \S+, but it was not checked$/s);
    });

    it("a failing copy is a RestoreError, never a silent success", async () => {
        fixture = await makeKit({
            deps: { execFn: async () => makeExecResult({ exitCode: 11, stderr: "disk full" }) },
        });
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/exit 11/);
        // Nothing was copied, so a second try needs nothing either.
        expect(existsSync(join(fixture.root, "out"))).toBe(false);
    });

    // Each had found the path free, and rsync mixed two snapshots in it.
    it("of two restores into one output only the first gets it", async () => {
        let arrived = 0;
        let release = (): void => undefined;
        const both = new Promise<void>((resolve) => (release = resolve));
        fixture = await makeKit({
            deps: {
                execFn: async (_bin, args) => {
                    await writeFile(join(args.at(-1) as string, "a.txt"), args.at(-2) as string);
                    await both;
                    return makeExecResult();
                },
            },
        });
        await seedSnapshots(fixture);
        const { kit, root, destination } = fixture;
        const out = join(root, "out");
        const outcomes = await Promise.all(
            [OLD_SNAP, NEW_SNAP].map((snapshot) =>
                kit.restore({ target: "web", snapshot, output: out }).then(({ snapshot: name }) => name, String).finally(() => {
                    arrived += 1;
                    release();
                }),
            ),
        );
        expect(arrived).toBe(2);
        const winner = outcomes.find((outcome) => outcome.endsWith("Z")) as string;
        expect(outcomes.filter((outcome) => outcome !== winner)).toEqual([expect.stringContaining(`output path ${out} already exists`)]);
        expect(await readFile(join(out, "a.txt"), "utf8")).toBe(`${join(destination, winner)}/`);
    });

    it.skipIf(process.getuid?.() === 0)("an output that cannot be made says why", async () => {
        fixture = await makeKit({ deps: { execFn: async () => makeExecResult() } });
        await seedSnapshots(fixture);
        const closed = join(fixture.root, "closed");
        await mkdir(closed, { mode: 0o500 });
        await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(closed, "out") })).rejects.toThrow(/cannot make the output folder: .*(EACCES|permission)/i);
    });

    // Ctrl-C said nothing about the half of it that was there, and a `kill` left rsync running.
    describe("stop() ends it", () => {
        /** Restore, stopping the moment rsync call `at` (from 0) runs, which then ends as a killed one does; `files` are there by then. */
        async function stopped(at: number, files: number, verify = false): Promise<{ error: string; signals: boolean[]; out: string }> {
            const signals: boolean[] = [];
            fixture = await makeKit({
                deps: {
                    execFn: async (_bin, args, options) => {
                        if (files > 0 && !args.includes("--dry-run")) {
                            await writeFile(join(args.at(-1) as string, "a.txt"), "a");
                        }
                        if (signals.length === at) {
                            await fixture?.kit.stop();
                        }
                        signals.push(options?.signal?.aborted === true);
                        return signals.at(-1) === true ? makeExecResult({ exitCode: null, signal: "SIGTERM" }) : makeExecResult();
                    },
                },
            });
            await seedSnapshots(fixture);
            const out = join(fixture.root, "out");
            const error = await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify }).then(() => "", String);
            return { error, signals, out };
        }

        it("while it copies, and names the folder that is not complete", async () => {
            const { error, signals, out } = await stopped(0, 1);
            expect(error).toBe(`RestoreError: stopped before the restore was done - ${out} is NOT complete, so delete it before you try again`);
            expect(signals).toEqual([true]);
        });

        it("before anything was copied, and leaves nothing", async () => {
            const { error, out } = await stopped(0, 0);
            expect(error).toBe("RestoreError: stopped before the restore was done - nothing was copied");
            expect(existsSync(out)).toBe(false);
        });

        it("while it verifies, and says that everything is there", async () => {
            const { error, signals, out } = await stopped(1, 1, true);
            expect(error).toBe(`RestoreError: stopped before the restore was done - everything is in ${out}, but it was not checked`);
            expect(signals).toEqual([false, true]);
        });

        it("while it waits to try a dropped link again, without another try", async () => {
            let calls = 0;
            fixture = await makeKit({
                deps: {
                    execFn: async () => {
                        calls += 1;
                        setTimeout(() => void fixture?.kit.stop(), 20);
                        return makeExecResult({ exitCode: 12, stderr: "rsync: connection unexpectedly closed" });
                    },
                },
            });
            await seedSnapshots(fixture);
            await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).rejects.toThrow("nothing was copied");
            expect(calls).toBe(1);
        });

        // The scheduler and the restore had one signal, that of whichever came first.
        it("next to a running scheduler, which ends as well", async () => {
            let began = (): void => undefined;
            const copying = new Promise<void>((resolve) => (began = resolve));
            fixture = await makeKit({
                deps: {
                    execFn: (_bin, _args, options) =>
                        new Promise((resolve) => {
                            began();
                            options?.signal?.addEventListener("abort", () => resolve(makeExecResult({ exitCode: 20 })));
                        }),
                },
            });
            await seedSnapshots(fixture);
            const restoring = expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).rejects.toThrow("stopped before the restore was done");
            await copying;
            const scheduling = fixture.kit.start();
            await vi.waitFor(() => expect((fixture as KitFixture).kit).toHaveProperty("startPromise", expect.any(Promise)), 30_000);
            await fixture.kit.stop();
            await Promise.all([restoring, scheduling]);
        });

        it("before it began: nothing is started", async () => {
            const seen: unknown[] = [];
            fixture = await makeKit({ deps: { execFn: async (_bin, args) => (seen.push(args), makeExecResult()) } });
            await seedSnapshots(fixture);
            const running = fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") });
            await fixture.kit.stop();
            await expect(running).rejects.toThrow("stopped before the restore was done - nothing was copied");
            expect(seen).toEqual([]);
            // And it does not stick to the next one.
            await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).resolves.toMatchObject({ snapshot: NEW_SNAP });
        });
    });

    it("verify: a clean checksum pass reports verified true and never passes --delete", async () => {
        fixture = await makeKit();
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        const report = await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true });
        expect(report.verified).toBe(true);
        const verify = fixture.execCalls.at(-1);
        expect(verify?.args).toContain("--checksum");
        expect(verify?.args).toContain("--dry-run");
        expect(verify?.args.some((arg) => arg.includes("--delete"))).toBe(false);
    });

    it("verify: output that was cut off is not a clean pass", async () => {
        let call = 0;
        const limits: (number | undefined)[] = [];
        const few: string[][] = [];
        fixture = await makeKit({ deps: { execFn: async (_bin, _args, options) => {
            limits.push(options?.maxCapturedChars);
            few.push([
                'rsync: [sender] failed to read xattr rsync.%stat for "/a/2026-08-10T000000Z/docs/._x": Operation not permitted (1)',
                'rsync: [sender] send_files failed to open "/a/2026-08-10T000000Z/docs/x": Permission denied (13)',
            ].map((line) => typeof options?.fewOf?.(line)));
            return makeExecResult({ truncated: (call += 1) === 2 });
        } } });
        await seedSnapshots(fixture);
        const out = join(fixture.root, "out");
        // It said "found differences", of a restore without a single one: a disk that keeps no modes differs in every file.
        await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true })).rejects.toThrow(
            new RestoreError(`restore verify did not finish: rsync printed more than backupkit can read. Everything is in ${out}, but it was not checked`),
        );
        expect(limits).toEqual([16 * 1024 * 1024, 16 * 1024 * 1024]);
        // One for each file on an exFAT disk: 100,000 of them filled that, and no snapshot could be restored.
        expect(few).toEqual([["string", "object"], ["string", "object"]]);
    });

    it("verify: a content-change itemize line is a RestoreError listing the path", async () => {
        let call = 0;
        fixture = await makeKit({
            deps: {
                execFn: async () => {
                    call += 1;
                    // First call = copy (clean); second = verify (differs).
                    return makeExecResult({ stdout: call === 2 ? ">f.st...... a.txt\n" : "" });
                },
            },
        });
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true }),
        ).rejects.toThrow(/a\.txt/);
    });
});

// A Mac shows root the files on an external disk as those of user 99, and no record says whose they were.
describe("a restore by root of an archive that was made without it", () => {
    it.each([
        { name: "a file of nobody", owner: 99, warns: true },
        { name: "a file of somebody", owner: 501, warns: false },
        { name: "not root", owner: 99, uid: 501, warns: false },
        { name: "not a Mac", owner: 99, platform: "linux" as const, warns: false },
    ])("$name", async ({ owner, uid = 0, platform = "darwin" as const, warns }) => {
        const { log, lines } = captureLogger("warn");
        const copied = async (_bin: string, args: readonly string[]) => {
            await writeFile(join(args.at(-1) as string, "a"), "x");
            return makeExecResult();
        };
        const fixture = await makeKit({ deps: { logger: log, execFn: copied } });
        try {
            await seedSnapshots(fixture);
            const out = join(fixture.root, "out");
            owners.set(join(out, "a"), owner);
            vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(uid);
            vi.spyOn(process, "platform", "get").mockReturnValue(platform);
            await fixture.kit.restore({ target: "web", snapshot: "latest", output: out });
            expect(lines.filter((line) => line.includes("Restore without sudo"))).toHaveLength(warns ? 1 : 0);
            // Nor for an archive on a server, whose disk is another one.
            lines.length = 0;
            const { warnUnknownOwner } = fixture.kit as unknown as { warnUnknownOwner(target: unknown, output: string): Promise<void> };
            await warnUnknownOwner.call(fixture.kit, { ...fixture.target, dst: { kind: "remote" } }, out);
            expect(lines).toEqual([]);
        } finally {
            vi.restoreAllMocks();
            owners.clear();
            await rm(fixture.root, { recursive: true, force: true });
        }
    });
});

const rsync = await probeLocalRsync(null).catch(() => null);

// Root needs no stand-ins: it can set everything itself.
describe.skipIf(rsync === null || process.getuid?.() === 0)("restore of an archive written without root (real rsync)", () => {
    // On Linux the symlink came back as a small file holding its target, and
    // everywhere a private key came back with other permissions than it had.
    it.for(["this version", "3.2.8"])("gives back the real modes and symlinks, not what the archive holds for them (%s)", async (as, context) => {
        const { bin, version } = rsync as { bin: string; version: string };
        const fixture = await makeKit({ deps: { execFn: exec, probeRsync: async () => ({ bin, version: as === "3.2.8" ? as : version }) } });
        try {
            const { source, destination, root } = fixture;
            await writeFile(join(source, "key"), "secret");
            await chmod(join(source, "key"), 0o400);
            await symlink("a.txt", join(source, "link"));
            const snapshot = join(destination, NEW_SNAP);
            const saved = await exec(bin, ["-a", "--fake-super", "--chmod=ug-s", `${source}/`, snapshot]);
            // A temp dir on a filesystem without extended attributes.
            context.skip(saved.exitCode !== 0);
            expect((await lstat(join(snapshot, "key"))).mode & 0o777).toBe(0o600);

            const out = join(root, "out");
            const report = await fixture.kit.restore({ target: "web", snapshot: "latest", output: out, verify: true });
            expect(report.verified).toBe(true);
            expect((await lstat(join(out, "key"))).mode & 0o777).toBe(0o400);
            expect(await readlink(join(out, "link"))).toBe("a.txt");
            expect(await readFile(join(out, "link"), "utf8")).toBe("alpha\n");
        } finally {
            await rm(fixture.root, { recursive: true, force: true });
        }
    });
});
