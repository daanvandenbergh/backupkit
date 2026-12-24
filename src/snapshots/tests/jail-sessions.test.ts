/**
 * What the push jail holds against a key that opens SEVERAL sessions at once.
 *
 * Checking a path proves something about the moment of the check. A second
 * session with the same key can swap that path for a symlink before the first
 * one uses it, and two stock rsyncs wrote a key into a directory outside the
 * archive that way - as root, on a server that also holds other archives. The
 * jail answers with one writer per archive at a time and a destination that can
 * only ever be created as a directory; these tests are that promise.
 */

import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exec, type ExecResult } from "../../exec/exec.js";
import { probeLocalRsync } from "../../rsync/rsync.js";
import { quoteShellArg } from "../../ssh/internal/quote.js";
import { FakeBinDir } from "../../ssh/tests/fake-bin.js";

/** Absolute path of the shipped jail script. */
const SCRIPT = fileURLToPath(new URL("../internal/backupkit-remote.sh", import.meta.url));

/** The snapshot being written. */
const SNAP = "2026-08-10T031502Z";

/** An older, complete snapshot. */
const BASE = "2026-08-01T000000Z";

/** What `mv` answers while a transfer runs. */
const BUSY = "backupkit-remote: another transfer into this archive is still running";

/** Render an argv array exactly the way runRemote does: one quoted shell word each. */
function quoted(argv: string[]): string {
    return argv.map(quoteShellArg).join(" ");
}

/** Poll until `check` holds, or fail after five seconds. */
async function until(check: () => Promise<boolean>): Promise<void> {
    const end = Date.now() + 5_000;
    while (!(await check())) {
        expect(Date.now()).toBeLessThan(end);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe("backupkit-remote: one key, several sessions", () => {
    let root: string;
    let fake: FakeBinDir;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), "backupkit-jail-sessions-")));
        fake = await FakeBinDir.create();
        await fake.install("rsync");
        await mkdir(join(root, `${SNAP}.partial`));
        await mkdir(join(root, BASE));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
        await fake.dispose();
    });

    /** Run one jailed session; the first fake rsync of a test stays busy for `busyMs`. */
    function session(command: string, busyMs = 0, env: Record<string, string> = {}): Promise<ExecResult> {
        return exec("/bin/sh", [SCRIPT, root], {
            env: { ...fake.env({ rsync: [{ sleepMs: busyMs }, {}] }), ...env, SSH_ORIGINAL_COMMAND: command },
            timeoutMs: 15_000,
        });
    }

    /** A receiving (writing) rsync command with the given options. */
    const receive = (options = "-logDtpre.iLsfxCIvu"): string => `rsync --server ${options} . ${root}/${SNAP}.partial`;

    /** How many rsyncs have started so far. */
    const started = async (): Promise<number> => (await fake.calls()).length;

    describe("while a transfer is writing into the archive", () => {
        it.each([
            ["a second transfer", () => receive()],
            ["a read of the unfinished snapshot", () => `rsync --server --sender -logDtpre.iLsfx . ${root}/${SNAP}.partial/`],
            // rsync reads the `n` in these as the value of another option.
            ["a transfer that hides an n in -T", () => receive("-Tn")],
            ["a transfer that hides an n in -e", () => receive("-len.iLsfx")],
            ["a dry run that may be switched off again", () => receive("-nlogDtpre.iLsfx --no-dry-run")],
            ["a dry run switched off before it is asked for", () => receive("--no-dry-run -nlogDtpre.iLsfx")],
        ])("%s waits until it is done", async (_label, command) => {
            const first = session(receive(), 1_200);
            await until(async () => (await started()) === 1);
            const second = session(command());
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(await started()).toBe(1);
            expect((await first).exitCode).toBe(0);
            expect((await second).exitCode).toBe(0);
            expect(await started()).toBe(2);
        });

        it.each([
            ["a dry run (the size estimate, verify)", () => receive("-nlogDtpre.iLsfxCIvu --stats")],
            ["a restore of a finished snapshot", () => `rsync --server --sender -logDtpre.iLsfx . ${root}/${BASE}/`],
        ])("%s does not wait", async (_label, command) => {
            const first = session(receive(), 1_500);
            await until(async () => (await started()) === 1);
            let done = false;
            void first.then(() => (done = true));
            expect((await session(command())).exitCode).toBe(0);
            expect(done).toBe(false);
            await first;
        });

        it.each([
            ["promote", [`${SNAP}.partial`, SNAP]],
            ["delete phase 1", [BASE, `${BASE}.deleting`]],
        ])("a rename (%s) is refused with the reason, and works afterwards", async (_label, [from, to]) => {
            const rename = quoted(["mv", "--", `${root}/${from}`, `${root}/${to}`]);
            const first = session(receive(), 1_200);
            await until(async () => (await started()) === 1);
            const refused = await session(rename);
            expect({ exit: refused.exitCode, stderr: refused.stderr.trim() }).toEqual({ exit: 1, stderr: BUSY });
            expect(existsSync(join(root, from))).toBe(true);
            await first;
            expect(await session(rename)).toMatchObject({ exitCode: 0, stderr: "" });
            expect(existsSync(join(root, to))).toBe(true);
        });

        it("the holder can still refresh and look at its own lock", async () => {
            const lock = join(root, ".backupkit.lock");
            await mkdir(lock);
            const first = session(receive(), 1_200);
            await until(async () => (await started()) === 1);
            expect((await session(quoted(["mkdir", "--", `${lock}/${SNAP}`]))).exitCode).toBe(0);
            expect((await session(quoted(["find", lock, "-maxdepth", "1", "-mindepth", "1", "-print0"]))).stdout).toContain(SNAP);
            await first;
        });
    });

    it("the exit code of the transfer comes through the lock", async () => {
        const result = await session(receive(), 0, { FAKE_RSYNC_CALLS: JSON.stringify([{ exit: 23, stderr: "partial" }]) });
        expect(result).toMatchObject({ exitCode: 23, stderr: "partial" });
    });

    describe("the lock tool of the server", () => {
        /** Install a stub lock tool that answers its probe with `probe` and logs what it is asked to run. */
        async function stub(name: string, probe: number): Promise<void> {
            const path = join(fake.dir, name);
            await writeFile(path, `#!/bin/sh\necho "$*" >> "${fake.dir}/tool.log"\ncase "$*" in *" true") exit ${probe} ;; esac\nexit 0\n`);
            await chmod(path, 0o755);
        }

        /** A PATH with only the stubs, the fake rsync and what the script itself runs. */
        async function bareEnv(): Promise<Record<string, string>> {
            await symlink("/bin/mv", join(fake.dir, "mv"));
            await symlink(process.execPath, join(fake.dir, "node"));
            return { PATH: fake.dir };
        }

        /** What the stub tool was asked to run, one line per call. */
        const asked = async (): Promise<string[]> => (await readFile(join(fake.dir, "tool.log"), "utf8")).trim().split("\n");

        it.each([
            ["flock", "-n", "", 0],
            ["flock", "-n", "", 1],
            ["lockf", "-k -s -t 0", "-k -s ", 0],
            ["lockf", "-k -s -t 0", "-k -s ", 75],
        ])("%s: probes with %s and runs the transfer under it", async (tool, probeFlags, runFlags, probe) => {
            await stub(tool, probe);
            expect((await session(receive(), 0, await bareEnv())).exitCode).toBe(0);
            const file = `${root}/.backupkit.transfer`;
            expect(await asked()).toEqual([
                `${probeFlags} ${file} true`,
                `${runFlags}${file} rsync --server -logDtpre.iLsfxCIvu . ${root}/${SNAP}.partial/`,
            ]);
        });

        it.each([
            ["flock", 66],
            ["lockf", 71],
        ])("%s cannot lock on this filesystem (exit %i): the backup still runs", async (tool, probe) => {
            await stub(tool, probe);
            const env = await bareEnv();
            expect((await session(receive(), 0, env)).exitCode).toBe(0);
            expect(await started()).toBe(1);
            expect((await session(quoted(["mv", "--", `${root}/${SNAP}.partial`, `${root}/${SNAP}`]), 0, env)).exitCode).toBe(0);
            expect(existsSync(join(root, SNAP))).toBe(true);
        });

        it("a server with neither tool still takes backups", async () => {
            const env = await bareEnv();
            expect(await session(receive(), 0, env)).toMatchObject({ exitCode: 0, stderr: "" });
            expect(await started()).toBe(1);
        });
    });
});

