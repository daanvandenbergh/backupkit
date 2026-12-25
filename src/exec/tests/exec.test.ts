import { describe, expect, it } from "vitest";
import { exec, minimalEnv } from "../exec.js";

/** The node binary running this test - the only external "binary" the suite spawns. */
const NODE = process.execPath;

describe("minimalEnv", () => {
    it("contains LC_ALL=C plus PATH and HOME from this process", () => {
        const env = minimalEnv();
        expect(env.LC_ALL).toBe("C");
        expect(Object.keys(env).every((key) => ["PATH", "HOME", "LC_ALL"].includes(key))).toBe(true);
        if (process.env.PATH !== undefined) {
            expect(env.PATH).toBe(process.env.PATH);
        }
    });
});

describe("exec", () => {
    it("captures stdout, stderr, and the exit code", async () => {
        const result = await exec(NODE, [
            "-e",
            "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);",
        ]);
        expect(result.stdout).toBe("out");
        expect(result.stderr).toBe("err");
        expect(result.exitCode).toBe(3);
        expect(result.signal).toBeNull();
        expect(result.timedOut).toBe(false);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    // A look at a dead network share never ends, not even by SIGKILL, and `run` waited for it after its last line.
    it("a background child does not keep this process running, is still waited for, and still ended", async () => {
        /** What keeps this process running because of a child. */
        const holding = () => process.getActiveResourcesInfo().filter((name) => /Process|Pipe|Timeout/.test(name)).sort();
        const before = holding();
        const stop = new AbortController();
        const running = exec("sleep", ["30"], { background: true, timeoutMs: 30_000, signal: stop.signal });
        expect(holding()).toEqual(before);
        stop.abort();
        expect(holding()).toEqual(before);
        expect(await running).toMatchObject({ exitCode: null, signal: "SIGTERM", stdout: "" });
        expect(await exec("sleep", ["30"], { background: true, timeoutMs: 50 })).toMatchObject({ exitCode: null, timedOut: true });
        expect(await exec("sh", ["-c", "echo x; exit 3"], { background: true })).toMatchObject({ exitCode: 3, stdout: "" });
    });

    it("resolves (never rejects) on a non-zero exit", async () => {
        const result = await exec(NODE, ["-e", "process.exit(1)"]);
        expect(result.exitCode).toBe(1);
    });

    it("passes argv elements verbatim - shell metacharacters are data", async () => {
        const hostile = ["$HOME; echo pwned", "a b", "'single'", '"double"', "`backtick`", "*", "&&|"];
        const result = await exec(NODE, [
            "-e",
            "console.log(JSON.stringify(process.argv.slice(1)))",
            ...hostile,
        ]);
        expect(JSON.parse(result.stdout)).toEqual(hostile);
    });

    it("gives the child exactly the minimal env by default", async () => {
        const result = await exec(NODE, ["-e", "console.log(JSON.stringify(process.env))"]);
        const childEnv = JSON.parse(result.stdout) as Record<string, string>;
        expect(childEnv.LC_ALL).toBe("C");
        // macOS's spawn layer injects __CF_USER_TEXT_ENCODING; nothing else may leak.
        const unexpected = Object.keys(childEnv).filter(
            (key) => !["PATH", "HOME", "LC_ALL", "__CF_USER_TEXT_ENCODING"].includes(key),
        );
        expect(unexpected).toEqual([]);
    });

    it("uses an explicit env verbatim - no merge with process.env", async () => {
        const result = await exec(NODE, ["-e", "console.log(JSON.stringify(process.env))"], {
            env: { FOO: "bar", PATH: process.env.PATH ?? "" },
        });
        const childEnv = JSON.parse(result.stdout) as Record<string, string>;
        expect(childEnv.FOO).toBe("bar");
        expect(childEnv.LC_ALL).toBeUndefined();
        expect(childEnv.HOME).toBeUndefined();
    });

    it("ignores stdin in pipe mode (a stdin reader sees EOF, no hang)", async () => {
        const result = await exec(NODE, [
            "-e",
            "process.stdin.on('data', () => {}); process.stdin.on('end', () => { console.log('eof'); });",
        ]);
        expect(result.stdout).toBe("eof\n");
        expect(result.exitCode).toBe(0);
    });

    it("kills a hanging child on timeout and reports timedOut", async () => {
        const result = await exec(NODE, ["-e", "setInterval(() => {}, 1000);"], { timeoutMs: 300 });
        expect(result.timedOut).toBe(true);
        expect(result.signal).toBe("SIGTERM");
        expect(result.exitCode).toBeNull();
        expect(result.durationMs).toBeLessThan(10_000);
    }, 15_000);

    it("escalates to SIGKILL when the child ignores SIGTERM", async () => {
        // A shell: on a busy machine node was not ignoring anything yet when the time was up.
        const result = await exec("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], { timeoutMs: 1000 });
        expect(result.timedOut).toBe(true);
        expect(result.signal).toBe("SIGKILL");
    }, 15_000);

    // What ssh starts for a ProxyCommand can outlive it, and the open pipe kept
    // backupkit running for minutes after it had said that it stopped.
    it("lets go of a pipe that a grandchild still holds", async () => {
        const pipes = () => process.getActiveResourcesInfo().filter((name) => name === "PipeWrap").length;
        const before = pipes();
        const result = await exec("/bin/sh", ["-c", "sleep 30 & echo $!"]);
        expect(result.exitCode).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Not equal to it: those of the test before this one can still have been closing.
        expect(pipes()).toBeLessThanOrEqual(before);
        process.kill(Number(result.stdout.trim()));
    });

    it("does not set timedOut when the child finishes in time", async () => {
        const result = await exec(NODE, ["-e", "process.exit(0)"], { timeoutMs: 30_000 });
        expect(result.timedOut).toBe(false);
        expect(result.exitCode).toBe(0);
    });

    it("rejects when the binary does not exist", async () => {
        await expect(exec("/nonexistent/backupkit-test-binary", [])).rejects.toThrow();
    });

    it("respects cwd", async () => {
        const result = await exec(NODE, ["-e", "console.log(process.cwd())"], { cwd: "/" });
        expect(result.stdout.trim()).toBe("/");
    });

    it("does not flag truncation for ordinary small output", async () => {
        const result = await exec(NODE, ["-e", "process.stdout.write('small'); process.stderr.write('small')"]);
        expect(result.truncated).toBe(false);
    });

    it("caps captured stdout at the cap and keeps the HEAD (the stats block)", async () => {
        // 400 KiB from the child against a 1 KiB cap: the daemon-killing case is
        // the same shape at 512 MB, where the unbounded append threw RangeError
        // inside a 'data' listener and took the process down.
        const result = await exec(
            NODE,
            ["-e", "process.stdout.write('HEAD'); for (let i = 0; i < 100; i++) process.stdout.write('x'.repeat(4096));"],
            { maxCapturedChars: 1024 },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toHaveLength(1024);
        expect(result.stdout.startsWith("HEAD")).toBe(true);
        expect(result.truncated).toBe(true);
    });

    it("caps captured stderr at the cap and keeps the TAIL (the error text)", async () => {
        const result = await exec(
            NODE,
            [
                "-e",
                "for (let i = 0; i < 100; i++) process.stderr.write('x'.repeat(4096)); process.stderr.write('REMOTE HOST IDENTIFICATION HAS CHANGED');",
            ],
            { maxCapturedChars: 1024 },
        );
        expect(result.stderr.length).toBeLessThanOrEqual(1024);
        expect(result.stderr).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED");
        expect(result.truncated).toBe(true);
    });

    // 100,000 files on an exFAT disk: rsync says the same of each of them, and what else it said was cut off.
    describe("a child that says the same of every file", () => {
        /** What is kept of the output of a child that runs `script`. */
        const said = async (script: string, maxCapturedChars = 64 * 1024) => {
            const result = await exec(NODE, ["-e", script], { maxCapturedChars, fewOf: (line) => /^(same|other|kind\d+) /.exec(line)?.[0] ?? null });
            return { ...result, lines: result.stderr.split("\n") };
        };

        it("the first hundred of those are kept, and every other line, in order", async () => {
            const { lines, truncated } = await said(
                "let all = 'first\\n'; for (let i = 0; i < 20000; i++) all += `same ${i}\\n${i === 9000 ? 'middle\\n' : ''}`; process.stderr.write(all + 'last');",
            );
            expect(truncated).toBe(false);
            expect(lines).toEqual(["first", ...Array.from({ length: 100 }, (_, i) => `same ${i}`), "middle", "last"]);
        });

        it("a hundred of each kind", async () => {
            const { lines } = await said("let all = ''; for (let i = 0; i < 300; i++) all += `same ${i}\\nother ${i}\\n`; process.stderr.write(all);");
            expect(lines).toHaveLength(201);
            expect(lines.slice(198)).toEqual(["same 99", "other 99", ""]);
        });

        // The other machine writes them, and each kind takes some memory.
        it("there are at most a hundred kinds, and a line of any other is kept", async () => {
            const { lines } = await said("let all = ''; for (let i = 0; i < 101 * 150; i++) all += `kind${i % 101} x\\n`; process.stderr.write(all);", 1024 * 1024);
            expect(lines.filter((line) => line === "kind99 x")).toHaveLength(100);
            expect(lines.filter((line) => line === "kind100 x")).toHaveLength(150);
        });

        it("also when a line arrives in parts", async () => {
            const { stderr } = await said(
                "const parts = ['sa', 'me 1\\nno', 't same\\nsame', ' 2']; const next = () => { const part = parts.shift(); if (part !== undefined) process.stderr.write(part, () => setTimeout(next, 30)); }; next();",
            );
            expect(stderr).toBe("same 1\nnot same\nsame 2");
        });

        it("a line without an end is cut off like any other output", async () => {
            const { stderr, truncated } = await said("process.stderr.write('x'.repeat(300 * 1024) + 'END');");
            expect([stderr.length, stderr.endsWith("xEND"), truncated]).toEqual([64 * 1024, true, true]);
        });

        it("a line that is too long to wait for is there once, whatever it says", async () => {
            const { stderr } = await said(
                "let long = 'same '; for (let i = 0; i < 40000; i++) long += i; process.stderr.write('same x\\n'.repeat(200) + long + '\\nlast');",
                1024 * 1024,
            );
            expect(stderr).toBe(`${"same x\n".repeat(100)}same ${Array.from({ length: 40000 }, (_, i) => i).join("")}\nlast`);
        });
    });

    it("inherit mode runs the child and returns empty stdout/stderr", async () => {
        const result = await exec(NODE, ["-e", "process.exit(7)"], { stdio: "inherit" });
        expect(result.exitCode).toBe(7);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
    });
});

describe("exec vs grandchildren holding the stdio pipes", () => {
    /** Node source that spawns a lingering grandchild inheriting this child's pipes, then runs `tail` in the parent. */
    function spawnLingerer(grandchildMs: number, tail: string): string {
        return (
            'const { spawn } = require("node:child_process");' +
            // unref: the parent must not wait for the grandchild before exiting.
            `spawn(process.execPath, ["-e", "setTimeout(() => {}, ${grandchildMs})"], { stdio: "inherit" }).unref();` +
            tail
        );
    }

    it("the timeout is a real hang bound: a grandchild holding the pipes cannot defeat it", async () => {
        // The direct child hangs and gets killed at the timeout; its grandchild
        // inherited the stdio pipes and lives on for 3 s. The result must settle
        // on the child's exit (plus the bounded drain), not on pipe EOF.
        const started = Date.now();
        const result = await exec(NODE, ["-e", spawnLingerer(3000, "setTimeout(() => {}, 3000);")], { timeoutMs: 300 });
        expect(result.timedOut).toBe(true);
        expect(result.exitCode).toBeNull();
        expect(Date.now() - started).toBeLessThan(2500);
    });

    it("a child that exits in time is never labeled timedOut by a lingering grandchild", async () => {
        // The direct child exits 0 immediately; only the grandchild keeps the
        // pipes open past the timeout. The successful run must resolve promptly
        // with timedOut false - a fabricated timeout would trigger caller retries.
        const started = Date.now();
        const result = await exec(NODE, ["-e", spawnLingerer(3000, "")], { timeoutMs: 1000 });
        expect(result.exitCode).toBe(0);
        expect(result.timedOut).toBe(false);
        expect(Date.now() - started).toBeLessThan(2500);
    });
});
