/**
 * A disk that does not answer: a network share whose server is gone. The dead
 * share of a disabled target stopped every other target, and `stop` with them.
 * Its own file, because the program that asks the disk is replaced here.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { exec, type ExecResult } from "../../exec/exec.js";
import { checkPlace } from "../internal/places.js";
import { makeConfig, makeExecResult, makeTarget } from "./fakes.js";

vi.mock("../../exec/exec.js", async (original) => ({ ...(await original<object>()), exec: vi.fn() }));

let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "backupkit-hung-"));
    await mkdir(join(root, "web"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
    vi.useRealTimers();
    vi.mocked(exec).mockReset();
    await rm(root, { recursive: true, force: true });
});

/** `checkPlace` for `web`, beside a target with that very folder: it is refused as soon as the other one is looked at. */
async function check(): Promise<string> {
    const targets = ["web", "old"].map((name) => makeTarget({ name, dst: { kind: "local", path: join(root, "web") } }));
    return checkPlace(targets[0], makeConfig({ configPath: "", stateDir: "", targets }), "/run").then(
        () => "went on",
        () => "refused",
    );
}

it("is looked at when it answers, also with an error, and when nothing can ask it", async () => {
    vi.mocked(exec).mockResolvedValueOnce(makeExecResult({ exitCode: 1 }));
    expect(await check()).toBe("refused");
    vi.mocked(exec).mockRejectedValueOnce(new Error("spawn ls ENOENT"));
    expect(await check()).toBe("refused");
});

it("counts as not there when it gives no answer in time", async () => {
    vi.mocked(exec).mockResolvedValueOnce(makeExecResult({ exitCode: null, timedOut: true }));
    expect(await check()).toBe("went on");
    expect(vi.mocked(exec).mock.calls).toEqual([["ls", ["-d", `${join(root, "web")}/.`], { timeoutMs: 10_000 }]]);
});

it("is asked once at a time, given up on when that cannot be ended, and asked again after it ended", async () => {
    let end: (result: ExecResult) => void = () => undefined;
    vi.mocked(exec).mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
    const both = Promise.all([check(), check()]);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2));
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await both).toEqual(["went on", "went on"]);
    // Nobody waits a second time for it.
    expect(await check()).toBe("went on");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    end(makeExecResult({ exitCode: null, timedOut: true }));
    await Promise.resolve();
    vi.mocked(exec).mockResolvedValueOnce(makeExecResult());
    expect(await check()).toBe("refused");
});
