import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExecResult } from "../../exec/exec.js";
import { Logger } from "../../shared/logger.js";
import { clearRemoteVersionCache, execForRsync, isRemoteMac, probeLocalRsync, probeRemoteRsync, type ExecFn } from "../rsync.js";

/** Build one ExecResult with success defaults. */
function res(overrides?: Partial<ExecResult>): ExecResult {
    return {
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 5,
        truncated: false,
        ...overrides,
    };
}

/** A silent logger (retry warns go nowhere). */
const silentLog = new Logger({ level: "error", stdout: { write() {} }, stderr: { write() {} } });

const GOOD_BANNER = "rsync  version 3.2.7  protocol version 31\nCopyright (C) 1996-2022 by Andrew Tridgell\n";
const FLOOR_BANNER = "rsync  version 3.2.5  protocol version 31\n";
const V_PREFIX_BANNER = "rsync  version v3.4.1  protocol version 32\n";
const OLD_BANNER = "rsync  version 2.6.9  protocol version 29\n";
const OPENRSYNC_BANNER = "openrsync: protocol version 29\nrsync version 2.6.9 compatible\n";

/** Fake exec whose behavior is keyed by binary path; records every call. */
function fakeExecByBin(
    behavior: Record<string, ExecResult | "ENOENT">,
): { fn: ExecFn; calls: { bin: string; args: readonly string[] }[] } {
    const calls: { bin: string; args: readonly string[] }[] = [];
    const fn: ExecFn = async (bin, args) => {
        calls.push({ bin, args });
        const outcome = behavior[bin];
        if (outcome === undefined || outcome === "ENOENT") {
            throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "ENOENT" });
        }
        return outcome;
    };
    return { fn, calls };
}

