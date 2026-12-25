/**
 * Which snapshots of an archive are backups: what the run reports settle, what
 * has to be looked into, and what is made of the answer.
 */

import { describe, expect, it } from "vitest";

import { SnapshotStoreError, SshError } from "../../shared/errors.js";
import { newestBackup, type SnapshotKind, sortArchive } from "../internal/contents.js";
import type { TargetRunReport } from "../types.js";
import { FakeStore, makeReport } from "./fakes.js";

/** Four snapshots, oldest first. */
const [A, B, C, D] = ["01", "02", "03", "04"].map((day) => `2026-08-${day}T000000Z`);

/** The report of a run that saved `snapshot` from a source of `files` files, the folder itself included. */
function saved(snapshot: string, files: number, over: Partial<TargetRunReport> = {}): TargetRunReport {
    return makeReport({ snapshot, stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: files, deltaBytes: 0 }, ...over });
}

/** A store in which only `filled` have something in them. */
function storeWith(...filled: string[]): FakeStore {
    const store = new FakeStore();
    store.filled = filled;
    return store;
}

describe("sortArchive", () => {
    it("an archive without snapshots has nothing", async () => {
        expect(await sortArchive([], [], storeWith(), new Map())).toEqual({ good: [], empty: [], leftover: [], hasFiles: false });
    });

    it("looks into every snapshot when there is no report at all", async () => {
        const store = storeWith(B, D);
        expect(await sortArchive([A, B, C, D], [], store, new Map())).toEqual({ good: [B, D], empty: [A, C], leftover: [], hasFiles: true });
        expect(store.calls).toEqual([A, B, C, D].map((name) => `isEmpty:${name}`));
    });

    it("asks nothing about what a report settles", async () => {
        const store = storeWith();
        const reports = [saved(D, 2), saved(C, 1), makeReport({ snapshot: null, lookedUpTo: B })];
        expect(await sortArchive([A, B, C, D], reports, store, new Map())).toEqual({ good: [A, B, D], empty: [C], leftover: [], hasFiles: true });
        expect(store.calls).toEqual([`isEmpty:${C}`]);
    });

    it("the newest note of what was looked at counts, and never for one whose run found no files", async () => {
        const store = storeWith(A);
        const reports = [makeReport({ snapshot: null }), makeReport({ snapshot: null, lookedUpTo: C }), makeReport({ snapshot: null, lookedUpTo: A }), saved(A, 0)];
        expect(await sortArchive([A, B, C, D], reports, store, new Map())).toEqual({ good: [B, C], empty: [D], leftover: [A], hasFiles: true });
    });

    // Folders only: the next run of a new target would have been refused, and every one after it.
    it("a snapshot of a source with nothing but folders is a backup, without files", async () => {
        const bare = (name: string) => saved(name, 4, { stats: { filesTransferred: 0, bytesTransferred: 0, totalFiles: 4, folders: 4, deltaBytes: 0 } });
        expect(await sortArchive([A, B, C], [bare(C), bare(B), saved(A, 1)], storeWith(B, C), new Map())).toEqual({ good: [A, B, C], empty: [], leftover: [], hasFiles: false });
        expect(await sortArchive([A, B], [bare(B), saved(A, 0)], storeWith(B), new Map())).toEqual({ good: [B], empty: [A], leftover: [], hasFiles: false });
        expect(await sortArchive([A, B, C], [saved(C, 5), bare(B), saved(A, 1)], storeWith(B, C), new Map())).toEqual({ good: [B, C], empty: [A], leftover: [], hasFiles: true });
    });

    // Every file of the source unreadable: 2.5.0 saved the empty folder, and its report says 5 files.
    it("does not take a report's word when files could not be copied", async () => {
        const reports = [saved(B, 5, { skippedFiles: ["a.txt"] }), saved(A, 5, { skippedFiles: ["a.txt"] })];
        expect(await sortArchive([A, B], reports, storeWith(B), new Map())).toMatchObject({ good: [B], empty: [A] });
        expect((await sortArchive([A], [saved(A, 5, { stats: null })], storeWith(), new Map())).hasFiles).toBe(false);
    });

    it("files in a snapshot whose run found no source make it a leftover, not a backup", async () => {
        expect(await sortArchive([A, B], [saved(B, 0), saved(A, 1)], storeWith(A, B), new Map())).toEqual({ good: [], empty: [], leftover: [A, B], hasFiles: true });
    });

    it("with no files anywhere, only the ones without a source are no backup", async () => {
        const collapsed = { contentCollapse: { files: 1, previousFiles: 9 } };
        const reports = [saved(D, 1), saved(C, 1, collapsed), saved(B, 0), makeReport({ snapshot: null })];
        expect(await sortArchive([A, B, C, D], reports, storeWith(), new Map())).toEqual({ good: [A, D], empty: [B, C], leftover: [], hasFiles: false });
    });

    it("looks into a snapshot once", async () => {
        const store = storeWith(A);
        const seen = new Map<string, SnapshotKind>();
        await sortArchive([A, B], [], store, seen);
        expect([...seen]).toEqual([[A, "files"], [B, "empty"]]);
        expect(await sortArchive([A, B, C], [], store, seen)).toMatchObject({ good: [A], empty: [B, C] });
        expect(store.calls).toEqual([A, B, C].map((name) => `isEmpty:${name}`));
    });

    it("one that cannot be opened stays what it was, and is never called empty", async () => {
        const store = storeWith();
        store.isEmpty = async () => {
            throw new SnapshotStoreError("permission denied");
        };
        expect(await sortArchive([A, B], [saved(B, 0)], store, new Map())).toEqual({ good: [A], empty: [], leftover: [B], hasFiles: true });
    });

    it("a server that cannot be reached is no answer, and is asked again", async () => {
        const store = storeWith(A);
        const seen = new Map<string, SnapshotKind>();
        store.isEmpty = async () => {
            throw new SshError("connection lost", { retriable: true });
        };
        await expect(sortArchive([A], [], store, seen)).rejects.toThrow("connection lost");
        expect(seen.size).toBe(0);
    });
});

describe("newestBackup", () => {
    it("looks no further back than the newest one with files", async () => {
        const store = storeWith(A, B);
        expect(await newestBackup([A, B, C, D], [], store, new Map())).toBe(B);
        expect(store.calls).toEqual([D, C, B].map((name) => `isEmpty:${name}`));
    });

    it("passes a leftover, and has no answer when there is nothing else", async () => {
        expect(await newestBackup([A, B], [saved(B, 0)], storeWith(A, B), new Map())).toBe(A);
        expect(await newestBackup([B], [saved(B, 0)], storeWith(B), new Map())).toBeNull();
        expect(await newestBackup([], [], storeWith(), new Map())).toBeNull();
    });

    it("with no files anywhere it is the newest one that had a source", async () => {
        expect(await newestBackup([A, B, C], [saved(C, 0)], storeWith(), new Map())).toBe(B);
    });
});
