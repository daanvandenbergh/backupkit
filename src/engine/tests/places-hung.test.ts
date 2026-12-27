/**
 * A disk that does not answer: a network share whose server is gone. The dead
 * share of a disabled target stopped every other target, and `stop` with them.
 * Its own file, because the program that asks the disk is replaced here.
 */

import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../config/config.js";
import type { ResolvedTarget } from "../../config/types.js";
import { exec, type ExecResult } from "../../exec/exec.js";
import type { Logger } from "../../shared/logger.js";
import { Backupkit } from "../backupkit.js";
import { answers, checkPlace, sourceProblem, versionNow, versionOf } from "../internal/places.js";
import { captureLogger, type KitFixture, makeConfig, makeExecResult, makeKit, makeStats, makeTarget, makeTransferResult } from "./fakes.js";

vi.mock("../../exec/exec.js", async (original) => ({ ...(await original<object>()), exec: vi.fn() }));
vi.mock("../../config/config.js", async (original) => ({ ...(await original<object>()), loadConfig: vi.fn() }));

let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "backupkit-hung-"));
    await mkdir(join(root, "web"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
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
    expect(vi.mocked(exec).mock.calls).toEqual([["ls", ["-d", `${join(root, "web")}/.`], { timeoutMs: 10_000, background: true, signal: undefined }]]);
});

// Ctrl-C reaches the program too. Taken for an answer, this process looked at the disk itself, and could not end.
it("counts as not there when the program that asks was ended by a signal", async () => {
    vi.mocked(exec).mockResolvedValueOnce(makeExecResult({ exitCode: null, signal: "SIGINT" }));
    const went = check();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2), 30_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(await went).toBe("went on");
});