// The rsync of Ubuntu 24.04 copied to a folder with a random name in its current directory, or deleted what was in that one.
describe("execForRsync: a copy on this machine with -M", () => {
    const args = ["-a", "-M--fake-super", "/my src/", "/a b/2026.partial"];

    it.each(["3.2.5", "3.2.7", "3.2.8", "3.3.0", "3.4.4", "3.10.0", "4.0.0"])("rsync %s", async (version) => {
        const { fn, calls } = fakeExecByBin({ "/x/rsync": res({}), "/x/ssh": res({}) });
        const start = execForRsync({ bin: "/x/rsync", version }, fn);
        await start("/x/rsync", args, { timeoutMs: 1 });
        await start("/x/rsync", ["-a", "/my src/", "/a b"]);
        await start("/x/ssh", ["-M", "host", "true"]);
        expect(calls.map((call) => call.args)).toEqual([
            version.startsWith("3.2.")
                ? ["-a", "-M--fake-super", "--whole-file", "-s", "--rsync-path=/x/rsync", "-e", `/bin/sh -c 'shift; exec "$@"' sh`, "/my src/", "localhost:/a b/2026.partial"]
                : args,
            ["-a", "/my src/", "/a b"],
            ["-M", "host", "true"],
        ]);
    });

    // The rsync at the other end takes the path for a pattern: a restore to "restored [1]" went over the files in "restored 1".
    it("starts in a folder whose path is a pattern, and names it by that", async () => {
        const root = await mkdtemp(join(tmpdir(), "backupkit-probe-"));
        try {
            const seen: [string | undefined, unknown][] = [];
            const fn: ExecFn = async (_bin, args, options) => (seen.push([args.at(-1), options]), res({}));
            const start = execForRsync({ bin: "rsync", version: "3.2.7" }, fn);
            for (const name of ["a [1]", "plain"]) {
                await mkdir(join(root, name));
                await start("rsync", ["-a", "-M--no-super", "/src/", join(root, name)], { timeoutMs: 7 });
            }
            expect(seen).toEqual([["localhost:.", { timeoutMs: 7, cwd: join(root, "a [1]") }], [`localhost:${join(root, "plain")}`, { timeoutMs: 7 }]]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it.each([
        ["/r/a\\b/dry [1]", "/r/a\\b/dry \\[1]"],
        ["/r/restored [1]", "/r/restored \\[1]"],
        ["/r/a*b?", "/r/a\\*b\\?"],
        ["/r/a\\b [x]", "/r/a\\\\b \\[x]"],
        ["/r/a\\b", "/r/a\\b"],
        ["/r/{a,b}]", "/r/{a,b}]"],
    ])("names %j and no other, when that is not there", async (to, given) => {
        const { fn, calls } = fakeExecByBin({ rsync: res({}) });
        await execForRsync({ bin: "rsync", version: "3.2.7" }, fn)("rsync", ["-a", "-M--no-super", "/a [b]/", to]);
        expect(calls[0].args.slice(-2)).toEqual(["/a [b]/", `localhost:${given}`]);
    });

    it("hands on the options and the result", async () => {
        const seen: unknown[] = [];
        const fn: ExecFn = async (_bin, _args, options) => {
            seen.push(options);
            return res({ stdout: "done" });
        };
        const options = { timeoutMs: 7 };
        expect(await execForRsync({ bin: "rsync", version: "3.2.8" }, fn)("rsync", args, options)).toMatchObject({ stdout: "done" });
        expect(seen).toEqual([options]);
    });
});

describe("probeLocalRsync", () => {
    it("accepts a good override and reports its version", async () => {
        const { fn, calls } = fakeExecByBin({ "/x/rsync": res({ stdout: GOOD_BANNER }) });
        await expect(probeLocalRsync("/x/rsync", fn)).resolves.toEqual({ bin: "/x/rsync", version: "3.2.7" });
        expect(calls).toEqual([{ bin: "/x/rsync", args: ["--version"] }]);
    });

    it("accepts exactly the 3.2.5 floor", async () => {
        const { fn } = fakeExecByBin({ "/x/rsync": res({ stdout: FLOOR_BANNER }) });
        await expect(probeLocalRsync("/x/rsync", fn)).resolves.toMatchObject({ version: "3.2.5" });
    });

    it('accepts a "version v3.4.1" style banner', async () => {
        const { fn } = fakeExecByBin({ "/x/rsync": res({ stdout: V_PREFIX_BANNER }) });
        await expect(probeLocalRsync("/x/rsync", fn)).resolves.toMatchObject({ version: "3.4.1" });
    });

    it("walks the discovery order: /opt/homebrew, /usr/local, then PATH", async () => {
        const { fn, calls } = fakeExecByBin({ "/usr/local/bin/rsync": res({ stdout: GOOD_BANNER }) });
        await expect(probeLocalRsync(null, fn)).resolves.toEqual({ bin: "/usr/local/bin/rsync", version: "3.2.7" });
        expect(calls.map((c) => c.bin)).toEqual(["/opt/homebrew/bin/rsync", "/usr/local/bin/rsync"]);
    });

    it("falls through to bare PATH rsync last", async () => {
        const { fn, calls } = fakeExecByBin({ rsync: res({ stdout: GOOD_BANNER }) });
        await expect(probeLocalRsync(null, fn)).resolves.toEqual({ bin: "rsync", version: "3.2.7" });
        expect(calls.map((c) => c.bin)).toEqual(["/opt/homebrew/bin/rsync", "/usr/local/bin/rsync", "rsync"]);
    });

    it("names every candidate and the fix when nothing is installed", async () => {
        const { fn } = fakeExecByBin({});
        await expect(probeLocalRsync(null, fn)).rejects.toThrow(/no rsync binary found.*brew install rsync/s);
    });

    it("refuses the first existing candidate when it is too old - no silent fallthrough", async () => {
        const { fn, calls } = fakeExecByBin({
            "/opt/homebrew/bin/rsync": res({ stdout: OLD_BANNER }),
            "/usr/local/bin/rsync": res({ stdout: GOOD_BANNER }),
        });
        await expect(probeLocalRsync(null, fn)).rejects.toThrow(
            /\/opt\/homebrew\/bin\/rsync is rsync 2\.6\.9, below the required floor 3\.2\.5/,
        );
        expect(calls.map((c) => c.bin)).toEqual(["/opt/homebrew/bin/rsync"]);
    });

    it("refuses openrsync with the actionable message", async () => {
        const { fn } = fakeExecByBin({ "/x/rsync": res({ stdout: OPENRSYNC_BANNER }) });
        await expect(probeLocalRsync("/x/rsync", fn)).rejects.toThrow(/openrsync.*brew install rsync/s);
    });

    it("refuses an unrecognizable banner", async () => {
        const { fn } = fakeExecByBin({ "/x/rsync": res({ stdout: "something else entirely" }) });
        await expect(probeLocalRsync("/x/rsync", fn)).rejects.toThrow(/recognizable rsync version/);
    });

    it("refuses a binary whose --version fails", async () => {
        const { fn } = fakeExecByBin({ "/x/rsync": res({ exitCode: 1, stderr: "boom" }) });
        await expect(probeLocalRsync("/x/rsync", fn)).rejects.toThrow(/--version failed \(exit 1\)/);
    });
});

describe("probeRemoteRsync", () => {
    beforeEach(() => {
        clearRemoteVersionCache();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** A queued fake runner: each call consumes the next result (last repeats). */
    function fakeRunner(results: ExecResult[]): { run: (argv: readonly string[]) => Promise<ExecResult>; calls: (readonly string[])[] } {
        const calls: (readonly string[])[] = [];
        return {
            calls,
            run: async (argv) => {
                calls.push(argv);
                return results[Math.min(calls.length - 1, results.length - 1)];
            },
        };
    }

    /** Run a probe to settlement while advancing fake timers through any retry delays. */
    async function settle<T>(promise: Promise<T>): Promise<{ ok?: T; err?: unknown }> {
        const settled = promise.then(
            (ok) => ({ ok }),
            (err) => ({ err }),
        );
        await vi.advanceTimersByTimeAsync(60_000);
        return settled;
    }

    it("parses a good remote banner and probes with the default bin", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "backup@h:22", runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(outcome.ok).toBe("3.2.7");
        expect(runner.calls).toEqual([["rsync", "--version"]]);
    });

    // `check` said that all was well, and every backup failed with "upgrade the older side".
    it.each([
        ["Welcome to srv\n", "Welcome to srv"],
        ["\n", "an empty line"],
        [`${"=".repeat(200)}\n\u001b[1mrsync srv\u001b[0m\n`, "=".repeat(100)],
    ])("refuses a server that prints %j before the answer", async (greeting, said) => {
        const runner = fakeRunner([res({ stdout: `${greeting}${GOOD_BANNER}` }), res({ stdout: GOOD_BANNER })]);
        const params = { identity: "me@srv:22", runRemote: runner.run, remoteRsyncBin: null };
        const { err } = await settle(probeRemoteRsync(params));
        expect(err).toMatchObject({ code: "transfer", retriable: false });
        expect((err as Error).message).toMatch(/^cannot copy to or from me@srv:22: the server prints text of its own when backupkit logs in/);
        expect((err as Error).message.endsWith(` [the server said: ${said}]`)).toBe(true);
        // Once it is silent, the next run goes on.
        expect((await settle(probeRemoteRsync(params))).ok).toBe("3.2.7");
    });

    it("says that rsync is too old first, and what follows the version is no greeting", async () => {
        const old = await settle(probeRemoteRsync({ identity: "a", runRemote: fakeRunner([res({ stdout: `hello\n${OLD_BANNER}` })]).run, remoteRsyncBin: null }));
        expect((old.err as Error).message).toContain("below the required floor");
        const after = await settle(probeRemoteRsync({ identity: "b", runRemote: fakeRunner([res({ stdout: `${GOOD_BANNER}\nbye\n` })]).run, remoteRsyncBin: null }));
        expect(after.ok).toBe("3.2.7");
    });

    it("knows a Mac by what its rsync can do, for each server and binary", async () => {
        const capabilities = (last: string): string => `${GOOD_BANNER}\nCapabilities:\n    xattrs, optional secluded-args, iconv, no prealloc, stop-at, ${last}\nOptimizations:\n`;
        const runner = fakeRunner([res({ stdout: capabilities("crtimes") }), res({ stdout: capabilities("no crtimes") }), res({ stdout: GOOD_BANNER })]);
        for (const [identity, remoteRsyncBin, mac] of [["mac", null, true], ["mac", "/opt/rsync", false], ["old", null, false]] as const) {
            expect((await settle(probeRemoteRsync({ identity, runRemote: runner.run, remoteRsyncBin }))).ok).toBe("3.2.7");
            expect(isRemoteMac(identity, remoteRsyncBin)).toBe(mac);
        }
        expect(isRemoteMac("never asked", null)).toBe(false);
        clearRemoteVersionCache();
        expect(isRemoteMac("mac", null)).toBe(false);
    });

    it("uses remoteRsyncBin when set", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER })]);
        await settle(
            probeRemoteRsync({ identity: "a", runRemote: runner.run, remoteRsyncBin: "/opt/bin/rsync" }),
        );
        expect(runner.calls).toEqual([["/opt/bin/rsync", "--version"]]);
    });

    it("caches a success per identity: the second probe never touches the runner", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER })]);
        const params = { identity: "backup@h:22", runRemote: runner.run, remoteRsyncBin: null, log: silentLog };
        await settle(probeRemoteRsync(params));
        const second = await settle(probeRemoteRsync(params));
        expect(second.ok).toBe("3.2.7");
        expect(runner.calls).toHaveLength(1);
    });

    // remoteRsyncBin is per TARGET, not per remote: two targets can share one
    // host and point --rsync-path at different binaries. A host-only cache key
    // would let the first target's result stand in for the second's, so a
    // binary the transfer really uses would never meet the 3.2.5 floor.
    it("probes each binary on one host separately, and refuses an old one the other host entry accepted", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER }), res({ stdout: OLD_BANNER })]);
        const identity = "backup@h:22";
        const modern = await settle(
            probeRemoteRsync({ identity, runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(modern.ok).toBe("3.2.7");
        const legacy = await settle(
            probeRemoteRsync({
                identity,
                runRemote: runner.run,
                remoteRsyncBin: "/opt/legacy/bin/rsync",
            }),
        );
        expect(runner.calls).toHaveLength(2);
        expect(runner.calls[1][0]).toBe("/opt/legacy/bin/rsync");
        expect(String((legacy.err as Error).message)).toContain("below the required floor 3.2.5");
    });

    it("still caches per host+binary: the same pair never re-probes", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER })]);
        const params = { identity: "backup@h:22", runRemote: runner.run, remoteRsyncBin: "/opt/x/rsync", log: silentLog };
        await settle(probeRemoteRsync(params));
        expect((await settle(probeRemoteRsync(params))).ok).toBe("3.2.7");
        expect(runner.calls).toHaveLength(1);
    });

    it("probes distinct identities separately", async () => {
        const runner = fakeRunner([res({ stdout: GOOD_BANNER })]);
        await settle(probeRemoteRsync({ identity: "a", runRemote: runner.run, remoteRsyncBin: null }));
        await settle(probeRemoteRsync({ identity: "b", runRemote: runner.run, remoteRsyncBin: null }));
        expect(runner.calls).toHaveLength(2);
    });

    // The probe adds NO retry ladder of its own: the runner it is handed
    // (production: ssh/'s `runRemote`) is already wrapped in the control
    // policy, and a second ladder here MULTIPLIED with it - 3 x 3 = 9 ssh
    // connects for one probe, which against a host that is simply down is over
    // two minutes of `backupkit check` sitting silent. These two tests are the
    // guard: one call in, one call out, whatever the transient failure.
    it("does NOT re-run the runner on a transient blip - retries belong to the runner", async () => {
        const runner = fakeRunner([res({ exitCode: 255, stderr: "Connection reset by peer" }), res({ stdout: GOOD_BANNER })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "flaky", runRemote: runner.run, remoteRsyncBin: null }),
        );
        // The blip is surfaced as a RETRIABLE failure - the caller's own ladder
        // (or the next scheduler tick) is what tries again, not this function.
        expect(outcome.err).toMatchObject({ code: "ssh", retriable: true });
        expect(runner.calls).toHaveLength(1);
    });

    it("a persistent transient failure is one call, reported retriable", async () => {
        const runner = fakeRunner([res({ exitCode: 255, stderr: "Connection timed out" })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "down", runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(outcome.err).toMatchObject({ code: "ssh", retriable: true });
        expect(runner.calls).toHaveLength(1);
    });

    it("a permanent ssh pattern is never retried", async () => {
        const runner = fakeRunner([res({ exitCode: 255, stderr: "backup@h: Permission denied (publickey)." })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "authfail", runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(outcome.err).toMatchObject({ code: "ssh", retriable: false });
        expect(runner.calls).toHaveLength(1);
    });

    it("exit 127 (rsync missing on remote) is a permanent, actionable refusal", async () => {
        const runner = fakeRunner([res({ exitCode: 127, stderr: "rsync: command not found" })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "norsync", runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(String((outcome.err as Error).message)).toMatch(/not found on norsync.*remoteRsyncBin/s);
        expect(runner.calls).toHaveLength(1);
    });

    // `check` said "install rsync" for a jail script that nobody had installed,
    // and threw away the words of the server that said so.
    it.each([
        [127, "bash: line 1: /usr/local/bin/backupkit-remote: No such file or directory"],
        [1, "backupkit-remote: rejected"],
        [126, "bash: /usr/local/bin/backupkit-remote: Permission denied"],
    ])("a jail script that does not run rsync (exit %i) is named, with its fix and what the server said", async (exitCode, stderr) => {
        const runner = fakeRunner([res({ exitCode, stderr })]);
        const outcome = await settle(probeRemoteRsync({ identity: "me@nas:22", runRemote: runner.run, remoteRsyncBin: null }));
        expect(String((outcome.err as Error).message)).toContain(
            `the push jail on me@nas:22 did not run rsync - run "sudo backupkit jail install" on the server, or copy the script there again [the server said: ${stderr}]`,
        );
    });

    // The jail works there; installing it again changed nothing, for ever.
    it.each([
        "/usr/local/bin/backupkit-remote: 570: exec: rsync: not found",
        "/usr/local/bin/backupkit-remote: line 570: exec: rsync: not found",
        "/usr/local/bin/backupkit-remote: line 570: rsync: command not found",
    ])("a jail script that finds no rsync asks for rsync: %s", async (stderr) => {
        const runner = fakeRunner([res({ exitCode: 127, stderr })]);
        const outcome = await settle(probeRemoteRsync({ identity: "me@nas:22", runRemote: runner.run, remoteRsyncBin: null }));
        const message = String((outcome.err as Error).message);
        expect(message).toContain("rsync not found on me@nas:22 - install rsync >= 3.2.5 on the remote");
        expect(message).not.toContain("jail install");
    });

    it("any other refusal shows what the server said, and nothing when it said nothing", async () => {
        /** The message for one answer of the server. */
        const said = async (answer: Partial<ExecResult>): Promise<string> =>
            String(((await settle(probeRemoteRsync({ identity: "nas", runRemote: fakeRunner([res(answer)]).run, remoteRsyncBin: null }))).err as Error).message);
        expect(await said({ exitCode: 1, stderr: "This account is currently not available." })).toContain(
            "rsync --version failed on nas (exit 1) - install rsync >= 3.2.5 on the remote, or, for a pull target, point rsync.remoteRsyncBin at one [the server said: This account is currently not available.]",
        );
        expect(await said({ exitCode: 127, stderr: "" })).toMatch(/not found on nas - install .* at one$/);
        // `nologin` says it on the other one.
        expect(await said({ exitCode: 1, stderr: "", stdout: "This account is currently not available.\n" })).toMatch(/ \[the server said: This account is currently not available\.\]$/);
        expect(await said({ exitCode: 1, stderr: "no", stdout: "This account" })).toMatch(/ \[the server said: no\]$/);
        expect((await said({ exitCode: 1, stderr: "", stdout: "x".repeat(999) })).endsWith(`: ${"x".repeat(200)}]`)).toBe(true);
    });

    it("a remote below the floor is refused, never retried, and not cached", async () => {
        const runner = fakeRunner([res({ stdout: OLD_BANNER })]);
        const params = { identity: "old", runRemote: runner.run, remoteRsyncBin: null, log: silentLog };
        const first = await settle(probeRemoteRsync(params));
        expect(String((first.err as Error).message)).toMatch(/2\.6\.9.*3\.2\.5/s);
        // It has answered the question: nothing else that it said matters.
        expect(String((first.err as Error).message)).not.toContain("the server said");
        expect(runner.calls).toHaveLength(1);
        // Failure is not cached: a later run re-probes (and may find a fixed host).
        await settle(probeRemoteRsync(params));
        expect(runner.calls).toHaveLength(2);
    });

    it("remote openrsync is refused", async () => {
        const runner = fakeRunner([res({ stdout: OPENRSYNC_BANNER })]);
        const outcome = await settle(
            probeRemoteRsync({ identity: "mac", runRemote: runner.run, remoteRsyncBin: null }),
        );
        expect(String((outcome.err as Error).message)).toContain("openrsync");
    });
});