const rsync = await probeLocalRsync(null).catch(() => null);

describe.skipIf(rsync === null)("backupkit-remote: the escapes, with real rsyncs", () => {
    let dir: string;
    let ssh: string;

    beforeEach(async () => {
        dir = await realpath(await mkdtemp(join(tmpdir(), "backupkit-jail-escape-")));
        await mkdir(join(dir, "archive"));
        await mkdir(join(dir, "outside"));
        await writeFile(join(dir, "outside", "authorized_keys"), "original");
        ssh = join(dir, "ssh");
        await writeFile(
            ssh,
            `#!/bin/sh\nshift\nSSH_ORIGINAL_COMMAND="$*" exec /bin/sh "${SCRIPT}" "${dir}/archive"\n`,
        );
        await chmod(ssh, 0o755);
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    /** Push with the real client over the fake ssh, as an attacker would: any options, any source. */
    function push(args: string[]): Promise<ExecResult> {
        const bin = (rsync as { bin: string }).bin;
        return exec(bin, ["-e", ssh, "--timeout=20", ...args, `h:${dir}/archive/${SNAP}.partial`], {
            env: { PATH: `${join(bin, "..")}:/usr/bin:/bin`, LC_ALL: "C" },
            timeoutMs: 30_000,
        });
    }

    it("a transfer of one symlink cannot become the destination of the next one", async () => {
        await symlink(join(dir, "outside"), join(dir, "link"));
        await push(["-l", join(dir, "link")]);
        const partial = join(dir, "archive", `${SNAP}.partial`);
        expect((await lstat(partial)).isDirectory()).toBe(true);
        expect(await readdir(partial)).toEqual(["link"]);
    });

    it("a second session cannot swap a directory for a symlink under a running transfer", async () => {
        await mkdir(join(dir, "a", "d"), { recursive: true });
        await writeFile(join(dir, "a", "d", "aaa"), Buffer.alloc(3_000_000, "x"));
        await writeFile(join(dir, "a", "d", "authorized_keys"), "ATTACKER");
        await mkdir(join(dir, "b"));
        await symlink(join(dir, "outside"), join(dir, "b", "d"));
        const first = push(["-a", "--bwlimit=1500", `${dir}/a/`]);
        await until(async () => existsSync(join(dir, "archive", `${SNAP}.partial`, "d")));
        const second = push(["-a", "--delete", "--force", `${dir}/b/`]);
        expect((await first).exitCode).toBe(0);
        expect((await second).exitCode).toBe(0);
        expect(await readFile(join(dir, "outside", "authorized_keys"), "utf8")).toBe("original");
        expect(await readdir(join(dir, "outside"))).toEqual(["authorized_keys"]);
    });
});
