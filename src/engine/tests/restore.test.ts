/**
 * Restore safety tests (spec section 8, security invariant 7): existing
 * output refused, output inside an archive root refused, `latest` resolution,
 * unknown-snapshot messaging, and the copy/verify argv - which never carries
 * `--delete`.
 */

import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { exec } from "../../exec/exec.js";
import { probeLocalRsync } from "../../rsync/rsync.js";
import { ConfigError, RestoreError } from "../../shared/errors.js";
import { Backupkit } from "../backupkit.js";
import { captureLogger, makeConfig, makeExecResult, makeKit, makeTarget, type KitFixture } from "./fakes.js";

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
        ).rejects.toThrow(new RegExp(`newest complete is ${NEW_SNAP}`));
    });

    it("rejects when no snapshot exists at all", async () => {
        fixture = await makeKit();
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/no snapshots exist yet/);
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
            "--numeric-ids",
            "--chmod=ug-s",
            "--no-devices",
            "--no-specials",
            "--fake-super",
            process.getuid?.() === 0 ? "-M--super" : "-M--no-super",
            "--partial",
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
            dst: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/srv/backups" },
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
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.2.7" }),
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
            expect(args.some((arg) => arg === "--fake-super" || arg.startsWith("-M"))).toBe(false);
        }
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
                const running = kit
                    .restore({ target: "web", snapshot: "latest", output: out })
                    .catch((error: unknown) => error)
                    .finally(() => (done = true));
                while (!done) {
                    await vi.advanceTimersByTimeAsync(400_000);
                    await new Promise((resolve) => setImmediate(resolve));
                }
                return running;
            };
            expect(await restore()).toMatchObject({ output: out });
            expect(seen).toHaveLength(2);
            expect(seen[1]).toEqual(seen[0]);
            expect(seen[0]).toContain("--partial");

            drops = 9;
            const failed = await restore();
            expect(failed).toBeInstanceOf(RestoreError);
            expect(String(failed)).toContain(`whatever was copied is in ${out}; delete that before you try again`);
        } finally {
            vi.useRealTimers();
        }
    });

    it("a failing copy is a RestoreError, never a silent success", async () => {
        fixture = await makeKit({
            deps: { execFn: async () => makeExecResult({ exitCode: 11, stderr: "disk full" }) },
        });
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") }),
        ).rejects.toThrow(/exit 11/);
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
        fixture = await makeKit({ deps: { execFn: async () => makeExecResult({ truncated: (call += 1) === 2 }) } });
        await seedSnapshots(fixture);
        await expect(
            fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out"), verify: true }),
        ).rejects.toThrow(RestoreError);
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

const rsync = await probeLocalRsync(null).catch(() => null);

// Root needs no stand-ins: it can set everything itself.
describe.skipIf(rsync === null || process.getuid?.() === 0)("restore of an archive written without root (real rsync)", () => {
    // On Linux the symlink came back as a small file holding its target, and
    // everywhere a private key came back with other permissions than it had.
    it("gives back the real modes and symlinks, not what the archive holds for them", async (context) => {
        const bin = (rsync as { bin: string }).bin;
        const fixture = await makeKit({ deps: { execFn: exec, probeRsync: async () => ({ bin, version: "3.2.7" }) } });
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