describe("of a whole configuration", () => {
    let fixture: KitFixture;

    /** What the disk of a folder says when it is asked: only `<root>/dead` gives no answer. */
    const look = (args: readonly string[]) => makeExecResult(args[1].includes("/dead/") ? { exitCode: null, timedOut: true } : {});

    /** `web`, and `old` with an older layout in its archive, `<root>/dead`. */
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
        vi.mocked(exec).mockImplementation(async (bin, args) => (bin === "ls" ? look(args) : makeExecResult({ exitCode: 1 })));
    });

    afterEach(() => rm(fixture.root, { recursive: true, force: true }));

    it("a disabled target is not looked at, and the others are", async () => {
        const { kit } = fixture;
        await expect(kit.listSnapshots({ targets: ["old"] })).rejects.toThrow(/the disk of .*\/dead does not answer/);
        expect(await kit.listSnapshots({ targets: ["web"] })).toHaveLength(1);
        const { errors } = await kit.check();
        expect(errors.filter((error) => /old|dead/.test(error))).toEqual([]);
    });

    // Its own share: not one line, no end, and no backup of any other target.
    it("the dead share of one enabled target fails that one, with the reason, and the others are backed up", async () => {
        const { clock, root, stateDir, target, destination } = fixture;
        const dead = { kind: "local" as const, path: join(root, "dead") };
        // What is there is not read, so it can also not be named as the last backup.
        await mkdir(join(dead.path, "2026-08-09T120000Z"), { recursive: true });
        await writeFile(join(dead.path, "2026-08-09T120000Z", "file"), "x");
        const engine = () => new Backupkit(
            makeConfig({ configPath: join(root, "config.jsonc"), stateDir, targets: [makeTarget({ name: "old", destination: dead.path, dst: dead }), target] }),
            {
                now: () => clock.now, runtimeDir: join(root, "run"), env: {}, hasTty: false, logger: captureLogger().log,
                probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }), estimate: async () => makeStats(),
                transfer: async (params) => {
                    await mkdir(params.spec.dst.path, { recursive: true });
                    return makeTransferResult();
                },
            },
        );
        const answer = `the disk of ${dead.path} does not answer - a network share whose server is gone?`;
        const { targets } = await engine().run({ force: true });
        expect(targets).toMatchObject([{ target: "old", status: "failed", error: answer }, { target: "web", status: "success" }]);
        const asked = vi.mocked(exec).mock.calls.filter(([, args]) => args[1].startsWith(dead.path));
        expect(asked[0]).toEqual(["ls", ["-d", `${dead.path}/.`], { timeoutMs: 60_000, background: true, signal: expect.any(AbortSignal) }]);
        // Neither do the due check and `status` look at it by themselves.
        clock.now = new Date(clock.now.getTime() + 7 * 24 * 3_600_000);
        expect((await engine().run()).targets).toMatchObject([{ target: "old", status: "failed", error: answer }, { target: "web", status: "success" }]);
        expect(await engine().status()).toMatchObject([{ target: "old", lastError: answer, lastSnapshot: null }, { target: "web", lastError: null }]);
        expect((await readdir(destination)).length).toBeGreaterThan(1);
        // `start` shows this table first: a look for the lock there never ended.
        for (const path of [dead.path, destination]) {
            await mkdir(join(path, ".backupkit.lock"), { recursive: true });
        }
        expect(await engine().status()).toMatchObject([{ target: "old", lockHeld: false }, { target: "web", lockHeld: true }]);
    });

    it.each(["source", "archive"])("a stop while the disk of the %s is asked is a stop, not a failure", async (which) => {
        const { kit, destination, target } = fixture;
        const hung = which === "source" ? target.source : destination;
        vi.mocked(exec).mockImplementation((_bin, args) => {
            if (args[1] !== `${hung}/.`) {
                return Promise.resolve(makeExecResult());
            }
            setImmediate(() => void kit.stop());
            return new Promise(() => undefined);
        });
        expect((await kit.run({ force: true })).targets).toMatchObject([{ target: "web", status: "aborted", error: `stopped before the disk of the ${which} answered` }]);
        expect((await kit.status({ targets: ["web"] }))[0]).toMatchObject({ consecutiveFailures: 0, lastError: null });
    });

    // rsync does not give up on such a source, whatever its own time limit: no other target ran, and nothing said why.
    it("the dead share of a source fails that target, with the reason, and the archive can still be used", async () => {
        const { kit, target, root } = fixture;
        vi.mocked(exec).mockImplementation(async (_bin, args) => makeExecResult(args[1] === `${target.source}/.` ? { exitCode: null, timedOut: true } : {}));
        expect((await kit.run({ force: true })).targets).toMatchObject([
            { target: "web", status: "failed", reason: "source-unavailable", error: `the disk of ${target.source} does not answer - a network share whose server is gone?` },
        ]);
        expect(await kit.listSnapshots({ targets: ["web"] })).toHaveLength(1);
        await expect(kit.restore({ target: "web", snapshot: "latest", output: join(root, "out"), dryRun: true })).resolves.toMatchObject({ target: "web" });
    });

    // `watchFile` looked at the config in this process. With four files on a dead share no target was started any more, without a word.
    it("the dead share of the config stops no backup, and no stop", async () => {
        const { kit, destination, root } = fixture;
        const files = ["config.jsonc", "a.jsonc", "b.jsonc", "c.jsonc", "d.jsonc"].map((name) => join(root, name));
        for (const file of files) {
            await writeFile(file, "{}", { mode: 0o600 });
        }
        Object.assign((kit as unknown as { config: object }).config, { configPath: files[0], includedFiles: files.slice(1) });
        const asked: string[] = [];
        let answer: (result: ExecResult) => void = () => undefined;
        vi.mocked(exec).mockImplementation((_bin, args) => {
            const file = files.find((path) => args[1] === `${path}/.`);
            if (file === undefined) {
                return Promise.resolve(makeExecResult());
            }
            asked.push(file);
            return file === files[0] ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(makeExecResult());
        });
        const inside = kit as unknown as { deps: { tickMs: number }; log: Logger };
        inside.deps.tickMs = 20;
        const warn = vi.spyOn(inside.log, "warn");
        const started = kit.start();
        await vi.waitFor(async () => expect((await readdir(destination)).length).toBeGreaterThan(1), 10_000);
        // One at a time: the others wait for it.
        expect(asked).toEqual([files[0]]);
        // It has a question open for every look that began meanwhile, and that is one.
        for (const file of files) {
            await utimes(file, new Date(), new Date(1_700_000_000_000));
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        answer(makeExecResult());
        await vi.waitFor(() => expect(asked.filter((file) => file === files[0]).length).toBeGreaterThan(1), 30_000);
        // Once, however many of them were saved.
        expect(warn.mock.calls.filter(([message]) => message.includes("the config was changed"))).toHaveLength(1);
        // Gone again, for good.
        await kit.stop();
        await started;
    });

    it("a config that does not answer is not read, and nothing is deleted by the old one", async () => {
        const { kit, root } = fixture;
        const file = join(root, "config.jsonc");
        await writeFile(file, "{}", { mode: 0o600 });
        const inside = kit as unknown as { config: { targets: ResolvedTarget[] }; outdated: (target: ResolvedTarget, signal?: AbortSignal) => Promise<boolean> };
        Object.assign(inside.config, { configPath: file, includedFiles: [] });
        const [target] = inside.config.targets;
        await kit.preflight();
        vi.mocked(exec).mockResolvedValue(makeExecResult());
        expect(await inside.outdated(target)).toBe(false);
        vi.mocked(exec).mockResolvedValue(makeExecResult({ exitCode: null, timedOut: true }));
        expect(await inside.outdated(target)).toBe(true);
        // A stop does not wait for the answer. It is no change of the config.
        const stopped = new AbortController();
        stopped.abort();
        expect(await inside.outdated(target, stopped.signal)).toBe(false);
        expect(loadConfig).not.toHaveBeenCalled();
    });

    // One after another, three archives on one share kept `start` busy for a minute and a half.
    it("the archives of all targets are asked at once, and a stop ends that", async () => {
        const { clock, root, stateDir } = fixture;
        const targets = ["a", "b", "c"].map((name) => makeTarget({ name, dst: { kind: "local", path: join(root, name) } }));
        const engine = new Backupkit(makeConfig({ configPath: join(root, "config.jsonc"), stateDir, targets }), {
            now: () => clock.now, runtimeDir: join(root, "run"), env: {}, hasTty: false, logger: captureLogger().log,
        });
        const ends: ((result: ExecResult) => void)[] = [];
        vi.mocked(exec).mockImplementation((bin) => (bin === "ls" ? new Promise((resolve) => ends.push(resolve)) : Promise.resolve(makeExecResult())));
        const asked = () => vi.mocked(exec).mock.calls.filter(([bin]) => bin === "ls").length;
        const started = engine.start();
        await vi.waitFor(() => expect(asked()).toBe(3), 30_000);
        const stopped = Date.now();
        await engine.stop();
        await started;
        // Not the 10 seconds that such a disk gets.
        expect(Date.now() - stopped).toBeLessThan(5_000);
        ends.splice(0).forEach((end) => end(makeExecResult({ exitCode: null, signal: "SIGTERM" })));
        await new Promise((resolve) => setImmediate(resolve));
        vi.mocked(exec).mockClear();
        const rows = engine.status();
        await vi.waitFor(() => expect(asked()).toBe(3), 30_000);
        // Twice each: for the last backup, and for the lock.
        const ending = setInterval(() => ends.splice(0).forEach((end) => end(makeExecResult({ exitCode: null, timedOut: true }))), 1);
        expect((await rows).map((row) => row.target)).toEqual(["a", "b", "c"]);
        clearInterval(ending);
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
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2), 30_000);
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

describe("versionNow and sourceProblem", () => {
    it("look at a file or folder only after its disk answered", async () => {
        const file = join(root, "file");
        await writeFile(file, "x");
        vi.mocked(exec).mockResolvedValue(makeExecResult({ exitCode: 1 }));
        const { mtimeMs, size, ino } = await stat(file);
        expect(await versionNow(file)).toBe(`${mtimeMs} ${size} ${ino}`);
        expect(await versionOf(file)).toBe(await versionNow(file));
        // Not there is an answer: the file was moved, or has another name now.
        expect(await versionNow(join(root, "gone"))).toBe("");
        // `cp -p` over it keeps the time.
        await writeFile(join(root, "copy"), "y");
        await utimes(join(root, "copy"), mtimeMs / 1000, mtimeMs / 1000);
        expect(await versionOf(join(root, "copy"))).not.toBe(await versionOf(file));
        expect(await sourceProblem(root)).toBeNull();
        expect(await sourceProblem(file)).toBe(`the source ${file} is a file - name the folder that it is in`);
        expect(await sourceProblem(join(root, "gone"))).toBe(`the source ${join(root, "gone")} does not exist`);
        expect(await sourceProblem(join(file, "in"))).toBe(`the source ${join(file, "in")} does not exist`);
        vi.mocked(exec).mockResolvedValue(makeExecResult({ exitCode: null, timedOut: true }));
        expect(await versionNow(file)).toBeNull();
        expect(await sourceProblem(root)).toBe(`the disk of ${root} does not answer - a network share whose server is gone?`);
    });

    it.skipIf(process.getuid?.() === 0)("name a source that this user may not list", async () => {
        vi.mocked(exec).mockResolvedValue(makeExecResult());
        await chmod(join(root, "web"), 0o300);
        expect(await sourceProblem(join(root, "web"))).toBe(`the source ${join(root, "web")} cannot be read by this user (EACCES)`);
        await chmod(join(root, "web"), 0o700);
    });
});

describe("answers", () => {
    it("waits as long as the caller has patience, counted from when the disk was asked", async () => {
        vi.mocked(exec).mockReturnValueOnce(new Promise(() => undefined));
        const said: [string, boolean, number][] = [];
        const start = performance.now();
        /** Note when an answer comes. */
        const note = (who: string, patience?: number) =>
            answers("/hung/a", patience).then((answer) => said.push([who, answer, Math.round((performance.now() - start) / 1000)]));
        void note("own", 60_000);
        await vi.advanceTimersByTimeAsync(5000);
        void note("other");
        await vi.advanceTimersByTimeAsync(20_000);
        void note("late");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(said).toEqual([["other", false, 13], ["late", false, 25], ["own", false, 63]]);
        expect(exec).toHaveBeenCalledTimes(1);
    });

    // A run that got its answer after 11 s had a lock of its own, and a second rsync deleted the unfinished files of the first.
    it("the lock of a mirror waits as long as its run does", async () => {
        const [real, link] = [join(root, "web"), join(root, "link")];
        await symlink(real, link);
        const target = makeTarget({ name: "web", mode: "mirror", dst: { kind: "local", path: link } });
        const kit = new Backupkit(makeConfig({ configPath: join(root, "config.jsonc"), stateDir: join(root, "state"), targets: [target] }), { logger: captureLogger("error").log, env: {}, hasTty: false });
        const lockOf = (path: string): Promise<string> =>
            (kit as unknown as { mirrorLock: (of: ResolvedTarget) => Promise<string> }).mirrorLock({ ...target, destination: path, dst: { kind: "local", path } });
        vi.mocked(exec).mockResolvedValue(makeExecResult({}));
        const quick = await lockOf(real);
        vi.mocked(exec).mockImplementation(async (_bin, _args, options) => {
            await new Promise((resolve) => setTimeout(resolve, 30_000));
            return makeExecResult((options?.timeoutMs ?? 0) < 30_000 ? { exitCode: null, timedOut: true } : {});
        });
        const slow = lockOf(link);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(await slow).toBe(quick);
        // `status` only looks whether it is held: next to a dead share it printed nothing for a minute.
        vi.mocked(exec).mockClear().mockResolvedValue(makeExecResult({}));
        await kit.status();
        const waits = vi.mocked(exec).mock.calls.map(([, , options]) => options?.timeoutMs ?? 0);
        expect(waits.length).toBeGreaterThan(0);
        expect(Math.max(...waits)).toBeLessThan(11_000);
    });

    // The end of the program came first, and the target had FAILED: "the disk does not answer".
    it("a Ctrl-C that this process hears of a little later is a stop by the time there is an answer", async () => {
        vi.mocked(exec).mockResolvedValueOnce(makeExecResult({ exitCode: null, signal: "SIGINT" }));
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 20);
        const answer = answers("/a", undefined, stop.signal).then((yes) => [yes, stop.signal.aborted]);
        await vi.advanceTimersByTimeAsync(100);
        expect(await answer).toEqual([false, true]);
    });

    it("a stop is not kept waiting, and leaves nothing behind", async () => {
        vi.mocked(exec).mockReturnValueOnce(new Promise(() => undefined));
        const stop = new AbortController();
        const removed = vi.spyOn(stop.signal, "removeEventListener");
        const waiting = answers("/hung/b", 60_000, stop.signal);
        stop.abort();
        expect(await waiting).toBe(false);
        expect(await answers("/hung/c", 60_000, stop.signal)).toBe(false);
        expect(exec).toHaveBeenCalledTimes(1);
        expect(removed).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});
