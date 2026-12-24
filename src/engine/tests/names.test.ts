/**
 * Both pipelines on a disk that lists names in another way than it was given
 * them (HFS+, exFAT): every rsync of a run has to know, the first look at a
 * mirror included - that is where the deletions are counted.
 */

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TransferSpec } from "../../rsync/rsync.js";
import { type MirrorRunnerDeps, runMirror, runTarget } from "../internal/target-runner.js";
import { allGood, captureLogger, FakeStore, makeExecResult, makeStats, makeTarget, makeTransferResult } from "./fakes.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, readdir: vi.fn(async (path: string) => (await real.readdir(path)).map((name) => name.normalize("NFD"))) };
});

describe.each(["snapshot", "mirror"] as const)("a disk that lists names decomposed (%s)", (mode) => {
    let archive = "";

    beforeEach(async () => {
        archive = await mkdtemp(join(tmpdir(), "backupkit-disk-"));
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(archive, { recursive: true, force: true });
    });

    /** One run into `archive`; whether each estimate and transfer converted names, and the arguments of every rsync it spawned itself. */
    async function run(dryRun: boolean, trial = makeExecResult()) {
        const converted: { estimate: unknown[]; transfer: unknown[] } = { estimate: [], transfer: [] };
        const spawned: string[][] = [];
        const deps: MirrorRunnerDeps = {
            log: captureLogger().log,
            now: () => new Date("2026-08-10T12:00:00.000Z"),
            rsyncBin: "/fake/rsync",
            sshTokens: [],
            env: undefined,
            estimate: async ({ spec }: { spec: TransferSpec }) => (converted.estimate.push(spec.decomposed), makeStats()),
            transfer: async ({ spec }: { spec: TransferSpec }) => (converted.transfer.push(spec.decomposed), makeTransferResult({ how: { fakeSuper: false, decomposed: spec.decomposed } })),
            execFn: async (_bin, args) => (spawned.push([...args]), args.includes("--checksum") ? makeExecResult() : trial),
            previousStats: async () => null,
            lastRunAt: async () => null,
        };
        const target = makeTarget({ mode, destination: archive, dst: { kind: "local", path: archive }, minFree: { kind: "bytes", bytes: 0 }, rsync: { ...makeTarget().rsync, verify: true } });
        const report =
            mode === "mirror"
                ? await runMirror(target, deps, { dryRun })
                : await runTarget(
                      target,
                      {
                          ...deps,
                          store: new FakeStore(),
                          diskLowTargets: new Set(),
                          previousHistory: async () => null,
                          sort: allGood,
                          removeEmpty: async () => false,
                          lastSuccessAt: async () => null,
                          saved: async () => undefined,
                          beingRestored: async () => false,
                      },
                      { dryRun },
                  );
        return { report, ...converted, spawned };
    }

    it("every rsync of a run converts names, the look before it and the check after it too", async () => {
        const { report, estimate, transfer, spawned } = await run(false);
        expect(report.status).toBe("success");
        expect(new Set([...estimate, ...transfer])).toEqual(new Set([true]));
        expect(transfer).toHaveLength(1);
        // It is tried once, and then the check.
        expect(spawned.map((args) => [args.includes("--checksum"), args.includes("--iconv=UTF-8-MAC,UTF-8")])).toEqual([
            [false, true],
            [true, true],
        ]);
        // Nothing of the question stays in the archive.
        expect(await readdir(archive)).toEqual([]);
    });

    it("so does a dry run", async () => {
        const { estimate, transfer } = await run(true);
        expect(new Set(estimate)).toEqual(new Set([true]));
        expect(transfer).toEqual([]);
    });

    it("an rsync that cannot convert names is not asked again", async () => {
        const { report, transfer, spawned } = await run(false, makeExecResult({ exitCode: 1, stderr: "rsync: --iconv=UTF-8: unknown option" }));
        expect(report.status).toBe("success");
        expect(transfer).toEqual([undefined]);
        expect(spawned.filter((args) => args.some((arg) => arg.startsWith("--iconv")))).toHaveLength(1);
    });
});
