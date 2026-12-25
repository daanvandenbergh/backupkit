/**
 * Dispatch and exit-code tests for the CLI entry: bare-invocation help, the
 * command x flag matrix (unknown flags = exit 64 listing valid flags,
 * --flag=value forms, the `ls` alias, --json scope), --version, per-command
 * --help, and the error -> exit-code mapping table (ConfigError 2,
 * LockHeldError 3, generic 1, usage 64) with the `error <CODE>: message`
 * stderr format.
 */

import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import { exec } from "../../exec/exec.js";
import { ConfigError, LockHeldError, SshError } from "../../shared/errors.js";
import { defaultDeps, isEntryPoint, keepInOrder, main, neverStopFor } from "../main.js";
import { fakeDeps } from "./fakes.js";

describe("bare invocation and global flags", () => {
    it("prints the setup help and exits 0 with no arguments", async () => {
        const h = fakeDeps();
        expect(await main([], h.deps)).toBe(0);
        const text = h.out.join("\n");
        expect(text).toContain("Setup:");
        expect(text).toContain("1. backupkit init");
        expect(text).toContain("2. backupkit check");
        // Step 3 offers BOTH schedulers: a config with an encrypted key can
        // never be a service, so the help must not present one as the only way.
        expect(text).toContain("backupkit start");
        expect(text).toContain("backupkit service install");
        expect(text).toContain("alias: ls");
        expect(text).toContain("Usage: backupkit [options] [command]");
        expect(text).toContain("backupkit <command> --help");
        // The setup steps are a COLUMN layout, not prose: re-flowing them runs
        // each command into its own description ("1. backupkit init write a
        // commented starter config"), which is unreadable.
        expect(text).toContain("  1. backupkit init             write a commented starter config");
    });

    it.each([["--help"], ["-h"], ["help"]])("prints the same help for %s", async (flag) => {
        const h = fakeDeps();
        expect(await main([flag], h.deps)).toBe(0);
        expect(h.out.join("\n")).toContain("Setup:");
    });

    it("prints the package version for --version", async () => {
        const h = fakeDeps();
        expect(await main(["--version"], h.deps)).toBe(0);
        expect(h.out).toEqual(["0.1.0-test"]);
    });

    it("rejects an unknown command with exit 64 listing the valid names", async () => {
        const h = fakeDeps();
        expect(await main(["frobnicate"], h.deps)).toBe(64);
        expect(h.err[0]).toContain('Error: unknown command "frobnicate"');
        for (const name of ["run", "daemon", "service", "logs", "list", "ls", "status", "restore", "prune", "check", "init"]) {
            expect(h.err[0]).toContain(name);
        }
    });

    // The dispatch table is a plain object literal, so `COMMANDS["toString"]`
    // is an INHERITED function: an `=== undefined` guard waved it through and
    // CALLED it with (rest, deps). Against the real bin, `backupkit toString`
    // exited 1 with an unhandled ERR_INVALID_ARG_TYPE rejection instead of the
    // usage exit 64; `constructor` returned [] and "succeeded".
    it.each([["toString"], ["constructor"], ["valueOf"], ["hasOwnProperty"], ["__proto__"], ["isPrototypeOf"]])(
        "treats the inherited Object.prototype member %s as an unknown command",
        async (name) => {
            const h = fakeDeps();
            expect(await main([name], h.deps)).toBe(64);
            expect(h.err[0]).toContain(`Error: unknown command "${name}"`);
            expect(h.engine.calls).toEqual([]);
        },
    );
});

describe("per-command --help", () => {
    it.each([
        ["run"],
        ["daemon"],
        ["service"],
        ["logs"],
        ["list"],
        ["status"],
        ["restore"],
        ["prune"],
        ["check"],
        ["init"],
    ])("%s --help prints usage and exits 0 without touching the engine", async (command) => {
        const h = fakeDeps();
        expect(await main([command, "--help"], h.deps)).toBe(0);
        expect(h.out.join("\n")).toContain(`backupkit ${command === "list" ? "list" : command}`);
        expect(h.engine.calls).toEqual([]);
    });
});

describe("unknown flags exit 64 listing the valid flags", () => {
    it.each([
        ["run", "--json"],
        ["prune", "--json"],
        ["check", "--json"],
        ["logs", "--json"],
        ["service", "--json"],
        ["run", "--bogus"],
        ["status", "--force"],
        ["list", "--follow"],
    ])("%s %s", async (command, flag) => {
        const h = fakeDeps();
        expect(await main([command, flag], h.deps)).toBe(64);
        expect(h.err[0]).toContain("Error:");
        expect(h.err[0]).toContain("valid flags:");
        expect(h.err[0]).toContain("--config");
        expect(h.engine.calls).toEqual([]);
    });
});

