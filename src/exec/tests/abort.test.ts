/**
 * AbortSignal support in exec/: on abort the child gets SIGTERM (SIGKILL 10 s
 * later if it lingers). The existing API surface stays untouched - these tests
 * only exercise the new `signal` option.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { exec } from "../exec.js";

/** The node binary running this test - the only external "binary" the suite spawns. */
const NODE = process.execPath;

describe("exec abort", () => {
    it("SIGTERMs the child when the signal aborts mid-run", async () => {
        const controller = new AbortController();
        const pending = exec(NODE, ["-e", "setInterval(() => {}, 1000);"], { signal: controller.signal });
        setTimeout(() => controller.abort(), 200);
        const result = await pending;
        expect(result.signal).toBe("SIGTERM");
        expect(result.exitCode).toBeNull();
        expect(result.timedOut).toBe(false);
    }, 15_000);

    it("kills the child immediately when the signal is already aborted", async () => {
        const controller = new AbortController();
        controller.abort();
        const result = await exec(NODE, ["-e", "setInterval(() => {}, 1000);"], { signal: controller.signal });
        expect(result.signal).toBe("SIGTERM");
        expect(result.durationMs).toBeLessThan(5000);
    }, 15_000);

    it("escalates to SIGKILL when the child ignores SIGTERM", async () => {
        const dir = mkdtempSync(join(tmpdir(), "backupkit-abort-"));
        try {
            const ready = join(dir, "ready");
            const controller = new AbortController();
            const pending = exec(
                NODE,
                ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('fs').writeFileSync(process.argv[1], '');", ready],
                { signal: controller.signal },
            );
            // Not after a fixed time: on a busy machine the child was not ignoring anything yet.
            await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 10_000);
            controller.abort();
            expect((await pending).signal).toBe("SIGKILL");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 25_000);

    it("an abort after the child finished changes nothing", async () => {
        const controller = new AbortController();
        const result = await exec(NODE, ["-e", "process.exit(0)"], { signal: controller.signal });
        controller.abort();
        expect(result.exitCode).toBe(0);
        expect(result.signal).toBeNull();
    });

    it("a never-aborted signal leaves the run untouched", async () => {
        const controller = new AbortController();
        const result = await exec(NODE, ["-e", "process.stdout.write('ok')"], { signal: controller.signal });
        expect(result.stdout).toBe("ok");
        expect(result.exitCode).toBe(0);
    });

    it("abort and timeout compose - whichever fires first kills the child", async () => {
        const controller = new AbortController();
        const result = await exec(NODE, ["-e", "setInterval(() => {}, 1000);"], {
            signal: controller.signal,
            timeoutMs: 300,
        });
        expect(result.timedOut).toBe(true);
        expect(result.signal).toBe("SIGTERM");
    }, 15_000);

    /** The line of a child that never ends. */
    const ROUND = (part: string): boolean => part.includes("round: .\n");

    // rsync among hard links on a disk that ignores case: it repeats itself, and never ends.
    it("stops a child that says it will never end, and keeps what it said", async () => {
        const result = await exec("/bin/sh", ["-c", "while :; do echo 'round: .' >&2; done"], { stopOn: ROUND, maxCapturedChars: 1000 });
        expect(result.signal).toBe("SIGTERM");
        expect(result.timedOut).toBe(false);
        expect(result.stderr).toContain("round: .\n");
    }, 15_000);

    // In a push, 16 MB of the same line came after the one that says why.
    it("keeps the line it was stopped for, whatever comes after it", async () => {
        const child = "trap \"echo 'more of the same, and much of it' >&2; exit 9\" TERM; echo 'round: .' >&2; while :; do sleep 0.05; done";
        const result = await exec("/bin/sh", ["-c", child], { stopOn: ROUND, maxCapturedChars: 20 });
        expect(result.exitCode).toBe(9);
        expect(result.stderr).toBe("round: .\n");
        expect(result.truncated).toBe(false);
    }, 15_000);

    it("leaves a child alone that says something else, or says it on stdout", async () => {
        const result = await exec("/bin/sh", ["-c", "echo 'round: .bashrc' >&2; echo 'round: .'; exit 3"], { stopOn: ROUND });
        expect(result.exitCode).toBe(3);
    });
});
