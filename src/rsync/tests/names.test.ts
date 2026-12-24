import { chmod, mkdtemp, mkdir, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleteRewritten, listsDecomposed } from "../internal/local-files.js";
import { fitToDisk, type TransferSpec } from "../rsync.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, mkdir: vi.fn(real.mkdir), readdir: vi.fn(real.readdir), rename: vi.fn(real.rename), rm: vi.fn(real.rm) };
});
const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** `é` as one character, as Linux writes it. */
const COMPOSED = "\u00e9";
/** `é` as an `e` with an accent added to it, as HFS+ lists it. */
const APART = "e\u0301";

let dir = "";

/**
 * Pretend to run on a Mac with a disk of another kind: `list` turns the real
 * names in a folder into the ones that such a disk shows.
 */
function pretend(list: (names: string[]) => string[], platform: NodeJS.Platform = "darwin"): void {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.mocked(readdir).mockImplementation((async (path: string, options?: { withFileTypes: true }) =>
        options === undefined ? list(await real.readdir(path)) : real.readdir(path, options)) as unknown as typeof readdir);
}

/** What HFS+, exFAT and FAT do on a Mac. */
const asMacDisk = (names: string[]): string[] => names.map((name) => name.normalize("NFD"));

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "backupkit-names-"));
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(readdir).mockImplementation(real.readdir);
    vi.mocked(mkdir).mockImplementation(real.mkdir);
    vi.mocked(rename).mockImplementation(real.rename);
    vi.mocked(rm).mockImplementation(real.rm);
    await real.rm(dir, { recursive: true, force: true });
});