describe("flag forms and the ls alias", () => {
    it("accepts --config=value and --config value identically", async () => {
        for (const argv of [["status", "--config=/x/config.jsonc"], ["status", "--config", "/x/config.jsonc"]]) {
            const h = fakeDeps();
            expect(await main(argv, h.deps)).toBe(0);
            expect(h.loadedWith).toEqual(["/x/config.jsonc"]);
        }
    });

    it("dispatches ls to the list command", async () => {
        const h = fakeDeps();
        expect(await main(["ls"], h.deps)).toBe(0);
        expect(h.engine.calls.map((call) => call.method)).toEqual(["listSnapshots"]);
    });

    it("passes positional targets through and rejects an unknown target with exit 64", async () => {
        const good = fakeDeps();
        expect(await main(["status", "web"], good.deps)).toBe(0);
        expect(good.engine.calls[0]).toMatchObject({ method: "status", options: { targets: ["web"] } });

        const bad = fakeDeps();
        expect(await main(["status", "nope"], bad.deps)).toBe(64);
        expect(bad.err[0]).toContain('unknown target "nope"');
        expect(bad.err[0]).toContain("web");
        expect(bad.engine.calls).toEqual([]);
    });
});

describe("exit-code mapping", () => {
    it.each([
        [new ConfigError("bad config"), 2, "Error: bad config"],
        [new LockHeldError("lock held by pid 7"), 3, "Error: lock held by pid 7"],
        [new SshError("host down"), 1, "Error: host down"],
        [new Error("boom"), 1, "Error: boom"],
    ])("engine failure %#: exit %i with formatted stderr", async (error, code, line) => {
        const h = fakeDeps();
        h.engine.failure = error as Error;
        expect(await main(["status"], h.deps)).toBe(code);
        expect(h.err).toEqual([line]);
    });

    it("maps a config-load failure to exit 2", async () => {
        const h = fakeDeps({ loadFailure: new ConfigError("/etc/backupkit/config.jsonc:3: targets: missing") });
        expect(await main(["run"], h.deps)).toBe(2);
        expect(h.err[0]).toBe("Error: /etc/backupkit/config.jsonc:3: targets: missing");
    });

    it("prints a stack trace only when debug is enabled", async () => {
        const quiet = fakeDeps();
        quiet.engine.failure = new SshError("host down");
        await main(["status"], quiet.deps);
        expect(quiet.err.join("\n")).not.toContain("at ");

        const loud = fakeDeps();
        loud.engine.failure = new SshError("host down");
        loud.deps.debugEnabled = true;
        await main(["status"], loud.deps);
        expect(loud.err.join("\n")).toContain("SshError: host down");
    });
});

/**
 * The bin is ALWAYS reached through a symlink in a real install, and node
 * reports `import.meta.url` as the realpath while leaving `argv[1]` as
 * invoked. Before `isEntryPoint` resolved that, `main()` never ran off a
 * symlink: every command - `--version`, `service start`, all of them - exited
 * 0 having printed nothing at all. Nothing in-process catches that, so this is
 * the test that does.
 */
describe("bin entry detection", () => {
    // Node ends the process on an `error` event nobody listens to: `start | tee`
    // with a dead tee, or `start > file` on a full disk, lost the scheduler
    // halfway through a backup.
    it("run as the bin entry, a console that cannot be written is not a crash", async () => {
        const streams = [process.stdout, process.stderr];
        const before = streams.map((stream) => stream.listeners("error"));
        const { argv, exitCode } = process;
        const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        try {
            vi.resetModules();
            process.argv = [argv[0], fileURLToPath(new URL("../main.ts", import.meta.url)), "--version"];
            await import("../main.js");
            await vi.waitFor(() => expect(out).toHaveBeenCalled());
            for (const [i, stream] of streams.entries()) {
                const added = stream.listeners("error").filter((listener) => !before[i].includes(listener));
                expect(added).toHaveLength(1);
                expect(() => added[0](new Error("EPIPE"))).not.toThrow();
                stream.off("error", added[0] as () => void);
            }
        } finally {
            out.mockRestore();
            process.argv = argv;
            process.exitCode = exitCode;
        }
    });

    // Closing the terminal killed `start` in the middle of a backup, with its
    // lock left behind. Closing the one `nohup` was typed in must not stop it.
    it.each([
        { tty: true, stops: 1 },
        { tty: undefined, stops: 0 },
    ])("a hangup with a terminal: $tty stops a run $stops time(s)", ({ tty, stops }) => {
        const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
        const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
        const streams = [process.stdout, process.stderr];
        const isTTY = streams.map((stream) => stream.isTTY);
        const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`exit ${code}`);
        });
        try {
            streams.forEach((stream) => (stream.isTTY = tty as boolean));
            const stop = vi.fn(async () => undefined);
            defaultDeps().wireSignals(stop);
            // The shell and the kernel each send one.
            process.emit("SIGHUP");
            process.emit("SIGHUP");
            expect(stop).toHaveBeenCalledTimes(stops);
            // Ctrl-C while it is stopping still ends it on the spot.
            if (stops === 0) {
                process.emit("SIGINT");
            }
            expect(() => process.emit("SIGINT")).toThrow("exit 1");
            expect(stop).toHaveBeenCalledTimes(1);
        } finally {
            streams.forEach((stream, i) => (stream.isTTY = isTTY[i]));
            exit.mockRestore();
            for (const signal of signals) {
                for (const listener of process.listeners(signal).filter((l) => !before.get(signal)?.includes(l))) {
                    process.off(signal, listener);
                }
            }
        }
    });

    it("matches the module's own path", () => {
        expect(isEntryPoint(import.meta.url, fileURLToPath(import.meta.url))).toBe(true);
    });

    it("matches a symlink pointing at the module, as every install does", () => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-entry-"));
        symlinkSync(fileURLToPath(import.meta.url), join(dir, "backupkit"));
        expect(isEntryPoint(import.meta.url, join(dir, "backupkit"))).toBe(true);
        rmSync(dir, { recursive: true });
    });

    it("does not match another script, an unresolvable path, or no argv[1]", () => {
        expect(isEntryPoint(import.meta.url, join(tmpdir(), "some-other-script.js"))).toBe(false);
        expect(isEntryPoint(import.meta.url, undefined)).toBe(false);
    });
});

