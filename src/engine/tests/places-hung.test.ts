/**
 * A disk that does not answer: a network share whose server is gone. The dead
 * share of a disabled target stopped every other target, and `stop` with them.
 * Its own file, because the program that asks the disk is replaced here.
 */

import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exec, type ExecResult } from "../../exec/exec.js";
import { checkPlace } from "../internal/places.js";
import { type KitFixture, makeConfig, makeExecResult, makeKit, makeTarget } from "./fakes.js";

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

// Ctrl-C reaches the program too. Taken for an answer, this process looked at the disk itself, and could not end.
it("counts as not there when the program that asks was ended by a signal", async () => {
    vi.mocked(exec).mockResolvedValueOnce(makeExecResult({ exitCode: null, signal: "SIGINT" }));
    expect(await check()).toBe("went on");
});

describe("of a whole configuration", () => {
    let fixture: KitFixture;

    /** `web`, and `old` with an older layout in its archive, `<root>/dead`. No disk gives an answer. */
    beforeEach(async () => {
        vi.useRealTimers();
        fixture = await makeKit({
            extraTargets: async (parent) => {
                await mkdir(join(parent, "real", "old", "2026-08-01T120000Z"), { recursive: true });
                await symlink(join(parent, "real"), join(parent, "dead"));
                return [makeTarget({ name: "old", enabled: false, destination: join(parent, "dead"), dst: { kind: "local", path: join(parent, "dead") } })];
            },
        });
        await mkdir(join(fixture.destination, "2026-08-01T120000Z"));
        vi.mocked(exec).mockImplementation(async (bin) => makeExecResult(bin === "ls" ? { exitCode: null, timedOut: true } : { exitCode: 1 }));
    });

    afterEach(() => rm(fixture.root, { recursive: true, force: true }));

    it("a disabled target is not looked at, and the others are", async () => {
        const { kit } = fixture;
        await expect(kit.listSnapshots({ targets: ["old"] })).rejects.toThrow(/the disk of .*\/dead does not answer/);
        expect(await kit.listSnapshots({ targets: ["web"] })).toHaveLength(1);
        const { errors } = await kit.check();
        expect(errors.filter((error) => /old|dead/.test(error))).toEqual([]);
    });

    it("a restore compares it only by how it is written", async () => {
        const { kit, root } = fixture;
        const restore = (dir: string) => kit.restore({ target: "web", snapshot: "latest", output: join(root, dir, "out"), dryRun: true });
        await expect(restore("real")).resolves.toMatchObject({ target: "web" });
        vi.mocked(exec).mockResolvedValue(makeExecResult());
        await expect(restore("real")).rejects.toThrow(/resolves inside the archive root/);
    });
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