describe("listsDecomposed", () => {
    it("asks the disk, and leaves nothing behind", async () => {
        pretend(asMacDisk);
        expect(await listsDecomposed(dir)).toBe(true);
        pretend((names) => names);
        expect(await listsDecomposed(dir)).toBe(false);
        expect(await real.readdir(dir)).toEqual([]);
    });

    it("only a Mac does it", async () => {
        pretend(asMacDisk, "linux");
        expect(await listsDecomposed(dir)).toBe(false);
        expect(mkdir).not.toHaveBeenCalled();
    });

    // After "no" a mirror on a full disk deleted every name with an accent, and copied them again.
    it("the answer is yes where it cannot try", async () => {
        pretend((names) => names);
        expect(await listsDecomposed(join(dir, "gone"))).toBe(true);
        vi.mocked(mkdir).mockRejectedValue(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
        expect(await listsDecomposed(dir)).toBe(true);
        vi.mocked(mkdir).mockImplementation(real.mkdir);
        vi.mocked(readdir).mockRejectedValue(new Error("EIO"));
        expect(await listsDecomposed(dir)).toBe(true);
        expect(await real.readdir(dir)).toEqual([]);
    });
});

describe("fitToDisk", () => {
    /** A pull into `dir`, as a mirror or as a snapshot in it. */
    const spec = (kind: "mirror" | "snapshot"): TransferSpec => ({
        src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/src" },
        dst: { kind: "local", path: kind === "mirror" ? dir : join(dir, "2026-08-10T031500Z.partial") },
        options: { compress: false, bwlimit: null, ioTimeoutSec: 600, xattrs: false, preserveOwnership: true, preserveDevices: false, remoteRsyncBin: null },
        exclude: [],
        sshTokens: ["ssh"],
        linkDestBase: null,
        fakeSuper: true,
        ...(kind === "mirror" ? { mirror: { maxDelete: 0 } } : {}),
    });

    it.each(["mirror", "snapshot"] as const)("says how the disk lists names (%s)", async (kind) => {
        pretend(asMacDisk);
        expect(await fitToDisk(spec(kind))).toEqual({ ...spec(kind), rewritesNames: true, sidecars: false });
        pretend((names) => names);
        expect(await fitToDisk(spec(kind))).toEqual({ ...spec(kind), rewritesNames: false, sidecars: false });
    });

    it("and whether macOS keeps attributes in files there", async () => {
        const beside = join(dirname(dir), `._${basename(dir)}`);
        await writeFile(beside, "x");
        try {
            pretend(asMacDisk);
            expect(await fitToDisk(spec("mirror"))).toMatchObject({ sidecars: true });
        } finally {
            await real.rm(beside);
        }
    });

    it("nothing is known about a disk on another machine", async () => {
        pretend(asMacDisk);
        const push: TransferSpec = { ...spec("mirror"), src: { kind: "local", path: "/src" }, dst: spec("mirror").src };
        expect(await fitToDisk(push)).toEqual(push);
        expect(mkdir).not.toHaveBeenCalled();
    });
});

describe("deleteRewritten", () => {
    /** Every path below `dir`, sorted. */
    const left = async (): Promise<string[]> => (await real.readdir(dir, { recursive: true })).sort();
    /** The byte string of a text, as rsync's own output gives it. */
    const bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

    beforeEach(async () => {
        await mkdir(join(dir, "docs", `r${APART}sum${APART}`), { recursive: true });
        await mkdir(join(dir, "\u1112\u1161"));
        for (const name of ["a", `caf${APART}`, "docs/b", `docs/.caf${APART}.AbC123`, `docs/r${APART}sum${APART}/c`, "\ud83d\ude80"]) {
            await writeFile(join(dir, name), "x");
        }
        // As exFAT on macOS 15: a listed name with an accent is "not there" when it is to be deleted, and nobody says so.
        vi.mocked(rm).mockImplementation((async (path: string, options?: object) =>
            basename(path).normalize("NFC") === basename(path) ? real.rm(path, options) : undefined) as unknown as typeof rm);
    });

    it("deletes every name that can be listed in another way, and nothing else", async () => {
        await deleteRewritten(dir);
        expect(await left()).toEqual(["a", "docs", "docs/b", "\ud83d\ude80"]);
    });

    it("or only the given ones, whatever their name", async () => {
        await deleteRewritten(dir, [bytes(`caf${APART}`), "docs/b", "gone"]);
        expect(await left()).toEqual(["a", "docs", `docs/.caf${APART}.AbC123`, `docs/r${APART}sum${APART}`, `docs/r${APART}sum${APART}/c`, "\u1112\u1161", "\ud83d\ude80"].sort());
        await deleteRewritten(dir, []);
        expect(await left()).toHaveLength(7);
    });

    // A symlink in the copy can point to the very data that is being backed up.
    // Deleting it by name emptied the folder that it pointed to.
    it("never touches what a symlink points to", async () => {
        const live = join(dir, "..", `${basename(dir)}-live`);
        await mkdir(join(live, "docs"), { recursive: true });
        try {
            await writeFile(join(live, `caf${APART}`), "x");
            await writeFile(join(live, "docs", `caf${APART}`), "x");
            for (const paths of [["link"], [bytes(`link/caf${APART}`), bytes(`link/docs/caf${APART}`), "link/docs"], [bytes(`l${APART}`)], undefined]) {
                await symlink(live, join(dir, "link"));
                await symlink(live, join(dir, `l${APART}`));
                await deleteRewritten(dir, paths);
                expect((await real.readdir(live, { recursive: true })).sort()).toEqual([`caf${APART}`, "docs", `docs/caf${APART}`]);
                await real.rm(join(dir, "link"), { force: true });
                await real.rm(join(dir, `l${APART}`), { force: true });
            }
        } finally {
            await real.rm(live, { recursive: true });
        }
    });

    it.skipIf(process.getuid?.() === 0)("does not pass over a folder it may not look into", async () => {
        await chmod(join(dir, "docs"), 0);
        await expect(deleteRewritten(dir)).rejects.toThrow("EACCES");
        await chmod(join(dir, "docs"), 0o755);
        await expect(deleteRewritten(join(dir, "gone"))).resolves.toBeUndefined();
    });

    // FAT finds no file under the name it lists, but rsync can delete that one.
    it("leaves to rsync what cannot be renamed because it is not found, and says so of anything else", async () => {
        vi.mocked(rename).mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" }));
        const before = await left();
        await deleteRewritten(dir);
        expect(await left()).toEqual(before);
        vi.mocked(rename).mockRejectedValue(Object.assign(new Error("not allowed"), { code: "EACCES" }));
        await expect(deleteRewritten(dir)).rejects.toThrow("not allowed");
    });
});