// Ctrl-S in the terminal of `backupkit start` held up every target for as long as nobody pressed Ctrl-Q: no backup, and no line about it.
describe("neverStopFor", () => {
    /** A stream as Node makes one, with a handle that notes what it is told. */
    function streamWith(isTTY: boolean, handle: boolean): { stream: NodeJS.WriteStream; told: boolean[] } {
        const told: boolean[] = [];
        const stream = Object.assign(new PassThrough(), { isTTY, ...(handle ? { _handle: { setBlocking: (on: boolean) => told.push(on) } } : {}) });
        return { stream: stream as unknown as NodeJS.WriteStream, told };
    }

    it.each([
        ["a terminal", true, [false]],
        ["a pipe or a file, which Node does not wait for or cannot do without", false, []],
    ])("%s", (_label, isTTY, expected) => {
        const { stream, told } = streamWith(isTTY, true);
        neverStopFor(stream);
        expect(told).toEqual(expected);
        expect(() => stream.emit("error", new Error("EPIPE"))).not.toThrow();
    });

    it("does without the handle, which is private to Node", () => {
        const { stream } = streamWith(true, false);
        neverStopFor(stream);
        expect(() => stream.emit("error", new Error("EIO"))).not.toThrow();
    });

    // After a Ctrl-Q the red lines of days came first, and the screen ended with the green ones from before them.
    describe("keepInOrder", () => {
        /** A stream that notes what is written to it. */
        const heard = (isTTY: boolean, fd: number) => {
            const lines: string[] = [];
            return { lines, stream: { isTTY, fd, write: (line: string) => lines.push(line) > 0 } as unknown as NodeJS.WriteStream & { fd: number } };
        };
        const other = openSync("/dev/null", "r");
        afterAll(() => closeSync(other));

        it.each([
            ["one terminal", true, true, 0, ["out", "err"], []],
            ["two terminals", true, true, other, ["out"], ["err"]],
            ["errors in a file", true, false, 0, ["out"], ["err"]],
            ["output in a file", false, true, 0, ["out"], ["err"]],
        ])("%s", (_label, outTty, errTty, errFd, toOut, toErr) => {
            const [out, err] = [heard(outTty, 0), heard(errTty, errFd)];
            keepInOrder(out.stream, err.stream);
            out.stream.write("out");
            err.stream.write("err");
            expect([out.lines, err.lines]).toEqual([toOut, toErr]);
        });

        // That part runs in no test: it is only for the program itself.
        it("is what the program does first", () => {
            expect(readFileSync(new URL("../main.ts", import.meta.url), "utf8")).toMatch(/forEach\(neverStopFor\);\n\s+keepInOrder\(process\.stdout, process\.stderr\);/);
        });
    });

    // Should a later Node take it away, then this says so, and not a scheduler that stands still.
    it("this Node has it, on a real terminal", async () => {
        const code = "console.log(`${process.stdout.isTTY} ${typeof process.stdout._handle?.setBlocking}`)";
        const args = process.platform === "darwin" ? ["-q", "/dev/null", process.execPath, "-e", code] : ["-qec", `'${process.execPath}' -e '${code}'`, "/dev/null"];
        const { stdout } = await exec("script", args, { env: process.env as Record<string, string>, timeoutMs: 20_000 });
        expect(stdout).toContain("true function");
    });
});
