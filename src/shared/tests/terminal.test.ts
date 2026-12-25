/**
 * Tests for the terminal of this process: a Ctrl-S in it, or nobody who reads
 * it, stops nothing - also not after a child had that terminal for a while.
 */

import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { exec } from "../../exec/exec.js";
import { neverStopFor } from "../terminal.js";

/** A stream as Node makes one, with a handle that notes what it is told. */
function streamWith(isTTY: boolean, handle: boolean): { stream: NodeJS.WriteStream; told: boolean[] } {
    const told: boolean[] = [];
    const stream = Object.assign(new PassThrough(), { isTTY, ...(handle ? { _handle: { setBlocking: (on: boolean) => told.push(on) } } : {}) });
    return { stream: stream as unknown as NodeJS.WriteStream, told };
}

// Ctrl-S in the terminal of `backupkit start` held up every target for as long as nobody pressed Ctrl-Q: no backup, and no line about it.
describe("neverStopFor", () => {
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

    // `ssh-add` asked for a passphrase on it, and from then on a Ctrl-S stopped the backups again.
    it("holds after a child that had the terminal, whether it ran or not", async () => {
        const [terminal, file] = [streamWith(true, true), streamWith(false, true)];
        [terminal, file].forEach(({ stream }) => neverStopFor(stream));
        await exec("true", []);
        expect(terminal.told).toEqual([false]);
        await exec("true", [], { stdio: "inherit" });
        const after = terminal.told.length;
        expect(after).toBeGreaterThan(1);
        await expect(exec("/nowhere/ssh-add", [], { stdio: "inherit" })).rejects.toThrow(/ENOENT/);
        expect(terminal.told.length).toBeGreaterThan(after);
        expect(terminal.told).not.toContain(true);
        expect(file.told).toEqual([]);
    });

    // Should a later Node take it away, then this says so, and not a scheduler that stands still.
    it("this Node has it, on a real terminal", async () => {
        const code = "console.log(`${process.stdout.isTTY} ${typeof process.stdout._handle?.setBlocking}`)";
        const args = process.platform === "darwin" ? ["-q", "/dev/null", process.execPath, "-e", code] : ["-qec", `'${process.execPath}' -e '${code}'`, "/dev/null"];
        const { stdout } = await exec("script", args, { env: process.env as Record<string, string>, timeoutMs: 20_000 });
        expect(stdout).toContain("true function");
    });
});
