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

describe.each(["snapshot", "mirror"] as const)("a disk that lists names in another way (%s)", (mode) => {
    let archive = "";

    beforeEach(async () => {
        archive = await mkdtemp(join(tmpdir(), "backupkit-disk-"));
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(archive, { recursive: true, force: true });
    });

    /** One run into `archive`; what each estimate and transfer knew of the disk, and the arguments of every rsync it spawned itself. */
    async function run(dryRun: boolean) {
        const known: { estimate: unknown[]; transfer: unknown[] } = { estimate: [], transfer: [] };
        const spawned: string[][] = [];
        const deps: MirrorRunnerDeps = {
            log: captureLogger().log,
            now: () => new Date("2026-08-10T12:00:00.000Z"),
            rsyncBin: "/fake/rsync",
            sshTokens: [],
            env: undefined,
            estimate: async ({ spec }: { spec: TransferSpec }) => (known.estimate.push(spec.rewritesNames), makeStats()),
            transfer: async ({ spec }: { spec: TransferSpec }) => (known.transfer.push(spec.rewritesNames), makeTransferResult()),
            // The check finds the listed name of a file, as a name that the source does not have.
            execFn: async (_bin, args) => (spawned.push([...args]), makeExecResult({ stdout: "*deleting   cafe\\#314\\#201\n" })),
            previousStats: async () => null,
            lastRunAt: async () => null,
            startedOver: async () => false,
            mirroredBefore: async () => "whole" as const,
            snapshotsThere: async () => ({ all: 0, strange: 0 }),
            serverTop: async () => [],
            folder: async () => null,
            knownFolders: async () => [],
            outdated: async () => false,
            saved: async () => undefined,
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
                          startedOver: async () => false,
                          ours: async (names) => names, byName: async () => [],
                          sort: allGood,
                          removeEmpty: async () => false,
                          lastSuccessAt: async () => null,
                          saved: async () => undefined,
                          beingRestored: async () => null,
                      },
                      { dryRun },
                  );
        return { report, ...known, spawned };
    }

    it("every rsync of a run knows, the look before it and the check after it too", async () => {
        const { report, estimate, transfer, spawned } = await run(false);
        expect(report).toMatchObject({ status: "success", error: null });
        expect(estimate.length).toBeGreaterThan(0);
        expect(new Set([...estimate, ...transfer])).toEqual(new Set([true]));
        expect(transfer).toHaveLength(1);
        // Only the check: nothing has to be tried first.
        expect(spawned.map((args) => [args.includes("--checksum"), args.includes("--filter=P,p *[! -~]*")])).toEqual([[true, true]]);
        // Nothing of the question stays in the archive.
        expect(await readdir(archive)).toEqual([]);
    });

    it("so does a dry run", async () => {
        const { estimate, transfer } = await run(true);
        expect(new Set(estimate)).toEqual(new Set([true]));
        expect(transfer).toEqual([]);
    });
});
